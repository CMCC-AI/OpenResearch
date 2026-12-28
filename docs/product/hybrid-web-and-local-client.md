# 网页端与本地客户端混合双端架构说明

本文记录 MobileSci 在分支 `feat/hybrid-cloud-local` 上确定的**网页云端 + 本地客户端**双端产品与技术形态（对标 WorkBuddy 双端模式），以及代码实现约定。

## 1. 核心产品定位：统一账号与服务底座，双端独立工作区

参考 WorkBuddy 的实际工程取舍，网页端与本地客户端各自对应最擅长的工作区，**不强制同步几十 GB 本地项目文件**：

| 维度 | 网页端（云端私人托管版） | 本地客户端（macOS / Windows / Linux 桌面安装版） |
| --- | --- | --- |
| **项目与对话归属** | **云端项目与云端对话**（数据存在服务端隔离卷 `/home/node/research`） | **真实本地项目文件夹与本地对话**（数据存在本机硬盘 `repo_path` 与本地 SQLite） |
| **典型场景** | 轻量/中等研究、出差跨设备继续云端任务、团队演示、公共分析服务 | 几十 GB 本地原始质谱数据（零上传直跑）、本地现有代码/实验目录、驱动实验室工作站软件 |
| **项目创建与打开** | 在云端空间新建项目，支持多文件/文件夹/ZIP 分片上传 | 支持在本地新建空白目录，**或直接通过系统文件选择器打开电脑上已有文件夹**（`creationMode: "folder"`） |

在以上两套工作区之上，两端**通过统一账号无缝共享 4 项核心能力**：

1. **同一账号体系**：同一手机号/邮箱登录，`orx` 账号服务签发会话与身份认证。
2. **同一套云端模型网关与月度 Token 额度（关键打通项）**：
   - 本地安装版登录平台账号后，获取用户作用域的 `local_client_tokens`（仅访问 `model-gateway`，不向本地下发第三方供应商主密钥）。
   - 本地 `orx` 启动 `OpenCode` 与前端 `Discover`/代谢组学工具时，自动将平台下发的模型注入运行时配置（`platform-gateway.json` -> `local_models` / `OPENCODE_CONFIG_CONTENT`）。
   - 用户安装本地版无需自己申请或填写任何 LLM API Key，直接调用平台开放模型，并实时共用同一份月度 Token 额度账本。
3. **同一套知识与学科生态**：共享 Deep Literature 论文发现与个人文库、精选案例、以及学科广场垂直工作台（如环境暴露代谢组学）。
4. **明确的空间身份标识与单键切换**：界面侧栏/账号菜单明确区分“云端托管空间”与“本地工作空间”，本地端支持一键在浏览器或窗口中前往云端网页工作区。

---

## 2. 本地客户端如何接入云端账号与额度（两种安全认证路径）

严格遵守 `OPENRESEARCH_APP_ORIGIN` 同源策略与不放宽 CORS 的安全基线（见 `AGENTS.md`）：

1. **配置源匹配模式（如本地启动 `http://localhost:4791` 且平台已配同 Origin）**：
   - 浏览器通过既有 `/api/platform/catalog-session` 会话自动向平台请求 `POST /api/platform/local-client/token`（受 `browserSessionOrigin` 约束），获得设备令牌后保存至本机 `/api/platform-gateway/connect`。
2. **通用桌面安装包模式（任意本地回环端口 `http://127.0.0.1:<port>` 连向任意线上 HTTPS 域名）**：
   - 使用标准 OAuth2 + S256 PKCE 回环授权流程：
     1. 本地 `orx` 生成一次性 `state` 与 `code_verifier`，打开 `${PLATFORM_ORIGIN}/api/platform/local-client/authorize`；
     2. 用户在平台同源页面登录并点击“确认授权给本机客户端”；
     3. 平台写入 `local_client_auth_codes`（60 秒过期）并 303 重定向回本地回环回调 `http://127.0.0.1:<port>/api/platform-gateway/callback`；
     4. 本地 `orx` 服务端到服务端 `POST ${PLATFORM_ORIGIN}/api/platform/local-client/exchange` 换取 30 天有效期 `Bearer` 令牌，拉取模型目录并写入权限 `0600` 的 `platform-gateway.json`。
   - 账号改密、停用、或用户退出登录时，平台同步清除对应 `local_client_tokens`。

---

## 3. 本地桌面端安装形态（无需用户装 Docker）

