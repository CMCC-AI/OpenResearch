import { useVirtualizer, defaultRangeExtractor, elementScroll, measureElement as measureVirtualElement, type Range as VirtualRange } from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { type ChatMessage, type PromptAnswer, type SkillInfo } from "../../api";
import { isTurnStatusPart, streamTailTool } from "../../chatRendering";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { getLocale } from "../../paraglide/runtime.js";
import { LOCAL_PREFIX } from "../../queries/chatState";
import { workspaceKey } from "../../queries/client";
import { type TabOpenIntent } from "../../tabPreview";
import { readTranscriptScroll, rememberTranscriptScroll } from "../../transcriptScrollMemory";
import {
  forkPositions,
  formatTranscriptDateLabel,
  insertTranscriptDateDividers,
  interleaveTranscriptRows,
  type TranscriptGuest,
  type TranscriptTimelineRow,
} from "../../transcriptTree";
import {
  firstPendingPermission,
  Message,
  messageHasVisibleContent,
  startsTurn,
  useTranscriptAnnouncement,
} from "./MessageParts";
import {
  type OpenSubagent,
  type OpenTranscriptFile,
  type OpenTranscriptTarget,
} from "./toolActivity";

/** Memoized transcript: composer keystrokes re-render ChatPanel (draft state
 * lives there), and this boundary keeps them from re-allocating N Message
 * elements and running N memo comparisons. Every prop passed here must stay
 * referentially stable across keystrokes (memoized/useCallback, never inline)
 * or the boundary silently breaks — with that held, typing costs one shallow
 * compare instead of O(messages) work. */
// Only dimensions survive a chat remount, never message bodies or DOM nodes.
const transcriptRowSizes = new Map<string, { size: number; width: number; scope: string; completedAt: ChatMessage["completedAt"] }>();
const TRANSCRIPT_ROW_SIZES_LIMIT = 5_000;
const NO_GUESTS: TranscriptGuest[] = [];

