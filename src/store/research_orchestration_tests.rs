// 输入绑定、任务确认（G5）、结论把关与有界返工的编排语义测试。

fn finish_with_verdict(store: &Store, study: &Study, task: &str, verdict: &str, reasons: &[&str]) {
    let root = store.research_root(study).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join(format!("{task}.md")),
        format!("# {task}\nreal output"),
    )
    .unwrap();
    let reasons_json = reasons
        .iter()
        .map(|reason| format!("\"{reason}\""))
        .collect::<Vec<_>>()
        .join(",");
    std::fs::write(
        root.join(format!("{task}.md.verdict.json")),
        format!("{{\"verdict\":\"{verdict}\",\"reasons\":[{reasons_json}]}}"),
    )
    .unwrap();
    store
        .research_finish(&study.id, task, true, "checked".into())
        .unwrap();
}

#[test]
fn plan_rejects_transitively_redundant_dependencies() {
    // audit 经 review 已在 design 下游：再直连 design 是画布上的平行重复线，校验拦下。
    let mut input = plan();
    input.tasks[2].depends_on = vec!["review".into(), "design".into()];
    let error = validate_plan(&input, "team").unwrap_err().to_string();
    assert!(error.contains("重复依赖"), "{error}");
    // 「任一完成即继续」的汇合靠直接连线提前放行，语义不同，不参与化简。
    input.tasks[2].wait_for = "any".into();
    assert!(validate_plan(&input, "team").is_ok());
    // 分流选项再直连分流的上游同样算冗余（分流出线本身豁免，指向它的入线不豁免）。
    let mut routed = judged_plan("");
    routed.tasks[3].depends_on = vec!["fork".into(), "papers".into()];
    assert!(validate_plan(&routed, "team").is_err());
}

#[test]
fn plan_inputs_must_reference_upstream_outputs() {
    let mut input = plan();
    // 间接上游（design 经 review 可达）的产物可以直接绑定，不再要求直接前置。
    input.tasks[2].inputs = vec!["design.md".into()];
    assert!(validate_plan(&input, "team").is_ok());
    input.tasks[2].inputs = vec!["review.md".into()];
    assert!(validate_plan(&input, "team").is_ok());
    // 下游任务的产物不是上游：仍然拒绝。
    let mut downstream_input = plan();
    downstream_input.tasks[1].inputs = vec!["audit.md".into()];
    assert!(validate_plan(&downstream_input, "team").is_err());
    input.tasks[2].inputs = vec!["review.md".into(), "review.md".into()];
    assert!(validate_plan(&input, "team").is_err());
}

#[test]
fn rework_config_requires_gating_bounds_and_non_operator() {
    let mut input = plan();
    input.tasks[1].max_rework = 2;
    assert!(validate_plan(&input, "team").is_err());
    input.tasks[1].gate_downstream = true;
    assert!(validate_plan(&input, "team").is_ok());
    input.tasks[1].max_rework = crate::store::research::MAX_REWORK + 1;
    assert!(validate_plan(&input, "team").is_err());
    let mut operator_gates = plan();
    operator_gates
        .tasks
        .insert(1, spec("execute", "as-experiment-operator", &["design"]));
    // 插入后 execute 位于 tasks[1]；实验执行者不能开启结论把关。
    operator_gates.tasks[1].gate_downstream = true;
    assert!(validate_plan(&operator_gates, "team").is_err());
}

#[test]
fn gated_finish_requires_a_verdict_sidecar_and_blocks_downstream() {
    let (_dir, store, study) = setup();
    let mut input = plan();
    input.tasks[1].gate_downstream = true;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s2");
    let root = store.research_root(&study).unwrap();
    std::fs::write(root.join("review.md"), "# review").unwrap();
    // 缺少结论文件、阻塞缺少原因都必须被拒绝。
    assert!(store
        .research_finish(&study.id, "review", true, "done".into())
        .is_err());
    std::fs::write(
        root.join("review.md.verdict.json"),
        r#"{"verdict":"blocked","reasons":[]}"#,
    )
    .unwrap();
    assert!(store
        .research_finish(&study.id, "review", true, "done".into())
        .is_err());
    std::fs::write(
        root.join("review.md.verdict.json"),
        r#"{"verdict":"blocked","reasons":["第 2 节缺少对照"]}"#,
    )
    .unwrap();
    store
        .research_finish(&study.id, "review", true, "done".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let verdict = saved.task("review").unwrap().verdict.as_ref().unwrap();
    assert_eq!(verdict.status, "blocked");
    assert!(!verdict.sha256.is_empty());
    let error = saved.ready("audit").unwrap_err().to_string();
    assert!(error.contains("阻塞"));
    assert!(error.contains("review"));
}

#[test]
fn pass_verdict_allows_downstream_and_blocked_verdict_refuses_delivery() {
    let (_dir, store, study) = setup();
    let mut input = plan();
    input.tasks[2].gate_downstream = true;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s2");
    finish_with_verdict(&store, &study, "review", "pass", &[]);
    let saved = store.research_study(&study.id).unwrap();
    // review 未启用结论把关，即使写了结论文件也不参与验收。
    assert!(saved.task("review").unwrap().verdict.is_none());
    assert!(saved.ready("audit").is_ok());
    // 审计任务启用门控并给出阻塞结论后，全部任务已完成但交付必须被拒绝。
    bind(&store, &study, "audit", "s3");
    finish_with_verdict(&store, &study, "audit", "blocked", &["引用定位缺失"]);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(
        saved
            .task("audit")
            .unwrap()
            .verdict
            .as_ref()
            .unwrap()
            .status,
        "blocked"
    );
    let error = match store.research_prepare_delivery(&saved) {
        Err(error) => error.to_string(),
        Ok(_) => panic!("blocked verdict must refuse delivery"),
    };
    assert!(error.contains("阻塞"));
}

#[test]
fn blocked_verdict_triggers_bounded_rework_with_feedback() {
    let (_dir, store, study) = setup();
    let mut input = plan();
    input.tasks[1].gate_downstream = true;
    input.tasks[1].max_rework = 2;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    // 第 1 轮阻塞：设计与审稿一起重置，设计携带返工意见。
    bind(&store, &study, "review", "s2");
    finish_with_verdict(&store, &study, "review", "blocked", &["缺少对照"]);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("review").unwrap().state, "pending");
    assert_eq!(saved.task("review").unwrap().rework_count, 1);
    assert!(saved
        .task("review")
        .unwrap()
        .previous_sessions
        .contains(&"s2".into()));
    assert_eq!(saved.task("design").unwrap().state, "pending");
    assert!(saved
        .task("design")
        .unwrap()
        .rework_feedback
        .as_deref()
        .unwrap()
        .contains("缺少对照"));
    assert!(saved.ready("audit").is_err());
    // 第 2 轮阻塞：达到上限的临界值，仍自动返工。
    bind(&store, &study, "design", "s3");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s4");
    finish_with_verdict(&store, &study, "review", "blocked", &["仍旧缺少对照"]);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("review").unwrap().rework_count, 2);
    // 第 3 轮阻塞：预算用完，保持已完成并写入升级提示。
    bind(&store, &study, "design", "s5");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s6");
    finish_with_verdict(&store, &study, "review", "blocked", &["依然缺少对照"]);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("review").unwrap().state, "completed");
    assert_eq!(saved.task("review").unwrap().rework_count, 2);
    assert!(saved
        .task("review")
        .unwrap()
        .summary
        .as_deref()
        .unwrap()
        .contains("返工上限（2 轮）已用完"));
    // 升级后设计不再被反复重置。
    assert_eq!(saved.task("design").unwrap().state, "completed");
    assert!(saved.ready("audit").is_err());
}

#[test]
fn requires_approval_blocks_dispatch_until_gate_approved() {
    let (_dir, store, study) = setup();
    let mut input = plan();
    input.tasks[1].requires_approval = true;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s2");
    finish(&store, &study, "review");
    let saved = store.research_study(&study.id).unwrap();
    let gate_id = crate::store::research::Study::task_gate_id("review");
    let decision = saved
        .decisions
        .iter()
        .rev()
        .find(|d| d.gate == gate_id)
        .unwrap();
    assert_eq!(decision.status, "pending");
    assert!(saved.ready("audit").is_err());
    store
        .research_decide(
            &study.id,
            &decision.id,
            &decision.scope_hash,
            true,
            "approved".into(),
        )
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.ready("audit").is_ok());
}

