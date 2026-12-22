//! `orx up --remote <host>` — run `orx up` on a remote box and forward it here.
//!
//! This is the laptop-side half of remote access. Unlike a bare `orx up` on a
//! box you SSH'd into (which can only *print* an `ssh -L` command — see
//! `crate::remote`), here orx owns the SSH client, so it can set up the local
//! forward itself: it starts `orx up` on the remote, tunnels the port to this
//! machine, waits for the server to come up, and opens the browser.
//!
//! Transport is the `ssh` binary with the same multiplexing/BatchMode options
//! the SSH job backend uses (`crate::jobs::ssh`); auth is the user's own
//! `~/.ssh/config` + agent/keys — orx never reads a key.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Mutex, RwLock};

use crate::commands::remote_host::{
    HostDescriptor, ATTACHED_MARKER, CONTROL_PROTOCOL, HOST_NOT_RESPONDING,
};
use crate::error::{anyhow, Result};
use crate::jobs::ssh::SshTarget;
use crate::{browser, UpArgs};

/// How long to wait for the remote server to answer through the forward.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(60);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const PREPARE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
pub(crate) const DASHBOARD_PROTOCOL: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteSessionStatus {
    Connecting,
    NeedsInstall,
    NeedsUpdate,
    Applying,
    Connected,
    Reconnecting,
    Disconnected,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteUiPreferences {
    pub theme: Option<String>,
    pub locale: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteInstallPathsInfo {
    pub binary: String,
    pub database: String,
    pub cache: String,
}

impl From<&RemoteInstallPaths> for RemoteInstallPathsInfo {
    fn from(paths: &RemoteInstallPaths) -> Self {
        Self {
            binary: paths.binary.clone(),
            database: paths.database.clone(),
            cache: paths.cache.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSessionInfo {
    pub id: String,
    pub host: String,
    pub user: Option<String>,
    pub status: RemoteSessionStatus,
    pub version: Option<String>,
    pub dashboard_protocol: Option<u32>,
    pub gateway_url: String,
    pub error: Option<String>,
    /// The repair command the dashboard can offer to run on the host when the
    /// current error is a permission rejection `chmod` can address.
    pub repair_command: Option<String>,
    pub install_paths: Option<RemoteInstallPathsInfo>,
    pub ui_preferences: RemoteUiPreferences,
    pub can_start_new_host: bool,
}

#[derive(Clone)]
struct UpstreamRoute {
    port: u16,
    token: String,
}

struct ConnectionControl {
    cancel: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

struct RemoteSession {
    target: SshTarget,
    client: reqwest::Client,
    info: RwLock<RemoteSessionInfo>,
    route: RwLock<Option<UpstreamRoute>>,
    operation: Mutex<()>,
    connection: Mutex<Option<ConnectionControl>>,
    gateway_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    generation: AtomicU64,
    dev_origin: Option<String>,
    expected_instance: std::sync::RwLock<Option<String>>,
}

#[derive(Default)]
struct RemoteSessionRegistry {
    by_id: HashMap<String, Arc<RemoteSession>>,
    by_host: HashMap<String, String>,
}

#[derive(Clone)]
pub(crate) struct RemoteSessionManager {
    registry: Arc<Mutex<RemoteSessionRegistry>>,
}

impl RemoteSessionManager {
    pub(crate) fn new() -> Self {
        Self {
            registry: Arc::new(Mutex::new(RemoteSessionRegistry::default())),
        }
    }

    pub(crate) async fn list(&self) -> Vec<RemoteSessionInfo> {
        let sessions = {
            let registry = self.registry.lock().await;
            registry.by_id.values().cloned().collect::<Vec<_>>()
        };
        let mut infos = Vec::with_capacity(sessions.len());
        for session in sessions {
            infos.push(session.info.read().await.clone());
        }
        infos.sort_by(|left, right| left.host.cmp(&right.host));
        infos
    }

    pub(crate) async fn get(&self, id: &str) -> Option<RemoteSessionInfo> {
        let session = {
            let registry = self.registry.lock().await;
            registry.by_id.get(id).cloned()
        }?;
        let info = session.info.read().await.clone();
        Some(info)
    }

    pub(crate) async fn create(
        &self,
        host: String,
        preferences: RemoteUiPreferences,
        gateway_port: Option<u16>,
    ) -> Result<(bool, RemoteSessionInfo)> {
        let mut registry = self.registry.lock().await;
        if let Some(id) = registry.by_host.get(&host) {
            if let Some(session) = registry.by_id.get(id).cloned() {
                drop(registry);
                let reconnect = {
                    let mut info = session.info.write().await;
                    info.ui_preferences = preferences;
                    matches!(info.status, RemoteSessionStatus::Disconnected)
                };
                let info = if reconnect {
                    reconnect_session(session).await
                } else {
                    session.info.read().await.clone()
                };
                return Ok((false, info));
            }
        }

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", gateway_port.unwrap_or(0)))
            .await
            .map_err(|error| {
                if let Some(port) = gateway_port {
                    anyhow!("Could not bind 127.0.0.1:{port}: {error}. Pass a different --port.")
                } else {
                    anyhow!("Could not allocate a local remote-workspace port: {error}")
                }
            })?;
        let port = listener.local_addr()?.port();
        let id = uuid::Uuid::new_v4().to_string();
        let info = RemoteSessionInfo {
            id: id.clone(),
            host: host.clone(),
            user: None,
            status: RemoteSessionStatus::Connecting,
            version: None,
            dashboard_protocol: None,
            gateway_url: format!("http://127.0.0.1:{port}"),
            error: None,
            repair_command: None,
            install_paths: None,
            ui_preferences: preferences,
            can_start_new_host: false,
        };
        let client = crate::net::loopback_client()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .http1_only()
            .build()?;
        let session = Arc::new(RemoteSession {
            target: parse_remote_target(&host),
            client,
            info: RwLock::new(info.clone()),
            route: RwLock::new(None),
            operation: Mutex::new(()),
            connection: Mutex::new(None),
            gateway_task: Mutex::new(None),
            generation: AtomicU64::new(0),
            dev_origin: validated_dev_origin(),
            expected_instance: std::sync::RwLock::new(None),
        });
        registry.by_host.insert(host, id.clone());
        registry.by_id.insert(id, session.clone());
        drop(registry);

        let gateway_session = session.clone();
        let task = tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, gateway_router(gateway_session)).await {
                eprintln!("remote workspace gateway ended: {error}");
            }
        });
        *session.gateway_task.lock().await = Some(task);
        let preparing = session.clone();
        let generation = advance_generation(&session, false);
        tokio::spawn(async move {
            prepare_remote_session(preparing, generation).await;
        });
        Ok((true, info))
    }

    async fn session(&self, id: &str) -> Result<Arc<RemoteSession>> {
        self.registry
            .lock()
            .await
            .by_id
            .get(id)
            .cloned()
            .ok_or_else(|| anyhow!("Remote session not found."))
    }

    pub(crate) async fn reconnect(&self, id: &str) -> Result<RemoteSessionInfo> {
        let session = self.session(id).await?;
        Ok(reconnect_session(session).await)
    }

    pub(crate) async fn disconnect(&self, id: &str) -> Result<RemoteSessionInfo> {
        let session = self.session(id).await?;
        disconnect_session(&session).await;
        let info = session.info.read().await.clone();
        Ok(info)
    }

    pub(crate) async fn shutdown(&self) {
        let sessions = {
            let registry = self.registry.lock().await;
            registry.by_id.values().cloned().collect::<Vec<_>>()
        };
        for session in sessions {
            disconnect_session(&session).await;
            if let Some(task) = session.gateway_task.lock().await.take() {
                task.abort();
            }
        }
    }
}

fn validated_dev_origin() -> Option<String> {
    let value = std::env::var("ORX_UI_DEV_ORIGIN").ok()?;
    let url = reqwest::Url::parse(&value).ok()?;
    let loopback = url
        .host_str()
        .and_then(|host| host.parse::<std::net::IpAddr>().ok())
        .is_some_and(|ip| ip.is_loopback())
        || url.host_str() == Some("localhost");
    (url.scheme() == "http" && loopback && url.path() == "/")
        .then(|| value.trim_end_matches('/').to_string())
}

async fn set_session_state(
    session: &RemoteSession,
    status: RemoteSessionStatus,
    error: Option<String>,
) {
    let mut info = session.info.write().await;
    info.status = status;
    info.error = error;
    info.repair_command = None;
}

async fn set_session_state_if_current(
    session: &RemoteSession,
    generation: u64,
    status: RemoteSessionStatus,
    error: Option<String>,
) -> bool {
    update_session_if_current(session, generation, |info| {
        info.status = status;
        info.error = error;
        info.repair_command = None;
    })
    .await
}

async fn update_session_if_current(
    session: &RemoteSession,
    generation: u64,
    update: impl FnOnce(&mut RemoteSessionInfo),
) -> bool {
    let mut info = session.info.write().await;
    if session.generation.load(Ordering::SeqCst) != generation {
        return false;
    }
    update(&mut info);
    true
}

fn advance_generation(session: &RemoteSession, clear_expected_instance: bool) -> u64 {
    let mut expected = session.expected_instance.write().unwrap();
    if clear_expected_instance {
        *expected = None;
    }
    session.generation.fetch_add(1, Ordering::SeqCst) + 1
}

fn set_expected_instance_if_current(
    session: &RemoteSession,
    generation: u64,
    instance_id: String,
) -> bool {
    let mut expected = session.expected_instance.write().unwrap();
    if session.generation.load(Ordering::SeqCst) != generation {
        return false;
    }
    *expected = Some(instance_id);
    true
}

async fn prepare_remote_session(session: Arc<RemoteSession>, generation: u64) {
    let timed_session = session.clone();
    if tokio::time::timeout(
        PREPARE_TIMEOUT,
        prepare_remote_session_inner(timed_session, generation),
    )
    .await
    .is_err()
    {
        set_session_state_if_current(
            &session,
            generation,
            RemoteSessionStatus::Disconnected,
            Some("Timed out preparing the remote MobileSci host.".into()),
        )
        .await;
    }
}

async fn prepare_remote_session_inner(session: Arc<RemoteSession>, generation: u64) {
    let _operation = session.operation.lock().await;
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    if session.info.read().await.status != RemoteSessionStatus::Connecting {
        return;
    }
    if !set_session_state_if_current(&session, generation, RemoteSessionStatus::Connecting, None)
        .await
    {
        return;
    }
    *session.route.write().await = None;

    let host = session.info.read().await.host.clone();
    let paths = match remote_install_paths(&session.target, &host).await {
        Ok(paths) => paths,
        Err(error) => {
            set_session_state_if_current(
                &session,
                generation,
                RemoteSessionStatus::Disconnected,
                Some(error.to_string()),
            )
            .await;
            return;
        }
    };
    if !update_session_if_current(&session, generation, |info| {
        info.user = Some(paths.user.clone());
    })
    .await
    {
        return;
    }
    let remote_orx_result = find_remote_orx(&session.target, &host).await;
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    let remote_orx = match remote_orx_result {
        Ok(Some(orx)) => orx,
        Ok(None) => {
            let guidance = (crate::telemetry::build_channel() != "production").then(|| {
                "This development build cannot install an unreleased public version. Build this branch for the remote machine and place the binary at the path shown below."
                    .to_string()
            });
            update_session_if_current(&session, generation, |info| {
                info.status = RemoteSessionStatus::NeedsInstall;
                info.error = guidance;
                info.install_paths = Some((&paths).into());
            })
            .await;
            return;
        }
        Err(error) => {
            let repair_command = repair_command_for(&error);
            update_session_if_current(&session, generation, |info| {
                info.status = RemoteSessionStatus::Disconnected;
                info.error = Some(error.to_string());
                info.repair_command = repair_command;
            })
            .await;
            return;
        }
    };
    let expected_instance = session.expected_instance.read().unwrap().clone();
    let running = remote_host_status(&session.target, &remote_orx.path, &paths).await;
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    let running = match running {
        Ok(running) => running,
        Err(error) => {
            set_session_state_if_current(
                &session,
                generation,
                RemoteSessionStatus::Disconnected,
                Some(error.to_string()),
            )
            .await;
            return;
        }
    };
    let descriptor = if let Some(descriptor) = running {
        if expected_instance
            .as_deref()
            .is_some_and(|expected| expected != descriptor.instance_id)
        {
            update_session_if_current(&session, generation, |info| {
                info.status = RemoteSessionStatus::Disconnected;
                info.can_start_new_host = true;
                info.error = Some(format!(
                    "{} on {}. Start a new connection explicitly.",
                    crate::commands::remote_host::DIFFERENT_HOST_RUNNING_PREFIX,
                    descriptor.hostname
                ));
            })
            .await;
            return;
        }
        descriptor
    } else {
        let protocol =
            match remote_dashboard_protocol(&session.target, &host, &remote_orx.path).await {
                Ok(protocol) => protocol,
                Err(error) => {
                    set_session_state_if_current(
                        &session,
                        generation,
                        RemoteSessionStatus::Disconnected,
                        Some(error.to_string()),
                    )
                    .await;
                    return;
                }
            };
        if protocol != Some(DASHBOARD_PROTOCOL) {
            let mut update_paths = paths.clone();
            update_paths.binary = remote_orx.path.clone();
            let message = protocol
                .filter(|protocol| *protocol > DASHBOARD_PROTOCOL)
                .map(|_| "This remote MobileSci is newer than the local app. Update MobileSci locally, then reconnect.".to_string())
                .or_else(|| (crate::telemetry::build_channel() != "production").then(|| {
                    "This development build cannot install an unreleased public version. Build this branch for the remote machine and replace the binary at the path shown below."
                        .to_string()
                }));
            update_session_if_current(&session, generation, |info| {
                info.status = RemoteSessionStatus::NeedsUpdate;
                info.error = message;
                info.version = Some(remote_orx.version.clone());
                info.dashboard_protocol = protocol;
                info.install_paths = Some((&update_paths).into());
            })
            .await;
            return;
        }
        match ensure_remote_host(
            &session.target,
            &remote_orx.path,
            &paths,
            expected_instance.as_deref(),
        )
        .await
        {
            Ok(descriptor) => descriptor,
            Err(error) => {
                let error = error.to_string();
                update_session_if_current(&session, generation, |info| {
                    info.status = RemoteSessionStatus::Disconnected;
                    info.can_start_new_host =
                        can_start_new_host(&error, expected_instance.is_some());
                    info.error = Some(error);
                })
                .await;
                return;
            }
        }
    };
    if descriptor.control_protocol != CONTROL_PROTOCOL {
        set_session_state_if_current(
            &session,
            generation,
            RemoteSessionStatus::Disconnected,
            Some("The running MobileSci host uses an incompatible control protocol.".into()),
        )
        .await;
        return;
    }
    let protocol = Some(descriptor.dashboard_protocol);
    if !update_session_if_current(&session, generation, |info| {
        info.version = Some(descriptor.version.clone());
        info.dashboard_protocol = protocol;
    })
    .await
    {
        return;
    }
    if protocol != Some(DASHBOARD_PROTOCOL) {
        let message = protocol
            .filter(|protocol| *protocol > DASHBOARD_PROTOCOL)
            .map(|_| "This remote MobileSci is newer than the local app. Update MobileSci locally, then reconnect.".to_string())
            .or_else(|| Some("The running MobileSci host uses an older dashboard protocol. Stop it before updating the remote binary.".to_string()));
        update_session_if_current(&session, generation, |info| {
            info.status = RemoteSessionStatus::NeedsUpdate;
            info.error = message;
            info.install_paths = None;
        })
        .await;
        return;
    }
    if !set_expected_instance_if_current(&session, generation, descriptor.instance_id.clone()) {
        return;
    }
    update_session_if_current(&session, generation, |info| {
        info.install_paths = None;
        info.can_start_new_host = false;
    })
    .await;
    start_connection(
        session.clone(),
        remote_orx,
        paths,
        descriptor,
        generation,
        false,
    )
    .await;
}

async fn install_and_connect(
    session: Arc<RemoteSession>,
    requested: RemoteInstallPathsInfo,
) -> Result<RemoteSessionInfo> {
    let _operation = session.operation.lock().await;
    let (previous, remote_protocol, update_binary) = {
        let info = session.info.read().await;
        (
            info.status,
            info.dashboard_protocol,
            info.install_paths
                .as_ref()
                .map(|paths| paths.binary.clone()),
        )
    };
    if !matches!(
        previous,
        RemoteSessionStatus::NeedsInstall | RemoteSessionStatus::NeedsUpdate
    ) {
        return Ok(session.info.read().await.clone());
    }
    if remote_protocol.is_some_and(|protocol| protocol > DASHBOARD_PROTOCOL) {
        return Err(anyhow!(
            "This remote MobileSci is newer than the local app. Update MobileSci locally, then reconnect."
        ));
    }
    let update_binary = if previous == RemoteSessionStatus::NeedsUpdate {
        Some(update_binary.ok_or_else(|| {
            anyhow!("Stop the running MobileSci host before updating its binary.")
        })?)
    } else {
        None
    };
    if crate::telemetry::build_channel() != "production" {
        return Err(anyhow!(
            "This development build cannot install an unreleased remote protocol. Build this branch for the remote machine and place the binary at the selected path."
        ));
    }
    let generation = advance_generation(&session, false);
    let host = session.info.read().await.host.clone();
    if !set_session_state_if_current(&session, generation, RemoteSessionStatus::Applying, None)
        .await
    {
        return Ok(session.info.read().await.clone());
    }
    let result = tokio::time::timeout(INSTALL_TIMEOUT, async {
        let current = remote_install_paths(&session.target, &host).await?;
        let paths = install_paths_for_request(current, requested, update_binary);
        save_remote_install_paths(&session.target, &host, &paths).await?;
        let remote_orx = install_remote_orx(&session.target, &host, &paths).await?;
        let protocol = remote_dashboard_protocol(&session.target, &host, &remote_orx.path).await?;
        Ok::<_, crate::error::Error>((paths, remote_orx, protocol))
    })
    .await
    .map_err(|_| anyhow!("Timed out installing MobileSci on '{host}'."))
    .and_then(|result| result);
    let (paths, remote_orx, protocol) = match result {
        Ok(result) => result,
        Err(error) => {
            let repair_command = repair_command_for(&error);
            update_session_if_current(&session, generation, |info| {
                info.status = RemoteSessionStatus::Disconnected;
                info.error = Some(error.to_string());
                info.repair_command = repair_command;
            })
            .await;
            return Err(error);
        }
    };
    if session.generation.load(Ordering::SeqCst) != generation {
        return Ok(session.info.read().await.clone());
    }
    if protocol != Some(DASHBOARD_PROTOCOL) {
        set_session_state_if_current(
            &session,
            generation,
            RemoteSessionStatus::Disconnected,
            Some("The installed remote binary does not support this dashboard protocol.".into()),
        )
        .await;
        return Err(anyhow!("The installed remote binary is incompatible."));
    }
    {
        let mut info = session.info.write().await;
        if session.generation.load(Ordering::SeqCst) != generation {
            return Ok(info.clone());
        }
        info.version = Some(remote_orx.version.clone());
        info.dashboard_protocol = protocol;
        info.install_paths = None;
    }
    let descriptor = match ensure_remote_host(&session.target, &remote_orx.path, &paths, None).await
    {
        Ok(descriptor) => descriptor,
        Err(error) => {
            set_session_state_if_current(
                &session,
                generation,
                RemoteSessionStatus::Disconnected,
                Some(error.to_string()),
            )
            .await;
            return Err(error);
        }
    };
    if !set_expected_instance_if_current(&session, generation, descriptor.instance_id.clone()) {
        return Ok(session.info.read().await.clone());
    }
    start_connection(
        session.clone(),
        remote_orx,
        paths,
        descriptor,
        generation,
        false,
    )
    .await;
    Ok(session.info.read().await.clone())
}

async fn start_connection(
    session: Arc<RemoteSession>,
    remote_orx: RemoteOrx,
    paths: RemoteInstallPaths,
    descriptor: HostDescriptor,
    generation: u64,
    reconnecting: bool,
) {
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    let mut connection = session.connection.lock().await;
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    if let Some(control) = connection.take() {
        stop_connection(control).await;
    }
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    if !set_session_state_if_current(
        &session,
        generation,
        if reconnecting {
            RemoteSessionStatus::Reconnecting
        } else {
            RemoteSessionStatus::Connecting
        },
        None,
    )
    .await
    {
        return;
    }
    let (cancel, cancelled) = watch::channel(false);
    let task_session = session.clone();
    let task = tokio::spawn(async move {
        supervise_connection(
            task_session,
            remote_orx,
            paths,
            descriptor,
            generation,
            cancelled,
        )
        .await;
    });
    *connection = Some(ConnectionControl { cancel, task });
}

async fn disconnect_session(session: &Arc<RemoteSession>) -> u64 {
    let generation = advance_generation(session, false);
    if let Some(control) = session.connection.lock().await.take() {
        stop_connection(control).await;
    }
    *session.route.write().await = None;
    set_session_state(session, RemoteSessionStatus::Disconnected, None).await;
    generation
}

async fn reconnect_session(session: Arc<RemoteSession>) -> RemoteSessionInfo {
    reconnect_session_inner(session, false).await
}

async fn reconnect_session_inner(
    session: Arc<RemoteSession>,
    clear_expected_instance: bool,
) -> RemoteSessionInfo {
    let generation = {
        let mut info = session.info.write().await;
        if !matches!(
            info.status,
            RemoteSessionStatus::Disconnected
                | RemoteSessionStatus::NeedsInstall
                | RemoteSessionStatus::NeedsUpdate
        ) {
            return info.clone();
        }
        info.status = RemoteSessionStatus::Connecting;
        info.error = None;
        advance_generation(&session, clear_expected_instance)
    };
    let reconnecting = session.clone();
    tokio::spawn(async move {
        prepare_remote_session(reconnecting, generation).await;
    });
    session.info.read().await.clone()
}

async fn stop_connection(control: ConnectionControl) {
    let _ = control.cancel.send(true);
    let mut task = control.task;
    if tokio::time::timeout(Duration::from_secs(10), &mut task)
        .await
        .is_err()
    {
        task.abort();
    }
}

async fn supervise_connection(
    session: Arc<RemoteSession>,
    remote_orx: RemoteOrx,
    paths: RemoteInstallPaths,
    descriptor: HostDescriptor,
    generation: u64,
    cancelled: watch::Receiver<bool>,
) {
    const BACKOFF: [u64; 5] = [1, 2, 5, 10, 20];
    let mut retry = 0_usize;
    loop {
        if *cancelled.borrow() || session.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        if retry > 0
            && !set_session_state_if_current(
                &session,
                generation,
                RemoteSessionStatus::Reconnecting,
                None,
            )
            .await
        {
            return;
        }
        match connect_once(
            &session,
            &remote_orx,
            &paths,
            &descriptor,
            generation,
            cancelled.clone(),
            retry > 0,
        )
        .await
        {
            ConnectionEnd::Cancelled => return,
            ConnectionEnd::Terminal(error) => {
                *session.route.write().await = None;
                update_session_if_current(&session, generation, |info| {
                    info.status = RemoteSessionStatus::Disconnected;
                    info.can_start_new_host = can_start_new_host(&error, true);
                    info.error = Some(error);
                })
                .await;
                return;
            }
            ConnectionEnd::Retryable(error) => {
                *session.route.write().await = None;
                if !set_session_state_if_current(
                    &session,
                    generation,
                    RemoteSessionStatus::Reconnecting,
                    (!error.is_empty()).then_some(error),
                )
                .await
                {
                    return;
                }
                let delay = BACKOFF[retry.min(BACKOFF.len() - 1)];
                retry += 1;
                let mut wait_cancel = cancelled.clone();
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
                    changed = wait_cancel.changed() => {
                        if changed.is_err() || *wait_cancel.borrow() { return; }
                    }
                }
            }
        }
    }
}

enum ConnectionEnd {
    Cancelled,
    Retryable(String),
    Terminal(String),
}

async fn connect_once(
    session: &RemoteSession,
    remote_orx: &RemoteOrx,
    paths: &RemoteInstallPaths,
    expected: &HostDescriptor,
    generation: u64,
    mut cancelled: watch::Receiver<bool>,
    retrying: bool,
) -> ConnectionEnd {
    let descriptor = match ensure_remote_host(
        &session.target,
        &remote_orx.path,
        paths,
        Some(&expected.instance_id),
    )
    .await
    {
        Ok(descriptor) => descriptor,
        Err(error) => {
            let error = error.to_string();
            return if retrying && retryable_ssh_transport_error(&error) {
                ConnectionEnd::Retryable(error)
            } else {
                ConnectionEnd::Terminal(error)
            };
        }
    };
    let local_port = match reserve_loopback_port() {
        Ok(port) => port,
        Err(error) => return ConnectionEnd::Terminal(error.to_string()),
    };
    let token = format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
    let forward = forward_spec(local_port, descriptor.port);
    let remote_cmd = match remote_attach_cmd(&remote_orx.path, &descriptor.instance_id, paths) {
        Ok(command) => command,
        Err(error) => return ConnectionEnd::Terminal(error.to_string()),
    };
    let mut command = match ssh_forward_command(&session.target, &forward, &remote_cmd) {
        Ok(command) => command,
        Err(error) => return ConnectionEnd::Terminal(error.to_string()),
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let error = ssh_spawn_error(error, "remote access").to_string();
            return ConnectionEnd::Terminal(error);
        }
    };
    let mut stdin = match child.stdin.take() {
        Some(stdin) => stdin,
        None => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return ConnectionEnd::Terminal("Could not open the SSH session input.".into());
        }
    };
    if tokio::io::AsyncWriteExt::write_all(&mut stdin, format!("{token}\n").as_bytes())
        .await
        .is_err()
        || tokio::io::AsyncWriteExt::flush(&mut stdin).await.is_err()
    {
        let _ = child.start_kill();
        let _ = child.wait().await;
        return ConnectionEnd::Terminal(
            "Could not authenticate the remote MobileSci process.".into(),
        );
    }
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return ConnectionEnd::Terminal("Could not read remote MobileSci startup.".into());
        }
    };
    let mut reader = tokio::io::BufReader::new(stdout);
    let ready = async {
        let mut bytes = 0_usize;
        loop {
            let mut line = String::new();
            let read = tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line).await?;
            if read == 0 {
                return Ok::<bool, std::io::Error>(false);
            }
            bytes += read;
            if bytes > 64 * 1024 {
                return Ok(false);
            }
            if line.trim() == ATTACHED_MARKER {
                return Ok(true);
            }
        }
    };
    let ready = tokio::select! {
        result = tokio::time::timeout(HEALTH_TIMEOUT, ready) => matches!(result, Ok(Ok(true))),
        changed = cancelled.changed() => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return if changed.is_ok() && *cancelled.borrow() { ConnectionEnd::Cancelled } else { ConnectionEnd::Terminal("Remote session cancelled.".into()) };
        }
    };
    if !ready {
        let _ = child.start_kill();
        let _ = child.wait().await;
        let error = "SSH closed before the remote dashboard became ready.".into();
        return if retrying {
            ConnectionEnd::Retryable(error)
        } else {
            ConnectionEnd::Terminal(error)
        };
    }
    if let Err(error) = authenticated_health(&session.client, local_port, &token, &descriptor).await
    {
        let _ = child.start_kill();
        let _ = child.wait().await;
        // A host too busy to answer in time is still the one we expected.
        let busy = retrying && error.is::<tokio::time::error::Elapsed>();
        let error = error.to_string();
        return if busy {
            ConnectionEnd::Retryable(error)
        } else {
            ConnectionEnd::Terminal(error)
        };
    }
    if session.generation.load(Ordering::SeqCst) != generation {
        let _ = child.start_kill();
        let _ = child.wait().await;
        return ConnectionEnd::Cancelled;
    }
    tokio::spawn(async move {
        let mut sink = tokio::io::sink();
        let _ = tokio::io::copy(&mut reader, &mut sink).await;
    });
    *session.route.write().await = Some(UpstreamRoute {
        port: local_port,
        token,
    });
    if !set_session_state_if_current(session, generation, RemoteSessionStatus::Connected, None)
        .await
    {
        *session.route.write().await = None;
        let _ = child.start_kill();
        let _ = child.wait().await;
        return ConnectionEnd::Cancelled;
    }

    let sharing = crate::jobs::ssh::setup_connection_sharing(&session.target);
    tokio::pin!(sharing);
    let mut sharing_pending = true;
    let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            warning = &mut sharing, if sharing_pending => {
                sharing_pending = false;
                if let Some(warning) = warning {
                    eprintln!("orx: warning: {warning}");
                }
            }
            status = child.wait() => {
                return ConnectionEnd::Retryable(match status {
                    Ok(status) => format!("SSH connection ended ({status})."),
                    Err(error) => format!("Could not wait for SSH: {error}"),
                });
            }
            _ = heartbeat.tick() => {
                if tokio::io::AsyncWriteExt::write_all(&mut stdin, b"ping\n").await.is_err()
                    || tokio::io::AsyncWriteExt::flush(&mut stdin).await.is_err()
                {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    return ConnectionEnd::Retryable("The SSH heartbeat failed.".into());
                }
            }
            changed = cancelled.changed() => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return if changed.is_ok() && *cancelled.borrow() {
                    ConnectionEnd::Cancelled
                } else {
                    ConnectionEnd::Retryable("Remote session cancelled.".into())
                };
            }
        }
    }
}

