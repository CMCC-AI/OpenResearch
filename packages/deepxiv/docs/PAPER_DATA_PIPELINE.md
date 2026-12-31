# DeepLit 论文数据源与处理流水线

本文档描述 DeepLit 从 Hugging Face Daily Papers 获取论文、持久化到 PostgreSQL，并异步生成 Blog 精读稿的首版实现。

## 1. 设计结论

Hugging Face 应作为“每日选题来源”，而不是论文全文的唯一真相来源：

- Daily Papers API 提供每天被社区选中的论文、热度、提交者和关联资源。
- arXiv ID 是跨 Hugging Face、arXiv 和 DeepLit 的稳定业务主键。
- Hugging Face Paper Markdown 提供适合 LLM 处理的论文正文；如果后续对准确排版要求更高，可以再增加 arXiv HTML/PDF 解析适配器。
- Hugging Face 的点赞和评论是会变化的来源快照，不能与 DeepLit 自己的点赞、评论混为一列。

alphaXiv 的产品结构也说明，同一篇论文会逐渐拥有不同生命周期的产物：

1. Paper：原文阅读、下载、划词和页码引用。
2. Blog：结构化摘要、目录、图表说明和多语言版本。
3. Autoresearch：代码仓库、运行环境、实验任务和结果。
4. 用户域：对话、笔记、评论、收藏。

因此不要把所有字段堆进 `papers`。本实现把论文主数据、来源记录、源文档、处理任务和 Blog 产物分别建模，后续可以继续增加 `paper_chunks`、`embeddings`、`autoresearch_runs`，而不用改动采集主链路。

## 2. 数据流

```mermaid
flowchart LR
  HF["Hugging Face /api/daily_papers"] --> I["定时采集器"]
  I --> P[("papers")]
  I --> O[("paper_source_occurrences")]
  I --> J[("processing_jobs")]
  J --> W["Blog Worker"]
  J --> PW["PDF Download Worker"]
  MD["HF Paper Markdown"] --> W
  W --> D[("paper_source_documents")]
  W --> B[("paper_blog_artifacts")]
  PW --> FS[("Local PDF files")]
  PW --> PA[("paper_assets")]
  P --> API["/api/papers"]
  B --> API
  API --> UI["Feed / Paper / Blog"]
```

关键性质：

- 幂等：`papers.id`、来源日期唯一键、`paper + job_type + input_hash` 唯一键共同保证重复调度不会产生重复数据。
- 可回溯：保存来源原始 JSON、每日热度快照、采集运行记录和处理错误。
- 可重试：Blog 任务使用指数退避，最多五次；超过 15 分钟的运行中任务会被视为失去租约并重新入队。
- 采集与生成解耦：Hugging Face 或大模型短时故障不会破坏已入库论文；更换 Blog 模型也不需要重新采集。
- 版本化：每次输入变化产生新的 Blog artifact，只有一个中文版本被标记为 current。

## 3. 已实现文件

- `db/migrations/001_paper_pipeline.sql`：PostgreSQL 表、约束和索引。
- `src/lib/papers/hugging-face.ts`：Daily Papers 分页、超时、重试和响应归一化。
- `src/lib/papers/ingest.ts`：事务式 upsert、来源快照和任务入队。
- `src/lib/papers/blog-processor.ts`：正文获取、Qwen 结构化生成、校验、重试和 artifact 入库。
- `src/lib/papers/pdf-download-worker.ts`：将 arXiv PDF 校验后原子下载到本地存储。
  Worker 优先处理探索页热度较高的论文；尚未落本地的论文在首次访问详情页后也会后台缓存。
- `src/lib/papers/local-pdf-storage.ts`：本地路径隔离、大小限制、PDF 签名与 SHA-256 校验。
- `src/lib/papers/store.ts`：只从 PostgreSQL 查询真实论文、Blog 和 PDF 资产。
- `src/lib/researchers/store.ts`：从已入库论文作者聚合真实作者目录。
- `src/lib/comments/store.ts`：读取和保存真实论文评论。
- `db/migrations/004_user_library_notes.sql`：用户文库、阅读进度、收藏和服务端笔记。
- `db/migrations/005_user_accounts.sql`：用户账户、数据库会话、研究兴趣、隐藏反馈和评论身份。
- `db/migrations/006_recommendation_feedback.sql`：区分“不感兴趣”和“已经读过”两类推荐反馈。
- `db/migrations/007_reading_status_folders.sql`：增加可重叠的“想要阅读 / 正在阅读 / 已经完成”默认文库状态。
- `db/migrations/008_github_repository_discovery.sql`：记录论文 GitHub 仓库的发现来源、置信度和发现时间。
- `src/lib/papers/pdf-retention.ts`：保留用户关联论文并清理无关联的过期本地 PDF。
- `POST /api/internal/ingest/hugging-face`：受保护的采集入口。
- `POST /api/internal/jobs/blog-preprocess`：受保护的 Worker 入口。
- `POST /api/internal/jobs/pdf-download`：受保护的 PDF 下载 Worker 入口。
- `GET /api/papers/{arxivId}/pdf`：将 arXiv PDF 安全代理给现有 PDF.js 阅读器，支持 Range 请求。

