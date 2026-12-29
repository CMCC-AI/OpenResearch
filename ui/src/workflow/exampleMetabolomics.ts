import { approvalGateId, DELIVERY_GATE_ID, SCOPE_GATE_ID, workflowExpertIds, type FlowPoint, type WorkflowAgent, type WorkflowDraftInput, type WorkflowTask } from "./model";

// 「靶向LC-MS代谢组定量表处理」固定示例：29 个任务的任务简报、依赖、产物与画布坐标移植自
// ~/.local/share/openresearch-metabolomics-trial/workflow.json（修正版设计包，2026-11-29 经部署脚本
// 灌入 slot-1 并随真实研究一路跑到交付），role 占位符按专家名解析成本实例的专家 id，并做两处适配：
// 1) 去掉传递性冗余的直接依赖（如 ingest-plan 同时挂 protocol 和 asset-audit）——执行顺序经
//    传递闭包不变、产物读取走 inputs，编辑器却会把这类线标成「多余的连线」挡住提交；
// 2) 分流「判断不了时怎么办」从旧版分支号（b1/b2/b3）改成直连下游任务 id——现行校验要求兜底
//    指向真实存在的直连下游任务；
// 3) 补检查点（G5:protocol）显式坐标与首尾 G1→起点、终点→G4 手动连线——无坐标时画布兜底布局
//    会把检查点推到流程底部、语义连线指回上游，G4 默认不带入线，两者观感都像接错线。
// 六位示例专家由后端在数据目录首次启动时装好（src/local/example_pack.rs，含各自挂的技能），
// 名字与 agent-skills/metabolomics-example/agents.json 一致；这里按名字找本实例的专家 id。
// 用户改名或删除后示例解析不到，对应任务红标且不再补建——改坏了是用户自己的操作。

/** 设计包里的 @roleKey 占位符 → 示例专家名（与 example_pack 安装的 agents.json 同源）。 */
const METABOLOMICS_AGENT_NAMES: Record<string, string> = {
  "@as-metabolomics-designer": "代谢组研究设计专家（阿谱）",
  "@as-metabolomics-data-steward": "代谢组数据整理专家（阿整）",
  "@as-metabolomics-qc": "代谢组质量控制专家（阿衡）",
  "@as-metabolomics-correction": "代谢组漂移校正专家（阿稳）",
  "@as-metabolomics-statistician": "代谢组统计分析专家（阿差）",
  "@as-metabolomics-interpreter": "代谢物生化解释专家（阿释）",
};

