# `@openresearch/deepxiv` — MobileSci 论文精读数据与后台加工服务

本包承载原独立 `DeepLiterature`（DeepXiv）项目的后端数据面与后台流水线，作为 MobileSci 唯一的云端文献精读服务运行在**独立文献主机**（或本地开发容器）上，由 `packages/platform` 统一鉴权、路由与接入模型配额，前端界面已原生融入 `ui/src/`。

## 组成部分

- **轻量无状态 HTTP API**（`src/server.ts` → `dist/server.mjs`）：
  - 通过共享密钥 `LITERATURE_INTERNAL_SECRET` 校验来自 `packages/platform` 的 HMAC 内部身份头，不再运行 Next.js 或独立 PKCE SSO 会话。
  - 按 `('openresearch', x-mobilesci-user-id)` 映射至既有 PostgreSQL `user_identities` / `users` 表，100% 保留历史 MobileSci 用户的文库、阅读进度与 PDF 划线笔记。
  - 原生支持本地 PDF 卷与 arXiv 上游代理的 HTTP `Range` (`206 Partial Content`) 分片流式读取。
- **4 个常驻后台 Worker**（`scripts/workers/*` → `dist/workers/*.mjs`）：
  - `daily-scheduler`：每日采集 Hugging Face Daily Papers、同步 GitHub Stars、执行 PDF 留存清理。
  - `pdf-worker`：下载并校验 arXiv PDF 至共享存储卷。
  - `blog-worker`：异步生成结构化中文深度解读（`paper_blog_artifacts`）。
  - `danmaku-worker`：异步生成页级/章节级伴读弹幕（`paper_danmaku_artifacts`）。
- **PostgreSQL 迁移**（`db/migrations/001`–`012`）：只追加演进，与既有 `deeplit` 生产库完全兼容。

## 常用命令

```bash
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
# 带 PostgreSQL 的集成测试
DATABASE_URL=postgres://... npm run test:integration
```
