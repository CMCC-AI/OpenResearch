# 论文发现论文范围（Paper Scope）浏览器验收用例

适用页面：`/discover`（`ui/src/routes/discover.tsx` → `DiscoverPage`）。
核对基线：提交 `45f39904`；运行记录时间 2026-12-30～2026-12-31（Asia/Shanghai）。

## 0. 先读结论：哪些是已运行，哪些只是设计用例

本文刻意区分三种结论，执行或评审时不得混用：

| 标记 | 含义 | 本文对应内容 |
| --- | --- | --- |
| `[已核对代码]` | 直接阅读当前源码确认的接口、字段、分支与 DOM 结构 | 第 1 节全部内容；第 4 节表格中标注代码推导的格子 |
| `[已运行]` | 本次在本机真实 Chromium（Chrome headless）+ 本地 Vite + 浏览器请求拦截下实际执行并通过，或实际执行的 Node 测试通过 | 第 7.1 节 Node 测试；第 4 节标注 `[已运行]` 的 B0–B10 基线行（部分格子同时注明代码推导） |
| `[设计用例·未运行]` | 面向“全部 / 仅推荐 / 只看已选”统一论文范围交互的设计验收步骤；当前代码尚无这组控件，未作为通过用例执行 | 第 5.1 节设计前提；第 5 节全部 T1–T7 用例 |

关键事实（均已核实）：

- 当前代码里**不存在**“仅推荐”“只看已选”按钮或统一的论文范围控件。浏览器探针实测：`getByRole('button', { name: '仅推荐', exact: true })` 计数为 `0`，`只看已选` 计数为 `0`。因此第 5 节是**目标交互的设计验收规范**，不是当前版本的通过记录。
- 当前列表、图谱和清单的基准不是同一口径的简单联动：
  - 列表默认渲染非 `lowRelevance` 的 `corePapers`（9 篇），低相关 3 篇在底部折叠区，展开后才多出 3 张卡片。
  - 图谱只把 `corePapers` POST 给 `/api/papers/graph`（9 篇），且 `activeClusterId` **不会**过滤图谱节点。
  - `PaperListPanel`（“论文清单”）在 `viewMode === 'graph'` 时可见；在列表视图下被外层 `div.hidden` 隐藏但仍挂载，只按 `activeClusterId` 过滤 `corePapers`，不包含折叠低相关卡片。
  - 当前“重置筛选”（`clearAllFilters`）会清掉聚类、来源、源码/OA/顶会、类型、引用数、时间筛选，但**保留**已选论文（`selectedPapersMap`）、排序方式，也不存在范围模式可重置。
- 图谱篇数必须只按论文节点算：本 fixture 下打开作者图层前 DOM 总节点为 **12**，原始论文节点为 **9**；打开 `核心作者` 图层后总节点变 **13**，原始论文节点仍是 **9**。工具栏 `多实体知识图谱（N 节点 · M 关系）` 和层按钮 `检索论文 (K)` 都不能直接当当前筛选后的篇数用（详见 1.3）。

安全约束（本文所有步骤均遵守）：

- 只启动本地 Vite 静态/模块开发服务器，**不启动 `orx up` 后端，不访问真实账号服务，不登录真实账号，不调用 OpenAlex 或任何付费模型**。
- 浏览器端用 `context.route('**/*', handler)` 拦截全部 API、运行时与跨源请求；非本地源直接 `abort`，模型/抽取写入接口一旦命中即记入 `forbiddenCalls` 并在测试末尾断言为空。
- 页面上的 `一键精读`、`中文速读`、`中文核心结论`、`AI 语义增强`、`展开引文`（含双击节点）、`AI 横向对比`、`开始抽取`、`重试仅摘要论文的全文`、`检索式改写`、`订阅追踪` 一律不点击。`仅摘要` 通过 mock 一个已完成抽取任务的逐篇状态来只读展示，不发起抽取。

---

## 1. 实际接口核对

### 1.1 `DiscoverPage.tsx`（检索、范围基准、选择、清单、快照）

1. **数据源与请求参数**（`DiscoverPage.tsx:139-141, 1233-1345`，`discoverySource.ts:3`）
   - `discoverySource` 固定为 `"openalex"`；`streamDiscoverPapers` 实际以 `source = "openalex"` 请求 `GET /api/papers/discover/stream?q=...&source=openalex&scope=all&limit=8`。
   - 虽然请求带 `limit=8`，前端 `onSource` / `onEnrichment` 直接 `setPapers(ev.papers)`，所以本地 mock 在一条 `source` 事件里返回 12 篇即可让 `papers` 变成 12 篇（本次已运行验证）。
   - `streamDiscoverPapers` 的 SSE 解析（`api.ts:357-421`）：逐行解析 `event: <name>` 与 `data: <json>`，空行 `\n\n` 分隔，忽略空行和 `:` 注释；只把 `init`、`source`、`enrichment`、`done` 交给回调。`onSource` 要求 `ev.papers` 存在才更新列表；`done` 事件把 `isStreaming` 设为 `false`、`hasCompleted` 设为 `true`（`done` 后不再有 `isStreaming` 计时器）。不需要发送 `enrichment` 事件。

2. **低相关与 `corePapers`**（`DiscoverPage.tsx:162-169, 1223-1231, 3236-3313`）
   - `corePapers = nonLow.length > 0 ? nonLow : papers`，其中 `nonLow = papers.filter(p => !p.lowRelevance)`。只有全部命中都是低相关时才回退到 `papers`。本 fixture 非低相关 9 篇 > 0，所以 `corePapers` 恒为 `W2001`–`W2009`。
   - `foldedPapers = corePapers.length < papers.length ? papers.filter(p => p.lowRelevance) : []`（3 篇 `W2010`–`W2012`）。
   - 列表卡片 DOM：`<article id="paper-card-${originalIndex}">`（`DiscoverPage.tsx:391-396, 3237-3264`）。卡片顶部右侧 `<span className="text-xs text-muted">{paper.id}</span>` 直接渲染 `paper.id`（第 423 行），卡片标题是 `paper.title`。
   - 折叠区按钮文案为 `展开查看` / `收起`，提示文本为 `已折叠 N 篇低相关文献`。折叠卡片的 `paperIndex` 计算是 `corePapers.length + idx`，只有在低相关论文排在 `papers` 末尾时才与原始 `papers` 下标一致——本 fixture 把 `W2010`–`W2012` 放在数组最后 3 位，规避下标错位干扰。
   - 选中按钮文案：未选为 `对比`，已选为 `已选`（带 Check 图标，`aria` 名称就是 `对比` 或 `已选`，`DiscoverPage.tsx:587-600`）。

3. **选择集与底部操作栏**（`DiscoverPage.tsx:877-911, 3343-3424`，`discoverWorkflows.ts:42-44`）
   - `paperSelectionKey(p) = `${p.source}:${p.id}``；`source` 为 `openalex` 时 key 是 `openalex:W2001` 等。
   - `selectedPapersMap` 是独立状态；切换筛选、折叠或视图不会自动清除。`selectedPapers = Object.values(selectedPapersMap)`。
   - 仅当 `selectedPapers.length > 0` 时挂载底部 `<aside aria-label="多选论文工作流操作栏">`，内有 `已选 N 篇论文` 文案和 `清空选择` 按钮（`setSelectedPapersMap({})`）。按钮 `AI 横向对比` 在 `selectedPapers.length >= 2` 时出现，但不要点击。

4. **图谱数据与聚类映射**（`DiscoverPage.tsx:1347-1405, 1470-1546, 3168-3194`）
   - `generateKnowledgeGraph` 调用 `buildPaperGraph(corePapers, query, signal)`（内部 POST `/api/papers/graph`，body `{ papers, query, resolveAnchors: false }`，`api.ts:571-572`）。
   - 当 `corePapers.length >= 3`（本 fixture 为 9），紧接着 POST `/api/papers/clusters` 拉语义聚类；只有 `clusterRes.configured && clusterRes.clusters.length > 0` 才用 `applySemanticClustersToGraph` 覆盖 `graphData`。本方案让 mock 返回 `{ "configured": false, "clusters": [] }`，使确定性图谱响应保持不变且不涉及模型。
   - `paperClusterMap`：遍历 `graphData.graph.nodes`，对 `node.paperIndex !== undefined` 的节点记录 `map.set(node.paperIndex, node.clusterId)`。
   - `paperListScope = resolveClusterScope(corePapers, paperClusterMap, activeClusterId, graphData?.summary.clusters ?? [])`。注意 `resolveClusterScope`（`paperListView.ts:157-168`）在 `filtered.length === 0` 时会回退成 `{ papers, label: null }`，目标实现把已过滤的空数组传入前必须留意这一回退行为（见 5.4 空选后清聚类的针对性用例 T5c）。
   - `indexedFilteredPapers`（仅列表视图卡片使用）依次过滤 `filterSource`（含 `alsoIn`）、`activeClusterId`（仅当 `paperClusterMap.size > 0` 时生效）、`onlyWithCode`、`onlyOpenAccess`、`onlyTopVenue`、`paperTypeFilter`、`minCitations`、`timeWindow`，再按 `sortMode` 排序。
   - **下标对齐不变量**：`node.paperIndex` 是传给 `/api/papers/graph` 的 `papers` 数组下标。当前同时假定它等于 `corePapers` 下标（`paperClusterMap`、`indexedFilteredPapers` 的 `originalIndex`）以及 `<PaperGraphView papers={corePapers}>` 的下标。若目标实现为支持 `全部` 改成按全部 12 篇建图，必须同步调整这三处数组引用，或改用 `source + id` 映射，不能让 `paperIndex` 指向另一数组；否则 `PaperGraphView.tsx:656-660` 的 `selectedBackingPaper = papers[selectedNode.paperIndex]` 会取错论文。

5. **列表过滤条与 `重置筛选`**（`DiscoverPage.tsx:1779-1807, 2657-2778, 3068-3159`）
   - 顶部工具条第二行（含筛选 chip 与 `重置筛选`）只在 `isScrolled || hasAnyFilter || sortMode !== 'relevance'` 时渲染；执行清除筛选步骤前先打开一个非默认筛选（如 `仅看有源码`）可确保 `hasAnyFilter = true` 且按钮可见，不依赖滚动位置。
   - 列表视图工具栏（`仅看有源码`、`仅看开放全文`、`顶会/顶刊` 等）只在 `viewMode === 'list'` 时显示。
   - `clearAllFilters`（按钮文字 `重置筛选`，第 2741 行）只重置：`filterSource=null`、`activeClusterId=null`、`onlyWithCode=false`、`onlyOpenAccess=false`、`onlyTopVenue=false`、`paperTypeFilter="all"`、`minCitations=0`、`timeWindow="all"`。不动 `selectedPapersMap`、`sortMode`、`foldedExpanded`、`papers`。

6. **视图切换与三个面的挂载关系**（`DiscoverPage.tsx:3018-3044, 3168-3331`）
   - 顶部切换按钮：`论文列表 (${corePapers.length})`（列表模式文字固定来自 `corePapers.length`，当前为 `论文列表 (9)`），另一个按钮未生成时为 `生成知识图谱`、已生成且列表视图为 `切换知识图谱`、图谱模式下顶部 toggle 为 `知识图谱`（第 2756-2762 行与 3042 行）。测试定位建议用正则 `/^论文列表/` 与 `/^(知识图谱|生成知识图谱)$/`。
   - `viewMode === 'graph'` 时主区域渲染 `<PaperGraphView>`，**不渲染** `article[id^="paper-card-"]` 卡片；列表卡片集合必须在列表视图读取，或明确标注“图谱视图下卡片未挂载，切回列表后的预期集合”。
   - `<PaperListPanel>` 始终挂载，但外层是 `<div className={viewMode === 'graph' ? 'block' : 'hidden'}>`。在列表视图读取其行请用 `textContent`（Playwright `allTextContents()`），不要依赖可见性点击；点击其聚类 chip 请在图谱视图进行。

