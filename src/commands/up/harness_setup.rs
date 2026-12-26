use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::Query;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use portable_pty::PtySize;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{bad_request, AppState};

const HARNESS_IDS: &[&str] = &["opencode"];

/// URL and interpreter, kept apart from the rendered command so the runner can
/// fetch to a file so the installer owns the terminal as stdin.
fn unix_bootstrap(harness: &str) -> Option<(&'static str, &'static str)> {
    match harness {
        "opencode" => Some(("https://opencode.ai/install", "bash")),
        _ => None,
    }
}

/// The Windows command, run through PowerShell as written.
fn windows_install_command(harness: &str) -> Option<&'static str> {
    match harness {
        "opencode" => Some(include_str!("install_opencode.ps1")),
        _ => None,
    }
}

/// What the approval dialog shows: the same source and interpreter the runner
/// uses, without its timeout and cleanup flags. Temp destination, since a
/// relative path could clobber.
fn install_command(harness: &str, windows: bool) -> Option<String> {
    if windows {
        return windows_install_command(harness).map(str::to_string);
    }
    let (url, interpreter) = unix_bootstrap(harness)?;
    Some(format!(
        "script=$(mktemp) && curl -fsSL {url} -o \"$script\" && {interpreter} \"$script\""
    ))
}

/// Fetch the bootstrap to a temp file, then run it with the PTY as stdin.
/// `|| exit $?` keeps curl's own code, so a 403 and a timeout stay apart.
#[cfg(not(windows))]
fn unix_install_script(url: &str, interpreter: &str) -> String {
    format!(
        "set -e\n\
         script=$(mktemp \"${{TMPDIR:-/tmp}}/orx-install.XXXXXX\")\n\
         trap 'rm -f \"$script\"' EXIT\n\
         curl -fsSL --retry 2 --retry-connrefused --connect-timeout 20 --max-time 300 \
         '{url}' -o \"$script\" || exit $?\n\
         {interpreter} \"$script\"\n"
    )
}

/// An absolute Windows PowerShell, used when PATH has no `powershell.exe`.
/// A PATH missing `…\\System32\\WindowsPowerShell\\v1.0` otherwise fails every
/// Windows install with `CreateProcessW … (os error 2)` before any installer runs.
#[cfg(windows)]
fn windows_powershell() -> String {
    if crate::local::shell_env::find_on_path("powershell.exe").is_some() {
        return "powershell.exe".into();
    }
    let system_root = crate::local::shell_env::var("SystemRoot")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    let absolute = system_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    if absolute.is_file() {
        return absolute.to_string_lossy().into_owned();
    }
    // Nothing better to try; the spawn error names the real missing file.
    "powershell.exe".into()
}

/// `$LASTEXITCODE` persists from an earlier native call, so reset it or a
/// failing cmdlet exits with its code.
#[cfg(any(windows, test))]
fn windows_install_script(install: &str) -> String {
    format!(
        "$LASTEXITCODE = 0\n{install}\nif (-not $?) {{ if ($LASTEXITCODE) {{ exit $LASTEXITCODE }} else {{ exit 1 }} }}"
    )
}

