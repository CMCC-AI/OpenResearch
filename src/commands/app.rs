//! Desktop app mode — the GUI entry point for the downloadable MobileSci app.
//!
//! On macOS the `.app` bundle's executable IS the `orx` binary; launched from
//! Finder with no arguments, `main` routes here instead of parsing CLI args. On
//! Windows the installed `MobileSci.exe` launcher (windows/launcher) starts
//! the `orx.exe` beside it as `orx app`, in a hidden console its children share;
//! on Linux the AppImage's AppRun (linux/AppRun) does the same. Either way app
//! mode owns the main thread with the window's run loop, while the `orx up`
//! dashboard server runs on background tokio worker threads.
//!
//! This is distinct from `orx up` launched in a terminal, which stays a plain
//! CLI. The GUI parts build only under `cfg(desktop_app)`: macOS, Windows, and
//! Linux with the `desktop` feature (see build.rs).

/// True when `exe` is a `<name>.app/Contents/MacOS` bundle executable that was
/// invoked under its own name — the signal to enter GUI app mode instead of
/// parsing CLI args.
///
/// The name check is what keeps the bundle's `orx` symlink (see
/// `build-macos-app.sh`) a plain CLI: an agent shelling out to a bare `orx`
/// must print help, not open a second dashboard. That relies on `exe` being
/// canonicalized — it is the *symlink* whose name differs, so an uncanonicalized
/// path would compare `orx` against `orx` and match.
// Un-gated so its tests run on CI's Linux runner; only macOS has a caller.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn is_bundle_exe_launch(exe: &std::path::Path, argv0: Option<&std::ffi::OsStr>) -> bool {
    let in_bundle = exe
        .parent()
        .is_some_and(|dir| dir.ends_with("Contents/MacOS"));
    let invoked_as_bundle_exe = argv0
        .map(std::path::Path::new)
        .and_then(std::path::Path::file_name)
        == exe.file_name();
    in_bundle && invoked_as_bundle_exe
}

/// Whether to enter GUI app mode. macOS `current_exe` reports the path the
/// process was *launched as*, symlink and all, so it is canonicalized first.
#[cfg(target_os = "macos")]
pub fn launched_as_app_bundle() -> bool {
    let Ok(exe) = std::env::current_exe().and_then(crate::paths::canonicalize) else {
        return false;
    };
    is_bundle_exe_launch(&exe, std::env::args_os().next().as_deref())
}

/// The whole argument list the Windows launcher and the Linux AppImage's AppRun
/// start `orx` with; `orx app` with anything after it is not the app.
#[cfg(all(desktop_app, not(target_os = "macos")))]
pub const APP_ARG: &str = "app";

#[cfg(all(desktop_app, not(target_os = "macos")))]
pub fn launched_with_app_arg() -> bool {
    let mut args = std::env::args_os().skip(1);
    args.next().is_some_and(|arg| arg == APP_ARG) && args.next().is_none()
}

/// The dock and app grid name and icon a window only through a desktop entry.
/// Rewritten whenever it points elsewhere; `TryExec` hides it once the file goes.
#[cfg(all(desktop_app, target_os = "linux"))]
fn install_desktop_entry() {
    let (Some(appimage), Some(data)) = (crate::updates::running_appimage(), dirs::data_dir())
    else {
        return;
    };
    let icon = data.join("icons/hicolor/256x256/apps/mobilesci.png");
    let (Some(appimage), Some(icon_path)) = (appimage.to_str(), icon.to_str()) else {
        return;
    };
    let entry = desktop_entry(appimage, icon_path);
    let installed = || -> std::io::Result<()> {
        write_if_changed(&icon, include_bytes!("../../linux/MobileSci.png"))?;
        write_if_changed(
            &data.join("applications/mobilesci.desktop"),
            entry.as_bytes(),
        )
    };
    if let Err(err) = installed() {
        eprintln!("mobilesci app: could not add MobileSci to your applications: {err}");
    }
}

#[cfg(all(desktop_app, target_os = "linux"))]
fn write_if_changed(path: &std::path::Path, contents: &[u8]) -> std::io::Result<()> {
    if std::fs::read(path).is_ok_and(|current| current == contents) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, contents)
}

/// linux/MobileSci.desktop, launching the AppImage at `appimage` with the icon at `icon`.
#[cfg_attr(not(all(desktop_app, target_os = "linux")), allow(dead_code))]
fn desktop_entry(appimage: &str, icon: &str) -> String {
    // Every value is a desktop-entry string, which escapes backslashes; Exec's
    // quoted argument escapes these four first, and doubles `%`.
    let string = |value: &str| value.replace('\\', "\\\\");
    let mut arg = String::new();
    for c in appimage.chars() {
        match c {
            '"' | '`' | '$' | '\\' => arg.extend(['\\', c]),
            '%' => arg.push_str("%%"),
            c => arg.push(c),
        }
    }
    include_str!("../../linux/MobileSci.desktop")
        .lines()
        .map(|line| match line.split_once('=') {
            Some(("Exec", _)) => {
                format!("Exec=\"{}\"\nTryExec={}\n", string(&arg), string(appimage))
            }
            Some(("Icon", _)) => format!("Icon={}\n", string(icon)),
            _ => format!("{line}\n"),
        })
        .collect()
}

#[cfg(desktop_app)]
const APP_PORT: u16 = crate::product::DESKTOP_APP_PORT;

pub(crate) fn parse_deeplink_route(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    if url.scheme() != "mobilesci" {
        return None;
    }
    let mut app_param: Option<String> = None;
    let mut project_param: Option<String> = None;
    let mut path_param: Option<String> = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "app" => app_param = Some(v.into_owned()),
            "project" => {
                let clean = v.trim();
                if !clean.is_empty()
                    && clean
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                {
                    project_param = Some(clean.to_string());
                }
            }
            "path" => path_param = Some(v.into_owned()),
            _ => {}
        }
    }
    if app_param.as_deref() == Some("metabolomics") {
        return Some(match project_param {
            Some(pid) => format!("/apps/metabolomics?project={pid}"),
            None => "/apps/metabolomics".to_string(),
        });
    }
    if app_param.as_deref() == Some("ai4net") {
        return Some(match project_param {
            Some(pid) => format!("/apps/ai4net?project={pid}"),
            None => "/apps/ai4net".to_string(),
        });
    }
    if let Some(path) = path_param {
        let trimmed = path.trim();
        let allowed = trimmed == "/"
            || trimmed == "/projects"
            || trimmed == "/apps/metabolomics"
            || trimmed == "/apps/ai4net"
            || trimmed == "/settings/account"
            || trimmed == "/settings/quota"
            || trimmed == "/discover"
            || trimmed == "/literature";
        if allowed {
            return Some(trimmed.to_string());
        }
    }
    Some("/projects".to_string())
}

#[cfg(desktop_app)]
fn pending_deeplink_file() -> std::path::PathBuf {
    crate::config::config_dir().join("pending-deeplink.txt")
}

#[cfg(desktop_app)]
fn stage_pending_deeplink() {
    let Ok(raw) = std::env::var("ORX_DEEPLINK") else {
        return;
    };
    let Some(route) = parse_deeplink_route(&raw) else {
        return;
    };
    let path = pending_deeplink_file();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, route);
}

#[cfg(desktop_app)]
fn take_pending_deeplink_route() -> Option<String> {
    let path = pending_deeplink_file();
    let raw = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let trimmed = raw.trim();
    if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Enter GUI app mode: pick a port, start the dashboard server on background
/// threads, and hand the main thread to the window's run loop. Returns only if
/// setup fails; quitting exits the process.
#[cfg(desktop_app)]
pub async fn run() {
    stage_pending_deeplink();
    #[cfg(not(target_os = "macos"))]
    let focus_requests = {
        // A relaunched Windows app first waits out its predecessor, which holds
        // the claim (Linux relaunches by exec, which releases it).
        crate::updates::await_replaced_parent();
        match instance::claim() {
            Some(requests) => requests,
            None => return,
        }
    };
    #[cfg(windows)]
    if wry::webview_version().is_err() {
        let loc = crate::locale::Locale::effective_local();
        let repair_label = loc.text("Repair", "修复");
        let quit_label = loc.text("Quit", "退出");
        let answer = rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title(loc.text(
                "MobileSci could not open a window",
                "MobileSci 无法打开窗口",
            ))
            .set_description(loc.text(
                "The Microsoft Edge WebView2 runtime used to render the interface is missing or damaged. Repair takes about 1 minute, may require administrator permission, and will launch MobileSci automatically when finished.",
                "用于渲染界面的 Microsoft Edge WebView2 运行时缺失或已损坏。修复大约需要 1 分钟，可能需要管理员权限，完成后将自动启动。",
            ))
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                repair_label.into(),
                quit_label.into(),
            ))
            .show();
        if answer != rfd::MessageDialogResult::Custom(repair_label.into()) {
            return;
        }
        if let Err(error) = crate::updates::repair_webview2().await {
            crate::show_error_dialog(&format!(
                "{}\n\n{error}",
                loc.text("WebView2 repair failed.", "WebView2 修复失败。")
            ));
            return;
        }
    }
    // A launcher's environment lacks .bashrc's PATH. Before storage and telemetry,
    // which read the directories it may change.
    #[cfg(target_os = "linux")]
    hydrate_shell_env().await;
    #[cfg(target_os = "linux")]
    install_desktop_entry();
    if let Err(error) = crate::local::storage::prepare().await {
        eprintln!("MobileSci storage: {error}");
        crate::show_error_dialog(&error.to_string());
        return;
    }
    // App mode returns before `dispatch`, which is where `orx up` takes this
    // same read lock. Without it `orx delete` from a CLI install sees no reader
    // and wipes the store out from under a running app.
    let lifecycle = match crate::store::open_lifecycle_lock() {
        Ok(lock) => lock,
        Err(error) => {
            crate::show_error_dialog(&format!("Could not open the storage lock: {error}"));
            return;
        }
    };
    let _lifecycle_guard = match lifecycle.read() {
        Ok(guard) => guard,
        Err(error) => {
            crate::show_error_dialog(&format!("Could not hold the storage lock: {error}"));
            return;
        }
    };
    // After an update relaunch, keep the previous port. Otherwise a fixed port,
    // since the window's localStorage is keyed by origin, falling back to an
    // ephemeral one when a terminal `orx up` or another app holds it.
    let port_is_free = |port: &u16| std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok();
    let port = std::env::var(crate::updates::APP_RELAUNCH_PORT_ENV)
        .ok()
        .and_then(|port| port.parse::<u16>().ok())
        .filter(port_is_free)
        .or_else(|| Some(APP_PORT).filter(port_is_free))
        .unwrap_or_else(|| {
            std::net::TcpListener::bind(("127.0.0.1", 0))
                .and_then(|l| l.local_addr())
                .map(|a| a.port())
                .unwrap_or(APP_PORT)
        });
    #[cfg(target_os = "macos")]
    imp::run_event_loop(port);
    #[cfg(not(target_os = "macos"))]
    imp::run_event_loop(port, focus_requests);
}