## 4. 配置与启动

### Docker Compose（推荐）

项目使用一个 `deeplit:local` 镜像启动四个独立应用进程：

- `web`：Next.js 页面和 API。
- `scheduler`：启动时立即采集当天论文，之后每天在
  `DAILY_PIPELINE_TIME` 再执行一次。
- `pdf-worker`：只领取当天 `pdf_download` 队列。
- `blog-worker`：只领取当天 `blog_preprocess` 队列，默认并发为 1。

PostgreSQL 和 PDF 分别使用 `postgres_data`、`paper_files` 持久卷。数据库迁移由
一次性的 `migrate` 容器在其他服务启动前执行。

```bash
# 本地读取现有 .env.local 中的 HF/Qwen 配置
docker compose up -d --build

# 查看状态和日志
docker compose ps
docker compose logs -f scheduler pdf-worker blog-worker

# 停止但保留数据库和 PDF
docker compose down

# 服务器使用独立生产配置
cp .env.production.example .env.production
DEEPLIT_ENV_FILE=.env.production docker compose up -d --build
```

不要在日常升级时使用 `docker compose down -v`，`-v` 会删除 PostgreSQL 和 PDF
持久卷。

独立进程也可以在非 Docker 环境运行：

```bash
npm run build:workers
npm run worker:daily
npm run worker:pdf
npm run worker:blog
npm run retention:pdf
```

需要 PostgreSQL 14+。先执行迁移：

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_paper_pipeline.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/002_local_pdf_assets.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/003_real_comments.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/004_user_library_notes.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/005_user_accounts.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/006_recommendation_feedback.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/007_reading_status_folders.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/008_github_repository_discovery.sql
```

对已入库且尚无 `github_url` 的论文执行一次仓库发现回填：

```bash
npm run github:discover
```

服务器环境变量：

```ini
DATABASE_URL=postgresql://user:password@host:5432/deeplit
DATABASE_POOL_SIZE=5
CRON_SECRET=replace-with-a-long-random-secret
PAPER_STORAGE_DIR=/absolute/persistent/path/deeplit-papers
PAPER_MAX_PDF_BYTES=104857600
PDF_RETENTION_ENABLED=true
PDF_RETENTION_DAYS=90
PDF_RETENTION_BATCH_SIZE=500
DEEPLIT_COOKIE_MODE=same-site
# DEEPLIT_PUBLIC_ORIGIN=https://papers.example.com
DEEPLIT_SECURE_COOKIES=true
DEEPLIT_PASSWORD_PEPPER=replace-with-a-long-random-secret
PIPELINE_TIME_ZONE=Asia/Shanghai
PIPELINE_SOURCE_TIME_ZONE=UTC

# 可选；公开数据通常无需 token，但配置后配额和身份更明确
HF_TOKEN=hf_xxx
HUGGING_FACE_ENDPOINT=https://huggingface.co

QWEN_API_KEY=sk-xxx
QWEN_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
QWEN_MODEL=qwen3.7-max
QWEN_BLOG_MODEL=qwen3.7-max
QWEN_JSON_TIMEOUT_MS=240000
```

本地或调度器调用：

```bash
# 默认重扫最近四个 UTC 日期，利用幂等写入覆盖周末和延迟发布
curl -X POST http://localhost:3000/api/internal/ingest/hugging-face \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H "Content-Type: application/json" \
  -d '{}'

# 精确回填；单次最多 31 天，较长回填请分段
curl -X POST http://localhost:3000/api/internal/ingest/hugging-face \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"from":"2026-07-01","to":"2026-07-30"}'

# 每次领取少量任务，避免单次函数超时
curl -X POST http://localhost:3000/api/internal/jobs/blog-preprocess \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"limit":3}'

