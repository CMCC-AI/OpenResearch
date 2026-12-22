use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::Response;

use super::gateway::*;
use super::probe::*;
use super::*;
use crate::commands::remote_host::HOST_NOT_RESPONDING;

fn sample_paths() -> RemoteInstallPaths {
    RemoteInstallPaths {
        user: "me".into(),
        binary: "/home/me/.cargo/bin/orx".into(),
        database: "/home/me/.local/share/openresearch/orx.db".into(),
        cache: "/scratch/me/openresearch/repos".into(),
        settings: "/home/me/.config/openresearch/settings.json".into(),
    }
}

fn sample_session() -> RemoteSession {
    RemoteSession {
        target: parse_remote_target("example"),
        client: crate::net::loopback_client().build().unwrap(),
        info: RwLock::new(RemoteSessionInfo {
            id: "session".into(),
            host: "example".into(),
            user: None,
            status: RemoteSessionStatus::Connecting,
            version: None,
            dashboard_protocol: None,
            gateway_url: "http://127.0.0.1:1".into(),
            error: None,
            repair_command: None,
            install_paths: None,
            ui_preferences: RemoteUiPreferences::default(),
            can_start_new_host: false,
        }),
        route: RwLock::new(None),
        operation: Mutex::new(()),
        connection: Mutex::new(None),
        gateway_task: Mutex::new(None),
        generation: AtomicU64::new(0),
        dev_origin: None,
        expected_instance: std::sync::RwLock::new(None),
    }
}

#[test]
fn stale_prepare_cannot_restore_a_cleared_expected_instance() {
    let session = sample_session();
    let stale = advance_generation(&session, false);
    let current = advance_generation(&session, true);

    assert!(!set_expected_instance_if_current(
        &session,
        stale,
        "stale".into()
    ));
    assert_eq!(session.generation.load(Ordering::SeqCst), current);
    assert_eq!(*session.expected_instance.read().unwrap(), None);
}

#[test]
fn forward_and_remote_attach_use_the_daemon_port() {
    assert_eq!(forward_spec(4899, 4900), "127.0.0.1:4899:127.0.0.1:4900");
    let command =
        remote_attach_cmd("/home/me/.cargo/bin/orx", "instance-1", &sample_paths()).unwrap();
    assert!(command.contains("/home/me/.cargo/bin/orx"));
    assert!(command.contains("remote-host attach --expected-instance"));
    assert!(command.contains("instance-1"));
    assert!(command.contains("ORX_DATA_DIR="));
    assert!(command.contains("ORX_CACHE_DIR="));
}

#[test]
fn reconnect_retries_transport_but_not_authentication_failures() {
    assert!(retryable_ssh_transport_error(
        "ssh ini failed (exit 255): Connection timed out"
    ));
    assert!(!retryable_ssh_transport_error(
        "ssh ini failed (exit 255): Permission denied (publickey)"
    ));
    assert!(!retryable_ssh_transport_error(
        "ssh ini failed (exit 1): expected host is no longer running"
    ));
    assert!(retryable_ssh_transport_error(
        "ssh ini failed (exit 1): orx remote-host: The persistent MobileSci host is not responding. Try again in a moment."
    ));
}

#[tokio::test]
async fn a_busy_host_is_asked_again_before_it_is_reported() {
    let busy = || anyhow!("ssh ini failed (exit 1): orx remote-host: {HOST_NOT_RESPONDING}");
    let mut calls = 0;
    let recovered = retry_busy_host_with_delay(Duration::ZERO, || {
        calls += 1;
        let result = if calls < 3 { Err(busy()) } else { Ok(calls) };
        async move { result }
    })
    .await;
    assert_eq!(recovered.unwrap(), 3);

    let mut calls = 0;
    let stuck = retry_busy_host_with_delay(Duration::ZERO, || {
        calls += 1;
        async move { Err::<(), _>(busy()) }
    })
    .await;
    assert!(stuck.unwrap_err().to_string().contains(HOST_NOT_RESPONDING));
    assert_eq!(calls, 3);

    let mut calls = 0;
    let gone = retry_busy_host_with_delay(Duration::ZERO, || {
        calls += 1;
        async move {
            Err::<(), _>(anyhow!(
                crate::commands::remote_host::EXPECTED_HOST_NOT_RUNNING
            ))
        }
    })
    .await;
    assert!(gone.is_err());
    assert_eq!(calls, 1);
}

