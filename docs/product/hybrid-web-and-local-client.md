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

- 普通桌面端通过原生的 `.dmg`（macOS）、`.msi`/`.exe`（Windows，WebView2）或 `.AppImage`（Linux）安装交付，不要求终端科研用户配置 Docker Desktop。
- 桌面端直接操作本机文件夹，并通过本地伴侣模式调用已配置好的 Python `uv` 环境及（Windows 上）已安装的专业软件，彻底避免数十 GB 原始实验文件上传瓶颈。
