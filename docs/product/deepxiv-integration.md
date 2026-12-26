# DeepXiv 原生整合架构与部署说明

本文档记录 DeepXiv（原独立仓库 `DeepLiterature`）归仓并入 MobileSci 并完成前端原生融合后的运行边界、接口契约与部署配置。

## 一、运行拓扑（逻辑同仓、物理数据面独立）

- **前端唯一入口**：全部论文精读界面已原生融入 `ui/src/`（`/literature`、`/literature/$paperId`、`/literature/library`），不再运行 Next.js 前端，也不再通过浏览器 PKCE SSO 重定向至 `/deepxiv`。
- **统一鉴权与模型配额**：`packages/platform/src/literature.mjs` 对外暴露两套对称接口：
  - 网页端（Cookie + 同源校验）：`/api/platform/literature/*`
  - 三端桌面客户端（`orx` 本地代理 `/api/platform-gateway/literature/*` → 平台 Bearer Token）：`/api/platform/local-client/literature/*`
  - 在线 AI 论文问答（`POST .../literature/chat`）在 `packages/platform` 内直接调用统一模型网关（`model-gateway.mjs`），纳入用户月度 Token 额度预占与实扣，并强制消息数/长度校验与单用户并发限流。
- **独立文献主机（如 `81.70.174.140`）**：继续运行 PostgreSQL 17（`deeplit` 库，迁移 `001`–`012`）、共享 PDF 卷（`/data/papers`）、4 个后台 Worker（`daily-scheduler`、`pdf-worker`、`blog-worker`、`danmaku-worker`）以及轻量无状态 HTTP 服务 `packages/deepxiv`（`mobilesci-literature-api`，默认监听 `127.0.0.1:3005`），不挤占 MobileSci 7.5 GiB 主机的执行器内存池。

## 二、环境变量契约

| 服务 | 变量 | 说明 |
| --- | --- | --- |
| `packages/platform` | `LITERATURE_API_URL` | 独立文献 API 精准 origin（如 `http://127.0.0.1:3005` 走 SSH 隧道，或本地 `http://host.docker.internal:3005`） |
| `packages/platform` & `packages/deepxiv` | `LITERATURE_INTERNAL_SECRET` | 两端共享的 32+ 字节随机密钥，用于 `HMAC-SHA256` 内部受信任身份头签名与 60 秒防重放校验 |
| `packages/deepxiv` Workers | `QWEN_API_KEY` / `QWEN_BASE_URL` / `QWEN_BLOG_MODEL` | 仅用于后台离线批处理（中文深度解读与伴读弹幕预生成），不扣减普通用户个人额度 |

## 三、历史链接与存量数据兼容

- **用户资产 100% 保留**：文献 API 按 `('openresearch', x-mobilesci-user-id)` 映射至既有 `user_identities` / `users` 表，存量用户的文库、收藏、阅读页码与 PDF 划线高亮无需迁库。
- **历史 `/deepxiv` 书签 301 跳转**：`scripts/deploy/nginx.conf` 将 `/deepxiv/abs/:id`、`/deepxiv/library`、`/deepxiv/` 永久重定向至 `/mobilesci/literature/:id`、`/mobilesci/literature/library` 与 `/mobilesci/literature`。
- **安全升级门禁**：升级独立文献主机时沿用 `scripts/deploy/literature-server.py`，先克隆生产库执行全部追加迁移与健康检查，再零风险替换 `mobilesci-literature-api` 容器。