fn retryable_ssh_transport_error(error: &str) -> bool {
    // A busy host that misses the control timeout is still running; give it another chance.
    if error.contains(HOST_NOT_RESPONDING) {
        return true;
    }
    error.contains("failed (exit 255)")
        && ![
            "Permission denied",
            "Host key verification failed",
            "REMOTE HOST IDENTIFICATION HAS CHANGED",
            "No matching host key",
            "no matching host key",
            "Too many authentication failures",
        ]
        .iter()
        .any(|terminal| error.contains(terminal))
}

fn can_start_new_host(error: &str, expected_instance: bool) -> bool {
    expected_instance
        && (error.contains(crate::commands::remote_host::EXPECTED_HOST_NOT_RUNNING)
            || error.contains(crate::commands::remote_host::DIFFERENT_HOST_RUNNING_PREFIX))
}

fn reserve_loopback_port() -> Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

async fn authenticated_health(
    client: &reqwest::Client,
    port: u16,
    token: &str,
    expected: &HostDescriptor,
) -> Result<()> {
    let response = tokio::time::timeout(
        Duration::from_secs(5),
        client
            .get(format!("http://127.0.0.1:{port}/api/health"))
            .bearer_auth(token)
            .send(),
    )
    .await
    .map_err(|elapsed| {
        crate::error::Error::new(elapsed)
            .context("Timed out checking the remote MobileSci process.")
    })??;
    let health = response.json::<serde_json::Value>().await?;
    if health.get("ok").and_then(serde_json::Value::as_bool) != Some(true)
        || health.get("version").and_then(serde_json::Value::as_str)
            != Some(expected.version.as_str())
        || health
            .get("dashboardProtocol")
            .and_then(serde_json::Value::as_u64)
            != Some(u64::from(DASHBOARD_PROTOCOL))
        || health.get("instanceId").and_then(serde_json::Value::as_str)
            != Some(expected.instance_id.as_str())
    {
        return Err(anyhow!(
            "The remote MobileSci health response is incompatible."
        ));
    }
    Ok(())
}

