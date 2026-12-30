//! Persistent asynchronous job runner for long-running metabolomics tasks
//! (`convert_raw_data`, `run_msdial_annotation`, etc.), keeping HTTP calls
//! non-blocking and ensuring whole-tree process termination on cancel.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::error::{anyhow, Result};
use crate::local::chat::ChatHost;
use crate::local::metabolomics::{
    build_engine_command_for_locale, load_workbench_state, project_outputs_dir, record_recent_run,
};
use crate::local::model::LocalProject;
use crate::store::local_jobs::LocalJobRecord;
use crate::store::{now_ms, Store};

const MIN_OUTPUT_FREE_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB minimum guard
const GIB: u64 = 1024 * 1024 * 1024;
const MSDIAL_BYTES_PER_SLOT: u64 = 24 * GIB;
const MSDIAL_OS_HEADROOM_BYTES: u64 = 8 * GIB;
const MAX_AUTO_MSDIAL_CONCURRENCY: usize = 4;
const DEFAULT_CONVERT_MAX_CONCURRENCY: usize = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResourceLane {
    /// RAM-bound peak picking / alignment / gap-filling (`run_msdial_annotation`).
    MsdialRam,
    /// Disk I/O-bound raw-to-mzML conversion (`convert_raw_data`).
    ConvertIo,
    /// Fast / low-memory tasks that always run in parallel.
    Lightweight,
}

fn lane_for_tool(tool_name: &str) -> ResourceLane {
    match tool_name {
        "run_msdial_annotation" => ResourceLane::MsdialRam,
        "convert_raw_data" => ResourceLane::ConvertIo,
        _ => ResourceLane::Lightweight,
    }
}

fn parse_positive_concurrency(raw: Option<&str>, fallback: usize) -> usize {
    raw.and_then(|s| s.trim().parse::<usize>().ok())
        .filter(|&n| n >= 1)
        .unwrap_or(fallback)
}

fn compute_msdial_max_concurrency(
    env_override: Option<&str>,
    total_ram_bytes: Option<u64>,
) -> usize {
    if let Some(n) = env_override
        .and_then(|s| s.trim().parse::<usize>().ok())
        .filter(|&n| n >= 1)
    {
        return n;
    }
    let Some(total) = total_ram_bytes else {
        return 1;
    };
    let usable = total.saturating_sub(MSDIAL_OS_HEADROOM_BYTES);
    let slots = (usable / MSDIAL_BYTES_PER_SLOT) as usize;
    slots.clamp(1, MAX_AUTO_MSDIAL_CONCURRENCY)
}

#[cfg(windows)]
fn total_physical_memory_bytes() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) != 0 && status.ullTotalPhys > 0 {
            Some(status.ullTotalPhys)
        } else {
            None
        }
    }
}

#[cfg(unix)]
fn total_physical_memory_bytes() -> Option<u64> {
    unsafe {
        let pages = libc::sysconf(libc::_SC_PHYS_PAGES);
        let page_size = libc::sysconf(libc::_SC_PAGE_SIZE);
        if pages > 0 && page_size > 0 {
            Some((pages as u64).saturating_mul(page_size as u64))
        } else {
            None
        }
    }
}

#[cfg(not(any(windows, unix)))]
fn total_physical_memory_bytes() -> Option<u64> {
    None
}

fn env_concurrency_override(primary: &str, legacy: &str) -> Option<String> {
    std::env::var(primary)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var(legacy).ok().filter(|v| !v.trim().is_empty()))
}

fn msdial_max_concurrency() -> usize {
    let override_val = env_concurrency_override(
        "MOBILESCI_MSDIAL_MAX_CONCURRENCY",
        "ORX_MSDIAL_MAX_CONCURRENCY",
    );
    compute_msdial_max_concurrency(override_val.as_deref(), total_physical_memory_bytes())
}

fn convert_max_concurrency() -> usize {
    let override_val = env_concurrency_override(
        "MOBILESCI_CONVERT_MAX_CONCURRENCY",
        "ORX_CONVERT_MAX_CONCURRENCY",
    );
    parse_positive_concurrency(override_val.as_deref(), DEFAULT_CONVERT_MAX_CONCURRENCY)
}

#[cfg(unix)]
type JobHandle = i32; // pgid

