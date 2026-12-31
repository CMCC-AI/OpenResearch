//! Persistent asynchronous job runner for long-running AI4Network tasks
//! (SimAI/ns-3 sweeps, exact solvers, multi-agent synthesis, RSI outer loop).

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::error::{anyhow, Result};
use crate::local::ai4net::{
    build_engine_command, invalidate_workspace_status_cache, project_outputs_dir, record_recent_run,
};
use crate::local::chat::ChatHost;
use crate::local::model::LocalProject;
use crate::store::local_jobs::LocalJobRecord;
use crate::store::{now_ms, Store};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResourceLane {
    SimHeavy,
    RsiEvolution,
    Lightweight,
}

fn lane_for_tool(tool_name: &str) -> ResourceLane {
    match tool_name {
        "run_ccl_multi_agent_search" | "distill_and_gate_rsi_cards" => ResourceLane::RsiEvolution,
        "run_ccl_baselines"
        | "run_exact_solver"
        | "run_cc_protocol_benchmark"
        | "run_cc_parameter_sweep"
        | "diagnose_ecmp_polarization" => ResourceLane::SimHeavy,
        _ => ResourceLane::Lightweight,
    }
}

#[derive(Clone)]
struct RunningHandle {
    pid: u32,
}

#[derive(Clone)]
pub struct Ai4NetJobManager {
    running: Arc<Mutex<HashMap<String, RunningHandle>>>,
    sim_semaphore: Arc<tokio::sync::Semaphore>,
    rsi_semaphore: Arc<tokio::sync::Semaphore>,
}

impl Default for Ai4NetJobManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Ai4NetJobManager {
    pub fn new() -> Self {
        Self {
            running: Arc::new(Mutex::new(HashMap::new())),
            sim_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
            rsi_semaphore: Arc::new(tokio::sync::Semaphore::new(1)),
        }
    }

    fn semaphore_for(&self, lane: ResourceLane) -> Option<Arc<tokio::sync::Semaphore>> {
        match lane {
            ResourceLane::SimHeavy => Some(self.sim_semaphore.clone()),
            ResourceLane::RsiEvolution => Some(self.rsi_semaphore.clone()),
            ResourceLane::Lightweight => None,
        }
    }