#[test]
fn missing_or_replaced_expected_host_can_be_restarted() {
    assert!(can_start_new_host(
        crate::commands::remote_host::EXPECTED_HOST_NOT_RUNNING,
        true
    ));
    assert!(can_start_new_host(
        &format!(
            "{} on node-2.",
            crate::commands::remote_host::DIFFERENT_HOST_RUNNING_PREFIX
        ),
        true
    ));
    assert!(!can_start_new_host(
        &format!(
            "{} on node-2.",
            crate::commands::remote_host::DIFFERENT_HOST_RUNNING_PREFIX
        ),
        false
    ));
}

#[test]
fn framing_headers_do_not_block_same_origin_file_previews() {
    let html = secure_response(
        Response::builder()
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(Body::empty())
            .unwrap(),
    );
    assert_eq!(html.headers()["x-frame-options"], "DENY");

    let pdf = secure_response(
        Response::builder()
            .header(header::CONTENT_TYPE, "application/pdf")
            .body(Body::empty())
            .unwrap(),
    );
    assert!(!pdf.headers().contains_key("x-frame-options"));
    assert!(!pdf.headers().contains_key("content-security-policy"));
}

#[test]
fn remote_orx_cmd_forces_posix_sh_and_keeps_expansions_literal() {
    let wrapped = remote_orx_cmd("orx up");
    // Runs under an explicit POSIX `sh -c`, not the remote's login shell —
    // so a csh/tcsh/fish login shell can't choke on `export VAR=val`.
    assert!(wrapped.starts_with("sh -c "));
    // The installer dir (CARGO_HOME-aware) and ~/.local/bin are both on PATH,
    // and every `$…`/`${…}` stays LITERAL for the *remote* sh to expand — so
    // it adapts to the box's user (root or `runpod`) and its CARGO_HOME. The
    // presence of the raw tokens proves nothing was expanded on the laptop.
    assert!(wrapped.contains("${CARGO_HOME:-$HOME/.cargo}/bin"));
    assert!(wrapped.contains("$HOME/.local/bin"));
    assert!(wrapped.contains("orx up"));
}

#[test]
fn discovery_probe_is_also_wrapped() {
    let probe = remote_login_orx_cmd("command -v orx");
    assert!(probe.starts_with("sh -c "));
    assert!(probe.contains("${SHELL:-/bin/sh}"));
    assert!(probe.contains("-ilc"));
    assert!(probe.contains("${CARGO_HOME:-$HOME/.cargo}/bin"));
    assert!(probe.contains("command -v orx"));
}

#[test]
fn remote_install_uses_the_release_installer_in_the_login_environment() {
    let command = remote_login_orx_cmd(&remote_installer("1.2.3"));
    assert!(command.contains("openresearch-cli-installer.sh"));
    assert!(command.contains("/releases/download/v1.2.3/"));
    assert!(!command.contains("releases/latest"));
    assert!(command.contains("${CARGO_HOME:-$HOME/.cargo}/bin"));
}

#[test]
fn loopback_hosts_are_narrow() {
    for host in [
        "localhost",
        "localhost:4791",
        "127.0.0.1:4791",
        "[::1]:4791",
    ] {
        assert!(loopback_host(host), "{host}");
    }
    for host in ["example.com", "127.0.0.2.evil.test", "[2001:db8::1]:4791"] {
        assert!(!loopback_host(host), "{host}");
    }
}

#[test]
fn proxy_headers_strip_browser_credentials_and_connection_nominees() {
    let mut source = HeaderMap::new();
    source.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("browser secret"),
    );
    source.insert(header::COOKIE, HeaderValue::from_static("browser cookie"));
    source.insert(header::HOST, HeaderValue::from_static("127.0.0.1:5000"));
    source.insert(header::CONNECTION, HeaderValue::from_static("x-secret"));
    source.insert("x-secret", HeaderValue::from_static("remove me"));
    source.insert(
        header::REFERER,
        HeaderValue::from_static("http://127.0.0.1:5000/project"),
    );

    let headers = sanitized_request_headers(source, "http://127.0.0.1:6000", Some("session"));
    assert_eq!(
        headers.get(header::AUTHORIZATION).unwrap(),
        "Bearer session"
    );
    assert_eq!(
        headers.get(header::ORIGIN).unwrap(),
        "http://127.0.0.1:6000"
    );
    assert_eq!(
        headers.get(header::REFERER).unwrap(),
        "http://127.0.0.1:6000/"
    );
    assert!(!headers.contains_key(header::COOKIE));
    assert_eq!(headers.get(header::HOST).unwrap(), "127.0.0.1:6000");
    assert!(!headers.contains_key("x-secret"));
}