#[cfg(windows)]
type JobHandle = Arc<WindowsJobGuard>;

#[cfg(windows)]
struct WindowsJobGuard(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        // Handle closes automatically on drop (with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).
    }
}

#[derive(Clone)]
pub struct MetabolomicsJobManager {
    running: Arc<Mutex<HashMap<String, RunningHandle>>>,
    /// Caps concurrent RAM-bound MS-DIAL jobs (auto-sized from host physical RAM)
    /// so parallel POS/NEG submissions queue cleanly instead of thrashing RAM.
    msdial_semaphore: Arc<tokio::sync::Semaphore>,
    /// Caps concurrent disk I/O-bound raw conversion jobs independently from MS-DIAL.
    convert_semaphore: Arc<tokio::sync::Semaphore>,
}

#[derive(Clone)]
struct RunningHandle {
    pid: u32,
    #[cfg(any(unix, windows))]
    handle: Option<JobHandle>,
}

impl Default for MetabolomicsJobManager {
    fn default() -> Self {
        Self::new()
    }
}

impl MetabolomicsJobManager {
    pub fn new() -> Self {
        Self {
            running: Arc::new(Mutex::new(HashMap::new())),
            msdial_semaphore: Arc::new(tokio::sync::Semaphore::new(msdial_max_concurrency())),
            convert_semaphore: Arc::new(tokio::sync::Semaphore::new(convert_max_concurrency())),
        }
    }

    fn semaphore_for(&self, lane: ResourceLane) -> Option<Arc<tokio::sync::Semaphore>> {
        match lane {
            ResourceLane::MsdialRam => Some(self.msdial_semaphore.clone()),
            ResourceLane::ConvertIo => Some(self.convert_semaphore.clone()),
            ResourceLane::Lightweight => None,
        }
    }

    pub fn reconcile_on_startup(&self, chat: Arc<ChatHost>) {
        let Ok(store) = Store::open() else {
            return;
        };
        let _ = store.mark_orphaned_local_jobs_interrupted();
        let Ok(queued) = store.list_queued_local_jobs() else {
            return;
        };
        let locale = crate::locale::Locale::effective_local();
        let is_en = locale == crate::locale::Locale::En;
        for record in queued {
            let Some(project) = store.get_local_project(&record.project_id).ok().flatten() else {
                let _ = store.finish_local_job(
                    &record.id,
                    "cancelled",
                    Some("cancelled"),
                    Some(if is_en {
                        "Project no longer exists; skipped resuming queued task after restart"
                    } else {
                        "项目已不存在，已跳过重启续排任务"
                    }),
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
                    .execute_job_task(chat_clone, project, record, log_path, locale)
                    .await;
            });
        }
    }

    pub fn preflight_disk_space(
        project: &LocalProject,
        tool_name: &str,
        ignore_space_warning: bool,
    ) -> Result<()> {
        Self::preflight_disk_space_for_locale(
            project,
            tool_name,
            ignore_space_warning,
            crate::locale::Locale::effective_local(),
        )
    }

    pub fn preflight_disk_space_for_locale(
        project: &LocalProject,
        tool_name: &str,
        ignore_space_warning: bool,
        locale: crate::locale::Locale,
    ) -> Result<()> {
        if ignore_space_warning
            || !matches!(tool_name, "convert_raw_data" | "run_msdial_annotation")
        {
            return Ok(());
        }
        let out_dir = project_outputs_dir(project);
        let Some(avail) = crate::local::discovery::free_space_for_path(&out_dir) else {
            return Ok(());
        };
        let state = load_workbench_state(project).unwrap_or_default();
        let mounted_bytes: u64 = state
            .mounts
            .iter()
            .filter_map(|m| m.scan_summary.as_ref())
            .filter_map(|s| s.get("totalBytes").and_then(Value::as_u64))
            .sum();
        let required = mounted_bytes
            .saturating_mul(3)
            .checked_div(2)
            .unwrap_or(0)
            .max(MIN_OUTPUT_FREE_BYTES);
        if avail < required {
            let avail_gb = avail as f64 / (1024.0 * 1024.0 * 1024.0);
            let req_gb = required as f64 / (1024.0 * 1024.0 * 1024.0);
            return Err(anyhow!(if locale == crate::locale::Locale::En {
                format!(
                    "Insufficient disk space in output directory ({avail_gb:.2} GB free, {req_gb:.2} GB recommended). Free up space or move the project to a larger volume (pass ignoreSpaceWarning=true to continue)."
                )
            } else {
                format!(
                    "输出目录所在磁盘剩余空间不足（可用 {avail_gb:.2} GB，建议至少 {req_gb:.2} GB）；请清理空间或将项目建在大容量数据盘上（如确需继续可传 ignoreSpaceWarning=true）。"
                )
            }));
        }
        Ok(())
    }

