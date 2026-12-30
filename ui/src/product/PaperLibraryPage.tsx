import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileText,
  Loader2,
  Quote,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { get, json, writeResponse } from "../api/client";
import { Button } from "../components/ui/Button";
import { appBasePath } from "../appBasePath";

interface LibraryItem {
  id: string;
  title: string;
  fileName: string;
  projectId: string;
  packageId: string;
  sourceId: string;
  sha256: string;
  format: string;
  parseStatus: string;
  parseError: string | null;
  pageCount: number;
  chunkCount: number;
}

interface ItemsResponse {
  items: LibraryItem[];
  parsedCount: number;
}

interface TurnCitation {
  number: number;
  itemId: string;
  paperTitle: string;
  packageId: string;
  sourceId: string;
  readEventId: string;
  page: number | null;
  lineStart: number;
  lineEnd: number;
  quote: string;
}

interface LibraryTurn {
  id: string;
  question: string;
  answer: string;
  model: string;
  itemIds: string[];
  citations: TurnCitation[];
  droppedCitations: number[];
  retrievalFallback: string | null;
  stats: {
    selectedCount: number;
    searchableCount: number;
    unavailableCount: number;
    retrievedChunkCount: number;
    citedCount: number;
  };
  createdAt: number;
}

interface CitationDetail {
  verified: boolean;
  content: string;
  reason?: string;
  citation: TurnCitation;
}

interface UploadOutcomeResponse {
  item: LibraryItem;
  duplicate: boolean;
}

function apiUrl(path: string): string {
  const base = appBasePath === "/" ? "" : appBasePath.replace(/\/$/, "");
  return `${base}${path}`;
}

function locationText(c: TurnCitation): string {
  return c.page != null && c.page > 0
    ? `第 ${c.page} 页 · 第 ${c.lineStart}–${c.lineEnd} 行`
    : `第 ${c.lineStart}–${c.lineEnd} 行`;
}

function AnswerWithCitations({
  answer,
  citations,
  onCite,
}: {
  answer: string;
  citations: TurnCitation[];
  onCite: (c: TurnCitation) => void;
}) {
  const byNum = useMemo(() => new Map(citations.map((c) => [c.number, c])), [citations]);
  const parts: Array<string | { num: number; key: string }> = [];
  const re = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
  let last = 0;
  for (const match of answer.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > last) parts.push(answer.slice(last, idx));
    const raw = match[0];
    const nums = match[1].split(",").map((n) => Number(n.trim()));
    nums.forEach((num, i) => {
      if (byNum.has(num)) {
        parts.push({ num, key: `${idx}-${i}` });
      } else if (i === 0) {
        parts.push(raw);
      }
    });
    last = idx + raw.length;
  }
  if (last < answer.length) parts.push(answer.slice(last));

  return (
    <div className="whitespace-pre-wrap text-sm leading-7 text-text">
      {parts.map((part, i) =>
        typeof part === "string" ? (
          <span key={i}>{part}</span>
        ) : (
          <button
            key={part.key}
            type="button"
            onClick={() => {
              const target = byNum.get(part.num);
              if (target) onCite(target);
            }}
            className="mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-surface px-1 text-xs font-medium text-primary hover:border-primary"
            aria-label={`查看引用 ${part.num} 原文`}
            title="点击查看原文片段"
          >
            {part.num}
          </button>
        ),
      )}
    </div>
  );
}