#[test]
fn plan_revision_inherits_inputs_and_re_requests_task_approval() {
    let (_dir, store, study) = setup();
    let mut input = plan();
    input.tasks[1].requires_approval = true;
    store.research_set_plan(&study.id, input.clone()).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s2");
    finish(&store, &study, "review");
    approve(
        &store,
        &study,
        &crate::store::research::Study::task_gate_id("review"),
    );
    // 相同提交去重；仅 review 的输入变化 → review 重跑、design 继承。
    let (_, deduplicated) = store
        .research_set_plan_idempotent(&study.id, input.clone())
        .unwrap();
    assert!(deduplicated);
    let mut revised = input.clone();
    revised.tasks[1].inputs = vec!["design.md".into()];
    let (version, deduplicated) = store
        .research_set_plan_idempotent(&study.id, revised)
        .unwrap();
    assert!(!deduplicated);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.plan().unwrap().version, version);
    assert_eq!(saved.task("design").unwrap().state, "completed");
    assert_eq!(saved.task("review").unwrap().state, "pending");
    // 新版本下重新完成 review 后，需要重新批准任务确认才能放行下游。
    let gate_id = crate::store::research::Study::task_gate_id("review");
    let stale = saved
        .decisions
        .iter()
        .filter(|d| d.gate == gate_id && d.version == version)
        .all(|d| d.status != "pending");
    assert!(stale);
}

#[test]
fn dispatch_prompt_injects_inputs_verdict_and_feedback() {
    let (_dir, store, study) = setup();
    let mut input = plan();
    input.tasks[1].inputs = vec!["design.md".into()];
    input.tasks[1].gate_downstream = true;
    input.tasks[1].max_rework = 1;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    bind(&store, &study, "review", "s2");
    finish_with_verdict(&store, &study, "review", "blocked", &["缺少对照"]);
    let saved = store.research_study(&study.id).unwrap();
    // 被返工的设计任务：提示词携带返工意见。
    let entry = saved.task("design").unwrap();
    let prompt =
        crate::commands::research_dispatch::task_dispatch_prompt(&store, &saved, entry).unwrap();
    assert!(prompt.contains("返工意见"));
    // 审稿任务：提示词携带输入产物哈希与结论把关要求。
    let entry = saved.task("review").unwrap();
    let prompt =
        crate::commands::research_dispatch::task_dispatch_prompt(&store, &saved, entry).unwrap();
    assert!(prompt.contains("design.md（sha256 前 12 位："));
    assert!(prompt.contains("review.md.verdict.json"));
    assert!(prompt.contains("结论把关"));
} // —— 条件分流、汇合与跳过（批次一，2026-11-16 方案）——

/// 分流测试的标准任务表：design（结论把关）→ brancher（按结论分流）
/// → 成立走 fixpath（综合），不成立走 retrypath（改大纲），
/// 审稿在汇合点之后收束两条分支（跳过的一侧视为已满足），审计收尾。
fn route_plan() -> PlanInput {
    let mut design = spec("design", "as-experiment-designer", &["strategy"]);
    design.gate_downstream = true;
    let brancher = route_spec(
        "brancher",
        &["design"],
        RouteSpec {
            on: "verdict".into(),
            source: "design.md".into(),
            verdict_is: "blocked".into(),
            default_branch: String::new(),
            ..Default::default()
        },
    );
    let mut fixpath = branch_spec("fixpath", "as-research-synthesizer", &["brancher"], "then");
    let mut retrypath = branch_spec("retrypath", "as-outline-architect", &["brancher"], "else");
    let mut review = spec(
        "review",
        "as-independent-reviewer",
        &["fixpath", "retrypath"],
    );
    let mut audit = spec("audit", "as-quality-citation-auditor", &["review"]);
    fixpath.brief = "备用综合".into();
    retrypath.brief = "改写大纲".into();
    review.brief = "审稿".into();
    audit.brief = "审计收束".into();
    PlanInput {
        workflow: None,
        summary: "verdict routing baseline".into(),
        tasks: vec![
            spec("strategy", "as-literature-strategist", &[]),
            design,
            brancher,
            fixpath,
            retrypath,
            review,
            audit,
        ],
    }
}

fn run_route_plan(store: &Store, study: &Study) {
    store.research_set_plan(&study.id, route_plan()).unwrap();
    approve(store, study, "G1");
}

fn route_spec(id: &str, deps: &[&str], route: RouteSpec) -> TaskSpec {
    TaskSpec {
        id: id.into(),
        role: String::new(),
        brief: format!("分流 {id}"),
        depends_on: deps.iter().map(|d| (*d).into()).collect(),
        outputs: vec![],
        force_rerun: false,
        inputs: vec![],
        requires_approval: false,
        gate_downstream: false,
        max_rework: 0,
        kind: "route".into(),
        route: Some(route),
        route_branch: String::new(),
        wait_for: String::new(),
        retired_for_each: None,
        retired_wait_step: None,
    }
}

fn branch_spec(id: &str, role: &str, deps: &[&str], branch: &str) -> TaskSpec {
    let mut task = spec(id, role, deps);
    task.route_branch = branch.into();
    task
}

#[test]
fn an_incomplete_route_is_saveable_as_a_draft_but_not_as_a_plan() {
    let mut design = spec("design", "as-experiment-designer", &[]);
    design.gate_downstream = true;
    let brancher = route_spec(
        "brancher",
        &["design"],
        RouteSpec {
            on: "verdict".into(),
            source: "design.md".into(),
            verdict_is: "pass".into(),
            default_branch: "else".into(),
            ..Default::default()
        },
    );
    let draft = crate::workflow::WorkflowDraftInput {
        name: "正在连分支的草稿".into(),
        objective: String::new(),
        summary: String::new(),
        workflow: "custom".into(),
        tasks: vec![design, brancher],
        positions: std::collections::HashMap::new(),
        viewport: None,
        frames: Vec::new(),
        expert_ids: Vec::new(),
        system_links: Vec::new(),
    };
    // 画布自动保存允许草稿暂时不完整，否则刚拖入分流就会把编辑器卡在“保存失败”。
    crate::workflow::validate_draft(&draft).expect("草稿应可保存");
    // 提交计划时仍必须补齐两条分支。
    let plan = PlanInput {
        workflow: None,
        summary: String::new(),
        tasks: draft.tasks.clone(),
    };
    assert!(validate_plan(&plan, "team").is_err());
}