    pub fn enqueue_and_start(
        &self,
        chat: Arc<ChatHost>,
        project: LocalProject,
        owner_user_id: Option<String>,
        tool_name: String,
        arguments: Value,
        ignore_space_warning: bool,
    ) -> Result<LocalJobRecord> {
        self.enqueue_and_start_for_locale(
            chat,
            project,
            owner_user_id,
            tool_name,
            arguments,
            ignore_space_warning,
            crate::locale::Locale::effective_local(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn enqueue_and_start_for_locale(
        &self,
        chat: Arc<ChatHost>,
        project: LocalProject,
        owner_user_id: Option<String>,
        tool_name: String,
        arguments: Value,
        ignore_space_warning: bool,
        locale: crate::locale::Locale,
    ) -> Result<LocalJobRecord> {
        let is_en = locale == crate::locale::Locale::En;
        Self::preflight_disk_space_for_locale(&project, &tool_name, ignore_space_warning, locale)?;

        let job_id = format!("mjob_{}", uuid::Uuid::new_v4().simple());
        let out_dir = project_outputs_dir(&project);
        let logs_dir = out_dir.join("job-logs");
        std::fs::create_dir_all(&logs_dir)?;
        let log_path = logs_dir.join(format!("{job_id}.log"));

        let now = now_ms();
        let lane = lane_for_tool(&tool_name);
        let should_queue = self
            .semaphore_for(lane)
            .is_some_and(|sem| sem.available_permits() == 0);
        let queued_message = match (lane, is_en) {
            (ResourceLane::MsdialRam, true) => {
                "Queued: waiting for the previous MS-DIAL job to finish (preventing OOM)"
            }
            (ResourceLane::MsdialRam, false) => {
                "排队中：等待前一 MS-DIAL 任务完成后自动启动（避免内存耗尽）"
            }
            (ResourceLane::ConvertIo, true) => {
                "Queued: waiting for the previous conversion job to finish (avoiding disk contention)"
            }
            (ResourceLane::ConvertIo, false) => {
                "排队中：等待前一转码任务完成后自动启动（避免磁盘争抢）"
            }
            (ResourceLane::Lightweight, true) => "Queued",
            (ResourceLane::Lightweight, false) => "排队中",
        };
        let record = LocalJobRecord {
            id: job_id.clone(),
            project_id: project.id.clone(),
            owner_user_id,
            kind: "metabolomics".to_string(),
            tool_name: tool_name.clone(),
            arguments_json: serde_json::to_string(&arguments)?,
            status: if should_queue { "queued" } else { "running" }.to_string(),
            phase: Some(if should_queue { "queued" } else { "starting" }.to_string()),
            current_item: None,
            progress_percent: None,
            message: Some(if should_queue {
                queued_message.to_string()
            } else if is_en {
                format!("Queued and starting {tool_name}")
            } else {
                format!("已入队启动 {tool_name}")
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
                .execute_job_task(chat, project, record_for_task, log_path, locale)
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
        locale: crate::locale::Locale,
    ) {
        let is_en = locale == crate::locale::Locale::En;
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
                    let msg = if is_en {
                        format!("Starting queued task {tool_name}")
                    } else {
                        format!("轮到执行，正在启动 {tool_name}")
                    };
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
                Ok(Some(current)) if current.status != "running" => {
                    return;
                }
                Ok(None) => return,
                _ => {}
            }
        }

        let manager = self.clone();
        let proj_clone = project.clone();
        let chat_clone = chat.clone();
        let job_id_clone = job_id.clone();

        let join = tokio::task::spawn_blocking(move || -> Result<Value> {
            let state = load_workbench_state(&proj_clone).unwrap_or_default();
            let mut cmd = build_engine_command_for_locale(
                Some(&proj_clone),
                Some(&state),
                &[
                    "run-tool".to_string(),
                    "--tool".to_string(),
                    tool_name.clone(),
                    "--args-json".to_string(),
                    args_json,
                ],
                locale,
            )?;
            let out_file = std::fs::File::create(&log_path)?;
            let err_file = out_file.try_clone()?;
            cmd.stdin(Stdio::null())
                .stdout(Stdio::from(out_file))
                .stderr(Stdio::from(err_file));

            let (mut child, handle) = spawn_in_process_group(&mut cmd)?;
            let pid = child.id();
            if let Ok(store) = Store::open() {
                let _ = store.set_local_job_pid(&job_id_clone, Some(i64::from(pid)));
            }
            if let Ok(mut map) = manager.running.lock() {
                map.insert(job_id_clone.clone(), RunningHandle { pid, handle });
            }

            let out_root = project_outputs_dir(&proj_clone);
            let started_ms = now_ms();
            let exit_status = loop {
                match child.try_wait()? {
                    Some(status) => break status,
                    None => {
                        if let Some((phase, current_item, message)) =
                            poll_progress_snapshot(&tool_name, &out_root, &log_path, started_ms)
                        {
                            if let Ok(store) = Store::open() {
                                let _ = store.update_local_job_progress(
                                    &job_id_clone,
                                    phase.as_deref(),
                                    current_item.as_deref(),
                                    None,
                                    message.as_deref(),
                                );
                                if let Ok(Some(updated)) = store.get_local_job(&job_id_clone) {
                                    emit_job_event(&chat_clone, &updated);
                                }
                            }
                        }
                        std::thread::sleep(Duration::from_secs(2));
                    }
                }
            };

            if let Ok(mut map) = manager.running.lock() {
                map.remove(&job_id_clone);
            }

            let raw_output = std::fs::read(&log_path)
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default();
            if !exit_status.success() {
                if let Some(parsed) = extract_last_json_object(&raw_output) {
                    if let Some(err_msg) = parsed.get("error").and_then(Value::as_str) {
                        return Err(anyhow!("{err_msg}"));
                    }
                }
                let tail: String = raw_output
                    .lines()
                    .rev()
                    .take(12)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                return Err(anyhow!(if is_en {
                    format!(
                        "Task failed (exit code {:?}): {}",
                        exit_status.code(),
                        tail.trim()
                    )
                } else {
                    format!(
                        "任务执行失败（退出码 {:?}）：{}",
                        exit_status.code(),
                        tail.trim()
                    )
                }));
            }
            extract_last_json_object(&raw_output).ok_or_else(|| {
                anyhow!(if is_en {
                    "Task exited successfully but produced no JSON result output"
                } else {
                    "任务退出成功但未解析到 JSON 结果输出"
                })
            })
        })
        .await;

        let store = match Store::open() {
            Ok(s) => s,
            Err(_) => return,
        };
        let was_cancelled = store
            .get_local_job(&job_id)
            .ok()
            .flatten()
            .is_some_and(|j| j.status == "cancelled");
        if was_cancelled {
            if let Ok(Some(rec)) = store.get_local_job(&job_id) {
                emit_job_event(&chat, &rec);
            }
            return;
        }

        match join {
            Ok(Ok(result)) => {
                let status_str = if result
                    .get("success")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
                {
                    "completed"
                } else {
                    "failed"
                };
                let msg = result
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| {
                        Some(if is_en {
                            "Completed".to_string()
                        } else {
                            "执行完成".to_string()
                        })
                    });
                let serialized = serde_json::to_string(&result).ok();
                record_recent_run(&project, &record.tool_name, &result);
                let _ = store.finish_local_job(
                    &job_id,
                    status_str,
                    Some(status_str),
                    msg.as_deref(),
                    serialized.as_deref(),
                    if status_str == "failed" {
                        msg.as_deref()
                    } else {
                        None
                    },
                );
            }
            Ok(Err(err)) => {
                let msg = err.to_string();
                let _ = store.finish_local_job(
                    &job_id,
                    "failed",
                    Some("failed"),
                    Some(&msg),
                    None,
                    Some(&msg),
                );
            }
            Err(join_err) => {
                let msg = if is_en {
                    format!("Background task thread failed: {join_err}")
                } else {
                    format!("后台任务线程异常：{join_err}")
                };
                let _ = store.finish_local_job(
                    &job_id,
                    "failed",
                    Some("failed"),
                    Some(&msg),
                    None,
                    Some(&msg),
                );
            }
        }
        if let Ok(Some(rec)) = store.get_local_job(&job_id) {
            emit_job_event(&chat, &rec);
        }
    }

    pub fn cancel_job(&self, chat: &Arc<ChatHost>, job_id: &str) -> Result<LocalJobRecord> {
        self.cancel_job_for_locale(chat, job_id, crate::locale::Locale::effective_local())
    }

    pub fn cancel_job_for_locale(
        &self,
        chat: &Arc<ChatHost>,
        job_id: &str,
        locale: crate::locale::Locale,
    ) -> Result<LocalJobRecord> {
        let is_en = locale == crate::locale::Locale::En;
        let store = Store::open()?;
        let job = store.get_local_job(job_id)?.ok_or_else(|| {
            anyhow!(if is_en {
                format!("Job not found: {job_id}")
            } else {
                format!("未找到任务：{job_id}")
            })
        })?;
        if let Some(handle) = self
            .running
            .lock()
            .ok()
            .and_then(|mut map| map.remove(job_id))
        {
            terminate_process_group(handle);
        } else if let Some(pid) = job.pid.and_then(|p| u32::try_from(p).ok()) {
            terminate_pid_fallback(pid);
        }
        cleanup_stage_dirs_for_job(&store, &job);
        store.finish_local_job(
            job_id,
            "cancelled",
            Some("cancelled"),
            Some(if is_en {
                "Cancelled by user and terminated process tree"
            } else {
                "用户已取消任务并终止子进程树"
            }),
            None,
            None,
        )?;
        let updated = store.get_local_job(job_id)?.ok_or_else(|| {
            anyhow!(if is_en {
                format!("Job does not exist: {job_id}")
            } else {
                format!("任务不存在：{job_id}")
            })
        })?;
        emit_job_event(chat, &updated);
        Ok(updated)
    }
}

fn emit_job_event(chat: &ChatHost, record: &LocalJobRecord) {
    chat.emit_event(
        "metabolomics.job",
        json!({
            "projectId": record.project_id,
            "job": record,
        }),
    );
}

fn extract_last_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if val.is_object() {
            return Some(val);
        }
    }
    for (idx, ch) in trimmed.char_indices().rev() {
        if ch == '{' {
            if let Ok(val) = serde_json::from_str::<Value>(&trimmed[idx..]) {
                if val.is_object() {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn parse_msdial_log_phase(log_text: &str) -> Option<(&'static str, &'static str)> {
    let mut phase: Option<(&'static str, &'static str)> = None;
    for raw in log_text.lines() {
        let lower = raw.trim().to_ascii_lowercase();
        let next = if lower.starts_with("loading analysis files")
            || lower.starts_with("start processing")
        {
            Some(("loading", "加载分析文件"))
        } else if lower.starts_with("reading data") {
            if phase.is_none_or(|(p, _)| matches!(p, "loading" | "reading")) {
                Some(("reading", "读取质谱数据"))
            } else {
                None
            }
        } else if lower.starts_with("peak picking started") {
            Some(("peak_picking", "提取色谱峰"))
        } else if lower.starts_with("deconvolution started") {
            Some(("deconvolution", "MS/MS 去卷积"))
        } else if lower.starts_with("annotation started") {
            Some(("annotation", "谱库匹配与代谢物注释"))
        } else if lower.starts_with("alignment started")
            || lower.starts_with("start alignment")
            || lower.starts_with("joint aligner")
        {
            Some(("alignment", "跨样本峰对齐"))
        } else if lower.starts_with("gap filling") || lower.starts_with("gap-filling") {
            Some(("gap_filling", "补峰与定量"))
        } else if lower.starts_with("export started") || lower.starts_with("exporting") {
            Some(("native_export", "MS-DIAL 原生结果导出"))
        } else {
            None
        };
        if next.is_some() {
            phase = next;
        }
    }
    phase
}

fn cleanup_stage_dir_if_valid(stage_dir: &Path) {
    let Some(parent) = stage_dir.parent() else {
        return;
    };
    if parent.file_name().and_then(|n| n.to_str()) != Some(".mobilesci-stage") {
        return;
    }
    if stage_dir.is_dir() {
        let _ = std::fs::remove_dir_all(stage_dir);
    }
    let _ = std::fs::remove_dir(parent);
}

fn cleanup_stage_dirs_for_job(store: &Store, job: &LocalJobRecord) {
    let Ok(Some(project)) = store.get_local_project(&job.project_id) else {
        return;
    };
    let started_ms = job.started_at.unwrap_or(job.created_at);
    let msdial_root = project_outputs_dir(&project).join("msdial");
    let Ok(entries) = std::fs::read_dir(&msdial_root) else {
        return;
    };
    for entry in entries.flatten() {
        let manifest = entry.path().join("processing_manifest.json");
        let Ok(meta) = manifest.metadata() else {
            continue;
        };
        let recent = meta.modified().is_ok_and(|mtime| {
            let ms = mtime
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            ms >= started_ms - 5_000
        });
        if !recent {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&manifest) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(stage) = val.get("stage_dir").and_then(Value::as_str) {
                    cleanup_stage_dir_if_valid(Path::new(stage));
                }
            }
        }
    }
}

fn poll_progress_snapshot(
    tool_name: &str,
    outputs_root: &Path,
    log_path: &Path,
    started_ms: i64,
) -> Option<(Option<String>, Option<String>, Option<String>)> {
    if tool_name == "run_msdial_annotation" {
        let msdial_root = outputs_root.join("msdial");
        if let Ok(entries) = std::fs::read_dir(&msdial_root) {
            let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
            for entry in entries.flatten() {
                let manifest = entry.path().join("processing_manifest.json");
                if let Ok(meta) = manifest.metadata() {
                    if meta.modified().is_ok_and(|mtime| {
                        let ms = mtime
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0);
                        ms >= started_ms
                    }) {
                        if let Ok(mtime) = meta.modified() {
                            if newest.as_ref().is_none_or(|(prev, _)| mtime > *prev) {
                                newest = Some((mtime, manifest));
                            }
                        }
                    }
                }
            }
            if let Some((_, manifest_path)) = newest {
                if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        let tp = val.get("tool_progress");
                        let mut phase = tp
                            .and_then(|v| v.get("phase"))
                            .and_then(Value::as_str)
                            .or_else(|| val.get("phase").and_then(Value::as_str))
                            .map(str::to_string);
                        let current = tp
                            .and_then(|v| v.get("current_file"))
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let mut stage = tp
                            .and_then(|v| v.get("stage"))
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let msg = tp
                            .and_then(|v| v.get("message"))
                            .and_then(Value::as_str)
                            .or_else(|| val.get("message").and_then(Value::as_str))
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        if let Some(m) = msg {
                            stage = Some(match stage {
                                Some(s) if !s.is_empty() && s != m && !m.contains(&s) => {
                                    format!("{s}：{m}")
                                }
                                _ => m,
                            });
                        }
                        if matches!(phase.as_deref(), None | Some("starting" | "running")) {
                            let msdial_log = manifest_path.parent().map(|p| p.join("msdial.log"));
                            if let Some(Ok(bytes)) = msdial_log.map(std::fs::read) {
                                let text = String::from_utf8_lossy(&bytes);
                                if let Some((log_phase, log_stage)) = parse_msdial_log_phase(&text)
                                {
                                    phase = Some(log_phase.to_string());
                                    stage = Some(log_stage.to_string());
                                }
                            }
                        }
                        return Some((phase, current, stage));
                    }
                }
            }
        }
    }
    if let Ok(bytes) = std::fs::read(log_path) {
        let raw = String::from_utf8_lossy(&bytes);
        if let Some(last_line) = raw.lines().rev().find(|l| !l.trim().is_empty()) {
            let msg = last_line.trim().chars().take(180).collect::<String>();
            return Some((None, None, Some(msg)));
        }
    }
    None
}

#[cfg(unix)]
fn spawn_in_process_group(
    cmd: &mut std::process::Command,
) -> Result<(std::process::Child, Option<JobHandle>)> {
    use std::os::unix::process::CommandExt;
    // SAFETY: setsid() is async-signal-safe and isolates the child in its own process group.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    let pgid = child.id() as i32;
    Ok((child, Some(pgid)))
}

#[cfg(unix)]
fn terminate_process_group(handle: RunningHandle) {
    if let Some(pgid) = handle.handle {
        // SAFETY: sending signals to a dedicated process group created by setsid().
        unsafe {
            libc::killpg(pgid, libc::SIGTERM);
            std::thread::sleep(Duration::from_millis(400));
            libc::killpg(pgid, libc::SIGKILL);
        }
    } else {
        terminate_pid_fallback(handle.pid);
    }
}

#[cfg(unix)]
fn terminate_pid_fallback(pid: u32) {
    // SAFETY: best-effort signal to recorded child pid.
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
}

#[cfg(windows)]
fn spawn_in_process_group(
    cmd: &mut std::process::Command,
) -> Result<(std::process::Child, Option<JobHandle>)> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    cmd.creation_flags(CREATE_NO_WINDOW);
    let child = cmd.spawn()?;
    let job_raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job_raw.is_null() || job_raw == INVALID_HANDLE_VALUE {
        return Ok((child, None));
    }
    let job = unsafe { OwnedHandle::from_raw_handle(job_raw) };
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let ok_limits = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    };
    let assigned = ok_limits != 0
        && unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } != 0;
    if assigned {
        Ok((child, Some(Arc::new(WindowsJobGuard(job)))))
    } else {
        Ok((child, None))
    }
}