export function PaperLibraryPage() {
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const selectedSet = selected ?? new Set<string>();
  const [turns, setTurns] = useState<LibraryTurn[]>([]);
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [asking, setAsking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeCitation, setActiveCitation] = useState<CitationDetail | null>(null);
  const [citationLoading, setCitationLoading] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const askAbortRef = useRef<AbortController | null>(null);

  const loadAll = useCallback(async () => {
    const [itemsRes, turnsRes] = await Promise.all([
      get<ItemsResponse>("/api/paper-library/items", undefined, true),
      get<{ turns: LibraryTurn[] }>("/api/paper-library/turns", undefined, true),
    ]);
    setItems(itemsRes.items);
    setTurns(turnsRes.turns);
    setSelected((prev) => {
      const valid = new Set(itemsRes.items.map((i) => i.id));
      if (prev === null) {
        return new Set(itemsRes.items.filter((i) => i.parseStatus === "parsed").map((i) => i.id));
      }
      return new Set([...prev].filter((id) => valid.has(id)));
    });
  }, []);

  useEffect(() => {
    loadAll()
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
    return () => askAbortRef.current?.abort();
  }, [loadAll]);

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0 || uploading) return;
    setUploading(true);
    setError(null);
    const messages: string[] = [];
    for (const file of Array.from(files)) {
      messages.push(`正在导入 ${file.name}…`);
      setNotice(messages.join("\n"));
      try {
        const res = await writeResponse(
          apiUrl(`/api/paper-library/upload?filename=${encodeURIComponent(file.name)}`),
          { method: "POST", body: file },
          true,
        );
        const outcome = await json<UploadOutcomeResponse>(res);
        messages[messages.length - 1] = outcome.duplicate
          ? `${file.name} 内容相同，已关联已有记录`
          : outcome.item.parseStatus === "parsed"
            ? `${file.name} 导入成功（${outcome.item.chunkCount} 个段落块）`
            : `${file.name} 原件已保存，但正文解析失败（${outcome.item.parseError ?? "未知原因"}）`;
        if (!outcome.duplicate && outcome.item.parseStatus === "parsed") {
          setSelected((prev) => new Set([...(prev ?? []), outcome.item.id]));
        }
      } catch (e) {
        messages[messages.length - 1] =
          `${file.name} 导入失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }
    setNotice(messages.join("\n"));
    setUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
    try {
      await loadAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAsk = async () => {
    const q = question.trim();
    if (!q || selectedSet.size === 0 || asking) return;
    setAsking(true);
    setError(null);
    const controller = new AbortController();
    askAbortRef.current = controller;
    try {
      const turn = await postWithSignal<LibraryTurn>(
        "/api/paper-library/ask",
        { itemIds: [...selectedSet], question: q },
        controller.signal,
      );
      setTurns((prev) => [turn, ...prev.filter((t) => t.id !== turn.id)]);
      setQuestion("");
      if (turn.citations[0]) {
        void openCitation(turn.id, turn.citations[0].number);
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setAsking(false);
      askAbortRef.current = null;
    }
  };

  const openCitation = async (turnId: string, number: number) => {
    setActiveTurnId(turnId);
    setCitationLoading(true);
    try {
      const detail = await get<CitationDetail>(
        `/api/paper-library/citations/${encodeURIComponent(turnId)}/${number}`,
        undefined,
        true,
      );
      setActiveCitation(detail);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCitationLoading(false);
    }
  };

  const searchableSelected = items.filter(
    (i) => selectedSet.has(i.id) && i.parseStatus === "parsed",
  ).length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-text">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="flex items-center gap-3">
          <Link
            to="/discover"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border text-subtext hover:text-text"
            aria-label="返回论文发现"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold">论文资料库</h1>
              <span className="rounded border border-border bg-surface px-1.5 py-0.5 text-xs text-subtext">
                阶段 0 验证
              </span>
            </div>
            <p className="text-xs text-subtext">
              不依赖科研项目：原件独立封存于快速对话项目下，资料归属与引用记录存本地 SQLite。空选不会扩大为全库。
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="small"
            variant="default"
            onClick={() => void loadAll().catch((e) => setError(String(e)))}
            disabled={loading || uploading}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.txt,.md"
            className="hidden"
            aria-label="选择论文 PDF 文件"
            onChange={(e) => void handleUpload(e.target.files)}
          />
          <Button
            size="small"
            variant="primary"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            上传论文 PDF
          </Button>
        </div>
      </header>

      {(error || notice) && (
        <div className="space-y-1 border-b border-border px-5 py-2 text-xs">
          {error && (
            <div className="flex items-start justify-between gap-3 text-accent-red">
              <span className="whitespace-pre-wrap">{error}</span>
              <button type="button" onClick={() => setError(null)} aria-label="关闭错误提示">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {notice && (
            <div className="flex items-start justify-between gap-3 text-subtext">
              <span className="whitespace-pre-wrap">{notice}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label="关闭导入提示">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-background xl:w-80">
          <div className="flex items-center justify-between border-b border-border-variant px-3 py-2.5 text-xs text-subtext">
            <span>文献来源（共 {items.length} 篇）</span>
            <span>已勾选 {selectedSet.size}</span>
          </div>
          <div className="flex gap-2 border-b border-border-variant px-3 py-2 text-xs">
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() =>
                setSelected(new Set(items.filter((i) => i.parseStatus === "parsed").map((i) => i.id)))
              }
            >
              全选可检索
            </button>
            <button type="button" className="text-subtext hover:underline" onClick={() => setSelected(new Set())}>
              清空选择
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {loading ? (
              <div className="p-4 text-xs text-subtext">正在加载…</div>
            ) : items.length === 0 ? (
              <div className="p-4 text-xs leading-6 text-subtext">
                还没有资料。点击右上角「上传论文 PDF」导入至少两篇，然后只勾选其中一篇提问。
              </div>
            ) : (
              items.map((item) => {
                const parsed = item.parseStatus === "parsed";
                return (
                  <label
                    key={item.id}
                    className={`mb-1 flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                      selectedSet.has(item.id) ? "border-primary bg-surface" : "border-border-variant bg-background"
                    }`}
                  >
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={selectedSet.has(item.id)}
                      onChange={() => {
                        setSelected((prev) => {
                          const next = new Set(prev ?? []);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          return next;
                        });
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium" title={item.title}>
                        {item.title}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted" title={item.fileName}>
                        {item.fileName}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                        {parsed ? (
                          <span className="text-primary">可检索 · {item.chunkCount} 段</span>
                        ) : (
                          <span className="text-accent-red">解析失败</span>
                        )}
                        <a
                          href={apiUrl(`/api/materials/${item.packageId}/${item.sourceId}/download`)}
                          download={item.fileName}
                          className="inline-flex items-center gap-0.5 text-subtext hover:text-primary"
                          onClick={(e) => e.stopPropagation()}
                          title="下载已保存原件"
                        >
                          <Download className="h-3 w-3" />
                          原件
                        </a>
                      </div>
                      {!parsed && item.parseError && (
                        <p className="mt-1 text-xs leading-5 text-accent-red" title={item.parseError}>
                          {item.parseError}
                        </p>
                      )}
                    </div>
                  </label>
                );
              })
            )}
          </div>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col border-r border-border">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            {turns.length === 0 ? (
              <div className="mx-auto mt-12 max-w-md rounded-xl border border-border-variant bg-surface p-5 text-center">
                <FileText className="mx-auto mb-2 h-6 w-6 text-subtext" />
                <p className="text-sm font-medium">验证最小链路</p>
                <ol className="mt-2 space-y-1 text-left text-xs leading-5 text-subtext">
                  <li>1. 上传两篇论文 PDF（无需创建科研项目）</li>
                  <li>2. 只勾选其中一篇，提出一个可在原文找到答案的问题</li>
                  <li>3. 点击回答中的编号引用，核对原文片段与页码行号</li>
                  <li>4. 重启后端服务后再次点击引用，确认仍能核对</li>
                </ol>
              </div>
            ) : (
              turns.map((turn) => (
                <article key={turn.id} className="rounded-xl border border-border-variant bg-surface p-4">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="text-sm font-semibold text-text">问：{turn.question}</h2>
                    <span className="shrink-0 text-xs text-muted">{new Date(turn.createdAt).toLocaleString()}</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-subtext">
                    <span>
                      范围：所选 {turn.stats.selectedCount} 篇 · 可检索 {turn.stats.searchableCount} 篇 · 本次引用 {turn.stats.citedCount} 条证据
                    </span>
                    <span>模型：{turn.model}</span>
                  </div>
                  <div className="mt-3">
                    <AnswerWithCitations
                      answer={turn.answer}
                      citations={turn.citations}
                      onCite={(c) => void openCitation(turn.id, c.number)}
                    />
                  </div>
                  {turn.droppedCitations.length > 0 && (
                    <p className="mt-2 flex items-center gap-1.5 text-xs text-accent-amber">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      已剔除模型输出的 {turn.droppedCitations.length} 个无效引用编号（{turn.droppedCitations.join(", ")}）
                    </p>
                  )}
                  {turn.citations.length === 0 && (
                    <p className="mt-2 flex items-center gap-1.5 text-xs text-accent-amber">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      本条回答未包含可核验引用，请谨慎参考
                    </p>
                  )}
                  {turn.retrievalFallback === "leading_chunks" && (
                    <p className="mt-2 text-xs text-subtext">
                      未命中具体关键词，本次改取所选论文的开头段落供模型参考。
                    </p>
                  )}
                  {turn.citations.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1.5 border-t border-border-variant pt-2.5">
                      {turn.citations.map((c) => (
                        <button
                          key={c.number}
                          type="button"
                          onClick={() => void openCitation(turn.id, c.number)}
                          className="inline-flex items-center gap-1 rounded border border-border-variant bg-background px-2 py-1 text-xs text-subtext hover:border-primary hover:text-text"
                        >
                          <Quote className="h-3 w-3" />
                          [{c.number}] {c.paperTitle} · {c.page != null ? `${c.page} 页` : `${c.lineStart} 行`}
                        </button>
                      ))}
                    </div>
                  )}
                </article>
              ))
            )}
          </div>
          <div className="border-t border-border p-3">
            <div className="mb-1.5 flex items-center justify-between text-xs text-subtext">
              <span>
                当前范围：{selectedSet.size} 篇（其中可检索全文 {searchableSelected} 篇）
              </span>
              {selectedSet.size === 0 && <span className="text-accent-amber">请至少勾选一篇论文</span>}
            </div>
            <div className="flex gap-2">
              <textarea
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                rows={2}
                placeholder="基于勾选的论文提问，例如：这篇论文的核心方法是什么？"
                aria-label="资料库调研问题"
                className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-text placeholder:text-muted focus:border-primary focus:outline-none"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleAsk();
                  }
                }}
              />
              {asking ? (
                <Button variant="danger" onClick={() => askAbortRef.current?.abort()}>
                  停止等待
                </Button>
              ) : (
                <Button
                  variant="primary"
                  disabled={!question.trim() || selectedSet.size === 0}
                  onClick={() => void handleAsk()}
                >
                  提问
                </Button>
              )}
            </div>
          </div>
        </main>

        {(activeCitation || citationLoading) && (
          <button
            type="button"
            aria-label="关闭引用原文遮罩"
            className="fixed inset-0 z-20 bg-text/20 xl:hidden"
            onClick={() => setActiveCitation(null)}
          />
        )}
        <section
          className={`${
            activeCitation || citationLoading ? "fixed inset-y-0 right-0 z-30 flex w-96 max-w-[90vw]" : "hidden"
          } shrink-0 flex-col border-l border-border bg-background shadow-elevated xl:static xl:z-auto xl:flex xl:w-96 xl:max-w-none xl:shadow-none`}
        >
          {citationLoading ? (
            <div className="flex items-center gap-2 p-4 text-xs text-subtext">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在核验原文…
            </div>
          ) : activeCitation ? (
            <>
              <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-primary">引用 [{activeCitation.citation.number}]</div>
                  <div className="mt-0.5 text-sm font-semibold leading-5">{activeCitation.citation.paperTitle}</div>
                  <div className="mt-1 text-xs text-subtext">{locationText(activeCitation.citation)}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveCitation(null)}
                  aria-label="关闭引用原文面板"
                  className="text-subtext hover:text-text"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <div
                  className={`mb-3 flex items-start gap-2 rounded-lg border p-2.5 text-xs leading-5 ${
                    activeCitation.verified
                      ? "border-primary bg-surface text-primary"
                      : "border-border bg-surface text-accent-amber"
                  }`}
                >
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {activeCitation.verified
                      ? "已从原件快照重新读取，文件哈希与原文选区核验一致。"
                      : activeCitation.reason ?? "原件重验未通过，以下为回答时留存的原文片段。"}
                  </span>
                </div>
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-border-variant bg-surface p-3 font-mono text-xs leading-6 text-text">
                  {activeCitation.content}
                </pre>
              </div>
              <div className="border-t border-border p-3">
                <a
                  href={apiUrl(
                    `/api/materials/${activeCitation.citation.packageId}/${activeCitation.citation.sourceId}/download`,
                  )}
                  download
                  className="inline-flex items-center gap-1.5 text-xs text-primary hover:underline"
                >
                  <Download className="h-3.5 w-3.5" />
                  下载该论文原件核对
                </a>
              </div>
            </>
          ) : (
            <div className="p-4 text-xs leading-6 text-subtext">
              {activeTurnId ? "正在读取…" : "点击回答中的编号（如 1）在这里查看原文片段与页行定位。"}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

async function postWithSignal<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  const res = await writeResponse(
    apiUrl(url),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
    true,
  );
  return json<T>(res);
}
