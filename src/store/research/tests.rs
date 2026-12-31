use std::collections::HashMap;

use super::*;
use crate::local::model::{LocalExperiment, LocalProject};
use crate::store::StoredChatMessage;

struct TestDir(PathBuf);
impl TestDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("orx-research-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn setup() -> (TestDir, Store, Study) {
    let dir = TestDir::new();
    let store = Store::open_at(dir.path().to_path_buf()).unwrap();
    store
        .create_local_project(&LocalProject {
            id: "project".into(),
            name: "test".into(),
            slug: "test".into(),
            github_owner: "".into(),
            github_repo: "".into(),
            github_sync_enabled: false,
            baseline_branch: "main".into(),
            repo_path: dir.path().to_string_lossy().into(),
            run_command: Some("python3 main.py".into()),
            paper_id: None,
            created_at: 1,
            updated_at: 1,
        })
        .unwrap();
    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('lead','project','codex',1,1)",[]).unwrap();
    let study = store.research_create("lead", "team", "test study").unwrap();
    (dir, store, study)
}
fn spec(id: &str, role: &str, deps: &[&str]) -> TaskSpec {
    TaskSpec {
        id: id.into(),
        role: role.into(),
        brief: format!("produce {id}"),
        depends_on: deps.iter().map(|d| (*d).into()).collect(),
        outputs: vec![format!("{id}.md")],
        force_rerun: false,
        inputs: vec![],
        requires_approval: false,
        gate_downstream: false,
        max_rework: 0,
        kind: String::new(),
        route: None,
        route_branch: String::new(),
        wait_for: String::new(),
        retired_for_each: None,
        retired_wait_step: None,
    }
}
fn plan() -> PlanInput {
    PlanInput {
        workflow: None,
        summary: "baseline comparison, CPU only, one run".into(),
        tasks: vec![
            spec("design", "as-experiment-designer", &[]),
            spec("review", "as-independent-reviewer", &["design"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    }
}
fn saved_literature_workflow(store: &Store) -> crate::workflow::WorkflowDraft {
    let profile = &crate::local::research::workflows()["literature"];
    let tasks = profile
        .required_roles
        .iter()
        .map(|role| {
            let deps: Vec<_> = profile
                .dependencies
                .iter()
                .filter(|edge| &edge[1] == role)
                .map(|edge| edge[0].as_str())
                .collect();
            spec(role, role, &deps)
        })
        .collect();
    store
        .create_workflow_draft(
            "",
            crate::workflow::WorkflowDraftInput {
                name: "Saved evidence review".into(),
                objective: String::new(),
                summary: String::new(),
                workflow: "literature".into(),
                tasks,
                positions: std::collections::HashMap::new(),
                viewport: None,
                frames: Vec::new(),
                expert_ids: Vec::new(),
                system_links: Vec::new(),
            },
        )
        .unwrap()
}

#[test]
fn workflow_attaches_to_normal_chat_with_history_and_keeps_versioned_approval() {
    let (dir, store, _) = setup();
    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('normal','project','codex',1,1)", []).unwrap();
    store.conn.execute("INSERT INTO chat_messages(id,session_id,role,parts_json,created_at) VALUES('existing-message','normal','user','[]',1)", []).unwrap();
    let draft = saved_literature_workflow(&store);
    let (id, version, duplicate) = store
        .research_use_workflow("normal", &draft.id, "Compare evidence")
        .unwrap();
    assert_eq!(version, 1);
    assert!(!duplicate);
    let study = store.research_study(&id).unwrap();
    assert_eq!(study.session_id, "normal");
    assert_eq!(store.list_chat_messages("normal").unwrap().len(), 1);
    assert_eq!(
        study.plan().unwrap().workflow_source.as_ref().unwrap().id,
        draft.id
    );
    let task_id = &study.plan().unwrap().tasks[0].spec.id;
    // 逻辑节点：绑定工作流登记计划后即就绪，无需等待范围确认。
    assert!(study.ready(task_id).is_ok());
    assert_eq!(store.count_live_chat_spawns("normal").unwrap(), 0);
    assert_eq!(
        store
            .research_use_workflow("normal", &draft.id, "Compare evidence")
            .unwrap(),
        (id.clone(), 1, true)
    );
    approve(&store, &study, "G1");
    assert!(store.research_study(&id).unwrap().ready(task_id).is_ok());
    let old = store.research_study(&id).unwrap().decisions[0].clone();
    assert_eq!(
        store
            .research_use_workflow("normal", &draft.id, "A different goal")
            .unwrap()
            .1,
        2
    );
    let changed = store.research_study(&id).unwrap();
    assert_eq!(changed.objective, "A different goal");
    assert!(changed.ready(task_id).is_ok());
    assert!(store
        .research_decide(&id, &old.id, &old.scope_hash, true, String::new())
        .is_err());
    store.delete_workflow_draft(&draft.id).unwrap();
    drop(store);
    let reopened = Store::open_at(dir.path().to_path_buf()).unwrap();
    assert_eq!(
        reopened
            .research_study(&id)
            .unwrap()
            .plan()
            .unwrap()
            .workflow_source
            .as_ref()
            .unwrap()
            .name,
        "Saved evidence review"
    );
}

#[test]
fn workflow_binding_locks_session_against_other_workflows() {
    let (_dir, store, _) = setup();
    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('normal','project','codex',1,1)", []).unwrap();
    let bound = saved_literature_workflow(&store);
    store
        .research_use_workflow("normal", &bound.id, "Compare evidence")
        .unwrap();
    // 换绑另一条工作流被拒：会话一旦绑定就不再更换编排。
    let other = saved_literature_workflow(&store);
    let error = store
        .research_use_workflow("normal", &other.id, "Another goal")
        .unwrap_err();
    assert!(error.to_string().contains("已绑定工作流"));
    // 同一工作流的目标迭代依旧放行（G1 确认后调整目标重发走这条路径）。
    assert_eq!(
        store
            .research_use_workflow("normal", &bound.id, "A different goal")
            .unwrap()
            .1,
        2
    );
}

#[test]
fn bound_session_checks_lock_before_invalid_draft_roles() {
    let (_dir, store, _) = setup();
    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('lock-order','project','codex',1,1)", []).unwrap();
    let bound = saved_literature_workflow(&store);
    store
        .research_use_workflow("lock-order", &bound.id, "Compare evidence")
        .unwrap();
    // 结构可入库但角色不存在：validate_draft 放行、validate_plan_with_roles 会拒。
    let invalid = store
        .create_workflow_draft(
            "",
            crate::workflow::WorkflowDraftInput {
                name: "Invalid roles draft".into(),
                objective: String::new(),
                summary: String::new(),
                workflow: "custom".into(),
                tasks: vec![spec("step1", "as-nonexistent-expert", &[])],
                positions: HashMap::new(),
                viewport: None,
                frames: Vec::new(),
                expert_ids: Vec::new(),
                system_links: Vec::new(),
            },
        )
        .unwrap();
    let error = store
        .research_use_workflow("lock-order", &invalid.id, "Another goal")
        .unwrap_err();
    assert!(
        error.to_string().contains("不能更换"),
        "已绑定会话先报锁定：{error}"
    );
    assert!(error.to_string().contains("Saved evidence review"));

    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('free-order','project','codex',1,1)", []).unwrap();
    let free_error = store
        .research_use_workflow("free-order", &invalid.id, "Another goal")
        .unwrap_err();
    assert!(
        free_error.to_string().contains("未知专家角色"),
        "未绑定会话仍校验新草稿角色：{free_error}"
    );
}

#[test]
fn custom_workflow_drafts_register_without_preset_roles() {
    let (_dir, store, _) = setup();
    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('normal','project','codex',1,1)", []).unwrap();
    // 只有两位专家的小 DAG：custom 流程不要求 W1 必需专家队伍。
    let input = crate::workflow::WorkflowDraftInput {
        name: "Custom pipeline".into(),
        objective: String::new(),
        summary: String::new(),
        workflow: "custom".into(),
        frames: Vec::new(),
        expert_ids: Vec::new(),
        system_links: Vec::new(),
        tasks: vec![
            spec("strategy", "as-literature-strategist", &[]),
            spec("evidence", "as-paper-evidence-analyst", &["strategy"]),
        ],
        positions: HashMap::new(),
        viewport: None,
    };
    let draft = store.create_workflow_draft("", input).unwrap();
    let (study_id, version, deduplicated) = store
        .research_use_workflow("normal", &draft.id, "只查文献证据")
        .unwrap();
    assert_eq!(version, 1);
    assert!(!deduplicated);
    let study = store.research_study(&study_id).unwrap();
    // custom 提交为 workflow:null 的专家团动态计划，不套用模板契约。
    assert!(study.plan().unwrap().workflow.is_none());
    assert_eq!(study.plan().unwrap().tasks.len(), 2);
}

#[test]
fn invalid_workflows_and_child_chats_cannot_create_studies_or_bypass_gates() {
    let (_dir, store, _) = setup();
    store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES('normal','project','codex',1,1)", []).unwrap();
    let draft = saved_literature_workflow(&store);
    let mut invalid = draft.input.clone();
    assert!(crate::local::research::turn_context(&store, "normal")
        .unwrap()
        .unwrap()
        .contains("orx research workflow list"));
    assert!(store.research_for_session("normal").unwrap().is_none());
    invalid.tasks.clear();
    let invalid = store.create_workflow_draft("", invalid).unwrap();
    assert!(store
        .research_use_workflow("normal", &invalid.id, "Goal")
        .is_err());
    assert!(store.research_for_session("normal").unwrap().is_none());
    assert!(store
        .research_use_workflow("normal", &draft.id, " ")
        .is_err());
    assert!(store
        .research_use_workflow("normal", "missing", "Goal")
        .is_err());
    store
        .conn
        .execute(
            "UPDATE chat_sessions SET parent_session_id='lead' WHERE id='normal'",
            [],
        )
        .unwrap();
    assert!(store
        .research_use_workflow("normal", &draft.id, "Goal")
        .is_err());
    let direct: i64 = store
        .conn
        .query_row(
            "SELECT count(*) FROM research_studies WHERE session_id='normal'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(direct, 0);
}

#[test]
fn workflow_binding_joins_an_outer_transaction() {
    // 新会话首条消息携带 workflowDraftId 时，聊天会话与计划在同一事务里落库。
    // 不得在事务内再开 BEGIN：SQLite 会报 cannot start a transaction within a transaction。
    let (_dir, store, _) = setup();
    let draft = saved_literature_workflow(&store);
    let tx = store.begin_immediate().unwrap();
    let (id, version, duplicate) = store
        .research_use_workflow("lead", &draft.id, "Compare evidence")
        .unwrap();
    tx.commit().unwrap();
    assert_eq!(version, 1);
    assert!(!duplicate);
    let study = store.research_study(&id).unwrap();
    assert_eq!(study.session_id, "lead");
    assert_eq!(
        store
            .get_chat_session("lead")
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("Saved evidence review")
    );
    assert!(study.decisions.iter().any(|d| d.gate == "G1"
        && d.status == "approved"
        && d.approver.as_deref() == Some("system-auto")));
}

fn staged_user_turn(
    session: &str,
    id: &str,
    package: Option<&str>,
) -> (
    crate::store::StoredChatMessage,
    crate::store::StoredChatTurn,
) {
    let mut parts = vec![serde_json::json!({"type":"text", "text":"开始分析"})];
    if let Some(pkg) = package {
        parts.push(serde_json::json!({"type":"material", "text":pkg}));
    }
    let user = crate::store::StoredChatMessage {
        id: format!("msg_{id}"),
        session_id: session.into(),
        role: "user".into(),
        parts_json: serde_json::to_string(&parts).unwrap(),
        created_at: 10,
        completed_at: None,
        parent_id: None,
        base_native_session_id: None,
        result_native_session_id: None,
    };
    let turn = crate::store::StoredChatTurn {
        id: format!("turn_{id}"),
        session_id: session.into(),
        user_message_id: Some(user.id.clone()),
        assistant_message_id: format!("assistant_{id}"),
        client_turn_id: format!("client_{id}"),
        request_hash: format!("hash_{id}"),
        prepared_input: "user-base-input".into(),
        settings_json: "{}".into(),
        state: "preparing".into(),
        delivery_state: "not_sent".into(),
        attempt_count: 0,
        next_retry_at: None,
        error_kind: None,
        error_message: None,
        recovery_action: None,
        recovered_by_turn_id: None,
        created_at: 10,
        updated_at: 10,
    };
    (user, turn)
}

fn staged_study_session(store: &Store, session: &str) -> Study {
    store.conn.execute(
        "INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES(?1,'project','codex',1,1)",
        params![session],
    ).unwrap();
    store
        .research_create(session, "team", "比较处理组与对照组差异")
        .unwrap()
}

#[test]
fn staged_workflow_binds_on_first_message_admission_with_materials_and_context() {
    let (_dir, store, _) = setup();
    let study = staged_study_session(&store, "staged-new");
    let draft = saved_literature_workflow(&store);
    // 建会话事务内外层已开 IMMEDIATE，暂存必须能加入外层事务。
    let tx = store.begin_immediate().unwrap();
    store
        .research_stage_workflow(&study.id, &draft.id, &study.objective)
        .unwrap();
    tx.commit().unwrap();

    let staged = store.research_study(&study.id).unwrap();
    assert!(staged.plans.is_empty());
    assert!(staged.decisions.is_empty());
    assert_eq!(
        staged.pending_workflow_draft_id.as_deref(),
        Some(draft.id.as_str())
    );
    assert_eq!(
        store
            .get_chat_session("staged-new")
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("Saved evidence review")
    );

    let pkg = uuid::Uuid::new_v4().to_string();
    let (user, turn) = staged_user_turn("staged-new", "one", Some(&pkg));
    assert_eq!(
        store.admit_chat_turn(Some(&user), &turn).unwrap(),
        crate::store::ChatTurnAdmission::Inserted
    );

    let bound = store.research_study(&study.id).unwrap();
    assert_eq!(bound.plans.len(), 1);
    assert_eq!(bound.plan().unwrap().version, 1);
    assert_eq!(bound.plan().unwrap().material_ids, Some(vec![pkg]));
    assert_eq!(
        bound
            .plan()
            .unwrap()
            .workflow_source
            .as_ref()
            .map(|s| s.id.as_str()),
        Some(draft.id.as_str())
    );
    assert_eq!(bound.pending_workflow_draft_id, None);

    // 已有真实用户消息时不再播种合成开场提问，会话里只有这一条用户消息。
    let messages = store.list_chat_messages("staged-new").unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].id, user.id);
    assert_eq!(
        store
            .get_chat_session("staged-new")
            .unwrap()
            .unwrap()
            .active_leaf_id
            .as_deref(),
        Some(user.id.as_str())
    );

    let stored_turn = store
        .get_chat_turn("staged-new", &turn.id)
        .unwrap()
        .unwrap();
    assert!(stored_turn
        .prepared_input
        .contains("<current-plan-progress>"));
    assert!(stored_turn.prepared_input.contains("user-base-input"));
    assert!(!stored_turn
        .prepared_input
        .contains("你处于科研专家团自动判断模式"));
}

#[test]
fn staged_workflow_binding_failure_rolls_back_first_message_and_turn() {
    let (_dir, store, _) = setup();
    let study = staged_study_session(&store, "staged-rb");
    let draft = saved_literature_workflow(&store);
    store
        .research_stage_workflow(&study.id, &draft.id, &study.objective)
        .unwrap();
    store.delete_workflow_draft(&draft.id).unwrap();

    let (user, turn) = staged_user_turn("staged-rb", "one", None);
    assert!(store.admit_chat_turn(Some(&user), &turn).is_err());

    assert!(store.list_chat_messages("staged-rb").unwrap().is_empty());
    assert_eq!(
        store
            .get_chat_session("staged-rb")
            .unwrap()
            .unwrap()
            .active_leaf_id,
        None
    );
    assert!(store
        .get_chat_turn("staged-rb", &turn.id)
        .unwrap()
        .is_none());
    let after = store.research_study(&study.id).unwrap();
    assert!(after.plans.is_empty());
    assert_eq!(
        after.pending_workflow_draft_id.as_deref(),
        Some(draft.id.as_str())
    );
}

#[test]
fn staged_workflow_replay_does_not_rebind_or_duplicate_message() {
    let (_dir, store, _) = setup();
    let study = staged_study_session(&store, "staged-replay");
    let draft = saved_literature_workflow(&store);
    store
        .research_stage_workflow(&study.id, &draft.id, &study.objective)
        .unwrap();

    let pkg = uuid::Uuid::new_v4().to_string();
    let (user, turn) = staged_user_turn("staged-replay", "one", Some(&pkg));
    assert_eq!(
        store.admit_chat_turn(Some(&user), &turn).unwrap(),
        crate::store::ChatTurnAdmission::Inserted
    );
    assert!(matches!(
        store.admit_chat_turn(Some(&user), &turn).unwrap(),
        crate::store::ChatTurnAdmission::Existing(_)
    ));
    let bound = store.research_study(&study.id).unwrap();
    assert_eq!(bound.plans.len(), 1);
    assert_eq!(store.list_chat_messages("staged-replay").unwrap().len(), 1);
}

#[test]
fn research_stage_workflow_rejects_missing_draft_without_staging() {
    let (_dir, store, _) = setup();
    let study = staged_study_session(&store, "staged-invalid");
    assert!(store
        .research_stage_workflow(&study.id, "missing-draft", &study.objective)
        .is_err());
    let after = store.research_study(&study.id).unwrap();
    assert!(after.plans.is_empty());
    assert_eq!(after.pending_workflow_draft_id, None);
}

#[test]
fn workflow_binding_keeps_an_existing_user_title() {
    let (_dir, store, _) = setup();
    store
        .set_chat_session_title("lead", "我的旧标题", "user")
        .unwrap();
    let draft = saved_literature_workflow(&store);
    store
        .research_use_workflow("lead", &draft.id, "Compare evidence")
        .unwrap();
    assert_eq!(
        store
            .get_chat_session("lead")
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("我的旧标题")
    );
}

#[test]
fn research_update_joins_an_outer_transaction_instead_of_committing() {
    let (_dir, store, study) = setup();
    let tx = store.begin_immediate().unwrap();
    store
        .research_update(&study.id, |study| {
            study.status = "paused".into();
            Ok(())
        })
        .unwrap();
    tx.rollback().unwrap();
    assert_eq!(store.research_study(&study.id).unwrap().status, "active");
}

#[test]
fn workflow_goal_changes_do_not_inherit_outputs_for_the_previous_question() {
    let (_dir, store, _) = setup();
    let draft = saved_literature_workflow(&store);
    let (id, _, _) = store
        .research_use_workflow("lead", &draft.id, "First goal")
        .unwrap();
    let study = store.research_study(&id).unwrap();
    approve(&store, &study, "G1");
    let task = &study.plan().unwrap().tasks[0].spec.id;
    bind(&store, &study, task, "expert-attempt");
    finish(&store, &study, task);
    assert_eq!(
        store.research_study(&id).unwrap().task(task).unwrap().state,
        "completed"
    );
    store
        .research_use_workflow("lead", &draft.id, "Second goal")
        .unwrap();
    let changed = store.research_study(&id).unwrap();
    assert_eq!(changed.task(task).unwrap().state, "pending");
    assert!(changed.task(task).unwrap().artifacts.is_empty());
}
#[test]
fn plan_revision_keeps_workflow_binding() {
    let (_dir, store, _) = setup();
    let draft = saved_literature_workflow(&store);
    let (id, version, _) = store
        .research_use_workflow("lead", &draft.id, "Compare evidence")
        .unwrap();
    let study = store.research_study(&id).unwrap();
    let source = study.plan().unwrap().workflow_source.clone();
    assert!(source.is_some());
    assert!(study.plan_scope().unwrap().contains(&draft.id));
    approve(&store, &study, "G1");
    let mut input = PlanInput {
        workflow: None,
        summary: study.plan().unwrap().summary.clone(),
        tasks: study
            .plan()
            .unwrap()
            .tasks
            .iter()
            .map(|task| task.spec.clone())
            .collect(),
    };
    input.tasks[0].force_rerun = true;
    store.research_set_plan(&id, input).unwrap();
    let revised = store.research_study(&id).unwrap();
    assert!(revised.plan().unwrap().version > version);
    assert_eq!(revised.plan().unwrap().workflow_source, source);
    assert!(revised.plan_scope().unwrap().contains(&draft.id));
    // 修订继承的绑定让换绑锁依然生效：再绑另一条工作流（不同名称与节点）
    // 被拒；若修订丢失 workflow_source，这里会静默放行而不是报错。
    let other = store
        .create_workflow_draft(
            "",
            crate::workflow::WorkflowDraftInput {
                name: "Custom pipeline".into(),
                objective: String::new(),
                summary: String::new(),
                workflow: "custom".into(),
                tasks: vec![
                    spec("strategy", "as-literature-strategist", &[]),
                    spec("evidence", "as-paper-evidence-analyst", &["strategy"]),
                ],
                positions: HashMap::new(),
                viewport: None,
                frames: Vec::new(),
                expert_ids: Vec::new(),
                system_links: Vec::new(),
            },
        )
        .unwrap();
    let error = store
        .research_use_workflow("lead", &other.id, "Another goal")
        .unwrap_err();
    assert!(error.to_string().contains("不能更换"));
    // 锁读到的是继承下来的 A 的名字，而不是新草稿自身。
    assert!(error.to_string().contains("Saved evidence review"));
    assert_eq!(
        store
            .research_study(&id)
            .unwrap()
            .plan()
            .unwrap()
            .workflow_source,
        source
    );
}

fn approve(store: &Store, study: &Study, gate: &str) {
    let study = store.research_study(&study.id).unwrap();
    let decision = study
        .decisions
        .iter()
        .rev()
        .find(|d| d.gate == gate)
        .unwrap();
    store
        .research_decide(
            &study.id,
            &decision.id,
            &decision.scope_hash,
            true,
            "test user approval".into(),
        )
        .unwrap();
}
fn bind(store: &Store, study: &Study, task: &str, session: &str) {
    let tx = store.begin_immediate().unwrap();
    store.research_bind_task(&study.id, task, session).unwrap();
    tx.commit().unwrap();
}
fn finish(store: &Store, study: &Study, task: &str) {
    let root = store.research_root(study).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join(format!("{task}.md")),
        format!("# {task}\nreal output"),
    )
    .unwrap();
    store
        .research_finish(&study.id, task, true, "checked".into())
        .unwrap();
}
fn preset_plan(mode: &str) -> PlanInput {
    let profile = &crate::local::research::workflows()[mode];
    PlanInput {
        workflow: None,
        summary: format!("{}: actual scope and evidence", profile.title),
        // 线性链即可满足预设的全部角色顺序约束：每个任务只连前一个角色，
        // 全连接会撞上「传递冗余依赖」校验（连线只表达顺序）。
        tasks: profile
            .required_roles
            .iter()
            .enumerate()
            .map(|(index, role)| {
                let dependencies: Vec<&str> = index
                    .checked_sub(1)
                    .map(|previous| vec![profile.required_roles[previous].as_str()])
                    .unwrap_or_default();
                spec(role, role, &dependencies)
            })
            .collect(),
    }
}
#[test]
fn automatic_team_routes_are_versioned_and_validate_the_selected_preset() {
    let (_dir, store, study) = setup();
    let context = crate::local::research::turn_context(&store, "lead")
        .unwrap()
        .unwrap();
    assert!(context.contains("自动判断模式") && context.contains("不要求用户选择工作流"));
    for code in ["W1", "W2", "W3", "W4"] {
        assert!(context.contains(code));
    }
    for mode in ["literature", "reproduction", "analysis", "proposal"] {
        let mut input = preset_plan(mode);
        input.workflow = Some(mode.into());
        assert!(validate_plan(&input, "team").is_ok());
        let mut missing = input.clone();
        missing.tasks.pop();
        assert!(validate_plan(&missing, "team").is_err());
        store.research_set_plan(&study.id, input).unwrap();
        let saved = store.research_study(&study.id).unwrap();
        assert_eq!(saved.mode, "team");
        assert_eq!(saved.workflow_mode(), mode);
        assert!(saved
            .plan_scope()
            .unwrap()
            .contains(&format!("\"workflow\":\"{mode}\"")));
        assert_eq!(
            crate::local::research::delivery_gate(saved.workflow_mode()),
            if mode == "proposal" { "G3" } else { "G4" }
        );
    }
    let mut input = preset_plan("proposal");
    input.workflow = Some("proposal".into());
    assert!(validate_plan(&input, "literature").is_err());
    input.workflow = Some("unknown".into());
    assert!(validate_plan(&input, "team").is_err());
    // Composite research is still supported; it need not fit a preset.
    store.research_set_plan(&study.id, plan()).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.workflow_mode(), "team");
    assert_eq!(saved.plans.len(), 5);
}
#[test]
fn older_plans_keep_their_approval_scope_without_a_routed_workflow() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(!saved.plan_scope().unwrap().contains("workflow"));
    let legacy_json = serde_json::to_value(saved.plan().unwrap()).unwrap();
    assert!(legacy_json.get("workflow").is_none());
    let decoded: ResearchPlan = serde_json::from_value(legacy_json).unwrap();
    assert!(decoded.workflow.is_none());
}
#[test]
fn original_presets_enforce_roles_dependencies_and_execution_boundaries() {
    for mode in ["literature", "reproduction", "analysis", "proposal"] {
        let p = preset_plan(mode);
        assert!(validate_plan(&p, mode).is_ok(), "{mode}");
        let mut missing = p.clone();
        missing.tasks.pop();
        assert!(
            validate_plan(&missing, mode).is_err(),
            "{mode}: missing role"
        );
        let mut unordered = p.clone();
        unordered.tasks[1].depends_on.clear();
        assert!(
            validate_plan(&unordered, mode).is_err(),
            "{mode}: missing dependency"
        );
        if mode != "reproduction" {
            let mut execution = p.clone();
            execution
                .tasks
                .push(spec("run", "as-experiment-operator", &[]));
            assert!(
                validate_plan(&execution, mode).is_err(),
                "{mode}: no execution"
            );
        }
    }
    let mut parallel = preset_plan("literature");
    parallel.tasks.push(spec(
        "second-paper",
        "as-paper-evidence-analyst",
        &["as-literature-researcher"],
    ));
    assert!(validate_plan(&parallel, "literature").is_err());
    for task in &mut parallel.tasks {
        // 只需挂在综合任务上：审稿等下游经传递闭包即可覆盖 second-paper，
        // 再显式直连会被「传递冗余依赖」校验拦下。
        if task.role == "as-research-synthesizer" {
            task.depends_on.push("second-paper".into());
        }
    }
    let outcome = validate_plan(&parallel, "literature");
    assert!(outcome.is_ok(), "{outcome:?}");
    let mut literature = preset_plan("literature");
    literature
        .tasks
        .insert(0, spec("method", "as-methodology-designer", &[]));
    assert!(validate_plan(&literature, "literature").is_err());
}
#[test]
fn proposal_delivery_uses_g3_and_rejects_changed_artifacts() {
    let (_dir, store, mut study) = setup();
    study.mode = "proposal".into();
    store.research_save(&study).unwrap();
    let p = preset_plan("proposal");
    let ids: Vec<_> = p.tasks.iter().map(|t| t.id.clone()).collect();
    store.research_set_plan(&study.id, p).unwrap();
    approve(&store, &study, "G1");
    for (index, id) in ids.iter().enumerate() {
        bind(&store, &study, id, &format!("expert-{index}"));
        finish(&store, &study, id);
    }
    let study = store.research_study(&study.id).unwrap();
    let scope = store.research_package_scope(&study).unwrap();
    store
        .research_update(&study.id, |s| s.request_gate("G3", scope.clone()))
        .unwrap();
    approve(&store, &study, "G3");
    let study = store.research_study(&study.id).unwrap();
    assert!(study.require_gate("G3", &scope).is_ok());
    assert!(!study.decisions.iter().any(|d| d.gate == "G4"));
    let context = crate::local::research::turn_context(&store, "lead")
        .unwrap()
        .unwrap();
    assert!(context.contains("W4") && context.contains("Experiment Plan"));
    std::fs::write(
        store
            .research_root(&study)
            .unwrap()
            .join(format!("{}.md", ids.last().unwrap())),
        "changed plan",
    )
    .unwrap();
    assert!(store.research_package_scope(&study).is_err());
    assert!(store
        .research_decide(
            &study.id,
            &study.decisions.last().unwrap().id,
            &digest(scope.as_bytes()),
            true,
            String::new()
        )
        .is_err());
}
#[test]
fn presets_are_persisted_and_legacy_studies_remain_readable() {
    let (_dir, store, study) = setup();
    assert_eq!(store.research_study(&study.id).unwrap().mode, "team");
    for mode in ["literature", "reproduction", "analysis", "proposal"] {
        let id = format!("lead-{mode}");
        store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at) VALUES(?1,'project','codex',1,1)", [&id]).unwrap();
        let created = store.research_create(&id, mode, "topic").unwrap();
        assert_eq!(store.research_for_session(&id).unwrap().unwrap().mode, mode);
        assert!(crate::local::research::turn_context(&store, &id)
            .unwrap()
            .unwrap()
            .contains(&crate::local::research::workflows()[mode].code));
        assert!(store.research_study(&created.id).unwrap().plans.is_empty());
    }
    for mode in ["design", "diagnosis", "review"] {
        assert!(store.research_create("lead", mode, "topic").is_err());
    }
}
#[test]
fn plan_rejects_cycles_unknown_experts_and_early_review() {
    let mut p = plan();
    assert!(validate_plan(&p, "team").is_ok());
    p.tasks[0].depends_on = vec!["audit".into()];
    assert!(validate_plan(&p, "team").is_err());
    p = plan();
    p.tasks[0].role = "invented".into();
    assert!(validate_plan(&p, "team").is_err());
    p = plan();
    p.tasks[1].depends_on.clear();
    assert!(validate_plan(&p, "team").is_err());
    p = plan();
    p.tasks[0].outputs = vec!["../outside".into()];
    assert!(validate_plan(&p, "team").is_err());
}
#[test]
fn decisions_survive_reopen_and_stale_plan_approval_is_rejected() {
    let (dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    // 逻辑节点：登记计划后即就绪，无需等待范围确认。
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .ready("design")
        .is_ok());
    approve(&store, &study, "G1");
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .ready("design")
        .is_ok());
    let old = store.research_study(&study.id).unwrap().decisions[0].clone();
    store.research_set_plan(&study.id, plan()).unwrap();
    assert!(store
        .research_decide(&study.id, &old.id, &old.scope_hash, true, String::new())
        .is_err());
    drop(store);
    let store = Store::open_at(dir.path().to_path_buf()).unwrap();
    assert_eq!(store.research_study(&study.id).unwrap().plans.len(), 2);
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .ready("design")
        .is_ok());
}
#[test]
fn artifacts_dependencies_and_confirmation_are_verified() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");
    assert!(store
        .research_bind_task(&study.id, "review", "reviewer")
        .is_err());
    assert!(store
        .research_finish(&study.id, "design", true, "fake completion".into())
        .is_err());
    bind(&store, &study, "design", "designer");
    assert!(store
        .research_finish(&study.id, "design", true, "missing output".into())
        .is_err());
    finish(&store, &study, "design");
    bind(&store, &study, "review", "reviewer");
    finish(&store, &study, "review");
    bind(&store, &study, "audit", "auditor");
    finish(&store, &study, "audit");
    let study = store.research_study(&study.id).unwrap();
    let scope = store.research_package_scope(&study).unwrap();
    // G4 是逻辑节点：不再阻塞；登记即系统批准。
    assert!(study.require_gate("G4", &scope).is_ok());
    store
        .research_update(&study.id, |s| s.request_gate("G4", scope.clone()))
        .unwrap();
    approve(&store, &study, "G4");
    let study = store.research_study(&study.id).unwrap();
    assert!(study.require_gate("G4", &scope).is_ok());
    std::fs::write(
        store.research_root(&study).unwrap().join("design.md"),
        "changed after review",
    )
    .unwrap();
    assert!(store.research_package_scope(&study).is_err());
}
#[test]
fn changing_evidence_after_review_requires_new_review() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");
    for (task, session) in [("design", "a"), ("review", "b"), ("audit", "c")] {
        bind(&store, &study, task, session);
        finish(&store, &study, task);
    }
    store
        .research_add_claim(
            &study.id,
            ClaimInput {
                text: "uncertain claim".into(),
                support: "inference".into(),
                source: "hypothesis".into(),
                location: None,
                run_id: None,
                line_start: None,
                line_end: None,
                material_read_id: None,
                metric: None,
            },
        )
        .unwrap();
    assert!(store
        .research_package_scope(&store.research_study(&study.id).unwrap())
        .is_err());
}
#[test]
fn run_gates_bind_revision_resources_identity_and_single_submission() {
    let (_dir, store, study) = setup();
    let mut p = plan();
    p.tasks
        .insert(1, spec("execute", "as-experiment-operator", &["design"]));
    p.tasks[2].depends_on = vec!["execute".into()];
    store.research_set_plan(&study.id, p).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "designer");
    finish(&store, &study, "design");
    store
        .create_local_experiment(&LocalExperiment {
            id: "exp".into(),
            project_id: "project".into(),
            parent_experiment_id: None,
            slug: "exp".into(),
            branch_name: "main".into(),
            title: None,
            description: None,
            run_command: "python3 main.py".into(),
            agent_status: "idle".into(),
            created_at: 1,
            updated_at: 1,
            chat_session_id: Some("lead".into()),
            archived: false,
        })
        .unwrap();
    let contract = RunContract {
        experiment_id: "exp".into(),
        revision: "abc".into(),
        command: "python3 main.py".into(),
        options: serde_json::json!({"backend":"local"}),
    };
    assert!(store
        .research_check_run("exp", Some("lead"), &contract, None)
        .is_err());
    store
        .research_prepare(&study.id, "execute", contract.clone())
        .unwrap();
    assert!(store
        .research_bind_task(&study.id, "execute", "operator")
        .is_err());
    approve(&store, &study, "G2");
    assert!(store
        .research_bind_task(&study.id, "execute", "operator")
        .is_err());
    approve(&store, &study, "G3");
    bind(&store, &study, "execute", "operator");
    assert!(store
        .research_check_run("exp", None, &contract, None)
        .is_err());
    let mut changed = contract.clone();
    changed.revision = "def".into();
    assert!(store
        .research_check_run("exp", Some("operator"), &changed, None)
        .is_err());
    changed = contract.clone();
    changed.options = serde_json::json!({"backend":"ssh"});
    assert!(store
        .research_check_run("exp", Some("operator"), &changed, None)
        .is_err());
    assert!(store
        .research_check_run("exp", Some("operator"), &contract, None)
        .is_ok());
    for (key, value) in [
        ("cpus", serde_json::json!(8)),
        ("mem", serde_json::json!("32G")),
    ] {
        let mut changed = contract.clone();
        changed.options[key] = value;
        assert!(store
            .research_check_run("exp", Some("operator"), &changed, None)
            .is_err());
    }
    {
        let _tx = store.begin_immediate().unwrap();
        store
            .research_check_run("exp", Some("operator"), &contract, Some("rolled-back"))
            .unwrap();
    }
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .task("execute")
        .unwrap()
        .run_ids
        .is_empty());
    {
        let tx = store.begin_immediate().unwrap();
        store
            .research_check_run("exp", Some("operator"), &contract, Some("real-run"))
            .unwrap();
        tx.commit().unwrap();
    }
    assert!(store
        .research_check_run("exp", Some("operator"), &contract, None)
        .is_err());
}
#[test]
fn stop_prevents_new_work_and_claims_require_real_runs() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");
    assert!(store
        .research_add_claim(
            &study.id,
            ClaimInput {
                text: "invented metric".into(),
                support: "experiment".into(),
                source: "made up".into(),
                location: None,
                run_id: Some("missing".into()),
                line_start: Some(1),
                line_end: Some(1),
                material_read_id: None,
                metric: None,
            }
        )
        .is_err());
    store
        .research_update(&study.id, |s| {
            s.status = "stopped".into();
            Ok(())
        })
        .unwrap();
    assert!(store
        .research_bind_task(&study.id, "design", "helper")
        .is_err());
}
#[test]
fn artifact_paths_reject_absolute_traversal_and_symlink_escape() {
    assert!(!safe_relative("/tmp/out"));
    assert!(!safe_relative("../out"));
    assert!(!safe_relative("C:\\out"));
    let dir = TestDir::new();
    let external = TestDir::new();
    std::fs::write(external.path().join("outside"), "secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(external.path().join("outside"), dir.path().join("escape"))
            .unwrap();
        assert!(inspect_artifact(dir.path(), "escape").is_err());
    }
    std::fs::write(dir.path().join("ok.md"), "ok").unwrap();
    let artifact = inspect_artifact(dir.path(), "ok.md").unwrap();
    assert_eq!(artifact.sha256, digest(b"ok"));
    assert_eq!(artifact.bytes, 2);
}
#[test]
fn lead_model_change_reaches_inheriting_experts_only() {
    let (_dir, store, study) = setup();
    let insert = |id: &str, harness: &str, model: Option<&str>| {
        store
            .conn
            .execute(
                "INSERT INTO chat_sessions(id,project_id,harness,model,created_at,updated_at) VALUES(?1,'project',?2,?3,1,1)",
                params![id, harness, model],
            )
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO research_sessions(session_id,study_id,task_id,version) VALUES(?1,?2,'task',1)",
                params![id, study.id],
            )
            .unwrap();
    };
    insert("inherited", "codex", Some("provider/a"));
    insert("unset", "codex", None);
    insert("explicit", "codex", Some("provider/c"));
    // A model id only means something on its own harness.
    insert("other-harness", "claude-code", Some("provider/a"));
    store
        .conn
        .execute(
            "INSERT INTO chat_sessions(id,project_id,harness,model,created_at,updated_at) VALUES('outsider','project','codex','provider/a',1,1)",
            [],
        )
        .unwrap();
    store
        .conn
        .execute(
            "UPDATE chat_sessions SET service_tier='priority' WHERE id='inherited'",
            [],
        )
        .unwrap();

    let changed = store
        .research_inherit_model(&study.id, "lead", "codex", Some("provider/a"), "provider/b")
        .unwrap();
    assert_eq!(changed, 2);
    let model = |id: &str| store.get_chat_session(id).unwrap().unwrap().model.clone();
    assert_eq!(model("inherited").as_deref(), Some("provider/b"));
    assert_eq!(model("unset").as_deref(), Some("provider/b"));
    // An explicit choice, another harness, and another study stay put.
    assert_eq!(model("explicit").as_deref(), Some("provider/c"));
    assert_eq!(model("other-harness").as_deref(), Some("provider/a"));
    assert_eq!(model("outsider").as_deref(), Some("provider/a"));
    // Changing a model is not activity: Recents ordering must not move.
    let inherited = store.get_chat_session("inherited").unwrap().unwrap();
    assert_eq!(inherited.service_tier, None);
    assert_eq!(inherited.updated_at, 1);
}
#[test]
fn quota_block_stops_dispatch_and_model_switch_resumes_the_team() {
    let (_dir, store, study) = setup();
    store.set_chat_session_model("lead", "provider/a").unwrap();
    for (id, model) in [
        ("inherited", Some("provider/a")),
        ("explicit", Some("provider/c")),
    ] {
        store
            .conn
            .execute(
                "INSERT INTO chat_sessions(id,project_id,harness,model,created_at,updated_at,parent_session_id) VALUES(?1,'project','codex',?2,1,1,'lead')",
                params![id, model],
            )
            .unwrap();
        store
            .conn
            .execute(
                "INSERT INTO research_sessions(session_id,study_id,task_id,version) VALUES(?1,?2,'task',1)",
                params![id, study.id],
            )
            .unwrap();
    }
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");

    assert!(store
        .research_block_model_usage("lead", "turn-late")
        .unwrap());
    let blocked = store.research_study(&study.id).unwrap();
    let block = blocked.model_block.clone().unwrap();
    assert_eq!(block.session_id, "lead");
    assert_eq!(block.model.as_deref(), Some("provider/a"));
    // A later consequence must not rewrite which failure the card explains.
    assert!(!store
        .research_block_model_usage("inherited", "turn-late")
        .unwrap());
    assert_eq!(
        store
            .research_study(&study.id)
            .unwrap()
            .model_block
            .unwrap()
            .session_id,
        "lead"
    );
    assert!(blocked
        .ready("design")
        .unwrap_err()
        .to_string()
        .contains("模型额度"));
    assert!(
        crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id)
            .unwrap()
            .is_empty()
    );

    // The watcher pauses within a tick; switching then resumes and rebinds.
    let version = blocked.plans.last().unwrap().version;
    store.research_pause(&study.id, version).unwrap();
    let switched = store
        .research_switch_model(&study.id, "provider/b", None, None)
        .unwrap();
    assert!(switched.lead_failed);
    assert_eq!(switched.block_created_at, block.created_at);
    let resumed = store.research_study(&study.id).unwrap();
    assert_eq!(resumed.status, "active");
    assert!(resumed.model_block.is_none());
    assert_eq!(
        store
            .get_chat_session("lead")
            .unwrap()
            .unwrap()
            .model
            .as_deref(),
        Some("provider/b")
    );
    assert_eq!(
        store
            .get_chat_session("inherited")
            .unwrap()
            .unwrap()
            .model
            .as_deref(),
        Some("provider/b")
    );
    assert_eq!(
        store
            .get_chat_session("explicit")
            .unwrap()
            .unwrap()
            .model
            .as_deref(),
        Some("provider/c")
    );
}
#[test]
fn late_failure_from_a_turn_started_before_the_switch_does_not_reblock() {
    let (_dir, store, study) = setup();
    store.set_chat_session_model("lead", "provider/a").unwrap();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");
    // 换模型之前就在跑的旧 turn（created_at 远小于真实时钟的 now_ms）。
    store
        .conn
        .execute(
            "INSERT INTO chat_turns(id,session_id,assistant_message_id,client_turn_id,request_hash,prepared_input,settings_json,state,delivery_state,created_at,updated_at) VALUES('turn-old','lead','m1','c1','hash','input','{}','running','unknown',100,100)",
            [],
        )
        .unwrap();
    store
        .research_block_model_usage("lead", "turn-old")
        .unwrap();
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .model_block
        .is_some());
    let version = store
        .research_study(&study.id)
        .unwrap()
        .plans
        .last()
        .map_or(0, |p| p.version);
    store.research_pause(&study.id, version).unwrap();
    store
        .research_switch_model(&study.id, "provider/b", None, None)
        .unwrap();
    // 换模型前已开始的 turn 迟到落地失败：不得归咎新模型、不得重新阻断。
    assert!(!store
        .research_block_model_usage("lead", "turn-old")
        .unwrap());
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .model_block
        .is_none());
    // 换模型之后开始的新 turn 失败仍然照常阻断。
    store
        .conn
        .execute(
            "INSERT INTO chat_turns(id,session_id,assistant_message_id,client_turn_id,request_hash,prepared_input,settings_json,state,delivery_state,created_at,updated_at) VALUES('turn-new','lead','m2','c2','hash','input','{}','running','unknown',99000000000000,99000000000000)",
            [],
        )
        .unwrap();
    assert!(store
        .research_block_model_usage("lead", "turn-new")
        .unwrap());
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .model_block
        .is_some());
}
#[test]
fn research_metrics_union_activity_and_scope_real_token_usage() {
    let (_dir, store, mut study) = setup();
    study.created_at = 1000;
    for session in ["expert", "unrelated"] {
        store.conn.execute("INSERT INTO chat_sessions(id,project_id,harness,created_at,updated_at,parent_session_id) VALUES(?1,'project','opencode',1000,5000,?2)",params![session,if session=="expert" {Some("lead")} else {None}]).unwrap();
    }
    store.conn.execute("INSERT INTO research_sessions(session_id,study_id,task_id,version) VALUES('expert',?1,'task',1)",[&study.id]).unwrap();
    for (session, input, output) in [
        ("lead", 100, 10),
        ("expert", 200, 20),
        ("unrelated", 10000, 10000),
    ] {
        let message = format!("message-{session}");
        let turn = format!("turn-{session}");
        store.conn.execute("INSERT INTO chat_messages(id,session_id,role,parts_json,created_at,completed_at) VALUES(?1,?2,'assistant','[]',1000,5000)",params![message,session]).unwrap();
        store.conn.execute("INSERT INTO chat_turns(id,session_id,assistant_message_id,client_turn_id,request_hash,prepared_input,settings_json,state,delivery_state,created_at,updated_at) VALUES(?1,?2,?3,?1,'hash','input','{}','completed','accepted',1000,5000)",params![turn,session,message]).unwrap();
        store.conn.execute("INSERT INTO chat_usage_executions(execution_id,turn_id,harness,report_id,suppressed) VALUES(?1,?1,'opencode',?1,1)",[&turn]).unwrap();
        store.conn.execute("INSERT INTO chat_usage_samples(execution_id,sample_id,harness,usage_json,complete) VALUES(?1,?1,'opencode',?2,1)",params![turn,serde_json::json!({"inputTokens":input,"outputTokens":output,"cacheReadTokens":50}).to_string()]).unwrap();
    }
    for (session, start, end, observed) in [
        ("lead", 1000, Some(2000), 2000),
        ("expert", 1500, Some(2500), 2500),
        ("lead", 3500, None, 4000),
        ("unrelated", 1000, Some(6000), 6000),
    ] {
        store.conn.execute("INSERT INTO chat_activity_spans(message_id,session_id,started_at,ended_at,observed_at,complete) VALUES(?1,?2,?3,?4,?5,1)",params![format!("message-{session}"),session,start,end,observed]).unwrap();
    }
    let metrics = store
        .research_metrics(&study, &["lead".into()], 5000)
        .unwrap();
    assert_eq!(metrics.active_duration_ms, Some(3000));
    assert!(metrics.active_duration_complete);
    assert_eq!(metrics.token_count, Some(330));
    assert!(metrics.token_count_complete);
    assert!(metrics.running);
    // A disconnected host stops at the last checkpoint, not server restart time.
    assert_eq!(
        store
            .research_metrics(&study, &[], 5000)
            .unwrap()
            .active_duration_ms,
        Some(2000)
    );
    study.status = "stopped".into();
    study.updated_at = 4200;
    let stopped = store
        .research_metrics(&study, &["lead".into()], 9000)
        .unwrap();
    assert_eq!(stopped.active_duration_ms, Some(2200));
    assert!(!stopped.running);
    store
        .conn
        .execute(
            "UPDATE chat_usage_samples SET complete=0 WHERE execution_id='turn-expert'",
            [],
        )
        .unwrap();
    assert!(
        !store
            .research_metrics(&study, &[], 9000)
            .unwrap()
            .token_count_complete
    );
    store
        .conn
        .execute(
            "DELETE FROM chat_activity_spans WHERE session_id='expert'",
            [],
        )
        .unwrap();
    let partial = store.research_metrics(&study, &[], 9000).unwrap();
    assert_eq!(partial.active_duration_ms, Some(1500));
    assert!(!partial.active_duration_complete);
    assert_eq!(partial.token_count, Some(330));
    // Missing historical timing must not erase newer measurements or be
    // fabricated from message timestamps (which include prompt holds).
    store
        .conn
        .execute("DELETE FROM chat_activity_spans", [])
        .unwrap();
    let historical = store.research_metrics(&study, &[], 9000).unwrap();
    assert_eq!(historical.active_duration_ms, None);
    assert!(!historical.active_duration_complete);
    assert_eq!(historical.token_count, Some(330));
}
#[test]
fn research_metrics_include_background_experiments_without_agent_turns() {
    let (_dir, store, mut study) = setup();
    study.created_at = 1000;
    study.plans.push(ResearchPlan {
        workflow_source: None,
        version: 1,
        material_ids: None,
        workflow: None,
        summary: "test".into(),
        tasks: vec![ResearchTask {
            spec: spec("execute", "as-experiment-operator", &[]),
            state: "running".into(),
            session_id: None,
            previous_sessions: vec![],
            attempts: 0,
            contract_batch: 0,
            pending_nudge: None,
            pending_nudge_turn_id: None,
            summary: None,
            artifacts: vec![],
            output_baseline: None,
            run_contract: None,
            run_ids: vec!["run".into()],
            previous_run_ids: vec![],
            evidence_digest: None,
            agent: None,
            verdict: None,
            rework_count: 0,
            rework_feedback: None,
            route_decision: None,
        }],
    });
    store.conn.execute("INSERT INTO runs(id,experiment_id,project_id,status,backend_json,created_at,updated_at) VALUES('run','exp','project','running','{}',2000,2500)",[]).unwrap();
    let metrics = store.research_metrics(&study, &[], 3000).unwrap();
    assert_eq!(metrics.active_duration_ms, Some(1000));
    assert!(metrics.running);
    study.status = "stopped".into();
    study.updated_at = 3500;
    let stopped = store.research_metrics(&study, &[], 9000).unwrap();
    assert_eq!(stopped.active_duration_ms, Some(1500));
    assert!(!stopped.running);
}
#[test]
fn plan_revision_inherits_completed_tasks_unless_force_rerun() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "designer");
    finish(&store, &study, "design");

    let mut v2 = plan();
    v2.summary = "revised review instructions without redoing design".into();
    v2.tasks[1].brief = "updated review brief".into();
    store.research_set_plan(&study.id, v2).unwrap();

    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.plan().unwrap().version, 2);
    assert_eq!(saved.task("design").unwrap().state, "completed");
    assert_eq!(
        saved.task("design").unwrap().session_id.as_deref(),
        Some("designer")
    );
    assert_eq!(saved.task("review").unwrap().state, "pending");

    approve(&store, &study, "G1");
    let saved = store.research_study(&study.id).unwrap();
    // Because `design` was inherited as completed, `review` is immediately ready!
    assert!(saved.ready("review").is_ok());

    // When forceRerun is explicitly set on `design`, neither `design` nor its downstream can be inherited.
    let mut v3 = plan();
    v3.tasks[0].force_rerun = true;
    store.research_set_plan(&study.id, v3).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("design").unwrap().state, "pending");
}
#[test]
fn task_retry_and_in_place_prepare_run_preserve_plan_version() {
    let (_dir, store, study) = setup();
    let mut p = plan();
    p.tasks
        .insert(1, spec("execute", "as-experiment-operator", &["design"]));
    p.tasks[2].depends_on = vec!["execute".into()];
    store.research_set_plan(&study.id, p).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "designer-1");
    store
        .research_finish(&study.id, "design", false, "transient failure".into())
        .unwrap();

    store.research_retry_task(&study.id, "design").unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.plan().unwrap().version, 1);
    assert_eq!(saved.task("design").unwrap().state, "pending");
    assert_eq!(saved.task("design").unwrap().attempts, 1);
    assert_eq!(
        saved.task("design").unwrap().previous_sessions,
        vec!["designer-1".to_string()]
    );
    assert!(saved.ready("design").is_ok());
    bind(&store, &study, "design", "designer-2");
    finish(&store, &study, "design");

    store
        .create_local_experiment(&LocalExperiment {
            id: "exp".into(),
            project_id: "project".into(),
            parent_experiment_id: None,
            slug: "exp".into(),
            branch_name: "main".into(),
            title: None,
            description: None,
            run_command: "python3 main.py".into(),
            agent_status: "idle".into(),
            created_at: 1,
            updated_at: 1,
            chat_session_id: Some("lead".into()),
            archived: false,
        })
        .unwrap();
    let contract1 = RunContract {
        experiment_id: "exp".into(),
        revision: "commit-1".into(),
        command: "python3 main.py".into(),
        options: serde_json::json!({"backend":"local"}),
    };
    store
        .research_prepare(&study.id, "execute", contract1)
        .unwrap();
    let contract2 = RunContract {
        experiment_id: "exp".into(),
        revision: "commit-2".into(),
        command: "python3 main.py".into(),
        options: serde_json::json!({"backend":"local"}),
    };
    // Updating the revision before running does not require a new plan version.
    store
        .research_prepare(&study.id, "execute", contract2.clone())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.plan().unwrap().version, 1);
    assert_eq!(
        saved.task("execute").unwrap().run_contract.as_ref(),
        Some(&contract2)
    );
}
#[test]
fn auto_dispatch_and_reconcile_advance_dag_waves_automatically() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");

    // Wave 1: `design` is automatically dispatched upon G1 approval.
    let wave1 = crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    assert_eq!(wave1.len(), 1);
    assert_eq!(wave1[0].0, "design");
    let design_session = &wave1[0].1;

    // Write `design.md` without calling `orx research finish` manually;
    // `on_research_spawn_finished` auto-finishes `design` and auto-dispatches `review`!
    let root = store.research_root(&study).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("design.md"), "# design\nverified").unwrap();
    let action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        design_session,
        false,
        Some("design completed".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::RetireSilently)
    ));
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("design").unwrap().state, "completed");
    assert_eq!(saved.task("review").unwrap().state, "running");
    let review_session = saved.task("review").unwrap().session_id.clone().unwrap();

    // Wave 2: `review` writes output and finishes -> auto-dispatches `audit`!
    std::fs::write(root.join("review.md"), "# review\nverified").unwrap();
    let action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &review_session,
        false,
        Some("review completed".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::RetireSilently)
    ));
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("review").unwrap().state, "completed");
    assert_eq!(saved.task("audit").unwrap().state, "running");
    let audit_session = saved.task("audit").unwrap().session_id.clone().unwrap();

    // Wave 3: `audit` finishes -> all tasks completed -> delivery seals automatically and lead is woken!
    std::fs::write(root.join("audit.md"), "# audit\nverified").unwrap();
    let action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &audit_session,
        false,
        Some("audit completed".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::WakeLead(text))
            if text.contains("全部任务均已完成或跳过") && text.contains("自动完成交付封存")
    ));
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.decisions.iter().any(|d| d.gate == "G4"
        && d.status == "approved"
        && d.approver.as_deref() == Some("system-auto")));
}
#[test]
fn experiment_retry_requires_fresh_approval_for_identical_contract_and_recovers_from_rejection() {
    let (_dir, store, study) = setup();
    let mut p = plan();
    p.tasks
        .insert(1, spec("execute", "as-experiment-operator", &["design"]));
    p.tasks[2].depends_on = vec!["execute".into()];
    store.research_set_plan(&study.id, p).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "designer");
    finish(&store, &study, "design");

    store
        .create_local_experiment(&LocalExperiment {
            id: "exp".into(),
            project_id: "project".into(),
            parent_experiment_id: None,
            slug: "exp".into(),
            branch_name: "main".into(),
            title: None,
            description: None,
            run_command: "python3 main.py".into(),
            agent_status: "idle".into(),
            created_at: 1,
            updated_at: 1,
            chat_session_id: Some("lead".into()),
            archived: false,
        })
        .unwrap();
    let contract = RunContract {
        experiment_id: "exp".into(),
        revision: "commit-same".into(),
        command: "python3 main.py".into(),
        options: serde_json::json!({"backend":"local"}),
    };
    store
        .research_prepare(&study.id, "execute", contract.clone())
        .unwrap();

    // Reject G2 on first batch, then re-prepare with the exact same contract:
    // must mark the rejected decision as "superseded" (preserving audit history) and create a new pending G2/G3!
    let saved = store.research_study(&study.id).unwrap();
    let g2 = saved
        .decisions
        .iter()
        .find(|d| d.gate == "G2" && d.status == "pending")
        .unwrap();
    store
        .research_decide(&study.id, &g2.id, &g2.scope_hash, false, "rejected".into())
        .unwrap();
    store
        .research_prepare(&study.id, "execute", contract.clone())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved
        .decisions
        .iter()
        .any(|d| d.gate == "G2" && d.status == "pending"));
    assert!(!saved.decisions.iter().any(|d| d.status == "rejected"));
    assert!(saved.decisions.iter().any(|d| d.gate == "G2"
        && d.status == "superseded"
        && d.reason.as_deref() == Some("rejected")));

    // Approve G2 and G3 for this batch, run the experiment, and fail the task.
    approve(&store, &study, "G2");
    approve(&store, &study, "G3");
    bind(&store, &study, "execute", "op-1");
    store.conn.execute("INSERT INTO runs(id,experiment_id,project_id,status,backend_json,created_at,updated_at) VALUES('run-1','exp','project','failed','{}',1,2)",[]).unwrap();
    store
        .research_check_run("exp", Some("op-1"), &contract, Some("run-1"))
        .unwrap();
    store
        .research_finish(&study.id, "execute", false, "transient gpu failure".into())
        .unwrap();

    // Re-prepare with the EXACT SAME contract: must NOT reuse the old G2/G3 approval!
    store
        .research_prepare(&study.id, "execute", contract.clone())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.ready("execute").is_err());
    assert!(saved
        .decisions
        .iter()
        .any(|d| d.gate == "G2" && d.status == "pending"));
    assert!(saved
        .decisions
        .iter()
        .any(|d| d.gate == "G3" && d.status == "pending"));

    // Only after approving the new batch's G2/G3 does `execute` become ready again.
    approve(&store, &study, "G2");
    approve(&store, &study, "G3");
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.ready("execute").is_ok());

    // When a run succeeds (`status = 'done'`) and only the operator report is missing,
    // `research_retry_task` preserves `run_contract`, `run_ids`, and the approved G2/G3!
    bind(&store, &study, "execute", "op-2");
    store.conn.execute("INSERT INTO runs(id,experiment_id,project_id,status,backend_json,created_at,updated_at) VALUES('run-2','exp','project','starting','{}',3,4)",[]).unwrap();
    store
        .research_check_run("exp", Some("op-2"), &contract, Some("run-2"))
        .unwrap();
    // Verify automatic `chat_run_wakeups` registration for live experiment run!
    let has_wakeup: bool = store
        .conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_run_wakeups WHERE run_id='run-2' AND chat_session_id='op-2' AND state='pending')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(has_wakeup);
    store
        .conn
        .execute("UPDATE runs SET status='done' WHERE id='run-2'", [])
        .unwrap();
    store
        .research_finish(&study.id, "execute", false, "crashed before report".into())
        .unwrap();
    store.research_retry_task(&study.id, "execute").unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("execute").unwrap().run_ids, vec!["run-2"]);
    assert!(saved.task("execute").unwrap().run_contract.is_some());
    assert!(saved.ready("execute").is_ok());

    // Multi-experiment isolation: a plan with two experiment tasks (`execute` and `execute-b`)
    // must NOT supersede `execute`'s G2/G3 when `execute-b` runs `prepare-run`!
    let mut two_exp_plan = plan();
    two_exp_plan
        .tasks
        .insert(1, spec("execute", "as-experiment-operator", &["design"]));
    two_exp_plan
        .tasks
        .insert(2, spec("execute-b", "as-experiment-operator", &["design"]));
    two_exp_plan.tasks[3].depends_on = vec!["execute".into(), "execute-b".into()];
    store.research_set_plan(&study.id, two_exp_plan).unwrap();
    approve(&store, &study, "G1");
    store
        .create_local_experiment(&LocalExperiment {
            id: "exp-b".into(),
            project_id: "project".into(),
            parent_experiment_id: None,
            slug: "exp-b".into(),
            branch_name: "main".into(),
            title: None,
            description: None,
            run_command: "python3 eval.py".into(),
            agent_status: "idle".into(),
            created_at: 2,
            updated_at: 2,
            chat_session_id: Some("lead".into()),
            archived: false,
        })
        .unwrap();
    let contract_b = RunContract {
        experiment_id: "exp-b".into(),
        revision: "commit-b".into(),
        command: "python3 eval.py".into(),
        options: serde_json::json!({"backend":"local"}),
    };
    store
        .research_prepare(&study.id, "execute", contract.clone())
        .unwrap();
    approve(&store, &study, "G2");
    approve(&store, &study, "G3");
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .ready("execute")
        .is_ok());

    // Preparing `execute-b` must leave `execute`'s approved G2/G3 intact!
    store
        .research_prepare(&study.id, "execute-b", contract_b.clone())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.ready("execute").is_ok());
    assert!(saved.ready("execute-b").is_err());
}
#[test]
fn stale_session_cannot_finish_or_fail_rebound_task_and_active_session_blocks_retry() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");

    let wave1 = crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    let first_session = wave1[0].1.clone();

    // While `first_session` is still an active unfinished spawn, manual retry is rejected.
    assert!(store
        .research_retry_task(&study.id, "design")
        .unwrap_err()
        .to_string()
        .contains("仍在执行中"));

    // 1st normal completion without writing `design.md` -> triggers L1 In-Session Nudge (`NudgeHelper`),
    // keeping `first_session` bound to the task and persisting `pending_nudge`.
    let nudge_action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &first_session,
        false,
        Some("forgot to write file".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        nudge_action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::NudgeHelper(ref text))
            if text.contains("design.md")
    ));
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(
        saved.task("design").unwrap().session_id.as_deref(),
        Some(first_session.as_str())
    );
    assert!(saved.task("design").unwrap().pending_nudge.is_some());
    assert_eq!(saved.task("design").unwrap().attempts, 1);

    // Simulate a process crash/restart AFTER persisting `pending_nudge` and BEFORE sending the message
    // (even if `interrupted = true` is passed on restart): must resume delivering `NudgeHelper`
    // without failing the task or incrementing `attempts`!
    let restart_action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &first_session,
        true,
        None,
        false,
    )
    .unwrap();
    assert!(matches!(
        restart_action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::NudgeHelper(ref text))
            if text.contains("design.md")
    ));
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("design").unwrap().state, "running");
    assert_eq!(saved.task("design").unwrap().attempts, 1);

    // Deterministic crash window test ("准入后、后台任务真正启动前崩溃重启"):
    // 1. Nudge turn `turn-nudge-1` is admitted (`state = 'preparing'`, `attempt_count = 0`),
    //    binding `pending_nudge_turn_id = Some("turn-nudge-1")` in the same transaction,
    //    while keeping `pending_nudge` intact and `finished_at` non-null until execution actually begins.
    store
        .admit_chat_turn(
            None,
            &crate::store::StoredChatTurn {
                id: "turn-nudge-1".into(),
                session_id: first_session.clone(),
                user_message_id: None,
                assistant_message_id: "msg-nudge-1".into(),
                client_turn_id: "ct-nudge-1".into(),
                request_hash: "hash-nudge-1".into(),
                prepared_input: "nudge".into(),
                settings_json: "{}".into(),
                state: "preparing".into(),
                delivery_state: "not_sent".into(),
                attempt_count: 0,
                next_retry_at: None,
                error_kind: None,
                error_message: None,
                recovery_action: None,
                recovered_by_turn_id: None,
                created_at: 10,
                updated_at: 10,
            },
        )
        .unwrap();
    // Even if `research_mark_nudge_delivered` runs while `turn-nudge-1` is still in `preparing` (`attempt_count = 0`),
    // it must NOT clear `pending_nudge` or `finished_at` before the turn actually starts executing!
    store
        .research_mark_nudge_delivered(&first_session, Some("turn-nudge-1"))
        .unwrap();
    assert!(store
        .get_chat_spawn(&first_session)
        .unwrap()
        .unwrap()
        .finished_at
        .is_some());
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.task("design").unwrap().pending_nudge.is_some());
    assert_eq!(
        saved
            .task("design")
            .unwrap()
            .pending_nudge_turn_id
            .as_deref(),
        Some("turn-nudge-1")
    );

    // Simulate crash & startup reconciliation before `turn-nudge-1` ever started running:
    store.reconcile_unfinished_chat_turns().unwrap();
    let interrupted_after_admit_crash = store
        .get_chat_spawn(&first_session)
        .unwrap()
        .is_some_and(|row| row.finished_at.is_none());
    assert!(!interrupted_after_admit_crash);
    let recover_action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &first_session,
        interrupted_after_admit_crash,
        None,
        true,
    )
    .unwrap();
    assert!(matches!(
        recover_action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::NudgeHelper(ref text))
            if text.contains("design.md")
    ));
    assert_eq!(
        store
            .research_study(&study.id)
            .unwrap()
            .task("design")
            .unwrap()
            .attempts,
        1
    );

    // Deterministic race test ("轮次真正开始执行后确认投递 + 新轮次先结束、投递确认后执行"):
    // 2. Re-admitted nudge turn `turn-nudge-2` actually starts executing (`update_chat_turn_progress`),
    //    which atomically clears `pending_nudge` and sets `finished_at = NULL` in one transaction.
    store
        .admit_chat_turn(
            None,
            &crate::store::StoredChatTurn {
                id: "turn-nudge-2".into(),
                session_id: first_session.clone(),
                user_message_id: None,
                assistant_message_id: "msg-nudge-2".into(),
                client_turn_id: "ct-nudge-2".into(),
                request_hash: "hash-nudge-2".into(),
                prepared_input: "nudge".into(),
                settings_json: "{}".into(),
                state: "preparing".into(),
                delivery_state: "not_sent".into(),
                attempt_count: 0,
                next_retry_at: None,
                error_kind: None,
                error_message: None,
                recovery_action: None,
                recovered_by_turn_id: None,
                created_at: 20,
                updated_at: 20,
            },
        )
        .unwrap();
    store
        .update_chat_turn_progress("turn-nudge-2", "running", "not_sent", 1, None)
        .unwrap();
    assert!(store
        .get_chat_spawn(&first_session)
        .unwrap()
        .unwrap()
        .finished_at
        .is_none());
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .task("design")
        .unwrap()
        .pending_nudge
        .is_none());

    // 3. `turn-nudge-2` finishes quickly (`state = 'completed'`) and stamps `finished_at`
    //    BEFORE the caller's post-await `research_mark_nudge_delivered` / `reopen_chat_spawn` runs.
    store.complete_chat_turn("turn-nudge-2").unwrap();
    store.mark_chat_spawn_finished(&first_session).unwrap();
    assert!(store
        .get_chat_spawn(&first_session)
        .unwrap()
        .unwrap()
        .finished_at
        .is_some());

    // 4. Late delivery confirmations arrive for `turn-nudge-2`: they must NOT wipe `finished_at`!
    store
        .research_mark_nudge_delivered(&first_session, Some("turn-nudge-2"))
        .unwrap();
    store
        .reopen_chat_spawn(&first_session, Some("turn-nudge-2"))
        .unwrap();
    let interrupted_after_late_confirm = store
        .get_chat_spawn(&first_session)
        .unwrap()
        .is_some_and(|row| row.finished_at.is_none());
    assert!(!interrupted_after_late_confirm);

    // 5. Next watcher check sees `interrupted == false` and escalates to L2 retry (`second_session`).
    let action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &first_session,
        interrupted_after_late_confirm,
        Some("still forgot to write file".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::RetireSilently)
    ));
    let saved = store.research_study(&study.id).unwrap();
    let second_session = saved.task("design").unwrap().session_id.clone().unwrap();
    assert_ne!(first_session, second_session);
    assert_eq!(saved.task("design").unwrap().state, "running");

    // Now a late/duplicate callback for `first_session` arrives: it must retire silently
    // without failing or finishing `second_session`'s running task!
    let stale_action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &first_session,
        false,
        Some("stale failure".into()),
        true,
    )
    .unwrap();
    assert!(matches!(
        stale_action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::RetireSilently)
    ));
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("design").unwrap().state, "running");
    assert_eq!(
        saved.task("design").unwrap().session_id.as_deref(),
        Some(second_session.as_str())
    );
}
#[test]
fn delivery_seals_automatically_and_post_delivery_drift_stays_a_notice() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, plan()).unwrap();
    approve(&store, &study, "G1");
    let root = store.research_root(&study).unwrap();
    std::fs::create_dir_all(&root).unwrap();

    let wave1 = crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    std::fs::write(root.join("design.md"), "# design\nv1").unwrap();
    crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &wave1[0].1,
        false,
        Some("done".into()),
        false,
    )
    .unwrap();

    let review_session = store
        .research_study(&study.id)
        .unwrap()
        .task("review")
        .unwrap()
        .session_id
        .clone()
        .unwrap();
    std::fs::write(root.join("review.md"), "# review\nv1").unwrap();
    crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &review_session,
        false,
        Some("done".into()),
        false,
    )
    .unwrap();

    let audit_session = store
        .research_study(&study.id)
        .unwrap()
        .task("audit")
        .unwrap()
        .session_id
        .clone()
        .unwrap();
    std::fs::write(root.join("audit.md"), "# audit\nv1").unwrap();

    // First let `audit` finish cleanly so delivery seals automatically.
    let clean_action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &audit_session,
        false,
        Some("done".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        clean_action,
        Some(crate::commands::research_dispatch::ResearchWakeAction::WakeLead(ref text))
            if text.contains("系统已自动完成交付封存")
    ));
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .decisions
        .iter()
        .any(|d| d.gate == "G4" && d.status == "approved"));

    // Now tamper with `design.md` AFTER the delivery sealed: the sealed package stays
    // frozen and the drift surfaces as a notice instead of revoking the delivery.
    std::fs::write(root.join("design.md"), "# design\ntampered after G4").unwrap();

    let action = crate::commands::research_dispatch::on_research_spawn_finished(
        &store,
        &audit_session,
        false,
        Some("done".into()),
        false,
    )
    .unwrap();
    match action {
        Some(crate::commands::research_dispatch::ResearchWakeAction::WakeLead(text)) => {
            assert!(text.contains("工作区文件在交付后有改动"));
            assert!(!text.contains("最终交付校验未通过"));
        }
        other => panic!("expected WakeLead with delivery drift notice, got {other:?}"),
    }
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved
        .decisions
        .iter()
        .any(|d| d.gate == "G4" && d.status == "approved"));
    assert!(saved.delivery_notice.is_some());
}

include!("../research_debt_tests.rs");
include!("../research_plan_tests.rs");
include!("../research_evidence_tests.rs");
include!("../research_claim_tests.rs");
include!("../material_read_event_tests.rs");
include!("../research_material_citation_tests.rs");
include!("../research_metric_citation_tests.rs");
include!("../research_delivery_tests.rs");
include!("../research_delivery_snapshot_tests.rs");
include!("../research_archive_retention_tests.rs");
include!("../research_material_tests.rs");
include!("../research_lifecycle_tests.rs");
include!("../research_file_tests.rs");
include!("../research_aggregate_tests.rs");
include!("../research_settlement_tests.rs");
include!("../research_orchestration_tests.rs");
