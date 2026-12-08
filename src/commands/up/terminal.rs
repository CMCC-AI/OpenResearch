use super::*;

// --- ssh hosts & terminals ----------------------------------------------------

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SshConnectBackend {
    Ssh,
    Slurm,
}

#[derive(Deserialize)]
pub(crate) struct SshConnectReq {
    pub(crate) host: String,
    pub(crate) backend: SshConnectBackend,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(super) enum SshTerminalInput {
    Resize { cols: u16, rows: u16 },
}

pub(super) enum PtyEvent {
    Output(Vec<u8>),
    Eof,
    Exit(std::result::Result<portable_pty::ExitStatus, String>),
}

pub(super) struct PtySession {
    pub(super) master: Box<dyn MasterPty + Send>,
    pub(super) input: std::sync::mpsc::Sender<Vec<u8>>,
    pub(super) events: mpsc::Receiver<PtyEvent>,
    pub(super) kill: std::sync::mpsc::Sender<()>,
}

struct PtyChildGuard {
    kill: std::sync::mpsc::Sender<()>,
    running: bool,
}

impl Drop for PtyChildGuard {
    fn drop(&mut self) {
        if self.running {
            let _ = self.kill.send(());
        }
    }
}

pub(super) fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    origin == format!("http://{host}") || origin == format!("https://{host}")
}

pub(super) fn ssh_connect_failure(host: &str, error: String) -> SshHostTest {
    SshHostTest {
        host: host.to_string(),
        reachable: false,
        tools_found: false,
        missing_tools: Vec::new(),
        error: Some(error),
        tested_at: now_ms(),
    }
}

async fn send_ssh_connect_error(
    socket: &mut WebSocket,
    host: &str,
    backend: SshConnectBackend,
    error: String,
) {
    if matches!(backend, SshConnectBackend::Ssh) {
        record_ssh_host_test(&ssh_connect_failure(host, error.clone())).await;
    }
    let _ = socket
        .send(Message::Text(
            json!({ "type": "error", "error": error })
                .to_string()
                .into(),
        ))
        .await;
    close_socket(socket).await;
}

pub(crate) async fn ssh_connect(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Query(req): Query<SshConnectReq>,
) -> Response {
    let target = crate::jobs::ssh::SshTarget::alias(req.host.trim());
    ssh_connect_to_target(headers, ws, req, target).await
}

pub(crate) async fn ssh_connect_to_target(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    req: SshConnectReq,
    target: crate::jobs::ssh::SshTarget,
) -> Response {
    if !same_origin(&headers) {
        return ApiError(StatusCode::FORBIDDEN, "SSH terminal origin rejected".into())
            .into_response();
    }
    let host = req.host.trim().to_string();
    if host.is_empty() {
        return bad_request("host is required").into_response();
    }
    let active = Active::new();
    ws.on_upgrade(move |socket| async move {
        let _active = active;
        ssh_connect_socket(socket, host, req.backend, target).await
    })
}

/// Open a terminal that SSHes to `target` and runs a fixed `command`. Used by
/// the remote gateway's repair flow: the command is server-derived, so unlike
/// [`ssh_connect_to_target`] the client never supplies it, and no preflight
/// runs afterwards.
pub(crate) async fn ssh_run_to_target(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    host: String,
    target: crate::jobs::ssh::SshTarget,
    command: String,
) -> Response {
    if !same_origin(&headers) {
        return ApiError(StatusCode::FORBIDDEN, "SSH terminal origin rejected".into())
            .into_response();
    }
    let active = Active::new();
    ws.on_upgrade(move |socket| async move {
        let _active = active;
        ssh_run_socket(socket, host, target, command).await
    })
}

pub(super) const DEFAULT_PTY_SIZE: PtySize = PtySize {
    rows: 24,
    cols: 80,
    pixel_width: 0,
    pixel_height: 0,
};

pub(super) fn start_pty(program: &str, args: Vec<String>) -> Result<PtySession> {
    start_pty_with_env(program, args, &[], DEFAULT_PTY_SIZE, None)
}

