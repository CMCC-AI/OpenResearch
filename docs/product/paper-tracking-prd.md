# 产品需求文档（PRD）：论文追踪（Paper Tracking）

| 文档属性 | 内容 |
| --- | --- |
| **模块名称** | 论文追踪（Paper Tracking） |
| **所属产品** | MobileSci（与「论文发现」「论文精读」组成“发现 → 追踪 → 精读”科研闭环） |
| **文档版本** | v1.1（确立“精准追踪 + 显式反馈 + 提案式演进”克制路线） |
| **核心目标** | 从每日 1000+ 篇高频更新的 arXiv 论文中，严格按照用户主动定义的追踪边界，每日稳定严选 0~15 篇高价值论文并直通精读 |

> **落地架构决议（2026-12-26 确认）**
>
> 1. **存储与运行边界**：共享底池与三级漏斗部署于 `packages/platform`（PostgreSQL 17）。向量列采用 PostgreSQL 原生 `real[]` 存储 + 服务端内存精确 Cosine / RRF 计算，零容器镜像变更，100% 兼容 `postgres:17-alpine` 及任意 Embedding 维度（1024/1536/3072）。
> 2. **三端鉴权互通**：浏览器门户与云端工作空间使用 `/api/platform/paper-tracking/*`（Cookie 会话）；本地桌面端 / `orx up` 网关登录态使用 `/api/platform-gateway/paper-tracking/*`，由 Rust `orx` 携带 Bearer Token 转发至平台 `/api/platform/local-client/paper-tracking/*`。
> 3. **模型配置复用**：复用平台 `TOKEN_QUOTA_MODELS_FILE`，扩展可选字段 `trackingEmbeddingModel`、`trackingFastModel`、`trackingReasoningModel`（支持环境变量覆盖；L2/画像提炼默认回退 `discoverDefaultModel`；未配置 Embedding 模型时自动降级为多字段 BM25/TF-IDF + 结构化特征 RRF）。
> 4. **一键精读闭环（站内闭环 + DeepXiv 并行）**：点击「一键精读」展开站内 `DeepReadDrawer` 精读启动舱，展示 L3 生成的 2 个定制化技术追问（`deep_read_hooks`），点击即通过 `stageComposerDraft` 携带论文上下文进入科研会话；当 DeepXiv 已连接时，并列提供「DeepXiv 解读 ↗」SSO 直达入口。
> 5. **可观测性补齐**：新增 `arxiv_sync_batches` 记录全局同步批次，新增 `track_daily_runs` 保存单主题单日漏斗计数、`discarded_notes` 与未达质量线前 5 篇 `near_miss_papers`，在不破坏 `track_daily_deliveries` 跨天唯一去重约束的前提下支撑 0 篇严选空态的透明展示。

---

## 一、 产品定位与核心原则

### 1.1 核心痛点

1. **信噪比过低**：arXiv 工作日日均新增超千篇论文，大量为常规微调或同质化工作，传统按分类或关键词订阅噪音极大。
2. **规则维护成本高**：研究方向会随课题推进演进，手动反复重写布尔检索式容易弃用；但纯黑盒推荐又容易导致专题“串味”。
3. **追踪与消化割裂**：外部推送渠道缺乏上下文，难以快速判断“为什么与我有关”，也无法一键衔接深度精读。

### 1.2 产品设计原则

* **严格精准追踪**：只推送符合用户明确定义的主题、种子论文与实体范围的论文，**不做“跨界探索/猜你喜欢”**，宁可少推也不塞入偏题内容。
* **显式反馈驱动排序**：每日排序微调仅响应用户在该追踪主题下主动点击的显式反馈（点赞、点踩及原因、屏蔽词、增补种子），**不做“静默自动扩充”**。
* **提案式可控演进**：系统在后台观察用户近期的精读与反馈趋势，但绝不擅自修改追踪规则，而是定期生成「追踪方向更新建议」，由用户一键拍板是否采纳或拆分为新主题。