7. **历史快照字段与恢复路径**（`DiscoverPage.tsx:942-1051, 1662-1758`，`discoverHistoryStore.ts:40-138, 158-166, 270-367, 443-567`，`discoverySource.ts:6-12`）
   - `DiscoverSessionSnapshot` 当前字段：`version`（`1`）、`savedAt`、`historyId?`、`input`、`query`、`source`、`scope`（学科范围：`all|ai|biomed|engineering`，**不是**本文的论文范围模式）、`papers`、`sourceStates`、`activeSourcesOrder`、`hasCompleted`、`graphData`、`graphExtras`、`brief`、`batchTldrMap`、`showBatchTldr`、`quickSummaryMap`、`rewriteSuggestion`、`rewriteEditedText`、`rewriteDismissed`、`viewMode`、`activeClusterId`、`filterSource`、`sortMode`、`onlyWithCode`、`onlyOpenAccess`、`onlyTopVenue`、`paperTypeFilter`、`minCitations`、`timeWindow`、`foldedExpanded`、`selectedPapersMap`、`scrollTop`。
   - 当前快照**没有**保存论文范围模式（`全部/仅推荐/只看已选`）的字段。第 5.5 节提出的 `paperScopeMode` 是**目标设计建议字段**；若要还原非默认论文范围模式，实现侧必须持久化它（或等价字段），并在旧快照缺该字段时回退默认值。
   - 保存位置：
     - 活跃会话：`sessionStorage["orx:discover-session:v1:" + ownerKey]`（另有内存 Map 缓存，整页刷新后内存清空才从 storage 读取）。
     - 历史索引：`localStorage["orx:discover-history-index:v1:" + ownerKey]`（`DiscoverHistoryMeta[]`）。
     - 历史快照正文：优先 IndexedDB `orx-discover-history-v1` 的 object store `snapshots`，主键 `storageKey = `${ownerKey}::${id}``，记录结构 `{ storageKey, ownerKey, id, snapshot }`；读取顺序为 IndexedDB → 内存 `fallbackSnapshotMap` → `localStorage["orx:discover-history-item:v1:" + ownerKey + ":" + id]`。全新 browser context 的 IndexedDB 为空时，写入 localStorage fallback 键即可被确定性读取（本次已运行验证）。
     - 历史 ID：`buildDiscoverHistoryId(query, scope, source)` = `${query.trim().toLowerCase().replace(/\s+/g, " ")}::${scope}::${source}`。本 fixture 的 `query="scope saved"`、`scope="all"`、`source="openalex"`，所以 `id = "scope saved::all::openalex"`。
   - 恢复复用条件 `canReuseDiscovery(snap)` 必须同时满足：`snap.source === "openalex"`、每个 `snap.papers` 的 `paper.source === "openalex"`、且 `snap.graphData.graph.nodes` 中**没有** `kind === "anchor"` 的节点。注意只检查 `graphData.graph.nodes`，但为了让快照视图干净可预测，本 fixture 的 `graphExtras` 也保持空。种子图谱里只放 `topic`、`paper`、`artifact`、`author` 四种节点，不放 `anchor`，因此可恢复且不触发重新检索。
   - `handleRestoreHistory` 命中可用快照后调用 `applySessionSnapshot(snap)`：恢复 `query/input/viewMode/activeClusterId/foldedExpanded/selectedPapersMap/graphData` 及各筛选字段，并设置 `restoredSearchSigRef` 阻止重新搜索。浏览器实测恢复时 `/api/papers/discover/stream` 增量为 `0`、`/api/papers/graph` 增量为 `0`。
   - 进入历史记录的两个 UI 入口：
     - 发现首页（`query.length < 2`）：`<section aria-label="最近探索">` 内 `button[title="<query>"]`（`DiscoverPage.tsx:2832-2926`）。
     - 检索结果页：按钮 `aria-label="更多检索工具"` → 菜单项 `最近探索` → 点击对应查询按钮（第 2248、2361-2372、2550-2612 行）。
     - 若快照不可用或缺失，会回退执行 `runSearchWithQuery(meta.query, meta.scope)` 并产生新 SSE 请求。要区分“快照恢复”与“重新检索”，必须断言 `stream` 请求计数不增加。
   - 自动保存防抖：活跃会话 effect 即时写入，历史快照 effect 在状态变化后 350ms 才写 `saveDiscoverHistorySnapshot`，并同步 POST `/api/papers/history`（第 1731-1758 行）。因此验收快照恢复时优先用**关闭旧页后在同一 browser context 新开页面**的方式避免旧页面残留定时器竞争（第 5.5 节步骤），不要依赖刚改完 UI 后 350ms 内自然落盘的快照。

### 1.2 `api.ts` 相关类型与响应字段

- `LiteratureHit`（`api.ts:265-287`）：必填 `source: LiteratureSource`、`id: string`、`title: string`、`abstract: string`；可选 `publicationDate`、`votes`、`citations`、`doi`、`arxivId`、`tldr`、`githubRepo`、`projectUrl`、`oaUrl`、`authors: string[]`、`venue`、`topics: string[]`、`openalexId`、`references: string[]`、`alsoIn`、`relevanceScore`、`lowRelevance`。没有 `abstractOnly` 布尔字段；“仅摘要”在清单里由抽取状态或全文线索推导（见 1.4）。
- `GraphNode`（`api.ts:475-498`）：`key`、`paperIndex?`、`source`、`id`、`title`、`year?`、`citations?`、`votes?`、`clusterId`、`clusterLabel`、`kind: "topic" | "paper" | "anchor" | "artifact" | "author"`、`hasCode`、`hasOa`，可选 `artifactType`、`count`、`url`、`authors`、`venue`、`oaUrl`、`githubRepo`、`tldr`、`abstractText`。
- `GraphEdge`（`api.ts:500-519`）：`id`、`source`、`target`、`kind`（`belongs_to|cites|co_cited|shared_author|shared_topic|implements|evaluates_on|authored|improves|compares|extends|contrasts`）、`weight`、`label?`。
- `TopicCluster` / `BuildGraphResponse`（`api.ts:521-569`）：`TopicCluster` 含 `id`、`label`、`count`、`representativeKeys`、`paperIndices?`；`BuildGraphResponse` 为 `{ graph: { nodes, edges, clusters }, summary: DeterministicBrief }`。`summary` 需含 `totalPapers`、`openSourceCount`、`openAccessCount`、`anchorCount`、`clusters`（以及可选 `anchors`、`clusterMode`、`topCited`、`newest`）。
- 历史 HTTP 接口（`api.ts:857-913`）：
  - `GET /api/papers/history?owner=<owner>` → `{ items: [...] }`。
  - `POST /api/papers/history` body `{ ownerKey, meta, snapshot }` → `{ items: [...] }`。
  - `GET /api/papers/history/item?owner=<owner>&id=<id>` → `{ snapshot }`（404 时返回 `null`）；`DELETE /api/papers/history/item` 与 `DELETE /api/papers/history?owner=...` 由删除/清空触发，本验收不点击删除。
- 运行时与认证相关：
  - `GET /_orx/runtime` → `{ kind: "local", version: string, accountUrl: string }`（`api/compute.ts:242-246`）。
  - `AuthSessionProvider`（`product/AuthSession.tsx:39, 50-55, 80, 237-245`）：`/discover` 属于 `protectedPrefixes`；把 `/_orx/runtime` 返回的 `accountUrl` 设为当前本地 Vite origin（同源），页面就会请求同源 `GET /api/platform/catalog-session`，用 synthetic user 响应即可免真实登录，同时跳过跨源 gateway token 同步（`RemoteRuntime.tsx:70-78`）。`ownerKey = normalizeOwnerKey(auth.user.id)`，本 fixture 固定 user id 为 `scope-fixture-user`。
  - 页面壳还会读 `GET /api/projects`（需 `{ projects: [] }` 才能过 `apiValidation.ts:13`）、`GET /api/projects/activity`（`{ activity: [] }`）、`GET /api/chat/sessions`（`{ sessions: [] }`）、`GET /api/harnesses`（`{ harnesses: [] }`）、`POST /api/telemetry/locale`、`GET /api/events`（SSE keep-alive）等。参考 mock 全部拦截，未列出的 `/api/` 返回 `{}` 并记录到 `unhandledApi` 供检查。

### 1.3 `PaperGraphView.tsx` 节点、实体与计数口径

- props（`PaperGraphView.tsx:388-434`）：`graph: PaperGraph`、`papers?: LiteratureHit[]`、`selectedKeys?: Set<string>`、`graphExtras`、`summary`、`activeClusterId`、`onSelectCluster` 等。当前 `DiscoverPage.tsx:3170-3194` 传的是 `graph={graphData.graph}`、`papers={corePapers}`、`activeClusterId`、`onSelectCluster={setActiveClusterId}`。
- 图层默认值（`PaperGraphView.tsx:89-95, 442-448`）：
  - 层按钮顺序与文案：`主题方向 (N)`（`topic`）、`检索论文 (N)`（`paper`）、`奠基锚点 (N)`（`anchor`）、`开源与基准 (N)`（`artifact`）、`核心作者 (N)`（`author`）。
  - 默认 `visibleLayers`：`topic: true`、`paper: true`、`anchor: true`、`artifact: true`、`author: false`。作者节点默认不渲染到画布，但 `核心作者 (N)` 按钮上的数字来自 `kindCounts.author`，仍显示真实作者节点数。
- 合并与过滤（`PaperGraphView.tsx:522-562, 592-608`）：
  - `mergedNodes` 按 `key` 合并 `graph.nodes` 与 `graphExtras.extraNodes`。
  - `kindCounts` 统计的是**全部 `mergedNodes`**（不受 `visibleLayers` 或 `activeClusterId` 影响），所以层按钮数字不是当前画布可见论文数。
  - `visibleNodes = mergedNodes.filter(n => visibleLayers[n.kind])`；`visibleEdges` 只保留两端都在 `visibleNodes` 里的边。工具栏 `多实体知识图谱（{visibleNodes.length} 节点 · {visibleEdges.length} 关系）` 用的是 `visibleNodes.length`，包含 topic、artifact、anchor、author。
  - React Flow `flowNodes` 设置 `id: item.key`、`type: item.kind`。因此 DOM 中每个节点的 wrapper 是 `.react-flow__node[data-id="<key>"]`，同时带类型 class：`.react-flow__node-paper`、`.react-flow__node-topic`、`.react-flow__node-anchor`、`.react-flow__node-artifact`、`.react-flow__node-author`。
- **论文节点判定口径**（重要）：
  - `paper` 和 `anchor` 共用 `PaperOrAnchorNodeCard`（`nodeTypes` 第 247-253 行）：`paper` 卡片左上角渲染 `[paperIndex+1]`，`anchor` 渲染 `奠基锚点`（第 142-166 行）。不能仅凭卡片外观相似就把 `anchor` 算作检索论文。
  - 严格口径：只统计 `node.kind === "paper"` 的节点（本验收图谱节点还都带 `paperIndex !== undefined`），并以 `node.id` 映射到论文 ID 集合。可用 `.react-flow__node-paper` 收集后核对 `data-id` 在 mock 图谱里对应节点的 `kind === "paper"`。
  - 当前 `PaperGraphView` 收到 `activeClusterId` 只用于节点详情面板里的按钮文案（“取消清单方向筛选”/“在清单中只看这个方向”，第 1156-1176 行），**不会**用它过滤 `visibleNodes`。这就是基线中点聚类后清单变 4 篇、图谱论文节点仍 9 个的原因。
- 图谱内选择论文：单击节点（`onNodeClick`）打开右上 `<aside>` 详情，里面按钮是 `加入对比` / `已选对比`（第 1227-1240 行），与卡片上的 `对比` / `已选` 文案不同。`在清单中定位`（第 1290-1298 行）会调 `DiscoverPage` 的回调：`setActiveClusterId(null)` 并给 `PaperListPanel` 发 `focusRequest`（第 3190-3193 行），同时注意它**不会**清 `viewMode`（主视图仍停留在图谱，只是取消聚类筛选并定位清单行）。本验收不用它做范围断言，避免和聚类筛选状态混淆。
- 双机/单击外的副作用：双击论文或锚点、或点击详情里的 `展开引文`，都会调 `fetchPaperSnowball`（`/api/papers/snowball`）并把新节点以 `kind: "anchor"` 写入 `extraNodes`（第 690-769 行）。本文禁止触发。

### 1.4 “清单”与“仅摘要”的实际接口（`PaperListPanel.tsx` / `paperListView.ts`）

用户要求的“清单”对应 `DiscoverPage` 内嵌的 `PaperListPanel`（不是顶部链接 `我的资料库` `/paper-library`）。

- props（`PaperListPanel.tsx:45-56`）：`papers`（当前来自 `paperListScope.papers`）、`scopeLabel`（`paperListScope.label`）、`llmConfigured`（`llmSettings.effective.configured`）、`clusters`（`graphData?.summary.clusters ?? []`）、`activeClusterId`、`onSelectCluster`、`focusRequest`。
- 面板头部按钮（`PaperListPanel.tsx:725-740`）：文字 `论文清单` + `{listPapers.length} 篇`，`aria-expanded` 控制展开（`DiscoverPage` 传 `defaultOpen`，默认 true）。
- 聚类 chip 行（第 721、782-816 行）：容器 `data-testid="list-cluster-chips"`；文字 `按聚类筛清单：`、`全部方向`（`aria-pressed = activeClusterId === null`），随后是 `clusters.filter(c => c.id !== "other")` 中的每个 cluster label（`aria-pressed` 标记是否激活；再次点击已激活 chip 会切回 `null`）。`other` 聚类**不会**在这里出现 chip（但 `DiscoverBriefPanel` 的 `按研究方向筛选` 菜单会列出全部 `summary.clusters`）。
- 范围文案（第 818-824 行）：未选抽取任务时显示 `范围：全部核心论文 · N 篇` 或 `范围：聚类「<label>」 · N 篇`。
- 历史抽取任务下拉框（第 869-886 行）：`select[aria-label="选择历史抽取任务"]`，默认 option value `""`（`当前论文清单（看 AI 预览或发起新抽取）`）；选任务会 `GET /api/extractions/item` 和 `GET /api/extractions/records`（第 467-500 行）。
- `listPapers` 规则（`PaperListPanel.tsx:518-534`，`paperListView.ts:143-154`）：
  - 未选任务或任务 `papers` 为空 → 返回传入的 `papers`。
  - 选了任务后：若 `runPapers` 与当前 `papers` 的 `id` 重叠数 > 0，返回当前 `papers`；重叠为 0 或当前 `papers` 为空才返回 `runPapers`。另外会把 `records` 里不在基准行的 `paperId` 补成末尾行（本 mock 返回 `records: []`，不会额外补行）。
