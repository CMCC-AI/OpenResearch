use std::path::{Path, PathBuf};

use rusqlite::{params, OptionalExtension};

use super::super::{now_ms, Store, StoredChatMessage};
use super::*;
use crate::error::{anyhow, Result};

impl Store {
    pub fn research_study(&self, id: &str) -> Result<Study> {
        let text: String = self
            .conn
            .query_row(
                "SELECT document FROM research_studies WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| anyhow!("研究不存在: {id}"))?;
        serde_json::from_str(&text).map_err(|error| {
            let context = format!("研究 {id} 数据解析失败：{error}");
            crate::error::Error::new(error).context(context)
        })
    }
    pub fn research_for_session(&self, session: &str) -> Result<Option<Study>> {
        let id: Option<String> = self.conn.query_row("WITH RECURSIVE lineage(id,depth) AS (SELECT ?1,0 UNION ALL SELECT COALESCE(s.side_parent_session_id,s.parent_session_id),l.depth+1 FROM chat_sessions s JOIN lineage l ON s.id=l.id WHERE l.depth<16 AND COALESCE(s.side_parent_session_id,s.parent_session_id) IS NOT NULL) SELECT id FROM research_studies WHERE session_id IN (SELECT id FROM lineage) UNION SELECT study_id FROM research_sessions WHERE session_id IN (SELECT id FROM lineage) LIMIT 1", [session], |r| r.get(0)).optional()?;
        id.map(|id| self.research_study(&id)).transpose()
    }
    pub fn research_session_task(&self, session: &str) -> Result<Option<(String, u32)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT task_id,version FROM research_sessions WHERE session_id=?1",
                [session],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }
    /// Carry a lead's model change into the expert sessions that never picked a
    /// model of their own: same harness, and still on the lead's previous model
    /// (or none). A session already on another model was chosen explicitly and
    /// keeps it. Running turns finish on their current model; the next turn
    /// reads the new one. `service_tier` is dropped because it is tied to the
    /// model on that harness, exactly as at dispatch.
    pub fn research_inherit_model(
        &self,
        study_id: &str,
        lead_id: &str,
        lead_harness: &str,
        from: Option<&str>,
        to: &str,
    ) -> Result<usize> {
        Ok(self.conn.execute(
            "UPDATE chat_sessions SET model = ?4, service_tier = NULL
             WHERE harness = ?3 AND id != ?2 AND (model IS NULL OR model IS ?5)
               AND id IN (SELECT session_id FROM research_sessions WHERE study_id = ?1)",
            params![study_id, lead_id, lead_harness, to, from],
        )?)
    }
    /// Stop a study whose selected model ran out of quota. Only an active study
    /// blocks, and the first failure is the cause — later failures (which are
    /// consequences) must not rewrite which session/model the card explains.
    /// The pause itself happens in the watcher, which can also interrupt the
    /// bound sessions. `turn_id` identifies the failing turn: one that started
    /// before the last model switch ran on the old model, so its late-arriving
    /// failure must not re-block the study under the new model.
    pub fn research_block_model_usage(&self, session: &str, turn_id: &str) -> Result<bool> {
        let Some(study) = self.research_for_session(session)? else {
            return Ok(false);
        };
        if study.status != "active" || study.model_block.is_some() {
            return Ok(false);
        }
        if let Some(switched_at) = study.model_switched_at {
            let stale = self
                .turn_created_at(turn_id)?
                .is_some_and(|created_at| created_at < switched_at);
            if stale {
                return Ok(false);
            }
        }
        let model = self
            .get_chat_session(session)?
            .and_then(|session| session.model);
        self.research_update(&study.id, |study| {
            if study.status == "active" && study.model_block.is_none() {
                study.model_block = Some(ModelBlock {
                    session_id: session.to_string(),
                    model,
                    created_at: now_ms(),
                });
            }
            Ok(())
        })?;
        Ok(true)
    }
    fn turn_created_at(&self, turn_id: &str) -> Result<Option<i64>> {
        Ok(self
            .conn
            .query_row(
                "SELECT created_at FROM chat_turns WHERE id=?1",
                [turn_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?)
    }
    /// Switch the lead model for a blocked study, carry it into the inheriting
    /// experts, clear the block and resume, all in one transaction. The caller
    /// dispatches and nudges the lead afterwards.
    pub fn research_switch_model(
        &self,
        id: &str,
        model: &str,
        service_tier: Option<&str>,
        reasoning_level: Option<&str>,
    ) -> Result<ModelSwitch> {
        let model = model.trim();
        let tx = self.begin_immediate()?;
        let mut study = self.research_study(id)?;
        let block = study
            .model_block
            .clone()
            .ok_or_else(|| anyhow!("模型额度提示已失效，请刷新后重试"))?;
        let lead = self
            .get_chat_session(&study.session_id)?
            .ok_or_else(|| anyhow!("研究主会话不存在"))?;
        if study.status != "active" && study.status != "paused" {
            return Err(anyhow!("研究已停止，无法继续"));
        }
        // 空 model 表示沿用当前模型：只清阻断恢复（额度重置后继续），
        // 不改任何会话的模型，也不做继承。
        if !model.is_empty() {
            self.set_chat_session_model(&lead.id, model)?;
            self.set_chat_session_service_tier(
                &lead.id,
                service_tier.filter(|tier| !tier.is_empty()),
            )?;
            if let Some(level) = reasoning_level.filter(|level| !level.is_empty()) {
                self.set_chat_session_reasoning_level(&lead.id, level)?;
            }
            self.research_inherit_model(id, &lead.id, &lead.harness, lead.model.as_deref(), model)?;
        } else {
            self.set_chat_session_service_tier(
                &lead.id,
                service_tier.filter(|tier| !tier.is_empty()),
            )?;
            if let Some(level) = reasoning_level.filter(|level| !level.is_empty()) {
                self.set_chat_session_reasoning_level(&lead.id, level)?;
            }
        }
        let was_paused = study.status == "paused";
        study.model_block = None;
        // 记下切换时刻：换模型前已在跑的 turn 属于旧模型，其迟到的失败
        // 不能重新阻断研究（见 research_block_model_usage）。
        study.model_switched_at = Some(now_ms());
        if was_paused {
            study.status = "active".into();
        }
        self.research_save(&study)?;
        tx.commit()?;
        Ok(ModelSwitch {
            lead_session: lead.id,
            lead_failed: block.session_id == study.session_id,
            block_created_at: block.created_at,
        })
    }
    pub fn research_save(&self, study: &Study) -> Result<()> {
        self.conn.execute(
            "UPDATE research_studies SET document=?2 WHERE id=?1",
            params![study.id, serde_json::to_string(study)?],
        )?;
        Ok(())
    }
    pub(crate) fn research_update_in_tx<T>(
        &self,
        id: &str,
        update: impl FnOnce(&mut Study) -> Result<T>,
    ) -> Result<T> {
        let mut study = self.research_study(id)?;
        let before = study.clone();
        let value = update(&mut study)?;
        let changed = !study.same_document(&before);
        // Release the comparison snapshot before allocating the serialized write.
        drop(before);
        if changed {
            study.updated_at = now_ms();
            self.research_save(&study)?;
        }
        Ok(value)
    }
    pub fn research_update<T>(
        &self,
        id: &str,
        update: impl FnOnce(&mut Study) -> Result<T>,
    ) -> Result<T> {
        // Callers that already hold a write transaction (notably creating a chat
        // session with a bound workflow) must join it: SQLite rejects a nested
        // BEGIN, and the caller owns the commit/rollback either way.
        if !self.conn.is_autocommit() {
            return self.research_update_in_tx(id, update);
        }
        let tx = self.begin_immediate()?;
        let value = self.research_update_in_tx(id, update)?;
        tx.commit()?;
        Ok(value)
    }
    pub fn research_create(&self, session: &str, mode: &str, objective: &str) -> Result<Study> {
        if !(mode == "team" || crate::local::research::workflows().contains_key(mode))
            || objective.trim().is_empty()
            || objective.len() > 24000
        {
            return Err(anyhow!("请选择研究模式并填写目标"));
        }
        let chat = self
            .get_chat_session(session)?
            .ok_or_else(|| anyhow!("会话不存在"))?;
        if chat.parent_session_id.is_some() || chat.side_parent_session_id.is_some() {
            return Err(anyhow!("研究需要独立主会话"));
        }
        let study = Study {
            id: format!("study_{}", uuid::Uuid::new_v4()),
            project_id: chat.project_id,
            session_id: session.into(),
            mode: mode.into(),
            objective: objective.trim().into(),
            status: "active".into(),
            plans: vec![],
            decisions: vec![],
            claims: vec![],
            pending_workflow_draft_id: None,
            claim_revision: None,
            material_citation_revision: None,
            metric_citation_revision: None,
            delivery_error: None,
            delivery_notice: None,
            delivery_notice_source: None,
            delivery_snapshot: None,
            model_block: None,
            model_switched_at: None,
            created_at: now_ms(),
            updated_at: now_ms(),
        };
        self.conn.execute(
            "INSERT INTO research_studies(id,project_id,session_id,document) VALUES(?1,?2,?3,?4)",
            params![
                study.id,
                study.project_id,
                study.session_id,
                serde_json::to_string(&study)?
            ],
        )?;
        Ok(study)
    }
    /// 研究目标以真实用户消息开场。画布、脚本与测试脚本常经 API 建会话并登记
    /// 计划，全程未经过聊天发送，对话记录里就只剩模型回复。计划首次落库时若
    /// 会话尚无任何用户消息，把目标播种成开场提问（真实 StoredChatMessage，
    /// 置为 active leaf，后续唤醒与回复经 upsert_chat_message_on_branch 接在
    /// 它下面）。聊天里的正常发送流先有用户消息，此处自动跳过，不会重复。
    pub fn research_ensure_objective_message(&self, study: &Study) -> Result<()> {
        let has_user: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE session_id = ?1 AND role = 'user')",
            params![study.session_id],
            |row| row.get(0),
        )?;
        if has_user {
            return Ok(());
        }
        let id = format!("research-objective-{}", study.id);
        let parts = serde_json::to_string(&vec![crate::local::chat::WirePart::text(
            format!("{id}-part"),
            study.objective.clone(),
        )])?;
        let created_at: i64 = self
            .conn
            .query_row(
                "SELECT created_at FROM chat_sessions WHERE id = ?1",
                params![study.session_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or_else(now_ms);
        self.upsert_chat_message(&StoredChatMessage {
            id: id.clone(),
            session_id: study.session_id.clone(),
            role: "user".into(),
            parts_json: parts,
            created_at,
            completed_at: None,
            parent_id: None,
            base_native_session_id: None,
            result_native_session_id: None,
        })?;
        self.conn.execute(
            "UPDATE chat_sessions SET active_leaf_id = ?2 WHERE id = ?1 AND active_leaf_id IS NULL",
            params![study.session_id, id],
        )?;
        Ok(())
    }
    pub fn research_log_path(&self, run_id: &str) -> Result<PathBuf> {
        if !run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(anyhow!("Run ID 无效"));
        }
        let database = self.conn.path().ok_or_else(|| anyhow!("需要持久数据库"))?;
        Ok(Path::new(database)
            .parent()
            .ok_or_else(|| anyhow!("数据库目录无效"))?
            .join("run-logs")
            .join(format!("{run_id}.log")))
    }
    pub fn research_root(&self, study: &Study) -> Result<PathBuf> {
        let project = self
            .get_local_project(&study.project_id)?
            .ok_or_else(|| anyhow!("项目不存在"))?;
        let database = self
            .conn
            .path()
            .ok_or_else(|| anyhow!("研究需要持久数据库"))?;
        let root = Path::new(database)
            .parent()
            .ok_or_else(|| anyhow!("数据库目录无效"))?;
        Ok(root
            .join("files")
            .join(&project.slug)
            .join("research")
            .join(&study.id))
    }
    /// Called inside the same transaction that creates the native helper.
    pub fn research_bind_task(&self, study_id: &str, task_id: &str, session: &str) -> Result<()> {
        let mut study = self.research_study(study_id)?;
        if study.task(task_id)?.spec.kind == "human" {
            return Err(anyhow!("人工任务由用户在任务卡提交，不能派发专家会话"));
        }
        // 派发前先求值就绪的分流节点：分支放行与 skipped 传播要在就绪判定之前完成。
        study.resolve_routes()?;
        study.resolve_human_tasks();
        study.ready(task_id)?;
        let root = self.research_root(&study)?;
        for dependency in &study.task(task_id)?.spec.depends_on {
            for artifact in &study.task(dependency)?.artifacts {
                if inspect_artifact(&root, &artifact.path)?.sha256 != artifact.sha256 {
                    return Err(anyhow!("前置产物已变化，需要重新验收: {}", artifact.path));
                }
            }
        }
        // 智能体判断的分流每轮都重新判断：确认任务未派发后再清掉上一轮的判断记录，
        // 否则这轮结论一字不差时会被当成「尚未登记为本轮结果」的旧文件拒收。
        // 删除放在「任务已派发」检查之后：并发重复派发在这里报错返回，
        // 不误删上一轮记录（research_save 事务只回滚数据库，删掉的文件不会跟着恢复）。
        let judged_route = study
            .task(task_id)?
            .spec
            .route
            .as_ref()
            .is_some_and(|route| route.is_agent_judged());
        let version = study.plan()?.version;
        let task = study.task_mut(task_id)?;
        if task.state != "pending" {
            return Err(anyhow!("任务已派发；请读取已有会话"));
        }
        if judged_route {
            let _ = std::fs::remove_file(root.join(route_decision_path_for(task_id)));
        }
        let mut baseline = Vec::new();
        for path in &study.task(task_id)?.spec.outputs {
            match inspect_artifact(&root, path) {
                Ok(artifact) => baseline.push(artifact),
                Err(error)
                    if error
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) => {}
                Err(error) => return Err(error),
            }
        }
        let evidence_digest = self.research_evidence(&study)?.digest()?;
        let task = study.task_mut(task_id)?;
        task.output_baseline = Some(baseline);
        task.summary = None;
        task.evidence_digest = Some(evidence_digest);
        task.state = "running".into();
        task.session_id = Some(session.into());
        if judged_route {
            task.route_decision = None;
        }
        self.conn.execute(
            "INSERT INTO research_sessions VALUES(?1,?2,?3,?4)",
            params![session, study.id, task_id, version],
        )?;
        self.research_save(&study)
    }
    pub fn research_prepare(&self, id: &str, task_id: &str, contract: RunContract) -> Result<()> {
        self.research_update(id, |study| {
            study.ensure_active()?;
            study.require_gate("G1", &study.plan_scope()?)?;
            let version = study.plan()?.version;
            let task = study.task(task_id)?;
            if task.spec.role != "as-experiment-operator" && task.spec.kind != "experiment"
                || !matches!(task.state.as_str(), "pending" | "failed")
            {
                return Err(anyhow!("只能为待执行或失败待重试的实验执行任务准备运行"));
            }
            for run_id in &task.run_ids {
                if self
                    .get_run(run_id)?
                    .is_some_and(|r| !crate::local::is_terminal(&r.status))
                {
                    return Err(anyhow!("仍有运行中的实验，请先等待或取消"));
                }
            }
            let exp = self
                .get_local_experiment(&contract.experiment_id)?
                .ok_or_else(|| anyhow!("实验不存在"))?;
            if exp.project_id != study.project_id {
                return Err(anyhow!("实验属于其他项目"));
            }
            let existing: Option<(String, String, u32)> = self
                .conn
                .query_row(
                    "SELECT study_id,task_id,version FROM research_experiments WHERE experiment_id=?1",
                    [&exp.id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if existing
                .as_ref()
                .is_some_and(|(sid, tid, v)| sid != id || (*v == version && tid != task_id))
            {
                return Err(anyhow!("实验已绑定其他研究任务；变更请修订计划"));
            }
            let old_scope = task.run_gate_scope().ok();
            let has_rejected_or_consumed = old_scope.as_ref().is_some_and(|s| {
                let h = digest(s.as_bytes());
                study.decisions.iter().any(|d| {
                    d.version == version
                        && matches!(d.gate.as_str(), "G2" | "G3")
                        && d.scope_hash == h
                        && d.status == "rejected"
                })
            }) || !task.run_ids.is_empty()
                || task.session_id.is_some()
                || task.state == "failed";
            if task.state == "pending"
                && task.run_contract.as_ref() == Some(&contract)
                && !has_rejected_or_consumed
            {
                return Ok(());
            }
            let had_prior_attempt = task.run_contract.is_some()
                || !task.run_ids.is_empty()
                || !task.previous_run_ids.is_empty()
                || task.session_id.is_some()
                || !task.previous_sessions.is_empty()
                || task.state == "failed"
                || has_rejected_or_consumed;
            if let Some(old_s) = old_scope {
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
            self.conn.execute(
                "INSERT INTO research_experiments VALUES(?1,?2,?3,?4) ON CONFLICT(experiment_id) DO UPDATE SET task_id=excluded.task_id,version=excluded.version",
                params![exp.id, id, task_id, version],
            )?;
            let task = study.task_mut(task_id)?;
            if let Some(old_session) = task.session_id.take() {
                task.previous_sessions.push(old_session);
            }
            if !task.run_ids.is_empty() {
                task.previous_run_ids.append(&mut task.run_ids);
            }
            if had_prior_attempt {
                task.contract_batch += 1;
                task.attempts += 1;
            }
            task.pending_nudge = None;
            task.pending_nudge_turn_id = None;
            task.state = "pending".into();
            task.summary = None;
            task.run_contract = Some(contract);
            let scope = task.run_gate_scope()?;
            study.request_gate("G2", scope.clone())?;
            study.request_gate("G3", scope)
        })
    }
    pub fn research_nudge_task(
        &self,
        id: &str,
        task_id: &str,
        session_id: &str,
        prompt: String,
    ) -> Result<()> {
        self.research_update(id, |study| {
            study.ensure_active()?;
            let task = study.task_mut(task_id)?;
            if task.state != "running" || task.session_id.as_deref() != Some(session_id) {
                return Err(anyhow!("仅能提醒正在执行当前任务的专家会话"));
            }
            if task.pending_nudge.is_none() {
                task.attempts += 1;
            }
            task.pending_nudge = Some(prompt);
            task.pending_nudge_turn_id = None;
            Ok(())
        })
    }
    pub(crate) fn research_bind_nudge_turn_in_tx(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<()> {
        let Some((task_id, version)) = self.research_session_task(session_id)? else {
            return Ok(());
        };
        let Some(study) = self.research_for_session(session_id)? else {
            return Ok(());
        };
        if study.plan().map_or(true, |p| p.version != version) {
            return Ok(());
        }
        self.research_update_in_tx(&study.id, |s| {
            let task = s.task_mut(&task_id)?;
            if task.session_id.as_deref() == Some(session_id) && task.pending_nudge.is_some() {
                task.pending_nudge_turn_id = Some(turn_id.to_string());
            }
            Ok(())
        })
    }
    pub(crate) fn research_confirm_turn_started_in_tx(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<()> {
        self.reopen_chat_spawn(session_id, Some(turn_id))?;
        let Some((task_id, version)) = self.research_session_task(session_id)? else {
            return Ok(());
        };
        let Some(study) = self.research_for_session(session_id)? else {
            return Ok(());
        };
        if study.plan().map_or(true, |p| p.version != version) {
            return Ok(());
        }
        self.research_update_in_tx(&study.id, |s| {
            let task = s.task_mut(&task_id)?;
            if task.session_id.as_deref() == Some(session_id) {
                task.pending_nudge = None;
                task.pending_nudge_turn_id = None;
            }
            Ok(())
        })
    }
    pub fn research_mark_nudge_delivered(
        &self,
        session_id: &str,
        turn_id: Option<&str>,
    ) -> Result<()> {
        let Some((task_id, version)) = self.research_session_task(session_id)? else {
            return Ok(());
        };
        let Some(study) = self.research_for_session(session_id)? else {
            return Ok(());
        };
        if study.plan().map_or(true, |p| p.version != version) {
            return Ok(());
        }
        if let Some(tid) = turn_id {
            let unstarted: bool = self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_turns WHERE id=?1 AND session_id=?2 AND state='preparing' AND attempt_count=0)",
                params![tid, session_id],
                |r| r.get(0),
            )?;
            if unstarted {
                return self.research_update(&study.id, |s| {
                    let task = s.task_mut(&task_id)?;
                    if task.session_id.as_deref() == Some(session_id)
                        && task.pending_nudge.is_some()
                    {
                        task.pending_nudge_turn_id = Some(tid.to_string());
                    }
                    Ok(())
                });
            }
        }
        self.research_update(&study.id, |s| {
            let task = s.task_mut(&task_id)?;
            if task.session_id.as_deref() == Some(session_id) {
                task.pending_nudge = None;
                task.pending_nudge_turn_id = None;
                self.reopen_chat_spawn(session_id, turn_id)?;
            }
            Ok(())
        })
    }
    pub fn reopen_chat_spawn(&self, session_id: &str, turn_id: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_spawns SET finished_at=NULL
             WHERE session_id=?1
               AND (?2 IS NULL OR NOT EXISTS(
                   SELECT 1 FROM chat_turns
                   WHERE id=?2 AND session_id=?1
                     AND (state IN ('completed', 'failed', 'interrupted')
                          OR (state = 'preparing' AND attempt_count = 0))
               ))",
            params![session_id, turn_id],
        )?;
        Ok(())
    }
}
