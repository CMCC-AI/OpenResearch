# 运行形态、入口与部署配置

本文是当前运行形态和配置约定的统一入口，更新于 2026-12-22。具体安装步骤引用下方指南；历史团队设计不作为当前私人托管版的权限或部署依据。

当前分支 `feat/ai4s-product` 的产品版本基线为 `0.2.30-mobilesci.1`（真实版本状态以仓库根目录 `product-upstream.json` 与 `Cargo.toml` 为准；选择性回移目标 `v0.2.30`），执行器默认 OpenCode 版本已升级至 `2.6.6`。下述历史发布与补丁事件属于历史记录，不覆盖此版本状态。

## 运行形态

| 形态 | 研究数据与 Agent 所在位置 | 入口与部署说明 |
| --- | --- | --- |
| 本地个人版 | 用户电脑上的 orx、SQLite、文件和 Agent；账号服务不接收本地研究数据库 | 构建版使用 `./start-mobilesci.command`；初次配套服务安装见[本地部署](../ai-for-science/startup-and-deployment.md) |
| 本地源码开发 | dev-slot 隔离的数据目录、后端和 Vite；不代表生产环境 | 使用 `./start-mobilesci-dev.command`；端口由 `scripts/dev-slot.mjs status` 确认，slot-1 通常为后端 4901、前端 5201。见[启动说明](start-mobilesci.md) |
| 本地多用户托管仿真 | 本机 Docker 中按用户隔离的 executor、数据卷与 PostgreSQL（`15440`） | 使用 `./start-hosted-local.command` / `./stop-hosted-local.command`（默认 `http://127.0.0.1:5400/projects`）；详见[启动说明](start-mobilesci.md#本地多用户托管模式调试hosted-local) |
| 服务器私人托管版 | 服务端按用户隔离的 executor、HOME 卷、SQLite、文件和 Agent | 用户登录后自动准备私人空间，无需手动配置 connector。通用部署见[自托管 OpenCode](../ai-for-science/self-hosted-opencode.md)，既有 MobileSci 服务器见[部署与升级](deploy-mobilesci.md) |
| 历史团队原型 | 旧成员、邀请和角色方案的设计与迁移资料 | [多用户平台](../ai-for-science/multi-user-platform.md)和[早期托管设计](../ai-for-science/managed-workspaces.md)按历史资料阅读；不能据此恢复已移除的邀请或成员授权 |

私人托管版的 workspace、provisioner、executor 和原工作台 connector 是实际执行链路，不是待删除的闲置代码。私人空间权限以[当前权限说明](private-space-permissions.md)为准。原工作台 connector 仍需迁移验证后才能退役。

## 统一入口

- 科研主页 `/projects`；论文发现 `/discover`；论文精读 `/literature`；系统管理 `/admin/users`；用户额度 `/admin/quotas`；案例管理 `/admin/cases`；个人账户 `/settings/account`；个人额度 `/settings/quota`。
- `/mobilesci` 部署使用同一组路由加前缀，例如 `/mobilesci/admin/users`。前端资源及导航通过 `appHref` 等现有基路径工具生成，不能硬编码网站根路径。
- 账号门户从 `/api/platform/capabilities` 返回的 `openResearchAppUrl` 计算管理地址，保留部署前缀，不再内部生成 `/_account/login?admin=1`。
- `/_account/login?admin=1` 和 `/cases/manage` 仅作为旧链接兼容入口；登录与管理员权限检查仍有效。新链接统一指向现行路由。
- 本地账号服务的 `OPENRESEARCH_APP_ORIGIN` 必须对应实际前端 origin。开发端口不是固定的 5202，切换入口时检查账号和文献回调配置，不放宽来源验证。

## 推荐 OpenCode 配置

| 所在层 | 推荐参数 | 用途 |
| --- | --- | --- |
| 账号平台 | `OPENCODE_ADMIN_URL` | 连接内部 OpenCode 配置服务，使用官方 global config/provider API；不向公网开放原生配置服务 |
| 通用 hosted Compose 输入 | `MANAGED_OPENCODE_CONFIG_DIRECTORY` | 宿主共享配置目录；默认 `/srv/openresearch/config`，必须与实际宿主目录一致 |
| provisioner 运行环境 | `MANAGED_OPENCODE_LIVE_CONFIG_DIR` | 由 Compose 输入或既有服务器部署路径生成，向 executor 只读挂载整个配置目录 |
| 可选认证文件 | `MANAGED_OPENCODE_AUTH_FILE` | 既有认证 seed，属于凭据链路；不能因清理配置复制参数而一并删除 |
| 执行镜像 | `MANAGED_EXECUTOR_IMAGE`；迁移中的原工作台另有 `MANAGED_CONNECTOR_IMAGE` | 同步维护现有实例、未来实例与持久化配置，保留各自数据卷 |

上表描述未启用用户 Token 配额时的模型接入兼容链路；启用配额后改用下方用户级模型网关，执行器不再挂载共享 live/seed 认证文件。

`compose.yaml + compose.hosted.yaml` 是通用服务器私人托管版入口；`compose.dev.yaml` 用于本地开发账号服务；`compose.managed.yaml` 是历史原型参考，不与 hosted 叠加作为新的生产基线。

`OPENCODE_ADMIN_CONFIG_FILE`、`MANAGED_OPENCODE_CONFIG_DIR`、`MANAGED_OPENCODE_CONFIG_FILE` 保留旧安装适配。它们与 Compose 的 `MANAGED_OPENCODE_CONFIG_DIRECTORY` 不是同一个变量。新部署不推荐旧文件编辑或首次复制配置；迁移到官方 API/live 模式时，迁移工具会同时移除运行环境及 Compose 中被替代的配置来源，并保留认证文件、原工作台身份和其他设置。仍依赖旧模式的安装须先迁移，兼容实现本轮不删除。

## 部署与维护流程

### 执行器工具与文件权限

`packages/platform/Dockerfile.executor` 统一预装 Python 3、`python` 别名、pip、venv、固定版本 uv/uvx、C/C++ 编译工具，以及 Git/SSH、curl/wget、rg、jq、SQLite、ZIP、进程查看和 PDF 文本提取工具。系统 Python 包含 NumPy、pandas、SciPy、Matplotlib、openpyxl、Requests、BeautifulSoup/lxml、Pillow、python-docx、PyPDF2、pyshp 和 Shapely；它们随 Debian 12 软件包维护，不替代项目自己的依赖锁文件。uv 安装在 `/usr/local/bin`，不受已有 HOME 数据卷遮挡；用户安装的命令从 `/home/node/.local/bin` 查找。

临时目录 `/tmp/opencode` 曾被构建时的 root 进程创建为 `0755`，使 UID 1000 的 Agent 无法写入。镜像在 root 安装完成后执行 `orx-prepare-executor`，将该目录及已有构建缓存归属设为 `1000:1000`，目录权限设为 `0700`；运行进程仍为非 root。其他临时脚本优先放在 worktree 或 `mktemp -d` 创建的目录。

同样检查 `/home/node/.npm`：历史 HOME 卷可能保留 root 所有的 npm 缓存，导致 OpenCode 安装 `@opencode-ai/plugin` 时出现 `EACCES` 并阻塞初始化。`orx-prepare-executor` 同时规范 npm 缓存归属，`orx-check-executor-tools` 以 UID 1000 验证写入权限。镜像构建不能覆盖已有 HOME 卷；部署修复须先备份并核实空闲，再对存量卷执行同一准备步骤。只处理缓存，不递归更改整个 HOME 的权限。

执行器镜像在 `/opt/opencode-npm-cache` 预热与 `OPENCODE_VERSION`（当前默认 `2.6.6`）匹配的 `@opencode/cli` 与 `@opencode/plugin` 及依赖。OpenCode `2.4.x` 修复了 `keep.tokens` 上下文压缩保留与 config-only 模型列表暴露问题，并将图像工具名由 `experimental_image_generate` 调整为 `generate_image`（既有权限规则自动映射，首次命中可能需一次重新确认）。`2.6.x` 升级注意：SQLite 迁移为前向不可逆，上线前须备份既有 DB；Linux x64 要求 `SSE4.2+POPCNT`、Intel Mac 要求 `AVX`。入口以运行用户将公共 npm 缓存合入 HOME（或 `npm_config_cache`）并优先使用缓存，兼容已挂载的 HOME 卷，不复制认证文件或覆盖已有缓存。工作目录初始化允许最多 120 秒，返回有效配置后仍校验 title/compaction 模型，模型不匹配最多等待 30 秒；后端输出等待阶段及成功耗时，超时错误指向 `agent-opencode.log`。离线缓存不替代用户项目额外插件的网络依赖。上线需重新构建完整执行器镜像并同步现有及未来实例；仅替换 orx 或旧增量包不会补齐镜像缓存。

历史补丁：2026-11-11 曾上线 `9ddca788` 的设置页与缓存修复：平台静态资源、4 个现用私人执行器、provisioner 的未来镜像引用及持久化 Compose 已同步。备份及成功回执位于服务器 `/opt/mobilesci/backups/settings-cache-20261111t015948z/`，静态资源和 OpenCode 验收位于 `/opt/mobilesci/staging/settings-cache-9ddca788/`。原报错用户完成插件依赖安装后，独立进程约 3 秒就绪、有效 Agent 配置约 206 毫秒返回，title/compaction 均匹配 `moonshotai-cn/kimi-k2.6`；未发送模型请求，原有 4 笔待确认预占与已用量保持不变。切换前的失败尝试均已自动回滚；健康探针须携带配置的 Host，执行器启动须在平台与网关就绪之后，因为额度配置通过网关获取。

每次镜像构建以 UID 1000 执行 `orx-check-executor-tools`，检查预装库导入、临时脚本写入、Python venv/pip 和 uv 离线建环境，并以合成 PDF 验证真实 Poppler 的分页、越界页、损坏/图片页及失败恢复。部署后也可运行：

```bash
docker exec --user 1000:1000 <执行器容器名> orx-check-executor-tools
```

项目依赖安装进独立 `.venv`，不要用 pip 改写系统 Python；需要复用预装库时可用 `uv venv --system-site-packages .venv`。新依赖下载仍要求执行容器能够访问对应包源，缺少工具不代表网络不可用。

新部署重新构建执行镜像即可。MobileSci 增量更新在本地构建 `executor-packages` 阶段，把 `.deb`、uv 和安装/验证脚本一起装入更新包；服务器构建阶段无需访问 apt、PyPI 或 GitHub。已有私人空间须用包含这些文件的新包执行 `--unified-opencode` 更新，替换存量执行器并同步 provisioner 与持久化 Compose 的 `MANAGED_EXECUTOR_IMAGE`；仅更新 platform/workbench 或重启旧执行器不会补齐工具。旧包不包含此能力，必须重新准备。通用 hosted 部署也必须在空闲维护窗口替换存量执行器、保留 HOME 卷，并同步未来镜像引用。

私人执行器的 `MANAGED_EXECUTOR_MEMORY` 与 `MANAGED_EXECUTOR_MEMORY_SWAP` 均为字节数，后者表示内存与 swap 的合计上限。hosted Compose 默认使用 2.5 GiB 内存、4.5 GiB 合计上限和 `MANAGED_CAPACITY=2`；按宿主总内存、平台服务预留量与实际并发负载调整。`MANAGED_CAPACITY` 只限制同时运行的环境，不限制账号与个人数据空间；平台准入改为自动排队，provisioner 在 `MANAGED_IDLE_SECONDS`（默认 120 秒）后通过活动 API、SQLite 任务台账、请求/终端租约及未知进程检查确认闲置，停止容器并保留 HOME 卷。后台轮询和 SSE 不续占名额、不主动唤醒已停止环境，界面的人机交互维持使用期。工作台和首页输入区域立即展示，provisioner 准备、休眠、排队状态不在前端展示；用户进入、返回或提交操作时自动申请运行环境，恢复时保留未发送草稿。尚未转发的业务请求由网关使用 `x-orx-runtime-pending: 1` 标识，客户端保留原始请求并等待后重试；普通 503、网络错误及已转发请求不自动重放，工作台退出后取消待发送请求。SSE 在网关等待计算环境就绪，不持有运行租约，也不显示虚假的断线提示。旧子域名入口采用相同策略，通过当前工作区的 `/_platform/activity` 续期并自动恢复，保留原有身份和来源校验，不再展示执行环境拦截页或额外状态条。真实操作失败仍按业务错误反馈。升级需先应用 `009.sql`，并同步 provisioner 与 Compose 中的池容量。显式配置的配额由 provisioner 同步到已有执行器，后续新建执行器使用相同值；旧 connector 保留独立的小额限制。未显式配置时，provisioner 不覆盖运维热调整的已有容器配额。

OpenCode、Claude 和 Codex 共用闲置策略。有效内存不超过 8 GiB 时，OpenCode 每 30 秒检查一次，闲置两分钟释放进程，超过一个的闲置进程在至少闲置 30 秒后按最近使用顺序释放。运行中的对话、等待权限或问题回复、上下文压缩受使用租约保护；回收同时清理进程组，下次消息从持久化原生会话恢复。Linux 按宿主物理内存与 cgroup v1/v2 配额的较小值选择策略，并重新读取配额以适应在线调整。此策略只限制闲置进程，多个同时活跃的会话仍需合理的内存和并发规划。

1. 先确定运行形态，使用对应指南。旧 remote/workbench 部署使用[现有更新入口](deploy-mobilesci.md)，需要迁移旧配置源时使用 `--unified-opencode` 流程；保留空闲检查、备份、迁移演练、健康验证与回滚。当前 replica 的固定 `.6` 交付采用下段专用清单。
2. 新镜像、现有 executor/connector 和 provisioner 的未来镜像引用必须一起核查；更新前端或平台并不会自动更新所有存量 runner。还须核查 Nginx 的静态文件来源：直供发布目录时同步该目录，不能仅替换执行器或平台镜像；从对外页面验证资源引用和 JS 哈希。
3. `enable-personal-spaces.py`、`enable-opencode-admin.py` 和 `migrate-deployment.py` 是明确目标的一次性迁移工具；两个 `fix-*` 工具用于存量上传和静态资源修复，不能替代完整发布。使用范围及验收见[材料约定](../ai-for-science/material-inputs.md)和[兼容审计](compatibility-audit-2026-10-21.md)。
4. 迁移工具的配置规则同时用于待启动容器和持久化 Compose，避免一次重启正常、下次重建回到旧配置。
5. 历史研究模式、附件、案例和目录继续读取；清理旧数据或协议另行安排经过验证的迁移，本轮入口和文档统一不改变已有研究。

2026-11-08 已只读核验 `ssh root@10.7.0.18` 上的 `mobilesci-replica`，current 指向 f817211、网关直接挂载 current/ui。固定 `v0.2.23-mobilesci.6` 的镜像及数据库副本已通过隔离验收；本次采用 `scripts/deploy/cutover-mobilesci-v6.py`，默认只读，完整 CI 和源码身份见[切换证据与清单](../ai-for-science/release-v0.2.23-mobilesci.6-evidence.md#当前托管部署的切换工具候选2026-11-08)。脚本固定本次源码、镜像和目标；生产执行须另获授权，重新核对计划及空闲状态，并同步存量/未来执行器、Compose 和静态资源。后续版本重新评估来源与部署，不复用本版固定指纹。

2026-11-09 第二次固定 `.6` 切换已有脚本 `healthy` 回执；其后用户明确选择“保留已上线 .6，暂停后续操作”。此前授权不得继续用于部署、回滚或清理。独立切换后复核和实际登录业务验收尚未完成，当前不连接生产；详见[最新切换证据](../ai-for-science/release-v0.2.23-mobilesci.6-evidence.md#2026-11-09-第二次切换与暂停边界)。本地测试使用已验收源码及隔离 dev-slot，不将本地启动算作服务器实时验收。

### 模型接入的断开与验证

2026-11-12 额度模式模型管理已上线：管理员的 `/admin/opencode` 现在直接编辑网关清单，保留角色与 Origin 校验、密钥脱敏、版本冲突检测及配置审计。服务器清单仅保留 6 个 `moonshotai-cn` Kimi 模型，默认 `kimi-k2.6`，移除两个 GLM；供应商模型目录返回 200，未发送生成请求。平台专用挂载由只读单文件改为可写目录 `/opt/mobilesci/state/token-quotas:/run/mobilesci/token-quotas`，持久化 Compose 同步；私人执行器不挂载该目录，额度策略与账本不变。通过已有管理员正常登录实测读取和原样保存均返回 200。配置与原容器备份位于 `/opt/mobilesci/backups/quota-model-admin-20261112T150215Z/`，上线源码与独立 UI 构建位于 `/opt/mobilesci/staging/quota-model-admin-20261112/`。备份含凭据，禁止公开。新模型与默认项在私人空间下次唤醒时刷新；移除模型立即停止新网关调用。

系统管理的“OpenCode 模型接入”中，“已配置”仅表示存在供应商凭据，并非调用已验证。“验证已保存模型”通过内部 OpenCode 服务的实际配置与认证链路发送最小文本请求，显示供应商、模型、验证时间与耗时。验证可能产生少量费用；测试会话禁止工具调用，结束后中止并删除。验证失败只返回脱敏的鉴权、模型不存在、限流或通用错误，不转发上游原文。修改表单后需先保存再验证；结果仅表示该模型在验证时可用，不是持续健康监控。旧文件配置模式需先启用 `OPENCODE_ADMIN_URL` 才能验证。

“断开此供应商”清空共享配置中的 API Key、通过官方认证 API 删除配置服务中的登录凭据，并将供应商加入 `disabled_providers`，防止执行器环境变量或历史认证 seed 再次启用它；指向它的默认模型及小模型同时清空。此操作不撤销供应商平台签发的密钥，且不会中断正在使用旧配置的会话。重新填写密钥并保存会解除禁用；新启动的 OpenCode 进程读取新配置。其他供应商保持原配置。

2026-11-02 服务器接入验收：`moonshotai-cn/kimi-k2.6` 与 `research-relay/deepseek-v4-flash-0731` 均通过实际 OpenCode 调用，默认使用后者。Kimi 密钥在 Coding 接口返回 401，在 Moonshot 中国接口可用；中转站不提供 `deepseekv4-flash`，必须使用目录中的精确 ID。该服务器的 WireGuard `~.` DNS 路由导致 Kimi 解析超时，已通过 `mobilesci-kimi-dns.service` 仅将 `moonshot.cn` 交由 eth0 原有云 DNS 解析；未改动 VPN 默认路由。平台增量镜像及 Compose、模型配置、静态资源回滚备份保存在服务器 `/opt/mobilesci/patches/model-access-20261102/`，其中模型配置备份含凭据，禁止公开。

2026-11-11 经用户授权修复 DNS 并移除失败入口：`api.moonshot.cn` 的 CNAME 为 `rp68jmko8a6qpuee.aliyunddos1022.com`，原规则未覆盖别名，其 AAAA 查询走回 WireGuard DNS 并超时。`mobilesci-kimi-dns.service` 现同时将 `~moonshot.cn` 与该精确别名交由 eth0 解析，保留原云 DNS `183.60.83.19/183.60.82.98` 和 VPN 默认路由；重启服务后国内模型目录返回 200。若供应商更换 CNAME，需复核并更新对应精确规则。同一 Key 在 `api.kimi.com/coding/v1/models` 返回 401，在 `api.moonshot.cn/v1/models` 返回 200，故从平台有效模型清单移除 `kimi-code-plan-cn/k3`，保留国内 `moonshotai-cn/kimi-k2.6` 及其他供应商。备份、原模型配置和修复回执位于 `/opt/mobilesci/backups/kimi-dns-20261111t032906z/`；模型配置备份含凭据，禁止公开。验证未调用模型生成，也未变更待确认额度。

## 注册用户 token 月额度

平台模型的用户级月额度见[配置与实施边界](user-token-quotas.md)：默认每月 200 万、管理员逐用户设置、上海自然月重置。源码默认关闭；当前 MobileSci 私人托管实例已完成迁移并启用，平台默认每月 200 万。真实 Key 不挂入用户执行器，历史外部副本须确认范围后再评估轮换，不能擅自停用共享凭据。个人设置和额度由账户服务提供，查看这些页面不唤醒科研执行器。当前运行时升级与发行门禁见[`.7` 计划](release-v0.2.23-mobilesci.7-plan.md)。

## 双机生产与预发布规划

当前服务器资源为两台同规格 Ubuntu 26.04 云主机（4 vCPU / 7.5 GiB 内存 / 98 GiB 磁盘，同处 `172.21.0.0/20` 内网与 `10.7.0.x` WireGuard VPN）。为兼顾对外服务稳定性与内部开发测试，采用 **“一生产 + 一预发/内测”** 分工，本地日常开发继续使用 `scripts/dev-slot.mjs` 与 `hosted-local`，不在两台服务器上直接编码调试。

### 服务器角色与网络清单

| 角色 | VPN 入口（运维） | VPC 内网 | 公网 IP | 规格与现状 |
| --- | --- | --- | --- | --- |
| **生产环境（Server A）** | `ssh root@10.7.0.18` | `172.21.0.36` | `49.232.238.110` | 4 vCPU / 7.5 GiB RAM / 8.0 GiB Swap / 98 GiB 磁盘；已运行 `mobilesci-replica-*` 与 `cmcc-router-*` |
| **预发布与内测环境（Server B）** | `ssh root@10.7.0.17` | `172.21.0.5` | `101.42.117.250` | 4 vCPU / 7.5 GiB RAM / 8.0 GiB Swap / 98 GiB 磁盘；已完成免密 SSH、8 GiB Swap、腾讯云 apt 源与 Docker 29.1.3 初始化 |

> 运维认证统一使用 SSH 密钥或安全凭据管理工具，禁止将服务器密码写入仓库文档或脚本。

### 环境隔离约定

1. **入口与 Origin 隔离**：生产与预发分别使用独立的 `OPENRESEARCH_APP_ORIGIN`、`PLATFORM_ORIGIN` 与 `DEEPLIT_ORIGIN`。预发环境建议仅通过 VPN（`10.7.0.17`）、内网或 Nginx IP 白名单/BasicAuth 访问，避免外部用户误入。
2. **数据与状态隔离**：两台服务器各自维护独立的 PostgreSQL 数据库、`/opt/mobilesci/state`、用户 HOME 卷与 `/run/mobilesci/token-quotas` 账本；禁止将生产用户真实数据或生产模型凭据直接挂载到预发环境做日常测试。
3. **模型凭据与额度隔离**：预发环境使用独立的供应商测试 Key（或独立预算上限）与较低的测试账号月额度，防止测试流量消耗生产配额。
4. **资源与容量规划**：受限于单机 7.5 GiB 物理内存（单活跃执行器默认约 2.5 GiB 内存、4.5 GiB 内存+Swap 上限），生产与预发均建议将 `MANAGED_CAPACITY` 控制在 `2`（预发日常可设为 `1`–`2`），并保持 `MANAGED_IDLE_SECONDS=120` 自动回收闲置执行器。`10.7.0.17` 初始化时需将 Swap 由 2 GiB 扩至 8 GiB 以对齐 `10.7.0.18`。
5. **构建与运行分离**：镜像构建（Rust/Node/Docker Buildx）在本地或 CI 完成，两台服务器只接收已验证的构建产物，不在服务器上执行源码编译。

### 标准发布与回滚流程（Local → Staging → Production）

1. **本地与 CI 验证**：完成 `fmt`、`clippy`、`cargo test --locked` 与 `ui/` 下 `pnpm build`，本地通过 `dev-slot` / `hosted-local` 确认基本功能。
2. **预发部署与验收（`10.7.0.17`）**：
   - 上传构建包并执行数据库迁移，同步更新平台、静态资源、`provisioner` 镜像引用与存量测试执行器。
   - 运行 `docker exec --user 1000:1000 <容器名> orx-check-executor-tools` 验证容器工具链，完成登录/Origin、材料上传与 PDF 提取、执行器唤醒/休眠、模型验证及额度扣减全链路验收，并确认保留 HOME 卷升级后数据完整。
3. **生产窗口发布（`10.7.0.18`）**：
   - **先备份**：备份生产 PostgreSQL、`/opt/mobilesci/state`（Compose、`.env`、配额账本）并记录当前镜像 Tag。
   - **空闲窗口切换**：确认无活跃运行中的科研任务后执行升级，同步平台、静态资源、`provisioner` 未来镜像引用及存量执行器（保留 HOME 卷）。
   - **上线后核验**：检查页面 JS 哈希、`/api/platform/capabilities`、登录态与模型目录；若出现异常，立即使用备份的旧镜像 Tag 与数据库快照回滚。

## 桌面客户端分发与更新

三端桌面客户端（macOS / Windows / Linux）通过同源 `/api/platform/client-releases/latest`、宿主机 `/opt/mobilesci/client-releases/` + Nginx `Range` 静态托管与 `scripts/publish-client-release.mjs` 实现预发/生产隔离分发、Ed25519 清单验签及引导/原地更新闭环。完整流程见[桌面客户端分发与更新说明](client-release-and-update.md)。