- 行 DOM（`PaperListPanel.tsx:927-1109`）：表格列头含 `论文`、`全文状态`、`摘要/要点`。未展开某行时没有明细 `<tr>`（展开才插入 `colSpan` 明细行），所以本验收**不展开表格行**，每篇论文恰好对应 1 个 `tbody tr`，首格含 `paper.title` 和 `paper.id` 字符串（标题本身带 ID）。每行标题按钮的 `aria-label` 为 `展开 ${paper.title}`，可用来定位某篇行。
- `仅摘要` 的两个来源（`paperListView.ts:105-130`）：
  1. 选中任务时 `paperStates[paper.id].status === "abstract"` → chip `仅摘要`（amber 色），下方还显示 `state.detail`。本验收采用此方式，能得到精确文案 `仅摘要`。
  2. 未选任务且 fulltext-status 返回非 ready/available/unpaywall/maybe（如 `unknown`），且 `paper.abstract.trim()` 非空 → chip `仅题录/摘要`（不是 `仅摘要` 四字）。所以只 mock `/api/extractions/fulltext-status` 无法得到精确 `仅摘要` chip，必须配合历史抽取任务的 `paperStates`。
- 不触发模型：`llmConfigured = false` 时 AI 定列 effect 直接 return（`PaperListPanel.tsx:414`），`开始抽取` 按钮 `disabled`（第 773 行）；即使选了一个已完成的历史任务，也不会触发 `handleStart` 或重试抽取。

---

## 2. 本地运行与全拦截 mock

### 2.1 启动方式（不启动真实后端）

前置：本机已有前端依赖与 Chrome。当前仓库要求本地 app 实例走 `scripts/dev-slot.mjs`，但本验收**不需要任何 Rust 后端或数据库**，只需 Vite 托管前端模块并由 Playwright 拦截全部 HTTP API：

```bash
cd ui
# 如果当前 worktree 没有 ui/node_modules，先执行 pnpm install --frozen-lockfile，
# 或仅作临时开发验证时把 ui/node_modules 软链到已有依赖目录（验收完删除软链）。
ORX_BACKEND=http://127.0.0.1:9 pnpm exec vite --host 127.0.0.1 --port 5391 --strictPort
```

说明：

- `ORX_BACKEND=http://127.0.0.1:9` 指向不可用的本机 discard 端口，保证即使有漏拦请求也不会打到真实后端 `4791`；`context.route` 会拦截所有浏览器 `/api`、`/_orx` 请求，根本不会走到 Vite proxy。
- 用另一个终端运行临时验收脚本（例如放在 `/tmp/paper-scope-acceptance.mjs`，不要在仓库里留下测试脚本或结果文件），脚本内用 `chromium.launch({ executablePath: '<本机 Chrome 路径>', headless: true })` 启动浏览器。本次运行使用的 macOS Chrome 路径为 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`。
- 若改用 Playwright 自带浏览器，可在本机先确认 `chromium.executablePath()` 对应文件存在；本次缓存版本缺失，显式 `executablePath` 方式已实测可用。
- 结束验收只关闭自己启动的 Vite 进程和 Playwright browser，不要用 `pkill` 或停止其他 dev-slot 进程。Vite 首次启动可能生成忽略的 `ui/src/paraglide` 和 `ui/project.inlang` 缓存文件；若临时软链了 `ui/node_modules`，验收完一并清理并用 `git status --short` 确认只剩本文档。

### 2.2 12 篇去重论文 fixture（含类别重合）

ID 统一用 `W2001`–`W2012`（`id` 字段也是 UI 显示的 `paper.id`），`source` 全为 `openalex`，`openalexId` 为 `https://openalex.org/<id>`，`doi` 各不同，`paperSelectionKey` 两两不同（天然去重，无重复 `id`、DOI 或 `openalexId`）。

| ID | `lowRelevance` | 无引用关联（`references=[]` 且图谱 0 关联边） | 仅摘要（抽取状态 `abstract`） | 聚类 ID（`clusterId`） | 备注 |
| --- | --- | --- | --- | --- | --- |
| `W2001` | — | — | — | `c-method` | `references: ["https://openalex.org/W2003"]` |
| `W2002` | — | — | — | `c-method` | 选择集 S 成员 |
| `W2003` | — | — | — | `c-method` | `references: ["https://openalex.org/W2001"]` |
| `W2004` | — | — | — | `c-eval` | — |
| `W2005` | — | — | — | `c-eval` | 选择集 S 成员 |
| `W2006` | — | — | — | `c-eval` | — |
| `W2007` | — | — | — | `c-eval` | — |
| `W2008` | — | **是** | — | `c-method` | 核心但图谱孤立、无引用关联 |
| `W2009` | — | — | **是** | `other` | 无 `oaUrl`/`arxivId`，有非空 `abstract` |
| `W2010` | **是** | — | — | `c-method` | 低相关在数组末尾 |
| `W2011` | **是** | **是**（类别重合） | — | `c-eval` | 低相关 + 无引用关联；选择集 S 成员 |
| `W2012` | **是** | — | — | `other` | 低相关 |

满足约束计数：`lowRelevance` 恰好 **3** 篇（`W2010,W2011,W2012`）；无引用关联恰好 **2** 篇（`W2008,W2011`）；仅摘要 **1** 篇（`W2009`）；其中 `W2011` 同时属于 `lowRelevance` 与无引用关联，类别有重合且预期不重复计数。

下面代码块是完整的 fixture 与 mock 构造函数（可直接放进临时 `.mjs` 脚本）：

```js
export const OWNER = 'scope-fixture-user';
export const IDS = Array.from({ length: 12 }, (_, i) => `W${2001 + i}`);
export const LOW_IDS = ['W2010', 'W2011', 'W2012'];
export const ISOLATED_IDS = ['W2008', 'W2011'];
export const ABSTRACT_ONLY_ID = 'W2009';
export const SELECTED_IDS = ['W2002', 'W2005', 'W2011']; // 选择集 S：跨两个非 other 聚类，含低相关

export const CLUSTER_BY_ID = {
  W2001: 'c-method', W2002: 'c-method', W2003: 'c-method', W2008: 'c-method', W2010: 'c-method',
  W2004: 'c-eval', W2005: 'c-eval', W2006: 'c-eval', W2007: 'c-eval', W2011: 'c-eval',
  W2009: 'other', W2012: 'other',
};
export const CLUSTER_LABEL = { 'c-method': '方法框架', 'c-eval': '评测基准', other: '其他方向' };

export const PAPERS = IDS.map((id, i) => {
  const p = {
    source: 'openalex',
    id,
    openalexId: `https://openalex.org/${id}`,
    doi: `10.9999/scope-${id.toLowerCase()}`,
    title: `Scope Fixture Paper ${id} on citation routing`,
    abstract: `Synthetic abstract for ${id}; local acceptance fixture only.`,
    publicationDate: `2024-0${(i % 8) + 1}-15`,
    citations: 120 - i * 7,
    votes: 30 - i,
    authors: [`Author Unique ${id}`], // 每篇作者名互不重复，避免真实构图算法补 shared_author 边
    venue: i % 2 === 0 ? 'FixtureConf' : 'Fixture Journal',
    topics: ['citation routing'],
    references: [],
  };
  if (!LOW_IDS.includes(id) && id !== 'W2008' && id !== 'W2009') {
    p.githubRepo = `https://github.com/scope-fixture/${id}`;
  }
  if (id !== 'W2008' && id !== 'W2009') {
    p.oaUrl = `https://example.invalid/${id}.pdf`; // 仅作字段与链接展示，绝不点击外链
  }
  if (LOW_IDS.includes(id)) p.lowRelevance = true; // 其余省略 lowRelevance，等价 falsy
  if (id === 'W2001') p.references = ['https://openalex.org/W2003'];
  if (id === 'W2003') p.references = ['https://openalex.org/W2001'];
  return p;
});

export const PAPER_BY_ID = new Map(PAPERS.map((p) => [p.id, p]));
export const CORE_PAPERS = PAPERS.filter((p) => !p.lowRelevance); // W2001..W2009

// 动态响应 /api/papers/graph：按实际 POST 进来的 papers 顺序生成 paperIndex 与节点，
// 无论被测代码传 corePapers(9) 还是全部 12 篇，node.paperIndex 都与输入数组一致。
// key 采用后端真实格式 `${source}:${id}:${idx}`，另放 topic/artifact/author 非论文节点，不放 anchor。
export function buildGraphMock(inputPapers) {
  const nodes = [];
  const edges = [];
  inputPapers.forEach((p, idx) => {
    const clusterId = CLUSTER_BY_ID[p.id];
    nodes.push({
      key: `${p.source}:${p.id}:${idx}`,
      paperIndex: idx,
      source: p.source,
      id: p.id,
      title: p.title,
      year: p.publicationDate.slice(0, 4),
      citations: p.citations,
      votes: p.votes,
      clusterId,
      clusterLabel: CLUSTER_LABEL[clusterId],
      kind: 'paper',
      hasCode: Boolean(p.githubRepo),
      hasOa: Boolean(p.oaUrl),
      authors: p.authors,
      venue: p.venue,
      oaUrl: p.oaUrl,
      githubRepo: p.githubRepo,
      abstractText: p.abstract,
    });
  });

  const clusters = ['c-method', 'c-eval', 'other']
    .map((cid) => {
      const memberKeys = nodes.filter((n) => n.kind === 'paper' && n.clusterId === cid).map((n) => n.key);
      return { id: cid, label: CLUSTER_LABEL[cid], count: memberKeys.length, representativeKeys: memberKeys.slice(0, 3) };
    })
    .filter((c) => c.count > 0)
    .sort((a, b) => (a.id === 'other') - (b.id === 'other') || b.count - a.count || a.label.localeCompare(b.label));

  for (const c of clusters.filter((c) => c.id !== 'other')) {
    const key = `topic:${c.id}`;
    nodes.push({
      key, source: 'openalex', id: c.id, title: c.label,
      clusterId: c.id, clusterLabel: c.label, kind: 'topic', hasCode: false, hasOa: false, count: c.count,
    });
    for (const n of nodes.filter((n) => n.kind === 'paper' && n.clusterId === c.id && !ISOLATED_IDS.includes(n.id))) {
      edges.push({ id: `belongs:${key}:${n.key}`, source: key, target: n.key, kind: 'belongs_to', weight: 1 });
    }
  }

  nodes.push({
    key: 'artifact:scope-repo', source: 'openalex', id: 'artifact-scope-repo', title: 'scope-fixture-repo',
    clusterId: 'c-method', clusterLabel: '方法框架', kind: 'artifact', artifactType: 'repo',
    hasCode: true, hasOa: false, count: 2,
  });
  nodes.push({
    key: 'author:scope-author', source: 'openalex', id: 'author-scope-author', title: 'Shared Scope Author',
    clusterId: 'c-method', clusterLabel: '方法框架', kind: 'author', hasCode: false, hasOa: false, count: 2,
  });
  for (const pid of ['W2001', 'W2004']) {
    const n = nodes.find((n) => n.kind === 'paper' && n.id === pid);
    if (n) edges.push({ id: `authored:${n.key}`, source: 'author:scope-author', target: n.key, kind: 'authored', weight: 1 });
  }
  for (const p of inputPapers) {
    for (const ref of p.references) {
      const src = nodes.find((n) => n.kind === 'paper' && n.id === p.id);
      const dst = nodes.find((n) => n.kind === 'paper' && n.id === ref.split('/').pop());
      if (src && dst) edges.push({ id: `cites:${src.key}:${dst.key}`, source: src.key, target: dst.key, kind: 'cites', weight: 3, label: '引用' });
    }
  }
  // ISOLATED_IDS（W2008、W2011）若出现在 inputPapers 中，不会出现在任何 edges 的 source/target 里。
  return {
    graph: { nodes, edges, clusters },
    summary: {
      totalPapers: inputPapers.length,
      openSourceCount: inputPapers.filter((p) => p.githubRepo).length,
      openAccessCount: inputPapers.filter((p) => p.oaUrl).length,
      anchorCount: 0,
      anchors: [],
      clusters,
      clusterMode: 'deterministic',
    },
  };
}

