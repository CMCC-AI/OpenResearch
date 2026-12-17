//! `orx metabolomics` — deterministic environmental exposure metabolomics CLI & MCP bridge.

use base64::Engine as _;
use clap::{Args, Subcommand};
use serde_json::json;
use std::io::Read as _;
use std::path::PathBuf;

use crate::error::{anyhow, Result};
use crate::local::metabolomics as engine;
use crate::store::Store;

#[derive(Args, Debug)]
pub struct MetabolomicsArgs {
    /// Target local project ID (defaults to active chat session project or first non-quick-chat project).
    #[arg(long, global = true)]
    pub project: Option<String>,

    #[command(subcommand)]
    pub command: MetabolomicsCommand,
}

#[derive(Subcommand, Debug)]
pub enum MetabolomicsCommand {
    /// Inspect runtime environment (x86_64 vs arm64, ThermoRawFileParser, Wine pwiz, MS-DIAL, MetaboAnalystR, spectral libs).
    Env,
    /// Scan a raw/mzML/MS-DIAL directory without copying bulk files.
    Scan { path: PathBuf },
    /// Show the 8-stage pipeline status, pending human reviews, and artifacts for the project.
    Status,
    /// List deterministic metabolomics tool schemas.
    Tools,
    /// Mount a local data directory into the project's metabolomics workbench.
    Mount {
        path: PathBuf,
        #[arg(long)]
        label: Option<String>,
    },
    /// Execute one deterministic metabolomics tool (`--args` JSON / `-`, `--args-file`, or `--args-base64`).
    Run {
        tool: String,
        #[arg(long, conflicts_with_all = ["args_file", "args_base64"])]
        args: Option<String>,
        #[arg(long, conflicts_with_all = ["args", "args_base64"])]
        args_file: Option<PathBuf>,
        #[arg(long, conflicts_with_all = ["args", "args_file"])]
        args_base64: Option<String>,
        /// Force synchronous inline execution even for long-running tools (`convert_raw_data`, `run_msdial_annotation`).
        #[arg(long, default_value_t = false)]
        sync: bool,
        /// Bypass disk free-space preflight guard when enqueueing an async job.
        #[arg(long, default_value_t = false)]
        ignore_space_warning: bool,
    },
    /// List persistent asynchronous metabolomics jobs for the project.
    Jobs,
    /// Inspect one asynchronous metabolomics job.
    Job { job_id: String },
    /// Cancel a running asynchronous metabolomics job and terminate its process tree.
    Cancel { job_id: String },
    /// List reviewable CSV tables (sample metadata, KEGG pathway mapping, identity review).
    Reviews,
    /// Preview a generated table, text/markdown report, or image metadata safely.
    Preview {
        path: String,
        #[arg(long, default_value_t = 0)]
        offset: usize,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    /// Run the stdio MCP server exposing deterministic metabolomics tools.
    Mcp,
}

pub async fn run(args: MetabolomicsArgs) -> Result<()> {
    let project_flag = args.project.clone();
    match args.command {
        MetabolomicsCommand::Env => {
            let proj = Store::open().ok().and_then(|s| {
                engine::resolve_project_for_context(&s, project_flag.as_deref()).ok()
            });
            let payload = engine::check_environment(proj.as_ref())?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Scan { path } => {
            let proj = Store::open().ok().and_then(|s| {
                engine::resolve_project_for_context(&s, project_flag.as_deref()).ok()
            });
            let payload = engine::scan_inputs(proj.as_ref(), &path.to_string_lossy())?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Status => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let payload = engine::workspace_status(&proj)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Tools => {
            let payload = engine::list_tools()?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Mount { path, label } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let state = engine::mount_dataset(&proj, &path.to_string_lossy(), label.as_deref())?;
            println!("{}", serde_json::to_string_pretty(&state)?);
        }
        MetabolomicsCommand::Run {
            tool,
            args: raw_json,
            args_file,
            args_base64,
            sync,
            ignore_space_warning,
        } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let parsed_args = parse_run_args(raw_json, args_file, args_base64, None)?;
            if !sync && engine::is_long_running_tool(&tool) {
                if let Some(port) = resolve_server_port_for_jobs()? {
                    let path = format!("/api/metabolomics/projects/{}/jobs", proj.id);
                    let req_body = json!({
                        "tool": tool,
                        "arguments": parsed_args,
                        "ignoreSpaceWarning": ignore_space_warning,
                    });
                    match crate::commands::up::metabolomics_request_via_up(
                        port,
                        reqwest::Method::POST,
                        &path,
                        Some(&req_body),
                    )
                    .await
                    {
                        Ok(res) => {
                            let job = res.get("job").cloned().unwrap_or(res);
                            let job_id = job
                                .get("id")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("");
                            let out = json!({
                                "queued": true,
                                "mode": "async_job",
                                "projectId": proj.id,
                                "job": job,
                                "statusCommand": format!("orx metabolomics job {job_id} --project {}", proj.id),
                                "cancelCommand": format!("orx metabolomics cancel {job_id} --project {}", proj.id),
                                "message": "长任务已托管至 orx 原生异步队列（脱离终端/Agent 进程树，工作台可实时查看进度与停止）。"
                            });
                            println!("{}", serde_json::to_string_pretty(&out)?);
                            return Ok(());
                        }
                        Err(err) if crate::local::chat::in_local_session() => {
                            return Err(anyhow!(
                                "长任务 {tool} 必须托管至运行中的 orx 原生异步队列，避免 Agent 闲置回收误杀子进程树：{err}"
                            ));
                        }
                        Err(err) => {
                            eprintln!(
                                "警告：连接本地服务队列失败（{err}），回退为当前终端同步执行 {tool}。"
                            );
                        }
                    }
                }
            }
            let result = engine::run_deterministic_tool(&proj, &tool, &parsed_args)?;
            println!("{}", serde_json::to_string_pretty(&result)?);
        }
        MetabolomicsCommand::Jobs => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            if let Some(port) = resolve_server_port_optional() {
                if let Ok(payload) = crate::commands::up::metabolomics_request_via_up(
                    port,
                    reqwest::Method::GET,
                    &format!("/api/metabolomics/projects/{}/jobs", proj.id),
                    None,
                )
                .await
                {
                    println!("{}", serde_json::to_string_pretty(&payload)?);
                    return Ok(());
                }
            }
            let jobs = store.list_local_jobs_for_project(&proj.id, 30)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({ "jobs": jobs }))?
            );
        }
        MetabolomicsCommand::Job { job_id } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            if let Some(port) = resolve_server_port_optional() {
                if let Ok(payload) = crate::commands::up::metabolomics_request_via_up(
                    port,
                    reqwest::Method::GET,
                    &format!("/api/metabolomics/projects/{}/jobs/{}", proj.id, job_id),
                    None,
                )
                .await
                {
                    println!("{}", serde_json::to_string_pretty(&payload)?);
                    return Ok(());
                }
            }
            let job = store
                .get_local_job(&job_id)?
                .filter(|j| j.project_id == proj.id)
                .ok_or_else(|| anyhow!("未找到任务：{job_id}"))?;
            println!("{}", serde_json::to_string_pretty(&json!({ "job": job }))?);
        }
        MetabolomicsCommand::Cancel { job_id } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let port = resolve_server_port_for_jobs()?.ok_or_else(|| {
                anyhow!("未检测到运行中的 orx 本地服务，无法在线终止任务树 {job_id}；请先启动桌面端或 `orx up`。")
            })?;
            let payload = crate::commands::up::metabolomics_request_via_up(
                port,
                reqwest::Method::POST,
                &format!(
                    "/api/metabolomics/projects/{}/jobs/{}/cancel",
                    proj.id, job_id
                ),
                Some(&json!({})),
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Reviews => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let payload = engine::list_reviews(&proj)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Preview {
            path,
            offset,
            limit,
        } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let payload = engine::preview_artifact(&proj, &path, offset, limit)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MetabolomicsCommand::Mcp => {
            let proj = Store::open().ok().and_then(|s| {
                engine::resolve_project_for_context(&s, project_flag.as_deref()).ok()
            });
            engine::run_mcp_stdio(proj.as_ref())?;
        }
    }
    Ok(())
}