/// PowerShell's `-EncodedCommand` form: base64 of the script's UTF-16LE.
#[cfg(any(windows, test))]
fn encoded_command(script: &str) -> String {
    use base64::Engine;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn login_command(harness: &str) -> Option<(&'static str, Vec<String>)> {
    match harness {
        "opencode" => Some(("opencode auth login", vec!["auth".into(), "login".into()])),
        _ => None,
    }
}

fn update_command(harness: &str) -> Option<(&'static str, Vec<String>)> {
    match harness {
        "opencode" => Some(("opencode upgrade", vec!["upgrade".into()])),
        _ => None,
    }
}

pub(super) async fn commands() -> Json<Value> {
    let mut result = serde_json::Map::new();
    for &harness in HARNESS_IDS {
        if let (Some(install), Some((login, _)), Some((update, _))) = (
            install_command(harness, cfg!(windows)),
            login_command(harness),
            update_command(harness),
        ) {
            result.insert(
                harness.into(),
                json!({
                    "install": install,
                    // The vendor bootstrap URL, so the UI can recognise an
                    // install note that quotes the one-liner form of it. Unix
                    // only: on Windows `install` is the PowerShell form, so a
                    // note quoting this URL would run a different command.
                    "installUrl": (!cfg!(windows))
                        .then(|| unix_bootstrap(harness).map(|(url, _)| url))
                        .flatten(),
                    "login": login,
                    "update": update,
                    "requiresNpm": cfg!(windows) && install.starts_with("npm "),
                }),
            );
        }
    }
    Json(Value::Object(result))
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Action {
    Install,
    Login,
    Update,
}

impl Action {}

#[derive(Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Trigger {
    #[default]
    Manual,
    Automatic,
}

#[derive(Deserialize)]
pub(super) struct SetupRequest {
    harness: String,
    action: Action,
    #[serde(default)]
    trigger: Trigger,
    /// Continue into the user's shell once the command has run (settings play button).
    #[serde(default)]
    shell: bool,
}

pub(super) async fn connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Query(request): Query<SetupRequest>,
) -> Response {
    if let Some(rejected) = super::reject_cross_origin(&headers) {
        return rejected;
    }
    // On Unix this also rejects anything `unix_bootstrap` does not know, since
    // that is the table it renders from.
    if install_command(&request.harness, cfg!(windows)).is_none() {
        return bad_request("Unknown coding agent").into_response();
    }
    if request.trigger == Trigger::Automatic
        && (request.harness != "opencode" || !matches!(request.action, Action::Install))
    {
        return bad_request("Only OpenCode installation supports automatic setup").into_response();
    }
    ws.on_upgrade(move |mut socket| async move {
        let mut size = super::DEFAULT_PTY_SIZE;
        let mut follow_up = None;
        let result = run(&state, &mut socket, &request, &mut size, &mut follow_up).await;
        let message = match result {
            Ok(harness) => {
                super::publish_harness(&state, &harness).await;
                json!({ "type": "complete" })
            }
            Err(error) => {
                *state.harnesses.lock().await = None;
                json!({ "type": "error", "error": error })
            }
        };
        if socket
            .send(Message::Text(message.to_string().into()))
            .await
            .is_err()
        {
            return;
        }
        match follow_up {
            Some(env) if request.shell => {
                super::continue_in_shell(&mut socket, &mut size, env).await
            }
            _ => super::close_socket(&mut socket).await,
        }
    })
}

