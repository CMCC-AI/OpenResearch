use std::collections::HashSet;

use rusqlite::{params, OptionalExtension};

use super::super::{now_ms, Store, StoredRun, CHAT_TURN_LEASE_TTL_MS};
use super::*;
use crate::error::{anyhow, Result};

impl Store {
    pub fn research_retry_task(&self, id: &str, task_id: &str) -> Result<()> {
        self.research_update(id, |study| {
            study.ensure_active()?;
            let version = study.plan()?.version;
            let task = study.task(task_id)?;
            if task.state == "completed" {
                return Err(anyhow!(
                    "任务已通过验收，无需重试；如需重做请在计划中设置 forceRerun"
                ));
            }
            if task.state == "pending" && task.session_id.is_none() {
                return Ok(());
            }
            if task.state == "running" {
                let finished = if let Some(sid) = task.session_id.as_deref() {
                    !self.chat_turn_leased(sid)?
                        && self
                            .conn
                            .query_row(
                                "SELECT EXISTS(SELECT 1 FROM chat_spawns WHERE session_id=?1 AND (state='done' OR finished_at IS NOT NULL))",
                                [sid],
                                |r| r.get::<_, bool>(0),
                            )?
                } else {
                    false
                };
                if !finished {
                    return Err(anyhow!("专家会话仍在执行中，请等待其结束后再重试"));
                }
            }
            let runs = task.run_ids.iter().map(|run_id| {
                self.get_run(run_id)?.ok_or_else(|| anyhow!("研究 {id} 的 Run 记录缺失: {run_id}"))
            }).collect::<Result<Vec<_>>>()?;
            if runs.iter().any(|run| !crate::local::is_terminal(&run.status)) {
                return Err(anyhow!("仍有运行中的实验，请先等待或取消"));
            }
            let has_succeeded_run = task.spec.role == "as-experiment-operator"
                && !runs.is_empty() && runs.iter().all(|run| run.status == "done");
            if !has_succeeded_run {
                if let Ok(old_s) = task.run_gate_scope() {
                    let old_hash = digest(old_s.as_bytes());
                    for d in &mut study.decisions {
                        if d.version == version
                            && matches!(d.gate.as_str(), "G2" | "G3")
                            && d.scope_hash == old_hash
                            && d.status != "superseded"
                        {
                            d.status = "superseded".into();
                        }
                    }
                }
            }
            let task = study.task_mut(task_id)?;
            if let Some(old_session) = task.session_id.take() {
                task.previous_sessions.push(old_session);
            }
            if !has_succeeded_run {
                if !task.run_ids.is_empty() {
                    task.previous_run_ids.append(&mut task.run_ids);
                }
                if task.spec.role == "as-experiment-operator" {
                    task.run_contract = None;
                }
            }
            task.attempts += 1;
            task.pending_nudge = None;
            task.pending_nudge_turn_id = None;
            task.state = "pending".into();
            task.summary = None;
            Ok(())
        })
    }
    /// 实验节点挂接引擎提交的运行：仅接受待提交状态的任务；重复挂接同一 Run 幂等跳过。
    pub fn research_attach_experiment_run(
        &self,
        study_id: &str,
        task_id: &str,
        run_id: &str,
    ) -> Result<()> {
        self.research_update(study_id, |study| {
            study.ensure_active()?;
            let task = study.task_mut(task_id)?;
            if task.spec.kind != "experiment" {
                return Err(anyhow!("只有实验节点可以挂接引擎提交的运行"));
            }
            if task.state != "pending" {
                return Err(anyhow!("实验节点不在待提交状态"));
            }
            // reserve 阶段已登记 run_id 时（提交检查先行写入），仍要完成状态迁移。
            if !task.run_ids.iter().any(|id| id == run_id) {
                task.run_ids.push(run_id.into());
                task.attempts += 1;
            }
            task.state = "running".into();
            task.summary = Some(format!(
                "运行已提交（Run: {run_id}），等待结束后按产物验收。"
            ));
            Ok(())
        })
    }
    /// 实验节点的运行终态验收：全部 Run 到达终态后按声明产物收束（幂等，reconcile 周期调用）。
    /// 运行成功但产物缺失/为空按失败处理，等待研究负责人重试；失败不伪装为下游可用。
    pub fn research_reconcile_experiment_tasks(&self, study_id: &str) -> Result<()> {
        let study = self.research_study(study_id)?;
        if study.status != "active" {
            return Ok(());
        }
        let pending: Vec<(String, Vec<String>)> = study
            .plan()
            .ok()
            .map(|plan| {
                plan.tasks
                    .iter()
                    .filter(|t| t.spec.kind == "experiment" && t.state == "running")
                    .map(|t| (t.spec.id.clone(), t.run_ids.clone()))
                    .collect()
            })
            .unwrap_or_default();
        for (task_id, run_ids) in pending {
            if run_ids.is_empty() {
                continue;
            }
            let mut runs = Vec::new();
            for run_id in &run_ids {
                let Some(run) = self.get_run(run_id)? else {
                    continue;
                };
                runs.push(run);
            }
            if runs.len() != run_ids.len() {
                continue;
            }
            if runs.iter().any(|r| !crate::local::is_terminal(&r.status)) {
                continue;
            }
            let all_done = runs.iter().all(|r| r.status == "done");
            let failed_runs = runs
                .iter()
                .filter(|r| r.status != "done")
                .map(|r| format!("{}({})", r.id, r.status))
                .collect::<Vec<_>>()
                .join("、");
            self.research_update(study_id, |study| {
                study.ensure_active()?;
                let root = self.research_root(study)?;
                let task = study.task_mut(&task_id)?;
                if task.state != "running" || task.spec.kind != "experiment" {
                    return Ok(());
                }
                // 状态收束后立刻在同一事务里推进分流与人工就绪：事务外的读改写
                // 会覆盖并发写者的更新，必须留在 research_update 保护模式内。
                if !all_done {
                    task.state = "failed".into();
                    task.summary = Some(format!(
                        "实验运行失败或被取消：{failed_runs}。可 `orx research retry {}` 重跑。",
                        task_id
                    ));
                } else {
                    let mut missing = Vec::new();
                    let mut artifacts = Vec::new();
                    for path in &task.spec.outputs {
                        match inspect_artifact(&root, path) {
                            Ok(artifact) if artifact.bytes > 0 => artifacts.push(artifact),
                            _ => missing.push(path.clone()),
                        }
                    }
                    if missing.is_empty() {
                        task.artifacts = artifacts;
                        task.state = "completed".into();
                        task.summary = Some(format!(
                            "实验运行完成，产物已按 SHA-256 验收（{}）。",
                            task.artifacts.len()
                        ));
                    } else {
                        task.state = "failed".into();
                        task.summary = Some(format!(
                            "运行成功但声明产物缺失或为空：{}。请检查实验命令是否写出这些文件，然后 `orx research retry {}` 重跑。",
                            missing.join("、"),
                            task_id
                        ));
                    }
                }
                study.resolve_routes()?;
                study.resolve_human_tasks();
                Ok(())
            })?;
        }
        Ok(())
    }
    /// 人工任务提交：用户的文本直接写入声明产物并完成验收，不经专家会话、
    /// 不叠加第二套批准；提交后立即推进分流与下游就绪判定。
    pub fn research_submit_human(&self, id: &str, task_id: &str, content: String) -> Result<()> {
        self.research_update(id, |study| {
            study.ensure_active()?;
            let root = self.research_root(study)?;
            let task = study.task(task_id)?;
            if task.spec.kind != "human" {
                return Err(anyhow!("只有人工任务可以由用户提交产出"));
            }
            if task.state != TASK_AWAITING {
                return Err(anyhow!(
                    "人工任务尚未进入等待提交状态：前置任务完成后才能提交"
                ));
            }
            if content.trim().is_empty() {
                return Err(anyhow!("提交内容不能为空"));
            }
            if content.len() > 24000 {
                return Err(anyhow!("提交内容不能超过 24000 字"));
            }
            let path = task.spec.outputs[0].clone();
            let full = root.join(&path);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&full, content.as_bytes())?;
            let artifact = inspect_artifact(&root, &path)?;
            let task = study.task_mut(task_id)?;
            task.artifacts = vec![artifact];
            task.state = "completed".into();
            let excerpt: String = content.chars().take(160).collect();
            task.summary = Some(format!("你已提交产出。内容摘录：{excerpt}"));
            study.resolve_routes()?;
            study.resolve_human_tasks();
            Ok(())
        })?;
        crate::commands::research_dispatch::auto_dispatch_sync(self, id)?;
        Ok(())
    }

    /// 用户撤回/修改一个已完成的人工任务：验收作废，下游回到待执行。
    pub fn research_reopen_human_task(&self, id: &str, task_id: &str) -> Result<()> {
        self.research_reopen_human_tasks(
            id,
            &[task_id.to_owned()],
            "已撤回该步验收，请重新提交产物。",
        )
    }

    /// 批量重开人工任务；产物被外部改动时由 reconcile 调用，用户主动修改时由界面调用。
    pub fn research_reopen_human_tasks(
        &self,
        id: &str,
        task_ids: &[String],
        summary: &str,
    ) -> Result<()> {
        let summary = summary.to_owned();
        self.research_update(id, |study| {
            study.ensure_active()?;
            // 已确认交付绑定的是封存归档：直接重做会作废整条链路与确认状态，
            // 与自动对账「已批准只提示、不动批准」的语义不一致；修订走计划新版本。
            if study.delivery_approved() {
                return Err(anyhow!(
                    "交付已确认，不能直接修改这一步；请在主对话让研究负责人重做这一步及其后续任务"
                ));
            }
            let (seeds, descendants) = human_reopen_sets(study, task_ids)?;
            if seeds.is_empty() {
                // 幂等：已经 awaiting 的任务不重复处理；非 human/未完成的任务报错。
                let plan = study.plan()?;
                for task_id in task_ids {
                    let task = plan
                        .tasks
                        .iter()
                        .find(|task| task.spec.id == *task_id)
                        .ok_or_else(|| anyhow!("任务不存在: {task_id}"))?;
                    if task.spec.kind != "human" {
                        return Err(anyhow!("只有人工任务可以修改"));
                    }
                    if task.state != TASK_AWAITING {
                        return Err(anyhow!("人工任务尚未完成，无需修改"));
                    }
                }
                return Ok(());
            }
            reset_human_descendants(study, &descendants)?;
            let mut gates = Vec::new();
            for seed in &seeds {
                let task = study.task_mut(seed)?;
                if let Some(old_session) = task.session_id.take() {
                    task.previous_sessions.push(old_session);
                }
                task.artifacts.clear();
                task.output_baseline = None;
                task.pending_nudge = None;
                task.pending_nudge_turn_id = None;
                task.verdict = None;
                task.rework_feedback = None;
                task.summary = Some(summary.clone());
                task.state = TASK_AWAITING.into();
                if task.spec.requires_approval {
                    gates.push(Study::task_gate_id(seed));
                }
            }
            for gate in gates {
                study.supersede_gate(&gate)?;
            }
            let delivery = crate::local::research::delivery_gate(study.workflow_mode()).to_string();
            study.supersede_gate(&delivery)?;
            study.delivery_error = None;
            study.delivery_notice = None;
            study.delivery_notice_source = None;
            study.resolve_routes()?;
            study.resolve_human_tasks();
            Ok(())
        })?;
        crate::commands::research_dispatch::auto_dispatch_sync(self, id)?;
        Ok(())
    }

    /// 对账：completed human task 的产物必须与验收哈希一致。
    /// 未批准交付时验收作废并重开；已批准交付时只提示，不动批准。
    pub fn research_reconcile_human_artifacts(&self, id: &str) -> Result<()> {
        let study = self.research_study(id)?;
        if study.status != "active" {
            return Ok(());
        }
        let Ok(plan) = study.plan() else {
            return Ok(());
        };
        let root = self.research_root(&study)?;
        let mut changed: Vec<(String, String)> = Vec::new();
        for task in plan
            .tasks
            .iter()
            .filter(|task| task.spec.kind == "human" && task.state == "completed")
        {
            for artifact in &task.artifacts {
                match inspect_artifact(&root, &artifact.path) {
                    Ok(current) if current.sha256 == artifact.sha256 => {}
                    Ok(_) => changed.push((task.spec.id.clone(), artifact.path.clone())),
                    // 读取失败但文件仍在（占用、权限等瞬态错误）不能证明产物被改：
                    // 本轮跳过、保住验收，下一轮对账再查；文件确实消失才视为被改动。
                    Err(_) if root.join(&artifact.path).is_file() => {}
                    Err(_) => changed.push((task.spec.id.clone(), artifact.path.clone())),
                }
            }
        }
        if changed.is_empty() {
            // 只清除人工产物对账自己的提示；交付包校验写入的提示由包校验成功后清除。
            if study.delivery_notice.is_some()
                && study.delivery_notice_source.as_deref() != Some("package")
            {
                self.research_update(id, |study| {
                    study.delivery_notice = None;
                    study.delivery_notice_source = None;
                    Ok(())
                })?;
            }
            return Ok(());
        }
        let mut seen_paths = HashSet::new();
        let paths: Vec<String> = changed
            .iter()
            .map(|(_, path)| path.clone())
            .filter(|path| seen_paths.insert(path.clone()))
            .collect();
        if study.delivery_approved() {
            let notice = format!(
                "工作区文件在交付确认后有改动：{}。已确认版本不受影响；如需交付新版本，请修改对应步骤后重新确认。",
                paths.join("、")
            );
            // 交付包校验写入的提示由包校验自己清除：这里覆盖会让两条提示每轮互换。
            if study.delivery_notice_source.as_deref() != Some("package")
                && (study.delivery_notice.as_deref() != Some(notice.as_str())
                    || study.delivery_error.is_some())
            {
                self.research_update(id, |study| {
                    study.delivery_notice = Some(notice);
                    study.delivery_notice_source = Some("human".into());
                    study.delivery_error = None;
                    Ok(())
                })?;
            }
            return Ok(());
        }
        let mut seen_tasks = HashSet::new();
        let task_ids: Vec<String> = changed
            .iter()
            .map(|(task_id, _)| task_id.clone())
            .filter(|task_id| seen_tasks.insert(task_id.clone()))
            .collect();
        // 下游正在运行时先不动，下一轮对账再重开；避免打断专家/实验。
        let (_, descendants) = human_reopen_sets(&study, &task_ids)?;
        if descendants.iter().any(|task_id| {
            study
                .task(task_id)
                .is_ok_and(|task| task.state == "running")
        }) {
            let error = format!(
                "人工产物已变化（{}），但有下游任务正在运行；结束后会自动退回待提交。",
                paths.join("、")
            );
            if study.delivery_error.as_deref() != Some(error.as_str()) {
                self.research_update(id, |study| {
                    study.delivery_error = Some(error);
                    Ok(())
                })?;
            }
            return Ok(());
        }
        self.research_reopen_human_tasks(
            id,
            &task_ids,
            "产物在验收后被改动，原验收作废，请重新提交。",
        )
    }

    pub fn research_session_has_active_runs(&self, session: &str) -> Result<bool> {
        let Some((study_id, task_id, version)) = self
            .conn
            .query_row(
                "SELECT study_id,task_id,version FROM research_sessions WHERE session_id=?1",
                [session],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, u32>(2)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(false);
        };
        let study = self.research_study(&study_id)?;
        if study.status != "active" {
            return Ok(false);
        }
        if study.plan()?.version != version {
            return Ok(false);
        }
        let task = study.task(&task_id)?;
        if task.session_id.as_deref() != Some(session) {
            return Ok(false);
        }
        for run_id in &task.run_ids {
            let run = self
                .get_run(run_id)?
                .ok_or_else(|| anyhow!("研究 {study_id} 的 Run 记录缺失: {run_id}"))?;
            if !crate::local::is_terminal(&run.status) {
                return Ok(true);
            }
            if run.status != "cancelled"
                && self.get_chat_session(session)?.is_some()
                && self.conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM chat_run_wakeups WHERE run_id=?1 AND chat_session_id=?2 AND state!='delivered')",
                        params![run_id, session],
                        |r| r.get::<_, bool>(0),
                )?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    /// End scheduling without cancelling experiments or removing research history.
    /// The writer serializes this check with task binding and durable turn admission.
    pub fn research_end(&self, id: &str, version: u32, busy_sessions: &[String]) -> Result<()> {
        self.research_update(id, |study| {
            if study.plans.last().map_or(0, |plan| plan.version) != version {
                return Err(anyhow!("研究计划已变化，请刷新后再结束"));
            }
            if study.status == "stopped" {
                return Ok(());
            }
            if study.status != "paused" {
                study.ensure_active()?;
            }
            if study.plan().is_ok_and(|plan| plan.tasks.iter().any(|task| task.state == "running")) {
                return Err(anyhow!("仍有执行中或待验收的专家任务，请先完成或停止任务"));
            }
            if self.research_runs(study)?.iter().any(|run| !crate::local::is_terminal(&run.status)) {
                return Err(anyhow!("仍有未结束的实验，请先等待或取消实验"));
            }
            let mut statement = self.conn.prepare(&format!("{RESEARCH_MEMBERS_CTE} SELECT id FROM members"))?;
            let sessions = statement.query_map(params![study.id, study.session_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for session in sessions {
                let pending: bool = self.conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM chat_turn_leases WHERE chat_session_id=?1 AND heartbeat_at>=?2)
                     OR EXISTS(SELECT 1 FROM chat_queued_messages WHERE session_id=?1)
                     OR EXISTS(SELECT 1 FROM chat_spawns WHERE session_id=?1 AND state!='done')
                     OR EXISTS(SELECT 1 FROM chat_steering_requests WHERE session_id=?1 AND state='registered')",
                    params![session, now_ms() - CHAT_TURN_LEASE_TTL_MS],
                    |row| row.get(0),
                )?;
                if pending || busy_sessions.contains(&session) {
                    return Err(anyhow!("研究会话仍在处理或等待发送，请先停止回复或处理队列后再结束"));
                }
            }
            study.status = "stopped".into();
            Ok(())
        })
    }

    /// Pause an active study: block auto-dispatch and soft-return running expert
    /// tasks to pending without consuming attempts; running experiments keep
    /// running. Returns the bound expert sessions so the caller can interrupt
    /// them after the state flip — their settlement then retires silently.
    pub fn research_pause(&self, id: &str, version: u32) -> Result<Vec<String>> {
        let mut sessions = Vec::new();
        self.research_update(id, |study| {
            if study.plans.last().map_or(0, |plan| plan.version) != version {
                return Err(anyhow!("研究计划已变化，请刷新后再操作"));
            }
            if study.status == "paused" {
                return Ok(());
            }
            study.ensure_active()?;
            let plan = study.plan_mut()?;
            for task in plan.tasks.iter_mut() {
                if task.state == "running" {
                    if let Some(session) = task.session_id.take() {
                        sessions.push(session);
                    }
                    task.state = "pending".into();
                    task.pending_nudge = None;
                    task.pending_nudge_turn_id = None;
                }
            }
            study.status = "paused".into();
            Ok(())
        })?;
        Ok(sessions)
    }

    /// Resume a paused study; dispatching is left to the caller or the
    /// background reconcile, which picks the study back up once it is active.
    pub fn research_resume(&self, id: &str, version: u32) -> Result<()> {
        self.research_update(id, |study| {
            if study.plans.last().map_or(0, |plan| plan.version) != version {
                return Err(anyhow!("研究计划已变化，请刷新后再操作"));
            }
            if study.status == "active" {
                return Ok(());
            }
            if study.status != "paused" {
                return Err(anyhow!("研究已停止，无法继续"));
            }
            study.status = "active".into();
            Ok(())
        })
    }

    pub fn research_active_studies(&self) -> Result<Vec<Study>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT document FROM research_studies WHERE {ACTIVE_STUDY_FILTER}"
        ))?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut studies = Vec::new();
        for row in rows {
            if let Ok(study) = serde_json::from_str::<Study>(&row?) {
                if study.status == "active" {
                    studies.push(study);
                }
            }
        }
        Ok(studies)
    }
    /// 项目内已通过交付确认的研究，按更新时间倒序，供项目研究成果页列举。
    pub fn research_delivered_studies(&self, project_id: &str) -> Result<Vec<Study>> {
        let mut stmt = self
            .conn
            .prepare("SELECT document FROM research_studies WHERE project_id=?1")?;
        let rows = stmt.query_map([project_id], |r| r.get::<_, String>(0))?;
        let mut studies = Vec::new();
        for row in rows {
            if let Ok(study) = serde_json::from_str::<Study>(&row?) {
                if study.delivery_approved() {
                    studies.push(study);
                }
            }
        }
        // updated_at 只存在于文档 JSON 内，不是表列，须在反序列化后排序。
        studies.sort_by_key(|study| std::cmp::Reverse(study.updated_at));
        Ok(studies)
    }
    pub fn research_requires_gate(&self, experiment: &str, session: Option<&str>) -> Result<bool> {
        let bound: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM research_experiments WHERE experiment_id=?1)",
            [experiment],
            |r| r.get(0),
        )?;
        if bound
            || session
                .map(|s| self.research_for_session(s))
                .transpose()?
                .flatten()
                .is_some()
        {
            return Ok(true);
        }
        let creator = self
            .get_local_experiment(experiment)?
            .and_then(|e| e.chat_session_id);
        Ok(creator
            .map(|s| self.research_for_session(&s))
            .transpose()?
            .flatten()
            .is_some())
    }
    pub fn research_check_run(
        &self,
        experiment: &str,
        session: Option<&str>,
        contract: &RunContract,
        reserve: Option<&str>,
    ) -> Result<()> {
        let binding: Option<(String, String, u32)> = self
            .conn
            .query_row(
                "SELECT study_id,task_id,version FROM research_experiments WHERE experiment_id=?1",
                [experiment],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let session_study = session
            .map(|s| self.research_for_session(s))
            .transpose()?
            .flatten();
        let Some((id, task_id, version)) = binding else {
            let exp = self.get_local_experiment(experiment)?;
            let created_in_study = exp
                .and_then(|e| e.chat_session_id)
                .map(|s| self.research_for_session(&s))
                .transpose()?
                .flatten()
                .is_some();
            if session_study.is_some() || created_in_study {
                return Err(anyhow!("专家团实验必须先 prepare-run 并通过 G2/G3"));
            }
            return Ok(());
        };
        let mut study = self.research_study(&id)?;
        study.ready(&task_id)?;
        if study.plan()?.version != version {
            return Err(anyhow!("运行批准已过期"));
        }
        if session_study.as_ref().is_some_and(|s| s.id != id) {
            return Err(anyhow!("运行不属于当前研究"));
        }
        let task = study.task_mut(&task_id)?;
        if task.run_contract.as_ref() != Some(contract) {
            return Err(anyhow!("代码、命令或资源已变化，请修订计划并重新批准"));
        }
        if session.is_none() {
            // 引擎自动提交发生在挂接之前：任务仍处于待提交状态，无专家会话。
            if task.state != "pending" {
                return Err(anyhow!("运行批准已消费或任务状态已变化，请检查研究状态"));
            }
        } else if task.state != "running" || task.session_id.as_deref() != session {
            return Err(anyhow!("请由获批任务的执行专家启动运行"));
        }
        if !task.run_ids.is_empty() {
            return Err(anyhow!(
                "该任务已提交运行，请检查已记录 Run；重试需要新计划"
            ));
        }
        if let Some(run_id) = reserve {
            task.run_ids.push(run_id.into());
            if let Some(sid) = session {
                if self
                    .get_run(run_id)?
                    .is_none_or(|r| !crate::local::is_terminal(&r.status))
                {
                    let _ = self.register_run_wakeup(run_id, sid);
                }
            }
            self.research_save(&study)?;
        }
        Ok(())
    }
    pub fn research_finish(
        &self,
        id: &str,
        task_id: &str,
        success: bool,
        summary: String,
    ) -> Result<()> {
        self.research_finish_checked(id, task_id, success, summary, false)
    }

    pub(crate) fn research_auto_finish(
        &self,
        id: &str,
        task_id: &str,
        summary: String,
    ) -> Result<()> {
        self.research_finish_checked(id, task_id, true, summary, true)
    }

    fn research_finish_checked(
        &self,
        id: &str,
        task_id: &str,
        success: bool,
        summary: String,
        automatic: bool,
    ) -> Result<()> {
        self.research_update(id, |study| {
            study.ensure_active()?;
            if study.task(task_id)?.spec.kind == "human" {
                return Err(anyhow!("人工任务由用户在任务卡提交，不能通过 finish 验收"));
            }
            let root = self.research_root(study)?;
            let judged_route = {
                let task = study.task_mut(task_id)?;
                if task.state != "running" || task.session_id.is_none() {
                    return Err(anyhow!("仅能验收已经派发的任务"));
                }
                task.spec.route.as_ref().is_some_and(|route| route.is_agent_judged())
            };
            if summary.trim().is_empty() {
                return Err(anyhow!("需要验收摘要或失败原因"));
            }
            if judged_route {
                return study.finish_judged_route(task_id, success, &summary, &root, automatic);
            }
            let task = study.task_mut(task_id)?;
            let runs = task
                .run_ids
                .iter()
                .map(|id| self.get_run(id)?.ok_or_else(|| anyhow!("Run 不存在")))
                .collect::<Result<Vec<_>>>()?;
            if runs.iter().any(|r| !crate::local::is_terminal(&r.status)) {
                return Err(anyhow!("仍有运行中的实验，请先等待或取消"));
            }
            if success {
                if task.spec.role == "as-experiment-operator" && runs.is_empty() {
                    return Err(anyhow!("实验任务尚无真实 Run"));
                }
                task.artifacts = task
                    .spec
                    .outputs
                    .iter()
                    .map(|path| {
                        let artifact = inspect_artifact(&root, path)?;
                        if artifact.bytes == 0 {
                            return Err(anyhow!("产物为空: {path}"));
                        }
                        let sha256 = &artifact.sha256;
                        if automatic && task.output_baseline.as_ref().is_none_or(|baseline| {
                            baseline.iter().any(|old| old.path == *path && old.sha256 == *sha256)
                        }) {
                            return Err(anyhow!("产物尚未登记为本轮结果: {path}；请核查后执行 orx research finish 显式登记"));
                        }
                        Ok(artifact)
                    })
                    .collect::<Result<Vec<_>>>()?;
            }
            task.pending_nudge = None;
            task.pending_nudge_turn_id = None;
            task.rework_feedback = None;
            task.state = if success { "completed" } else { "failed" }.into();
            task.summary = Some(summary);
            task.verdict = None;
            if success && task.spec.gate_downstream && !task.spec.outputs.is_empty() {
                let sidecar = verdict_path_for(&task.spec.outputs[0]);
                let (canonical, mut source) = files::open_artifact(&root, &sidecar)?;
                let sha256 = source.hash()?;
                let bytes = std::fs::read(&canonical)?;
                task.verdict = Some(parse_verdict(&sidecar, sha256, &bytes)?);
            }
            if !success {
                // 失败也是失败分流谓词的触发条件：验收落定后立即求值分流节点。
                study.resolve_routes()?;
                study.resolve_human_tasks();
                return Ok(());
            }
            // 先汇总本轮验收结果，结束任务的可变借用后再执行编排动作。
            let verdict = task.verdict.clone();
            let (requires_approval, count, max) =
                (task.spec.requires_approval, task.rework_count, task.spec.max_rework);
            if requires_approval {
                let scope = study.task_gate_scope(task_id)?;
                study.request_gate(&Study::task_gate_id(task_id), scope)?;
            }
            let blocked = verdict.as_ref().is_some_and(|v| v.status == "blocked");
            if !blocked {
                study.resolve_routes()?;
                study.resolve_human_tasks();
                return Ok(());
            }
            if max > 0 && count < max {
                let reasons = verdict.map(|v| v.reasons).unwrap_or_default();
                rework_upstream_tasks(study, task_id, &reasons)?;
                study.resolve_routes()?;
                study.resolve_human_tasks();
                return Ok(());
            }
            let note = if max > 0 {
                format!("返工上限（{max} 轮）已用完，结论仍为阻塞：请在主对话让研究负责人重做相关任务后重新审阅。")
            } else {
                "结论为阻塞：下游任务已暂停，请在主对话让研究负责人重做相关任务后重新审阅。".to_string()
            };
            let task = study.task_mut(task_id)?;
            if let Some(text) = task.summary.as_mut() {
                if !text.contains(&note) {
                    text.push('\n');
                    text.push_str(&note);
                }
            }
            study.resolve_routes()?;
            study.resolve_human_tasks();
            Ok(())
        })
    }
    #[cfg(test)]
    pub fn research_package_scope(&self, study: &Study) -> Result<String> {
        let plan = study.plan()?;
        if plan
            .tasks
            .iter()
            .any(|t| !matches!(t.state.as_str(), "completed" | "skipped"))
        {
            return Err(anyhow!("全部计划任务必须通过验收后才能申请交付确认"));
        }
        let evidence = self.research_evidence(study)?;
        let evidence_digest = evidence.digest()?;
        for claim in &evidence.claims {
            self.research_validate_material_claim(study, claim)?;
        }
        if !evidence.changes.is_empty() || study.metric_citation_revision.is_some() {
            claims::require_review_roles(plan.tasks.iter().map(|task| task.spec.role.as_str()))?;
        }
        for task in &plan.tasks {
            if matches!(
                task.spec.role.as_str(),
                "as-independent-reviewer" | "as-quality-citation-auditor"
            ) && task.evidence_digest.as_deref() != Some(&evidence_digest)
            {
                return Err(anyhow!(
                    "审查之后结论发生了变化，请重做受影响的任务并重新审查"
                ));
            }
        }
        let root = self.research_root(study)?;
        for artifact in plan.tasks.iter().flat_map(|t| &t.artifacts) {
            if inspect_artifact(&root, &artifact.path)?.sha256 != artifact.sha256 {
                return Err(anyhow!("产物变化，需要重新审查: {}", artifact.path));
            }
        }
        // Delivery cites the current task attempts and every explicit claim
        // reference. Past plans/attempts remain in research_runs for lifecycle
        // protection and accounting; their uncited logs are not deliverables.
        let delivery_ids: HashSet<&str> = plan
            .tasks
            .iter()
            .flat_map(|task| task.run_ids.iter().map(String::as_str))
            .chain(
                evidence
                    .claims
                    .iter()
                    .filter_map(|claim| claim.input.run_id.as_deref()),
            )
            .collect();
        let runs = self.research_runs(study)?;
        if runs
            .iter()
            .any(|run| !crate::local::is_terminal(&run.status))
        {
            return Err(anyhow!("仍有未结束的运行"));
        }
        let mut provenance = Vec::new();
        for run in runs
            .into_iter()
            .filter(|run| delivery_ids.contains(run.id.as_str()))
        {
            let mut log = files::FileSource::open(&self.research_log_path(&run.id)?, "实验日志")?;
            let log_hash = log.hash()?;
            for claim in &evidence.claims {
                if claim.input.support == "experiment"
                    && claim.input.run_id.as_deref() == Some(&run.id)
                    && claim.log_sha256.as_ref() != Some(&log_hash)
                {
                    return Err(anyhow!("证据日志已变化，需要重新审查"));
                }
            }
            let backend = crate::jobs::BackendDescriptor::parse(&run.backend_json)?;
            provenance.push(serde_json::json!({"id":run.id,"commit":run.commit_sha,"status":run.status,"logHash":log_hash,"sourceHash":backend.source_digest}));
        }
        provenance.sort_by_key(|r| r["id"].as_str().unwrap_or_default().to_string());
        let mut scope = serde_json::json!({"plan":plan,"claims":evidence.claims,"runs":provenance});
        if !evidence.changes.is_empty() {
            scope["claimChanges"] = serde_json::to_value(&evidence.changes)?;
        }
        Ok(serde_json::to_string(&scope)?)
    }
    pub fn research_decide(
        &self,
        id: &str,
        decision: &str,
        hash: &str,
        approved: bool,
        reason: String,
    ) -> Result<()> {
        let initial = self.research_study(id)?;
        let is_delivery = initial
            .decisions
            .iter()
            .find(|d| d.id == decision)
            .is_some_and(|d| {
                d.gate == crate::local::research::delivery_gate(initial.workflow_mode())
            });
        let prepared = if approved && is_delivery {
            Some(self.research_prepare_delivery(&initial)?)
        } else {
            None
        };
        self.research_commit_decision(id, decision, hash, approved, reason, prepared)
    }

    pub(super) fn research_commit_decision(
        &self,
        id: &str,
        decision: &str,
        hash: &str,
        approved: bool,
        reason: String,
        prepared: Option<PreparedDelivery>,
    ) -> Result<()> {
        self.research_update(id, |study| {
            study.ensure_active()?;
            let version = study.plan()?.version;
            let gate = study
                .decisions
                .iter()
                .find(|d| d.id == decision)
                .ok_or_else(|| anyhow!("闸门不存在"))?
                .gate
                .clone();
            if approved && gate == crate::local::research::delivery_gate(study.workflow_mode()) {
                study.require_gate("G1", &study.plan_scope()?)?;
                let prepared = prepared
                    .as_ref()
                    .ok_or_else(|| anyhow!("交付流程已变化，请刷新后确认"))?;
                self.research_apply_delivery(study, prepared)?;
                if digest(prepared.scope.as_bytes()) != hash {
                    return Err(anyhow!("交付内容已变化，请重新申请确认"));
                }
            }
            let d = study
                .decisions
                .iter_mut()
                .find(|d| d.id == decision)
                .ok_or_else(|| anyhow!("闸门不存在"))?;
            if d.version != version || d.scope_hash != hash {
                return Err(anyhow!("批准针对旧版本，请刷新后确认"));
            }
            let target = if approved { "approved" } else { "rejected" };
            if d.status == target {
                return Ok(());
            }
            if d.status != "pending" {
                return Err(anyhow!("决策已经完成"));
            }
            d.status = target.into();
            d.approver = Some("dashboard-user".into());
            d.reason = Some(reason);
            d.decided_at = Some(now_ms());
            Ok(())
        })
    }
    pub fn research_runs(&self, study: &Study) -> Result<Vec<StoredRun>> {
        let ids: HashSet<_> = study
            .plans
            .iter()
            .flat_map(|p| &p.tasks)
            .flat_map(|t| t.run_ids.iter().chain(t.previous_run_ids.iter()))
            .chain(study.claims.iter().filter_map(|c| c.input.run_id.as_ref()))
            .collect();
        ids.into_iter()
            .map(|id| {
                self.get_run(id)?
                    .ok_or_else(|| anyhow!("研究 Run 记录缺失: {id}"))
            })
            .collect()
    }
}
