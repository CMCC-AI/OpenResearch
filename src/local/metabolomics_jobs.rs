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
    build_engine_command, load_workbench_state, project_outputs_dir, record_recent_run,
};
use crate::local::model::LocalProject;
use crate::store::local_jobs::LocalJobRecord;
use crate::store::{now_ms, Store};

const MIN_OUTPUT_FREE_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB minimum guard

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
        }
    }

    pub fn reconcile_on_startup(&self) {
        if let Ok(store) = Store::open() {
            let _ = store.mark_orphaned_local_jobs_interrupted();
        }
    }

    pub fn preflight_disk_space(
        project: &LocalProject,
        tool_name: &str,
        ignore_space_warning: bool,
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
            return Err(anyhow!(
                "输出目录所在磁盘剩余空间不足（可用 {avail_gb:.2} GB，建议至少 {req_gb:.2} GB）；请清理空间或将项目建在大容量数据盘上（如确需继续可传 ignoreSpaceWarning=true）。"
            ));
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
        Self::preflight_disk_space(&project, &tool_name, ignore_space_warning)?;

        let job_id = format!("mjob_{}", uuid::Uuid::new_v4().simple());
        let out_dir = project_outputs_dir(&project);
        let logs_dir = out_dir.join("job-logs");
        std::fs::create_dir_all(&logs_dir)?;
        let log_path = logs_dir.join(format!("{job_id}.log"));

        let now = now_ms();
        let record = LocalJobRecord {
            id: job_id.clone(),
            project_id: project.id.clone(),
            owner_user_id,
            kind: "metabolomics".to_string(),
            tool_name: tool_name.clone(),
            arguments_json: serde_json::to_string(&arguments)?,
            status: "running".to_string(),
            phase: Some("starting".to_string()),
            current_item: None,
            progress_percent: None,
            message: Some(format!("已入队启动 {tool_name}")),
            pid: None,
            log_path: Some(log_path.to_string_lossy().into_owned()),
            result_json: None,
            error_text: None,
            created_at: now,
            started_at: Some(now),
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
        let manager = self.clone();
        let proj_clone = project.clone();
        let chat_clone = chat.clone();
        let job_id_clone = job_id.clone();

        let join = tokio::task::spawn_blocking(move || -> Result<Value> {
            let state = load_workbench_state(&proj_clone).unwrap_or_default();
            let mut cmd = build_engine_command(
                Some(&proj_clone),
                Some(&state),
                &[
                    "run-tool".to_string(),
                    "--tool".to_string(),
                    tool_name.clone(),
                    "--args-json".to_string(),
                    args_json,
                ],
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
                            poll_progress_snapshot(&out_root, &log_path, started_ms)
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

            let raw_output = std::fs::read_to_string(&log_path).unwrap_or_default();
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
                return Err(anyhow!(
                    "任务执行失败（退出码 {:?}）：{}",
                    exit_status.code(),
                    tail.trim()
                ));
            }
            extract_last_json_object(&raw_output)
                .ok_or_else(|| anyhow!("任务退出成功但未解析到 JSON 结果输出"))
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
                    .or_else(|| Some("执行完成".to_string()));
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
                let msg = format!("后台任务线程异常：{join_err}");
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
            terminate_process_group(handle);
        } else if let Some(pid) = job.pid.and_then(|p| u32::try_from(p).ok()) {
            terminate_pid_fallback(pid);
        }
        store.finish_local_job(
            job_id,
            "cancelled",
            Some("cancelled"),
            Some("用户已取消任务并终止子进程树"),
            None,
            None,
        )?;
        let updated = store
            .get_local_job(job_id)?
            .ok_or_else(|| anyhow!("任务不存在：{job_id}"))?;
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

fn poll_progress_snapshot(
    outputs_root: &Path,
    log_path: &Path,
    started_ms: i64,
) -> Option<(Option<String>, Option<String>, Option<String>)> {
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
                    ms >= started_ms - 5_000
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
                    let phase = tp
                        .and_then(|v| v.get("phase"))
                        .and_then(Value::as_str)
                        .or_else(|| val.get("phase").and_then(Value::as_str))
                        .map(str::to_string);
                    let current = tp
                        .and_then(|v| v.get("current_file"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let stage = tp
                        .and_then(|v| v.get("stage"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| {
                            val.get("message")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        });
                    return Some((phase, current, stage));
                }
            }
        }
    }
    if let Ok(raw) = std::fs::read_to_string(log_path) {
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
    if ok_limits != 0 {
        let _ = unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) };
    }
    Ok((child, Some(Arc::new(WindowsJobGuard(job)))))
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