mod gateway;
mod probe;
#[cfg(test)]
mod tests;

use gateway::gateway_router;
pub(crate) use gateway::loopback_guard;
use probe::*;

pub async fn run(host: &str, args: UpArgs) -> Result<()> {
    let manager = RemoteSessionManager::new();
    eprintln!("orx up --remote: preparing {host}…");
    let (_, session) = manager
        .create(
            host.to_string(),
            RemoteUiPreferences::default(),
            Some(args.port),
        )
        .await?;
    let session = loop {
        let current = manager
            .get(&session.id)
            .await
            .ok_or_else(|| anyhow!("Remote session ended before it started."))?;
        match current.status {
            RemoteSessionStatus::Connected => break current,
            RemoteSessionStatus::NeedsInstall => {
                return Err(anyhow!(
                    "MobileSci is not installed for {} on {host}. Open the local dashboard to install it with configurable paths.",
                    current.user.as_deref().unwrap_or("the selected user")
                ));
            }
            RemoteSessionStatus::NeedsUpdate => {
                return Err(anyhow!(
                    "MobileSci on {host} does not support dashboard protocol {DASHBOARD_PROTOCOL}. Update it from the local dashboard."
                ));
            }
            RemoteSessionStatus::Disconnected => {
                return Err(anyhow!(
                    "Could not open {host}: {}",
                    current
                        .error
                        .as_deref()
                        .unwrap_or("remote connection failed")
                ));
            }
            _ => tokio::time::sleep(Duration::from_millis(200)).await,
        }
    };
    eprintln!("orx up --remote: dashboard on {}", session.gateway_url);
    if !args.no_browser {
        browser::open_dashboard(&session.gateway_url, crate::telemetry::UpLaunchMode::Remote);
    }
    eprintln!("orx up --remote: press Ctrl-C to stop.");
    let _ = tokio::signal::ctrl_c().await;
    manager.shutdown().await;
    Ok(())
}