#[test]
fn loopback_redirects_only_rewrite_the_selected_upstream_port() {
    assert_eq!(
        rewrite_loopback_location(
            "http://localhost:6000/project?p=1#files",
            "http://127.0.0.1:5000",
            "http://127.0.0.1:6000",
        )
        .as_deref(),
        Some("http://127.0.0.1:5000/project?p=1#files")
    );
    assert!(rewrite_loopback_location(
        "http://localhost:7000/project",
        "http://127.0.0.1:5000",
        "http://127.0.0.1:6000",
    )
    .is_none());
}

#[test]
fn discovery_ignores_shell_noise_and_returns_the_exact_binary() {
    let found = parse_remote_orx(
        "welcome\nORX_REMOTE_PATH=/srv/users/me/bin/orx\nORX_REMOTE_VERSION=orx 1.2.3\n",
    )
    .unwrap();
    assert_eq!(found.path, "/srv/users/me/bin/orx");
    assert_eq!(found.version, "1.2.3");
}

#[test]
fn discovery_reports_refused_candidates_with_the_reason() {
    let rejection = parse_remote_orx_rejection(
        "welcome\n\
         ORX_REMOTE_REJECTED=/srv/shared/bin/orx\n\
         ORX_REMOTE_REJECTED_WRITABLE=/srv/shared/bin\n",
    )
    .unwrap();
    assert_eq!(rejection.path, "/srv/shared/bin/orx");
    assert!(!rejection.not_owned);
    assert_eq!(rejection.writable, ["/srv/shared/bin".to_string()]);

    let rejection = parse_remote_orx_rejection(
        "ORX_REMOTE_REJECTED=/opt/orx\nORX_REMOTE_REJECTED_OWNER=/opt/orx\n",
    )
    .unwrap();
    assert!(rejection.not_owned);
    assert!(rejection.writable.is_empty());

    assert!(parse_remote_orx_rejection(
        "ORX_REMOTE_PATH=/srv/users/me/bin/orx\nORX_REMOTE_VERSION=orx 1.2.3\n"
    )
    .is_none());
    assert!(parse_remote_orx_rejection("garbage\n").is_none());

    let error = remote_orx_rejection_error(
        "example",
        &RemoteOrxRejection {
            path: "/srv/shared/bin/orx".into(),
            not_owned: false,
            writable: vec!["/srv/shared/bin".into()],
        },
    )
    .to_string();
    assert!(error.contains("/srv/shared/bin/orx"), "{error}");
    assert!(
        error.contains("/srv/shared/bin is group- or world-writable"),
        "{error}"
    );
    assert!(error.contains("chmod go-w"), "{error}");
}

#[test]
fn probe_marks_refusals_without_running_the_binary() {
    let probe = remote_orx_probe("p=/candidate;");
    assert!(probe.contains("ORX_REMOTE_PATH="));
    assert!(probe.contains("ORX_REMOTE_REJECTED="));
    assert!(probe.contains("ORX_REMOTE_REJECTED_OWNER="));
    assert!(probe.contains("ORX_REMOTE_REJECTED_WRITABLE="));
    // `--version` runs the candidate: it must stay inside the trusted
    // branch, before the `else` that only reports the refusal.
    let version = probe.find("--version").unwrap();
    let refusal = probe.find("ORX_REMOTE_REJECTED=").unwrap();
    assert!(version < refusal);
}

#[test]
fn rejection_markers_outrank_injected_trust_lines() {
    // A refused path can smuggle forged PATH/VERSION lines into the probe
    // output (e.g. inside a filename containing a newline); the rejection
    // must still win so the forged path is never executed.
    let output = "ORX_REMOTE_REJECTED=/srv/shared/orx\n\
                  ORX_REMOTE_PATH=/srv/shared/payload\n\
                  ORX_REMOTE_VERSION=orx 0.2.18\n";
    match classify_probe_output(output) {
        RemoteOrxProbe::Rejected(rejection) => {
            assert_eq!(rejection.path, "/srv/shared/orx")
        }
        _ => panic!("injected trust lines must not outrank a rejection"),
    }
}