async fn run(
    state: &AppState,
    socket: &mut WebSocket,
    request: &SetupRequest,
    size: &mut PtySize,
    // Set once a command actually ran: the env its follow-up shell must share.
    follow_up: &mut Option<Vec<(&'static str, std::ffi::OsString)>>,
) -> Result<crate::local::harness::HarnessInfo, String> {
    let mut run_command = true;
    // Held, not terminal: an install whose optional launch failed still counts,
    // but only against evidence this command changed something.
    let mut command_failure: Option<CommandFailure> = None;
    // Only an install can be credited past a nonzero exit, and only if it put a
    // binary where there was none; login/update need no baseline.
    let installed_before = match request.action {
        Action::Install => was_installed(&request.harness).await,
        Action::Login | Action::Update => true,
    };
    if request.trigger == Trigger::Automatic {
        let axum::Json(payload) = super::list_harnesses(
            State(state.clone()),
            Query(super::HarnessQuery {
                refresh: Some(1),
                retry: None,
                harness: None,
            }),
        )
        .await;
        let Some(install) = automatic_install_needed(&payload) else {
            return Err(
                "OpenCode status could not be verified. Re-check your coding agent.".into(),
            );
        };
        run_command = install;
    }
    if run_command {
        let (program, args) = match request.action {
            #[cfg(windows)]
            Action::Install => {
                let install = install_command(&request.harness, true).unwrap();
                (
                    windows_powershell(),
                    vec![
                        "-NoProfile".into(),
                        "-EncodedCommand".into(),
                        encoded_command(&windows_install_script(&install)),
                    ],
                )
            }
            #[cfg(not(windows))]
            Action::Install => {
                // The PTY is this shell's stdin, so the vendor script — and
                // anything it launches — reads the real terminal.
                let (url, interpreter) = unix_bootstrap(&request.harness).unwrap();
                (
                    "bash".to_string(),
                    vec!["-c".into(), unix_install_script(url, interpreter)],
                )
            }
            Action::Login | Action::Update => {
                let Some(harness) = crate::local::harness::detect_harness(&request.harness).await
                else {
                    return Err("Agent not found. Install it, then retry.".into());
                };
                let Some(bin) = harness.bin_path else {
                    return Err("Agent not found. Install it, then retry.".into());
                };
                let (_, args) = if matches!(request.action, Action::Login) {
                    login_command(&request.harness)
                } else {
                    update_command(&request.harness)
                }
                .unwrap();
                (bin, args)
            }
        };
        let lease = if request.harness == "opencode" && matches!(request.action, Action::Login) {
            let prepared = async {
                let binary = crate::local::opencode::resolve_binary().await?;
                let db = crate::local::native_store::prepare_opencode(
                    crate::local::native_store::NativeStore::Isolated,
                )?;
                crate::local::opencode::prepare_database(&binary, &db)
                    .await
                    .map(Some)
            }
            .await;
            match prepared {
                Ok(lease) => lease,
                Err(error) => {
                    return Err(format!(
                        "{error}\nOpenCode could not be prepared for sign-in. \
                         Re-check the agent to see whether its program file is installed and runnable."
                    ));
                }
            }
        } else {
            None
        };
        // The lease ends with `run`; the follow-up shell only inherits the path.
        let env: Vec<_> = lease
            .as_ref()
            .map(|lease| vec![("OPENCODE_DB", lease.path().as_os_str().to_owned())])
            .unwrap_or_default();
        let pty_size = *size;
        let shell_env = env.clone();
        let session = match tokio::task::spawn_blocking(move || {
            super::start_pty_with_env(&program, args, &env, pty_size, None)
        })
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result.map_err(|error| error.to_string()))
        {
            Ok(session) => session,
            Err(error) => return Err(error),
        };
        *follow_up = Some(shell_env);
        let mut output = String::new();
        match super::relay_pty(socket, session, Some(&mut output), size, None).await {
            Some(Ok(status)) if status.success() => {}
            Some(Ok(status)) => {
                command_failure = Some(CommandFailure {
                    message: format!("Command exited with code {}", status.exit_code()),
                });
            }
            Some(Err(error)) => return Err(error),
            None => return Err("Terminal disconnected".into()),
        }
    }
    let mut harness = crate::local::harness::detect_harness(&request.harness).await;
    let verified = setup_verified(request, harness.as_ref());
    if let Some(failure) = command_failure {
        if let Some(harness) = harness
            .take_if(|h| verified && fresh_install(request.action, installed_before, Some(h)))
        {
            return Ok(harness);
        }
        return Err(failure.message);
    }
    if let Some(harness) = harness.take_if(|_| verified) {
        return Ok(harness);
    }
    Err(harness
        .and_then(|h| h.agent_note)
        .unwrap_or_else(|| "Could not verify coding agent setup. Re-check and retry.".into()))
}

/// A nonzero exit, held until the attempt's one terminal outcome is decided.
struct CommandFailure {
    message: String,
}

/// An install that produced an executable where there was none, and that
/// executable runs. Nothing else overrides a nonzero exit: an auth or version
/// reading that merely moved between two live probes is not evidence the
/// command did anything.
fn fresh_install(
    action: Action,
    installed_before: bool,
    harness: Option<&crate::local::harness::HarnessInfo>,
) -> bool {
    matches!(action, Action::Install)
        && !installed_before
        && harness.is_some_and(|h| {
            h.installed && !h.install_broken && h.bin_path.is_some() && h.version.is_some()
        })
}

async fn was_installed(harness: &str) -> bool {
    crate::local::harness::detect_harness(harness)
        .await
        .is_some_and(|h| h.installed && h.bin_path.is_some())
}

fn automatic_install_needed(payload: &Value) -> Option<bool> {
    let entries = payload["harnesses"].as_array()?;
    let opencode = entries.iter().find(|h| h["id"] == "opencode")?;
    if opencode["installed"] == true && opencode["installBroken"] == false {
        return Some(false);
    }
    Some(true)
}