- 普通桌面端通过原生的 `.dmg`（macOS）、`.exe`（Windows Inno Setup + WebView2）或 `.AppImage`（Linux）安装交付，不要求终端科研用户配置 Docker Desktop。
- `windows/MobileSci.iss` 可通过可选构建参数 `/DMetabolomicsDir`、`/DPythonDir`、`/DDefaultAccountUrl` 打包内置代谢组学脚本、嵌入式 Python 以及默认云端 `account-url.txt`，并注册用户态 `HKCU\Software\Classes\mobilesci` URI 协议。
- macOS 端通过 `scripts/stage-macos-opencode.sh`、`scripts/stage-macos-metabolomics.sh`、`ORX_MACOS_BUNDLE_ALL=1 ORX_DEFAULT_ACCOUNT_URL=... ./scripts/build-macos-app.sh` 与 `./scripts/package-macos-app.sh` 构建一体化 `dist/MobileSci.app` / `dist/MobileSci.dmg`，内置 OpenCode 运行时、代谢组学引擎、可重定位独立 Python 3.11 与 `account-url.txt`，并在 `macos/Info.plist` 注册 `mobilesci://` URI 协议。
- 桌面端直接操作本机文件夹，避免数十 GB 原始实验文件上传瓶颈：
  - **工作区与原始数据分离**：从已有本地质谱目录新建研究时，只在 `~/MobileSci/meta-...` 创建轻量化代码/产物工作区，将数十 GB 原始质谱目录作为只读外部路径挂载；`src/local/git.rs` 的 `initial_snapshot` 自动排除 `.raw/.wiff/.wiff2/.lcd/.mzml/.mzxml/.abf/.ibf/.mdf/.mgf/.mdalign/.msp` 及 Agilent `.d/` 子目录。
  - **跨卷硬链接暂存（零静默拷贝）**：`packages/metabolomics/tools/msdial_runner.py` 优先使用同卷硬链接构造 MS-DIAL 输入目录；当原始数据位于 `D:\` / `E:\` 而工作区在 `C:\` 等跨卷场景时，自动在 `<source_common_parent>/.mobilesci-stage/<run_id>` 创建同卷硬链接暂存区并在 `finally:` 清理，拒绝超过 `512 MiB` 的静默整目录拷贝。

---

## 4. 本地服务发现、软件识别与持久化异步任务

本地 `orx` 通过 `src/local/discovery.rs` 与 `src/commands/up/local_service.rs` 暴露标准本地服务契约（仅桌面端可用，托管云端通过 `guards.rs` 返回 404 禁用）：

1. **硬件、磁盘与专业软件探测（`src/local/discovery.rs`）**：
   - 运行时在配置目录写入与清理 `runtime-service.json`（含端口、版本与脱敏本地清单），持久化配置存于 `local-capabilities.json`（`node_id`、`software_overrides`、`authorized_roots`）。
   - 探测主机架构、CPU 核数、内存与各磁盘卷可用空间（Windows 调用 `GetLogicalDrives` + `GetDiskFreeSpaceExW`；macOS/Linux 调用 `libc::statvfs`）。
   - 支持按用户覆盖 > 环境变量 > Windows 注册表 Uninstall/AppDirs / 受限目录扫描 > `PATH` 顺序自动识别 **ProteoWizard (`msconvert.exe` / `msconvert`)**、**MS-DIAL (`MsdialConsoleApp.exe`，并识别仅安装 GUI `MSDIAL.exe` 的缺口)**、`ThermoRawFileParser`、`Python`（跳过 Windows `WindowsApps` 商店占位符）、`Rscript`。
2. **授权数据目录与数据集发现**：
   - 用户可在工作台或设置页添加/移除授权扫描根目录（`/api/local-service/roots`），客户端在最大深度 3 层内扫描原始质谱文件、`.mzML` 与 MS-DIAL 产物并统计体积，一键只读挂载到当前项目。
3. **持久化异步任务与进程树治理（`src/store/local_jobs.rs`、`src/local/metabolomics_jobs.rs`）**：
   - 耗时工具 `convert_raw_data` 与 `run_msdial_annotation` 通过 `POST /api/metabolomics/projects/{id}/jobs` 写入 SQLite `local_jobs` 表并后台异步执行，支持盘空间前置校验、每 2 秒轮询工作区 manifest/日志并推送 SSE `metabolomics.job` 事件。
   - 取消任务或关闭桌面客户端时，Windows 通过 Job Object（`AssignProcessToJobObject` / `TerminateJobObject`）、Unix 通过独立进程组 `setsid` + `killpg` 终止整棵子进程树；异常重启时自动将孤立运行中任务标记为 `interrupted`。

---

## 5. 鉴权安全、Windows 凭据保护与共享主机多账号隔离

- **OS CSPRNG PKCE 与循环刷新**：`src/local/platform_gateway.rs` 使用操作系统加密随机熵生成 S256 PKCE `code_verifier`，支持通过 `POST /api/platform/local-client/refresh` 轮转 30 天 refresh token；遇到瞬态网络故障或离线时区分 `Unauthorized` 与 `Transient`，保留离线态并展示错误而非清空用户会话。
- **凭据最小权限存储**：Windows 下优先通过 Win32 Credential Manager (`CredWriteW` / `CredReadW` / `CredDeleteW`) 保存敏感 `token` / `refresh_token`，避免明文落盘；Unix 下以 `0600` 权限落盘并剥离第三方供应商主密钥。
- **本地控制面 Host/Origin 校验**：`src/commands/up/harnesses.rs` 的 `require_loopback_origin` 与 `require_loopback_get_origin` 严格限制回环请求来源，防止恶意网页跨站操作 `/api/platform-gateway*`。
- **共享电脑多账号隔离与跨环境自动迁移**：`src/store/projects.rs` 在 `local_projects` 表记录 `owner_user_id`、`owner_email` 与 `owner_account_url`（迁移 `project-owner-v0.2.30-hybrid` 与 `project-owner-context-v1`）。已登录桌面用户只能读取和执行本人 `owner_user_id` 下的项目、目录扫描与代谢组学任务：
  - **同邮箱跨环境自动迁移**：当用户从预发布切换至生产环境并使用同一邮箱登录时，`connect_platform_gateway` / `callback_platform_gateway` 调用应用层 `sync_same_email_owner_after_connect`，自动将旧环境 UUID 下的同邮箱项目、`local_jobs` 与 `authorized_roots` 迁移至当前生产 UUID；不会自动迁移其他邮箱账号的数据。
  - **环境一致性校验**：桌面端 `PlatformGatewayStatus` 是 `configuredAccountUrl`、`installerAccountUrl` 与 `accountUrlMismatch` 的单一真源；切换为安装包默认地址时自动清理 `settings.json` 中的旧 `accountUrl` 覆盖。`AuthSessionProvider` 在 `accountUrlMismatch` 或源地址不一致时引导重新登录目标环境。
  - **显式认领与离线运维**：支持通过账号设置页「一键认领到当前账号」（`POST /api/local-service/projects/claim-unowned`）认领无归属或同邮箱旧环境项目；UI 不提供跨邮箱强行接管入口以保持共享电脑多账号隔离。单机管理员离线运维如需迁移历史归属，可使用内置 CLI `orx projects migrate-owner`（支持 `--dry-run` 预览）。支持在“设备会话与授权管理”中查看与吊销已授权设备。

---

## 6. P2 云端协同边界：节点在线感知、Deep Link 与非强制历史索引

云端 **不提供远程跨机执行隧道**，严禁云端直接向内网 Windows 客户端下发任意命令或穿透读写数十 GB 本地文件。双端按 WorkBuddy 模式通过三条低耦合契约协同：

1. **脱敏节点心跳与云端在线感知（`packages/platform/migrations/015.sql`、`src/local-client.mjs`）**：
   - 本地客户端每 60 秒向 `POST /api/platform/local-client/nodes/heartbeat` 上报设备名、OS/架构、应用版本、CPU/内存、关键软件就绪状态（`msconvert` / `msdial`）、项目摘要与运行中任务摘要；**不上报本机绝对路径或原始数据内容**。
   - 网页端通过 `GET /api/platform/local-nodes` 查询 150 秒内活跃节点，在代谢组学工作台顶部显示“本地节点在线状态条”与软件就绪标识，提示几十 GB 数据与 Windows 专业软件需在本机客户端执行。
2. **同机 Deep Link 唤醒（`windows/launcher/src/main.rs`、`src/commands/app.rs`）**：
   - 网页端提供 `mobilesci://open?app=metabolomics[&project=...]` 链接。Windows 启动器通过 `ORX_DEEPLINK` 将链接传给 `orx`，在单实例锁检查前写入 `<config_dir>/pending-deeplink.txt`，由已运行实例激活窗口并导航至 `/apps/metabolomics?project=...`。
3. **三层非强制云端历史索引（`packages/platform/migrations/016.sql`、`src/history-index.mjs`）**：
   - **第一层（本地全量工作区）**：原始数据、`.mzML` 中间文件、SQLite 对话与工作区文件留在本地硬盘，不强制上传。
   - **第二层（轻量云端索引 `user_history_index`）**：用户可检索本地历史汇总记录并按 `DELETE` 清理，云端摘要限制在 64 KiB、正文快照限制在 512 KiB 以内。
   - **第三层（显式一键归档报告摘要）**：用户完成分析后，可在本地工作台产物区点击“归档到云端”（`POST /api/metabolomics/projects/{id}/archive-summary`），仅上传脱敏后的 `qc_summary` / `annotated_features` / 报告节选至云端账号 `设置 -> 云端历史索引` 查看。