// 只读展示 W2009「仅摘要」用的已完成抽取任务（绝不点击开始抽取或重试全文）。
export const MOCK_RUN = {
  id: 'run-abstract-fixture',
  discoverHistoryId: '',
  query: 'fixture abstract status',
  columnsJson: JSON.stringify([{ key: 'method', label: '方法', desc: 'mock' }]),
  status: 'done',
  error: '',
  paperCount: PAPERS.length,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  papersJson: JSON.stringify(PAPERS),
};
export const MOCK_RUN_DETAIL = {
  ...MOCK_RUN,
  papers: PAPERS, // 与传入清单重叠 > 0，resolveListPapers 保留当前清单行
  paperStates: PAPERS.map((p) => p.id === ABSTRACT_ONLY_ID
    ? { paperId: p.id, status: 'abstract', basis: 'abstract', detail: 'synthetic abstract-only fixture' }
    : { paperId: p.id, status: 'fulltext', basis: 'pdf', detail: '' }),
};
```

下面给出 `W2009`（`i=8`）和 `W2011`（`i=10`）的完整字段 JSON，由上方 `PAPERS` 生成器原样输出，便于逐字段核对（其余 10 篇只按规则改对应序号字段）：

```json
[
  {
    "source": "openalex",
    "id": "W2009",
    "openalexId": "https://openalex.org/W2009",
    "doi": "10.9999/scope-w2009",
    "title": "Scope Fixture Paper W2009 on citation routing",
    "abstract": "Synthetic abstract for W2009; local acceptance fixture only.",
    "publicationDate": "2024-01-15",
    "citations": 64,
    "votes": 22,
    "authors": [
      "Author Unique W2009"
    ],
    "venue": "FixtureConf",
    "topics": [
      "citation routing"
    ],
    "references": []
  },
  {
    "source": "openalex",
    "id": "W2011",
    "openalexId": "https://openalex.org/W2011",
    "doi": "10.9999/scope-w2011",
    "title": "Scope Fixture Paper W2011 on citation routing",
    "abstract": "Synthetic abstract for W2011; local acceptance fixture only.",
    "publicationDate": "2024-03-15",
    "citations": 50,
    "votes": 20,
    "authors": [
      "Author Unique W2011"
    ],
    "venue": "FixtureConf",
    "topics": [
      "citation routing"
    ],
    "references": [],
    "oaUrl": "https://example.invalid/W2011.pdf",
    "lowRelevance": true
  }
]
```

### 2.3 全拦截路由与禁止调用检查

下面的 handler 在已运行探针中实际跑通；`origin` 为本地 Vite 地址 `http://127.0.0.1:5391`：

```js
export async function installRoutes(context, origin) {
  const stats = { streamCount: 0, graphCount: 0, graphBodies: [], lastGraph: null };
  const forbiddenCalls = [];
  const externalBlocked = [];
  const unhandledApi = new Set();

  const llmSettings = {
    defaultModel: null, platformDefaultModel: null, discoverDefaultModel: null, models: [],
    effective: { configured: false, origin: null, provider: null, model: null, modelId: null, label: null },
  };
  const uiState = {
    workspace: null, onboardingCompleted: true, tourCompleted: true,
    preferredAgent: null, preferredAutonomy: null, discoverModel: null,
  };

  await context.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const method = req.method();
    const json = (body, status = 200) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(body),
    });

    // 1. 跨源一律阻断（包含真实账号、OpenAlex、外链 PDF 等）；mock 的 accountUrl 同源，不触发跨源。
    if (u.origin !== origin) {
      externalBlocked.push(`${method} ${u.origin}${u.pathname}`);
      return route.abort('blockedbyclient');
    }

    if (u.pathname === '/_orx/runtime') return json({ kind: 'local', version: 'scope-mock', accountUrl: origin });
    if (u.pathname.startsWith('/_orx/')) return json({});
    if (u.pathname === '/api/events') {
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: ': keepalive\n\n' });
    }
    if (u.pathname === '/api/platform/catalog-session') {
      return json({
        user: { id: OWNER, name: 'Scope Fixture User', email: 'scope@example.invalid', isAdmin: false },
        canAccessResearch: true, privateResearch: false, deepLiteratureUrl: null, storage: null,
      });
    }
    if (u.pathname === '/api/platform-gateway') return json({ connected: false });

    // 2. 搜索 SSE：init + 单条 source 携带全部 12 篇 + done。
    if (u.pathname === '/api/papers/discover/stream') {
      stats.streamCount += 1;
      const sse = [
        ['init', { query: 'scope fixture', source: 'openalex', scope: 'all', sources: ['openalex'], disabledSources: [] }],
        ['source', { source: 'openalex', status: 'ok', count: PAPERS.length, cached: false, papers: PAPERS }],
        ['done', { total: PAPERS.length }],
      ].map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: sse,
      });
    }

    // 3. 图谱与聚类（全本地构造，绝不请求 OpenAlex 锚点或 LLM 聚类）。
    if (u.pathname === '/api/papers/graph' && method === 'POST') {
      stats.graphCount += 1;
      const body = req.postDataJSON();
      stats.graphBodies.push(body.papers.map((p) => p.id));
      stats.lastGraph = buildGraphMock(body.papers);
      return json(stats.lastGraph);
    }
    if (u.pathname === '/api/papers/clusters' && method === 'POST') return json({ configured: false, clusters: [] });

    // 4. 模型/精读/抽取/对话写入保护：命中即记录并拒绝，测试末尾断言 forbiddenCalls 为空。
    const modelPaths = new Set([
      '/api/papers/discover/brief', '/api/papers/graph/enrich', '/api/papers/snowball',
      '/api/papers/quick-summary', '/api/papers/batch-tldr', '/api/papers/rewrite-query',
      '/api/papers/compare', '/api/extractions/derive',
    ]);
    if (modelPaths.has(u.pathname) || (u.pathname === '/api/extractions' && method === 'POST')
      || (u.pathname.startsWith('/api/chat') && method !== 'GET')) {
      forbiddenCalls.push(`${method} ${u.pathname}`);
      return json({ error: 'forbidden in paper-scope fixture' }, 403);
    }

    // 5. 常规只读/状态接口。
    if (u.pathname === '/api/settings/discover-llm') return json(llmSettings);
    if (u.pathname === '/api/settings/ui-state') return json(uiState);
    if (u.pathname === '/api/projects') return json({ projects: [] });
    if (u.pathname === '/api/projects/activity') return json({ activity: [] });
    if (u.pathname === '/api/chat/sessions' && method === 'GET') return json({ sessions: [] });
    if (u.pathname === '/api/harnesses') return json({ harnesses: [] });
    if (u.pathname === '/api/telemetry/locale') return json({ locale: 'zh-CN' });
    if (u.pathname === '/api/deep-literature/status') return json({ connected: false, webUrl: null, message: 'mock disabled' });
    if (u.pathname === '/api/papers/radar') {
      return json({
        tab: 'all', status: 'empty', refreshing: false, fetchedAt: null,
        searchTarget: { query: '', scope: 'all' }, projects: [], entries: [], sourcesUsed: [],
      });
    }
    if (u.pathname === '/api/papers/history' && method === 'GET') return json({ items: [] });
    if (u.pathname === '/api/papers/history' && method === 'POST') return json({ items: [] });
    if (u.pathname === '/api/papers/history' && method === 'DELETE') return json({});
    if (u.pathname === '/api/papers/history/item' && method === 'GET') return json({ snapshot: null });
    if (u.pathname === '/api/papers/history/item' && method === 'DELETE') return json({ items: [] });
    if (u.pathname === '/api/extractions/fulltext-status' && method === 'POST') {
      const body = req.postDataJSON();
      return json({ items: body.papers.map((p) => ({ id: p.id, status: p.oaUrl ? 'available' : 'unknown' })), cache: null });
    }
    if (u.pathname === '/api/extractions' && method === 'GET') return json({ runs: [MOCK_RUN] });
    if (u.pathname === '/api/extractions/item' && method === 'GET') return json(MOCK_RUN_DETAIL);
    if (u.pathname === '/api/extractions/records' && method === 'GET') return json({ records: [] });

    if (u.pathname.startsWith('/api/')) {
      unhandledApi.add(`${method} ${u.pathname}`);
      return json({});
    }
    return route.continue(); // 仅放行 Vite 自身模块、CSS、字体等静态资源
  });

  return { stats, forbiddenCalls, externalBlocked, unhandledApi };
}
```

初始化页面上下文时加上（本次实测需要，避免开发态浮层挡住底部按钮）：

```js
await context.addInitScript(() => {
  try { localStorage.setItem('orx:locale', 'zh-CN'); } catch {}
});
// 用 context.addInitScript 注入隐藏 React Query Devtools 浮层的样式，或在 page.goto 后 addStyleTag：
// `.tsqd-parent-container { display: none !important; }`
```

搜索启动步骤（已运行验证）：

```js
await page.goto(`${origin}/discover`, { waitUntil: 'domcontentloaded' });
const input = page.getByPlaceholder('输入研究问题、主题、方法或论文标题…');
await input.waitFor({ state: 'visible', timeout: 30_000 });
await input.fill('scope fixture');
await page.getByRole('button', { name: '搜索论文', exact: true }).click();
await page.getByRole('button', { name: '论文列表 (9)', exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
await page.waitForFunction(() => document.querySelectorAll('article[id^="paper-card-"]').length === 9);
```

---

## 3. 三个集合的取数方法与 ID 简写

### 3.1 ID 简写

- `ALL12` = `{W2001, W2002, W2003, W2004, W2005, W2006, W2007, W2008, W2009, W2010, W2011, W2012}`（12 篇）
- `CORE9` = `{W2001, W2002, W2003, W2004, W2005, W2006, W2007, W2008, W2009}`（9 篇，`!lowRelevance`）
- `LOW3` = `{W2010, W2011, W2012}`（3 篇低相关）
- `S`（选择集）= `{W2002, W2005, W2011}`（3 篇：`W2002` 核心 `c-method`、`W2005` 核心 `c-eval`、`W2011` 低相关且无引用关联 `c-eval`）
- `S2`（快照测试里的另一个选择集）= `{W2003, W2005}`（2 篇，用于和历史快照恢复后的选择数区分）
- `M_ALL`（`方法框架` 的全部成员）= `{W2001, W2002, W2003, W2008, W2010}`（5 篇）
- `M_CORE` = `M_ALL ∩ CORE9` = `{W2001, W2002, W2003, W2008}`（4 篇）
- `E_ALL`（`评测基准` 的全部成员）= `{W2004, W2005, W2006, W2007, W2011}`（5 篇）
- `E_CORE` = `E_ALL ∩ CORE9` = `{W2004, W2005, W2006, W2007}`（4 篇）
- `O_ALL`（`其他方向` `other` 的全部成员）= `{W2009, W2012}`（2 篇，不在清单 chip 行显示）
- `∅` = 空集合 `{}`（0 篇，不是“全部”的别名）

### 3.2 三个集合的定义与实测代码

| 符号 | 表面 | 精确口径（必须这样取） | 不能用的口径 |
| --- | --- | --- | --- |
| `L` | 列表（论文列表卡片） | 列表视图下所有 `article[id^="paper-card-"]` 卡片的论文 ID 集合；目标统一范围用例默认先展开可见的低相关折叠区再取并集 | 用 `论文列表 (9)` 括号数字或 `corePapers.length` 代替集合 |
| `G` | 图谱中原始论文节点 | `.react-flow__node-paper` 的论文 ID 集合，并用 `data-id` 对照 mock 图谱节点验证 `kind === "paper"`（`paperIndex !== undefined`） | 工具栏 `visibleNodes.length`（含主题/作者/artifact/anchor）、`.react-flow__node` 总数、`检索论文 (K)` 标签数字 |
| `T` | 清单（`PaperListPanel` 行） | `table:has(th:text("全文状态")) tbody tr` 的论文 ID 集合（不展开行），行数必须等于 ID 个数（无重复） | 面板 `论文清单 N 篇` 的 N 与行内容不一致时不核对；或误把隐藏 wrapper 当不存在 |

实测可用的取数函数（`lastGraph` 由 2.3 的 route handler 维护）：

```js
const sortIds = (arr) => [...new Set(arr)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const ALL_ID_SET = new Set(IDS);

// 卡片标题本身带 W20xx，卡片顶部右侧 span 也直接是 paper.id。
export async function readListIds(page) {
  return page.locator('article[id^="paper-card-"]').evaluateAll((els) => els.map((el) => {
    const m = (el.textContent || '').match(/\bW20\d{2}\b/);
    return m ? m[0] : null;
  }).filter(Boolean)).then(sortIds);
}

// DOM wrapper 的 data-id 对应 GraphNode.key；从最近一次图谱 mock 响应中核实 kind/paperIndex 后取 node.id。
export async function readGraphPaperIds(page, lastGraph) {
  const keys = await page.locator('.react-flow__node-paper').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-id')),
  );
  const byKey = new Map((lastGraph?.graph.nodes ?? []).map((n) => [n.key, n]));
  const ids = keys.map((key) => {
    const node = byKey.get(key);
    if (!node || node.kind !== 'paper' || node.paperIndex === undefined || !ALL_ID_SET.has(node.id)) {
      throw new Error(`unexpected paper node wrapper: key=${key}, node=${JSON.stringify(node)}`);
    }
    return node.id;
  });
  return sortIds(ids);
}

// 图谱 DOM 各类型计数（验证非论文实体存在、总节点数不等于论文数）。
export async function readGraphKindCounts(page, lastGraph) {
  const nodes = await page.locator('.react-flow__node').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-id')),
  );
  const byKey = new Map((lastGraph?.graph.nodes ?? []).map((n) => [n.key, n]));
  const counts = { paper: 0, topic: 0, anchor: 0, artifact: 0, author: 0 };
  for (const key of nodes) {
    const kind = byKey.get(key)?.kind;
    if (kind in counts) counts[kind] += 1;
  }
  return { totalDomNodes: nodes.length, ...counts };
}

export async function readPanelIds(page) {
  const rows = page.locator('table:has(th:text("全文状态")) tbody tr');
  const texts = await rows.allTextContents();
  const pairs = PAPERS.map((p) => [p.id, p.title]);
  const ids = texts.map((t) => {
    const found = pairs.find(([, title]) => t.includes(title));
    if (!found) throw new Error(`unmatched list row: ${t}`);
    return found[0];
  });
  if (ids.length !== new Set(ids).size) throw new Error('duplicate rows in PaperListPanel');
  return { rowCount: await rows.count(), ids: sortIds(ids) };
}
```