#[cfg(windows)]
fn terminate_process_group(handle: RunningHandle) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::TerminateJobObject;
    if let Some(guard) = handle.handle {
        // SAFETY: valid Job Object handle owned by WindowsJobGuard.
        unsafe {
            let _ = TerminateJobObject(guard.0.as_raw_handle(), 1);
        }
    } else {
        terminate_pid_fallback(handle.pid);
    }
}

#[cfg(windows)]
fn terminate_pid_fallback(pid: u32) {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_msdial_55_stdout_without_regressing_on_reading_data() {
        let log = "\
Loading analysis files..\n\
Start processing..\n\
Peak picking started\n\
Reading data...\n\
1 / 25\n\
Deconvolution started\n\
Annotation started\n\
Reading data...\n";
        let (phase, _) = parse_msdial_log_phase(log).expect("phase");
        assert_eq!(phase, "annotation");
    }

    #[test]
    fn cleanup_stage_dir_only_removes_mobilesci_stage_children() {
        let root = std::env::temp_dir().join(format!("orx-stage-test-{}", uuid::Uuid::new_v4()));
        let stage = root.join(".mobilesci-stage/run_1");
        let keep = root.join("raw_data");
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::create_dir_all(&keep).unwrap();
        std::fs::write(stage.join("S01.mzML"), b"link").unwrap();
        std::fs::write(keep.join("S01.mzML"), b"keep").unwrap();

        cleanup_stage_dir_if_valid(&keep);
        assert!(keep.is_dir(), "must never touch non-stage directories");

        cleanup_stage_dir_if_valid(&stage);
        assert!(!stage.exists());
        assert!(!root.join(".mobilesci-stage").exists());
        assert!(keep.join("S01.mzML").is_file());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn poll_progress_snapshot_preserves_exporting_feature_counts() {
        let root = std::env::temp_dir().join(format!("orx-poll-test-{}", uuid::Uuid::new_v4()));
        let run_dir = root.join("msdial/msdial_neg");
        std::fs::create_dir_all(&run_dir).unwrap();
        let manifest_path = run_dir.join("processing_manifest.json");
        let log_path = root.join("job.log");
        let started_ms = now_ms() - 5_000;
        let payload = json!({
            "status": "running",
            "message": "已校验并读取 70000/121686 个对齐特征。",
            "tool_progress": {
                "phase": "exporting",
                "stage": "导出并核验标准结果",
                "message": "已校验并读取 70000/121686 个对齐特征。"
            }
        });
        std::fs::write(&manifest_path, serde_json::to_vec(&payload).unwrap()).unwrap();

        let (phase, _current, message) =
            poll_progress_snapshot("run_msdial_annotation", &root, &log_path, started_ms)
                .expect("snapshot");
        assert_eq!(phase.as_deref(), Some("exporting"));
        let text = message.expect("message");
        assert!(text.contains("70000/121686"), "got: {text}");
        assert!(text.contains("导出并核验标准结果"), "got: {text}");

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resource_lanes_and_ram_aware_concurrency() {
        assert_eq!(
            lane_for_tool("run_msdial_annotation"),
            ResourceLane::MsdialRam
        );
        assert_eq!(lane_for_tool("convert_raw_data"), ResourceLane::ConvertIo);
        assert_eq!(
            lane_for_tool("prepare_sample_metadata"),
            ResourceLane::Lightweight
        );
        assert_eq!(
            lane_for_tool("run_metabolomics_qc"),
            ResourceLane::Lightweight
        );

        assert_eq!(compute_msdial_max_concurrency(None, None), 1);
        assert_eq!(compute_msdial_max_concurrency(None, Some(16 * GIB)), 1);
        assert_eq!(compute_msdial_max_concurrency(None, Some(30 * GIB)), 1);
        assert_eq!(compute_msdial_max_concurrency(None, Some(48 * GIB)), 1);
        assert_eq!(compute_msdial_max_concurrency(None, Some(56 * GIB)), 2);
        assert_eq!(compute_msdial_max_concurrency(None, Some(64 * GIB)), 2);
        assert_eq!(compute_msdial_max_concurrency(None, Some(80 * GIB)), 3);
        assert_eq!(compute_msdial_max_concurrency(None, Some(256 * GIB)), 4);
        assert_eq!(compute_msdial_max_concurrency(Some("0"), Some(64 * GIB)), 2);
        assert_eq!(
            compute_msdial_max_concurrency(Some("invalid"), Some(32 * GIB)),
            1
        );
        assert_eq!(compute_msdial_max_concurrency(Some("3"), Some(32 * GIB)), 3);

        assert_eq!(parse_positive_concurrency(None, 1), 1);
        assert_eq!(parse_positive_concurrency(Some("0"), 1), 1);
        assert_eq!(parse_positive_concurrency(Some("2"), 1), 2);
    }

    #[test]
    fn startup_reconcile_interrupts_only_running_and_preserves_queued() {
        let dir = std::env::temp_dir().join(format!("orx-queue-store-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open_at(dir.clone()).unwrap();
        let proj = LocalProject {
            id: "p1".into(),
            name: "Meta".into(),
            slug: "p1".into(),
            github_owner: String::new(),
            github_repo: String::new(),
            github_sync_enabled: false,
            baseline_branch: "main".into(),
            repo_path: dir.to_string_lossy().into_owned(),
            run_command: None,
            paper_id: None,
            created_at: 1,
            updated_at: 1,
        };
        store.create_local_project(&proj).unwrap();
        let now = now_ms();
        let make_job = |id: &str, status: &str, created_at: i64| LocalJobRecord {
            id: id.to_string(),
            project_id: proj.id.clone(),
            owner_user_id: None,
            kind: "metabolomics".to_string(),
            tool_name: "run_msdial_annotation".to_string(),
            arguments_json: "{}".to_string(),
            status: status.to_string(),
            phase: Some(status.to_string()),
            current_item: None,
            progress_percent: None,
            message: None,
            pid: None,
            log_path: None,
            result_json: None,
            error_text: None,
            created_at,
            started_at: (status == "running").then_some(created_at),
            updated_at: created_at,
            finished_at: None,
        };
        store
            .insert_local_job(&make_job("j_run", "running", now - 300))
            .unwrap();
        store
            .insert_local_job(&make_job("j_q2", "queued", now - 100))
            .unwrap();
        store
            .insert_local_job(&make_job("j_q1", "queued", now - 200))
            .unwrap();

        let interrupted = store.mark_orphaned_local_jobs_interrupted().unwrap();
        assert_eq!(interrupted, 1);
        assert_eq!(
            store.get_local_job("j_run").unwrap().unwrap().status,
            "interrupted"
        );

        let queued = store.list_queued_local_jobs().unwrap();
        let ids: Vec<_> = queued.iter().map(|j| j.id.as_str()).collect();
        assert_eq!(ids, vec!["j_q1", "j_q2"]);

        let _ = std::fs::remove_dir_all(dir);
    }
}