# 将待处理 PDF 下载到 PAPER_STORAGE_DIR；默认目录为项目根目录 papers/
curl -X POST http://localhost:3000/api/internal/jobs/pdf-download \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"limit":2}'
```

建议调度：

- 采集：每天至少一次；推荐每 6 小时执行，并始终重扫最近 3–4 天。
- Blog Worker：每 2–5 分钟执行一次，单批 1–3 篇。
- PDF Worker：每 2–5 分钟执行一次，单批 1–2 篇；确保目录位于持久化磁盘。
- 生产环境若使用短时 Serverless 函数，采集入口可以保留在 Next.js，Blog Worker 更适合独立常驻进程或队列消费者。

内部路由在生产环境没有 `CRON_SECRET` 时不会放行。在开发环境可以无密钥调用，方便本地联调。

## 5. Blog 预处理策略

当前 Worker 从 `https://huggingface.co/papers/{arxivId}.md` 读取 Markdown，截取最多 36,000 字符交给 Qwen，要求返回经过校验的 JSON：

- 一句话导语
- 摘要、问题、方法、结果、启示
- 可信指标卡
- 方法流程
- 4–8 个正文小节

页面只读取数据库中的 current artifact，不会用论文摘要或硬编码内容伪造精读。

论文详情页的“论文原文”使用项目现有的 `PdfReader`。数据库导入论文完成
`pdf_download` 后会优先读取本地
`/api/serve-pdf/{storageKey}`；尚未下载完成时才通过 `/api/papers/{arxivId}/pdf`
实时代理 arXiv，避免处理队列期间出现空白页面。

下载器先写入隐藏的 `.part` 临时文件，并限制最大字节数、检查 `Content-Type`、
校验 `%PDF-` 文件签名和计算 SHA-256。全部成功后才原子重命名为
`{arxivId}-{sha256前20位}.pdf` 并写入 `paper_assets`。因此进程中断不会留下可被
阅读器误用的不完整 PDF。

## 6. 首页、用户文库与存储生命周期

首页只负责发现内容，每次加载 30 篇，通过“加载更多”和搜索访问完整论文集合。
用户打开论文后，系统写入 `user_papers`，记录最近阅读时间和最后页码；收藏、
点赞以及存在笔记的论文可以从 `/library` 长期访问。

游客只读取公开论文数据，不再新建匿名个人资产。用户注册或登录后，
旧版本遗留的收藏、点赞、隐藏反馈、阅读进度和匿名笔记仍会自动合并到正式账户。新增收藏、点赞、阅读进度、推荐反馈和笔记都需要登录；游客可编辑当前标签页笔记草稿，登录返回原论文后会自动保存。账户还能保存研究兴趣，
与历史行为一起影响 Recommended 排序。完整设计与安全边界见
`docs/USER_ACCOUNTS_AND_PERSONALIZATION.md`。

旧版 `localStorage` 笔记会在登录后首次打开论文时导入 `paper_notes`。之后新增、编辑
和删除都会同步到 PostgreSQL，同时保留浏览器本地副本作为断网容错。

每日采集完成后，Scheduler 会执行本地 PDF 生命周期清理：

- 默认保留最近 90 天的 PDF；
- 有笔记、评论、收藏或点赞的论文永久保留；
- 最近 90 天阅读过的论文继续保留；
- 清理只移除本地 PDF，元数据、精读和用户关系不会删除；
- 再次打开被清理的论文时，PDF 会重新进入下载队列并按需恢复。

`npm run retention:pdf` 默认为 dry-run。只有显式设置
`PDF_RETENTION_APPLY=true` 才会删除符合条件的本地 PDF。

下一步应将处理拆成更细的 DAG：

1. `metadata_enrichment`：补齐 arXiv 分类、版本、许可、DOI 和关联代码。
2. `document_parse`：PDF/HTML 转结构化章节、图、表、公式和引用。
3. `blog_preprocess`：基于结构化章节生成 Blog，保留原文引用锚点。
4. `chunk_and_embed`：按章节切块并生成向量，服务全文问答和相似论文。
5. `quality_check`：数字、引用和结论与原文自动对齐，低置信产物进入人工审核。

## 7. 生产化注意事项

- 不要通过抓取 `/papers` HTML 获取 Daily 列表；使用官方结构化 API，页面改版时更稳定。
- 给 Hugging Face 请求保留明确的 User-Agent、20 秒超时、429/5xx 重试和速率限制。
- 论文正文规模变大后，将源 Markdown/PDF 放对象存储，PostgreSQL 只保存 URI、hash 和解析状态。
- Blog 内容必须记录模型、prompt 版本、输入 hash、语言和创建时间，支持审计与重新生成。
- 不要把 Hugging Face 热度直接当作 DeepLit 推荐分。推荐层应保留独立特征表，组合新鲜度、来源热度、用户兴趣和内容质量。
- 为采集成功率、API 延迟、每日新增数、pending/dead job 数、单篇生成成本和事实校验失败率设置监控与告警。
