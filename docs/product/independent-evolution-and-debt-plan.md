# MobileSci 1.0.0 独立演进 ADR 与清债蓝图

- 日期：2026-12-27
- 分支基线：`feat/ai4s-product` @ `d3e43f78`
- 状态：已批准执行

## 1. 决策背景与代码库基线

截至 2026-12-27，MobileSci 已演化为包含云端私人托管空间、三端本地桌面客户端、平台模型网关与月度 Token 额度、科研工作流编排画布、专家团（G1/G5/G4 门控与证据链）、DeepXIV 文献发现与精读、环境暴露代谢组学等垂直能力的独立产品。

同时，仓库当前存在显著结构性技术债（基线实测）：

| 维度 | 当前实测数据 | 长期代价 |
| --- | --- | --- |
| Rust 单 crate 巨石 | `src/` 合计 204,625 行（增量编译约 6–7 分钟） | 缺乏编译期边界隔离，研发与 AI 协作反馈慢 |
| 前端规模与巨型组件 | `ui/src/` 合计 114,837 行；`DiscoverPage.tsx` 3,794 行、`App.tsx` 2,455 行、`MetabolomicsWorkbench.tsx` 2,091 行、`ChatPanel.tsx` 1,941 行 | 手写 `api.ts`（1,586 行）易漂移，UI 改动回归风险高 |
| 存储层多写者与无序 Schema | `src/store/` 29,226 行、63 张表、全仓 754 处 `Store::open()` | 锁竞争、每请求重复开库、缺索引、写入路径无法统一施加守卫 |
| 非主线历史包袱 | 外部编码代理适配器、官方遥测、内置 Demo、OpenCode v1 残余等约 2.6 万行 Rust，及 7 套非中英语言包（~747 KB） | 每次编译、Clippy、测试与重构持续收取维护税 |
| 上游分叉形态 | 共同祖先停在 `v0.2.19`（已领先 576 个定制提交）；官方 `v0.3.0` 已不可逆迁往 Diesel `store.db` 与 27 个分层 Crates | 继续按版本手工 cherry-pick 的边际成本呈指数上升 |

## 2. 架构决策记录（ADR）

### ADR-01：正式解除与官方 OpenResearch 的血缘绑定，切换至 `1.0.0` 独立演进

- **决策**：
  1. 放弃“以 `v0.2.x` 为母体周期性回移”的维护模式，不再强检验 `git merge-base --is-ancestor` 对 `v0.2.19` 的祖先关系。
  2. 启用 MobileSci 独立语义版本号，起始版本定为 **`1.0.0`**。
  3. 新增 `product-release.json` 替代 `product-upstream.json`，以 `scripts/check-product-release.mjs` 替代 `scripts/check-upstream-base.mjs`，校验多端包版本一致性与自托管更新通道状态。
  4. 官方 `alphaXiv/OpenResearch` 定位调整为**季度级竞品与架构参考库**：按需吸收经过验证的交互/架构思想或明确命中我方缺陷的止血补丁，不再追求代码同构。
- **保留历史**：[docs/ai-for-science/](../ai-for-science/) 下的 `upstream-*.md` 历史评估台账保留归档，不再新增逐版本全量 PR 回移台账。

### ADR-02：运行时收口为单一 OpenCode + 平台模型网关

- **决策**：
  1. 未来 12 个月 MobileSci 坚定以 **OpenCode + 平台模型网关（含本地自定义模型）** 为唯一主线运行时。
  2. 彻底删除外部编码代理适配器及专属桥接代码：Claude Code（`claude.rs`）、Codex（`codex.rs`）、Cursor（`cursor.rs`）、Antigravity（`antigravity.rs`）、`mcp_gate.rs`、`plan_gate.rs`、`chat/bridge.rs`、`bridge_tests.rs` 及对应前端安装/登录引导。
  3. **保留边界**：
     - 保留 `command_is_readonly` 只读命令分类器（OpenCode V2 仍调用该函数判定只读 shell）。
     - 保留模型厂商图标（`ProviderLogo.tsx` 中的 Anthropic / OpenAI / DeepSeek / Qwen 等），仅移除外部编码 Agent CLI 适配与引导。
     - 历史数据库兼容：若旧 SQLite 中 `chat_sessions.harness` 为非 `"opencode"` 历史值，消息列表保持只读浏览不受影响，新发消息时回退至 `"opencode"` 而非报错崩溃。

## 3. 四阶段清债与演进路线图

### Stage 0：安全债清零与三端桌面/大对话止血（当前立即执行）

- 清零 [code-audit-2026-12-21.md](../ai-for-science/code-audit-2026-12-21.md) 剩余高危/中危安全债：
  - **S1**：Overleaf 主机严格白名单（默认仅 `overleaf.com` / `www.overleaf.com` / `git.overleaf.com`，支持显式环境变量 `MOBILESCI_OVERLEAF_ALLOWED_HOSTS` 白名单，拒绝 userinfo 伪装、IP 字面量、回环与私网地址）。
  - **S2**：`POST /api/settings/discover-llm/test` 已于 `2cf13c90` 移除；同步加固 `src/commands/up/mcp.rs` HTTP 探测禁用重定向并拒绝链路本地云元数据地址。
  - **S3**：对齐 `src/commands/up/guards.rs`（hosted 与 remote）和 `packages/platform/src/security.mjs`（网关）三处守卫清单，补齐 `/api/files/abs*`、`/api/settings/env`、`/api/settings/{hf,modal,tinker,k8s}`、`/api/projects/*/file/overleaf*` 等遗漏项，并同步补齐单测。
  - **S4**：聊天附件硬性配额（单消息 20 个、单文件 20 MiB、单消息 48 MiB）、接入 `storage::admit`、`display_name` 清洗 `<`/`>`/换行防提示词边界破坏；收窄全局 `DefaultBodyLimit` 至 8 MiB，仅聊天发送与上传路由放宽至 64 MiB。
  - **S5**：凭据文件（`credentials.json`、`overleaf.json`）改为临时文件 `0600` 创建 + 原子 rename；`orx.db` 与数据目录尽力收紧权限；浏览器 Cookie SQLite 临时副本 `0600` 创建并通过 RAII guard 确保连同 `-wal`/`-shm` 一并清理。