pub(super) fn start_pty_with_env(
    program: &str,
    args: Vec<String>,
    env: &[(&str, std::ffi::OsString)],
    size: PtySize,
    cwd: Option<&std::path::Path>,
) -> Result<PtySession> {
    use std::io::{Read as _, Write as _};

    let pair = native_pty_system().openpty(size)?;
    let mut command = CommandBuilder::new(program);
    command.args(args);
    // App mode never puts the imported shell env into the process env, so a
    // child sees launchd's PATH and config dirs unless they are exported here.
    if let Some(path) = local::shell_env::search_path() {
        command.env("PATH", path);
    }
    local::shell_env::export_to(|key, value| command.env(key, value));
    for (key, value) in local::shell_env::host_gui_env() {
        match value {
            Some(value) => command.env(key, value),
            None => command.env_remove(key),
        }
    }
    command.env("TERM", "xterm-256color");
    command.env_remove("NO_COLOR");
    command.env_remove("FORCE_COLOR");
    if let Some(cwd) = cwd {
        command.cwd(cwd);
    }
    for (key, value) in env {
        command.env(key, value);
    }
    if program == "ssh" {
        command.env("ORX_SSH_PROBE", "1");
    }
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let (input_tx, input_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let (kill_tx, kill_rx) = std::sync::mpsc::channel();
    let (event_tx, event_rx) = mpsc::channel(64);

    // ConPTY asks where the cursor is and holds the child's output, and its own
    // exit, until a terminal answers; a client that leaves first is answered here.
    let cursor_query_pending = Arc::new(AtomicBool::new(false));
    let query_seen = cursor_query_pending.clone();
    let output_tx = event_tx.clone();
    std::thread::spawn(move || {
        let mut buf = [0; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if buf[..n].windows(4).any(|bytes| bytes == b"\x1b[6n") {
                        query_seen.store(true, Ordering::SeqCst);
                    }
                    if output_tx
                        .blocking_send(PtyEvent::Output(buf[..n].to_vec()))
                        .is_err()
                    {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = output_tx.blocking_send(PtyEvent::Eof);
    });
    std::thread::spawn(move || {
        while let Ok(bytes) = input_rx.recv() {
            cursor_query_pending.store(false, Ordering::SeqCst);
            if writer
                .write_all(&bytes)
                .and_then(|_| writer.flush())
                .is_err()
            {
                return;
            }
        }
        if cursor_query_pending.load(Ordering::SeqCst) {
            let _ = writer.write_all(b"\x1b[1;1R").and_then(|_| writer.flush());
        }
    });
    std::thread::spawn(move || loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let _ = event_tx.blocking_send(PtyEvent::Exit(Ok(status)));
                return;
            }
            Err(error) => {
                let _ = event_tx.blocking_send(PtyEvent::Exit(Err(error.to_string())));
                return;
            }
            Ok(None) => {}
        }
        match kill_rx.recv_timeout(Duration::from_millis(50)) {
            Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                let status = child
                    .kill()
                    .and_then(|_| child.wait())
                    .map_err(|error| error.to_string());
                let _ = event_tx.blocking_send(PtyEvent::Exit(status));
                return;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
    });

    Ok(PtySession {
        master: pair.master,
        input: input_tx,
        events: event_rx,
        kill: kill_tx,
    })
}

async fn ssh_connect_socket(
    mut socket: WebSocket,
    host: String,
    backend: SshConnectBackend,
    target: crate::jobs::ssh::SshTarget,
) {
    let connection = match crate::jobs::ssh::interactive_args(&target, None, None).await {
        Ok(connection) => connection,
        Err(error) => {
            send_ssh_connect_error(&mut socket, &host, backend, error.to_string()).await;
            return;
        }
    };
    let args = connection.args.clone();
    let session = match tokio::task::spawn_blocking(move || start_pty("ssh", args)).await {
        Ok(Ok(session)) => session,
        Ok(Err(error)) => {
            send_ssh_connect_error(&mut socket, &host, backend, error.to_string()).await;
            return;
        }
        Err(error) => {
            send_ssh_connect_error(
                &mut socket,
                &host,
                backend,
                format!("SSH terminal task failed: {error}"),
            )
            .await;
            return;
        }
    };
    let mut size = DEFAULT_PTY_SIZE;
    let Some(status) = relay_pty(&mut socket, session, None, &mut size, None).await else {
        return;
    };

    match status {
        Ok(status) if status.success() => {
            if let Some(warning) = crate::jobs::ssh::setup_connection_sharing(&target).await {
                let _ = socket
                    .send(Message::Binary(
                        format!("\r\norx: warning: {warning}\r\n")
                            .into_bytes()
                            .into(),
                    ))
                    .await;
            }
        }
        Ok(status) => {
            send_ssh_connect_error(
                &mut socket,
                &host,
                backend,
                format!("ssh {host} exited with code {}", status.exit_code()),
            )
            .await;
            return;
        }
        Err(error) => {
            send_ssh_connect_error(&mut socket, &host, backend, error).await;
            return;
        }
    }

    drop(connection);
    let (backend_name, result, ssh_test) = match backend {
        SshConnectBackend::Ssh => {
            let test = probe_ssh_host_preflight(host.clone()).await;
            let result = json!(&test);
            ("ssh", result, Some(test))
        }
        SshConnectBackend::Slurm => {
            let result = crate::jobs::slurm::preflight(&host).await;
            ("slurm", slurm_preflight_value(&result), None)
        }
    };
    if socket
        .send(Message::Text(
            json!({ "type": "complete", "backend": backend_name, "result": result })
                .to_string()
                .into(),
        ))
        .await
        .is_ok()
    {
        if let Some(test) = ssh_test {
            record_ssh_host_test(&test).await;
        }
        close_socket(&mut socket).await;
    }
}

async fn send_ws_error(socket: &mut WebSocket, error: String) {
    let _ = socket
        .send(Message::Text(
            json!({ "type": "error", "error": error })
                .to_string()
                .into(),
        ))
        .await;
    close_socket(socket).await;
}

async fn ssh_run_socket(
    mut socket: WebSocket,
    host: String,
    target: crate::jobs::ssh::SshTarget,
    command: String,
) {
    let connection = match crate::jobs::ssh::interactive_args(&target, None, Some(command)).await {
        Ok(connection) => connection,
        Err(error) => {
            send_ws_error(&mut socket, error.to_string()).await;
            return;
        }
    };
    let args = connection.args.clone();
    let session = match tokio::task::spawn_blocking(move || start_pty("ssh", args)).await {
        Ok(Ok(session)) => session,
        Ok(Err(error)) => {
            send_ws_error(&mut socket, error.to_string()).await;
            return;
        }
        Err(error) => {
            send_ws_error(&mut socket, format!("SSH terminal task failed: {error}")).await;
            return;
        }
    };
    let mut size = DEFAULT_PTY_SIZE;
    let Some(status) = relay_pty(&mut socket, session, None, &mut size, None).await else {
        return;
    };

    match status {
        Ok(status) if status.success() => {
            if let Some(warning) = crate::jobs::ssh::setup_connection_sharing(&target).await {
                let _ = socket
                    .send(Message::Binary(
                        format!("\r\norx: warning: {warning}\r\n")
                            .into_bytes()
                            .into(),
                    ))
                    .await;
            }
            if socket
                .send(Message::Text(
                    json!({ "type": "complete" }).to_string().into(),
                ))
                .await
                .is_ok()
            {
                close_socket(&mut socket).await;
            }
        }
        Ok(status) => {
            send_ws_error(
                &mut socket,
                format!("ssh {host} exited with code {}", status.exit_code()),
            )
            .await;
        }
        Err(error) => {
            send_ws_error(&mut socket, error).await;
        }
    }
}

/// Record a client resize message in `size`; false when it is not one.
pub(super) fn apply_resize(size: &mut PtySize, text: &str) -> bool {
    match serde_json::from_str(text) {
        Ok(SshTerminalInput::Resize { cols, rows }) if cols > 0 && rows > 0 => {
            size.rows = rows;
            size.cols = cols;
            true
        }
        _ => false,
    }
}

/// Relay one PTY session; `size` follows the client's resizes so a session
/// started afterwards can open at the terminal's real dimensions.
pub(super) async fn relay_pty(
    socket: &mut WebSocket,
    session: PtySession,
    mut output: Option<&mut String>,
    size: &mut PtySize,
    completed: Option<fn(&str) -> bool>,
) -> Option<std::result::Result<portable_pty::ExitStatus, String>> {
    let PtySession {
        master,
        input,
        mut events,
        kill,
    } = session;
    let mut child = PtyChildGuard {
        kill,
        running: true,
    };

    let status = loop {
        tokio::select! {
            event = events.recv() => match event {
                Some(PtyEvent::Output(bytes)) => {
                    if let Some(output) = output.as_deref_mut() { harness_setup::append_output(output, &bytes); }
                    if socket.send(Message::Binary(bytes.into())).await.is_err() {
                        return None;
                    }
                    if let (Some(completed), Some(output)) = (completed, output.as_deref()) {
                        if completed(output) {
                            return Some(Ok(portable_pty::ExitStatus::with_exit_code(0)));
                        }
                    }
                }
                Some(PtyEvent::Eof) => {} // EOF alone is not the child's exit status.
                Some(PtyEvent::Exit(status)) => {
                    child.running = false;
                    break status;
                }
                None => break Err("Terminal ended without an exit status".into()),
            },
            message = socket.recv() => match message {
                Some(Ok(Message::Binary(bytes))) => {
                    if input.send(bytes.to_vec()).is_err() {
                        break Err("Terminal input closed".into());
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    if apply_resize(size, &text) {
                        let _ = master.resize(*size);
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return None,
                Some(Ok(_)) => {}
            }
        }
    };
    // The waiter and PTY reader run on separate threads. Drain the final bytes
    // briefly so the last diagnostic reaches the terminal before completion.
    while let Ok(Some(event)) =
        tokio::time::timeout(Duration::from_millis(100), events.recv()).await
    {
        match event {
            PtyEvent::Output(bytes) => {
                if let Some(output) = output.as_deref_mut() {
                    harness_setup::append_output(output, &bytes);
                }
                if socket.send(Message::Binary(bytes.into())).await.is_err() {
                    return None;
                }
            }
            PtyEvent::Eof | PtyEvent::Exit(_) => break,
        }
    }

    Some(status)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectTerminalReq {
    session_id: Option<String>,
}

pub(super) async fn project_terminal(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Path(id): Path<String>,
    Query(req): Query<ProjectTerminalReq>,
) -> Response {
    if let Some(rejected) = reject_cross_origin(&headers) {
        return rejected;
    }
    let active = Active::new();
    ws.on_upgrade(move |mut socket| async move {
        let _active = active;
        let mut size = DEFAULT_PTY_SIZE;
        let started = tokio::task::spawn_blocking(move || {
            let root = project_terminal_root(&id, req.session_id.as_deref())?;
            let (shell, args) = interactive_shell();
            start_pty_with_env(&shell, args, &[], size, Some(&root))
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|result| result);
        let session = match started {
            Ok(session) => session,
            Err(error) => {
                send_terminal_error(&mut socket, error).await;
                return;
            }
        };
        let Some(status) = relay_pty(&mut socket, session, None, &mut size, None).await else {
            return;
        };
        match status {
            Ok(status) => {
                let message = json!({ "type": "exit", "code": status.exit_code() });
                let _ = socket.send(Message::Text(message.to_string().into())).await;
                close_socket(&mut socket).await;
            }
            Err(error) => send_terminal_error(&mut socket, anyhow!(error)).await,
        }
    })
}

/// The session worktree or, without a session, the project clone.
fn project_terminal_root(project_id: &str, session_id: Option<&str>) -> Result<std::path::PathBuf> {
    let store = Store::open()?;
    let project = store
        .get_local_project(project_id)?
        .ok_or_else(|| anyhow!("project not found"))?;
    let session_id = session_id.map(str::trim).filter(|s| !s.is_empty());
    let root = match session_id {
        Some(session_id) => {
            let session = store
                .get_chat_session(session_id)?
                .filter(|session| session.project_id == project.id)
                .ok_or_else(|| anyhow!("chat session not found"))?;
            session_checkout_root(&store, &project, &session.id)
        }
        None => resolve_checkout_root(&store, &project, None).map(|(root, _)| root),
    };
    root.map_err(|ApiError(_, message)| anyhow!(message))
}

/// The worktree the harness will create on its first turn, so a command run
/// before any message acts on the same checkout the agent sees.
pub(super) fn session_checkout_root(
    store: &Store,
    project: &local::model::LocalProject,
    session_id: &str,
) -> std::result::Result<std::path::PathBuf, ApiError> {
    match local::git::ensure_session_worktree(store, project, session_id) {
        Ok(dir) => Ok(crate::paths::canonicalize(&dir).unwrap_or(dir)),
        Err(error) => {
            eprintln!("orx up: session worktree unavailable, using the clone: {error}");
            resolve_checkout_root(store, project, Some(session_id)).map(|(root, _)| root)
        }
    }
}

pub(super) async fn openresearch_login(headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    openresearch_terminal(headers, ws, vec!["login".into()]).await
}

pub(super) async fn openresearch_ssh_key(headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    openresearch_terminal(headers, ws, vec!["ssh-key".into(), "add".into()]).await
}

async fn openresearch_terminal(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    args: Vec<String>,
) -> Response {
    let program = crate::paths::spawnable_exe()
        .map(|exe| exe.to_string_lossy().into_owned())
        .map_err(anyhow::Error::from);
    command_terminal(&headers, ws, program, args, false).await
}

/// Commands the settings page may run, keyed by the exact note text. The
/// loopback and origin guards are the security boundary (the session ends in
/// the user's shell anyway); this list only keeps the button honest.
const SETTINGS_COMMANDS: &[(&str, &[&str])] = &[
    ("gh auth login", &["gh", "auth", "login"]),
    ("hf auth login", &["hf", "auth", "login"]),
    ("claude auth status", &["claude", "auth", "status"]),
];

pub(super) fn settings_command(command: &str) -> Option<&'static [&'static str]> {
    SETTINGS_COMMANDS
        .iter()
        .find(|(text, _)| *text == command)
        .map(|(_, argv)| *argv)
}

#[derive(Deserialize)]
pub(super) struct RunSettingsCommandReq {
    command: String,
}

pub(super) async fn run_settings_command(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Query(req): Query<RunSettingsCommandReq>,
) -> Response {
    // Before the allowlist reply, so a cross-origin page learns nothing.
    if let Some(rejected) = reject_cross_origin(&headers) {
        return rejected;
    }
    let Some(argv) = settings_command(req.command.trim()) else {
        return bad_request("command is not runnable from settings").into_response();
    };
    let program = local::shell_env::find_on_path(argv[0])
        .map(|path| path.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!("{} is not installed", argv[0]));
    let args = argv[1..].iter().map(|arg| arg.to_string()).collect();
    command_terminal(&headers, ws, program, args, true).await
}

/// The user's interactive login shell, so follow-up commands see the PATH a
/// fresh terminal would (an installer that just added `~/.local/bin`, say).
fn interactive_shell() -> (String, Vec<String>) {
    if cfg!(windows) {
        let shell = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
        (shell, Vec::new())
    } else {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        (shell, vec!["-i".to_string(), "-l".to_string()])
    }
}

pub(super) fn reject_cross_origin(headers: &HeaderMap) -> Option<Response> {
    (!same_origin(headers))
        .then(|| ApiError(StatusCode::FORBIDDEN, "Terminal origin rejected".into()).into_response())
}

/// Run `program` in a PTY relayed over the websocket. With `shell_after`, a
/// command that ran is followed by the user's interactive shell in the same
/// terminal, at the size the client last reported.
async fn command_terminal(
    headers: &HeaderMap,
    ws: WebSocketUpgrade,
    program: Result<String>,
    args: Vec<String>,
    shell_after: bool,
) -> Response {
    if let Some(rejected) = reject_cross_origin(headers) {
        return rejected;
    }
    let active = Active::new();
    ws.on_upgrade(move |mut socket| async move {
        let _active = active;
        let mut size = DEFAULT_PTY_SIZE;
        let started = match program {
            Ok(program) => spawn_pty(program, args, Vec::new(), size).await,
            Err(error) => Err(error),
        };
        let session = match started {
            Ok(session) => session,
            Err(error) => {
                send_terminal_error(&mut socket, error).await;
                return;
            }
        };
        let Some(status) = relay_pty(&mut socket, session, None, &mut size, None).await else {
            return;
        };
        let result = async {
            let status = status.map_err(|error| anyhow!(error))?;
            anyhow::ensure!(
                status.success(),
                "Command exited with code {}",
                status.exit_code()
            );
            Ok::<_, anyhow::Error>(())
        }
        .await;
        let message = match result {
            Ok(()) => json!({ "type": "complete" }),
            Err(error) => json!({ "type": "error", "error": error.to_string() }),
        };
        if socket
            .send(Message::Text(message.to_string().into()))
            .await
            .is_err()
        {
            return;
        }
        if shell_after {
            continue_in_shell(&mut socket, &mut size, Vec::new()).await;
        } else {
            close_socket(&mut socket).await;
        }
    })
}

/// WebKit drops the final frame of a socket closed without a close handshake,
/// so send Close and wait for the client's before dropping it.
pub(super) async fn close_socket(socket: &mut WebSocket) {
    if socket.send(Message::Close(None)).await.is_err() {
        return;
    }
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

/// Hand the terminal to the user's interactive shell, with any env the command
/// before it needed (OpenCode's isolated store), so follow-ups land in the
/// same place.
pub(super) async fn continue_in_shell(
    socket: &mut WebSocket,
    size: &mut PtySize,
    env: Vec<(&'static str, std::ffi::OsString)>,
) {
    let (shell, args) = interactive_shell();
    match spawn_pty(shell, args, env, *size).await {
        Ok(session) => {
            if relay_pty(socket, session, None, size, None).await.is_some() {
                close_socket(socket).await;
            }
        }
        Err(error) => send_terminal_error(socket, error).await,
    }
}

async fn spawn_pty(
    program: String,
    args: Vec<String>,
    env: Vec<(&'static str, std::ffi::OsString)>,
    size: PtySize,
) -> Result<PtySession> {
    tokio::task::spawn_blocking(move || start_pty_with_env(&program, args, &env, size, None))
        .await?
}

async fn send_terminal_error(socket: &mut WebSocket, error: anyhow::Error) {
    let _ = socket
        .send(Message::Text(
            json!({ "type": "error", "error": error.to_string() })
                .to_string()
                .into(),
        ))
        .await;
    close_socket(socket).await;
}

pub(super) async fn remote_sessions(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "sessions": state.remote_sessions.list().await }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateRemoteSessionReq {
    host: String,
    #[serde(default)]
    ui_preferences: crate::commands::up_remote::RemoteUiPreferences,
}

pub(super) async fn create_remote_session(
    State(state): State<AppState>,
    Json(req): Json<CreateRemoteSessionReq>,
) -> std::result::Result<Response, ApiError> {
    let host = req.host.trim().to_string();
    if host.is_empty() {
        return Err(bad_request("host is required"));
    }
    require_configured_ssh_host(&host).await?;
    let (created, session) = state
        .remote_sessions
        .create(host, req.ui_preferences, None)
        .await?;
    Ok((
        if created {
            StatusCode::ACCEPTED
        } else {
            StatusCode::OK
        },
        Json(json!(session)),
    )
        .into_response())
}

pub(super) async fn remote_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    let session = state
        .remote_sessions
        .get(&id)
        .await
        .ok_or_else(|| not_found("remote session"))?;
    Ok(Json(json!(session)))
}

pub(super) async fn reconnect_remote_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    Ok(Json(json!(state.remote_sessions.reconnect(&id).await?)))
}

pub(super) async fn disconnect_remote_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    Ok(Json(json!(state.remote_sessions.disconnect(&id).await?)))
}