/// Adopt the user's shell environment in place of the one launchd or the desktop
/// session handed us (see [`crate::local::shell_env`]).
///
/// `-ilc`, not `-lc`: zsh reads `.zshrc` only for *interactive* shells, and
/// that is where these exports overwhelmingly live. The inner `sh -c` keeps the
/// answer portable — the outer shell execs `/bin/sh`, which prints the values it
/// inherited, where fish would have printed its own list-valued `$PATH`
/// space-separated. NUL separates them because a PATH or a directory may
/// contain spaces, colons, and newlines, but never NUL.
#[cfg(all(desktop_app, unix))]
pub(crate) async fn hydrate_shell_env() {
    // Nonce, so rc-file chatter can't forge the fence around the values. The
    // leading `_` is load-bearing: `printf` reads `\0` plus up to three octal
    // digits, so a marker starting with a digit would be eaten by the escape.
    let marker = format!("__ORX_ENV_{}__", uuid::Uuid::new_v4().simple());
    let fallback = if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    };
    let shell = std::env::var_os("SHELL").unwrap_or_else(|| fallback.into());
    let reads = crate::local::shell_env::IMPORTED
        .map(|key| format!(r#""${key}""#))
        .join(" ");
    let template = "%s\\0".repeat(crate::local::shell_env::IMPORTED.len());
    let script = format!(r#"/bin/sh -c 'printf "{marker}{template}{marker}" {reads}'"#);
    let mut probe = tokio::process::Command::new(&shell);
    probe
        .args(["-ilc".to_string(), script])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    // Anything the rc files start is a host program.
    crate::local::shell_env::restore_host_gui_env(probe.as_std_mut());
    // Past the startup wait below, a late answer still supplies PATH; this bounds a hung rc file.
    let mut answer = tokio::spawn(tokio::time::timeout(
        std::time::Duration::from_secs(60),
        probe.output(),
    ));
    // A slow rc file (nvm, conda) delays the dashboard, so cap the startup wait.
    match tokio::time::timeout(std::time::Duration::from_secs(5), &mut answer).await {
        Ok(out) => adopt_probe(out, &shell, &marker, false),
        Err(_) => {
            eprintln!(
                "mobilesci app: {shell:?} did not answer within 5s; using the inherited \
                 environment (a later answer supplies PATH)"
            );
            tokio::spawn(async move { adopt_probe(answer.await, &shell, &marker, true) });
        }
    }
}

#[cfg(all(desktop_app, unix))]
fn adopt_probe(
    out: Result<
        Result<std::io::Result<std::process::Output>, tokio::time::error::Elapsed>,
        tokio::task::JoinError,
    >,
    shell: &std::ffi::OsStr,
    marker: &str,
    late: bool,
) {
    let out = match out {
        Ok(Ok(Ok(out))) => out,
        Ok(Ok(Err(err))) => {
            eprintln!(
                "mobilesci app: could not run {shell:?}: {err}; using the inherited environment"
            );
            return;
        }
        Ok(Err(_)) => {
            eprintln!(
                "mobilesci app: {shell:?} did not answer within 60s; using the inherited \
                 environment"
            );
            return;
        }
        Err(err) => {
            eprintln!(
                "mobilesci app: probing {shell:?} failed: {err}; using the inherited \
                 environment"
            );
            return;
        }
    };
    // The markers are the success signal, not the exit status — an interactive
    // rc file routinely ends on a failing command.
    match crate::local::shell_env::parse_probe(&String::from_utf8_lossy(&out.stdout), marker) {
        Some(mut vars) => {
            // The other imports pick directories already in use; switching them mid-session
            // would split state between the old and new directories.
            if late {
                vars.retain(|key, _| *key == "PATH");
            }
            let adopted: Vec<String> = crate::local::shell_env::IMPORTED
                .iter()
                .filter_map(|key| Some(format!("{key}={:?}", vars.get(key)?)))
                .collect();
            eprintln!(
                "mobilesci app: adopted the shell environment{}: {}",
                if late { " late (PATH only)" } else { "" },
                adopted.join(" ")
            );
            crate::local::shell_env::set(vars);
        }
        None => eprintln!(
            "mobilesci app: the environment probe returned nothing usable; using the inherited \
             environment. shell stderr: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ),
    }
}

/// True when `url` is a page of the dashboard at `origin`, as opposed to the
/// `about:blank` the window holds before the server is up and while quitting.
// Un-gated so its tests run on CI's Linux runner; only the desktop targets call it.
#[cfg_attr(not(desktop_app), allow(dead_code))]
fn is_dashboard_url(url: &str, origin: &str) -> bool {
    url.strip_prefix(origin)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Schemes a pop-up may hand to the system browser. A browser asks before
/// launching the app behind any other scheme (`ssh:`, `vscode:`); `open` would not.
#[cfg_attr(not(desktop_app), allow(dead_code))]
fn opens_in_browser(url: &str) -> bool {
    ["http:", "https:", "mailto:"]
        .iter()
        .any(|scheme| url.starts_with(scheme))
}

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// One app per user session on Windows, where nothing else enforces it: a
/// second launch brings the running window forward and exits.
#[cfg(windows)]
mod instance {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, SetEvent, WaitForSingleObject, INFINITE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};

    // Also the installer's AppMutex (windows/MobileSci.iss).
    const MUTEX: &str = crate::product::WINDOWS_INSTANCE_MUTEX;
    const FOCUS_EVENT: &str = crate::product::WINDOWS_FOCUS_EVENT;

    /// Signalled by each later launch.
    pub(super) struct FocusRequests(HANDLE);

    // SAFETY: an event handle may be waited on from any thread.
    unsafe impl Send for FocusRequests {}

    /// Claims the app for this process. `None` means another instance has it
    /// and was asked to come forward.
    pub(super) fn claim() -> Option<FocusRequests> {
        // SAFETY: plain syscalls on NUL-terminated names. The handles stay open
        // on purpose: the claim lasts until the process exits.
        // Bound before the calls, so no drop runs between CreateMutexW and GetLastError.
        let (event_name, mutex_name) = (super::wide(FOCUS_EVENT), super::wide(MUTEX));
        unsafe {
            // The event first, so it exists by the time anyone sees the claim.
            // For a second launch this opens the running app's event.
            let event = CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr());
            CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
            if GetLastError() == ERROR_ALREADY_EXISTS {
                // Windows lets the running app take the foreground only with our leave.
                AllowSetForegroundWindow(ASFW_ANY);
                SetEvent(event);
                CloseHandle(event);
                return None;
            }
            Some(FocusRequests(event))
        }
    }

    impl FocusRequests {
        /// Calls `on_request` for every later launch, from a thread of its own.
        pub(super) fn listen(self, on_request: impl Fn() + Send + 'static) {
            std::thread::spawn(move || {
                while self.wait() {
                    on_request();
                }
            });
        }

        // A method, so the thread above captures the `Send` wrapper and not
        // its bare handle.
        fn wait(&self) -> bool {
            // SAFETY: waits on the event this process created and never closes.
            unsafe { WaitForSingleObject(self.0, INFINITE) == WAIT_OBJECT_0 }
        }
    }
}

/// One app per user session on Linux, where nothing else enforces it either: a
/// second launch connects to the running app's socket, which brings its window
/// forward, and exits.
#[cfg(all(desktop_app, target_os = "linux"))]
mod instance {
    use std::fs::{File, OpenOptions, TryLockError};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    /// `None` when the socket couldn't be bound: the app still runs, just
    /// without the one-instance guard.
    pub(super) struct FocusRequests(Option<UnixListener>);

    /// Where the lock and socket live, and their name. Private to the user: in a
    /// shared directory another user could hold the lock or create the socket first.
    fn claim_paths() -> Option<(PathBuf, String)> {
        let runtime = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute() && is_private(dir));
        if let Some(dir) = runtime {
            return Some((dir, crate::product::LINUX_INSTANCE_NAME.to_string()));
        }
        // A home on NFS is shared across machines, and so would be a lock in it.
        let host = std::fs::read_to_string("/proc/sys/kernel/hostname").ok()?;
        let dir = dirs::cache_dir()?.join(crate::product::DIR_SLUG);
        Some((
            dir,
            format!("{}-{}", crate::product::LINUX_INSTANCE_NAME, host.trim()),
        ))
    }

    /// Owned by this user and writable by no one else, as the XDG spec requires
    /// of `XDG_RUNTIME_DIR` and some containers ignore.
    fn is_private(dir: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid has no failure mode.
        let uid = unsafe { libc::getuid() };
        std::fs::metadata(dir).is_ok_and(|meta| meta.uid() == uid && meta.mode() & 0o022 == 0)
    }

    /// Claims the app for this process. `None` means another instance has it
    /// and was asked to come forward.
    pub(super) fn claim() -> Option<FocusRequests> {
        let Some((dir, name)) = claim_paths() else {
            eprintln!(
                "mobilesci app: found no private directory for the app lock; a second \
                 launch will open another window"
            );
            return Some(FocusRequests(None));
        };
        claim_at(&dir, &name, Duration::from_secs(5))
    }

    fn claim_at(dir: &Path, name: &str, wait: Duration) -> Option<FocusRequests> {
        let socket = dir.join(format!("{name}.sock"));
        let lock_path = dir.join(format!("{name}.lock"));
        let lock = std::fs::create_dir_all(dir)
            .and_then(|()| {
                OpenOptions::new()
                    .create(true)
                    .truncate(false)
                    .write(true)
                    .open(&lock_path)
            })
            .and_then(|file| take_lock(file, &socket, wait));
        let lock = match lock {
            Ok(Some(file)) => Some(file),
            Ok(None) => return None,
            Err(error) => {
                eprintln!(
                    "mobilesci app: could not lock {}: {error}; two launches at once may \
                     both open a window",
                    lock_path.display()
                );
                // Unguarded, so only the socket can say whether an app is running.
                if UnixStream::connect(&socket).is_ok() {
                    return None;
                }
                None
            }
        };
        // The lock (or, unguarded, the failed connect) says no app is listening, so a
        // file there is left from one that didn't exit cleanly or exec'd into an update.
        let _ = std::fs::remove_file(&socket);
        match UnixListener::bind(&socket) {
            Ok(listener) => {
                // Held until exit, or the exec into an update: files are close-on-exec.
                std::mem::forget(lock);
                Some(FocusRequests(Some(listener)))
            }
            // The lock drops here, so a later launch opens a window rather than
            // waiting on a socket that will never answer.
            Err(error) => {
                eprintln!(
                    "mobilesci app: could not bind {}: {error}; a second launch will open \
                     another window",
                    socket.display()
                );
                Some(FocusRequests(None))
            }
        }
    }

    /// The lock, or `None` once the app holding it was asked to come forward (or
    /// never answered). Retries both: when two launch together, the winner may not
    /// have bound its socket yet, or may give the lock up because it can't.
    fn take_lock(
        file: File,
        socket: &Path,
        wait: Duration,
    ) -> std::io::Result<Option<crate::file_lock::FileLock>> {
        let deadline = Instant::now() + wait;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Some(crate::file_lock::FileLock::new(file))),
                Err(TryLockError::Error(error)) => return Err(error),
                Err(TryLockError::WouldBlock) => {}
            }
            // The running app takes the connection itself as the request.
            if UnixStream::connect(socket).is_ok() {
                return Ok(None);
            }
            if Instant::now() >= deadline {
                eprintln!(
                    "mobilesci app: MobileSci is already running but did not answer at {}",
                    socket.display()
                );
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    impl FocusRequests {
        /// Calls `on_request` for every later launch, from a thread of its own.
        pub(super) fn listen(self, on_request: impl Fn() + Send + 'static) {
            let Some(listener) = self.0 else {
                return;
            };
            std::thread::spawn(move || {
                for connection in listener.incoming() {
                    if connection.is_ok() {
                        on_request();
                    }
                }
            });
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{claim_at, is_private};
        use std::os::unix::fs::PermissionsExt;
        use std::path::{Path, PathBuf};
        use std::time::Duration;

        fn private_dir() -> PathBuf {
            let dir = std::env::temp_dir().join(format!("orx-instance-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            dir
        }

        #[test]
        fn a_second_launch_defers_to_the_running_app() {
            let dir = private_dir();
            let first = claim_at(&dir, "app", Duration::ZERO).expect("the first launch is the app");
            assert!(first.0.is_some());
            assert!(claim_at(&dir, "app", Duration::from_secs(1)).is_none());
        }

        #[test]
        fn an_app_that_cannot_bind_leaves_the_next_launch_free() {
            let dir = private_dir();
            // Past sun_path's 108 bytes, so the bind fails after the lock is taken.
            let name = "x".repeat(120);
            let first = claim_at(&dir, &name, Duration::ZERO).expect("still runs");
            assert!(first.0.is_none());
            assert!(claim_at(&dir, &name, Duration::ZERO).is_some());
        }

        #[test]
        fn only_a_directory_no_one_else_can_write_is_private() {
            assert!(is_private(&private_dir()));
            assert!(!is_private(Path::new("/tmp")));
        }
    }
}

#[cfg(desktop_app)]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    use tao::dpi::LogicalSize;
    use tao::event::{Event, StartCause, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    #[cfg(target_os = "macos")]
    use tao::window::Theme;
    use tao::window::{Window, WindowBuilder};
    use wry::{NewWindowResponse, PageLoadEvent, WebView, WebViewBuilder};

    #[cfg(target_os = "macos")]
    use muda::{
        accelerator::{Accelerator, Code, Modifiers},
        AboutMetadata, ContextMenu, Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem, Submenu,
    };
    #[cfg(target_os = "macos")]
    use objc2::rc::Retained;
    #[cfg(target_os = "macos")]
    use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
    #[cfg(target_os = "macos")]
    use objc2::MainThreadMarker;
    #[cfg(target_os = "macos")]
    use objc2_app_kit::{
        NSAlert, NSAlertFirstButtonReturn, NSApplication, NSMenu, NSStatusBar, NSStatusItem,
    };
    #[cfg(target_os = "macos")]
    use objc2_foundation::NSString;
    #[cfg(target_os = "macos")]
    use wry::WebViewExtMacOS;

    #[cfg(target_os = "macos")]
    struct NativeMenuHandles {
        settings: MenuItem,
        check_updates: MenuItem,
        zoom_in: MenuItem,
        zoom_out: MenuItem,
        zoom_reset: MenuItem,
        always_on_top: MenuItem,
        reset_bounds: MenuItem,
        quit: MenuItem,
        reload: MenuItem,
    }

    #[cfg(target_os = "macos")]
    struct TrayHandles {
        item: Retained<NSStatusItem>,
        _menu: Menu,
        status_line: MenuItem,
        show: MenuItem,
        settings: MenuItem,
        quit: MenuItem,
    }

    #[cfg(target_os = "macos")]
    impl Drop for TrayHandles {
        fn drop(&mut self) {
            if let Some(mtm) = MainThreadMarker::new() {
                let bar = NSStatusBar::systemStatusBar();
                bar.removeStatusItem(&self.item);
                let _ = mtm;
            }
        }
    }

    struct KeepAwakeGuard {
        #[cfg(target_os = "macos")]
        child: Option<std::process::Child>,
        #[cfg(windows)]
        active: bool,
    }

    impl KeepAwakeGuard {
        fn new() -> Self {
            Self {
                #[cfg(target_os = "macos")]
                child: None,
                #[cfg(windows)]
                active: false,
            }
        }

        fn update(&mut self, should_keep_awake: bool) {
            #[cfg(target_os = "macos")]
            {
                if should_keep_awake {
                    if self.child.is_none() {
                        let pid = std::process::id().to_string();
                        self.child = std::process::Command::new("/usr/bin/caffeinate")
                            .args(["-di", "-w", &pid])
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn()
                            .ok();
                    }
                } else if let Some(mut child) = self.child.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
            #[cfg(windows)]
            {
                use windows_sys::Win32::System::Power::{
                    SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
                };
                if should_keep_awake != self.active {
                    let flags = if should_keep_awake {
                        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                    } else {
                        ES_CONTINUOUS
                    };
                    // SAFETY: plain Win32 call with valid execution state flags.
                    unsafe { SetThreadExecutionState(flags) };
                    self.active = should_keep_awake;
                }
            }
            #[cfg(not(any(target_os = "macos", windows)))]
            {
                let _ = should_keep_awake;
            }
        }
    }

    impl Drop for KeepAwakeGuard {
        fn drop(&mut self) {
            self.update(false);
        }
    }

    #[cfg(target_os = "macos")]
    fn desktop_active_tasks_label(locale: crate::locale::Locale, count: usize) -> String {
        if locale.is_zh() {
            format!("运行中任务：{count}")
        } else {
            format!("Active tasks: {count}")
        }
    }

    #[cfg(any(target_os = "macos", windows))]
    fn confirm_quit_copy(
        locale: crate::locale::Locale,
        active_tasks: usize,
    ) -> (&'static str, String, &'static str) {
        if locale.is_zh() {
            (
                "仍有任务正在运行",
                format!("当前有 {active_tasks} 个任务正在运行，确定要退出 MobileSci 吗？"),
                "仍然退出",
            )
        } else {
            let noun = if active_tasks == 1 {
                "task is"
            } else {
                "tasks are"
            };
            (
                "Tasks still running",
                format!("{active_tasks} {noun} still running. Quit MobileSci anyway?"),
                "Quit Anyway",
            )
        }
    }

    #[cfg(target_os = "macos")]
    fn create_macos_tray(
        locale: crate::locale::Locale,
        active_tasks: usize,
        show_count: bool,
    ) -> Option<TrayHandles> {
        let mtm = MainThreadMarker::new()?;
        let status_line = MenuItem::new(
            desktop_active_tasks_label(locale, active_tasks),
            false,
            None,
        );
        let show = MenuItem::new(locale.text("Show MobileSci", "显示 MobileSci"), true, None);
        let settings = MenuItem::new(locale.text("Settings…", "设置…"), true, None);
        let quit = MenuItem::new(locale.text("Quit MobileSci", "退出 MobileSci"), true, None);
        let menu = Menu::with_items(&[
            &show,
            &status_line,
            &PredefinedMenuItem::separator(),
            &settings,
            &PredefinedMenuItem::separator(),
            &quit,
        ])
        .ok()?;
        let bar = NSStatusBar::systemStatusBar();
        let item = bar.statusItemWithLength(-1.0);
        if let Some(button) = item.button(mtm) {
            let label = if show_count && active_tasks > 0 {
                format!("MS · {active_tasks}")
            } else {
                "MS".to_string()
            };
            button.setTitle(&NSString::from_str(&label));
        }
        let ns_menu_ptr = menu.ns_menu() as *mut NSMenu;
        if let Some(ns_menu) = unsafe { ns_menu_ptr.as_ref() } {
            item.setMenu(Some(ns_menu));
        }
        Some(TrayHandles {
            item,
            _menu: menu,
            status_line,
            show,
            settings,
            quit,
        })
    }

    #[cfg(target_os = "macos")]
    fn update_macos_tray(
        tray: &TrayHandles,
        locale: crate::locale::Locale,
        active_tasks: usize,
        show_count: bool,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        tray.status_line
            .set_text(desktop_active_tasks_label(locale, active_tasks));
        tray.show
            .set_text(locale.text("Show MobileSci", "显示 MobileSci"));
        tray.settings.set_text(locale.text("Settings…", "设置…"));
        tray.quit
            .set_text(locale.text("Quit MobileSci", "退出 MobileSci"));
        if let Some(button) = tray.item.button(mtm) {
            let label = if show_count && active_tasks > 0 {
                format!("MS · {active_tasks}")
            } else {
                "MS".to_string()
            };
            button.setTitle(&NSString::from_str(&label));
        }
    }

    #[cfg(target_os = "macos")]
    fn confirm_native(title: &str, message: &str, ok_label: &str) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return true;
        };
        let locale = crate::locale::Locale::effective_local();
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str(title));
        alert.setInformativeText(&NSString::from_str(message));
        alert.addButtonWithTitle(&NSString::from_str(ok_label));
        alert.addButtonWithTitle(&NSString::from_str(locale.text("Cancel", "取消")));
        alert.runModal() == NSAlertFirstButtonReturn
    }

    #[cfg(windows)]
    fn confirm_native(title: &str, message: &str, _ok_label: &str) -> bool {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDYES, MB_ICONWARNING, MB_YESNO,
        };
        let t = super::wide(title);
        let m = super::wide(message);
        // SAFETY: valid NUL-terminated UTF-16 buffers.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                m.as_ptr(),
                t.as_ptr(),
                MB_YESNO | MB_ICONWARNING,
            ) == IDYES
        }
    }

    #[cfg(target_os = "linux")]
    fn confirm_native(_title: &str, _message: &str, _ok_label: &str) -> bool {
        true
    }

    fn save_current_bounds(window: &Window) {
        let prefs = crate::desktop_prefs::load();
        if !prefs.remember_window_bounds {
            return;
        }
        let maximized = window.is_maximized();
        if maximized {
            if let Some(mut existing) = prefs.window_bounds {
                existing.maximized = true;
                let _ = crate::desktop_prefs::save_window_bounds(existing);
            }
            return;
        }
        if window.is_minimized() {
            return;
        }
        let scale = window.scale_factor();
        let size = window.inner_size().to_logical::<f64>(scale);
        let pos = window
            .outer_position()
            .unwrap_or_default()
            .to_logical::<f64>(scale);
        let _ = crate::desktop_prefs::save_window_bounds(crate::desktop_prefs::WindowBounds {
            x: pos.x.round() as i32,
            y: pos.y.round() as i32,
            width: size.width.round().max(720.0) as u32,
            height: size.height.round().max(480.0) as u32,
            maximized: false,
        });
    }

    fn bounds_visible_on_any_monitor(
        event_loop: &tao::event_loop::EventLoop<UserEvent>,
        bounds: crate::desktop_prefs::WindowBounds,
    ) -> bool {
        for monitor in event_loop.available_monitors() {
            let scale = monitor.scale_factor();
            let pos = monitor.position().to_logical::<f64>(scale);
            let size = monitor.size().to_logical::<f64>(scale);
            let left = pos.x as i32;
            let top = pos.y as i32;
            let right = left + size.width as i32;
            let bottom = top + size.height as i32;
            if bounds.x < right - 80
                && bounds.x + bounds.width as i32 > left + 80
                && bounds.y < bottom - 80
                && bounds.y + bounds.height as i32 > top + 40
            {
                return true;
            }
        }
        false
    }

    fn unique_download_path(dir: &Path, suggested_name: &str) -> PathBuf {
        let base_path = dir.join(suggested_name);
        if !base_path.exists() {
            return base_path;
        }
        let stem = Path::new(suggested_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("download");
        let ext = Path::new(suggested_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        for i in 1..1000 {
            let candidate_name = if ext.is_empty() {
                format!("{stem} ({i})")
            } else {
                format!("{stem} ({i}).{ext}")
            };
            let candidate = dir.join(candidate_name);
            if !candidate.exists() {
                return candidate;
            }
        }
        base_path
    }

    fn dispatch_open_settings(webview: &WebView, tab: Option<&str>) {
        let tab_json = match tab {
            Some(t) => format!("'{}'", t.replace('\'', "")),
            None => "null".to_string(),
        };
        let script = format!(
            "window.dispatchEvent(new CustomEvent('orx:open-settings', {{ detail: {{ tab: {tab_json} }} }}));"
        );
        let _ = webview.evaluate_script(&script);
    }

    fn platform_js_name() -> &'static str {
        if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(windows) {
            "windows"
        } else {
            "linux"
        }
    }

    #[cfg(windows)]
    mod tray {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Mutex;
        use tao::event_loop::EventLoopProxy;
        use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
        use windows_sys::Win32::UI::Shell::{
            Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY,
            NOTIFYICONDATAW,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu,
            DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW, LoadIconW, PostQuitMessage,
            RegisterClassW, SetForegroundWindow, TrackPopupMenu, TranslateMessage, HICON,
            IDI_APPLICATION, MF_SEPARATOR, MF_STRING, MSG, TPM_BOTTOMALIGN, TPM_LEFTALIGN, WM_APP,
            WM_COMMAND, WM_DESTROY, WM_LBUTTONDBLCLK, WM_RBUTTONUP, WNDCLASSW,
        };

        use super::UserEvent;

        const WM_TRAYICON: u32 = WM_APP + 1;
        const CMD_SHOW: usize = 1001;
        const CMD_SETTINGS: usize = 1002;
        const CMD_QUIT: usize = 1003;

        static PROXY: Mutex<Option<EventLoopProxy<UserEvent>>> = Mutex::new(None);
        static ACTIVE: AtomicBool = AtomicBool::new(false);
        static TRAY_HWND: Mutex<Option<isize>> = Mutex::new(None);

        fn set_tip(nid: &mut NOTIFYICONDATAW, text: &str) {
            let encoded: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
            let len = encoded.len().min(nid.szTip.len());
            nid.szTip[..len].copy_from_slice(&encoded[..len]);
            if len == nid.szTip.len() {
                nid.szTip[len - 1] = 0;
            }
        }

        unsafe extern "system" fn wnd_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            match msg {
                WM_TRAYICON => {
                    let event = lparam as u32;
                    if event == WM_LBUTTONDBLCLK {
                        if let Ok(guard) = PROXY.lock() {
                            if let Some(proxy) = guard.as_ref() {
                                let _ = proxy.send_event(UserEvent::Focus);
                            }
                        }
                    } else if event == WM_RBUTTONUP {
                        let menu = CreatePopupMenu();
                        if !menu.is_null() {
                            let loc = crate::locale::Locale::effective_local();
                            let show =
                                super::super::wide(loc.text("Show MobileSci", "显示 MobileSci"));
                            let settings = super::super::wide(loc.text("Settings…", "设置…"));
                            let quit =
                                super::super::wide(loc.text("Quit MobileSci", "退出 MobileSci"));
                            AppendMenuW(menu, MF_STRING, CMD_SHOW, show.as_ptr());
                            AppendMenuW(menu, MF_STRING, CMD_SETTINGS, settings.as_ptr());
                            AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
                            AppendMenuW(menu, MF_STRING, CMD_QUIT, quit.as_ptr());
                            let mut pt = POINT { x: 0, y: 0 };
                            GetCursorPos(&mut pt);
                            SetForegroundWindow(hwnd);
                            TrackPopupMenu(
                                menu,
                                TPM_LEFTALIGN | TPM_BOTTOMALIGN,
                                pt.x,
                                pt.y,
                                0,
                                hwnd,
                                std::ptr::null(),
                            );
                            DestroyMenu(menu);
                        }
                    }
                    0
                }
                WM_COMMAND => {
                    if let Ok(guard) = PROXY.lock() {
                        if let Some(proxy) = guard.as_ref() {
                            match wparam & 0xffff {
                                CMD_SHOW => {
                                    let _ = proxy.send_event(UserEvent::Focus);
                                }
                                CMD_SETTINGS => {
                                    let _ = proxy.send_event(UserEvent::OpenSettings(None));
                                }
                                CMD_QUIT => {
                                    let _ = proxy.send_event(UserEvent::QuitRequested);
                                }
                                _ => {}
                            }
                        }
                    }
                    0
                }
                WM_DESTROY => {
                    PostQuitMessage(0);
                    0
                }
                _ => DefWindowProcW(hwnd, msg, wparam, lparam),
            }
        }

        pub(super) fn sync(
            enabled: bool,
            active_tasks: usize,
            show_count: bool,
            proxy: &EventLoopProxy<UserEvent>,
        ) {
            if !enabled {
                remove();
                return;
            }
            if let Ok(mut guard) = PROXY.lock() {
                *guard = Some(proxy.clone());
            }
            let loc = crate::locale::Locale::effective_local();
            let tip = if show_count && active_tasks > 0 {
                if loc.is_zh() {
                    format!("MobileSci · 运行中任务：{active_tasks}")
                } else {
                    format!("MobileSci · Active tasks: {active_tasks}")
                }
            } else {
                "MobileSci".to_string()
            };
            if ACTIVE.load(Ordering::Relaxed) {
                if let Ok(guard) = TRAY_HWND.lock() {
                    if let Some(raw_hwnd) = *guard {
                        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
                        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
                        nid.hWnd = raw_hwnd as HWND;
                        nid.uID = 1;
                        nid.uFlags = NIF_TIP;
                        set_tip(&mut nid, &tip);
                        unsafe { Shell_NotifyIconW(NIM_MODIFY, &nid) };
                    }
                }
                return;
            }
            ACTIVE.store(true, Ordering::Relaxed);
            std::thread::spawn(move || unsafe {
                let class_name = super::super::wide("MobileSciTrayClass");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(wnd_proc),
                    lpszClassName: class_name.as_ptr(),
                    ..std::mem::zeroed()
                };
                RegisterClassW(&wc);
                let hwnd = CreateWindowExW(
                    0,
                    class_name.as_ptr(),
                    class_name.as_ptr(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                );
                if hwnd.is_null() {
                    ACTIVE.store(false, Ordering::Relaxed);
                    return;
                }
                if let Ok(mut guard) = TRAY_HWND.lock() {
                    *guard = Some(hwnd as isize);
                }
                let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
                nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
                nid.hWnd = hwnd;
                nid.uID = 1;
                nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
                nid.uCallbackMessage = WM_TRAYICON;
                nid.hIcon = LoadIconW(std::ptr::null_mut(), IDI_APPLICATION) as HICON;
                set_tip(&mut nid, &tip);
                Shell_NotifyIconW(NIM_ADD, &nid);
                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                Shell_NotifyIconW(NIM_DELETE, &nid);
                ACTIVE.store(false, Ordering::Relaxed);
            });
        }

        pub(super) fn remove() {
            if !ACTIVE.swap(false, Ordering::Relaxed) {
                return;
            }
            if let Ok(mut guard) = TRAY_HWND.lock() {
                if let Some(raw_hwnd) = guard.take() {
                    unsafe {
                        let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
                        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
                        nid.hWnd = raw_hwnd as HWND;
                        nid.uID = 1;
                        Shell_NotifyIconW(NIM_DELETE, &nid);
                        DestroyWindow(raw_hwnd as HWND);
                    }
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    const MACOS_ESCAPE_SCRIPT: &str = r#"
        window.addEventListener("keydown", (event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            if (event.target?.matches?.("input[type=search]:enabled:not([readonly])")) return;
            // WebKit resends Escape to AppKit after its own dialog/popover dismissal, so dismiss here instead.
            event.preventDefault();
            // shortcut: last open popover stands in for the topmost; revisit if nested popovers render out of DOM order.
            const popover = CSS.supports("selector(:popover-open)") && [...document.querySelectorAll("[popover]:popover-open:not([popover=manual])")].pop();
            if (popover) return popover.hidePopover();
            // shortcut: old WebKit treats open dialogs as modal; revisit if non-modal dialogs are added.
            const dialog = [...document.querySelectorAll(CSS.supports("selector(:modal)") ? "dialog:modal" : "dialog[open]")].pop();
            if (dialog?.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
        });
    "#;

    enum UserEvent {
        ServerReady,
        LoadTimedOut,
        PageLoaded,
        Reload,
        PrefsUpdated,
        LocaleChanged(crate::locale::Locale),
        ActiveTasksTick(usize),
        OpenSettings(Option<String>),
        #[cfg(target_os = "macos")]
        Menu(MenuId),
        #[cfg(not(target_os = "macos"))]
        Focus,
        #[cfg(windows)]
        Close,
        #[cfg(windows)]
        QuitRequested,
    }

    enum Quit {
        No,
        Flushing,
        ShuttingDown,
    }

    pub(super) fn run_event_loop(
        port: u16,
        #[cfg(not(target_os = "macos"))] focus_requests: super::instance::FocusRequests,
    ) {
        let origin = format!("http://127.0.0.1:{port}");
        // Before GTK starts: the window class the dock matches to the desktop
        // entry's StartupWMClass.
        #[cfg(target_os = "linux")]
        gtk::glib::set_prgname(Some("MobileSci"));
        let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();

        // Dashboard server on background workers (we're inside main's runtime).
        tokio::spawn(async move {
            let args = crate::UpArgs {
                port,
                remote: None,
                no_browser: true,
                no_agent: false,
                model: None,
                remote_host: false,
                desktop_app: true,
            };
            // The window is useless without its server, so the app goes with it.
            match crate::commands::up::run(args).await {
                Ok(()) => std::process::exit(0),
                Err(err) => {
                    eprintln!("mobilesci app: dashboard server exited: {err}");
                    crate::show_error_dialog(&format!("The dashboard server stopped: {err}"));
                    std::process::exit(1);
                }
            }
        });

        let ready = event_loop.create_proxy();
        tokio::spawn(async move {
            while tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_err()
            {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let _ = ready.send_event(UserEvent::ServerReady);
            tokio::time::sleep(Duration::from_secs(15)).await;
            let _ = ready.send_event(UserEvent::LoadTimedOut);
        });

        #[cfg(not(target_os = "macos"))]
        {
            let focus = event_loop.create_proxy();
            focus_requests.listen(move || {
                let _ = focus.send_event(UserEvent::Focus);
            });
        }
        #[cfg(windows)]
        set_taskbar_identity();

        let prefs_proxy = event_loop.create_proxy();
        crate::desktop_prefs::register_change_listener(Box::new(move |_| {
            let _ = prefs_proxy.send_event(UserEvent::PrefsUpdated);
        }));
        {
            let tick_proxy = event_loop.create_proxy();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(3));
                let _ = tick_proxy.send_event(UserEvent::ActiveTasksTick(
                    crate::desktop_prefs::active_tasks_count(),
                ));
            });
        }
        {
            let locale_proxy = event_loop.create_proxy();
            std::thread::spawn(move || {
                let mut rx = crate::locale::subscribe_locale_changes();
                loop {
                    match rx.blocking_recv() {
                        Ok(next) => {
                            let _ = locale_proxy.send_event(UserEvent::LocaleChanged(next));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
        }

        let initial_prefs = crate::desktop_prefs::load();
        let mut current_locale = crate::locale::Locale::effective_local();
        #[cfg(target_os = "macos")]
        let (menu, menu_handles) = {
            let menu_proxy = event_loop.create_proxy();
            MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
                let _ = menu_proxy.send_event(UserEvent::Menu(event.id));
            }));
            let handles = NativeMenuHandles {
                settings: MenuItem::new(
                    current_locale.text("Settings…", "设置…"),
                    true,
                    Some(Accelerator::new(Modifiers::META, Code::Comma)),
                ),
                check_updates: MenuItem::new(
                    current_locale.text("Check for Updates…", "检查更新…"),
                    true,
                    None,
                ),
                zoom_in: MenuItem::new(
                    current_locale.text("Zoom In", "放大界面"),
                    true,
                    Some(Accelerator::new(Modifiers::META, Code::Equal)),
                ),
                zoom_out: MenuItem::new(
                    current_locale.text("Zoom Out", "缩小界面"),
                    true,
                    Some(Accelerator::new(Modifiers::META, Code::Minus)),
                ),
                zoom_reset: MenuItem::new(
                    current_locale.text("Actual Size (100%)", "实际大小 (100%)"),
                    true,
                    Some(Accelerator::new(Modifiers::META, Code::Digit0)),
                ),
                always_on_top: MenuItem::new(
                    if initial_prefs.always_on_top {
                        current_locale.text("Unpin Always on Top", "取消始终置顶")
                    } else {
                        current_locale.text("Always on Top", "窗口始终置顶")
                    },
                    true,
                    None,
                ),
                reset_bounds: MenuItem::new(
                    current_locale.text("Reset Window Size (1280×820)", "重置默认尺寸 (1280×820)"),
                    true,
                    None,
                ),
                quit: MenuItem::new(
                    current_locale.text("Quit MobileSci", "退出 MobileSci"),
                    true,
                    Some(Accelerator::new(Modifiers::META, Code::KeyQ)),
                ),
                reload: MenuItem::new(
                    current_locale.text("Reload", "重新加载"),
                    true,
                    Some(Accelerator::new(Modifiers::META, Code::KeyR)),
                ),
            };
            match build_menu(&handles) {
                Ok(menu) => (menu, handles),
                Err(err) => {
                    crate::show_error_dialog(&format!("Could not build the menu bar: {err}"));
                    return;
                }
            }
        };

        let mut window_builder = WindowBuilder::new()
            .with_title("MobileSci")
            .with_min_inner_size(LogicalSize::new(720.0, 480.0))
            .with_always_on_top(initial_prefs.always_on_top)
            // Shown once the dashboard has loaded, so it rarely flashes blank.
            .with_visible(false);
        if initial_prefs.remember_window_bounds {
            if let Some(saved) = initial_prefs.window_bounds {
                window_builder = window_builder
                    .with_inner_size(LogicalSize::new(saved.width as f64, saved.height as f64));
                if bounds_visible_on_any_monitor(&event_loop, saved) {
                    window_builder = window_builder.with_position(tao::dpi::LogicalPosition::new(
                        saved.x as f64,
                        saved.y as f64,
                    ));
                }
                if saved.maximized {
                    window_builder = window_builder.with_maximized(true);
                }
            } else {
                window_builder = window_builder.with_inner_size(LogicalSize::new(
                    crate::desktop_prefs::DEFAULT_WINDOW_WIDTH as f64,
                    crate::desktop_prefs::DEFAULT_WINDOW_HEIGHT as f64,
                ));
            }
        } else {
            window_builder = window_builder.with_inner_size(LogicalSize::new(
                crate::desktop_prefs::DEFAULT_WINDOW_WIDTH as f64,
                crate::desktop_prefs::DEFAULT_WINDOW_HEIGHT as f64,
            ));
        }
        let window = window_builder;
        // The dashboard runs under the titlebar, leaving only the traffic lights.
        #[cfg(target_os = "macos")]
        let window = {
            use tao::platform::macos::WindowBuilderExtMacOS;
            window
                .with_titlebar_transparent(true)
                .with_title_hidden(true)
                .with_fullsize_content_view(true)
        };
        #[cfg(windows)]
        let window = {
            use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows};
            // The dashboard draws the titlebar and its caption buttons itself.
            window
                .with_decorations(false)
                .with_undecorated_shadow(true)
                // Resource 1 is the icon build.rs embeds in orx.exe.
                .with_window_icon(tao::window::Icon::from_resource(1, None).ok())
        };
        #[cfg(target_os = "linux")]
        let window = window.with_window_icon(linux_window_icon());
        let window = match window.build(&event_loop) {
            Ok(window) => Rc::new(window),
            Err(err) => {
                crate::show_error_dialog(&format!("Could not open the window: {err}"));
                return;
            }
        };
        // The dashboard's --base until the page reports what it shows under the titlebar.
        #[cfg(target_os = "macos")]
        set_titlebar_color(
            &window,
            None,
            match window.theme() {
                Theme::Dark => [0x0e, 0x0c, 0x0c],
                _ => [0xff, 0xff, 0xff],
            },
        );

        let shown = Rc::new(Cell::new(false));
        let replaced = Rc::new(RefCell::new(HashMap::new()));
        let platform_init_script = format!(
            "window.__ORX_DESKTOP__ = true; window.__ORX_DESKTOP_PLATFORM__ = '{}';",
            platform_js_name()
        );
        let builder = WebViewBuilder::new()
            .with_accept_first_mouse(true)
            // Lets the dashboard tell it is in the app, where pop-ups open in the browser.
            .with_initialization_script(&platform_init_script)
            // Pop-ups go to the browser, dashboard pages included: a window wry
            // opens itself has none of this window's handlers.
            .with_new_window_req_handler(|url, _features| {
                if super::opens_in_browser(&url) {
                    let prefs = crate::desktop_prefs::load();
                    let allowed = match prefs.external_link_policy {
                        crate::desktop_prefs::ExternalLinkPolicy::SystemBrowser => true,
                        crate::desktop_prefs::ExternalLinkPolicy::Ask => {
                            let loc = crate::locale::Locale::effective_local();
                            confirm_native(
                                loc.text(
                                    "Open external link in browser?",
                                    "在浏览器中打开外部链接？",
                                ),
                                &url,
                                loc.text("Open in Browser", "打开浏览器"),
                            )
                        }
                    };
                    if allowed {
                        crate::browser::open_browser(&url);
                    }
                }
                NewWindowResponse::Deny
            })
            .with_download_started_handler({
                let window = window.clone();
                let replaced = replaced.clone();
                move |url, path| choose_download_path(&window, url, path, &replaced)
            })
            .with_download_completed_handler(move |url, _path, success| {
                finish_replacing(&url, success, &replaced)
            })
            .with_document_title_changed_handler({
                let window = window.clone();
                move |title| window.set_title(&title)
            })
            .with_on_page_load_handler({
                let window = window.clone();
                let origin = origin.clone();
                let shown = shown.clone();
                let proxy = event_loop.create_proxy();
                move |event, url| {
                    if !matches!(event, PageLoadEvent::Finished) {
                        return;
                    }
                    let _ = proxy.send_event(UserEvent::PageLoaded);
                    if super::is_dashboard_url(&url, &origin) && !shown.replace(true) {
                        window.set_visible(true);
                        window.set_focus();
                    }
                }
            });
        #[cfg(not(target_os = "linux"))]
        let builder = builder.with_ipc_handler({
            let window = window.clone();
            let ipc_proxy = event_loop.create_proxy();
            move |request| {
                let message = request.body().as_str();
                match message {
                    "titlebar:drag" => {
                        let _ = window.drag_window();
                    }
                    "titlebar:zoom" => window.set_maximized(!window.is_maximized()),
                    "window:reset_bounds" => {
                        window.set_maximized(false);
                        window.set_inner_size(LogicalSize::new(
                            crate::desktop_prefs::DEFAULT_WINDOW_WIDTH as f64,
                            crate::desktop_prefs::DEFAULT_WINDOW_HEIGHT as f64,
                        ));
                    }
                    "window:reload" => {
                        let _ = ipc_proxy.send_event(UserEvent::Reload);
                    }
                    "window:open_settings" => {
                        let _ = ipc_proxy.send_event(UserEvent::OpenSettings(None));
                    }
                    #[cfg(windows)]
                    "titlebar:minimize" => window.set_minimized(true),
                    #[cfg(windows)]
                    "titlebar:close" => {
                        let _ = ipc_proxy.send_event(UserEvent::Close);
                    }
                    _ => {
                        if let Some(val) = message.strip_prefix("window:always_on_top:") {
                            let on = val == "true";
                            window.set_always_on_top(on);
                            let _ = crate::desktop_prefs::update(
                                crate::desktop_prefs::DesktopPrefsPatch {
                                    always_on_top: Some(on),
                                    ..Default::default()
                                },
                            );
                        } else if let Some(val) = message.strip_prefix("window:zoom:") {
                            if let Ok(z) = val.parse::<f64>() {
                                let _ = crate::desktop_prefs::update(
                                    crate::desktop_prefs::DesktopPrefsPatch {
                                        zoom_factor: Some(z),
                                        ..Default::default()
                                    },
                                );
                            }
                        }
                        #[cfg(windows)]
                        if let Some(direction) = message
                            .strip_prefix("titlebar:resize:")
                            .and_then(top_resize_direction)
                        {
                            let _ = window.drag_resize_window(direction);
                        }
                        #[cfg(target_os = "macos")]
                        if let Some((appearance, color)) = parse_titlebar_message(message) {
                            set_titlebar_color(&window, appearance, color);
                        }
                    }
                }
            }
        });
        #[cfg(target_os = "macos")]
        // Run after dashboard handlers; keep overlay dismissal, not WebKit's native fullscreen exit.
        let builder = builder
            .with_initialization_script("window.__ORX_MAC_TITLEBAR__ = true;")
            .with_initialization_script_for_main_only(MACOS_ESCAPE_SCRIPT, false);
        #[cfg(windows)]
        let builder = builder.with_initialization_script("window.__ORX_WIN_TITLEBAR__ = true;");
        #[cfg(not(target_os = "linux"))]
        let webview = builder.build(&*window);
        // `build` supports only X11 on Linux.
        #[cfg(target_os = "linux")]
        let webview = {
            use tao::platform::unix::WindowExtUnix;
            use wry::WebViewBuilderExtUnix;
            let vbox = window
                .default_vbox()
                .expect("tao gives every window a default vbox");
            builder.build_gtk(vbox)
        };
        let webview = match webview {
            Ok(webview) => webview,
            Err(err) => {
                crate::show_error_dialog(&format!("Could not open the dashboard view: {err}"));
                return;
            }
        };
        #[cfg(target_os = "macos")]
        add_confirm_panel(&webview);

        let mut quit = Quit::No;
        let mut keep_awake = KeepAwakeGuard::new();
        let mut active_tasks = crate::desktop_prefs::active_tasks_count();
        #[cfg(target_os = "macos")]
        let mut mac_tray: Option<TrayHandles> = None;
        #[cfg(windows)]
        let tray_proxy = event_loop.create_proxy();
        // What the loaded page was last told; a new page starts unmaximized.
        #[cfg(windows)]
        let mut page_maximized = false;
        event_loop.run(move |event, _, control_flow| match event {
            Event::NewEvents(StartCause::Init) => {
                *control_flow = ControlFlow::Wait;
                let prefs = crate::desktop_prefs::load();
                keep_awake.update(prefs.prevent_sleep_while_running && active_tasks > 0);
                #[cfg(target_os = "macos")]
                {
                    menu.init_for_nsapp();
                    if prefs.tray_enabled {
                        mac_tray = create_macos_tray(
                            current_locale,
                            active_tasks,
                            prefs.tray_show_active_count,
                        );
                    }
                }
                #[cfg(windows)]
                tray::sync(
                    prefs.tray_enabled,
                    active_tasks,
                    prefs.tray_show_active_count,
                    &tray_proxy,
                );
            }
            Event::UserEvent(UserEvent::LocaleChanged(next)) => {
                current_locale = next;
                let prefs = crate::desktop_prefs::load();
                #[cfg(target_os = "macos")]
                {
                    menu_handles
                        .settings
                        .set_text(current_locale.text("Settings…", "设置…"));
                    menu_handles
                        .check_updates
                        .set_text(current_locale.text("Check for Updates…", "检查更新…"));
                    menu_handles
                        .zoom_in
                        .set_text(current_locale.text("Zoom In", "放大界面"));
                    menu_handles
                        .zoom_out
                        .set_text(current_locale.text("Zoom Out", "缩小界面"));
                    menu_handles
                        .zoom_reset
                        .set_text(current_locale.text("Actual Size (100%)", "实际大小 (100%)"));
                    menu_handles.always_on_top.set_text(if prefs.always_on_top {
                        current_locale.text("Unpin Always on Top", "取消始终置顶")
                    } else {
                        current_locale.text("Always on Top", "窗口始终置顶")
                    });
                    menu_handles.reset_bounds.set_text(
                        current_locale.text("Reset Window Size (1280×820)", "重置默认尺寸 (1280×820)"),
                    );
                    menu_handles
                        .quit
                        .set_text(current_locale.text("Quit MobileSci", "退出 MobileSci"));
                    menu_handles
                        .reload
                        .set_text(current_locale.text("Reload", "重新加载"));
                    if let Some(ref tray) = mac_tray {
                        update_macos_tray(
                            tray,
                            current_locale,
                            active_tasks,
                            prefs.tray_show_active_count,
                        );
                    }
                }
                #[cfg(windows)]
                tray::sync(
                    prefs.tray_enabled,
                    active_tasks,
                    prefs.tray_show_active_count,
                    &tray_proxy,
                );
                #[cfg(target_os = "linux")]
                let _ = prefs;
            }
            Event::UserEvent(UserEvent::PrefsUpdated) if matches!(quit, Quit::No) => {
                let prefs = crate::desktop_prefs::load();
                window.set_always_on_top(prefs.always_on_top);
                let _ = webview.zoom(prefs.zoom_factor);
                keep_awake.update(prefs.prevent_sleep_while_running && active_tasks > 0);
                #[cfg(target_os = "macos")]
                {
                    menu_handles.always_on_top.set_text(if prefs.always_on_top {
                        current_locale.text("Unpin Always on Top", "取消始终置顶")
                    } else {
                        current_locale.text("Always on Top", "窗口始终置顶")
                    });
                    if prefs.tray_enabled {
                        if let Some(ref tray) = mac_tray {
                            update_macos_tray(
                                tray,
                                current_locale,
                                active_tasks,
                                prefs.tray_show_active_count,
                            );
                        } else {
                            mac_tray = create_macos_tray(
                                current_locale,
                                active_tasks,
                                prefs.tray_show_active_count,
                            );
                        }
                    } else {
                        mac_tray = None;
                    }
                }
                #[cfg(windows)]
                tray::sync(
                    prefs.tray_enabled,
                    active_tasks,
                    prefs.tray_show_active_count,
                    &tray_proxy,
                );
            }
            Event::UserEvent(UserEvent::ActiveTasksTick(count)) if matches!(quit, Quit::No) => {
                if count != active_tasks {
                    active_tasks = count;
                    let prefs = crate::desktop_prefs::load();
                    keep_awake.update(prefs.prevent_sleep_while_running && active_tasks > 0);
                    #[cfg(target_os = "macos")]
                    if let Some(ref tray) = mac_tray {
                        update_macos_tray(
                            tray,
                            current_locale,
                            active_tasks,
                            prefs.tray_show_active_count,
                        );
                    }
                    #[cfg(windows)]
                    tray::sync(
                        prefs.tray_enabled,
                        active_tasks,
                        prefs.tray_show_active_count,
                        &tray_proxy,
                    );
                }
            }
            Event::UserEvent(UserEvent::OpenSettings(tab)) if matches!(quit, Quit::No) => {
                shown.set(true);
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
                dispatch_open_settings(&webview, tab.as_deref());
            }
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => match quit {
                Quit::No => {}
                // The server's own shutdown path stops the agents and then exits
                // the process.
                Quit::Flushing => {
                    crate::commands::up::request_shutdown();
                    quit = Quit::ShuttingDown;
                    *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_secs(5));
                }
                Quit::ShuttingDown => {
                    #[cfg(windows)]
                    tray::remove();
                    *control_flow = ControlFlow::Exit;
                }
            },
            Event::UserEvent(UserEvent::ServerReady) if matches!(quit, Quit::No) => {
                let target =
                    super::take_pending_deeplink_route().unwrap_or_else(|| "/".to_string());
                let _ = webview.load_url(&format!("{origin}{target}"));
            }
            // A window that never appears is worse than a blank one.
            Event::UserEvent(UserEvent::LoadTimedOut)
                if matches!(quit, Quit::No) && !shown.replace(true) =>
            {
                eprintln!("mobilesci app: the dashboard has not finished loading; showing the window anyway");
                window.set_visible(true);
                window.set_focus();
            }
            Event::UserEvent(UserEvent::PageLoaded) if matches!(quit, Quit::No) => {
                let prefs = crate::desktop_prefs::load();
                let _ = webview.zoom(prefs.zoom_factor);
                #[cfg(windows)]
                {
                    page_maximized = window.is_maximized();
                    sync_maximized(&webview, page_maximized);
                }
            }
            Event::UserEvent(UserEvent::Reload) if matches!(quit, Quit::No) => {
                let _ = webview.reload();
            }
            #[cfg(windows)]
            Event::UserEvent(UserEvent::Close) => {
                save_current_bounds(&window);
                let prefs = crate::desktop_prefs::load();
                match prefs.close_behavior {
                    crate::desktop_prefs::CloseBehavior::Tray if prefs.tray_enabled => {
                        window.set_visible(false);
                    }
                    crate::desktop_prefs::CloseBehavior::Taskbar => {
                        window.set_minimized(true);
                    }
                    _ => {
                        let (title, body, ok) = confirm_quit_copy(current_locale, active_tasks);
                        let confirmed = !prefs.confirm_quit_with_active_tasks
                            || active_tasks == 0
                            || confirm_native(title, &body, ok);
                        if confirmed {
                            tray::remove();
                            begin_quit(&mut quit, &window, &webview, control_flow);
                        }
                    }
                }
            }
            #[cfg(windows)]
            Event::UserEvent(UserEvent::QuitRequested) => {
                let prefs = crate::desktop_prefs::load();
                let (title, body, ok) = confirm_quit_copy(current_locale, active_tasks);
                let confirmed = !prefs.confirm_quit_with_active_tasks
                    || active_tasks == 0
                    || confirm_native(title, &body, ok);
                if confirmed {
                    save_current_bounds(&window);
                    tray::remove();
                    begin_quit(&mut quit, &window, &webview, control_flow);
                }
            }
            #[cfg(windows)]
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } if window.is_maximized() != page_maximized => {
                page_maximized = !page_maximized;
                sync_maximized(&webview, page_maximized);
            }
            #[cfg(target_os = "macos")]
            Event::UserEvent(UserEvent::Menu(id)) => {
                let tray_show = mac_tray.as_ref().is_some_and(|t| id == t.show.id());
                let tray_settings = mac_tray.as_ref().is_some_and(|t| id == t.settings.id());
                let tray_quit = mac_tray.as_ref().is_some_and(|t| id == t.quit.id());
                if id == menu_handles.quit.id() || tray_quit {
                    let prefs = crate::desktop_prefs::load();
                    let (title, body, ok) = confirm_quit_copy(current_locale, active_tasks);
                    let confirmed = !prefs.confirm_quit_with_active_tasks
                        || active_tasks == 0
                        || confirm_native(title, &body, ok);
                    if confirmed {
                        save_current_bounds(&window);
                        mac_tray = None;
                        begin_quit(&mut quit, &window, &webview, control_flow);
                    }
                } else if id == menu_handles.reload.id() {
                    let _ = webview.reload();
                } else if id == menu_handles.settings.id() || tray_settings {
                    shown.set(true);
                    window.set_visible(true);
                    window.set_focus();
                    dispatch_open_settings(&webview, None);
                } else if id == menu_handles.check_updates.id() {
                    shown.set(true);
                    window.set_visible(true);
                    window.set_focus();
                    dispatch_open_settings(&webview, Some("about"));
                } else if id == menu_handles.zoom_in.id() {
                    let next = crate::desktop_prefs::clamp_zoom(
                        crate::desktop_prefs::load().zoom_factor + 0.1,
                    );
                    let _ = crate::desktop_prefs::update(crate::desktop_prefs::DesktopPrefsPatch {
                        zoom_factor: Some(next),
                        ..Default::default()
                    });
                    let _ = webview.zoom(next);
                } else if id == menu_handles.zoom_out.id() {
                    let next = crate::desktop_prefs::clamp_zoom(
                        crate::desktop_prefs::load().zoom_factor - 0.1,
                    );
                    let _ = crate::desktop_prefs::update(crate::desktop_prefs::DesktopPrefsPatch {
                        zoom_factor: Some(next),
                        ..Default::default()
                    });
                    let _ = webview.zoom(next);
                } else if id == menu_handles.zoom_reset.id() {
                    let _ = crate::desktop_prefs::update(crate::desktop_prefs::DesktopPrefsPatch {
                        zoom_factor: Some(1.0),
                        ..Default::default()
                    });
                    let _ = webview.zoom(1.0);
                } else if id == menu_handles.always_on_top.id() {
                    let next = !crate::desktop_prefs::load().always_on_top;
                    window.set_always_on_top(next);
                    let _ = crate::desktop_prefs::update(crate::desktop_prefs::DesktopPrefsPatch {
                        always_on_top: Some(next),
                        ..Default::default()
                    });
                } else if id == menu_handles.reset_bounds.id() {
                    window.set_maximized(false);
                    window.set_inner_size(LogicalSize::new(
                        crate::desktop_prefs::DEFAULT_WINDOW_WIDTH as f64,
                        crate::desktop_prefs::DEFAULT_WINDOW_HEIGHT as f64,
                    ));
                } else if tray_show {
                    shown.set(true);
                    window.set_visible(true);
                    window.set_focus();
                }
            }
            // Even before the page loads: a launch that brings nothing up looks
            // like a broken app. While quitting it must stay hidden.
            #[cfg(not(target_os = "macos"))]
            Event::UserEvent(UserEvent::Focus) if matches!(quit, Quit::No) => {
                shown.set(true);
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
                if let Some(target) = super::take_pending_deeplink_route() {
                    let _ = webview.load_url(&format!("{origin}{target}"));
                }
            }
            #[cfg(target_os = "macos")]
            Event::Opened { urls, .. } if matches!(quit, Quit::No) => {
                for url in urls {
                    if let Some(target) = super::parse_deeplink_route(url.as_str()) {
                        let _ = webview.load_url(&format!("{origin}{target}"));
                        break;
                    }
                }
                shown.set(true);
                window.set_visible(true);
                window.set_focus();
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                save_current_bounds(&window);
                let prefs = crate::desktop_prefs::load();
                #[cfg(target_os = "macos")]
                match prefs.close_behavior {
                    crate::desktop_prefs::CloseBehavior::Quit => {
                        let (title, body, ok) = confirm_quit_copy(current_locale, active_tasks);
                        let confirmed = !prefs.confirm_quit_with_active_tasks
                            || active_tasks == 0
                            || confirm_native(title, &body, ok);
                        if confirmed {
                            mac_tray = None;
                            begin_quit(&mut quit, &window, &webview, control_flow);
                        }
                    }
                    _ => {
                        // AppKit switches Spaces when hiding the app, unlike ordering out its window.
                        NSApplication::sharedApplication(MainThreadMarker::new().unwrap()).hide(None);
                    }
                }
                #[cfg(windows)]
                match prefs.close_behavior {
                    crate::desktop_prefs::CloseBehavior::Tray if prefs.tray_enabled => {
                        window.set_visible(false);
                    }
                    crate::desktop_prefs::CloseBehavior::Taskbar => {
                        window.set_minimized(true);
                    }
                    _ => {
                        let (title, body, ok) = confirm_quit_copy(current_locale, active_tasks);
                        let confirmed = !prefs.confirm_quit_with_active_tasks
                            || active_tasks == 0
                            || confirm_native(title, &body, ok);
                        if confirmed {
                            tray::remove();
                            begin_quit(&mut quit, &window, &webview, control_flow);
                        }
                    }
                }
                #[cfg(target_os = "linux")]
                {
                    let _ = prefs;
                    begin_quit(&mut quit, &window, &webview, control_flow);
                }
            }
            #[cfg(target_os = "macos")]
            Event::Reopen { .. } => {
                shown.set(true);
                window.set_visible(true);
                window.set_focus();
            }
            _ => {}
        })
    }

    fn begin_quit(
        quit: &mut Quit,
        window: &Window,
        webview: &WebView,
        control_flow: &mut ControlFlow,
    ) {
        // A repeat request would restart the sequence and push back the fallback exit.
        if !matches!(quit, Quit::No) {
            return;
        }
        window.set_visible(false);
        // Unloading fires the page's `pagehide` flush of workspace state,
        // which has to reach the in-process server before it exits.
        let _ = webview.load_url("about:blank");
        *quit = Quit::Flushing;
        *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(300));
    }

    /// The AppImage's icon, for the title bar and a taskbar that doesn't match
    /// the window to an installed desktop entry.
    #[cfg(target_os = "linux")]
    fn linux_window_icon() -> Option<tao::window::Icon> {
        let png = include_bytes!("../../linux/MobileSci.png");
        let mut reader = png::Decoder::new(std::io::Cursor::new(png))
            .read_info()
            .ok()?;
        let mut rgba = vec![0; reader.output_buffer_size()?];
        let frame = reader.next_frame(&mut rgba).ok()?;
        rgba.truncate(frame.buffer_size());
        tao::window::Icon::from_rgba(rgba, frame.width, frame.height).ok()
    }

    /// Matches the Start menu shortcut's AppUserModelID, so the taskbar groups
    /// the window with the shortcut and pins the launcher rather than orx.exe.
    #[cfg(windows)]
    fn set_taskbar_identity() {
        use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

        let id = super::wide("MobileSci.Desktop");
        // SAFETY: the string is NUL-terminated and outlives the call.
        unsafe { SetCurrentProcessExplicitAppUserModelID(id.as_ptr()) };
    }

    /// Reads desktopTitlebar.ts's `titlebar:<preference>:<rrggbb>` message. A "system"
    /// preference leaves the appearance unforced so the page still sees OS changes.
    #[cfg(target_os = "macos")]
    fn parse_titlebar_message(message: &str) -> Option<(Option<Theme>, [u8; 3])> {
        let (preference, hex) = message.strip_prefix("titlebar:")?.split_once(':')?;
        let appearance = match preference {
            "system" => None,
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => return None,
        };
        if hex.len() != 6 {
            return None;
        }
        let channel = |i: usize| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok();
        Some((appearance, [channel(0)?, channel(2)?, channel(4)?]))
    }

    #[cfg(target_os = "macos")]
    fn set_titlebar_color(window: &Window, appearance: Option<Theme>, [r, g, b]: [u8; 3]) {
        window.set_theme(appearance);
        window.set_background_color(Some((r, g, b, 0xff)));
    }

    /// The top edge only: the shadow frame tao keeps around an undecorated window
    /// resizes the others, but the webview covers the top.
    #[cfg(windows)]
    fn top_resize_direction(edge: &str) -> Option<tao::window::ResizeDirection> {
        use tao::window::ResizeDirection;
        match edge {
            "n" => Some(ResizeDirection::North),
            "ne" => Some(ResizeDirection::NorthEast),
            "nw" => Some(ResizeDirection::NorthWest),
            _ => None,
        }
    }

    /// The page swaps its maximize and restore buttons on this.
    #[cfg(windows)]
    fn sync_maximized(webview: &WebView, maximized: bool) {
        let script =
            format!("document.documentElement.toggleAttribute('data-maximized', {maximized});");
        let _ = webview.evaluate_script(&script);
    }

    #[cfg(target_os = "macos")]
    fn build_menu(handles: &NativeMenuHandles) -> muda::Result<Menu> {
        let about = AboutMetadata {
            name: Some("MobileSci".into()),
            version: Some(env!("CARGO_PKG_VERSION").into()),
            ..Default::default()
        };
        Menu::with_items(&[
            &Submenu::with_items(
                "MobileSci",
                true,
                &[
                    &PredefinedMenuItem::about(None, Some(about)),
                    &PredefinedMenuItem::separator(),
                    &handles.settings,
                    &handles.check_updates,
                    &PredefinedMenuItem::separator(),
                    &PredefinedMenuItem::services(None),
                    &PredefinedMenuItem::separator(),
                    &PredefinedMenuItem::hide(None),
                    &PredefinedMenuItem::hide_others(None),
                    &PredefinedMenuItem::show_all(None),
                    &PredefinedMenuItem::separator(),
                    &handles.quit,
                ],
            )?,
            &Submenu::with_items(
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(None),
                    &PredefinedMenuItem::redo(None),
                    &PredefinedMenuItem::separator(),
                    &PredefinedMenuItem::cut(None),
                    &PredefinedMenuItem::copy(None),
                    &PredefinedMenuItem::paste(None),
                    &PredefinedMenuItem::select_all(None),
                ],
            )?,
            &Submenu::with_items(
                "View",
                true,
                &[
                    &handles.reload,
                    &PredefinedMenuItem::separator(),
                    &handles.zoom_in,
                    &handles.zoom_out,
                    &handles.zoom_reset,
                    &PredefinedMenuItem::separator(),
                    &PredefinedMenuItem::fullscreen(None),
                ],
            )?,
            &Submenu::with_items(
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(None),
                    &PredefinedMenuItem::maximize(None),
                    &PredefinedMenuItem::separator(),
                    &handles.always_on_top,
                    &handles.reset_bounds,
                    &PredefinedMenuItem::separator(),
                    &PredefinedMenuItem::close_window(None),
                ],
            )?,
        ])
    }

    /// Without a handler WKWebView drops downloads and WebView2 saves them
    /// silently into Downloads; ask where, unless user configured a default folder.
    fn choose_download_path(
        window: &Window,
        url: String,
        path: &mut PathBuf,
        replaced: &RefCell<HashMap<String, PathBuf>>,
    ) -> bool {
        let prefs = crate::desktop_prefs::load();
        if matches!(
            prefs.download_policy,
            crate::desktop_prefs::DownloadPolicy::DefaultDir
        ) {
            let dir = if !prefs.download_dir.is_empty() {
                PathBuf::from(&prefs.download_dir)
            } else if let Some(d) = dirs::download_dir().or_else(dirs::home_dir) {
                d
            } else {
                return false;
            };
            let _ = std::fs::create_dir_all(&dir);
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "download".to_string());
            *path = unique_download_path(&dir, &name);
            return true;
        }
        let Some(chosen) = ask_save_path(window, path) else {
            return false;
        };
        // No webview writes over an existing file, and the dialog has already
        // confirmed replacing it; the original waits aside until the download
        // completes, or comes back if it doesn't.
        if chosen.exists() {
            if std::fs::rename(&chosen, set_aside_path(&chosen)).is_err() {
                return false;
            }
            replaced.borrow_mut().insert(url, chosen.clone());
        }
        *path = chosen;
        true
    }

    #[cfg(not(target_os = "linux"))]
    fn ask_save_path(window: &Window, suggested: &std::path::Path) -> Option<PathBuf> {
        let mut dialog = rfd::FileDialog::new();
        // Owned by the window, which Windows disables while the dialog is up. On
        // macOS a parent turns the panel into a sheet, which a hidden window can't show.
        #[cfg(windows)]
        {
            dialog = dialog.set_parent(window);
        }
        #[cfg(not(windows))]
        let _ = window;
        if let Some(dir) = suggested.parent() {
            dialog = dialog.set_directory(dir);
        }
        if let Some(name) = suggested.file_name() {
            dialog = dialog.set_file_name(name.to_string_lossy());
        }
        dialog.save_file()
    }

    /// On the main thread, which owns GTK here: WebKit asks from a signal
    /// handler there, and the modal loop keeps the window painting.
    #[cfg(target_os = "linux")]
    fn ask_save_path(window: &Window, suggested: &std::path::Path) -> Option<PathBuf> {
        use gtk::prelude::*;
        use tao::platform::unix::WindowExtUnix;

        let dialog = gtk::FileChooserDialog::with_buttons(
            None,
            Some(window.gtk_window()),
            gtk::FileChooserAction::Save,
            &[
                ("_Cancel", gtk::ResponseType::Cancel),
                ("_Save", gtk::ResponseType::Accept),
            ],
        );
        dialog.set_do_overwrite_confirmation(true);
        if let Some(dir) = suggested.parent() {
            dialog.set_current_folder(dir);
        }
        if let Some(name) = suggested.file_name() {
            dialog.set_current_name(&name.to_string_lossy());
        }
        let chosen = (dialog.run() == gtk::ResponseType::Accept)
            .then(|| dialog.filename())
            .flatten();
        dialog.close();
        chosen
    }

    /// Keyed by URL: wry reports no path on a finished macOS download, nor on
    /// a failed Linux one.
    fn finish_replacing(url: &str, success: bool, replaced: &RefCell<HashMap<String, PathBuf>>) {
        let Some(path) = replaced.borrow_mut().remove(url) else {
            return;
        };
        let original = set_aside_path(&path);
        let _ = if success {
            std::fs::remove_file(original)
        } else {
            std::fs::rename(original, path)
        };
    }

    fn set_aside_path(path: &Path) -> PathBuf {
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(".orx-replaced");
        path.with_file_name(name)
    }

    /// wry's WKUIDelegate has no confirm panel, and without one WebKit answers
    /// every `window.confirm` with false, so add it to the delegate's class.
    #[cfg(target_os = "macos")]
    fn add_confirm_panel(webview: &WebView) {
        type ConfirmPanel = unsafe extern "C-unwind" fn(
            &AnyObject,
            Sel,
            *mut AnyObject,
            &NSString,
            *mut AnyObject,
            &block2::Block<dyn Fn(Bool)>,
        );
        let wk = webview.webview();
        unsafe {
            let delegate: *mut AnyObject = objc2::msg_send![&*wk, UIDelegate];
            let Some(delegate) = delegate.as_ref() else {
                return;
            };
            let class: *const AnyClass = delegate.class();
            let imp: ConfirmPanel = run_confirm_panel;
            objc2::ffi::class_addMethod(
                class.cast_mut(),
                objc2::sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
                std::mem::transmute::<ConfirmPanel, objc2::runtime::Imp>(imp),
                c"v@:@@@@?".as_ptr(),
            );
            // WebKit reads which methods a delegate has only when it is set.
            let _: () = objc2::msg_send![&*wk, setUIDelegate: delegate];
        }
    }

    #[cfg(target_os = "macos")]
    unsafe extern "C-unwind" fn run_confirm_panel(
        _this: &AnyObject,
        _cmd: Sel,
        _webview: *mut AnyObject,
        message: &NSString,
        _frame: *mut AnyObject,
        handler: &block2::Block<dyn Fn(Bool)>,
    ) {
        // SAFETY: WebKit calls its UI delegate on the main thread.
        let mtm = unsafe { MainThreadMarker::new_unchecked() };
        // An NSAlert modal keeps the run loop turning, so the window still paints.
        let alert = NSAlert::new(mtm);
        alert.setMessageText(message);
        alert.addButtonWithTitle(&NSString::from_str("OK"));
        alert.addButtonWithTitle(&NSString::from_str("Cancel"));
        let confirmed = alert.runModal() == NSAlertFirstButtonReturn;
        handler.call((Bool::new(confirmed),));
    }

    #[cfg(all(test, target_os = "macos"))]
    mod tests {
        use super::parse_titlebar_message;
        use tao::window::Theme;

        #[test]
        fn titlebar_messages_carry_a_preference_and_an_opaque_color() {
            assert_eq!(
                parse_titlebar_message("titlebar:system:0e0c0c"),
                Some((None, [0x0e, 0x0c, 0x0c]))
            );
            assert_eq!(
                parse_titlebar_message("titlebar:dark:FfFfFf"),
                Some((Some(Theme::Dark), [0xff, 0xff, 0xff]))
            );
            for message in [
                "titlebar:drag",
                "titlebar:dark:fff",
                "titlebar:sepia:ffffff",
                "titlebar:dark:zzzzzz",
                "titlebar:dark:ffffé",
                "theme:dark:ffffff",
            ] {
                assert_eq!(parse_titlebar_message(message), None, "{message}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{desktop_entry, is_bundle_exe_launch, is_dashboard_url, opens_in_browser};
    use std::ffi::OsStr;
    use std::path::Path;

    #[test]
    fn the_desktop_entry_launches_the_appimage_wherever_it_is() {
        let entry = desktop_entry(
            r"/home/me/My Apps/Open$Re%1\x.AppImage",
            "/home/me/.local/share/icons/hicolor/256x256/apps/mobilesci.png",
        );
        assert!(entry.contains("\nExec=\"/home/me/My Apps/Open\\\\$Re%%1\\\\\\\\x.AppImage\"\n"));
        assert!(entry.contains("\nTryExec=/home/me/My Apps/Open$Re%1\\\\x.AppImage\n"));
        assert!(entry
            .contains("\nIcon=/home/me/.local/share/icons/hicolor/256x256/apps/mobilesci.png\n"));
        assert!(entry.contains("\nStartupWMClass=MobileSci\n"));
        assert!(!entry.contains("orx app"));
    }

    const EXE: &str = "/Applications/MobileSci.app/Contents/MacOS/MobileSci";

    #[test]
    fn finder_and_direct_runs_of_the_bundle_exe_are_app_launches() {
        assert!(is_bundle_exe_launch(Path::new(EXE), Some(OsStr::new(EXE))));
        assert!(is_bundle_exe_launch(
            Path::new(EXE),
            Some(OsStr::new("./MobileSci"))
        ));
    }

    #[test]
    fn the_bundles_orx_symlink_stays_a_cli() {
        // `exe` is canonicalized, so the symlink shows up only in argv.
        assert!(!is_bundle_exe_launch(
            Path::new(EXE),
            Some(OsStr::new("orx"))
        ));
        assert!(!is_bundle_exe_launch(
            Path::new(EXE),
            Some(OsStr::new("/Applications/MobileSci.app/Contents/MacOS/orx"))
        ));
        assert!(!is_bundle_exe_launch(
            Path::new(EXE),
            Some(OsStr::new("msci"))
        ));
        assert!(!is_bundle_exe_launch(
            Path::new(EXE),
            Some(OsStr::new(
                "/Applications/MobileSci.app/Contents/MacOS/msci"
            ))
        ));
    }

    #[test]
    fn installs_outside_a_bundle_are_never_app_launches() {
        assert!(!is_bundle_exe_launch(
            Path::new("/usr/local/bin/orx"),
            Some(OsStr::new("orx"))
        ));
        assert!(!is_bundle_exe_launch(Path::new(EXE), None));
    }

    #[test]
    fn only_dashboard_pages_count_as_the_dashboard() {
        let origin = "http://127.0.0.1:4793";
        assert!(is_dashboard_url("http://127.0.0.1:4793", origin));
        assert!(is_dashboard_url(
            "http://127.0.0.1:4793/remote-launch",
            origin
        ));
        assert!(!is_dashboard_url("about:blank", origin));
        assert!(!is_dashboard_url("http://127.0.0.1:47930/", origin));
        assert!(!is_dashboard_url("https://github.com/alphaXiv", origin));
        assert!(!is_dashboard_url(
            "https://www.overleaf.com/project",
            origin
        ));
    }

    #[test]
    fn only_web_and_mail_links_reach_the_system_browser() {
        assert!(opens_in_browser("https://github.com/alphaXiv"));
        assert!(opens_in_browser("http://127.0.0.1:4793/api/artifacts/raw"));
        assert!(opens_in_browser("mailto:team@example.com"));
        assert!(!opens_in_browser("ssh://attacker.example"));
        assert!(!opens_in_browser("vscode://file/etc/passwd"));
        assert!(!opens_in_browser(
            "x-apple.systempreferences:com.apple.preference"
        ));
    }

    #[test]
    fn deeplink_routes_are_strictly_whitelisted() {
        assert_eq!(
            super::parse_deeplink_route("mobilesci://open?app=metabolomics"),
            Some("/apps/metabolomics".to_string())
        );
        assert_eq!(
            super::parse_deeplink_route("mobilesci://open?app=metabolomics&project=proj_123"),
            Some("/apps/metabolomics?project=proj_123".to_string())
        );
        assert_eq!(
            super::parse_deeplink_route("mobilesci://open?path=/settings/account"),
            Some("/settings/account".to_string())
        );
        assert_eq!(
            super::parse_deeplink_route("mobilesci://open?path=//evil.com"),
            Some("/projects".to_string())
        );
        assert_eq!(super::parse_deeplink_route("https://evil.com"), None);
    }
}