#[test]
fn reviewer_may_be_followed_by_a_human_task() {
    // 审稿之后接人工定稿、分流或成稿是工作流的常见编排；审查独立性只要求
    // 至少一个待审材料上游，不能把下游的非审查任务也当成必须的祖先。
    let mut input = PlanInput {
        workflow: None,
        summary: "review then human".into(),
        tasks: vec![
            spec("strategy", "as-literature-strategist", &[]),
            spec("review", "as-independent-reviewer", &["strategy"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
            human_spec("approve", &["audit"], "approval.md"),
        ],
    };
    input.tasks[1].gate_downstream = true;
    validate_plan(&input, "team").expect("审稿后接人工任务应保持合法");
}

#[test]
fn route_plans_fail_validation_without_two_branches_or_valid_source() {
    let mut input = route_plan();
    if let Err(error) = validate_plan(&input, "team") {
        panic!("baseline route plan invalid: {error}");
    }
    // 来源任务未开启结论把关：分流没有可读取的结论。
    input.tasks[1].gate_downstream = false;
    assert!(validate_plan(&input, "team").is_err());
    input.tasks[1].gate_downstream = true;
    // 分流节点不能选专家、不能产出文件、不能没有前置。
    let mut with_role = input.clone();
    with_role.tasks[2].role = "as-research-synthesizer".into();
    assert!(validate_plan(&with_role, "team").is_err());
    let mut with_outputs = input.clone();
    with_outputs.tasks[2].outputs = vec!["route.md".into()];
    assert!(validate_plan(&with_outputs, "team").is_err());
    let mut no_deps = input.clone();
    no_deps.tasks[2].depends_on = vec![];
    assert!(validate_plan(&no_deps, "team").is_err());
    // 条件来源必须来自上游任务的产物：下游任务的产物仍然拒绝。
    let mut foreign_source = input.clone();
    foreign_source.tasks[2].route.as_mut().unwrap().source = "review.md".into();
    assert!(validate_plan(&foreign_source, "team").is_err());
    // 间接上游的产物现在可以作为条件来源，不再要求直接前置：
    // 给 strategy 补一个前置以满足「把关需要前置」，它的产物经 design 可达 brancher。
    let mut ancestor_source = input.clone();
    ancestor_source.tasks.insert(0, spec("collect", "as-literature-strategist", &[]));
    ancestor_source.tasks[1].depends_on = vec!["collect".into()];
    ancestor_source.tasks[1].gate_downstream = true;
    ancestor_source.tasks[3].route.as_mut().unwrap().source = "strategy.md".into();
    assert!(validate_plan(&ancestor_source, "team").is_ok());
    // 「成立」与「不成立」两条分支都必须存在（不成立即默认出口）。
    let mut missing_else = input.clone();
    missing_else.tasks[4].route_branch = "then".into();
    assert!(validate_plan(&missing_else, "team").is_err());
    // 分支标记只能挂在分流的直接下游。
    let mut stray_branch = input.clone();
    stray_branch.tasks[5].route_branch = "then".into();
    assert!(validate_plan(&stray_branch, "team").is_err());
    // 失败分流不选来源产物或结论值。
    let mut failure_route = input.clone();
    failure_route.tasks[2].route = Some(RouteSpec {
        on: "failure".into(),
        source: String::new(),
        verdict_is: String::new(),
        default_branch: String::new(),
        ..Default::default()
    });
    assert!(validate_plan(&failure_route, "team").is_ok());
    let mut failure_with_source = failure_route.clone();
    failure_with_source.tasks[2].route.as_mut().unwrap().source = "design.md".into();
    assert!(validate_plan(&failure_with_source, "team").is_err());
    // 汇合「任一完成」至少要两条前置连线。
    let mut join_one = input.clone();
    join_one.tasks[4].wait_for = "any".into();
    assert!(validate_plan(&join_one, "team").is_err());
    join_one.tasks[4].depends_on = vec!["brancher".into(), "design".into()];
    assert!(validate_plan(&join_one, "team").is_ok());
}

#[test]
fn blocked_verdict_routes_to_fallback_and_skips_main_branch() {
    let (_dir, store, study) = setup();
    run_route_plan(&store, &study);
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    finish_with_verdict(&store, &study, "design", "blocked", &["需要换方法"]);
    let saved = store.research_study(&study.id).unwrap();
    // 分流节点按阻塞结论走「成立」分支；主分支被跳过。
    let route = saved.task("brancher").unwrap();
    assert_eq!(route.state, "completed");
    assert_eq!(route.route_decision.as_ref().unwrap().outcome, "matched");
    assert_eq!(saved.task("retrypath").unwrap().state, "skipped");
    assert_eq!(saved.task("fixpath").unwrap().state, "pending");
    assert!(saved.ready("fixpath").is_ok());
    // 跳过的任务不再派发：ready 只看资格，绑定会在状态检查处拒绝。
    assert!(store
        .research_bind_task(&study.id, "retrypath", "s9")
        .is_err());
    // 审稿要等「成立」分支跑完（跳过的一侧视为已满足）。
    assert!(saved.ready("review").is_err());
}

#[test]
fn pass_verdict_keeps_main_branch_and_delivery_accepts_skipped_tasks() {
    let (_dir, store, study) = setup();
    run_route_plan(&store, &study);
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    finish_with_verdict(&store, &study, "design", "pass", &[]);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(
        saved
            .task("brancher")
            .unwrap()
            .route_decision
            .as_ref()
            .unwrap()
            .outcome,
        "unmatched"
    );
    assert_eq!(saved.task("retrypath").unwrap().state, "pending");
    assert_eq!(saved.task("fixpath").unwrap().state, "skipped");
    // 主分支走完、审稿审计收束后：跳过任务不拦交付。
    bind(&store, &study, "retrypath", "s2");
    finish(&store, &study, "retrypath");
    bind(&store, &study, "review", "s3");
    finish(&store, &study, "review");
    bind(&store, &study, "audit", "s4");
    finish(&store, &study, "audit");
    let saved = store.research_study(&study.id).unwrap();
    store.research_prepare_delivery(&saved).unwrap();
}

#[test]
fn failed_task_routes_to_failure_fallback_branch() {
    let (_dir, store, study) = setup();
    let mut input = route_plan();
    input.tasks[2].route = Some(RouteSpec {
        on: "failure".into(),
        source: String::new(),
        verdict_is: String::new(),
        default_branch: String::new(),
        ..Default::default()
    });
    input.tasks[1].gate_downstream = false;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    store
        .research_finish(&study.id, "design", false, "专家会话崩溃".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(
        saved
            .task("brancher")
            .unwrap()
            .route_decision
            .as_ref()
            .unwrap()
            .outcome,
        "matched"
    );
    assert_eq!(saved.task("retrypath").unwrap().state, "skipped");
    assert_eq!(saved.task("fixpath").unwrap().state, "pending");
    assert!(saved.ready("fixpath").is_ok());
}

#[test]
fn route_falls_back_to_default_branch_when_verdict_source_fails() {
    let (_dir, store, study) = setup();
    let mut input = route_plan();
    input.tasks[2].route.as_mut().unwrap().default_branch = "else".into();
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    store
        .research_finish(&study.id, "design", false, "专家会话崩溃".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let brancher = saved.task("brancher").unwrap();
    assert_eq!(brancher.state, "completed");
    let decision = brancher.route_decision.as_ref().unwrap();
    assert_eq!(decision.outcome, "fallback");
    assert!(decision.basis.contains("design 失败"));
    // 兜底走「不成立」：成立分支跳过，不成立分支放行。
    assert_eq!(saved.task("fixpath").unwrap().state, "skipped");
    assert_eq!(saved.task("retrypath").unwrap().state, "pending");
    assert!(saved.ready("retrypath").is_ok());
}

#[test]
fn route_fallback_can_pick_the_then_branch() {
    let (_dir, store, study) = setup();
    let mut input = route_plan();
    input.tasks[2].route.as_mut().unwrap().default_branch = "then".into();
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    store
        .research_finish(&study.id, "design", false, "专家会话崩溃".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let decision = saved
        .task("brancher")
        .unwrap()
        .route_decision
        .as_ref()
        .unwrap();
    assert_eq!(decision.outcome, "fallback");
    assert_eq!(saved.task("retrypath").unwrap().state, "skipped");
    assert!(saved.ready("fixpath").is_ok());
}

#[test]
fn route_falls_back_when_verdict_source_is_skipped() {
    let (_dir, store, study) = setup();
    let mut input = route_plan();
    input.tasks[2].route.as_mut().unwrap().default_branch = "else".into();
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    // 来源任务被上游分流裁剪成 skipped 后，结论同样无法产生。
    store
        .research_update(&study.id, |s| {
            let task = s.task_mut("design")?;
            task.state = TASK_SKIPPED.into();
            task.summary = Some("上游分流未选中，任务已跳过。".into());
            s.resolve_routes()?;
            Ok(())
        })
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let decision = saved
        .task("brancher")
        .unwrap()
        .route_decision
        .as_ref()
        .unwrap();
    assert_eq!(decision.outcome, "fallback");
    assert!(decision.basis.contains("design 被跳过"));
    assert_eq!(saved.task("fixpath").unwrap().state, "skipped");
}

#[test]
fn route_without_fallback_keeps_waiting_when_verdict_source_fails() {
    let (_dir, store, study) = setup();
    // 未配置兜底分支：保持原有等待行为，不自动选边。
    let input = route_plan();
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    store
        .research_finish(&study.id, "design", false, "专家会话崩溃".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("brancher").unwrap().state, "pending");
    assert_eq!(saved.task("brancher").unwrap().route_decision, None);
    assert_eq!(saved.task("fixpath").unwrap().state, "pending");
}

#[test]
fn route_default_branch_validates_and_serializes_stably() {
    let mut configured = route_plan();
    configured.tasks[2].route.as_mut().unwrap().default_branch = "then".into();
    assert!(validate_plan(&configured, "team").is_ok());
    let mut invalid = configured.clone();
    invalid.tasks[2].route.as_mut().unwrap().default_branch = "both".into();
    assert!(validate_plan(&invalid, "team").is_err());
    // 空兜底不进入序列化：已批准计划的哈希保持不变；配置后才出现。
    let empty = route_plan();
    let json = serde_json::to_value(&empty.tasks[2]).unwrap();
    assert!(json.get("route").unwrap().get("defaultBranch").is_none());
    let json = serde_json::to_value(&configured.tasks[2]).unwrap();
    assert_eq!(
        json.get("route").unwrap().get("defaultBranch").unwrap(),
        "then"
    );
}

#[test]
fn join_any_releases_after_first_completed_dependency() {
    let (_dir, store, study) = setup();
    let mut joiner = spec("joiner", "as-research-synthesizer", &["design", "parallel"]);
    joiner.wait_for = "any".into();
    let input = PlanInput {
        workflow: None,
        summary: "join any baseline".into(),
        tasks: vec![
            spec("design", "as-experiment-designer", &[]),
            spec("parallel", "as-literature-strategist", &[]),
            joiner,
            spec("review", "as-independent-reviewer", &["joiner"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    };
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "design", "s1");
    finish(&store, &study, "design");
    let saved = store.research_study(&study.id).unwrap();
    // design 已完成、parallel 还没跑：「任一完成」即可放行；默认「全部完成」不受影响。
    assert_eq!(saved.task("parallel").unwrap().state, "pending");
    assert!(saved.ready("joiner").is_ok());
    assert!(saved.ready("review").is_err());
}

#[test]
fn rework_resets_routes_and_branches_then_reroutes_on_new_verdict() {
    let (_dir, store, study) = setup();
    let mut input = route_plan();
    input.tasks[1].max_rework = 1;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s1");
    finish_with_verdict(&store, &study, "design", "blocked", &["换方法"]);
    let saved = store.research_study(&study.id).unwrap();
    // 第一轮返工在验收时立即启动：分流节点尚未求值，全员回到待执行。
    assert_eq!(saved.task("design").unwrap().rework_count, 1);
    assert_eq!(saved.task("brancher").unwrap().state, "pending");
    assert_eq!(saved.task("brancher").unwrap().route_decision, None);
    assert_eq!(saved.task("retrypath").unwrap().state, "pending");
    // 返工重置了上游：先重跑 strategy，再带着新结论重跑 design。
    bind(&store, &study, "strategy", "s2");
    finish(&store, &study, "strategy");
    bind(&store, &study, "design", "s3");
    finish_with_verdict(&store, &study, "design", "pass", &[]);
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("brancher").unwrap().state, "completed");
    assert_eq!(
        saved
            .task("brancher")
            .unwrap()
            .route_decision
            .as_ref()
            .unwrap()
            .outcome,
        "unmatched"
    );
    assert_eq!(saved.task("retrypath").unwrap().state, "pending");
    assert_eq!(saved.task("fixpath").unwrap().state, "skipped");
    assert!(saved.ready("retrypath").is_ok());
}

#[test]
fn retired_foreach_and_wait_specs_still_parse_but_are_rejected() {
    // 已下线的两种节点：旧草稿与旧计划里的定义要能原样读出（TaskSpec 拒绝未知字段，
    // 读不出来会让整份工作流库打不开），也要原样写回（已批准计划的 plan_scope 哈希不变）。
    let legacy_loop = r#"{"id":"loop-1","role":"","brief":"逐项处理","dependsOn":["scan"],"outputs":[],"kind":"foreach","forEach":{"itemBrief":"精读 {item}","itemOutput":"read/{item}.md","onFailure":"pause","source":"scan/papers.md"}}"#;
    let parsed: TaskSpec = serde_json::from_str(legacy_loop).unwrap();
    assert_eq!(parsed.kind, "foreach");
    assert_eq!(serde_json::to_string(&parsed).unwrap(), legacy_loop);
    let legacy_wait = r#"{"id":"await-1","role":"","brief":"等待结果文件","dependsOn":[],"outputs":[],"kind":"wait","waitStep":{"source":"handoff/ready.md","timeoutMinutes":240}}"#;
    let parsed: TaskSpec = serde_json::from_str(legacy_wait).unwrap();
    assert_eq!(parsed.kind, "wait");
    assert_eq!(serde_json::to_string(&parsed).unwrap(), legacy_wait);
    // 新计划不能再提交它们：节点类型校验兜底拒绝。
    let scan = spec("scan", "as-literature-researcher", &[]);
    let error = validate_route_rules(&[scan.clone(), parsed]).unwrap_err();
    assert!(error.to_string().contains("节点类型无效"), "{error}");
    // 新数据不带这两个键：空值不参与序列化。
    let fresh = serde_json::to_value(&scan).unwrap();
    assert!(fresh.get("forEach").is_none() && fresh.get("waitStep").is_none());
}

#[test]
fn legacy_specs_without_route_fields_parse_and_serialize_stably() {
    let plain = spec("design", "as-experiment-designer", &[]);
    let legacy = r#"{"id":"design","role":"as-experiment-designer","brief":"produce design","dependsOn":[],"outputs":["design.md"]}"#;
    let parsed: TaskSpec = serde_json::from_str(legacy).unwrap();
    assert_eq!(parsed, plain);
    // 空值字段不进入序列化：已批准计划的 plan_scope 哈希保持不变。
    assert_eq!(serde_json::to_string(&parsed).unwrap(), legacy);
}

// —— 人工任务 human（批次二，2026-11-16 方案）——

fn human_spec(id: &str, deps: &[&str], output: &str) -> TaskSpec {
    let mut task = spec(id, "as-research-synthesizer", deps);
    task.role = String::new();
    task.kind = "human".into();
    task.outputs = vec![output.into()];
    task.brief = "给出评价标准".into();
    task
}

/// 人工与实验用例共用的基线计划：检索 → 清单 → 审稿 → 归档。
fn control_plan() -> PlanInput {
    PlanInput {
        workflow: None,
        summary: "control baseline".into(),
        tasks: vec![
            spec("strategy", "as-literature-strategist", &[]),
            spec("papers", "as-literature-researcher", &["strategy"]),
            spec("review", "as-independent-reviewer", &["papers"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    }
}

#[test]
fn human_plans_fail_validation_on_bad_shapes() {
    // 人工任务需要恰好一个产物，且不叠加确认。
    let mut human_double = control_plan();
    human_double
        .tasks
        .insert(2, human_spec("confirm", &["papers"], "confirm.md"));
    human_double.tasks[2].outputs.push("confirm-2.md".into());
    assert!(validate_plan(&human_double, "team").is_err());
    let mut human_approval = control_plan();
    human_approval
        .tasks
        .insert(2, human_spec("confirm", &["papers"], "confirm.md"));
    human_approval.tasks[2].requires_approval = true;
    assert!(validate_plan(&human_approval, "team").is_err());
    // 合法的人工任务排在审稿之前，不破坏审查链的祖先约束。
    let mut sound = control_plan();
    sound
        .tasks
        .insert(2, human_spec("confirm", &["papers"], "confirm.md"));
    assert!(validate_plan(&sound, "team").is_ok());
}

#[test]
fn human_task_awaits_owner_submission_and_feeds_downstream() {
    let (_dir, store, study) = setup();
    let mut input = control_plan();
    input
        .tasks
        .insert(2, human_spec("confirm", &["papers"], "criteria.md"));
    // 审稿收在人工任务之后；归档依赖审稿。
    input.tasks[3].depends_on = vec!["confirm".into()];
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    // 前置未完成：人工任务不能提前提交。
    assert!(store
        .research_submit_human(&study.id, "confirm", "先给标准".into())
        .is_err());
    bind(&store, &study, "papers", "s1");
    finish(&store, &study, "papers");
    // 前置完成后：人工任务进入等待研究负责人产出，派发器不再触碰它。
    let dispatched =
        crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    assert!(dispatched.is_empty());
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("confirm").unwrap().state, "awaiting");
    let root = store.research_root(&study).unwrap();
    // 提交即验收完成，产物落盘并自动推进下游。
    store
        .research_submit_human(&study.id, "confirm", "只看消融实验与显著性行。".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("confirm").unwrap().state, "completed");
    assert_eq!(saved.task("confirm").unwrap().artifacts.len(), 1);
    assert_eq!(
        saved.task("confirm").unwrap().artifacts[0].path,
        "criteria.md"
    );
    assert!(saved.ready("review").is_ok());
    let written = std::fs::read(root.join("criteria.md")).unwrap();
    assert_eq!(
        String::from_utf8(written).unwrap(),
        "只看消融实验与显著性行。"
    );
    // 空提交被拒绝。
    let saved = store.research_study(&study.id).unwrap();
    assert!(store
        .research_submit_human(&study.id, "confirm", "  ".into())
        .is_err());
    let _ = saved;
}

#[test]
fn human_artifact_change_voids_acceptance_and_reopens_the_chain() {
    let (_dir, store, study) = setup();
    let input = PlanInput {
        workflow: None,
        summary: "human only chain".into(),
        tasks: vec![
            human_spec("collect", &[], "notes.md"),
            human_spec("finalize", &["collect"], "summary.md"),
            // 实验节点没有绑定运行契约就不会就绪，审稿节点因此不会在测试中自动派发。
            experiment_spec("external", &[]),
            spec("review", "as-independent-reviewer", &["finalize", "external"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    };
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    store
        .research_submit_human(&study.id, "collect", "无".into())
        .unwrap();
    store
        .research_submit_human(&study.id, "finalize", "无".into())
        .unwrap();
    let root = store.research_root(&study).unwrap();
    std::fs::write(root.join("notes.md"), "# real notes\nthree observations").unwrap();
    store.research_reconcile_human_artifacts(&study.id).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    // 验收作废：人工任务回到 awaiting，下游一起退回 pending，旧产物清空。
    assert_eq!(saved.task("collect").unwrap().state, "awaiting");
    assert_eq!(saved.task("finalize").unwrap().state, "pending");
    assert!(saved.task("collect").unwrap().artifacts.is_empty());
    assert!(saved.task("finalize").unwrap().artifacts.is_empty());
    assert!(saved.delivery_error.is_none());
    assert!(saved
        .task("collect")
        .unwrap()
        .summary
        .as_deref()
        .unwrap_or_default()
        .contains("原验收作废"));
    // 重新提交真实正文后，下游按依赖顺序恢复。
    store
        .research_submit_human(&study.id, "collect", "# real notes\nthree observations".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("finalize").unwrap().state, "awaiting");
    store
        .research_submit_human(&study.id, "finalize", "# real summary".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("collect").unwrap().state, "completed");
    assert_eq!(saved.task("finalize").unwrap().state, "completed");
    assert_ne!(
        saved.task("collect").unwrap().artifacts[0].sha256,
        saved.task("finalize").unwrap().artifacts[0].sha256
    );
    // 用户主动修改：同一状态转换，但提示语是撤回而不是外部改动。
    store
        .research_reopen_human_task(&study.id, "collect")
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("collect").unwrap().state, "awaiting");
    assert_eq!(saved.task("finalize").unwrap().state, "pending");
    assert!(saved
        .task("collect")
        .unwrap()
        .summary
        .as_deref()
        .unwrap_or_default()
        .contains("已撤回"));
    // lead 不能绕过提交接口派发/验收人工任务。
    assert!(store
        .research_bind_task(&study.id, "collect", "helper")
        .is_err());
    assert!(store
        .research_finish(&study.id, "collect", true, "lead finished".into())
        .is_err());
    assert!(crate::commands::research_dispatch::dispatch_study_task_sync(
        &store, &study.id, "collect", None
    )
    .is_err());
}

#[test]
fn human_reconcile_treats_missing_artifact_as_changed() {
    let (_dir, store, study) = setup();
    let input = PlanInput {
        workflow: None,
        summary: "human missing file".into(),
        // 审稿审计被一个不会就绪的实验节点挡住，不会自动派发：重开链路时下游不在运行中。
        tasks: vec![
            human_spec("collect", &[], "notes.md"),
            experiment_spec("external", &[]),
            spec("review", "as-independent-reviewer", &["collect", "external"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    };
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    store
        .research_submit_human(&study.id, "collect", "内容".into())
        .unwrap();
    let root = store.research_root(&study).unwrap();
    std::fs::remove_file(root.join("notes.md")).unwrap();
    store.research_reconcile_human_artifacts(&study.id).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    // 文件确实消失与内容被改一样：验收作废，回到待提交。
    assert_eq!(saved.task("collect").unwrap().state, "awaiting");
}

#[test]
fn human_reconcile_keeps_package_sourced_notice() {
    let (_dir, store, study) = setup();
    let input = PlanInput {
        workflow: None,
        summary: "human notice source".into(),
        tasks: vec![
            human_spec("collect", &[], "notes.md"),
            spec("review", "as-independent-reviewer", &["collect"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    };
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    store
        .research_submit_human(&study.id, "collect", "内容".into())
        .unwrap();
    // 交付包校验写入的提示（例如专家产物在确认后被改）：人工产物对账不得清除。
    store
        .research_update(&study.id, |study| {
            study.delivery_notice = Some("交付确认已冻结；工作区后续校验未通过：x".into());
            study.delivery_notice_source = Some("package".into());
            Ok(())
        })
        .unwrap();
    store.research_reconcile_human_artifacts(&study.id).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.delivery_notice.is_some());
    assert_eq!(saved.delivery_notice_source.as_deref(), Some("package"));
    // 人工产物对账自己的提示：产物一致后清除。
    store
        .research_update(&study.id, |study| {
            study.delivery_notice = Some("工作区文件在交付确认后有改动：notes.md".into());
            study.delivery_notice_source = Some("human".into());
            Ok(())
        })
        .unwrap();
    store.research_reconcile_human_artifacts(&study.id).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.delivery_notice.is_none());
    assert!(saved.delivery_notice_source.is_none());
}

#[test]
fn human_reopen_is_blocked_after_delivery_approval() {
    let (_dir, store, study) = setup();
    let input = PlanInput {
        workflow: None,
        summary: "human delivered".into(),
        tasks: vec![
            human_spec("collect", &[], "notes.md"),
            human_spec("finalize", &["collect"], "summary.md"),
            spec("review", "as-independent-reviewer", &["finalize"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    };
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    store
        .research_submit_human(&study.id, "collect", "内容一".into())
        .unwrap();
    store
        .research_submit_human(&study.id, "finalize", "内容二".into())
        .unwrap();
    // 交付确认要求全部任务完成：审稿审计按正常验收路径收尾。
    crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    finish(&store, &study, "review");
    crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    finish(&store, &study, "audit");
    let root = store.research_root(&study).unwrap();
    let prepared = store
        .research_prepare_delivery_at(&store.research_study(&study.id).unwrap(), &root, |_| Ok(()))
        .unwrap();
    store
        .research_update(&study.id, |study| {
            store.research_apply_delivery(study, &prepared)?;
            study.request_gate("G4", prepared.scope.clone())
        })
        .unwrap();
    let current = store.research_study(&study.id).unwrap();
    let decision = current
        .decisions
        .iter()
        .rev()
        .find(|d| d.gate == "G4")
        .unwrap();
    store
        .research_commit_decision(
            &study.id,
            &decision.id,
            &decision.scope_hash,
            true,
            "test delivery approval".into(),
            Some(prepared),
        )
        .unwrap();
    assert!(store.research_study(&study.id).unwrap().delivery_approved());
    // 已确认交付后不能直接重开人工任务：修订需走计划新版本（forceRerun）。
    let error = store
        .research_reopen_human_task(&study.id, "collect")
        .unwrap_err();
    assert!(error.to_string().contains("交付已确认"));
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("collect").unwrap().state, "completed");
    assert_eq!(saved.task("finalize").unwrap().state, "completed");
}

// —— 智能体判断的分流：流程管控智能体 ——

const JUDGE_CRITERIA: &str = "命中量足够且都是近五年论文走精读；命中量不足走扩检索；材料类型不对走人工确认";

/// 智能体判断的分流：选项是三个直连下游任务，判断记录是它声明的唯一产物，读直接前置的产物。
fn judged_route(id: &str, deps: &[&str], default_branch: &str) -> TaskSpec {
    let mut task = spec(id, "as-research-synthesizer", deps);
    task.role = String::new();
    task.kind = "route".into();
    task.brief = "材料够不够精读".into();
    task.outputs = vec![crate::store::research::route_decision_path_for(id)];
    task.inputs = vec!["papers.md".into()];
    task.route = Some(RouteSpec {
        on: "agent".into(),
        criteria: JUDGE_CRITERIA.into(),
        default_branch: default_branch.into(),
        ..Default::default()
    });
    task
}

fn judged_plan(default_branch: &str) -> PlanInput {
    PlanInput {
        workflow: None,
        summary: "judged route baseline".into(),
        tasks: vec![
            spec("strategy", "as-literature-strategist", &[]),
            spec("papers", "as-literature-researcher", &["strategy"]),
            judged_route("fork", &["papers"], default_branch),
            spec("deep", "as-research-synthesizer", &["fork"]),
            spec("widen", "as-outline-architect", &["fork"]),
            spec("ask", "as-paper-evidence-analyst", &["fork"]),
            spec("review", "as-independent-reviewer", &["deep", "widen", "ask"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    }
}

/// 跑到判断这一步：登记计划、确认范围、完成前置，并派发出判断会话。
fn run_judged_plan(store: &Store, study: &Study, default_branch: &str) {
    store
        .research_set_plan(&study.id, judged_plan(default_branch))
        .unwrap();
    approve(store, study, "G1");
    bind(store, study, "strategy", "s0");
    finish(store, study, "strategy");
    bind(store, study, "papers", "s1");
    finish(store, study, "papers");
    let dispatched =
        crate::commands::research_dispatch::auto_dispatch_sync(store, &study.id).unwrap();
    assert_eq!(dispatched.len(), 1, "只应派发判断会话");
    assert_eq!(dispatched[0].0, "fork");
}

fn write_decision(store: &Store, study: &Study, task: &str, branch: &str, reason: &str) {
    let root = store.research_root(study).unwrap();
    let path = root.join(crate::store::research::route_decision_path_for(task));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        path,
        format!(r#"{{"branch":"{branch}","reason":"{reason}"}}"#),
    )
    .unwrap();
}

#[test]
fn agent_route_plans_fail_validation_on_bad_shapes() {
    fn route_of(plan: &mut PlanInput) -> &mut RouteSpec {
        plan.tasks[2].route.as_mut().unwrap()
    }
    let input = judged_plan("");
    let outcome = validate_plan(&input, "team");
    assert!(outcome.is_ok(), "{outcome:?}");

    let mut missing = judged_plan("");
    route_of(&mut missing).criteria = "  ".into();
    assert!(validate_plan(&missing, "team").is_err());

    // 选项少于两个：摘掉一个下游任务。
    let mut single = judged_plan("");
    single.tasks.retain(|task| task.id != "ask");
    assert!(validate_plan(&single, "team").is_err());

    // 选项超过六个。
    let mut many = judged_plan("");
    for index in 0..5 {
        many.tasks.insert(
            3,
            spec(&format!("extra-{index}"), "as-research-synthesizer", &["fork"]),
        );
    }
    assert!(validate_plan(&many, "team").is_err());

    // 旧协议的分支列表不再参与校验：带着也能通过，保存时丢弃。
    let mut legacy = judged_plan("");
    route_of(&mut legacy).branches = vec![crate::store::research::RouteBranch {
        id: "deep".into(),
        label: "精读".into(),
        when: String::new(),
    }];
    assert!(validate_plan(&legacy, "team").is_ok());

    let mut no_output = judged_plan("");
    no_output.tasks[2].outputs = Vec::new();
    assert!(validate_plan(&no_output, "team").is_err());
    let mut other_output = judged_plan("");
    other_output.tasks[2].outputs = vec!["fork/decision.md".into()];
    assert!(validate_plan(&other_output, "team").is_err());

    // 兜底去向必须是直连下游任务之一。
    let mut stray_fallback = judged_plan("then");
    assert!(validate_plan(&stray_fallback, "team").is_err());
    route_of(&mut stray_fallback).default_branch = "nope".into();
    assert!(validate_plan(&stray_fallback, "team").is_err());
    let mut good_fallback = judged_plan("");
    route_of(&mut good_fallback).default_branch = "ask".into();
    assert!(validate_plan(&good_fallback, "team").is_ok());
    // 旧计划的兜底填的是命名分支 id：折算得到直连下游任务就仍可保存，旧计划修订不用先改这里。
    let mut legacy_fallback = judged_plan("more");
    route_of(&mut legacy_fallback).branches = vec![crate::store::research::RouteBranch {
        id: "more".into(),
        label: "扩检索".into(),
        when: String::new(),
    }];
    legacy_fallback.tasks[4].route_branch = "more".into();
    assert!(validate_plan(&legacy_fallback, "team").is_ok());

    // 间接上游（strategy 经 papers 可达）的产物可以绑定；下游任务的产物仍然拒绝。
    let mut ancestor_input = judged_plan("");
    ancestor_input.tasks[2].inputs = vec!["strategy.md".into()];
    assert!(validate_plan(&ancestor_input, "team").is_ok());
    let mut foreign_input = judged_plan("");
    foreign_input.tasks[2].inputs = vec!["deep.md".into()];
    assert!(validate_plan(&foreign_input, "team").is_err());

    // 固定规则只有「成立 / 不成立」两条，不能带判断标准或分支列表。
    let mut legacy_with_branches = route_plan();
    legacy_with_branches.tasks[2].route.as_mut().unwrap().branches =
        vec![crate::store::research::RouteBranch {
            id: "deep".into(),
            label: "精读".into(),
            when: String::new(),
        }];
    assert!(validate_plan(&legacy_with_branches, "team").is_err());
    let mut legacy_with_criteria = route_plan();
    legacy_with_criteria.tasks[2].route.as_mut().unwrap().criteria = "看结论".into();
    assert!(validate_plan(&legacy_with_criteria, "team").is_err());
}

#[test]
fn agent_route_fields_serialize_in_camel_case_and_legacy_stays_untouched() {
    let value = serde_json::to_value(judged_route("fork", &["papers"], "ask")).unwrap();
    assert_eq!(value["route"]["on"], "agent");
    assert_eq!(value["route"]["criteria"], JUDGE_CRITERIA);
    assert_eq!(value["route"]["defaultBranch"], "ask");
    // 命名分支已下线：新数据不再输出 branches 键。
    assert!(value["route"].get("branches").is_none());
    assert_eq!(value["outputs"][0], "routes/fork.decision.json");

    // 旧存档里带 branches 的计划原样往返：plan_scope 由任务 spec 的序列化结果算哈希，
    // 丢掉旧字段会让升级前已批准的研究被判成「计划有变」，所以旧分支只是不再参与判断。
    let archived_json = r#"{"id":"fork","role":"","brief":"分流","dependsOn":[],"outputs":["routes/fork.decision.json"],
            "kind":"route","route":{"on":"agent","criteria":"看","defaultBranch":"deep",
            "branches":[{"id":"deep","label":"精读","when":"命中量足够"}]}}"#;
    let archived: TaskSpec = serde_json::from_str(archived_json).unwrap();
    assert_eq!(
        serde_json::to_value(&archived).unwrap(),
        serde_json::from_str::<serde_json::Value>(archived_json).unwrap()
    );

    // 旧的固定规则分流与旧判定记录：不出现新键，读出时新字段为空。
    let legacy = serde_json::to_value(route_plan().tasks.remove(2)).unwrap();
    assert!(legacy["route"].get("criteria").is_none());
    assert!(legacy["route"].get("branches").is_none());
    let parsed: RouteDecision =
        serde_json::from_str(r#"{"outcome":"matched","basis":"b","decidedAt":1}"#).unwrap();
    assert_eq!(parsed.branch, "");
    let decision = RouteDecision {
        outcome: "matched".into(),
        branch: "deep".into(),
        basis: "x".into(),
        decided_at: 1,
    };
    assert_eq!(serde_json::to_value(&decision).unwrap()["branch"], "deep");
}

#[test]
fn route_decisions_outside_the_options_are_rejected() {
    let options: Vec<String> = ["deep", "widen", "ask"].into_iter().map(str::to_string).collect();
    let ok = parse_route_decision("p", r#"{"branch":"deep","reason":"命中量足够"}"#.as_bytes(), &options);
    assert_eq!(
        ok.unwrap(),
        RouteChoice {
            branch: Some("deep".into()),
            reason: "命中量足够".into()
        }
    );
    // branch 留空 = 按标准判断不了。
    let undecided = parse_route_decision("p", r#"{"branch":"","reason":"材料不足"}"#.as_bytes(), &options);
    assert_eq!(undecided.unwrap().branch, None);
    let outside = parse_route_decision("p", r#"{"branch":"nope","reason":"x"}"#.as_bytes(), &options);
    assert!(outside.unwrap_err().to_string().contains("只能是 deep / widen / ask"));
    let blank = parse_route_decision("p", r#"{"branch":"deep","reason":"  "}"#.as_bytes(), &options);
    assert!(blank.is_err());
    let extra = parse_route_decision("p", r#"{"branch":"deep","reason":"x","note":"y"}"#.as_bytes(), &options);
    assert!(extra.is_err());
    let long = parse_route_decision(
        "p",
        format!(r#"{{"branch":"deep","reason":"{}"}}"#, "长".repeat(2001)).as_bytes(),
        &options,
    );
    assert!(long.is_err());
}

#[test]
fn judged_route_dispatches_a_flow_controller_and_follows_the_chosen_branch() {
    let (_dir, store, study) = setup();
    run_judged_plan(&store, &study, "");
    let saved = store.research_study(&study.id).unwrap();
    let fork = saved.task("fork").unwrap();
    assert_eq!(fork.state, "running");
    assert!(fork.session_id.is_some());
    assert!(saved.ready("deep").is_err());

    // 派发的是一个流程管控会话：标题点明身份，推理档位取最低一档。
    let session = store
        .get_chat_session(fork.session_id.as_deref().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(session.title.as_deref(), Some("流程管控 · 材料够不够精读"));
    assert_eq!(
        session.reasoning_level.as_deref(),
        crate::local::harness::quickest_reasoning_level("codex", None, None).as_deref()
    );
    assert_ne!(
        session.reasoning_level.as_deref(),
        Some("default")
    );

    // 提示词只交代标准、可选去向、材料和记录格式；会话身份是流程管控，不是独立专家。
    let prompt = crate::commands::research_dispatch::task_dispatch_prompt(
        &store,
        &saved,
        fork,
    )
    .unwrap();
    assert!(prompt.contains(JUDGE_CRITERIA));
    assert!(prompt.contains("可选去向（只能选其中一个，判断记录里填它的任务 id）"));
    assert!(prompt.contains("- deep「produce deep」"));
    assert!(prompt.contains("- widen「produce widen」"));
    assert!(prompt.contains("- ask「produce ask」"));
    assert!(!prompt.contains("可选分支"));
    assert!(prompt.contains("papers.md"));
    assert!(prompt.contains("routes/fork.decision.json"));
    // 登记命令收的是 {success, summary}，和判断记录不是一份文件：提示词必须讲清楚（实机上模型踩过）。
    assert!(prompt.contains("不要把判断记录传给登记命令"));
    assert!(prompt.contains(r#"{"success":true,"summary":"#));
    assert!(!prompt.contains("角色规范"));
    let context = crate::local::research::turn_context(
        &store,
        fork.session_id.as_deref().unwrap(),
    )
    .unwrap()
    .unwrap();
    assert!(context.contains("你是流程管控智能体"));
    assert!(!context.contains("你是独立专家"));

    // 智能体选了「扩检索」：另外两条分支跳过，汇合任务等它完成。
    write_decision(&store, &study, "fork", "widen", "命中量只有 3 篇。");
    store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let fork = saved.task("fork").unwrap();
    assert_eq!(fork.state, "completed");
    let decision = fork.route_decision.as_ref().unwrap();
    assert_eq!(decision.outcome, "matched");
    assert_eq!(decision.branch, "widen");
    // 理由以句号收尾时去掉它，节点说明才不会出现「。，走」。
    assert_eq!(decision.basis, "命中量只有 3 篇");
    assert_eq!(
        fork.summary.as_deref(),
        Some("分流判定：命中量只有 3 篇，继续「produce widen」。")
    );
    assert_eq!(fork.artifacts[0].path, "routes/fork.decision.json");
    assert_eq!(saved.task("deep").unwrap().state, "skipped");
    assert_eq!(saved.task("ask").unwrap().state, "skipped");
    assert_eq!(saved.task("widen").unwrap().state, "pending");
    assert!(saved.ready("widen").is_ok());
    assert!(saved.ready("review").is_err());
    bind(&store, &study, "widen", "s2");
    finish(&store, &study, "widen");
    assert!(store
        .research_study(&study.id)
        .unwrap()
        .ready("review")
        .is_ok());
}

#[test]
fn a_decision_outside_the_branches_keeps_the_route_waiting_for_a_valid_one() {
    let (_dir, store, study) = setup();
    run_judged_plan(&store, &study, "widen");
    // 列表外的分支、空理由都不是有效判断：验收报错，交给派发器提醒会话补正；
    // 此时既不兜底也不放行。
    write_decision(&store, &study, "fork", "nope", "随手写的");
    let error = store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap_err()
        .to_string();
    assert!(error.contains("只能是"), "{error}");
    write_decision(&store, &study, "fork", "deep", " ");
    assert!(store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .is_err());
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("fork").unwrap().state, "running");
    assert!(saved.task("fork").unwrap().route_decision.is_none());
    assert_eq!(saved.task("deep").unwrap().state, "pending");
}

#[test]
fn judged_route_waits_or_falls_back_when_the_agent_cannot_decide() {
    // 没约定去向：分流停下等研究负责人，分支都不动；重试后重新派发判断。
    let (_dir, store, study) = setup();
    run_judged_plan(&store, &study, "");
    write_decision(&store, &study, "fork", "", "材料里没有命中量");
    store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let fork = saved.task("fork").unwrap();
    assert_eq!(fork.state, "failed");
    let summary = fork.summary.as_deref().unwrap();
    assert!(summary.contains("无法判断") && summary.contains("材料里没有命中量"), "{summary}");
    for id in ["deep", "widen", "ask"] {
        assert_eq!(saved.task(id).unwrap().state, "pending");
    }
    store.research_retry_task(&study.id, "fork").unwrap();
    let dispatched =
        crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    assert_eq!(dispatched.len(), 1);
    assert_eq!(dispatched[0].0, "fork");

    // 约定了去向：按兜底分支继续，判定记为 fallback。
    let (_dir2, store2, study2) = setup();
    run_judged_plan(&store2, &study2, "ask");
    write_decision(&store2, &study2, "fork", "", "材料里没有命中量");
    store2
        .research_auto_finish(&study2.id, "fork", "判断完成".into())
        .unwrap();
    let saved = store2.research_study(&study2.id).unwrap();
    let fork = saved.task("fork").unwrap();
    assert_eq!(fork.state, "completed");
    let decision = fork.route_decision.as_ref().unwrap();
    assert_eq!(decision.outcome, "fallback");
    assert_eq!(decision.branch, "ask");
    assert!(decision.basis.contains("无法判断"));
    assert_eq!(saved.task("deep").unwrap().state, "skipped");
    assert_eq!(saved.task("widen").unwrap().state, "skipped");
    assert!(saved.ready("ask").is_ok());
}

#[test]
fn legacy_named_branch_records_and_fallbacks_map_onto_the_option_tasks() {
    // 升级前派发的判断记录填的是分支 id「more」：验收时折算成直连下游任务 widen。
    let (_dir, store, study) = setup();
    run_legacy_judged_plan(&store, &study, "");
    write_decision(&store, &study, "fork", "more", "命中量只有 3 篇。");
    store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(
        saved
            .task("fork")
            .unwrap()
            .route_decision
            .as_ref()
            .unwrap()
            .branch,
        "widen"
    );
    assert_eq!(saved.task("deep").unwrap().state, "skipped");
    assert_eq!(saved.task("ask").unwrap().state, "skipped");
    assert_eq!(saved.task("widen").unwrap().state, "pending");

    // 旧计划的「判断不了时怎么办」也填分支 id：兜底同样落到对应任务，
    // 而不是因为对不上任何任务 id 把三个选项全跳过。
    let (_dir2, store2, study2) = setup();
    run_legacy_judged_plan(&store2, &study2, "more");
    store2
        .research_finish(&study2.id, "fork", false, "判断会话异常退出".into())
        .unwrap();
    let saved = store2.research_study(&study2.id).unwrap();
    let fork = saved.task("fork").unwrap();
    assert_eq!(fork.state, "completed");
    let decision = fork.route_decision.as_ref().unwrap();
    assert_eq!(decision.outcome, "fallback");
    assert_eq!(decision.branch, "widen");
    assert_eq!(saved.task("deep").unwrap().state, "skipped");
    assert_eq!(saved.task("ask").unwrap().state, "skipped");
    assert_eq!(saved.task("widen").unwrap().state, "pending");
}

/// 升级前形状的计划：分支显式命名，后续任务带 route_branch 标记，兜底也填分支 id。
fn legacy_judged_plan(default_branch: &str) -> PlanInput {
    let mut plan = judged_plan(default_branch);
    plan.tasks[2].route.as_mut().unwrap().branches = vec![
        crate::store::research::RouteBranch {
            id: "keep".into(),
            label: "精读".into(),
            when: "命中量足够".into(),
        },
        crate::store::research::RouteBranch {
            id: "more".into(),
            label: "扩检索".into(),
            when: String::new(),
        },
        crate::store::research::RouteBranch {
            id: "human".into(),
            label: "人工确认".into(),
            when: String::new(),
        },
    ];
    plan.tasks[3].route_branch = "keep".into();
    plan.tasks[4].route_branch = "more".into();
    plan.tasks[5].route_branch = "human".into();
    plan
}

/// 跑升级前形状的计划到判断这一步：与 `run_judged_plan` 相同，只是计划带着旧的分支标签。
fn run_legacy_judged_plan(store: &Store, study: &Study, default_branch: &str) {
    store
        .research_set_plan(&study.id, legacy_judged_plan(default_branch))
        .unwrap();
    approve(store, study, "G1");
    bind(store, study, "strategy", "s0");
    finish(store, study, "strategy");
    bind(store, study, "papers", "s1");
    finish(store, study, "papers");
    let dispatched =
        crate::commands::research_dispatch::auto_dispatch_sync(store, &study.id).unwrap();
    assert_eq!(dispatched.len(), 1, "只应派发判断会话");
    assert_eq!(dispatched[0].0, "fork");
}

#[test]
fn a_failed_judge_session_follows_the_same_fallback_rule() {
    // 提醒与重试阶梯用尽后会话仍失败：等同「判断不了」。
    let (_dir, store, study) = setup();
    run_judged_plan(&store, &study, "widen");
    store
        .research_finish(&study.id, "fork", false, "判断会话异常退出".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let fork = saved.task("fork").unwrap();
    assert_eq!(fork.state, "completed");
    let decision = fork.route_decision.as_ref().unwrap();
    assert_eq!(decision.outcome, "fallback");
    assert_eq!(decision.branch, "widen");
    assert!(decision.basis.contains("没能完成判断"));
    assert!(decision.basis.contains("异常退出"));
    assert!(fork.artifacts.is_empty());
    assert_eq!(saved.task("deep").unwrap().state, "skipped");
    assert_eq!(saved.task("ask").unwrap().state, "skipped");

    let (_dir2, store2, study2) = setup();
    run_judged_plan(&store2, &study2, "");
    store2
        .research_finish(&study2.id, "fork", false, "异常退出".into())
        .unwrap();
    assert_eq!(
        store2.research_study(&study2.id).unwrap().task("fork").unwrap().state,
        "failed"
    );
}

#[test]
fn re_judging_accepts_a_decision_identical_to_the_previous_round() {
    let (_dir, store, study) = setup();
    run_judged_plan(&store, &study, "");
    write_decision(&store, &study, "fork", "deep", "命中量足够");
    store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap();
    let record = store
        .research_root(&store.research_study(&study.id).unwrap())
        .unwrap()
        .join("routes/fork.decision.json");
    assert!(record.exists());

    // 模拟返工把分流和它的下游全部重置：上一轮的判断记录还在磁盘上。
    store
        .research_update(&study.id, |s| {
            for id in ["fork", "deep", "widen", "ask", "review", "audit"] {
                let task = s.task_mut(id)?;
                task.state = "pending".into();
                task.session_id = None;
                task.route_decision = None;
                task.artifacts = Vec::new();
                task.summary = None;
            }
            Ok(())
        })
        .unwrap();
    let dispatched =
        crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    assert_eq!(dispatched[0].0, "fork");
    // 开判断前先清掉旧记录，否则一字不差的结论会被当成「尚未登记为本轮结果」拒收。
    assert!(!record.exists());
    write_decision(&store, &study, "fork", "deep", "命中量足够");
    store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("fork").unwrap().state, "completed");
    assert_eq!(
        saved.task("fork").unwrap().route_decision.as_ref().unwrap().branch,
        "deep"
    );
    assert_eq!(saved.task("widen").unwrap().state, "skipped");
}

#[test]
fn a_judged_route_can_read_an_upstream_whose_verdict_blocked() {
    // 阻塞结论只拦专家下游；对分流来说它正是要判的输入。
    let (_dir, store, study) = setup();
    let mut input = judged_plan("");
    input.tasks[1].gate_downstream = true;
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    bind(&store, &study, "papers", "s1");
    finish_with_verdict(&store, &study, "papers", "blocked", &["样本太少"]);
    let dispatched =
        crate::commands::research_dispatch::auto_dispatch_sync(&store, &study.id).unwrap();
    assert_eq!(dispatched.len(), 1);
    assert_eq!(dispatched[0].0, "fork");
    write_decision(&store, &study, "fork", "widen", "审稿结论为阻塞：样本太少");
    store
        .research_auto_finish(&study.id, "fork", "判断完成".into())
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(
        saved.task("fork").unwrap().route_decision.as_ref().unwrap().branch,
        "widen"
    );
    assert_eq!(saved.task("deep").unwrap().state, "skipped");
    assert!(saved.ready("widen").is_ok());
}

#[test]
fn fixed_rule_routes_are_judged_by_the_engine_not_by_a_session() {
    let (_dir, store, study) = setup();
    store.research_set_plan(&study.id, route_plan()).unwrap();
    approve(&store, &study, "G1");
    let error = crate::commands::research_dispatch::dispatch_study_task_sync(
        &store,
        &study.id,
        "brancher",
        None,
    )
    .unwrap_err()
    .to_string();
    assert!(error.contains("固定规则的分流"), "{error}");
}

// —— 实验节点 experiment（批次三，2026-11-16 方案）——

fn experiment_spec(id: &str, deps: &[&str]) -> TaskSpec {
    let mut task = spec(id, "as-experiment-designer", deps);
    task.role = String::new();
    task.kind = "experiment".into();
    task.outputs = vec![format!("metrics-{id}.md")];
    task.brief = "运行基线实验".into();
    task
}

#[test]
fn experiment_plans_fail_validation_on_bad_shapes() {
    let mut input = control_plan();
    // 审稿祖先规则要求全部非审查角色都在审稿上游：实验节点插在审稿之前。
    input
        .tasks
        .insert(2, experiment_spec("baseline", &["papers"]));
    input.tasks[3].depends_on = vec!["baseline".into()];
    assert!(validate_plan(&input, "team").is_ok());
    // 实验节点必须声明产物、不叠加确认。
    let exp_index = input
        .tasks
        .iter()
        .position(|t| t.kind == "experiment")
        .unwrap();
    let mut no_outputs = input.clone();
    no_outputs.tasks[exp_index].outputs = vec![];
    assert!(validate_plan(&no_outputs, "team").is_err());
    let mut approval = input.clone();
    approval.tasks[exp_index].requires_approval = true;
    assert!(validate_plan(&approval, "team").is_err());
}

#[test]
fn experiment_node_accepts_attached_runs_and_wraps_up_on_terminal() {
    let (_dir, store, study) = setup();
    let input = PlanInput {
        workflow: None,
        summary: "experiment baseline".into(),
        tasks: vec![
            spec("strategy", "as-literature-strategist", &[]),
            experiment_spec("baseline", &["strategy"]),
            spec("review", "as-independent-reviewer", &["baseline"]),
            spec("audit", "as-quality-citation-auditor", &["review"]),
        ],
    };
    store.research_set_plan(&study.id, input).unwrap();
    approve(&store, &study, "G1");
    bind(&store, &study, "strategy", "s0");
    finish(&store, &study, "strategy");
    // 绑定运行契约（G2/G3 请求随绑定生成）。
    store
        .create_local_experiment(&crate::local::model::LocalExperiment {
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
    let contract = crate::store::research::RunContract {
        experiment_id: "exp".into(),
        revision: "abc".into(),
        command: "python3 main.py".into(),
        options: serde_json::json!({"backend":"local","timeout":"4h"}),
    };
    store
        .research_prepare(&study.id, "baseline", contract)
        .unwrap();
    // G2/G3 未批准前实验节点不就绪。
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.ready("baseline").is_err());
    approve(&store, &study, "G2");
    approve(&store, &study, "G3");
    let saved = store.research_study(&study.id).unwrap();
    assert!(saved.ready("baseline").is_ok());
    // 挂接引擎提交的运行。
    store
        .conn
        .execute(
            "INSERT INTO runs(id,experiment_id,project_id,status,backend_json,created_at,updated_at) VALUES('run-1','exp','project','done','{}',1,2)",
            [],
        )
        .unwrap();
    store
        .research_attach_experiment_run(&study.id, "baseline", "run-1")
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("baseline").unwrap().state, "running");
    // 运行成功但产物缺失：验收转失败并说明缺什么。
    store
        .research_reconcile_experiment_tasks(&study.id)
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("baseline").unwrap().state, "failed");
    assert!(saved
        .task("baseline")
        .unwrap()
        .summary
        .as_deref()
        .unwrap()
        .contains("metrics-baseline.md"));
    // 重试移除运行并回到待提交；挂接新的成功运行且产物落盘后收束。
    store.research_retry_task(&study.id, "baseline").unwrap();
    let saved = store.research_study(&study.id).unwrap();
    assert_eq!(saved.task("baseline").unwrap().state, "pending");
    assert!(saved.task("baseline").unwrap().run_ids.is_empty());
    store
        .conn
        .execute(
            "INSERT INTO runs(id,experiment_id,project_id,status,backend_json,created_at,updated_at) VALUES('run-2','exp','project','done','{}',3,4)",
            [],
        )
        .unwrap();
    let root = store.research_root(&study).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("metrics-baseline.md"), "# 指标\nacc=0.9").unwrap();
    store
        .research_attach_experiment_run(&study.id, "baseline", "run-2")
        .unwrap();
    store
        .research_reconcile_experiment_tasks(&study.id)
        .unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let baseline = saved.task("baseline").unwrap();
    assert_eq!(baseline.state, "completed");
    assert_eq!(baseline.artifacts.len(), 1);
    assert!(saved.ready("review").is_ok());
}

#[test]
fn custom_agent_mcp_bindings_freeze_into_snapshots() {
    let (_dir, store, study) = setup();
    // 自定义专家挂载 MCP 服务 id（注册表校验在入口层；store 层只持久化）。
    let agent = store
        .create_workflow_agent(crate::workflow::AgentInput {
            name: "量化分析师".into(),
            description: "负责技术指标计算与解读".into(),
            prompt: "你是量化分析专家。".into(),
            icon: String::new(),
            mcp_servers: vec!["mcp-quant".into()],
            user_skills: Vec::new(),
        })
        .unwrap();
    // 计划引用该自定义专家：快照冻结挂载（id/名称），内置角色为空。
    let mut input = plan();
    input.tasks[0].role = agent.id.clone();
    store.research_set_plan(&study.id, input).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let entry = saved.task("design").unwrap();
    let bindings = entry.agent.as_ref().unwrap().mcp_servers.clone();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0].id, "mcp-quant");
    // 未挂载的内置角色快照为空。
    let review = saved.task("review").unwrap();
    assert!(review.agent.is_none());
    // 会话级解析：未绑定任务的会话与缺注册表条目都不产生注入。
    assert!(
        crate::local::research::session_mcp_servers(&store, "expert-none")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn custom_agent_skill_bindings_freeze_into_snapshots() {
    let (_dir, store, study) = setup();
    // 自定义专家挂载上传技能名（入口层校验；store 层只持久化）。
    let agent = store
        .create_workflow_agent(crate::workflow::AgentInput {
            name: "文献提炼师".into(),
            description: "按上传技能操作".into(),
            prompt: "你是文献专家。".into(),
            icon: String::new(),
            mcp_servers: Vec::new(),
            user_skills: vec!["lab-protocol".into()],
        })
        .unwrap();
    // 计划引用该自定义专家：快照冻结技能名，内置角色为空。
    let mut input = plan();
    input.tasks[0].role = agent.id.clone();
    store.research_set_plan(&study.id, input).unwrap();
    let saved = store.research_study(&study.id).unwrap();
    let entry = saved.task("design").unwrap();
    let agent_snapshot = entry.agent.as_ref().unwrap();
    assert_eq!(agent_snapshot.mcp_servers.len(), 0);
    assert_eq!(agent_snapshot.user_skills, ["lab-protocol"]);
    let review = saved.task("review").unwrap();
    assert!(review.agent.is_none());
    // 会话→任务→快照的解析链路由 session_mcp_servers 共用（research_session_task），
    // 注入侧的集合过滤由 user_skills 自己的 write_into_session 作用域测试覆盖。
}
