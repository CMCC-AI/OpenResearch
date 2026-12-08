# 官方 v0.2.31 ~ v0.2.32 差异分析、优先级评估与选择性回移台账（2026-12-08）

## 一、核查范围与判断边界

- **核查上游标签范围**：
  - `v0.2.30`（`b7427582`）→ `v0.2.31`（`45a8d4a7dcea8d038a8f74ca4811f998d6c24f38`，66 个 PR）→ `v0.2.32`（`67fde0c6ce5432fe41e6c44a3d8cf1a64064b5a6`，13 个 PR），合计 **79 个上游 PR**。
- **当前仓库基线**：`feat/ai4s-product`；Git 共同祖先保持 `v0.2.19`（`1d8a2854`），`product-upstream.json` 当前仍保持 `productVersion = 0.2.30-mobilesci.1`、`backportTarget = v0.2.30`（`partial`）、`updateChannel = product-disabled`（将在后续锁定 `0.2.32-mobilesci.1` 发版时与 `Cargo.toml` / `Cargo.lock` 一并推进至 `v0.2.32`）。
- **架构与红线边界**：
  - **OpenCode 主线与托管私人空间**：MobileSci 以 OpenCode 2.4.3+ 为主线、采用容器化多用户私人空间、平台 `model-gateway` 月度 Token 额度，以及自研科研工作流画布、专家团（G1/G5/G4 门控与证据链）、主对话群聊时间线、论文发现与科学算子库。
  - **重合能力先期落地**：上游 `v0.2.31 #1208`（空闲 OpenCode server 内存回收）已在 MobileSci 通过 `src/local/opencode.rs`（`start_reaper`、`reap_idle_at`、`use_session` 引用计数、进程组 `SIGKILL`）与 `src/local/agent_lifecycle.rs`（cgroup 感知 `IdlePolicy`）完整落地；`TurnCtx` 也已分离 `FLUSH_INTERVAL`（75ms）与 `CHECKPOINT_INTERVAL`（1s）且具备 `!has_prompt` 快速路径。
  - **红线排除**：不跟随上游删除 Rust/UI 单测（`#1272`/`#1259`/`#1256`）、不引入全仓注释清理（`#1276`）、不引入桌面端多机 Inbox/Settings 重构（`#1245`/`#1289` 主体）、不启用 `alphaXiv` 遥测/自更新/非 OpenCode 编码代理专属逻辑及阶段 C 新实验引擎。

---

## 二、第一批（P0）已落地回移与既有覆盖汇总

| 类别 | 官方 PR | 所在版本 | 解决的问题与 MobileSci 适配说明 |
| --- | --- | --- | --- |
| **已提前覆盖** | `#1208` | `v0.2.31` | 空闲 OpenCode 服务进程回收；MobileSci 已在 `src/local/opencode.rs`、`src/local/agent_lifecycle.rs` 与 `src/commands/up.rs` 实现 `use_session` RAII 引用计数 + cgroup 感知 `IdlePolicy` reaper，无需重复改造。 |
| **P0-1 回环提速** | `#1284` | `v0.2.32` | `src/net.rs` `loopback_client()` 设置 `.tls_built_in_root_certs(false)` 跳过本地明文回环不必要的系统证书加载；`src/local/local_models.rs` 与 `src/commands/up/papers.rs` 中允许 `https://localhost` 的分支改走 `remote_client().no_proxy()` 保留证书校验，并补充单测。 |
| **P0-2 防卡死** | `#1218` | `v0.2.31` | `src/local/chat/parts.rs` `upsert_preserving_children` 在合并 target metadata 前通过 `Value::as_object_mut` 检查，避免工具流式 `input` 仍为 JSON 字符串片段时 panic/卡死；在 `src/local/chat/cap_tests.rs` 补单测。 |
| **P0-3 避免嵌套开库** | `#1182` | `v0.2.31` | `src/local/git.rs` `existing_session_worktree_path` 与 `ensure_session_worktree` 改为接收调用方 `&Store`，`remove_session_worktree` 直接使用 `owner_worktree_path`，消除持有 SQLite 写锁期间重入 `Store::open()` 触发 `database is locked`；同步适配 `src/commands/up/{files,terminal,projects}.rs`、`src/local/chat/{mod,dispatch,watcher}.rs`、`src/local/opencode.rs`、`src/local/harness/opencode_v2.rs`，并补持锁测试。 |
| **P0-4 免锁热开库** | `#1244` | `v0.2.31` | `build.rs` 新增零依赖 FNV-1a `fingerprint_store_schema()` 覆盖全部 18 个 store schema/迁移源文件生成 `ORX_STORE_SCHEMA`；`src/store/mod.rs` 新增 `store_metadata` 表，已匹配当前 build schema 指纹的库只读快速放行（保留 MobileSci `chat_spawns` 表）；将无主 `native_invocation_identities` 清理移入 `src/store/telemetry.rs` 写入路径；更新 `src/store/{tests,steering_tests,telemetry}.rs` 并新增免锁打开单测。 |
| **P0-5 写事务升级** | `#1262`（适用部分） | `v0.2.31` | 将 `Store::begin`（`src/store/mod.rs`）、`open_profiled` `user_version` 回填、`src/store/chat_turns.rs`（5 处写事务）、`src/store/projects.rs`（`set_experiments_archived`）及 `src/store/research/archive_retention.rs`（`migrate`）升级为 `BEGIN IMMEDIATE`，避免读后升级写绕过 `busy_timeout` 直接报 `SQLITE_BUSY`；保留只读快照事务为 deferred；在 `src/store/tests.rs` 新增并发等待单测。（注：`synchronous = NORMAL` 与流式节流已在 MobileSci 既有代码中存在，且 MobileSci 无上游 FTS5 `chat_search` 表。） |
| **P0-6 OpenCode 实时 Steer** | `#1206` | `v0.2.31` | `src/local/harness/opencode.rs` 启用 `supports_steering() -> true`；`src/local/harness/opencode_v2.rs` 接入运行中 `/prompt` inbox 投递、`session.inbox.delivered` 匹配、`Turn::settle_steers` 回退未读 steer 到队列、以及 `detect` 按 `legacy_v2_api` 标记 `supports_steering`；`src/local/opencode.rs` 与 `src/local/chat/{mod,turn_lifecycle}.rs` 增加 `steer_inbox_id`、停止时回收未读 inbox 并把已读 steer 落入停止回复与 `chat_steering_requests` 回执；`TurnSettings::accept` 兼容未显式固定推理档位时的 `REASONING_DEFAULT_ID`；补齐 `steering_tests.rs` 与 `opencode_v2.rs` 单测。 |