export const Transcript = memo(function Transcript({
  messages,
  speaker,
  guests = NO_GUESTS,
  renderGuest,
  sessionKey,
  scrollRef,
  scrollToEndRef,
  stickToBottom,
  programmaticScroll,
  onPinToBottom,
  allMessages,
  canFork,
  onFork,
  onSelectFork,
  busy,
  onOpenFile,
  onOpenRun,
  onOpenSpawnedSession,
  runExperimentName,
  onOpenExperiment,
  experimentName,
  onRespond,
  onOpenPlan,
  onOpenSubagent,
  recoveringTurnId,
  onRecover,
  skills,
  focusGuest,
}: {
  /** The branch on screen, oldest first. */
  messages: ChatMessage[];
  /** 研究/工作流会话里助手回复的发言人；为空时保持普通匿名对话。 */
  speaker?: string | null;
  /** 其他会话插进本时间线的发言（如研究专家），按 `at` 落在消息之间。必须保持引用稳定。 */
  guests?: TranscriptGuest[];
  /** 渲染一条来宾发言；必须保持引用稳定，否则打字会重渲染整个时间线。 */
  renderGuest?: (guest: TranscriptGuest) => ReactNode;
  sessionKey?: string;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  scrollToEndRef: React.RefObject<(() => void) | null>;
  stickToBottom: React.RefObject<boolean>;
  /** Where the virtualizer last scrolled, so the bottom pin follows only other scrolls. */
  programmaticScroll?: React.RefObject<number | null>;
  onPinToBottom: () => void;
  /** Every branch, for counting the forks of each turn. */
  allMessages: ChatMessage[];
  /** False greys out the edit control (busy turn, harness not ready). */
  canFork: boolean;
  onFork: (messageId: string, text: string) => void;
  onSelectFork: (leafId: string) => void;
  busy: boolean;
  onOpenFile?: OpenTranscriptFile;
  onOpenRun?: OpenTranscriptTarget;
  onOpenSpawnedSession?: (sessionId: string) => void;
  runExperimentName?: (runId: string) => string;
  onOpenExperiment?: OpenTranscriptTarget;
  experimentName?: (experimentId: string) => string;
  onRespond?: (answer: PromptAnswer) => void;
  onOpenPlan?: (plan: string, promptId: string, intent: TabOpenIntent) => void;
  onOpenSubagent?: OpenSubagent;
  recoveringTurnId?: string | null;
  onRecover?: (turnId: string, action: "retry" | "continue") => void;
  skills?: SkillInfo[];
  /** 外部定位一条来宾发言（总览「在对话中查看」）：`visit` 每次请求自增，行就绪后滚到视口中部并短暂闪示。 */
  focusGuest?: { rowId: string; visit: number } | null;
}) {
  useLocale();
  const activePermissionId = firstPendingPermission(messages)?.id ?? null;
  const visibleMessages = useMemo(
    () => messages.filter((message) => messageHasVisibleContent(message, activePermissionId)),
    [messages, activePermissionId],
  );
  // 来宾发言按时间插进消息之间；分支、提示与输出尾巴仍只看本会话的 visibleMessages。
  const isLocalId = useCallback((id: string) => id.startsWith(LOCAL_PREFIX), []);
  const visibleRows = useMemo(() => {
    const interleaved = interleaveTranscriptRows(visibleMessages, guests, isLocalId);
    return insertTranscriptDateDividers(interleaved, { isLocal: isLocalId });
  }, [visibleMessages, guests, isLocalId]);
  const rowIndexOf = useMemo(() => new Map(visibleRows.map((row, index) => [row.id, index])), [visibleRows]);
  // forkPositions indexes only non-local ids, so a local bearer would page as 0/1.
  const positions = useMemo(() => {
    const bearers = visibleMessages.filter(
      (m) => m.role === "user" && !m.id.startsWith(LOCAL_PREFIX),
    );
    return forkPositions(allMessages, messages, bearers, (id) => id.startsWith(LOCAL_PREFIX));
  }, [messages, visibleMessages, allMessages]);
  // ponytail: interacted rows stay mounted for this visit; lift row state if retention becomes costly.
  const retainedRows = useRef(new Set<string>());
  const latestMessages = useRef(visibleMessages);
  latestMessages.current = visibleMessages;
  const measurementScope = JSON.stringify([workspaceKey("transcript")[1], getLocale()]);
  const scrollMemoryKey = sessionKey ? JSON.stringify([measurementScope, sessionKey]) : null;
  const [rememberedScroll] = useState(() => scrollMemoryKey ? readTranscriptScroll(scrollMemoryKey) : undefined);
  const [fullHistory, setFullHistory] = useState(false);
  const getItemKey = useCallback((index: number) => visibleRows[index].id, [visibleRows]);
  const rangeExtractor = useCallback((range: VirtualRange) => {
    if (fullHistory) return visibleRows.map((_, index) => index);
    const indexes = new Set(defaultRangeExtractor(range));
    visibleRows.forEach((row, index) => {
      if (retainedRows.current.has(row.id)) indexes.add(index);
    });
    return [...indexes].sort((a, b) => a - b);
  }, [visibleRows, fullHistory]);
  // Real measurements also seed anchoring; estimates alone do not mark rows measured.
  const [initialMeasurementsCache] = useState(() => visibleMessages.flatMap((message, fallback) => {
    const remembered = transcriptRowSizes.get(message.id);
    if (!remembered || remembered.scope !== measurementScope || remembered.width !== (scrollRef.current?.offsetWidth ?? rememberedScroll?.width)
      || remembered.completedAt !== message.completedAt || (message.role === "assistant" && message.completedAt == null)) return [];
    const { size } = remembered;
    // 记住的行高对应消息在合并后时间线里的位置。
    return [{ key: message.id, index: rowIndexOf.get(message.id) ?? fallback, start: 0, end: size, size, lane: 0 }];
  }));
  const measuredWidths = useRef(new Map<string, number>());
  const virtualizer = useVirtualizer({
    count: visibleRows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: () => 400,
    initialMeasurementsCache,
    measureElement: (element, entry, instance) => {
      const id = element.getAttribute("data-message-id");
      // Entry-less calls can reuse a cached height. Preserve its actual measuring width.
      if (id && (entry || !instance.itemSizeCache.has(id))) measuredWidths.current.set(id, instance.scrollElement?.offsetWidth ?? 0);
      return measureVirtualElement(element, entry, instance);
    },
    overscan: 4,
    initialRect: { width: scrollRef.current?.clientWidth ?? 0, height: scrollRef.current?.clientHeight ?? 0 },
    initialOffset: () => {
      if (rememberedScroll && !rememberedScroll.atBottom) return rememberedScroll.offset;
      const measured = initialMeasurementsCache.reduce((sum, item) => sum + item.size, 0);
      return Math.max(0, measured + (visibleRows.length - initialMeasurementsCache.length) * 400 - (scrollRef.current?.clientHeight ?? 0));
    },
    anchorTo: stickToBottom.current ? "end" : "start",
    followOnAppend: true,
    scrollEndThreshold: 60,
    rangeExtractor,
    scrollToFn: (offset, options, instance) => {
      // virtual-core passes size corrections with the last scroll event's offset; apply them to the live scrollTop so a scroll since isn't undone.
      const element = instance.scrollElement;
      const target = options.adjustments === undefined ? offset : (element?.scrollTop ?? offset) + options.adjustments;
      // A write that leaves scrollTop in place fires no scroll event, and a stale record would claim the user's next one.
      const landing = element ? Math.max(0, Math.min(target, element.scrollHeight - element.clientHeight)) : target;
      if (programmaticScroll) programmaticScroll.current = element && Math.abs(landing - element.scrollTop) < 0.5 ? null : landing;
      elementScroll(target, { behavior: options.behavior }, instance);
    },
  });
  useLayoutEffect(() => {
    const scroll = () => {
      virtualizer.scrollToEnd();
      // Expert activity and confirmation cards follow the virtual message list.
      const element = scrollRef.current;
      if (element) element.scrollTop = element.scrollHeight;
    };
    scrollToEndRef.current = scroll;
    const element = scrollRef.current;
    let position = rememberedScroll ?? { offset: element?.scrollTop ?? 0, atBottom: true, width: element?.offsetWidth };
    if (rememberedScroll && !rememberedScroll.atBottom) {
      stickToBottom.current = false;
      virtualizer.scrollToOffset(rememberedScroll.offset);
    } else onPinToBottom();
    const remember = () => {
      if (element) position = { offset: element.scrollTop, atBottom: element.scrollHeight - element.scrollTop - element.clientHeight < 60, width: element.offsetWidth };
    };
    element?.addEventListener("scroll", remember);
    return () => {
      element?.removeEventListener("scroll", remember);
      if (scrollMemoryKey) rememberTranscriptScroll(scrollMemoryKey, position);
      scrollToEndRef.current = null;
    };
  }, [virtualizer, scrollToEndRef, onPinToBottom, scrollRef, stickToBottom, rememberedScroll, scrollMemoryKey]);
  useLayoutEffect(() => () => {
    const currentMessages = new Map(latestMessages.current.map(message => [message.id, message]));
    for (const [key, size] of virtualizer.itemSizeCache) {
      const id = String(key);
      const previous = transcriptRowSizes.get(id);
      const width = measuredWidths.current.get(id) ?? (previous?.scope === measurementScope ? previous.width : undefined);
      const message = currentMessages.get(id);
      transcriptRowSizes.delete(id);
      // Disclosure state resets on remount; a streaming tail can change while away.
      if (message && !retainedRows.current.has(id) && width && (message.role === "user" || message.completedAt != null)) {
        transcriptRowSizes.set(id, { size, width, scope: measurementScope, completedAt: message.completedAt });
      }
    }
    for (const id of transcriptRowSizes.keys()) {
      if (transcriptRowSizes.size <= TRANSCRIPT_ROW_SIZES_LIMIT) break;
      transcriptRowSizes.delete(id);
    }
  }, [virtualizer, measurementScope]);
  useEffect(() => {
    const retainSelection = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) return;
      const range = selection.getRangeAt(0);
      for (const row of scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []) {
        if (range.intersectsNode(row) && row.dataset.messageId) retainedRows.current.add(row.dataset.messageId);
      }
    };
    document.addEventListener("selectionchange", retainSelection);
    return () => document.removeEventListener("selectionchange", retainSelection);
  }, [scrollRef]);
  // 外部定位来宾发言（总览「在对话中查看」）：解除滚底钉住，滚到视口中部，行本体短暂描边闪示。
  // 滚动放进 rAF：virtualizer 的 scrollToIndex 会同步 flushSync，在 effect 里直接调会触发 React 警告。
  const [flashGuest, setFlashGuest] = useState<string | null>(null);
  const focusVisit = focusGuest?.visit ?? 0;
  const focusRowId = focusGuest?.rowId ?? null;
  const consumedFocusVisitRef = useRef(0);
  useEffect(() => {
    if (!focusRowId || focusVisit === 0 || consumedFocusVisitRef.current === focusVisit) return;
    const index = rowIndexOf.get(focusRowId);
    if (index === undefined) return; // 行还没就绪（消息仍在载入）：rows 变化后 effect 重跑。
    stickToBottom.current = false;
    virtualizer.setOptions({ ...virtualizer.options, anchorTo: "start" });
    const frame = requestAnimationFrame(() => {
      // 真正执行滚动时再记已消费：StrictMode 挂载清理取消未执行的 rAF 后还能重排。
      consumedFocusVisitRef.current = focusVisit;
      virtualizer.scrollToIndex(index, { align: "center" });
      setFlashGuest(focusRowId);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusVisit, focusRowId, rowIndexOf, virtualizer, stickToBottom]);
  useEffect(() => {
    if (!flashGuest) return;
    const timer = window.setTimeout(() => setFlashGuest(null), 1600);
    return () => window.clearTimeout(timer);
  }, [flashGuest]);
  const activeMessage = visibleMessages.at(-1);
  // A later agent turn takes a failed turn's place; shell exchanges and local send errors start none.
  let latestTurnRow = visibleMessages.length - 1;
  while (latestTurnRow > 0 && !startsTurn(visibleMessages[latestTurnRow])) latestTurnRow--;
  const latestTurnId = visibleMessages[latestTurnRow]?.id;
  const transcriptAnnouncement = useTranscriptAnnouncement(messages);
  const pendingTailTool = busy ? streamTailTool(messages) : null;
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">
        <span key={transcriptAnnouncement.sequence}>{transcriptAnnouncement.text}</span>
      </span>
      <button type="button" className="sr-only focus:not-sr-only" aria-pressed={fullHistory} onClick={() => setFullHistory((value) => !value)}>
        {m.chat_show_full_conversation()}
      </button>
      <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => {
        const row: TranscriptTimelineRow<ChatMessage, TranscriptGuest> | undefined = visibleRows[item.index];
        if (!row) return null;
        if (row.kind === "date") {
          return (
            <div
              key={row.id}
              data-index={item.index}
              ref={virtualizer.measureElement}
              role="separator"
              className="absolute left-0 flex w-full items-center gap-3 pb-4"
              style={{ top: item.start }}
            >
              <span className="h-px flex-1 bg-border" aria-hidden="true" />
              <span className="shrink-0 text-xs font-medium text-muted">
                {formatTranscriptDateLabel(row.timestamp, Date.now(), getLocale())}
              </span>
              <span className="h-px flex-1 bg-border" aria-hidden="true" />
            </div>
          );
        }
        const rowEvents = {
          onClickCapture: (event: React.MouseEvent) => {
            if (!(event.target instanceof Element) || !event.target.closest("[data-work-toggle]")) return;
            stickToBottom.current = false;
            virtualizer.setOptions({ ...virtualizer.options, anchorTo: "start" });
          },
          onPointerDownCapture: () => retainedRows.current.add(row.id),
          onFocusCapture: () => retainedRows.current.add(row.id),
        };
        // 来宾发言（其他会话）没有分支与行高记忆，只参与定位、保留和测量。
        if (row.kind === "guest") {
          return (
            <div
              key={row.id}
              data-index={item.index}
              data-transcript-guest={row.id}
              ref={virtualizer.measureElement}
              className={`absolute left-0 w-full pb-4 transition-shadow${row.id === flashGuest ? " rounded-lg ring-2 ring-primary" : ""}`}
              style={{ top: item.start }}
              {...rowEvents}
            >
              {renderGuest ? renderGuest(row.guest) : null}
            </div>
          );
        }
        const m = row.message;
        const turnStatus = m.parts.find(isTurnStatusPart);
        const turnId = turnStatus?.state?.input?.turnId;
        // A session owns one turn slot, so one recovery disables every status
        // card until its durable admission resolves.
        const recoveryDisabled = turnStatus ? busy || recoveringTurnId !== null : false;
        const latest = row.id === latestTurnId;
        return (
          <div
            key={m.id}
            data-index={item.index}
            data-message-id={m.id}
            ref={virtualizer.measureElement}
            className="absolute left-0 w-full pb-4"
            style={{ top: item.start }}
            {...rowEvents}
          >
          <Message
            message={m}
            speaker={speaker}
            forkCount={positions.get(m.id)?.count}
            forkIndex={positions.get(m.id)?.index}
            forkPrevId={positions.get(m.id)?.prevId}
            forkNextId={positions.get(m.id)?.nextId}
            forkDisabled={!canFork}
            branchDisabled={busy}
            onFork={onFork}
            onSelectFork={onSelectFork}
            activePermissionId={activePermissionId}
            pendingTailToolId={pendingTailTool?.messageId === m.id ? pendingTailTool.toolId : null}
            onOpenFile={onOpenFile}
            onOpenRun={onOpenRun}
            onOpenSpawnedSession={onOpenSpawnedSession}
            runExperimentName={runExperimentName}
            onOpenExperiment={onOpenExperiment}
            experimentName={experimentName}
            onRespond={onRespond}
            onOpenPlan={onOpenPlan}
            onOpenSubagent={onOpenSubagent}
            busy={recoveryDisabled}
            recoveringTurnId={turnId === recoveringTurnId ? recoveringTurnId : null}
            onRecover={latest ? onRecover : undefined}
            skills={skills}
            predictTextTail={busy && m === activeMessage && m.role === "assistant"}
          />
          </div>
        );
      })}
      </div>
    </>
  );
});