注意：

- `PaperGraphView` 的 DOM 只有在 `viewMode === 'graph'` 且 `graphData` 非空时存在；列表视图下读 `G` 会拿到 `[]`（0 个节点元素），这不代表“预期论文集为空”，而是图谱未挂载。基线表对此显式写出“未挂载；生成后集合为 …”。
- 若后续 mock 了 `graphExtras.extraNodes`（例如 AI 增强本地响应）且其中有 `kind: "paper"` 的额外节点，也应一并纳入核对；本文不触发任何产生额外节点的操作，`graphExtras` 始终为空。

---

## 4. 当前基线验收（B0–B10）与本次运行结果

### 4.1 当前基线逐步骤预期 ID 集合

下面各行均为当前 `45f39904` 行为。标注 `[已运行]` 的行已在第 7.2 节所述探针中实测通过；标注 `[已核对代码]` 的格子由源码推导（同一探针未单独停在该瞬时状态读取）。

| 步骤 | 操作 | 列表 `L` 预期 ID 集合 | 图谱原始论文节点 `G` 预期 ID 集合 | 清单 `T` 预期 ID 集合 | 状态与附加断言 |
| --- | --- | --- | --- | --- | --- |
| B0 | 按 2.3 搜索 `scope fixture` 完成，停留在默认列表，折叠区未展开 | `CORE9`（9） | 图谱未挂载（DOM 0 个 `.react-flow__node`；点生成后应为 `CORE9`） | `CORE9`（9，外层 `hidden` 但已挂载） | `[已运行]` `initialList.cards = CORE9`、`已折叠 3 篇低相关文献` 可见、`streamCount = 1` |
| B1 | 点 `展开查看` | `ALL12`（12） | 图谱仍未挂载 | `CORE9`（9，不随低相关展开变化） | `[已运行]` 列表 `expandedListIds = ALL12`；清单不变由 `paperListScope` 仅传 `corePapers` 保证 `[已核对代码]` |
| B2 | 卡片点 `对比` 依次选 `W2002`、`W2005`、`W2011`，再点折叠区 `收起` | `CORE9`（9；`W2011` 已选但卡片随折叠收起卸载） | 图谱仍未挂载 | `CORE9`（9） | `[已运行]` 底部出现 `已选 3 篇论文`；`collapsedListIds = CORE9` |
| B3 | 点 `生成知识图谱`，等图谱加载 | 卡片 DOM 未挂载；切回列表后为 `CORE9`（9） | `CORE9`（9）；`graphKinds` 为 `paper:9, topic:2, artifact:1, anchor:0, author:0`，`totalDomNodes = 12` | `CORE9`（9，行数 9） | `[已运行]` 工具栏 `多实体知识图谱（12 节点 · 9 关系）`、层按钮 `检索论文 (9)`；`/graph` 入参 `papers` 恰为 `CORE9`（9 篇，不含 3 篇低相关）；`W2008` 在图中有论文节点且 incident edges = 0；`POST /graph` 计数 `1` |
| B4 | 在图谱视图点 `核心作者 (1)` 打开作者图层 | 卡片未挂载；切回列表后 `CORE9` | `CORE9`（仍 9）；此时 `totalDomNodes = 13`（`author: 1`，其余同 B3） | `CORE9`（9） | `[已运行]` 证明总节点数（13）不等于篇数（9）；默认关闭作者层时 `kindCounts` 仍计 1（按钮文字 `核心作者 (1)`） |
| B5 | 在图谱视图的清单 chip 行点 `方法框架`（`data-testid="list-cluster-chips"` 内） | 当前图谱视图未挂载；切回列表后预期 `M_CORE` = `{W2001,W2002,W2003,W2008}` | **仍为 `CORE9`（9）**——当前 `activeClusterId` 不过滤图谱节点 | `M_CORE`（4），行数 4 | `[已运行]` `方向：方法框架 ✕` chip 可见；清单标题旁 `4 篇`；范围文案 `范围：聚类「方法框架」 · 4 篇`；切回列表实测 `clusterMethodListCards = M_CORE` |
| B6 | 在聚类仍激活时点 `论文列表 (9)` | `M_CORE`（4） | 图谱节点在 React 树中卸载（不可读；切回图谱仍为 `CORE9`） | `M_CORE`（4，隐藏 wrapper 内 `paperListScope` 同步） | `[已运行]` 列表卡片实测 `M_CORE`；底部 `已选 3 篇论文` 仍可见（`selectedBarStillVisible = true`） |
| B7 | 点过滤条里的 `重置筛选` | `CORE9`（9） | 切回图谱后为 `CORE9` | `CORE9`（9） | `[已运行]` `方向：方法框架 ✕` 消失；`aside[aria-label="多选论文工作流操作栏"]` 仍显示 `已选 3 篇论文`（即重置筛选不清选择） |
| B8 | 切到图谱，在 `选择历史抽取任务` 下拉框选 `run-abstract-fixture` | 当前未挂载；切回列表且聚类已清时为 `CORE9` | `CORE9`（9） | `CORE9`（9）；其中 `W2009` 行“全文状态”单元格含精确 chip `仅摘要` 与 detail `synthetic abstract-only fixture` | `[已运行]` `W2009` 行文本实测含 `仅摘要`；`forbiddenCalls` 与 `unhandledApi` 均空，没有发起抽取或模型调用 |
| B9 | 点底部操作栏 `清空选择` | `CORE9`（9） | `CORE9`（9） | `CORE9`（9） | `[已运行]` `aside[aria-label="多选论文工作流操作栏"]` 计数变 `0`（空选择不显示操作栏，也不弹出独立空态卡片） |
| B10 | 写入历史种子（`query="scope saved"`、`viewMode="graph"`、`activeClusterId="c-eval"`、`selectedPapersMap` 仅含 `W2003` 和 `W2005`、即 `S2`、`foldedExpanded=false`、其余字段按 `DiscoverSessionSnapshot` 填全，`source="openalex"`，`papers=ALL12` 数组，`graphData` 由 `buildGraphMock(CORE_PAPERS)` 生成）；写 localStorage 索引与 fallback 正文，清 sessionStorage；**关闭旧页并在同一 context 新开页**打开 `/discover`；点首页 `最近探索` 中 `button[title="scope saved"]` | 恢复时为图谱视图（列表未挂载）；点 `论文列表` 后 `E_CORE` = `{W2004,W2005,W2006,W2007}`（4） | `CORE9`（9；快照 `graphData` 为 `CORE9` 的图，且当前 `activeClusterId=c-eval` 仍不过滤图谱节点） | `E_CORE`（4，行数 4） | `[已运行]` `queryInput = "scope saved"`；`/discover/stream` 增量 `0`、`/graph` 增量 `0`；`方向：评测基准 ✕` 可见；底部 `已选 2 篇论文`；切到列表实测 `restoredListCards = E_CORE` |

补充基线说明（源码已核对）：

- 在 B10 如果把种子 `foldedExpanded` 设为 `true`，切回列表时折叠区 3 篇低相关卡片也会渲染（`foldedPapers` 独立渲染、不再过滤 `activeClusterId`），此时 `article` 总数会是 `4 + 3 = 7`（`E_CORE ∪ LOW3`），而 `PaperListPanel` 仍为 4 行。所以做精确列表集合断言时固定种子 `foldedExpanded = false` 或明确展开状态。
- 当前在列表视图选 `c-eval`（通过简报面板 `按研究方向筛选` 菜单，该菜单在列表视图也可用）再点 `全部方向` / `重置筛选` 同样回到 `CORE9`。
- 当前 `PaperListPanel` 选中历史任务时，只要该任务 `papers` 与当前清单 `papers` 有重叠（`runPapers` 包含全部 12 篇，因此任意非空子集都重叠），`listPapers` 仍等于当前 `paperListScope.papers`，不会因为选任务额外扩行。若未来把 `records` 加入不属于当前清单的 `paperId`，`PaperListPanel.tsx:523-532` 会把它们补到末尾，那是另一项“清单兜底补行”逻辑，不属于本范围 fixture 的预期。

### 4.2 基线中可以直接复用的操作片段（已运行）

```js
// 列表选 3 篇（含展开低相关选 W2011），随后收起折叠区。
await page.getByRole('button', { name: /展开查看/ }).click();
for (const id of SELECTED_IDS) {
  await page.locator('article[id^="paper-card-"]').filter({ hasText: id })
    .getByRole('button', { name: '对比', exact: true }).click();
}
await page.getByText('已选 3 篇论文').waitFor();
await page.locator('div.rounded-xl').filter({ hasText: '已折叠 3 篇低相关文献' })
  .getByRole('button', { name: '收起', exact: true }).click();

// 生成图谱、打开作者图层、清单聚类筛选、重置筛选。
await page.getByRole('button', { name: '生成知识图谱', exact: true }).first().click();
await page.waitForSelector('.react-flow__node');
await page.getByRole('button', { name: /^核心作者 \(/ }).click();
await page.locator('[data-testid="list-cluster-chips"]')
  .getByRole('button', { name: '方法框架', exact: true }).click();
// 切列表读卡片、点 重置筛选 后恢复 CORE9，已选仍是 3 篇（见上表断言）。

// 只读查看 W2009 的「仅摘要」状态。
await page.locator('select[aria-label="选择历史抽取任务"]').selectOption('run-abstract-fixture');
await page.locator('table:has(th:text("全文状态")) tbody tr')
  .filter({ hasText: 'W2009' }).getByText('仅摘要', { exact: true }).waitFor();
```

---

## 5. 目标统一范围设计用例（T1–T7）

> **状态声明：本节全部为 `[设计用例·未运行]`。** 当前 `45f39904` 没有“仅推荐”“只看已选”按钮，也没有持久化论文范围模式的快照字段；图谱节点不随 `activeClusterId` 变化，低相关论文不进入当前图谱。因此本节预期集合是针对目标交互的设计契约，执行前须先确认实现已落地且 5.1 的产品语义假设被采纳。本次只在浏览器实测了“控件不存在（按钮 count=0）”以及第 4 节的当前基线行为。

### 5.1 设计前提与待确认决策（A1–A5）

下面 5 条是本用例计算预期 ID 集合的依据。标注“决策点”的地方若产品规格另有定义，必须同步改对应预期，不能把设计默认值当成已确认需求。

- **A1 控件名称与角色（选择器集中在适配器）**
  - 目标提供三个论文范围选项，可见文案精确为 `全部`、`仅推荐`、`只看已选`（例如 `role="radio"` + `aria-checked` 或 `button` + `aria-pressed`）。内部枚举名在本文示例写作 `all | recommended | selected`，仅为说明方便；接口字段名以最终实现为准。
  - 学科范围菜单（`全学科`、`AI / 计算机`、`biomed` 等，`aria-label="学科范围"`）与这里的论文范围筛选是两个不同概念：快照里的 `scope` 仍是学科范围 `"all"`，论文范围模式用单独的 `paperScopeMode`（建议名）表示，二者不要混用同一字段。

- **A2 三种论文范围的基础池（决策点：低相关但已被用户显式选中的论文）**
  - `全部`：基础池 = 当前检索去重后的全部 `papers` → `ALL12`（12 篇，含 3 篇 `lowRelevance`、2 篇无引用关联、1 篇仅摘要）。
  - `仅推荐`：基础池 = `papers.filter(p => !p.lowRelevance)` → `CORE9`（9 篇）。全部命中都是低相关时的回退规则（`corePapers` 现有回退）若保留，需另测，不在本 12 篇非全低相关 fixture 触发。
  - `只看已选`：基础池 = 当前 `selectedPapersMap` 中的显式选择（key 为 `paperSelectionKey`），**包含用户明确选中的低相关论文**（因此选集 S 对应 `S = {W2002, W2005, W2011}`）。
    - 选择此语义的理由：`lowRelevance` 是系统推荐排序标记，而“已选”是用户显式动作；若用户专门在“全部”里挑了一篇低相关论文再点“只看已选”，该篇消失会违背预期。
    - 备选规则（决策点）：若产品规定“只看已选 = 已选 ∩ 非低相关”，则 T3 与 T7a 的期望需改为不含 `W2011` 的子集（T3 变为 `{W2002, W2005}`，T7a 变为 `{W2005}`）。执行前必须由产品/实现确认采用哪一种。