/** 29 个任务，与设计包逐字一致；role 保留 @roleKey 占位，构建时按上表替换。 */
const METABOLOMICS_TASKS: WorkflowTask[] = [
  {
    id: "asset-audit",
    role: "as-asset-auditor",
    brief: "清点项目材料：逐个实际读取数据文件，登记来源、用途、行数与列、单位、sha256，标出无法读取或不支持的格式。",
    dependsOn: [],
    outputs: ["assets/inventory.md", "assets/hashes.tsv"],
  },
  {
    id: "protocol",
    role: "@as-metabolomics-designer",
    brief: "把研究目标与样本表转成可检验的数据处理协议：数据尺度（浓度/峰面积、是否已归一化）、研究设计（配对/独立两组）、比较方向、纳入规则、缺失策略、质控阈值（逐条标明是用户指定还是你的建议）、统计模型与检验全集。只提出会改变分析路线的问题。",
    dependsOn: ["asset-audit"],
    outputs: ["protocol/protocol.json", "protocol/questions.md"],
    inputs: ["assets/inventory.md", "assets/hashes.tsv"],
    requiresApproval: true,
  },
  {
    id: "ingest-plan",
    role: "@as-metabolomics-data-steward",
    brief: "依据已确认的协议（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。）定义数据整理方案，不执行计算：样本/代谢物主键、字段与单位映射、长表/宽表解释、缺失原因分类、研究样本/混合QC/空白身份、转换规则。计算由后续实验节点按本方案执行。",
    dependsOn: ["protocol"],
    outputs: ["data/data-contract.json", "data/transform-rules.json"],
    inputs: ["protocol/protocol.json", "assets/inventory.md"],
  },
  {
    id: "exp-ingest-qc",
    role: "",
    brief: "按 data/data-contract.json 的整理方案编写并运行算子：规范化定量表（normalize_tables），并计算初始质控指标（compute_qc：逐特征缺失率、QC 精密度 RSD、空白污染、QC 与进样顺序的关系、组别×批次列联表）。只使用 Python 与 pandas/NumPy/SciPy。",
    dependsOn: ["ingest-plan"],
    outputs: ["data/normalized/measurements.tsv", "data/normalized/samples.tsv", "qc/initial/metrics.tsv", "qc/initial/filter-masks.tsv"],
    kind: "experiment",
  },
  {
    id: "qc-initial",
    role: "@as-metabolomics-qc",
    brief: "核对实验节点的真实输出，按已确认的协议（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。）评估数据质量，写出结构化质控判定 assessment.json（至少含 qc_pass、correctable_drift、fatal_issue 三个布尔字段、所用阈值、有效特征数、证据引用）与中文报告。无法计算的指标不得记为通过。",
    dependsOn: ["exp-ingest-qc"],
    outputs: ["qc/initial/assessment.json", "qc/initial/report.md"],
    inputs: ["qc/initial/metrics.tsv", "protocol/protocol.json"],
  },
  {
    id: "route-qc",
    role: "",
    brief: "初次质控分流",
    dependsOn: ["qc-initial"],
    outputs: ["routes/route-qc.decision.json"],
    kind: "route",
    route: {
      on: "agent",
      criteria: "读取质控判定与指标，按下面的优先级只选一条分支（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。）：\n1) 协议未确认、输入无效，或存在阻断问题（fatal_issue 为 true：键/单位无法解释、组别与批次完全混杂、无可用特征等）→ 转人工；\n2) 质控通过（qc_pass 为 true：按协议过滤后有足够有效特征，且所有必要质控指标都能计算并通过）→ 进入分析；\n3) 质控未通过，但可校正漂移证据齐备（correctable_drift 为 true：漂移证据成立、数据适用、QC 数量与进样覆盖满足协议、验证方案可执行）→ 校正漂移；\n4) 其他情况（质控未通过但无可校正证据、关键字段缺失或类型无效、无法判断）→ 转人工。\n字段缺失、不是布尔值、或证据互相矛盾时，一律按转人工处理，不要替它补默认值。",
      branches: [
        { id: "b1", label: "进入分析", when: "质控通过，直接用规范化后的原始数据分析" },
        { id: "b2", label: "校正漂移", when: "质控未通过且可校正漂移证据齐备，进入一次性的校正子流程" },
        { id: "b3", label: "转人工", when: "阻断、信息不足或其他无法自动继续的情况" },
      ],
      defaultBranch: "manual-qc-note",
    },
    inputs: ["qc/initial/assessment.json", "qc/initial/report.md", "qc/initial/metrics.tsv"],
  },
  {
    id: "select-version",
    role: "@as-metabolomics-data-steward",
    brief: "质控直接通过，未做校正。登记本次分析选用的数据版本：指向 data/normalized/ 下的规范表，记录每个文件的 sha256、来源（原始，未校正）；并写明研究设计类型（paired / independent）、比较方向，附协议文件 protocol/protocol.json 的路径与 sha256，供下游分流判断读取。",
    dependsOn: ["route-qc"],
    outputs: ["data/selected-version.json"],
    inputs: ["data/normalized/measurements.tsv", "data/normalized/samples.tsv"],
    routeBranch: "b1",
  },
  {
    id: "correction-plan",
    role: "@as-metabolomics-correction",
    brief: "制定一次有界的漂移校正方案，不执行计算：算法、按批次按特征用混合QC与进样顺序建模（不得用研究组别拟合）、平滑参数选择规则、最少QC数、覆盖范围与不外推、校正因子边界、留出/交叉验证方案、失败规则、不可校正特征的处理。",
    dependsOn: ["route-qc"],
    outputs: ["correction/plan.json"],
    inputs: ["qc/initial/assessment.json", "qc/initial/metrics.tsv"],
    routeBranch: "b2",
  },
  {
    id: "manual-qc-note",
    role: "@as-metabolomics-qc",
    brief: "把阻断项、缺失信息、无法计算的指标整理成给研究人员看的中文说明：这次为什么不能自动继续、具体缺什么、建议补充什么信息或如何修订协议。不改动任何数据与阈值。",
    dependsOn: ["route-qc"],
    outputs: ["manual/initial-qc/issues.md"],
    inputs: ["qc/initial/assessment.json"],
    routeBranch: "b3",
  },
  {
    id: "manual-qc",
    role: "",
    brief: "人工处理：按 issues.md 补充信息或修订协议后，在这里写下处理说明",
    dependsOn: ["manual-qc-note"],
    outputs: ["manual/initial-qc/handling.md"],
    kind: "human",
  },
  {
    id: "exp-correct",
    role: "",
    brief: "按 correction/plan.json 实现并运行漂移校正（correct_drift）：输出校正值与校正因子、留出QC验证结果，并用与初始质控相同的算子重新计算校正后的质控指标。不得使用研究组别标签拟合，只校正一次。",
    dependsOn: ["correction-plan"],
    outputs: ["data/corrected/measurements.tsv", "correction/factors.tsv", "correction/validation.json", "qc/post-correction/metrics.tsv"],
    kind: "experiment",
  },
  {
    id: "qc-recheck",
    role: "@as-metabolomics-qc",
    brief: "用与初次质控完全相同的阈值独立复检校正后数据（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。；阈值见研究目录下的 protocol/protocol.json）：读取校正后指标与留出验证结果，写 assessment.json（qc_pass、fatal_issue 等布尔字段）与中文报告。禁止放宽阈值。",
    dependsOn: ["exp-correct"],
    outputs: ["qc/post-correction/assessment.json", "qc/post-correction/report.md"],
    inputs: ["qc/post-correction/metrics.tsv", "correction/validation.json"],
  },
  {
    id: "route-recheck",
    role: "",
    brief: "校正复检分流",
    dependsOn: ["qc-recheck"],
    outputs: ["routes/route-recheck.decision.json"],
    kind: "route",
    route: {
      on: "agent",
      criteria: "读取校正后的质控判定与验证结果，只选一条分支（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。）：协议未确认、存在阻断问题、留出验证未通过，或质控仍未通过 → 转人工（不再校正）；质控通过且校正验证成立 → 复检通过。字段缺失或无法判断时转人工。",
      branches: [
        { id: "b1", label: "复检通过", when: "校正后质控通过且留出验证成立" },
        { id: "b2", label: "转人工", when: "校正后仍不合格或无法判断，不再校正" },
      ],
      defaultBranch: "manual-recheck-note",
    },
    inputs: ["qc/post-correction/assessment.json", "qc/post-correction/report.md"],
  },
  {
    id: "select-version-corrected",
    role: "@as-metabolomics-data-steward",
    brief: "漂移校正一次后复检通过。登记本次分析选用的数据版本：指向 data/corrected/ 下的校正表，记录 sha256、来源（漂移校正一次）、校正方案与验证结果路径；并写明研究设计类型（paired / independent）、比较方向，附协议文件 protocol/protocol.json 的路径与 sha256，供下游分流判断读取。",
    dependsOn: ["route-recheck"],
    outputs: ["data/selected-version-corrected.json"],
    inputs: ["data/corrected/measurements.tsv", "correction/factors.tsv", "correction/validation.json"],
    routeBranch: "b1",
  },
  {
    id: "manual-recheck-note",
    role: "@as-metabolomics-qc",
    brief: "把阻断项、缺失信息、无法计算的指标整理成给研究人员看的中文说明：这次为什么不能自动继续、具体缺什么、建议补充什么信息或如何修订协议。不改动任何数据与阈值。",
    dependsOn: ["route-recheck"],
    outputs: ["manual/post-correction/issues.md"],
    inputs: ["qc/post-correction/assessment.json"],
    routeBranch: "b2",
  },
  {
    id: "manual-recheck",
    role: "",
    brief: "人工处理：校正后仍未通过。补充信息或修订协议后，在这里写下处理说明",
    dependsOn: ["manual-recheck-note"],
    outputs: ["manual/post-correction/handling.md"],
    kind: "human",
  },
  {
    id: "route-design",
    role: "",
    brief: "研究设计分流",
    dependsOn: ["select-version", "select-version-corrected"],
    outputs: ["routes/route-design.decision.json"],
    kind: "route",
    route: {
      on: "agent",
      criteria: "从本次实际产出的数据版本登记文件（data/selected-version.json 或 data/selected-version-corrected.json，二选一）读取研究设计类型、比较方向与协议路径（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。），判断本次分析该走哪条统计路线，只选一条分支：研究设计有效（独立实验单位、配对标识、组别、样本量、模型可识别性均已核对），且是同一受试者的两条件配对比较 → 配对设计；设计有效且为独立两组 → 独立两组；设计不完整（如配对信息缺失）、多组/纵向/重复测量等超出本版本支持范围，或无法判断 → 设计无效或不支持。",
      branches: [
        { id: "b1", label: "配对设计", when: "同一受试者前后配对的两条件比较" },
        { id: "b2", label: "独立两组", when: "相互独立的两组比较" },
        { id: "b3", label: "设计无效或不支持", when: "设计不完整或超出本版本支持范围" },
      ],
      defaultBranch: "manual-design-note",
    },
    inputs: ["data/selected-version.json", "data/selected-version-corrected.json"],
  },
  {
    id: "stats-contract-paired",
    role: "@as-metabolomics-statistician",
    brief: "按配对设计写统计分析合同，不执行计算（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。；协议见研究目录下的 protocol/protocol.json，数据版本见 data/selected-version*.json）：比较方向、按 subject_id 对齐规则、变换、纳入样本、缺失策略、配对检验、效应量与置信区间、BH 校正所用的检验全集、敏感性分析、随机种子。",
    dependsOn: ["route-design"],
    outputs: ["analysis/contract.paired.json"],
    routeBranch: "b1",
  },
  {
    id: "stats-contract-independent",
    role: "@as-metabolomics-statistician",
    brief: "按独立两组设计写统计分析合同，不执行计算（研究协议已由用户在确认页批准；protocol.json 里若仍写着待确认，以本说明为准。；协议见研究目录下的 protocol/protocol.json，数据版本见 data/selected-version*.json）：比较方向、独立生物样本计数、变换、纳入样本、缺失策略、Welch 检验或可识别的协变量模型、效应量与置信区间、BH 校正所用的检验全集、敏感性分析、随机种子。",
    dependsOn: ["route-design"],
    outputs: ["analysis/contract.independent.json"],
    routeBranch: "b2",
  },
  {
    id: "manual-design-note",
    role: "@as-metabolomics-statistician",
    brief: "把研究设计无效或不受支持的原因整理成给研究人员看的中文说明（协议见研究目录下的 protocol/protocol.json）：缺什么信息、哪些部分本版本不支持、建议如何修订。",
    dependsOn: ["route-design"],
    outputs: ["manual/design/issues.md"],
    routeBranch: "b3",
  },
  {
    id: "manual-design",
    role: "",
    brief: "人工处理：研究设计无效或暂不支持。补充信息后在这里写下处理说明",
    dependsOn: ["manual-design-note"],
    outputs: ["manual/design/handling.md"],
    kind: "human",
  },
  {
    id: "exp-stats",
    role: "",
    brief: "按本次实际产出的统计分析合同（analysis/contract.paired.json 与 analysis/contract.independent.json 二选一）与选中的数据版本（data/selected-version*.json），实现并运行 compute_statistics：全部检验的效应量、置信区间、原始 p 值与 BH 校正 q 值，不可检验项及原因，敏感性分析。只使用 Python 与 pandas/NumPy/SciPy。",
    dependsOn: ["stats-contract-paired", "stats-contract-independent"],
    outputs: ["analysis/tests.tsv", "analysis/effect-sizes.tsv", "analysis/sensitivity.tsv", "analysis/summary.json"],
    kind: "experiment",
  },
  {
    id: "stats-verify",
    role: "@as-metabolomics-statistician",
    brief: "核验实验节点的真实统计输出：逐项检查检验全集、有效样本量与完整配对数、效应量、p/q 值、敏感性说明是否与合同一致，不可检验项是否都有理由。写出核验结论。",
    dependsOn: ["exp-stats"],
    outputs: ["analysis/verification.json", "analysis/verification.md"],
    inputs: ["analysis/tests.tsv", "analysis/effect-sizes.tsv", "analysis/summary.json"],
  },
  {
    id: "interpret",
    role: "@as-metabolomics-interpreter",
    brief: "把统计结果映射到代谢物身份与生化过程：观察、文献支持与机制假说分开写；身份或物种信息不足时跳过富集并说明原因。",
    dependsOn: ["stats-verify"],
    outputs: ["interpretation/mapping.tsv", "interpretation/claims.json", "interpretation/report.md"],
    inputs: ["analysis/tests.tsv", "analysis/effect-sizes.tsv", "analysis/verification.json"],
  },
  {
    id: "write-report",
    role: "as-evidence-writer",
    brief: "依据真实统计与解释结果撰写中文研究报告：原始/处理后样本数与代谢物数、每项过滤原因、质控前后对比、完整统计表、数据血缘与限制。没有可信差异也是有效结果。",
    dependsOn: ["interpret"],
    outputs: ["report/draft.md"],
    inputs: ["interpretation/report.md", "interpretation/claims.json", "analysis/summary.json"],
  },
  {
    id: "edit-figures",
    role: "as-figure-citation-editor",
    brief: "整理报告的图表与引用：逐条核对正文声明对应的统计表、图和来源定位，产出最终报告。",
    dependsOn: ["write-report"],
    outputs: ["report/report.md"],
    inputs: ["report/draft.md"],
  },
  {
    id: "independent-review",
    role: "as-independent-reviewer",
    brief: "独立审查报告：论证、证据覆盖、统计结论是否被数据支持、阴性结果与限制，列出需要处理的问题。",
    dependsOn: ["edit-figures"],
    outputs: ["review/independent.md"],
    inputs: ["report/report.md"],
    gateDownstream: true,
    maxRework: 2,
  },
  {
    id: "citation-audit",
    role: "as-quality-citation-auditor",
    brief: "逐项核验正文声明与统计表、解释证据和文献来源的定位，输出引用审计记录。",
    dependsOn: ["independent-review"],
    outputs: ["audit/citations.md"],
    inputs: ["report/report.md"],
    gateDownstream: true,
  },
  {
    id: "package",
    role: "as-research-package-curator",
    brief: "整理最终报告、统计表、质控与审查记录、失败与限制，形成成果归档清单。",
    dependsOn: ["citation-audit"],
    outputs: ["package/manifest.md"],
    inputs: ["report/report.md", "review/independent.md", "audit/citations.md"],
  },
];