fn resolve_server_port_for_jobs() -> Result<Option<u16>> {
    if crate::local::chat::in_local_session() {
        return crate::local::chat::trusted_up_port();
    }
    Ok(crate::local::discovery::read_runtime_manifest_port())
}

fn resolve_server_port_optional() -> Option<u16> {
    if crate::local::chat::in_local_session() {
        crate::local::chat::trusted_up_port().ok().flatten()
    } else {
        crate::local::discovery::read_runtime_manifest_port()
    }
}

fn parse_run_args(
    raw_json: Option<String>,
    args_file: Option<PathBuf>,
    args_base64: Option<String>,
    stdin_override: Option<&str>,
) -> Result<serde_json::Value> {
    match (raw_json, args_file, args_base64) {
        (Some(text), None, None) => {
            if text.trim() == "-" {
                let raw = match stdin_override {
                    Some(s) => s.to_string(),
                    None => {
                        let mut buf = String::new();
                        std::io::stdin().read_to_string(&mut buf)?;
                        buf
                    }
                };
                let clean = raw.trim_start_matches('\u{feff}');
                serde_json::from_str(clean)
                    .map_err(|e| anyhow!("--args - 标准输入不是合法 JSON：{e}"))
            } else {
                serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| {
                    anyhow!(
                        "--args 不是合法 JSON：{e}（提示：Windows PowerShell 5.1 命令行或 Start-Process 会剥离未转义双引号，建议改用 --args-file <json文件>、--args-base64 <base64> 或通过管道传给 --args -）"
                    )
                })
            }
        }
        (None, Some(file), None) => {
            let content = std::fs::read_to_string(&file)?;
            let clean = content.trim_start_matches('\u{feff}');
            serde_json::from_str(clean).map_err(|e| anyhow!("--args-file 不是合法 JSON：{e}"))
        }
        (None, None, Some(b64)) => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|e| anyhow!("--args-base64 不是合法 Base64：{e}"))?;
            let text = String::from_utf8(bytes)
                .map_err(|e| anyhow!("--args-base64 解码后不是合法 UTF-8：{e}"))?;
            let clean = text.trim_start_matches('\u{feff}');
            serde_json::from_str(clean)
                .map_err(|e| anyhow!("--args-base64 解码后不是合法 JSON：{e}"))
        }
        (None, None, None) => Ok(serde_json::json!({})),
        _ => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser, Debug)]
    struct TestCli {
        #[command(flatten)]
        args: MetabolomicsArgs,
    }

    #[test]
    fn project_flag_accepted_before_and_after_subcommand() {
        let before = TestCli::try_parse_from(["metabolomics", "--project", "p1", "status"])
            .expect("parse --project before subcommand");
        assert_eq!(before.args.project.as_deref(), Some("p1"));
        assert!(matches!(before.args.command, MetabolomicsCommand::Status));

        let after = TestCli::try_parse_from(["metabolomics", "status", "--project", "p1"])
            .expect("parse --project after subcommand");
        assert_eq!(after.args.project.as_deref(), Some("p1"));
        assert!(matches!(after.args.command, MetabolomicsCommand::Status));

        let run_after = TestCli::try_parse_from([
            "metabolomics",
            "run",
            "prepare_sample_metadata",
            "--project",
            "p2",
            "--args",
            "{}",
        ])
        .expect("parse --project after run subcommand");
        assert_eq!(run_after.args.project.as_deref(), Some("p2"));

        let jobs_cmd = TestCli::try_parse_from(["metabolomics", "jobs", "--project", "p3"])
            .expect("parse jobs subcommand");
        assert_eq!(jobs_cmd.args.project.as_deref(), Some("p3"));
        assert!(matches!(jobs_cmd.args.command, MetabolomicsCommand::Jobs));

        let job_cmd =
            TestCli::try_parse_from(["metabolomics", "job", "mjob_123", "--project", "p3"])
                .expect("parse job subcommand");
        assert!(
            matches!(job_cmd.args.command, MetabolomicsCommand::Job { ref job_id } if job_id == "mjob_123")
        );

        let cancel_cmd =
            TestCli::try_parse_from(["metabolomics", "cancel", "mjob_123", "--project", "p3"])
                .expect("parse cancel subcommand");
        assert!(
            matches!(cancel_cmd.args.command, MetabolomicsCommand::Cancel { ref job_id } if job_id == "mjob_123")
        );
    }

    #[test]
    fn parse_run_args_supports_base64_bom_file_stdin_and_powershell_hint() {
        let encoded = base64::engine::general_purpose::STANDARD
            .encode(r#"{"polarity":"neg","input_path":"D:\\Data\\mzML"}"#);
        let from_b64 = parse_run_args(None, None, Some(encoded), None).expect("base64");
        assert_eq!(from_b64["polarity"], "neg");

        let from_stdin = parse_run_args(
            Some("-".into()),
            None,
            None,
            Some("\u{feff}{\"polarity\":\"pos\"}"),
        )
        .expect("stdin with BOM");
        assert_eq!(from_stdin["polarity"], "pos");

        let temp_file =
            std::env::temp_dir().join(format!("orx-meta-args-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&temp_file, "\u{feff}{\"tool_ok\":true}").unwrap();
        let from_file =
            parse_run_args(None, Some(temp_file.clone()), None, None).expect("file BOM");
        let _ = std::fs::remove_file(&temp_file);
        assert_eq!(from_file["tool_ok"], true);

        let ps_stripped = parse_run_args(Some("{polarity:neg}".into()), None, None, None)
            .expect_err("unquoted keys fail");
        assert!(ps_stripped.to_string().contains("--args-file"));
        assert!(ps_stripped.to_string().contains("--args-base64"));
    }
}
