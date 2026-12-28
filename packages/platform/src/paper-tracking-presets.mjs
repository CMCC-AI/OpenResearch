export const ARXIV_CATEGORY_CATALOG = [
  { code: "cs.AI", label: "人工智能 (cs.AI)", group: "计算机科学" },
  { code: "cs.LG", label: "机器学习 (cs.LG)", group: "计算机科学" },
  { code: "cs.CL", label: "计算与语言 (cs.CL)", group: "计算机科学" },
  { code: "cs.CV", label: "计算机视觉 (cs.CV)", group: "计算机科学" },
  { code: "cs.DC", label: "分布式与并行计算 (cs.DC)", group: "计算机科学" },
  { code: "cs.AR", label: "硬件架构 (cs.AR)", group: "计算机科学" },
  { code: "cs.OS", label: "操作系统 (cs.OS)", group: "计算机科学" },
  { code: "cs.PF", label: "性能工程 (cs.PF)", group: "计算机科学" },
  { code: "cs.RO", label: "机器人学 (cs.RO)", group: "计算机科学" },
  { code: "cs.CR", label: "安全与密码学 (cs.CR)", group: "计算机科学" },
  { code: "cs.SE", label: "软件工程 (cs.SE)", group: "计算机科学" },
  { code: "cs.IR", label: "信息检索 (cs.IR)", group: "计算机科学" },
  { code: "cs.MA", label: "多智能体系统 (cs.MA)", group: "计算机科学" },
  { code: "stat.ML", label: "统计机器学习 (stat.ML)", group: "统计与数学" },
  { code: "math.OC", label: "优化与控制 (math.OC)", group: "统计与数学" },
  { code: "q-bio.BM", label: "生物分子 (q-bio.BM)", group: "生命与科学" },
  { code: "q-bio.QM", label: "定量方法 (q-bio.QM)", group: "生命与科学" },
  {
    code: "physics.chem-ph",
    label: "化学物理 (physics.chem-ph)",
    group: "物理与工程",
  },
  {
    code: "cond-mat.mtrl-sci",
    label: "材料科学 (cond-mat.mtrl-sci)",
    group: "物理与工程",
  },
  { code: "eess.SY", label: "系统与控制 (eess.SY)", group: "物理与工程" },
];

export const QUICK_EXCLUDE_OPTIONS = [
  "纯 Survey 综述",
  "纯数据集 / Benchmark",
  "纯应用层微调",
  "缺乏定量消融的概念探讨",
  "端侧小模型裁剪部署",
];

