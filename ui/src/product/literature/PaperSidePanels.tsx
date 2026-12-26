import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  BookMarked,
  Check,
  Edit3,
  MessageSquare,
  Plus,
  Send,
  Sparkles,
  Square,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Markdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import {
  createPaperComment,
  deletePaperNote,
  listLiteraturePapers,
  listPaperComments,
  streamPaperChat,
  updatePaperNote,
} from "./api";
import {
  resolveHighlightSwatch,
  type LiteratureChatModel,
  type LiteratureComment,
  type LiteratureNote,
  type LiteraturePaper,
  type PaperHintPayload,
} from "./types";

export interface QuotedContext {
  text: string;
  label: string;
  autoQuestion?: string;
}

interface ChatEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
}

const STARTER_PROMPTS = [
  "用通俗的语言总结这篇论文的核心创新与贡献",
  "拆解论文的方法架构与关键公式推导",
  "分析实验设计的强项与可能存在的局限性",
  "这项工作如何复现？列出关键超参数与基线",
];

export function PaperAiChatPanel({
  apiBase,
  paper,
  chatModels,
  defaultModel,
  quotaEnabled,
  quoted,
  onClearQuoted,
}: {
  apiBase: string;
  paper: LiteraturePaper;
  chatModels: LiteratureChatModel[];
  defaultModel: string | null;
  quotaEnabled: boolean;
  quoted: QuotedContext | null;
  onClearQuoted: () => void;
}) {
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState("");
  const [selectedModel, setSelectedModel] = useState(defaultModel || "");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastAutoRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedModel && defaultModel) setSelectedModel(defaultModel);
  }, [defaultModel, selectedModel]);

  useEffect(() => {
    setMessages([]);
    setError(null);
  }, [paper.id]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming]);

  const sendMessage = async (questionText: string, quoteText?: string) => {
    const trimmed = questionText.trim();
    if (!trimmed || streaming) return;

    const userMsg: ChatEntry = { id: `u-${Date.now()}`, role: "user", content: trimmed };
    const assistantId = `a-${Date.now() + 1}`;
    const nextHistory = [...messages, userMsg];
    setMessages([...nextHistory, { id: assistantId, role: "assistant", content: "" }]);
    setInput("");
    setError(null);
    setStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamPaperChat(
        apiBase,
        {
          paperId: paper.id,
          messages: nextHistory.slice(-18).map((m) => ({ role: m.role, content: m.content })),
          quotedText: quoteText || quoted?.text || undefined,
          model: selectedModel || undefined,
          paperTitle: paper.title,
          paperAbstract: paper.abstract,
        },
        {
          onDelta: (delta) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + delta } : m,
              ),
            );
          },
        },
        controller.signal,
      );
      if (quoted) onClearQuoted();
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        const msg = err instanceof Error ? err.message : "AI 问答暂时不可用";
        setError(msg);
        setMessages((prev) =>
          prev.filter((m) => !(m.id === assistantId && m.content.trim() === "")),
        );
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
    }
  };

  useEffect(() => {
    if (!quoted?.autoQuestion) return;
    const key = `${quoted.label}:${quoted.text}:${quoted.autoQuestion}`;
    if (lastAutoRef.current === key) return;
    lastAutoRef.current = key;
    void sendMessage(quoted.autoQuestion, quoted.text);
  }, [quoted]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendMessage(input);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Model bar */}
      <div className="flex items-center justify-between gap-2 border-b border-border-variant px-3.5 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 text-subtext">
          <Sparkles size={13} className="shrink-0 text-primary" />
          <span className="truncate">{quotaEnabled ? "平台额度模型" : "论文问答"}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {chatModels.length > 0 && (
            <select
              aria-label="选择论文问答模型"
              value={selectedModel || defaultModel || chatModels[0].id}
              onChange={(e) => setSelectedModel(e.target.value)}
              className="max-w-36 truncate rounded-md border border-border bg-surface px-2 py-0.5 text-xs text-text"
            >
              {chatModels.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          )}
          {messages.length > 0 && !streaming && (
            <button
              type="button"
              onClick={() => setMessages([])}
              className="cursor-pointer rounded px-1.5 py-0.5 text-muted hover:bg-surface hover:text-text"
            >
              清空
            </button>
          )}
        </div>
      </div>

      {/* Message stream */}
      <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-4">
        {messages.length === 0 && (
          <div className="space-y-3">
            <div className="rounded-xl border border-border-variant bg-surface/60 p-3.5 text-xs leading-relaxed text-subtext">
              已载入论文摘要、结构化解读与正文上下文。你可以直接提问，或在 PDF / 中文解读中划选段落点击「问 AI」或点击伴读弹幕深入追问。
            </div>
            <div className="space-y-1.5">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void sendMessage(prompt)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-border-variant bg-background px-3 py-2 text-start text-xs text-text transition-colors hover:border-primary hover:bg-surface/60"
                >
                  <span>{prompt}</span>
                  <ArrowRight size={13} className="shrink-0 text-muted" />
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ${
              msg.role === "user"
                ? "ms-6 bg-primary-subtle text-text"
                : "border border-border-variant bg-background text-text"
            }`}
          >
            {msg.role === "user" ? (
              <p className="m-0 whitespace-pre-wrap">{msg.content}</p>
            ) : msg.content ? (
              <div className="prose-sm max-w-none break-words [&_p]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-surface [&_pre]:p-2.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:ps-4">
                <Markdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>
                  {msg.content}
                </Markdown>
              </div>
            ) : (
              <span className="text-xs text-muted">正在结合论文正文思考…</span>
            )}
          </div>
        ))}

        {error && (
          <div role="alert" className="rounded-xl border border-accent-red bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
            {error}
          </div>
        )}
      </div>

      {/* Composer */}
      <form onSubmit={onSubmit} className="border-t border-border-variant p-3">
        {quoted && (
          <div className="mb-2 flex items-start justify-between gap-2 rounded-lg border border-accent-blue-border bg-accent-blue-subtle px-2.5 py-1.5 text-xs">
            <div className="min-w-0">
              <div className="font-medium text-primary">引用 · {quoted.label}</div>
              <p className="m-0 line-clamp-2 text-subtext">{quoted.text}</p>
            </div>
            <button
              type="button"
              onClick={onClearQuoted}
              aria-label="取消引用"
              className="shrink-0 cursor-pointer text-muted hover:text-text"
            >
              <X size={13} />
            </button>
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void sendMessage(input);
              }
            }}
            placeholder="围绕这篇论文提问…（Enter 发送，Shift+Enter 换行）"
            className="min-w-0 flex-1 resize-none rounded-xl border border-border bg-surface px-3 py-2 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
          />
          {streaming ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              aria-label="停止生成"
              className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-accent-red text-background"
            >
              <Square size={14} />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              aria-label="发送问题"
              className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-primary text-background disabled:opacity-40"
            >
              <Send size={14} />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

export function PaperNotesPanel({
  apiBase,
  notes,
  activeNoteId,
  onAddStandalone,
  onSelectNote,
  onNotesChanged,
}: {
  apiBase: string;
  notes: LiteratureNote[];
  activeNoteId: string | null;
  onAddStandalone: (content: string) => Promise<void>;
  onSelectNote: (note: LiteratureNote) => void;
  onNotesChanged: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [filter, setFilter] = useState<"all" | "highlight" | "standalone">("all");

  const filtered = notes.filter((n) => {
    if (filter === "highlight") return n.kind !== "standalone";
    if (filter === "standalone") return n.kind === "standalone";
    return true;
  });

  const submitStandalone = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || saving) return;
    setSaving(true);
    try {
      await onAddStandalone(draft.trim());
      setDraft("");
    } finally {
      setSaving(false);
    }
  };

  const saveEdit = async (id: string) => {
    await updatePaperNote(apiBase, id, editText);
    setEditingId(null);
    onNotesChanged();
  };

  const removeNote = async (id: string) => {
    await deletePaperNote(apiBase, id);
    onNotesChanged();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-border-variant px-3.5 py-2 text-xs">
        {([
          ["all", `全部 (${notes.length})`],
          ["highlight", "划线"],
          ["standalone", "笔记"],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`cursor-pointer rounded-md px-2.5 py-1 font-medium ${
              filter === key ? "bg-primary-subtle text-primary" : "text-subtext hover:bg-surface"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3.5">
        {filtered.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted">
            <StickyNote size={22} className="mx-auto mb-2 opacity-60" />
            在 PDF 中划选文字即可创建高亮与批注，或在下方直接记下独立笔记。
          </div>
        ) : (
          filtered.map((note) => {
            const swatch = resolveHighlightSwatch(note.color);
            const isActive = activeNoteId === note.id;
            const isEditing = editingId === note.id;
            return (
              <div
                key={note.id}
                onClick={() => onSelectNote(note)}
                className={`cursor-pointer rounded-xl border p-3 text-xs transition-colors ${
                  isActive
                    ? "border-primary bg-primary-subtle/40"
                    : "border-border-variant bg-background hover:bg-surface/50"
                }`}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-muted">
                    <span
                      style={{ backgroundColor: swatch.cssVar }}
                      className="inline-block size-2.5 rounded-full border border-border"
                    />
                    {note.kind === "standalone" ? "独立笔记" : `第 ${note.pageNumber} 页`}
                  </span>
                  <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      aria-label="编辑笔记"
                      onClick={() => {
                        setEditingId(note.id);
                        setEditText(note.note || note.text);
                      }}
                      className="cursor-pointer rounded p-1 text-muted hover:bg-surface hover:text-text"
                    >
                      <Edit3 size={12} />
                    </button>
                    <button
                      type="button"
                      aria-label="删除笔记"
                      onClick={() => void removeNote(note.id)}
                      className="cursor-pointer rounded p-1 text-muted hover:bg-accent-red-subtle hover:text-accent-red"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                {note.kind !== "standalone" && note.text && (
                  <blockquote
                    style={{ borderInlineStartColor: swatch.cssVar }}
                    className="m-0 mb-2 border-s-3 ps-2.5 leading-relaxed text-subtext"
                  >
                    {note.text}
                  </blockquote>
                )}

                {isEditing ? (
                  <div className="space-y-1.5" onClick={(e) => e.stopPropagation()}>
                    <textarea
                      rows={3}
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      className="w-full rounded-lg border border-border bg-surface p-2 text-xs text-text focus:border-primary focus:outline-none"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="cursor-pointer rounded-md px-2 py-1 text-subtext hover:bg-surface"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void saveEdit(note.id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 py-1 font-medium text-background"
                      >
                        <Check size={12} />
                        保存
                      </button>
                    </div>
                  </div>
                ) : (
                  (note.note || note.kind === "standalone") && (
                    <p className="m-0 whitespace-pre-wrap leading-relaxed text-text">
                      {note.note || note.text}
                    </p>
                  )
                )}
              </div>
            );
          })
        )}
      </div>

      <form onSubmit={submitStandalone} className="border-t border-border-variant p-3">
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="记录一条论文阅读笔记或灵感…"
            className="min-w-0 flex-1 resize-none rounded-xl border border-border bg-surface px-3 py-2 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
          />
          <button
            type="submit"
            disabled={!draft.trim() || saving}
            className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-primary px-3 text-xs font-medium text-background disabled:opacity-40"
          >
            <Plus size={14} />
            保存
          </button>
        </div>
      </form>
    </div>
  );
}

export function PaperDiscussionPanel({
  apiBase,
  paperId,
  paperHint,
}: {
  apiBase: string;
  paperId: string;
  paperHint: PaperHintPayload;
}) {
  const [comments, setComments] = useState<LiteratureComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [content, setContent] = useState("");
  const [replyTo, setReplyTo] = useState<LiteratureComment | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      setComments(await listPaperComments(apiBase, paperId));
    } catch {
      setComments([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [apiBase, paperId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!content.trim() || submitting) return;
    setSubmitting(true);
    try {
      await createPaperComment(apiBase, {
        paperId,
        content: content.trim(),
        parentId: replyTo?.id,
        hint: paperHint,
      });
      setContent("");
      setReplyTo(null);
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
        {loading ? (
          <p className="text-center text-xs text-muted">正在加载讨论…</p>
        ) : comments.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted">
            <MessageSquare size={22} className="mx-auto mb-2 opacity-60" />
            还没有讨论，来发表第一条学术点评吧。
          </div>
        ) : (
          comments.map((comment) => (
            <div key={comment.id} className="rounded-xl border border-border-variant bg-background p-3 text-xs">
              <div className="flex items-center justify-between text-muted">
                <strong className="font-semibold text-text">{comment.author.name}</strong>
                <span>{new Date(comment.createdAt).toLocaleDateString("zh-CN")}</span>
              </div>
              <p className="mt-1.5 mb-0 whitespace-pre-wrap leading-relaxed text-text">
                {comment.content}
              </p>
              <button
                type="button"
                onClick={() => setReplyTo(comment)}
                className="mt-1.5 cursor-pointer text-xs text-primary hover:underline"
              >
                回复
              </button>
              {comment.replies && comment.replies.length > 0 && (
                <div className="mt-2.5 space-y-2 border-s-2 border-border-variant ps-3">
                  {comment.replies.map((reply) => (
                    <div key={reply.id}>
                      <div className="flex items-center justify-between text-muted">
                        <strong className="font-medium text-text">{reply.author.name}</strong>
                        <span>{new Date(reply.createdAt).toLocaleDateString("zh-CN")}</span>
                      </div>
                      <p className="mt-1 mb-0 whitespace-pre-wrap text-subtext">{reply.content}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <form onSubmit={submit} className="border-t border-border-variant p-3">
        {replyTo && (
          <div className="mb-1.5 flex items-center justify-between rounded-lg bg-surface px-2.5 py-1 text-xs text-subtext">
            <span>回复 {replyTo.author.name}</span>
            <button type="button" onClick={() => setReplyTo(null)} className="cursor-pointer text-muted">
              <X size={12} />
            </button>
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="分享你的阅读见解、复现经验或审稿观点…"
            className="min-w-0 flex-1 resize-none rounded-xl border border-border bg-surface px-3 py-2 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
          />
          <button
            type="submit"
            disabled={!content.trim() || submitting}
            className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-primary text-background disabled:opacity-40"
          >
            <Send size={14} />
          </button>
        </div>
      </form>
    </div>
  );
}

export function SimilarPapersPanel({
  apiBase,
  paper,
}: {
  apiBase: string;
  paper: LiteraturePaper;
}) {
  const [items, setItems] = useState<LiteraturePaper[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const topic = paper.categories[0] || paper.title.split(/\s+/).slice(0, 3).join(" ");
    listLiteraturePapers(apiBase, { topic, limit: 8 }, controller.signal)
      .then((res) => {
        setItems(res.papers.filter((p) => p.id !== paper.id).slice(0, 6));
      })
      .catch(() => setItems([]))
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [apiBase, paper.id, paper.categories, paper.title]);

  return (
    <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3.5">
      {loading ? (
        <p className="text-center text-xs text-muted">正在查找相关论文…</p>
      ) : items.length === 0 ? (
        <div className="py-10 text-center text-xs text-muted">
          <BookMarked size={22} className="mx-auto mb-2 opacity-60" />
          暂无相似精读论文推荐。
        </div>
      ) : (
        items.map((item) => (
          <Link
            key={item.id}
            to="/literature/$paperId"
            params={{ paperId: item.id }}
            className="block rounded-xl border border-border-variant bg-background p-3 no-underline transition-colors hover:border-primary hover:bg-surface/60"
          >
            <div className="flex items-center gap-1.5 text-xs text-muted">
              {item.blog && (
                <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
                  深度解读
                </span>
              )}
              <span className="truncate">{item.categories.slice(0, 2).join(" · ")}</span>
            </div>
            <h3 className="mt-1 mb-0 line-clamp-2 text-xs font-semibold leading-snug text-text">
              {item.title}
            </h3>
            <p className="mt-1 mb-0 truncate text-xs text-subtext">
              {item.authors.slice(0, 3).map((a) => a.name).join("、")}
            </p>
          </Link>
        ))
      )}
    </div>
  );
}
