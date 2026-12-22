use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use crate::error::Result;

use super::{now_ms, Store};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalJobRecord {
    pub id: String,
    pub project_id: String,
    pub owner_user_id: Option<String>,
    pub kind: String,
    pub tool_name: String,
    pub arguments_json: String,
    pub status: String,
    pub phase: Option<String>,
    pub current_item: Option<String>,
    pub progress_percent: Option<f64>,
    pub message: Option<String>,
    pub pid: Option<i64>,
    pub log_path: Option<String>,
    pub result_json: Option<String>,
    pub error_text: Option<String>,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
}

const JOB_COLS: &str = "id, project_id, owner_user_id, kind, tool_name, arguments_json, status, \
                        phase, current_item, progress_percent, message, pid, log_path, \
                        result_json, error_text, created_at, started_at, updated_at, finished_at";

impl LocalJobRecord {
    fn from_row(row: &rusqlite::Row<'_>) -> std::result::Result<Self, rusqlite::Error> {
        Ok(Self {
            id: row.get(0)?,
            project_id: row.get(1)?,
            owner_user_id: row.get(2)?,
            kind: row.get(3)?,
            tool_name: row.get(4)?,
            arguments_json: row.get(5)?,
            status: row.get(6)?,
            phase: row.get(7)?,
            current_item: row.get(8)?,
            progress_percent: row.get(9)?,
            message: row.get(10)?,
            pid: row.get(11)?,
            log_path: row.get(12)?,
            result_json: row.get(13)?,
            error_text: row.get(14)?,
            created_at: row.get(15)?,
            started_at: row.get(16)?,
            updated_at: row.get(17)?,
            finished_at: row.get(18)?,
        })
    }
}

impl Store {
    pub fn insert_local_job(&self, job: &LocalJobRecord) -> Result<()> {
        self.conn.execute(
            &format!(
                "INSERT INTO local_jobs ({JOB_COLS})
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)"
            ),
            params![
                job.id,
                job.project_id,
                job.owner_user_id,
                job.kind,
                job.tool_name,
                job.arguments_json,
                job.status,
                job.phase,
                job.current_item,
                job.progress_percent,
                job.message,
                job.pid,
                job.log_path,
                job.result_json,
                job.error_text,
                job.created_at,
                job.started_at,
                job.updated_at,
                job.finished_at,
            ],
        )?;
        Ok(())
    }

    pub fn set_local_job_pid(&self, id: &str, pid: Option<i64>) -> Result<()> {
        self.conn.execute(
            "UPDATE local_jobs SET pid = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, pid, now_ms()],
        )?;
        Ok(())
    }

    pub fn mark_local_job_running(&self, id: &str, message: Option<&str>) -> Result<bool> {
        let now = now_ms();
        let changed = self.conn.execute(
            "UPDATE local_jobs
             SET status = 'running',
                 phase = 'starting',
                 message = COALESCE(?2, message),
                 started_at = ?3,
                 updated_at = ?3
             WHERE id = ?1 AND status = 'queued'",
            params![id, message, now],
        )?;
        Ok(changed > 0)
    }

    pub fn update_local_job_progress(
        &self,
        id: &str,
        phase: Option<&str>,
        current_item: Option<&str>,
        progress_percent: Option<f64>,
        message: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE local_jobs
             SET phase = COALESCE(?2, phase),
                 current_item = COALESCE(?3, current_item),
                 progress_percent = COALESCE(?4, progress_percent),
                 message = COALESCE(?5, message),
                 updated_at = ?6
             WHERE id = ?1 AND status IN ('queued', 'running')",
            params![id, phase, current_item, progress_percent, message, now_ms()],
        )?;
        Ok(())
    }

    pub fn finish_local_job(
        &self,
        id: &str,
        status: &str,
        phase: Option<&str>,
        message: Option<&str>,
        result_json: Option<&str>,
        error_text: Option<&str>,
    ) -> Result<()> {
        let now = now_ms();
        self.conn.execute(
            "UPDATE local_jobs
             SET status = ?2,
                 phase = COALESCE(?3, phase),
                 message = COALESCE(?4, message),
                 result_json = COALESCE(?5, result_json),
                 error_text = ?6,
                 pid = NULL,
                 updated_at = ?7,
                 finished_at = ?7
             WHERE id = ?1",
            params![id, status, phase, message, result_json, error_text, now],
        )?;
        Ok(())
    }

    pub fn get_local_job(&self, id: &str) -> Result<Option<LocalJobRecord>> {
        Ok(self
            .conn
            .query_row(
                &format!("SELECT {JOB_COLS} FROM local_jobs WHERE id = ?1"),
                [id],
                LocalJobRecord::from_row,
            )
            .optional()?)
    }

    pub fn list_local_jobs_for_project(
        &self,
        project_id: &str,
        limit: usize,
    ) -> Result<Vec<LocalJobRecord>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {JOB_COLS} FROM local_jobs WHERE project_id = ?1 ORDER BY created_at DESC LIMIT ?2"
        ))?;
        let rows = stmt.query_map(params![project_id, limit as i64], LocalJobRecord::from_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_active_local_jobs(&self) -> Result<Vec<LocalJobRecord>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {JOB_COLS} FROM local_jobs WHERE status IN ('queued', 'running') ORDER BY created_at DESC"
        ))?;
        let rows = stmt.query_map([], LocalJobRecord::from_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_queued_local_jobs(&self) -> Result<Vec<LocalJobRecord>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {JOB_COLS} FROM local_jobs WHERE status = 'queued' ORDER BY created_at ASC, id ASC"
        ))?;
        let rows = stmt.query_map([], LocalJobRecord::from_row)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn mark_orphaned_local_jobs_interrupted(&self) -> Result<usize> {
        let now = now_ms();
        // Only jobs that were actually running lost their process on restart.
        // Jobs still in 'queued' never spawned a child process and are resumed in FIFO order.
        let count = self.conn.execute(
            "UPDATE local_jobs
             SET status = 'interrupted',
                 phase = 'interrupted',
                 message = '服务重启导致后台任务中断；已生成的 .mzML 结果保留，可重新发起任务继续处理。',
                 pid = NULL,
                 updated_at = ?1,
                 finished_at = ?1
             WHERE status = 'running'",
            params![now],
        )?;
        Ok(count)
    }
}