- 三端桌面与大对话止血（精准吸收上游已验证修复）：
  - **`wry` `0.57.0 → 0.57.4`**（参考上游 `#1454`）：修复 macOS 更新替换 bundle 后点击附件触发 `SIGABRT`。
  - **Windows WebView2 启动自修复**（参考上游 `#1486`）：启动期检测损坏注册表导致的 `wry::webview_version()` 失败，弹窗引导下载 Microsoft 官方安装器并严格校验 Authenticode 签名后静默修复。
  - **大对话截断与自适应 flush**（参考上游 `#1506`）：非运行态工具 `input` 递归执行 16 KB 截断；>512 KiB 消息按大小线性降频 flush（上限 5 秒），且取消 tool start/finish 绕过节流。

### Stage 1：战略解耦与大减法消肿（PR 1A / 1B / 1C）

- **PR 1A**：切换 `1.0.0` 独立版本体系（`product-release.json`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`packages/platform/package.json`、`packages/deepxiv/package.json`、`release-notes/v1.0.0.md`），替换 `check-upstream-base.mjs` 为 `check-product-release.mjs`。
- **PR 1B**：删除外部 Agent 适配器与 `mcp-gate`/`plan-gate`/`bridge`（净减约 1.9 万行 Rust），精简前端外部 Agent 引导与设置页，仅保留 OpenCode + 平台网关 + 本地自定义模型。
- **PR 1C**：清理官方遥测（`src/telemetry.rs`、`src/store/telemetry.rs`、`telemetry-contract.yml`）、官方内置 Demo（`src/local/demo.rs`）、官方 GitHub 自更新死分支（`src/updates.rs`）、OpenCode v1 残余路径、冗余上游 Skill 以及 7 套非中英语言包（仅保留 `en` 与 `zh-CN`）。

### Stage 2：数据层与事件流治本重构

- **单进程持库不变量**：将 `Store` 收口为 `orx up` 唯一持有（连接池/写队列），系统性消除全仓 754 处分散 `Store::open()`，CLI 子命令统一经 loopback HTTP 走完安全守卫。
- **编号 Schema 迁移与写盘确认**：保留轻量 `rusqlite`（不引入 Diesel 编译税），废除手写 `CREATE TABLE IF NOT EXISTS` 堆砌，改为编号 SQL 迁移、清理死表、补齐 `runs`/`chat_sessions` 复合索引，并对关键消息写入执行落盘确认（参考上游 `#1528`）。
- **单源 SSE 广播**：改造 `event_stream.rs` 为单一变更源 + `broadcast` 分发，根治每订阅者 500 ms 全量查库与 200 次文件 stat。
- **OpenCode V2 与文件体验收口**：首步前重试状态透出（`#1372`）、DB 迁移期跳过扫描（`#1430`）、并发共享 worktree 技能刷新锁（`#1510`）、`list_worktree_files` 磁盘存在校验（`#1434`）、`!` 首尾各 32 KB 截断（`#1447`）。

### Stage 3：业务域 Workspace 拆分、契约生成与高价值科研体验

- **渐进拆分为 6–7 个 Cargo Workspace Crates**（叶子优先，目标将增量编译压至 1 分钟以内）：
  1. `msci-literature`（解体 7,829 行 `src/client.rs` 与 `paper_intel.rs`）
  2. `msci-store`（数据库与编号迁移，强边界隔离）
  3. `msci-opencode`（唯一主线 Agent 运行时与事件流）
  4. `msci-research`（专家团、材料溯源、科研工作流）
  5. `msci-desktop`（本机发现、代谢组学作业、桌面壳与更新）
  6. `msci-server`（HTTP/SSE 网关与唯一安全守卫清单）
- **契约生成与前端解耦**：引入 Rust → TypeScript 类型契约自动生成，逐步替代 1,586 行手写 `ui/src/api.ts`；拆分 4 个巨型前端页面并做 KaTeX/`@xyflow` 懒加载、统一全局时钟与可见性门控。
- **高价值科研体验演进**（主动避开上游在 `#1533` 已废弃的 Living Status Report）：
  - Markdown 原生渲染 Mermaid 图表（`pele/lazy`，`#1367`）、大 HTML 报告独立 URL iframe（`#1398`）、侧栏文件 `Cmd+F` 搜索（`#1321`）、重载保留草稿（`#1530`）；
  - 吸收经验证的交互范式：Enter 默认 Steer + 持久化暂停与 Resume（`#1416`）、专家团非阻塞提问与协调者分诊（`#1295`）、子代理右侧 Tab 化（`#1542`）、自主研究循环与盲审（`#1485`）、实验爬山图与本机实时算力水位（`#1450` / `#1296`）。

## 4. 验收与回滚原则

- 每个阶段保持独立、线性、可审查的 commit，不混入无关重构。
- 涉及前端改动必须运行 `pnpm --dir ui build` 并提交更新后的 `ui/dist`。
- Stage 1 全部完成后执行一次与 CI 门禁一致的全量验证（`cargo fmt --all --check`、`cargo clippy --all-targets --locked -- -D warnings`、`cargo test --locked`、UI / platform / scripts 全量检查）。
- 历史用户 SQLite 数据库不强制删除旧表，确保升级兼容与数据可恢复。