- **A3 聚类与论文范围取交集，三个面同一集合（决策点：图谱非论文实体的显示）**
  - 期望集合统一为 `E = basePool(paperScopeMode) ∩ clusterMembers(activeClusterId)`；`activeClusterId === null`（`全部方向`）时不做聚类收窄。
  - 列表卡片 `L`、图谱原始论文节点 `G`（`kind === "paper"`）、清单行 `T`（`PaperListPanel`）三面期望都等于 `E`。
  - 图谱中的非论文节点（`topic`、`artifact`、`author` 等）可以保留在画布上（或只保留与当前主题关联的 topic 节点），**不纳入 `G` 集合**，也不影响 `G` 的篇数断言。验收只要求论文节点集合精确等于 `E`，并另外确认存在非论文实体节点/图层计数可区分。
  - 不属于 `E` 的原始论文节点应从当前可见图谱节点中移除，即 DOM 的 `.react-flow__node-paper` 里不能残留它们（只把透明度调低做 dim 不算过滤成功，`readGraphPaperIds` 会照旧读到）。若产品未来明确要求“保留但变暗”，必须先修改 `G` 的 DOM 测量契约和本节表格。
  - `other`（`其他方向`）的成员在 `activeClusterId === null` 时正常包含在 `E` 中（如 `W2009`），即使清单 chip 行不渲染 `other` 专用按钮。若通过简报面板菜单选择 `其他方向`，非空交集也按同一交集公式计算。

- **A4 图谱数据覆盖与 `paperIndex` 对齐，筛选不改选择集**
  - 图谱里要出现 `E` 中的某个 ID，前提是 `graphData` 含该 ID 的 `kind: "paper"` 节点。目标实现有两种可行方式：(a) 一次基于全部 12 篇构建图谱并在前端按范围过滤论文节点；(b) 切到需要更大集合（如 `全部`）时重新请求 `/api/papers/graph`。验收用例**不断言固定 `/graph` 请求总次数**（只在恢复带 `graphData` 的快照时断言不额外请求），只断言最终 DOM 论文节点集合。
  - `node.paperIndex` 必须与建图输入数组、`<PaperGraphView papers={...}>` 的 `papers` 以及聚类映射所用数组一致（见 1.1 第 4 条不变量）。T1a 专门用“点击 `W2011` 节点看详情标题”验证映射没有串到下标不同的另一篇。
  - 切换论文范围、聚类或其他筛选条件**不清空** `selectedPapersMap`；底部 `已选 N 篇论文` 反映真实选择总数，而不是当前可见筛选结果数。`清空选择` 只清选择，不改范围/聚类/过滤条件。

- **A5 默认范围与 `清除筛选` 语义（决策点：重置后默认模式）**
  - 当前默认核心口径是 `corePapers`（即 `仅推荐`），故本文设目标默认 `DEFAULT_SCOPE_MODE = "仅推荐"`，重置后的期望集合用常量 `DEFAULT_SCOPE_EXPECTED = CORE9` 表达。
  - `清除筛选`（当前 UI 文案为 `重置筛选`）重置：`paperScopeMode → 默认（本文取 仅推荐）`、`activeClusterId → null`，以及 `filterSource`、`onlyWithCode`、`onlyOpenAccess`、`onlyTopVenue`、`paperTypeFilter`、`minCitations`、`timeWindow` 全部回默认；**保留** `selectedPapersMap` 与 `sortMode`。
  - 若产品把默认范围定为 `全部`，只需把 `DEFAULT_SCOPE_EXPECTED` 改为 `ALL12`，T6 预期随之改为 `ALL12`。
  - 空选恢复说明（可用性）：当 `只看已选` 且选择为空导致 `E = ∅` 时，界面仍应保留可点的 `清除筛选`（或 `全部方向` / 其他范围选项）和直白空态说明，不能把所有出路都禁用。

### 5.2 选择器适配与三面同步断言

范围按钮和清除按钮的真实标签由实现决定，测试代码只改下面适配器；其余步骤不改：

```js
import assert from 'node:assert/strict';

// 若实现用 role="radio"，把这里的 getByRole('button') 统一改成 getByRole('radio')。
const scopeButton = (page, label) => page.getByRole('button', { name: label, exact: true });
const clearFilterButton = (page) => page.getByRole('button', { name: /^(清除筛选|重置筛选)$/ }).first();

const sortIds = (arr) => [...new Set(arr)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const SAME_SET = (expected) => sortIds(expected); // 三列共用同一期望排序数组

async function pollIds(fn, expected, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      assert.deepEqual(last, expected);
      return last;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  assert.deepEqual(last, expected); // 抛出最后一次差异
}

const toListView = async (page) => {
  await page.getByRole('button', { name: /^论文列表/ }).first().click();
  await page.locator('article[id^="paper-card-"]').first().waitFor({ state: 'attached', timeout: 3_000 }).catch(() => {});
};

const toGraphView = async (page) => {
  const btn = page.getByRole('button', { name: /^(知识图谱|生成知识图谱)$/ }).first();
  await btn.waitFor({ state: 'visible' });
  if (await btn.isEnabled()) await btn.click();
  await page.locator('text=/多实体知识图谱（|点击生成当前检索结果的知识图谱|暂无匹配论文/').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
};

async function expandFoldedIfVisible(page) {
  const btn = page.getByRole('button', { name: '展开查看', exact: true }).first();
  if ((await btn.count()) && (await btn.isVisible())) await btn.click();
}

// 依次在列表视图读 L，在图谱视图读 G 和可见的清单行 T。
// 目标契约：L = G = T = sortIds(expected)。
// 注意：空选（expected = []）时 论文列表 切换按钮须保持可点以查看空列表；若实现将其禁用，
// 则列表读数改为确认当前列表卡片数为 0（此处保持实现至少允许切到列表查看空态）。
async function assertThreeSurfaces(page, stats, expectedInput) {
  const expected = sortIds(expectedInput);

  await toListView(page);
  await expandFoldedIfVisible(page);
  await pollIds(() => readListIds(page), expected);

  await toGraphView(page);
  await pollIds(async () => {
    try { return await readGraphPaperIds(page, stats.lastGraph); } catch { return ['__stale_graph__']; }
  }, expected);
  await pollIds(async () => (await readPanelIds(page)).ids, expected);
  assert.equal((await readPanelIds(page)).rowCount, expected.length);
  return { L: expected, G: expected, T: expected };
}

const selectedBarCount = (page) => page.locator('aside[aria-label="多选论文工作流操作栏"]');
```

### 5.3 全部 / 仅推荐 / 只看已选 / 聚类（T1–T4）

执行前置：每个独立用例从全新 browser context（或清掉 `localStorage`、`sessionStorage` 并清 IndexedDB `orx-discover-history-v1` 后）按第 2.3 节搜索 `scope fixture` 进入默认列表。若要连跑顺序步骤，按下表从上到下依次操作即可（每步状态与上一步衔接）。

| 编号与动作 | 列表 `L` 预期 ID 集合 | 图谱原始论文节点 `G` 预期 ID 集合 | 清单 `T` 预期 ID 集合 | 额外断言（均按 A1–A4 设计） | 状态 |
| --- | --- | --- | --- | --- | --- |
| **T1a 全部（初始选择为空）**：点 `全部`；必要时先生成/打开知识图谱（`全部` 下若图谱未含全部 12 篇则等待新图谱或重新点生成） | `ALL12`（12） | `ALL12`（12，仅 `kind="paper"` 节点） | `ALL12`（12，行数 12） | `all`/`全部` 控件为激活态。图谱含全部论文且含 `other` 成员 `W2009`、`W2012`。非论文实体核对：层按钮前缀 `主题方向`、`开源与基准`、`核心作者` 均在；`核心作者 (1)` 标签的 `1` 是作者实体数，打开作者层后 `.react-flow__node-author` 为 1 个而 `G` 仍 12 个论文节点；初始全量图非论文节点与论文节点分明，不用总节点数当篇数。点选测试映射：单击 `data-id` 对应 `W2011` 的 `.react-flow__node-paper`，右上详情 `aside h4` 文本含 `Scope Fixture Paper W2011`，然后点 `关闭节点详情`（证明 `paperIndex` 未串到其他 `papers` 数组元素） | `[设计用例·未运行]` |
| **T1b 在 `全部` 下选择 S**：在列表视图（或先 `toListView`）对 `W2002`、`W2005`、`W2011` 各点一次 `对比` | `ALL12`（12） | `ALL12`（12） | `ALL12`（12） | 底部 `已选 3 篇论文` 可见；这 3 张卡片按钮文案变 `已选`，其余卡片为 `对比`；选择 key 集合 = `{openalex:W2002, openalex:W2005, openalex:W2011}`。筛选集 `L/G/T` 不因“被选中”而自动缩小 | `[设计用例·未运行]` |
| **T2 仅推荐**：点 `仅推荐` | `CORE9`（9） | `CORE9`（9） | `CORE9`（9） | `仅推荐` 为激活态；`W2010,W2011,W2012` 均不在 `L/G/T`；底部**仍**显示 `已选 3 篇论文`（`W2011` 虽不可见但仍在选择 map）；列表视图里 `W2002`、`W2005` 按钮为 `已选` | `[设计用例·未运行]` |
| **T3 只看已选（选择非空）**：点 `只看已选`（`activeClusterId` 为 `null`） | `S` = `{W2002,W2005,W2011}`（3） | `S` = `{W2002,W2005,W2011}`（3） | `S` = `{W2002,W2005,W2011}`（3） | `只看已选` 为激活态；`W2011`（显式选择的 lowRelevance）在三个面都出现；未选中的 `W2001`、`W2002` 之外论文均不在集合中；底部仍 `已选 3 篇论文`。（若 A2 采用备选交集规则，本行按 A2 公式改为 `{W2002,W2005}`） | `[设计用例·未运行]` |
| **T4a 聚类 × 只看已选**：切到图谱视图，在 `[data-testid="list-cluster-chips"]` 点 `方法框架` | `{W2002}`（1） | `{W2002}`（1） | `{W2002}`（1，行数 1） | 交集 `S ∩ M_ALL` 只剩 `W2002`（`W2002` 是 `S` 中唯一 `c-method` 成员）。`方法框架` chip `aria-pressed="true"`，`全部方向` chip `aria-pressed="false"`，`评测基准` chip `aria-pressed="false"`；`方向：方法框架 ✕` 可见；底部仍 `已选 3 篇论文` | `[设计用例·未运行]` |
| **T4b 聚类 × 仅推荐（保持方法框架）**：保持 `方法框架` 激活，点 `仅推荐` | `M_CORE` = `{W2001,W2002,W2003,W2008}`（4） | `M_CORE`（4） | `M_CORE`（4，行数 4） | `c-method` 中的低相关 `W2010` 被排除；无引用关联的核心论文 `W2008` 仍在三个集合中（无引用关联不丢论文节点）；选择总数仍 3 | `[设计用例·未运行]` |
| **T4c 切换聚类（保持仅推荐）**：点 chip `评测基准` | `E_CORE` = `{W2004,W2005,W2006,W2007}`（4） | `E_CORE`（4） | `E_CORE`（4，行数 4） | `评测基准` chip `aria-pressed="true"`、`方法框架` chip `aria-pressed="false"`；低相关 `W2011` 被排除；无引用关联且属于低相关的 `W2011` 也不混入 | `[设计用例·未运行]` |

补充检查（不另起编号，附在 T4 后执行即可）：

- 连点同一聚类 chip（如再点一次已激活的 `评测基准`）应切换回 `activeClusterId = null`（当前 `PaperListPanel` 行为，`PaperListPanel.tsx:804`），三面恢复当前 scope 基础池（此时 scope 为 `仅推荐` → `CORE9`）。若目标改为只能单选不可再点取消，则以 `全部方向` chip 回到 `CORE9` 并记录交互差异。
- `other` 聚类：`other` 在清单 chip 行被过滤（无 `其他方向` chip），这是现有设计而非缺漏；`activeClusterId` 回 `null` 后 `W2009`（仅摘要、`other`）必须在 `仅推荐` 的三个集合内（`CORE9` 包含 `W2009`）。

### 5.4 空选与清除筛选（T5–T6）

承接 T4c 末尾状态：scope = `仅推荐`，`activeClusterId = "c-eval"`（`评测基准`），`selectedPapersMap` 含 S 的 3 篇，底部 `已选 3 篇论文`。