/** 纵向分层网格坐标，与设计包一致（列距 320、行距 300），29 节点下实测可读。 */
const METABOLOMICS_POSITIONS: Record<string, FlowPoint> = {
  "asset-audit": { x: 0, y: 0 },
  "protocol": { x: 0, y: 300 },
  "ingest-plan": { x: 0, y: 600 },
  "exp-ingest-qc": { x: 0, y: 900 },
  "qc-initial": { x: 0, y: 1200 },
  "route-qc": { x: 0, y: 1500 },
  "select-version": { x: 0, y: 1800 },
  "correction-plan": { x: 320, y: 1800 },
  "manual-qc-note": { x: 640, y: 1800 },
  "exp-correct": { x: 0, y: 2100 },
  "manual-qc": { x: 320, y: 2100 },
  "qc-recheck": { x: 0, y: 2400 },
  "route-recheck": { x: 0, y: 2700 },
  "select-version-corrected": { x: 0, y: 3000 },
  "manual-recheck-note": { x: 320, y: 3000 },
  "manual-recheck": { x: 0, y: 3300 },
  "route-design": { x: 320, y: 3300 },
  "stats-contract-paired": { x: 0, y: 3600 },
  "stats-contract-independent": { x: 320, y: 3600 },
  "manual-design-note": { x: 640, y: 3600 },
  "exp-stats": { x: 0, y: 3900 },
  "manual-design": { x: 320, y: 3900 },
  "stats-verify": { x: 0, y: 4200 },
  "interpret": { x: 0, y: 4500 },
  "write-report": { x: 0, y: 4800 },
  "edit-figures": { x: 0, y: 5100 },
  "independent-review": { x: 0, y: 5400 },
  "citation-audit": { x: 0, y: 5700 },
  "package": { x: 0, y: 6000 },
};

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createMetabolomicsExample(agents: WorkflowAgent[]): WorkflowDraftInput {
  // 占位符 → 本实例专家：先按 roleKey 查专家名，再在用户专家清单里按名字精确匹配。
  // 名字对不上（被改名或删除）时保留占位符原样，校验照常红标，不猜也不补建。
  const byName = new Map(agents.map((agent) => [agent.name, agent.id]));
  const resolveRole = (role: string): string => {
    const name = METABOLOMICS_AGENT_NAMES[role];
    return name ? byName.get(name) ?? role : role;
  };
  const tasks: WorkflowTask[] = clone(METABOLOMICS_TASKS).map((task) =>
    task.role.startsWith("@") ? { ...task, role: resolveRole(task.role) } : task,
  );
  const positions: Record<string, FlowPoint> = clone(METABOLOMICS_POSITIONS);
  // protocol 开了完成后确认：检查点坐标显式放在它与下游整理任务之间的右侧空档——
  // 无坐标时画布兜底会把检查点推到流程底部，语义连线却指回上游，看起来像接错线。
  positions[approvalGateId("protocol")] = { x: 320, y: 500 };
  return {
    name: "靶向LC-MS代谢组定量表处理",
    objective: "",
    summary: "",
    workflow: "custom",
    tasks,
    expertIds: workflowExpertIds({ expertIds: [], tasks }),
    positions,
    viewport: null,
    frames: [],
    // 首尾手动连线：补上 研究开始→起点任务 与 终点任务→研究结束，首尾节点不悬空。
    systemLinks: [{ source: SCOPE_GATE_ID, target: "asset-audit" }, { source: "package", target: DELIVERY_GATE_ID }],
  };
}