export const TRACKING_PRESET_TEMPLATES = [
  {
    id: "llm-inference-systems",
    name: "大模型推理系统加速",
    tagline: "聚焦 PD 分离、KV Cache 量化压缩、投机解码与集群调度。",
    intentDescription:
      "追踪数据中心场景下的大语言模型推理系统优化，重点关注 Prefill-Decode 分离架构、跨节点 KV Cache 传输调度、低比特量化融合算子与投机解码的端到端吞吐和延迟实测。",
    structuredProfile: {
      core_topics: ["PD分离", "KV Cache 量化", "投机解码", "推理集群调度"],
      method_preferences: [
        "系统架构创新",
        "CUDA/Triton 算子融合",
        "大规模集群实测",
      ],
      strict_boundaries: ["仅数据中心推理系统", "排除纯训练算法与端侧 NPU"],
    },
    negativeFilters: ["纯 Survey 综述", "纯数据集 / Benchmark", "纯应用层微调"],
    arxivCategories: ["cs.DC", "cs.LG", "cs.AR", "cs.PF"],
    dailyQuota: 8,
    qualityThreshold: 7.0,
    strictMode: true,
  },
  {
    id: "agent-tooling-safety",
    name: "多智能体编排与工具安全",
    tagline: "覆盖 Coding Agent Harness、MCP 协议隔离、工具调用与评测。",
    intentDescription:
      "追踪大语言模型多智能体协作编排、代码智能体 Harness 工程、工具调用可靠性、MCP 协议权限隔离以及防提示词注入执行安全方向的扎实方法与系统论文。",
    structuredProfile: {
      core_topics: [
        "Coding Agent",
        "多智能体编排",
        "工具调用可靠性",
        "MCP 执行安全",
      ],
      method_preferences: [
        "沙箱隔离机制",
        "状态机/工作流验证",
        "真实任务基准消融",
      ],
      strict_boundaries: ["排除纯 Prompt 工程技巧", "排除无系统实现的概念框架"],
    },
    negativeFilters: ["纯 Survey 综述", "缺乏定量消融的概念探讨"],
    arxivCategories: ["cs.AI", "cs.SE", "cs.CR", "cs.MA", "cs.CL"],
    dailyQuota: 8,
    qualityThreshold: 7.0,
    strictMode: true,
  },
  {
    id: "ai4s-molecular-design",
    name: "AI4S 分子生成与蛋白设计",
    tagline: "聚焦扩散/流匹配生成、分子动力学代理模型与湿实验验证。",
    intentDescription:
      "追踪人工智能赋能科学研究中的小分子与蛋白质从头设计、等变图网络、流匹配/扩散生成模型及分子动力学加速代理模型，优先关注有严谨物理约束或实验验证的工作。",
    structuredProfile: {
      core_topics: [
        "蛋白质设计",
        "分子生成",
        "等变神经网络",
        "流匹配/扩散模型",
      ],
      method_preferences: [
        "物理约束建模",
        "开源权重/代码",
        "湿实验或 DFT 验证",
      ],
      strict_boundaries: ["排除纯下游医疗影像分类", "排除仅替换主干网络的微调"],
    },
    negativeFilters: ["纯 Survey 综述", "纯应用层微调"],
    arxivCategories: ["q-bio.BM", "physics.chem-ph", "cs.LG", "cs.AI"],
    dailyQuota: 6,
    qualityThreshold: 7.2,
    strictMode: true,
  },
  {
    id: "embodied-world-models",
    name: "具身智能与世界模型",
    tagline: "覆盖 VLA 策略架构、视频世界模型、Sim2Real 与灵巧操作。",
    intentDescription:
      "追踪机器人具身操作中的 Vision-Language-Action (VLA) 策略、可控物理世界模型、触觉感知融合与高效 Sim2Real 迁移，重点关注真机泛化指标与开源仿真基准。",
    structuredProfile: {
      core_topics: ["VLA 策略", "世界模型", "灵巧操作", "Sim2Real 迁移"],
      method_preferences: [
        "真机实验验证",
        "闭环控制建模",
        "开源代码与策略权重",
      ],
      strict_boundaries: ["排除纯自动驾驶规划", "排除纯图像生成视频"],
    },
    negativeFilters: ["纯 Survey 综述", "纯数据集 / Benchmark"],
    arxivCategories: ["cs.RO", "cs.CV", "cs.AI", "cs.LG"],
    dailyQuota: 8,
    qualityThreshold: 7.0,
    strictMode: true,
  },
  {
    id: "long-context-multimodal",
    name: "多模态长上下文理解",
    tagline: "关注原生多模态架构、长视频稀疏注意力与跨模态检索定位。",
    intentDescription:
      "追踪超长上下文（64K+）多模态理解与原生统一架构，重点关注视觉 Token 压缩、长视频时序稀疏注意力、高精度跨模态检索及消除幻觉的推理机制。",
    structuredProfile: {
      core_topics: [
        "长上下文多模态",
        "视觉 Token 压缩",
        "稀疏注意力",
        "幻觉抑制",
      ],
      method_preferences: [
        "原生架构改进",
        "长序列检索消融",
        "计算开销量化对比",
      ],
      strict_boundaries: ["排除仅做短图文描述微调", "排除纯美学图像编辑"],
    },
    negativeFilters: ["纯 Survey 综述", "纯应用层微调"],
    arxivCategories: ["cs.CV", "cs.CL", "cs.LG", "cs.IR"],
    dailyQuota: 8,
    qualityThreshold: 7.0,
    strictMode: true,
  },
  {
    id: "rl-reasoning-posttrain",
    name: "后训练对齐与强化学习推理",
    tagline: "聚焦 RLVR、过程奖励模型、测试时扩展与可验证数学代码推理。",
    intentDescription:
      "追踪大语言模型后训练与推理强化学习（RLVR、GRPO 变体、过程奖励模型 PRM）、测试时计算扩展与自我纠错机制，关注奖励设计、探索效率与分布外泛化。",
    structuredProfile: {
      core_topics: ["RLVR", "过程奖励模型", "测试时扩展", "GRPO / 策略优化"],
      method_preferences: [
        "理论分析清晰",
        "多基准公平基线对比",
        "开源训练配方",
      ],
      strict_boundaries: ["排除纯垂直领域 SFT 数据拼接", "排除纯人工偏好问卷"],
    },
    negativeFilters: ["纯 Survey 综述", "纯数据集 / Benchmark", "纯应用层微调"],
    arxivCategories: ["cs.LG", "cs.CL", "cs.AI", "stat.ML"],
    dailyQuota: 8,
    qualityThreshold: 7.1,
    strictMode: true,
  },
];

export const ALL_DEFAULT_SYNC_CATEGORIES = Array.from(
  new Set(TRACKING_PRESET_TEMPLATES.flatMap((t) => t.arxivCategories)),
);