---

## 三、待推进优先级清单（P1 / P2 / P3）

### P1 — 下一批高性价比回移与轻量化适配

| # | 官方 PR | 所在版本 | 摘要 | 对 MobileSci 的价值与适配要点 |
| --- | --- | --- | --- | --- |
| 1 | `#1277` | `v0.2.32` | Slash 菜单补齐内置 `orx-*` skills 并由服务端统一展开 | 悬停预览 + 精确名称展开为 `orx skill <name>`，可一并纳入 MobileSci 科研技能（材料、算子库、画图等）。 |
| 2 | `#1188` | `v0.2.31` | 技能文件变更时自动重启常驻 Agent | 避免旧会话内常驻 OpenCode 进程长期持有过期技能目录快照。 |
| 3 | `#1190` | `v0.2.31` | 精简 Agent Playbook 与 Skills（`SKILL.md` + `references/` 按需加载） | 将首轮上下文由 ~17k tokens 压降至 ~5k tokens；结合 MobileSci 月度 Token 配额直接省额度，建议按该分层结构重构 MobileSci 自研技能而非覆盖中文规范。 |
| 4 | `#1249` | `v0.2.31` | 修复 HTML 产物预览中的相对链接与外链打开 | 相对路径在侧栏文件树打开、外链走新标签页，改善科研报告与交互式图表预览。 |
| 5 | `#1183` / `#1186` / `#1198` / `#1282` | `v0.2.31/32` | 实验概览文件芯片跳转、右侧栏关闭态保持、Side Chat 换模型隔离、Side Chat 提示读取父会话最新进展 | 均为 1~7 文件的小型体验修复，可直接逐项核对回移。 |
| 6 | `#1279` | `v0.2.32` | Agent 默认优先委派子代理 | 适合多材料精读与长日志分析；**需配额化改造**：引导只读委派走小模型，保留“文献检索不委派”“材料经 `orx materials` 溯源”“未授权不启实验”约束。 |
| 7 | `#1258` | `v0.2.31` | 兼容 Apple Git 2.24.3 项目初始化 | 解决老版本 macOS 本地个人版建库失败。 |

### P2 — 产品设计与交互理念借鉴（反哺 MobileSci 路线图，不照搬上游实现）

| 方向 | 来源 PR | 核心设计亮点 | 融入 MobileSci 的建议方式 |
| --- | --- | --- | --- |
| **多 Agent 协作与止损** | `#1286` + `#1288` (`v0.2.32`) | Research Swarms（提案卡片、Director + 共享消息板 + `@mention` 唤醒 + 独立 worktree + 交叉评审 + 回合边界模型容错切换 + Agent/Compute 双轨消费限额） | 在 MobileSci 强门控工作流画布之外，作为“开放探索模式”融入主对话群聊时间线与专家团；优先吸收：**对话内可编辑提案卡片**、**单次研究 Token + 算力双轨预算止损**、**回合边界通用模型容错切换**。 |
| **长程任务状态可读性** | `#1202` + `#1222` (`v0.2.31`) | 折叠在输入器上方的会话级 Markdown 实时状态简报（Living Status Report）+ 已读标记 | 为长耗时专家团/科研工作流提供高密度进度摘要，切回会话即可掌握现状。 |
| **执行步骤语义化** | `#1210` (`v0.2.31`) | Work Log 将 `sed`/`grep`/`orx` 等原始命令行翻译成语义化步骤标题 | 降低科研用户阅读终端与工具日志的认知门槛。 |
| **多项目与路由体验** | `#1283` (`v0.2.32`) + `#1255` (`v0.2.31`) | 侧边栏单项目筛选（带活跃/运行徽章，New Chat 跟随筛选项目）；TanStack Router `defaultPreload: "intent"` 消除骨架屏闪烁 | 直接在 MobileSci 现有侧边栏与路由上轻量演进。 |
| **附件芯片与个人指令** | `#1246` + `#1197` (`v0.2.31`) | 短路径 + 单行附件芯片悬停预览；全局个人指令 `AGENTS.md`（Agent 修改需审批卡片） | 与 MobileSci 共享材料上传流与个人设置页融合。 |
| **算力接入向导** | `#1289` 局部 (`v0.2.32`) | 算力目录卡片（Compute Catalog）+ 统一 SSH 三步向导（主机 → 用途 → 连通性检查与重试） | 供后续高校/企业用户挂载自有 GPU / SSH / Slurm 集群配置参考。 |
| **限流挂起与恢复** | `#1209` + `#1062` (`v0.2.31`) | 账号级限流时自动挂起会话、展示重置倒计时并在恢复后自动续跑 | 对接平台网关限流或月度额度提示的平滑降级体验。 |