| 编号与动作 | 列表 `L` 预期 ID 集合 | 图谱原始论文节点 `G` 预期 ID 集合 | 清单 `T` 预期 ID 集合 | 额外断言 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **T5a 清空选择（不当作空选筛选）**：点底部 `清空选择` | `E_CORE`（4） | `E_CORE`（4） | `E_CORE`（4） | 选择 map 变 `{}`，`aside[aria-label="多选论文工作流操作栏"]` 计数为 `0`；`activeClusterId` 仍为 `c-eval`（`评测基准` chip 仍 `aria-pressed="true"`、方向 chip 仍在），scope 仍为 `仅推荐`。证明“清空选择”与“清除筛选”分工明确 | `[设计用例·未运行]` |
| **T5b 空选 + 仍有聚类**：点 `只看已选`（选择为空，`activeClusterId` 仍为 `c-eval`） | `∅`（0） | `∅`（0 个论文节点） | `∅`（0 行，标题旁 `0 篇`） | 三处都无回退：不出现 `W2004..W2007`，也不回退成 `ALL12` 或 `CORE9`。列表视图无 `article[id^="paper-card-"]`；若显示空态文案，应直白提示“尚未选择论文”或“当前筛选无匹配”并保留可点的清除入口。图谱非论文节点即使仍在，也不计入 `G` | `[设计用例·未运行]` |
| **T5c 空选下清聚类（回归防线）**：保持 `只看已选` 且选择仍为空，在图谱视图点清单 chip `全部方向` | `∅`（0） | `∅`（0） | `∅`（0） | `activeClusterId` 变 `null`（`全部方向` `aria-pressed="true"`、顶部 `方向：... ✕` 消失），但三面集合仍为 `∅`。专门防止：① 空选择 fallback 到全部；② 把已过滤为空的 `scopedPapers` 误传成未裁剪的 `corePapers` 给 `resolveClusterScope`（后者在 `activeClusterId=null` 时直接原样返回 `papers` 参数） | `[设计用例·未运行]` |
| **T6 清除筛选**：先切到列表视图点 `仅看有源码`（开启一个非范围筛选，使 `hasAnyFilter=true`、过滤条出现；此时 scope 为空结果仍空），再点 `清除筛选`（当前标签 `重置筛选`） | `CORE9`（9）（= `DEFAULT_SCOPE_EXPECTED`） | `CORE9`（9） | `CORE9`（9） | `paperScopeMode` 回默认 `仅推荐`（按 A5）、`activeClusterId=null`、`onlyWithCode=false`（`仅看有源码` 不再激活），`onlyOpenAccess/onlyTopVenue/paperTypeFilter/minCitations/timeWindow/filterSource` 同理复位；过滤条不再显示激活筛选 chip（若排序未改且未滚动则整条第二行收起）。`仅推荐` 激活，`全部`/`只看已选` 非激活。若 A5 默认改为 `全部`，本行三列均改为 `ALL12` | `[设计用例·未运行]` |

清除筛选保留非空选择的补充断言（建议并入 T6 或单独加测）：在 T6 结束后选择 `W2004` 1 篇 → 开启 `仅看开放全文`（`W2004` 有 `oaUrl`，仍在集合内）或切到 `c-eval` 聚类 → 点 `清除筛选` → 预期三面回到 `CORE9`，且底部仍显示 `已选 1 篇论文`、`W2004` 卡片按钮仍为 `已选`。该“选择保留”行为在当前代码 B7 已实测成立，目标实现不应回归。

### 5.5 从历史快照返回（T7）

#### 5.5.1 为什么要带 `paperScopeMode`（接口现实与目标契约）

当前 `DiscoverSessionSnapshot` 只保存 `activeClusterId`、`filterSource` 等过滤字段和 `selectedPapersMap`，**没有** `全部/仅推荐/只看已选` 字段。恢复时 `applySessionSnapshot` 也只 `set` 这些已知字段。所以目标若支持 `只看已选` 下离开再返回历史快照，必须：

1. 在快照对象里保存论文范围模式（本文建议名 `paperScopeMode: "all" | "recommended" | "selected"`，实现可用实际字段名替换种子构造器中的键），并在 `applySessionSnapshot` 中恢复；
2. 快照的 `graphData` 必须包含恢复后集合所需的所有 `kind: "paper"` 节点。T7 种子直接放 `buildGraphMock(PAPERS)`（12 篇论文节点都在图里），这样无论是保留 `W2005` 还是低相关的 `W2011` 都能在图中找到节点，且 `paperIndex` 对应种子 `papers`（全部 12 篇数组）；前端渲染 `PaperGraphView` 和计算聚类映射时也必须与该 12 篇数组对齐（A4）。

历史卡片上的 `N 篇` 文本来自 `meta.corePaperCount`，而当前 `buildDiscoverHistoryMeta`（`discoverHistoryStore.ts:448-449`）固定用非低相关篇数算它（本 fixture 为 `9 篇`），它不等于恢复后筛选结果数；不要用卡片上的 `9 篇` 当恢复后 `L/G/T` 的预期。

#### 5.5.2 确定性历史种子构造（代码）

```js
function makeTargetHistorySeed({ includePaperScopeMode = true } = {}) {
  const query = 'scope saved';
  const scope = 'all';      // 学科范围 DiscoveryScope，保持全学科
  const source = 'openalex'; // 必须等于 discoverySource，否则 canReuseDiscovery 拒绝
  const id = `${query}::${scope}::${source}`; // "scope saved::all::openalex"
  const selectedPapersMap = Object.fromEntries(
    SELECTED_IDS.map((pid) => [`openalex:${pid}`, PAPER_BY_ID.get(pid)]),
  );
  const snap = {
    version: 1,
    savedAt: 1_700_000_100_000,
    historyId: id,
    input: query,
    query,
    source,
    scope,
    papers: PAPERS, // 12 篇，全部 source=openalex；低相关在末尾
    sourceStates: { openalex: { status: 'ok', count: 12, cached: false } },
    activeSourcesOrder: ['openalex'],
    hasCompleted: true,
    graphData: buildGraphMock(PAPERS), // 12 个 kind=paper 节点 + topic/artifact/author；无 anchor
    graphExtras: { extraNodes: [], extraEdges: [], expandedKeys: [] },
    brief: { briefText: '', briefMeta: null, briefMode: null },
    batchTldrMap: {},
    showBatchTldr: false,
    quickSummaryMap: {},
    rewriteSuggestion: null,
    rewriteEditedText: '',
    rewriteDismissed: false,
    viewMode: 'graph',
    activeClusterId: 'c-eval', // 评测基准
    filterSource: null,
    sortMode: 'relevance',
    onlyWithCode: false,
    onlyOpenAccess: false,
    onlyTopVenue: false,
    paperTypeFilter: 'all',
    minCitations: 0,
    timeWindow: 'all',
    foldedExpanded: false,
    selectedPapersMap, // S = {W2002, W2005, W2011}，共 3 篇
    scrollTop: 0,
    ...(includePaperScopeMode ? { paperScopeMode: 'selected' } : {}),
  };
  const meta = {
    id,
    query,
    scope,
    source,
    updatedAt: snap.savedAt,
    paperCount: 12,
    corePaperCount: 9,
    hasGraph: true,
    hasBrief: false,
    clusterLabels: ['方法框架', '评测基准'],
  };
  return { snap, meta };
}

// 在检索结果页调用：写入索引与 fallback 正文 → 关旧页杀光定时器 → 同 context 新页回首页。
// context.route 已在 context 层注册，新开的 page 仍然被同一套 mock 拦截。
async function seedHistoryAndOpenHome(page, seed) {
  await page.evaluate(({ meta, snap, owner }) => {
    localStorage.setItem(`orx:discover-history-index:v1:${owner}`, JSON.stringify([meta]));
    localStorage.setItem(`orx:discover-history-item:v1:${owner}:${meta.id}`, JSON.stringify(snap));
    sessionStorage.removeItem(`orx:discover-session:v1:${owner}`);
  }, { meta: seed.meta, snap: seed.snap, owner: OWNER });
  const context = page.context();
  const origin = new URL(page.url()).origin;
  await page.close();
  const freshPage = await context.newPage();
  freshPage.setDefaultTimeout(15_000);
  await freshPage.goto(`${origin}/discover`, { waitUntil: 'domcontentloaded' });
  return freshPage;
}
```

说明：

- 也可把快照正文写进真实 IndexedDB 位置，以完全模拟线上主路径：库 `orx-discover-history-v1`（version 1）、store `snapshots`、key 为字符串 `storageKey = "${OWNER}::${meta.id}"`，记录 `{ storageKey, ownerKey: OWNER, id: meta.id, snapshot: snap }`。读取时 IndexedDB 优先于 localStorage fallback，所以若同一个 browser context 曾写过该 ID 的 IndexedDB 旧值，种子正文应优先写 IndexedDB 或确保 IDB 中该 key 不存在。全新 browser context 的 IDB 为空，localStorage fallback 稳定命中。
- `GET /api/papers/history` 返回 `{ items: [] }` 很重要：当前代码只在 `remoteItems.length > 0` 时才 `syncDiscoverHistoryFromServer`，返回空数组不会把本地刚种入的索引覆盖掉。本地快照命中后不会调用 `GET /api/papers/history/item`（该接口只在本地 miss 时走 fallback）。

#### 5.5.3 T7 步骤与预期集合

- **T7a（带 `paperScopeMode: "selected"` 的目标快照）**
  1. 先做一次普通检索（如 `scope fixture`），记录 `streamBefore = stats.streamCount`、`graphBefore = stats.graphCount`。
  2. 用 `includePaperScopeMode: true` 构造种子并调用 `seedHistoryAndOpenHome`，返回 `freshPage`（后续把脚本里的 `page` 变量重指向它）。
  3. 首页应出现 `<section aria-label="最近探索">`，里面有 `button[title="scope saved"]` 和 `9 篇`、`图谱` 标签（`9 篇` 是 `meta.corePaperCount`）。点击 `freshPage.locator('section[aria-label="最近探索"]').locator('button[title="scope saved"]').first()`。
  4. 等输入框 `input[placeholder*="研究问题"]` 的值变为 `"scope saved"`，并等图谱区域渲染。
  5. 断言并记录下面三集合，最后额外等 500ms 再查一次请求计数，排除延迟重复请求：

  | 表面 | 预期 ID 集合 | 计算来源 |
  | --- | --- | --- |
  | 列表 `L`（点 `论文列表` 后读，先展开可见折叠区） | `{W2005, W2011}`（2） | `selected` 基础池 `S` ∩ `c-eval`（`E_ALL`） = `{W2005, W2011}`（`W2002` 属于 `c-method` 被排除） |
  | 图谱原始论文节点 `G`（`viewMode` 已由快照恢复为 `graph`） | `{W2005, W2011}`（2，仅 `kind="paper"` 节点） | 同上；`graphData` 中其余 10 个 `paper` 节点不进入当前范围（若实现保留其他节点但 dim，需按范围只显示 `E` 或明确调整设计契约——本文契约要求集合相等） |
  | 清单 `T`（`PaperListPanel` 可见行） | `{W2005, W2011}`（2 行） | 同上 |

  附加断言（全部通过才算 T7a 通过）：
  - `queryInput === "scope saved"`；`stats.streamCount - streamBefore === 0`；`stats.graphCount - graphBefore === 0`（确实走了快照恢复而非 `runSearchWithQuery` 重搜）。
  - 底部仍显示 `已选 3 篇论文`（选择 map 完整恢复为 S 的 3 篇，而当前过滤后可见的是其中 2 篇）；详情面板未卡住、无报错 `alert`。
  - `方向：评测基准 ✕` 筛选 chip 可见，`只看已选` 范围控件为激活态（`active` 样式/aria 状态按实现检查），`activeClusterId` 恢复为 `c-eval`。
  - 画布上非论文实体（topic/artifact/author 中的至少一类）存在或被图层按钮区分，但 `G` 仍严格是这 2 个论文 ID。
  - 状态：`[设计用例·未运行]`。

- **T7b（旧版快照缺少 `paperScopeMode` 的向后兼容回退）**
  1. 换干净上下文/清存储后重复 T7a 的检索与计数记录，但用 `includePaperScopeMode: false` 生成种子（其余字段完全相同，含 `activeClusterId: "c-eval"` 和 `selectedPapersMap` 的 S 3 篇）。
  2. 从首页点击 `scope saved` 历史项恢复。
  3. 按 A5 旧快照默认回退 `仅推荐`（`recommended`），聚类 `c-eval` 仍恢复：

  | 表面 | 预期 ID 集合 |
  | --- | --- |
  | 列表 `L` | `E_CORE` = `{W2004, W2005, W2006, W2007}`（4） |
  | 图谱原始论文节点 `G` | `E_CORE`（4；`W2011` 是低相关，回退默认 `仅推荐` 后不进入，而 `W2004..W2007` 为核心成员） |
  | 清单 `T` | `E_CORE`（4 行） |

  附加断言：`/discover/stream` 增量为 `0`；底部 `已选 3 篇论文` 仍恢复（`W2011` 留在选择 map 中只是被 `仅推荐` 隐藏）；`方向：评测基准 ✕` 可见。
  状态：`[设计用例·未运行]`。