### 1.3 目标业务指标

* **筛选精准度（Precision@K）**：每日推送论文的显式正向反馈率目标 ≥ 35%，负向点踩率 ≤ 15%。
* **精读转化率**：从每日追踪简报一键跳转「论文精读」的日活用户占比目标 ≥ 25%。
* **留存率**：创建追踪主题后的 30 日周留存率目标 ≥ 45%。
* **推理成本控制**：通过“全局共享论文底池 + 三级漏斗”架构降低单用户单日筛选与生成成本。

---

## 二、 核心业务架构与状态流转

1. **全局同步与预处理（北京时间工作日 08:30 / 10:00）**：拉取 arXiv 新论文 → 跨天与版本号去重（`arxiv_base_id`）→ 抽取代码链接、第一作者机构及论文类型 → 生成标题+摘要 Embedding 入库。
2. **L1 粗召回（1000+ → 150 篇）**：学科分类过滤（高相似种子保留 Cosine > 0.85 跨分类通道）+ 显式意图路 + 种子与正向质心路 + 负向排除降权 + 实体命中保送（RRF 融合）。
3. **L2 精排打分（150 → 20~25 篇）**：轻量级 LLM 按每批 10~15 篇打分（`relevance`、`novelty`、`practicality`、`hard_exclude`），后端按固定公式加权：
   `Score_L2 = 0.50 * Relevance + 0.25 * Novelty + 0.15 * Practicality + 0.10 * EntityBonus - NegativePenalty`
   过滤 `hard_exclude = true`、`Relevance < 6` 或 `Score_L2 < 5.8`。
4. **L3 终选与简报合成（20~25 → 0~15 篇）**：强推理 LLM 严格边界校验、同质化聚类去重与宁缺毋滥截断；后端三道防幻觉校验（`paper_id` 合法性、`[论文名]` 引用存在性、质量线与配额截断）。
5. **交付与双轨反馈闭环**：`ranking_active`（30 天指数半衰期衰减，低于 `0.1` 移出）与 `proposal_only`（严格隔离，仅用于 V2 周度提案）双轨隔离。

---

## 三、 核心状态机

* `track_status`：`draft` → `active` ↔ `paused` → `archived`
* `delivery_item_status`：`unread` → `viewed` → `deep_reading` / `bookmarked` / `dismissed`
* `proposal_status`：`pending` → `accepted` / `split_created` / `edited_accepted` / `rejected`

---

## 四、 核心数据表（PostgreSQL 17）

见迁移文件 `packages/platform/migrations/017.sql`：

* `arxiv_papers`：全局共享 arXiv 底池表（`embedding real[]`）。
* `arxiv_sync_batches`：全局同步批次记录表。
* `track_subscriptions`：用户追踪主题配置表（单用户未归档主题上限 3 个）。
* `track_daily_runs`：单主题单日漏斗审计与 0 篇空态快照表。
* `track_daily_deliveries`：每日追踪简报交付记录表（`UNIQUE (subscription_id, arxiv_base_id)`）。
* `track_feedback_events`：显式反馈与提案观察信号表（`CHECK (signal_scope IN ('ranking_active', 'proposal_only'))`）。
* `track_profile_proposals`：V2 周度追踪方向更新提案表。

---

## 五、 分阶段路线图

* **MVP（第 1 期，本次交付）**：共享底池同步、主题创建与编辑、三级精准漏斗、站内每日简报与「一键精读」启动舱（+ DeepXiv 并行入口）、0 篇空态与周末回顾视图、显式反馈与 30 天衰减、「发现/精读 → 加入追踪种子」联动。
* **V2（第 2 期，已预留表结构与接口字段）**：精读行为 `proposal_only` 采集、周日提案引擎与一键采纳/拆分新主题卡片、邮件与桌面端定时通知推送。
