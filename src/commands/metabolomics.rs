//! `orx metabolomics` — deterministic environmental exposure metabolomics CLI & MCP bridge.

use clap::{Args, Subcommand};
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
    /// Execute one deterministic metabolomics tool (`--args` JSON or `--args-file`).
    Run {
        tool: String,
        #[arg(long)]
        args: Option<String>,
        #[arg(long, conflicts_with = "args")]
        args_file: Option<PathBuf>,
    },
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
        } => {
            let store = Store::open()?;
            let proj = engine::resolve_project_for_context(&store, project_flag.as_deref())?;
            let parsed_args: serde_json::Value = match (raw_json, args_file) {
                (Some(text), None) => {
                    serde_json::from_str(&text).map_err(|e| anyhow!("--args 不是合法 JSON：{e}"))?
                }
                (None, Some(file)) => {
                    let content = std::fs::read_to_string(&file)?;
                    serde_json::from_str(&content)
                        .map_err(|e| anyhow!("--args-file 不是合法 JSON：{e}"))?
                }
                (None, None) => serde_json::json!({}),
                _ => unreachable!(),
            };
            let result = engine::run_deterministic_tool(&proj, &tool, &parsed_args)?;
            println!("{}", serde_json::to_string_pretty(&result)?);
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
    }
}