fn setup_verified(
    request: &SetupRequest,
    harness: Option<&crate::local::harness::HarnessInfo>,
) -> bool {
    let Some(h) = harness else { return false };
    if !h.installed || h.install_broken {
        return false;
    }
    if request.trigger == Trigger::Automatic {
        return h.agent_ready;
    }
    match request.action {
        Action::Install => true,
        Action::Login => {
            h.authenticated && h.auth_state == crate::local::harness::HarnessAuthState::Ready
        }
        Action::Update => {
            h.version.is_some()
                && h.auth_state != crate::local::harness::HarnessAuthState::Unsupported
        }
    }
}

pub(super) fn append_output(output: &mut String, bytes: &[u8]) {
    output.push_str(&String::from_utf8_lossy(bytes));
    if output.len() > 65536 {
        let cut = output.ceil_char_boundary(output.len() - 65536);
        output.drain(..cut);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_setup_reinstalls_broken_opencode_and_rechecks_healthy_installs() {
        let mut payload = json!({"harnesses": HARNESS_IDS.iter().map(|id| json!({"id": id, "installed": false, "installBroken": false})).collect::<Vec<_>>()});
        assert_eq!(automatic_install_needed(&payload), Some(true));
        payload["harnesses"][0]["installed"] = json!(true);
        assert_eq!(automatic_install_needed(&payload), Some(false));
        payload["harnesses"][0]["installBroken"] = json!(true);
        assert_eq!(automatic_install_needed(&payload), Some(true));
        assert_eq!(automatic_install_needed(&json!({})), None);
    }

    #[test]
    fn setup_verification_distinguishes_install_login_and_automatic_readiness() {
        let mut h = blank_harness();
        h.installed = true;
        h.version = Some("1.0.0".into());
        h.auth_state = crate::local::harness::HarnessAuthState::Ready;
        let mut request = SetupRequest {
            harness: "opencode".into(),
            action: Action::Install,
            trigger: Trigger::Manual,
            shell: false,
        };
        assert!(setup_verified(&request, Some(&h)));
        request.trigger = Trigger::Automatic;
        assert!(!setup_verified(&request, Some(&h)));
        h.agent_ready = true;
        assert!(setup_verified(&request, Some(&h)));
        request.trigger = Trigger::Manual;
        request.action = Action::Login;
        assert!(!setup_verified(&request, Some(&h)));
        h.authenticated = true;
        assert!(setup_verified(&request, Some(&h)));
        request.action = Action::Update;
        h.auth_state = crate::local::harness::HarnessAuthState::Unsupported;
        assert!(!setup_verified(&request, Some(&h)));
        h.install_broken = true;
        request.action = Action::Install;
        assert!(!setup_verified(&request, Some(&h)));
    }

    /// A blank `HarnessInfo`; `HarnessInfo::new` is private to the harness module.
    fn blank_harness() -> crate::local::harness::HarnessInfo {
        crate::local::harness::HarnessInfo {
            id: "opencode",
            name: "OpenCode",
            installed: false,
            bundled: false,
            install_broken: false,
            bin_path: None,
            version: None,
            authenticated: false,
            auth_state: crate::local::harness::HarnessAuthState::Unknown,
            auth_method: None,
            auth_provider: None,
            login_eligible: false,
            auth_check_failed: false,
            claude_ultracode: false,
            account: None,
            org: None,
            plan: None,
            agent_ready: false,
            agent_note: None,
            needs_config_repair: false,
            supports_steering: false,
            catalog_pending: false,
            models: Vec::new(),
            options: crate::local::harness::HarnessOptions::none(),
        }
    }

    /// Only an install that produced a runnable binary where there was none
    /// may override a nonzero exit; everything else stays a failure.
    #[test]
    fn only_a_brand_new_working_install_overrides_a_failed_command() {
        let mut h = blank_harness();
        h.installed = true;
        h.bin_path = Some("/usr/local/bin/opencode".into());
        h.version = Some("1.0.0".into());
        assert!(fresh_install(Action::Install, false, Some(&h)));
        // The same binary was already there: a failed command proves nothing.
        assert!(!fresh_install(Action::Install, true, Some(&h)));
        // A failed update or an auth reading that moved is not an install.
        assert!(!fresh_install(Action::Update, false, Some(&h)));
        assert!(!fresh_install(Action::Login, false, Some(&h)));
        // Installed but not usable: no version answered, or it fails to run.
        h.version = None;
        assert!(!fresh_install(Action::Install, false, Some(&h)));
        h.version = Some("1.0.0".into());
        h.install_broken = true;
        assert!(!fresh_install(Action::Install, false, Some(&h)));
        assert!(!fresh_install(Action::Install, false, None));
    }

    #[test]
    fn the_windows_install_command_line_carries_none_of_its_phrases() {
        let script = windows_install_script(windows_install_command("opencode").unwrap());
        assert!(script.contains("npm download failed"));
        // Nothing the script prints on failure may quote its own text either.
        assert!(!script.contains("Write-Error"));
        assert_eq!(
            encoded_command("exit 1"),
            base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                b"e\0x\0i\0t\0 \x001\0"
            )
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn unix_install_fetches_to_a_file_so_the_installer_owns_the_terminal() {
        for &harness in HARNESS_IDS {
            let (url, interpreter) = unix_bootstrap(harness).expect(harness);
            let script = unix_install_script(url, interpreter);
            assert!(!script.contains("| sh"));
            assert!(script.contains("-o \"$script\""));
            assert!(script.contains("|| exit $?"));
            assert!(script.contains("--retry 2") && script.contains("--max-time 300"));
            assert!(script.contains("trap 'rm -f \"$script\"' EXIT"));
            let shown = install_command(harness, false).expect(harness);
            assert!(shown.contains(url), "{harness}: {shown}");
            assert!(
                shown.contains(&format!("{interpreter} \"$script\"")),
                "{harness}: {shown}"
            );
            assert!(!shown.contains('|'), "{harness}: {shown}");
            assert!(shown.contains("-o \"$script\""), "{harness}: {shown}");
            assert_eq!(shown.matches(" -o ").count(), 1, "{harness}: {shown}");
            assert!(shown.contains("script=$(mktemp)"), "{harness}: {shown}");
            assert!(
                script.contains(url) && script.contains(interpreter),
                "{harness}"
            );
        }
        assert!(unix_bootstrap("sh; touch /tmp/injected").is_none());
    }

    #[test]
    fn output_tail_is_bounded_and_preserves_utf8() {
        let mut output = "é".repeat(40000);
        append_output(&mut output, b"Permission denied");
        assert!(output.len() <= 65536);
        assert!(output.ends_with("Permission denied"));
    }

    #[test]
    fn setup_accepts_only_known_agents_and_actions() {
        for &harness in HARNESS_IDS {
            assert!(install_command(harness, false).is_some());
            assert!(install_command(harness, true).is_some());
            assert!(login_command(harness).is_some());
            assert!(update_command(harness).is_some());
        }
        assert!(install_command("opencode; touch /tmp/injected", false).is_none());
        assert!(install_command("codex", false).is_none());
        assert!(login_command("sh").is_none());
        assert!(update_command("sh").is_none());
        assert_eq!(update_command("opencode").unwrap().1, vec!["upgrade"]);
        assert!(matches!(
            serde_json::from_value::<SetupRequest>(json!({
                "harness": "opencode", "action": "update"
            }))
            .unwrap()
            .action,
            Action::Update
        ));
        assert!(serde_json::from_value::<SetupRequest>(json!({
            "harness": "opencode", "action": "exec"
        }))
        .is_err());
        assert!(
            !serde_json::from_value::<SetupRequest>(json!({
                "harness": "opencode", "action": "update"
            }))
            .unwrap()
            .shell
        );
        let uri: axum::http::Uri = "/api/harnesses/setup?harness=opencode&action=login&shell=true"
            .parse()
            .unwrap();
        let Query(request) = Query::<SetupRequest>::try_from_uri(&uri).unwrap();
        assert!(request.shell && matches!(request.action, Action::Login));
    }
}
