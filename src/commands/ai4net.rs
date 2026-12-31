//! `orx ai4net` — deterministic AI for Network (CCL / CC / LB / RSI) CLI & MCP bridge.

use base64::Engine as _;
use clap::{Args, Subcommand};
use serde_json::{json, Value};
use std::io::Read as _;
use std::path::PathBuf;

use crate::error::{anyhow, Result};
use crate::local::ai4net as engine;
use crate::store::Store;

#[derive(Args, Debug)]
pub struct Ai4NetArgs {
    /// Target local project ID.
    #[arg(long, global = true)]
    pub project: Option<String>,

    #[command(subcommand)]
    pub command: Ai4NetCommand,
}

#[derive(Subcommand, Debug)]
pub enum Ai4NetCommand {
    /// Inspect runtime environment (ai4net-sim Sidecar, SimAI binaries, solvers, LLM gateway, RSI KB).
    Env,
    /// Show workbench stages, artifacts, active jobs, and pending RSI knowledge card reviews.
    Status,
    /// List deterministic AI4Network tool schemas.
    Tools,
    /// Execute one deterministic AI4Network tool (`--args` JSON / `-`, `--args-file`, or `--args-base64`).
    Run {
        tool: String,
        #[arg(long, conflicts_with_all = ["args_file", "args_base64"])]
        args: Option<String>,
        #[arg(long, conflicts_with_all = ["args", "args_base64"])]
        args_file: Option<PathBuf>,
        #[arg(long, conflicts_with_all = ["args", "args_file"])]
        args_base64: Option<String>,
        /// Force synchronous inline execution even for long-running simulation tools.
        #[arg(long, default_value_t = false)]
        sync: bool,
    },
    /// List asynchronous AI4Network jobs for the project.
    Jobs,
    /// Inspect one asynchronous AI4Network job.
    Job { job_id: String },
    /// Cancel a running asynchronous AI4Network job.
    Cancel { job_id: String },
    /// List reviewable RSI knowledge cards and gatekeeper reports.
    Reviews,
    /// Preview a generated artifact under outputs/.
    Preview {
        path: String,
        #[arg(long, default_value_t = 0)]
        offset: usize,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    /// Run the stdio MCP server exposing deterministic AI4Network tools.
    Mcp,
}

fn parse_run_args(
    raw_json: Option<String>,
    args_file: Option<PathBuf>,
    args_base64: Option<String>,
) -> Result<Value> {
    if let Some(path) = args_file {
        let text = std::fs::read_to_string(&path)?;
        return Ok(serde_json::from_str(&text)?);
    }
    if let Some(b64) = args_base64 {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim())?;
        return Ok(serde_json::from_slice(&bytes)?);
    }
    if let Some(raw) = raw_json {
        if raw.trim() == "-" {
            let mut buf = String::new();
            std::io::stdin().read_to_string(&mut buf)?;
            return Ok(serde_json::from_str(&buf)?);
        }
        return Ok(serde_json::from_str(&raw)?);
    }
    Ok(json!({}))
}

fn read_up_port_env() -> Option<u16> {
    std::env::var("ORX_UP_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
}

fn resolve_server_port_for_jobs() -> Result<Option<u16>> {
    if crate::local::chat::in_local_session() {
        return crate::local::chat::trusted_up_port();
    }
    Ok(crate::local::discovery::read_runtime_manifest_port().or_else(read_up_port_env))
}

fn resolve_server_port_optional() -> Option<u16> {
    if crate::local::chat::in_local_session() {
        crate::local::chat::trusted_up_port().ok().flatten()
    } else {
        crate::local::discovery::read_runtime_manifest_port().or_else(read_up_port_env)
    }
}

pub async fn run(args: Ai4NetArgs) -> Result<()> {
    let project_flag = args.project.clone();
    match args.command {
        Ai4NetCommand::Env => {
            let proj = Store::open().ok().and_then(|s| {
                engine::resolve_project_for_context(&s, project_flag.as_deref()).ok()
            });
            let payload = engine::check_environment(proj.as_ref())?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Status => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let payload = engine::workspace_status(&proj)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Tools => {
            let payload = engine::list_tools()?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Run {
            tool,
            args: raw_json,
            args_file,
            args_base64,
            sync,
        } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let parsed_args = parse_run_args(raw_json, args_file, args_base64)?;
            if !sync && engine::is_long_running_tool(&tool) {
                if let Some(port) = resolve_server_port_for_jobs()? {
                    let path = format!("/api/ai4net/projects/{}/jobs", proj.id);
                    let body = json!({ "tool": tool, "arguments": parsed_args });
                    let payload = crate::commands::up::ai4net_request_via_up(
                        port,
                        reqwest::Method::POST,
                        &path,
                        Some(&body),
                    )
                    .await?;
                    println!("{}", serde_json::to_string_pretty(&payload)?);
                    return Ok(());
                }
            }
            let payload = engine::run_deterministic_tool(&proj, &tool, &parsed_args)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Jobs => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            if let Some(port) = resolve_server_port_optional() {
                if let Ok(payload) = crate::commands::up::ai4net_request_via_up(
                    port,
                    reqwest::Method::GET,
                    &format!("/api/ai4net/projects/{}/jobs", proj.id),
                    None,
                )
                .await
                {
                    println!("{}", serde_json::to_string_pretty(&payload)?);
                    return Ok(());
                }
            }
            let jobs: Vec<_> = store
                .list_local_jobs_for_project(&proj.id, 30)?
                .into_iter()
                .filter(|j| j.kind == "ai4net")
                .collect();
            println!("{}", serde_json::to_string_pretty(&json!({ "jobs": jobs }))?);
        }
        Ai4NetCommand::Job { job_id } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            if let Some(port) = resolve_server_port_optional() {
                if let Ok(payload) = crate::commands::up::ai4net_request_via_up(
                    port,
                    reqwest::Method::GET,
                    &format!("/api/ai4net/projects/{}/jobs/{}", proj.id, job_id),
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
        Ai4NetCommand::Cancel { job_id } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let port = resolve_server_port_for_jobs()?
                .ok_or_else(|| anyhow!("未检测到运行中的 orx up 服务，无法取消后台任务。"))?;
            let path = format!("/api/ai4net/projects/{}/jobs/{}/cancel", proj.id, job_id);
            let payload = crate::commands::up::ai4net_request_via_up(
                port,
                reqwest::Method::POST,
                &path,
                Some(&json!({})),
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Reviews => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let payload = engine::list_reviews(&proj)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Preview {
            path,
            offset,
            limit,
        } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let payload = engine::preview_artifact(&proj, &path, offset, limit)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        Ai4NetCommand::Mcp => {
            let proj = Store::open().ok().and_then(|s| {
                engine::resolve_project_for_context(&s, project_flag.as_deref()).ok()
            });
            engine::run_mcp_stdio(proj.as_ref())?;
        }
    }
    Ok(())
}