- **与已运行当前基线 B10 对照（避免误读）**
  - 本次已运行的 B10 种子用的是 `selectedPapersMap` = `S2 = {W2003, W2005}`（2 篇）、`activeClusterId = "c-eval"`、`graphData` 基于 `CORE_PAPERS`（9 个论文节点），且没有 `paperScopeMode`。
  - 当前代码恢复后实测：列表 `L = E_CORE`（`W2004..W2007`，4）、清单 `T = E_CORE`（4）、图谱论文节点 `G = CORE9`（9，未按聚类过滤）、底部 `已选 2 篇论文`、`streamDelta = 0`。
  - T7b 与 B10 的差异正是目标改动：选择集不同（S 3 篇 vs S2 2 篇），且目标要求图谱论文节点 `G` 与清单/列表一样收敛到 `E_CORE`（4）而不是停在 `CORE9`（9）。

- 可选补充（服务器快照 fallback 路径，`[设计用例·未运行]`）：清掉 localStorage 历史索引/正文与 IDB 对应记录，让 `GET /api/papers/history` 返回 `{ items: [meta] }` 触发列表同步，并把 `GET /api/papers/history/item?owner=scope-fixture-user&id=scope%20saved%3A%3Aall%3A%3Aopenalex`（按 `URLSearchParams` 实际编码匹配即可）mock 为 `{ snapshot: seed.snap }`。点击历史项后同样应走快照恢复（`streamDelta = 0`）并通过 `cacheDiscoverHistorySnapshotLocally` 回填本地。预期 ID 集合与对应的 T7a / T7b 完全相同。点击前不要误点旁边的 `重新检索` 按钮（`aria-label="重新检索 scope saved"`），后者是 `handleRefreshHistory` 强制重新联网检索。

---

## 6. 验收通过判据与可用性检查（NNG 十原则对照）

统一范围功能最终验收通过需同时满足：

1. 数据安全门禁：每次浏览器运行结束断言 `forbiddenCalls` 长度为 `0`、`externalBlocked` 长度为 `0`，且所有非空 `unhandledApi` 都已查明是安全的只读辅助接口并补入 mock（本次基线干净运行三者均为空）。
2. 当前基线与目标设计分开出报告：未实现 `仅推荐` / `只看已选` 时，可以报告“第 4 节当前基线通过”，但**禁止**把第 5 节标成通过。第 5 节须全部用真实 DOM 取出的 `L/G/T` 与期望做 `assert.deepEqual`，同时核对行数和选择栏计数。
3. 集合相等而非只看篇数：不仅比较 `length`，还要比较排序后的具体 `W...` ID 集合；特别是 `W2008`（无引用关联但核心）与 `W2011`（低相关且无引用关联）的去向，以及 `other` 成员 `W2009` 在无聚类筛选时仍在核心池。
4. 图谱实体区分：每次核对 `G` 时同时记录 `readGraphKindCounts`（`totalDomNodes` 与各 `kind` 数量），报告中写明“论文节点数 / 图谱 DOM 总节点数”两个数，不得只抄工具栏的 `N 节点`。

可用性检查（对应仓库 `AGENTS.md` 的 Nielsen Norman Group 十原则，只列本任务相关项）：

- 状态可见、结果及时反馈：点 `全部` / `仅推荐` / `只看已选` 或聚类 chip 后，按钮 `aria-pressed`/`aria-checked` 状态与当前结果同步变化；有筛选生效时能看见当前条件（如 `方向：… ✕`）和一键清除入口；加载/重建图谱时有明确进度或 loading 状态，完成后消失。
- 术语与用户心智一致：沿用界面已有的 `对比`/`已选`、`已选 N 篇论文`、`全部方向`、`重置筛选`/`清除筛选` 术语；“学科范围”（`全学科`）和“论文范围”（`全部/仅推荐/只看已选`）名称与菜单不混淆。
- 可控、可逆、防死路：空选（T5b/T5c）给出直白原因（未选论文/无匹配）和可点的恢复按钮（如 `全部`/`仅推荐` 或 `清除筛选`），不把清除筛选入口一起隐藏；`清空选择` 只清选择、保留筛选位置（T5a），`清除筛选` 不误删用户辛苦挑出的 `selectedPapersMap`（T6 补充断言）。
- 识别优于记忆：切换视图（列表 ↔ 图谱）不悄悄重置聚类、范围或已选集（B5–B7 与 T2–T4）；从快照返回时用户能看到与保存时一致的查询词、视图模式、聚类与选择状态，或明确提示哪一项因旧版快照回退到了默认值。
- 简洁与成本意识：界面主要区域展示论文与结果本身，不展示内部 mock 调试串；无模型环境下不自动触发定列、简报、语义聚类或抽取请求，避免让用户误以为在跑模型或产生费用。

---

## 7. 本次实际运行记录与复跑清单

### 7.1 已运行的 Node 测试与数据算术核验

1. 仓库已有单测（在 worktree 根目录执行，无需 `ui/node_modules`）：

```bash
node --test --experimental-strip-types \
  ui/tests/paperListView.test.mjs \
  ui/tests/discoverHistoryStore.test.mjs \
  ui/tests/discoverySource.test.mjs
```

结果：`tests 14`、`pass 14`、`fail 0`、`skipped 0`，耗时约 0.33s。覆盖了 `resolveClusterScope` 在 `corePapers` 下标映射和空/missing cluster 下的回退、`paperStatusChip` 的 `仅摘要` 分支、历史快照存取与合并去重、`canReuseDiscovery` 只接受 OpenAlex 且无 anchor 图谱节点的约束。

2. Fixture 与预期集合算术脚本（Node 内置 `assert/strict` 内联脚本）：
   - 断言 12 个 ID 唯一；低相关恰好 3 篇；无引用关联恰好 2 篇；仅摘要恰好 1 篇；类别重合 `W2011` 同时计入低相关和无引用关联。
   - 对 13 组期望集合逐一计算并 `deepEqual` 硬编码预期：T1 `ALL12`、T2 `CORE9`、T3 `S`、T4a `{W2002}`、T4b `M_CORE`（4）、T4c `E_CORE`（4）、T5a `E_CORE`（4）、T5b `∅`、T5c `∅`、T6 `CORE9`、T7a `{W2005, W2011}`（2）、T7b `E_CORE`（4）、B10 `E_CORE`（4）。
   - 结果输出：`fixture and 13 expected-set checks passed`；全部集合内部无重复 ID。

### 7.2 已运行的 Chromium 基线探针（当前 `45f39904`）

环境：

- macOS 27.0.1（arm64）、Node `v24.15.0`。
- Vite 开发服务器（根目录为本 worktree 的 `ui/`，`127.0.0.1:5391`，`strictPort: true`，`ORX_BACKEND=http://127.0.0.1:9`，未启动任何 Rust 后端进程）。
- Playwright `1.65.0`（复用已有 checkout 的 `ui/node_modules`，本 worktree 临时软链运行后已删除）；浏览器为本机 `Google Chrome 159.0.8154.113`（`chromium.launch({ executablePath, headless: true })`），视口 `1440×1000`，`locale: 'zh-CN'`，`localStorage['orx:locale'] = 'zh-CN'`。
- 网络隔离：`context.route('**/*')` 按 2.3 节全量拦截，跨源请求一律 abort。

执行范围与结果（退出码 `0`，全部断言通过）：

- 检索与折叠：SSE 返回 12 篇后 `streamCount = 1`，默认卡片为 `CORE9`（9），`已折叠 3 篇低相关文献` 可见；点 `展开查看` 后 `expandedListIds = ALL12`（12）；选 `W2002`、`W2005`、`W2011` 后底部 `已选 3 篇论文`；收起折叠后列表卡片回 `CORE9`。
- 图谱与实体区分：`POST /api/papers/graph` 恰好 `1` 次，请求体 `papers` 的 ID 恰为 `CORE9`（不含 3 篇 `lowRelevance`）。画布 `paper:9, topic:2, artifact:1, anchor:0, author:0`，DOM 总节点 `12`；工具栏文本实测为 `多实体知识图谱（12 节点 · 9 关系）`，层按钮实测为 `检索论文 (9)`。`W2008` 的 `paper` 节点存在且 incident edges = `0`。打开 `核心作者` 图层后 DOM 总节点变 `13`、`author` 节点为 `1`，`paperIds` 仍为 `CORE9`（9）。
- 聚类联动现状：在清单 chip 行点 `方法框架` 后，`PaperListPanel` 为 4 行 `M_CORE = {W2001,W2002,W2003,W2008}`，范围文本为 `范围：聚类「方法框架」 · 4 篇`，`方向：方法框架 ✕` 出现；图谱论文节点仍为 `CORE9`（9）。切到列表后卡片实测为 `M_CORE`（4），底部 `已选 3 篇论文` 仍在。
- `重置筛选`：点击后方向 chip 消失，列表恢复 `CORE9`（9），底部操作栏仍显示 `已选 3 篇论文`（选择未被清除）。
- `仅摘要` 只读状态：选择历史抽取任务 `run-abstract-fixture` 后，`W2009` 行全文状态列出现精确 chip `仅摘要`（行文本含 `synthetic abstract-only fixture`），未触发抽取或模型调用。
- `清空选择`：点击后底部多选操作栏卸载（计数 `0`），列表/图谱/清单论文集合不变。
- 历史快照恢复（B10）：localStorage 写入索引和 fallback 正文后关闭旧页、同 context 新开页回 `/discover`，点击首页 `最近探索` 的 `scope saved`：
  - 恢复 `queryInput = "scope saved"`，`viewMode = graph`；`/discover/stream` 增量 `0`、`/graph` 增量 `0`（全程总计仍为 `streamCount = 1`、`graphCount = 1`）。
  - `G = CORE9`（9 个论文节点、DOM 总节点 12）、`T = E_CORE = {W2004,W2005,W2006,W2007}`（4 行）、`方向：评测基准 ✕` 可见、底部 `已选 2 篇论文`（对应种子选择集 `S2`）。
  - 点 `论文列表 (9)` 后列表卡片实测为 `E_CORE`（4）。
- 当前缺口实测确认：`仅推荐` 精确按钮计数 `0`、`只看已选` 精确按钮计数 `0`、`radiogroup` 计数 `0`。
- 网络与模型安全审计：最终 `forbiddenCalls = []`、`externalBlocked = []`、`unhandledApi = []`。

复现中遇到的两个测试工程陷阱（文档代码已规避，复跑者不要回退）：

1. React Query Devtools 浮层 `.tsqd-parent-container` 固定在右下角，Playwright 自动滚动把卡片按钮送到视口底部时会被它拦截点击（报 `intercepts pointer events`）。需注入样式隐藏它（本文 2.3 节已给样式规则），不要用 `force: true` 掩盖真实遮挡问题。
2. 若在同一旧页面上手工改 localStorage 历史索引后直接 `page.reload()`，页面残留的历史自动保存防抖（350ms）可能与写入竞争，导致重载后历史列表不是种子那条（第一次复跑在 `button[title="scope saved"]` 等待超时）。改为写入后立刻 `page.close()`、在同一 browser context 新开页访问 `/discover`（2.3 的拦截挂在 context 层）后，一次通过且计数稳定。

### 7.3 未运行项与后续正式执行清单

尚未运行（状态全部为 `[设计用例·未运行]`）：

- 第 5 节 T1a、T1b、T2、T3、T4a、T4b、T4c、T5a、T5b、T5c、T6、T6 补充选择保留检查、T7a、T7b，以及可选的“服务器快照 fallback（`GET /api/papers/history/item`）”用例。
- 原因不是环境缺失，而是当前源码尚无对应功能（详见第 5 节顶部说明）：范围按钮不存在、快照无 `paperScopeMode` 字段、当前图谱不按 `activeClusterId` 过滤节点、`PaperListPanel` 基准是 `corePapers` 且 `resolveClusterScope` 有非空回退规则。
- 本次也未运行、且按约束明确不运行：任何真实账号登录、真实后端检索、OpenAlex 拉取、模型生成简报/语义聚类/AI 定列/抽取/对比/精读请求。所有 `仅摘要`、聚类、历史数据均来自本地 mock。

目标实现落地后正式执行 T 用例前的核对清单：

1. 先跑一遍第 4 节 B 系列中仍适用的基线检查（若目标实现有意改变了当前默认行为，例如默认列表不再折叠低相关或图谱默认改为 12 篇，先在文档中更新基线期望，再更新产品基线）。
2. 确认 5.1 的三个产品决策点结论：① `只看已选` 是否包含已显式选中的低相关论文（A2）；② 聚类是否与范围取交集并统一三面和保留非论文实体口径（A3）；③ `清除筛选` 的默认范围是 `仅推荐` 还是 `全部`（A5）。
3. 确认实际快照字段名（本文占位 `paperScopeMode`）、范围控件的 role/可访问名称、清除筛选按钮文案，并只修改 5.2 适配器和 `buildHistorySeed` 对应字段键。
4. 确认 `PaperGraphView` 的 `papers` prop、建图请求 `papers` 与 `paperClusterMap` 的下标基准一致（A4 与 T1a 节点详情标题检查），防止 `paperIndex` 串数据。
5. 在临时 `.mjs` 脚本运行完毕后，确认 `forbiddenCalls`、`externalBlocked`、`unhandledApi` 为空，关闭自己启动的 Vite 与浏览器，清理临时软链/生成目录，用 `git status --short` 核对工作区。