#[cfg(unix)]
#[test]
fn probe_executes_only_trusted_candidates() {
    use std::os::unix::fs::PermissionsExt;

    let base = std::env::temp_dir().join(format!("orx-probe-{}", std::process::id()));
    let trusted_dir = base.join("trusted");
    let refused_dir = base.join("refused");
    std::fs::create_dir_all(&trusted_dir).unwrap();
    // A permissive umask must not turn the trusted fixture group-writable.
    std::fs::set_permissions(&trusted_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::create_dir_all(&refused_dir).unwrap();
    // World-writable install directory: the scenario the probe must refuse.
    std::fs::set_permissions(&refused_dir, std::fs::Permissions::from_mode(0o777)).unwrap();

    let flag = base.join("ran");
    for dir in [&trusted_dir, &refused_dir] {
        let binary = dir.join("orx");
        std::fs::write(
            &binary,
            format!(
                "#!/bin/sh\ntouch {}\necho 'orx 9.9.9'\n",
                crate::jobs::ssh::sh_quote(flag.to_str().unwrap())
            ),
        )
        .unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let run_probe = |binary: &std::path::Path| -> String {
        let probe = remote_orx_probe(&format!(
            "p={};",
            crate::jobs::ssh::sh_quote(binary.to_str().unwrap())
        ));
        let output = std::process::Command::new("sh")
            .arg("-c")
            .arg(&probe)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };

    let trusted = run_probe(&trusted_dir.join("orx"));
    assert!(trusted.contains("ORX_REMOTE_PATH="), "{trusted}");
    assert!(trusted.contains("ORX_REMOTE_VERSION="), "{trusted}");
    assert!(flag.exists(), "trusted candidate should have run");
    std::fs::remove_file(&flag).unwrap();

    let refused = run_probe(&refused_dir.join("orx"));
    assert!(refused.contains("ORX_REMOTE_REJECTED="), "{refused}");
    assert!(
        refused.contains("ORX_REMOTE_REJECTED_WRITABLE="),
        "{refused}"
    );
    assert!(
        !refused
            .lines()
            .any(|line| line.starts_with("ORX_REMOTE_PATH=")),
        "{refused}"
    );
    assert!(!flag.exists(), "refused candidate must not run");

    std::fs::remove_dir_all(&base).ok();
}

#[test]
fn posix_path_parent_resolves_parents_without_local_os_rules() {
    assert_eq!(
        posix_path_parent("/home/user/.config/openresearch/settings.json"),
        Some("/home/user/.config/openresearch".into())
    );
    assert_eq!(posix_path_parent("/settings.json"), Some("/".into()));
    assert_eq!(posix_path_parent("/"), None);
    assert_eq!(posix_path_parent("relative/settings.json"), None);
    assert_eq!(posix_path_parent("/home/../etc"), None);
}

#[test]
fn apply_remote_settings_honors_posix_paths_and_joins_cleanly() {
    let initial = sample_paths();
    let settings = serde_json::json!({
        "orxBinaryPath": "/custom/bin/orx",
        "dataDir": "/custom/data",
        "cacheDir": "/custom/cache",
    });
    let applied = apply_remote_settings(initial.clone(), &settings);
    assert_eq!(applied.binary, "/custom/bin/orx");
    assert_eq!(applied.database, "/custom/data/orx.db");
    assert_eq!(applied.cache, "/custom/cache/repos");

    let settings_slashes = serde_json::json!({
        "dataDir": "/custom/data/",
        "cacheDir": "/custom/cache/",
    });
    let applied_slashes = apply_remote_settings(initial.clone(), &settings_slashes);
    assert_eq!(applied_slashes.database, "/custom/data/orx.db");
    assert_eq!(applied_slashes.cache, "/custom/cache/repos");

    let invalid = serde_json::json!({
        "orxBinaryPath": "C:\\Program Files\\orx.exe",
        "dataDir": "relative/data",
        "cacheDir": "/escape/../cache",
    });
    let unapplied = apply_remote_settings(initial.clone(), &invalid);
    assert_eq!(unapplied.binary, initial.binary);
    assert_eq!(unapplied.database, initial.database);
    assert_eq!(unapplied.cache, initial.cache);
}

#[test]
fn install_paths_ignore_shell_noise_and_require_absolute_paths() {
    let paths = parse_remote_install_paths(
        "welcome\nORX_REMOTE_USER=me\n\
         ORX_REMOTE_INSTALL_PATH=/home/me/.cargo/bin/orx\n\
         ORX_REMOTE_DATABASE_PATH=/home/me/.local/share/openresearch/orx.db\n\
         ORX_REMOTE_CACHE_PATH=/home/me/.cache/openresearch/repos\n\
         ORX_REMOTE_SETTINGS_PATH=/home/me/.config/openresearch/settings.json\n",
    )
    .unwrap();
    assert_eq!(paths.user, "me");
    assert_eq!(paths.binary, "/home/me/.cargo/bin/orx");
    assert_eq!(paths.database, "/home/me/.local/share/openresearch/orx.db");
    assert_eq!(paths.cache, "/home/me/.cache/openresearch/repos");

    assert!(parse_remote_install_paths(
        "ORX_REMOTE_USER=me\n\
         ORX_REMOTE_INSTALL_PATH=.cargo/bin/orx\n\
         ORX_REMOTE_DATABASE_PATH=/data/orx.db\n\
         ORX_REMOTE_CACHE_PATH=/cache/repos\n\
         ORX_REMOTE_SETTINGS_PATH=/home/me/.config/openresearch/settings.json\n"
    )
    .is_none());

    assert!(validated_roots(&sample_paths()).is_ok());
    assert!(validated_roots(&sample_paths().with_requested(
        "/home/me/orx".into(),
        "/data/orx.db".into(),
        "/cache/repos".into(),
    ))
    .is_err());
}

#[test]
fn updates_keep_existing_storage_and_target_the_detected_binary() {
    let current = sample_paths();
    let updated = install_paths_for_request(
        current.clone(),
        RemoteInstallPathsInfo {
            binary: "/ignored/bin/orx".into(),
            database: "/ignored/orx.db".into(),
            cache: "/ignored/repos".into(),
        },
        Some("/opt/openresearch/bin/orx".into()),
    );
    assert_eq!(updated.binary, "/opt/openresearch/bin/orx");
    assert_eq!(updated.database, current.database);
    assert_eq!(updated.cache, current.cache);
}

#[test]
fn rejection_error_carries_a_scoped_quoted_repair_command() {
    let rejection = RemoteOrxRejection {
        path: "/home/u/.cargo/bin/orx".into(),
        not_owned: false,
        writable: vec!["/home/u/.cargo/bin/orx".into(), "/home/u/.cargo/bin".into()],
    };
    assert_eq!(
        rejection.repair_command().as_deref(),
        Some("chmod go-w '/home/u/.cargo/bin/orx' '/home/u/.cargo/bin'")
    );
    let error = remote_orx_rejection_error("mybox", &rejection);
    assert_eq!(
        repair_command_for(&error).as_deref(),
        Some("chmod go-w '/home/u/.cargo/bin/orx' '/home/u/.cargo/bin'")
    );

    // Injected writable lines beyond the binary and its directory are
    // dropped: they must never become chmod targets.
    let injected = format!(
        "{marker}{path}\n{writable}{path}\n{writable}{dir}\n{writable}/elsewhere/planted\n{writable}relative/path\n",
        marker = REMOTE_REJECTED_MARKER,
        writable = REMOTE_REJECTED_WRITABLE_MARKER,
        path = "/home/u/.cargo/bin/orx",
        dir = "/home/u/.cargo/bin",
    );
    assert_eq!(
        parse_remote_orx_rejection(&injected)
            .and_then(|r| r.repair_command())
            .as_deref(),
        Some("chmod go-w '/home/u/.cargo/bin/orx' '/home/u/.cargo/bin'")
    );

    // Ownership-only rejections offer no chmod: it cannot fix ownership.
    let error = remote_orx_rejection_error(
        "mybox",
        &RemoteOrxRejection {
            path: "/x/orx".into(),
            not_owned: true,
            writable: vec![],
        },
    );
    assert_eq!(repair_command_for(&error), None);
}

#[test]
fn newline_split_rejection_paths_offer_no_repair() {
    let rejection = parse_remote_orx_rejection(
        "ORX_REMOTE_REJECTED=/srv/shared/prefix\n\
         ORX_REMOTE_REJECTED=/home/user/project/orx\n\
         ORX_REMOTE_REJECTED_WRITABLE=/srv/shared/prefix\n\
         ORX_REMOTE_REJECTED_WRITABLE=/home/user/project/orx\n\
         ORX_REMOTE_REJECTED_WRITABLE=/srv/shared/prefix\n\
         ORX_REMOTE_REJECTED_WRITABLE=/home/user/project\n",
    )
    .unwrap();
    assert!(rejection.writable.is_empty());
    assert_eq!(rejection.repair_command(), None);
    assert!(matches!(
        classify_probe_output(
            "ORX_REMOTE_REJECTED=/srv/shared/prefix\n\
             ORX_REMOTE_REJECTED=/home/user/project/orx\n\
             ORX_REMOTE_PATH=/trusted/orx\n\
             ORX_REMOTE_VERSION=orx 9.9.9\n"
        ),
        RemoteOrxProbe::Rejected(_)
    ));
}

#[test]
fn remote_status_wire_model_has_seven_states() {
    let statuses = [
        RemoteSessionStatus::Connecting,
        RemoteSessionStatus::NeedsInstall,
        RemoteSessionStatus::NeedsUpdate,
        RemoteSessionStatus::Applying,
        RemoteSessionStatus::Connected,
        RemoteSessionStatus::Reconnecting,
        RemoteSessionStatus::Disconnected,
    ];
    let names = statuses
        .into_iter()
        .map(|status| serde_json::to_value(status).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        names,
        [
            "connecting",
            "needsInstall",
            "needsUpdate",
            "applying",
            "connected",
            "reconnecting",
            "disconnected",
        ]
    );
}

#[test]
fn tunnel_uses_the_platform_control_master_and_exits_on_forward_failure() {
    let opts = crate::jobs::ssh::forward_args(
        &SshTarget::alias("mybox"),
        "127.0.0.1:7:localhost:7",
        "orx up",
    )
    .unwrap();
    let joined = opts.join(" ");
    assert!(joined.contains("-o ExitOnForwardFailure=yes"));
    assert!(joined.contains("-o BatchMode=yes"));
    let master = if cfg!(unix) { "auto" } else { "no" };
    assert!(joined.contains(&format!("-o ControlMaster={master}")));
    assert!(opts.contains(&"-T".to_string()));
}

#[test]
fn ssh_args_are_ordered_opts_then_forward_then_dest_then_cmd() {
    let target = SshTarget::alias("mybox");
    let args =
        crate::jobs::ssh::forward_args(&target, "127.0.0.1:7:localhost:7", "orx up").unwrap();
    // -L and its value are adjacent and precede the `--` separator.
    let l = args.iter().position(|a| a == "-L").unwrap();
    assert_eq!(args[l + 1], "127.0.0.1:7:localhost:7");
    let sep = args.iter().position(|a| a == "--").unwrap();
    assert!(l < sep, "-L must come before --");
    // dest then the remote command follow the separator, in that order.
    assert_eq!(args[sep + 1], "mybox");
    assert_eq!(args[sep + 2], "orx up");
}

#[test]
fn remote_storage_roots_allow_dot_but_not_dot_dot() {
    assert_eq!(
        storage_root("/home/u/./orx/orx.db", "orx.db", "Database").unwrap(),
        "/home/u/./orx"
    );
    assert!(storage_root("/home/u/../orx/orx.db", "orx.db", "Database").is_err());
}

#[test]
fn extra_opts_land_before_the_separator() {
    let target = SshTarget {
        dest: "mybox".into(),
        extra_opts: vec!["-p".into(), "2222".into()],
    };
    let args =
        crate::jobs::ssh::forward_args(&target, "127.0.0.1:7:localhost:7", "orx up").unwrap();
    let sep = args.iter().position(|a| a == "--").unwrap();
    let p = args.iter().position(|a| a == "-p").unwrap();
    assert!(p < sep, "extra_opts must precede the -- separator");
    assert_eq!(args[p + 1], "2222");
}

#[test]
fn bare_alias_and_userhost_stay_plain_aliases() {
    // No port, no imposed opts — `~/.ssh/config` keeps full control.
    for h in ["mybox", "root@example.com"] {
        let t = parse_remote_target(h);
        assert_eq!(t.dest, h);
        assert!(t.extra_opts.is_empty(), "{h} should get no extra opts");
    }
}

#[test]
fn ip_with_port_gets_accept_new_tofu_not_devnull() {
    // The RunPod / openresearch case: root@<ip>:38455 → -p 38455 plus genuine
    // trust-on-first-use (accept-new against real known_hosts). It must NOT
    // use UserKnownHostsFile=/dev/null (that's accept-every-time, reserved
    // for provider-managed boxes).
    let t = parse_remote_target("root@38.128.232.245:38455");
    assert_eq!(t.dest, "root@38.128.232.245");
    let joined = t.extra_opts.join(" ");
    assert!(joined.contains("-p 38455"));
    assert!(joined.contains("StrictHostKeyChecking=accept-new"));
    assert!(
        !joined.contains("/dev/null"),
        "user-typed host must keep its real known_hosts"
    );
    // And it flows all the way into the ssh argv, before the `--`.
    let args = crate::jobs::ssh::forward_args(&t, "127.0.0.1:7:localhost:7", "orx up").unwrap();
    let sep = args.iter().position(|a| a == "--").unwrap();
    let p = args.iter().position(|a| a == "-p").unwrap();
    assert!(p < sep && args[p + 1] == "38455");
    assert_eq!(args[sep + 1], "root@38.128.232.245");
}

#[test]
fn hostname_with_port_gets_dash_p_only_no_hostkey_override() {
    // A *name* the user typed may be one they've pinned — appending :PORT
    // must not silently downgrade host-key verification. Only `-p` is added.
    let t = parse_remote_target("root@example.com:2222");
    assert_eq!(t.dest, "root@example.com");
    assert_eq!(t.extra_opts, vec!["-p".to_string(), "2222".to_string()]);
}

#[test]
fn ipv6_and_odd_trailing_colons_are_not_treated_as_ports() {
    // Bracketed IPv6 without a port: colon is inside the literal.
    assert_eq!(parse_remote_target("[::1]").dest, "[::1]");
    assert!(parse_remote_target("[::1]").extra_opts.is_empty());
    // RAW (unbracketed) IPv6 must NOT be mis-split into host + port.
    assert_eq!(parse_remote_target("2001:db8::5").dest, "2001:db8::5");
    assert!(parse_remote_target("2001:db8::5").extra_opts.is_empty());
    // A trailing colon with no digits, non-numeric, or :0 isn't a port.
    assert!(parse_remote_target("host:").extra_opts.is_empty());
    assert!(parse_remote_target("host:abc").extra_opts.is_empty());
    assert!(parse_remote_target("host:0").extra_opts.is_empty());
    assert_eq!(parse_remote_target("host:0").dest, "host:0");
    // >u16 falls through to a bare alias (ssh will surface the bad host).
    assert!(parse_remote_target("host:99999").extra_opts.is_empty());
    // Bracketed IPv6 *with* a port is honored (and an IP literal → accept-new).
    let t = parse_remote_target("[2001:db8::1]:2222");
    assert_eq!(t.dest, "[2001:db8::1]");
    let joined = t.extra_opts.join(" ");
    assert!(joined.contains("-p 2222"));
    assert!(joined.contains("StrictHostKeyChecking=accept-new"));
}

#[test]
fn user_prefixed_bracketed_ipv6_keeps_its_port() {
    // Regression: `user@[::1]:2222` must NOT drop the port (the bracket check
    // has to look past the `user@` prefix, or it silently connects on :22).
    let t = parse_remote_target("root@[::1]:2222");
    assert_eq!(t.dest, "root@[::1]");
    let joined = t.extra_opts.join(" ");
    assert!(joined.contains("-p 2222"), "port must survive: {joined}");
    // `[::1]` is a loopback IP literal → accept-new TOFU.
    assert!(joined.contains("StrictHostKeyChecking=accept-new"));
}

#[test]
fn host_is_ip_literal_classifies_forms() {
    // IPs in every shape we can be handed → true.
    for d in [
        "1.2.3.4",
        "root@1.2.3.4",
        "[2001:db8::1]",
        "root@[::1]",
        "::ffff:1.2.3.4",
    ] {
        assert!(host_is_ip_literal(d), "{d} should be an IP literal");
    }
    // Hostnames (incl. a numeric-looking one) → false.
    for d in ["example.com", "root@example.com", "1.2.3.4.example.com"] {
        assert!(!host_is_ip_literal(d), "{d} should be a hostname");
    }
    // A malformed one-sided bracket must NOT parse as an IP.
    assert!(!host_is_ip_literal("[1.2.3.4"));
}