### P3 — 暂缓观望与工程规则按需摘取

| 官方 PR | 所在版本 | 摘要 | 暂缓原因与触发条件 |
| --- | --- | --- | --- |
| `#1073` | `v0.2.31` | `crates/orx-keep` 重启保留 Agent 与终端进程（116 文件，`+18.7k/-3.3k`） | 架构改动极重，MobileSci 已有 `resume_quit_turns`；仅当明确需要容器热重启不断连 PTY/Agent 时再评估。 |
| `#1189` / `#1217` | `v0.2.31` | 启动实验前计算并展示耗时与费用估算 | 强绑定 `openresearch.sh` 计价目录；交互理念可在接入平台算力目录时参考。 |
| `#1187` / `#1205` / `#1219` / `#1216` | `v0.2.31` | `chats` 周边会话工具、运行中切 Agent 接管、Prompt Cache 过期自动压缩、压缩中消息展示优化 | 视用户实际反馈按需单点引入。 |
| `#1274` / `#1275` / `#1238` / `#1232` | `v0.2.31/32` | Clippy lint 表与 oxlint 升级 | 不整包合并；建议仅按需摘取 `await_holding_lock`、禁用 `todo!()`/`unimplemented!()`、`unsafe` `SAFETY` 注释要求。 |

---

## 四、明确排除项（与 MobileSci 架构或工程规范冲突）

| 官方 PR | 所在版本 | 主题 | 排除依据 |
| --- | --- | --- | --- |
| `#1272` / `#1259` / `#1256` | `v0.2.31` | 清理/删除 Rust 与 JS 单元测试（转向仅靠 merge queue E2E） | 与 MobileSci 必须通过全量 `cargo test --locked` 的 CI 门禁冲突，坚决不跟进。 |
| `#1276` | `v0.2.32` | 全仓清理 1.6 万余条源码注释并禁止 Agent 写注释 | 会制造 500 个文件的大面积冲突并破坏中文科研业务代码可维护性。 |
| `#1245` / `#1289` 主体 / `#1167` | `v0.2.31/32` | 桌面端多机统一 Inbox、侧边栏机器过滤与跨机 Settings 重构 | 面向桌面端单人多机场景，与 MobileSci 多用户托管空间、个人设置/系统管理架构冲突。 |
| `#1278` / `#1267` / `#1248` / `#1220` / `#1221` | `v0.2.31/32` | 桌面客户端自更新锁、热重启与 canary 频道检查 | MobileSci 为 Web/容器化交付（`updateChannel = product-disabled`）。 |
| `#1179` / `#1212` / `#1261` / `#1200` / `#1191` | `v0.2.31` | Modal 计费、HF Jobs 组织命名空间、`openresearch.sh` 公告、Canary Bug 上报与点击遥测 | 属上游托管平台与遥测体系，MobileSci 不启用。 |
| `#1215` / `#1250` / `#1196` | `v0.2.31` | Antigravity 用量/Steer 与 Copilot 模式移除 | 非 OpenCode 主线或与 MobileSci 自主度交互不一致。 |
| `#1174` / `#1194` | `v0.2.31` | 泰卢固语语言包与印地语 README | 超出当前中英文产品语言范围。 |
| `#1231` / `#1273` | `v0.2.31` | `orx_run` 与阶段 C collector 信号唤醒修复 | 属阶段 C 排除的 `src/engine/` 新实验引擎体系。 |
| `#1180` / `#1184` / `#1185` / `#1204` / `#1207` / `#1151` / `#1214` / `#1243` / `#1251` / `#1252` / `#1265` / `#1268` / `#1271` / `#1291` | `v0.2.31/32` | 上游专属登录引导、内部文档/CI 脚本调整、版本号 bump 等 | 属上游仓库运维或非 OpenCode/托管平台路径（其中 `#1185` 等模型配置引导由 MobileSci 平台大模型接入托管）。 |