    pub fn reconcile_on_startup(&self, chat: Arc<ChatHost>) {
        let Ok(store) = Store::open() else {
            return;
        };
        let Ok(queued) = store.list_queued_local_jobs() else {
            return;
        };
        for record in queued {
            if record.kind != "ai4net" {
                continue;
            }
            let Some(project) = store.get_local_project(&record.project_id).ok().flatten() else {
                let _ = store.finish_local_job(
                    &record.id,
                    "cancelled",
                    Some("cancelled"),
                    Some("项目已不存在，已跳过重启续排任务"),
                    None,
                    None,
                );
                continue;
            };
            let log_path = record
                .log_path
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    project_outputs_dir(&project)
                        .join("job-logs")
                        .join(format!("{}.log", record.id))
                });
            let manager = self.clone();
            let chat_clone = chat.clone();
            tokio::spawn(async move {
                manager
                    .execute_job_task(chat_clone, project, record, log_path)
                    .await;
            });
        }
    }

    pub fn enqueue_and_start(
        &self,
        chat: Arc<ChatHost>,
        project: LocalProject,
        owner_user_id: Option<String>,
        tool_name: String,
        arguments: Value,
    ) -> Result<LocalJobRecord> {
        let job_id = format!("njob_{}", uuid::Uuid::new_v4().simple());
        let out_dir = project_outputs_dir(&project);
        let logs_dir = out_dir.join("job-logs");
        std::fs::create_dir_all(&logs_dir)?;
        let log_path = logs_dir.join(format!("{job_id}.log"));

        let now = now_ms();
        let lane = lane_for_tool(&tool_name);
        let should_queue = self
            .semaphore_for(lane)
            .is_some_and(|sem| sem.available_permits() == 0);

        let record = LocalJobRecord {
            id: job_id.clone(),
            project_id: project.id.clone(),
            owner_user_id,
            kind: "ai4net".to_string(),
            tool_name: tool_name.clone(),
            arguments_json: serde_json::to_string(&arguments)?,
            status: if should_queue { "queued" } else { "running" }.to_string(),
            phase: Some(if should_queue { "queued" } else { "starting" }.to_string()),
            current_item: None,
            progress_percent: Some(0.0),
            message: Some(if should_queue {
                "排队中：等待前序仿真/进化任务完成后自动启动".to_string()
            } else {
                format!("已启动智算网络任务：{tool_name}")
            }),
            pid: None,
            log_path: Some(log_path.to_string_lossy().into_owned()),
            result_json: None,
            error_text: None,
            created_at: now,
            started_at: if should_queue { None } else { Some(now) },
            updated_at: now,
            finished_at: None,
        };

        let store = Store::open()?;
        store.insert_local_job(&record)?;
        emit_job_event(&chat, &record);

        let manager = self.clone();
        let record_for_task = record.clone();
        tokio::spawn(async move {
            manager
                .execute_job_task(chat, project, record_for_task, log_path)
                .await;
        });

        Ok(record)
    }

    async fn execute_job_task(
        self,
        chat: Arc<ChatHost>,
        project: LocalProject,
        record: LocalJobRecord,
        log_path: PathBuf,
    ) {
        let job_id = record.id.clone();
        let tool_name = record.tool_name.clone();
        let args_json = record.arguments_json.clone();

        let _lane_permit = if let Some(sem) = self.semaphore_for(lane_for_tool(&tool_name)) {
            match sem.acquire_owned().await {
                Ok(permit) => Some(permit),
                Err(_) => return,
            }
        } else {
            None
        };

        if let Ok(store) = Store::open() {
            match store.get_local_job(&job_id) {
                Ok(Some(current)) if current.status == "queued" => {
                    let msg = format!("轮到执行，正在启动 {tool_name}");
                    if store
                        .mark_local_job_running(&job_id, Some(&msg))
                        .unwrap_or(false)
                    {
                        if let Ok(Some(updated)) = store.get_local_job(&job_id) {
                            emit_job_event(&chat, &updated);
                        }
                    } else {
                        return;
                    }
                }
                Ok(Some(current)) if current.status != "running" => return,
                Ok(None) => return,
                _ => {}
            }
        }

        let progress_path = log_path.with_extension("progress.json");
        let manager = self.clone();
        let proj_clone = project.clone();
        let chat_clone = chat.clone();
        let job_id_clone = job_id.clone();
        let tool_clone = tool_name.clone();
        let progress_clone = progress_path.clone();

        let _ = tokio::task::spawn_blocking(move || {
            let cli_args = vec![
                "run".to_string(),
                "--tool".to_string(),
                tool_clone.clone(),
                "--args".to_string(),
                args_json,
            ];
            let mut cmd = match build_engine_command(Some(&proj_clone), &cli_args) {
                Ok(c) => c,
                Err(err) => {
                    finish_failed(&chat_clone, &proj_clone, &job_id_clone, &err.to_string());
                    return;
                }
            };
            cmd.env("ORX_AI4NET_PROGRESS_FILE", &progress_clone);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                cmd.process_group(0);
            }

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(err) => {
                    finish_failed(
                        &chat_clone,
                        &proj_clone,
                        &job_id_clone,
                        &format!("无法启动子进程：{err}"),
                    );
                    return;
                }
            };

            let pid = child.id();
            if let Ok(mut map) = manager.running.lock() {
                map.insert(job_id_clone.clone(), RunningHandle { pid });
            }
            if let Ok(store) = Store::open() {
                let _ = store.set_local_job_pid(&job_id_clone, Some(i64::from(pid)));
            }

            // Poll progress file while child runs
            let mut last_progress_mtime = None;
            loop {
                if progress_clone.is_file() {
                    if let Ok(meta) = std::fs::metadata(&progress_clone) {
                        let mtime = meta.modified().ok();
                        if mtime != last_progress_mtime {
                            last_progress_mtime = mtime;
                            if let Ok(raw) = std::fs::read_to_string(&progress_clone) {
                                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                                    if let Ok(store) = Store::open() {
                                        let _ = store.update_local_job_progress(
                                            &job_id_clone,
                                            v.get("phase").and_then(Value::as_str),
                                            v.get("currentItem").and_then(Value::as_str),
                                            v.get("progressPercent").and_then(Value::as_f64),
                                            v.get("message").and_then(Value::as_str),
                                        );
                                        if let Ok(Some(updated)) = store.get_local_job(&job_id_clone)
                                        {
                                            emit_job_event(&chat_clone, &updated);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => std::thread::sleep(Duration::from_millis(800)),
                    Err(_) => break,
                }
            }

            let output = child.wait_with_output();
            if let Ok(mut map) = manager.running.lock() {
                map.remove(&job_id_clone);
            }
            let _ = std::fs::remove_file(&progress_clone);

            // Respect user cancellation
            if let Ok(store) = Store::open() {
                if let Ok(Some(cur)) = store.get_local_job(&job_id_clone) {
                    if cur.status == "cancelled" {
                        invalidate_workspace_status_cache(&proj_clone.id);
                        return;
                    }
                }
            }

            match output {
                Ok(out) => {
                    let stdout_s = String::from_utf8_lossy(&out.stdout).into_owned();
                    let stderr_s = String::from_utf8_lossy(&out.stderr).into_owned();
                    let _ = std::fs::write(
                        &log_path,
                        format!("=== STDOUT ===\n{stdout_s}\n=== STDERR ===\n{stderr_s}\n"),
                    );
                    if out.status.success() {
                        if let Ok(parsed) = serde_json::from_str::<Value>(stdout_s.trim()) {
                            let msg = parsed
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("任务执行完成");
                            let res_str = serde_json::to_string(&parsed).ok();
                            record_recent_run(&proj_clone, &tool_clone, &parsed);
                            if let Ok(store) = Store::open() {
                                let _ = store.finish_local_job(
                                    &job_id_clone,
                                    "completed",
                                    Some("completed"),
                                    Some(msg),
                                    res_str.as_deref(),
                                    None,
                                );
                                if let Ok(Some(updated)) = store.get_local_job(&job_id_clone) {
                                    emit_job_event(&chat_clone, &updated);
                                }
                            }
                            invalidate_workspace_status_cache(&proj_clone.id);
                        } else {
                            finish_failed(
                                &chat_clone,
                                &proj_clone,
                                &job_id_clone,
                                &format!("引擎输出非有效 JSON：{}", stdout_s.trim()),
                            );
                        }
                    } else {
                        let err_msg = serde_json::from_str::<Value>(stderr_s.trim())
                            .ok()
                            .and_then(|v| {
                                v.get("error").and_then(Value::as_str).map(str::to_string)
                            })
                            .unwrap_or_else(|| {
                                if stderr_s.trim().is_empty() {
                                    format!("进程退出码 {:?}", out.status.code())
                                } else {
                                    stderr_s.trim().chars().take(600).collect()
                                }
                            });
                        finish_failed(&chat_clone, &proj_clone, &job_id_clone, &err_msg);
                    }
                }
                Err(err) => {
                    finish_failed(
                        &chat_clone,
                        &proj_clone,
                        &job_id_clone,
                        &format!("等待任务进程失败：{err}"),
                    );
                }
            }
        })
        .await;
    }

    pub fn cancel_job(&self, chat: &ChatHost, job_id: &str) -> Result<LocalJobRecord> {
        let store = Store::open()?;
        let job = store
            .get_local_job(job_id)?
            .ok_or_else(|| anyhow!("未找到任务：{job_id}"))?;
        if let Some(handle) = self
            .running
            .lock()
            .ok()
            .and_then(|mut map| map.remove(job_id))
        {
            kill_process_group(handle.pid);
        } else if let Some(pid) = job.pid.and_then(|p| u32::try_from(p).ok()) {
            kill_process_group(pid);
        }
        store.finish_local_job(
            job_id,
            "cancelled",
            Some("cancelled"),
            Some("用户已取消任务并终止进程组"),
            None,
            None,
        )?;
        let updated = store
            .get_local_job(job_id)?
            .ok_or_else(|| anyhow!("任务不存在：{job_id}"))?;
        emit_job_event(chat, &updated);
        invalidate_workspace_status_cache(&updated.project_id);
        Ok(updated)
    }
}

fn finish_failed(chat: &ChatHost, project: &LocalProject, job_id: &str, err_msg: &str) {
    if let Ok(store) = Store::open() {
        let _ = store.finish_local_job(
            job_id,
            "failed",
            Some("failed"),
            Some(err_msg),
            None,
            Some(err_msg),
        );
        if let Ok(Some(updated)) = store.get_local_job(job_id) {
            emit_job_event(chat, &updated);
        }
    }
    invalidate_workspace_status_cache(&project.id);
}

#[cfg(unix)]
fn kill_process_group(pid: u32) {
    // Kill entire process group cleanly via kill(1) without unsafe libc dependency
    let _ = std::process::Command::new("kill")
        .args(["-TERM", &format!("-{pid}")])
        .status();
    std::thread::sleep(Duration::from_millis(200));
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &format!("-{pid}")])
        .status();
}

#[cfg(not(unix))]
fn kill_process_group(_pid: u32) {}

fn emit_job_event(chat: &ChatHost, record: &LocalJobRecord) {
    chat.emit_event(
        "ai4net.job",
        json!({
            "projectId": record.project_id,
            "job": record,
        }),
    );
}
