import { useVirtualizer, defaultRangeExtractor, elementScroll, measureElement as measureVirtualElement, type Range as VirtualRange } from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ChatMessage, type PromptAnswer, type SkillInfo } from "../../api";
import { isTurnStatusPart, streamTailTool } from "../../chatRendering";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { getLocale } from "../../paraglide/runtime.js";
import { LOCAL_PREFIX } from "../../queries/chatState";
import { workspaceKey } from "../../queries/client";
import { type TabOpenIntent } from "../../tabPreview";
import { readTranscriptScroll, rememberTranscriptScroll } from "../../transcriptScrollMemory";
import { forkPositions } from "../../transcriptTree";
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

export const Transcript = memo(function Transcript({
  messages,
  speaker,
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
}: {
  /** The branch on screen, oldest first. */
  messages: ChatMessage[];
  /** 研究/工作流会话里助手回复的发言人；为空时保持普通匿名对话。 */
  speaker?: string | null;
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
}) {
  useLocale();
  const activePermissionId = firstPendingPermission(messages)?.id ?? null;
  const visibleMessages = useMemo(
    () => messages.filter((message) => messageHasVisibleContent(message, activePermissionId)),
    [messages, activePermissionId],
  );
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
  const getItemKey = useCallback((index: number) => visibleMessages[index].id, [visibleMessages]);
  const rangeExtractor = useCallback((range: VirtualRange) => {
    if (fullHistory) return visibleMessages.map((_, index) => index);
    const indexes = new Set(defaultRangeExtractor(range));
    visibleMessages.forEach((message, index) => {
      if (retainedRows.current.has(message.id)) indexes.add(index);
    });
    return [...indexes].sort((a, b) => a - b);
  }, [visibleMessages, fullHistory]);
  // Real measurements also seed anchoring; estimates alone do not mark rows measured.
  const [initialMeasurementsCache] = useState(() => visibleMessages.flatMap((message, index) => {
    const remembered = transcriptRowSizes.get(message.id);
    if (!remembered || remembered.scope !== measurementScope || remembered.width !== (scrollRef.current?.offsetWidth ?? rememberedScroll?.width)
      || remembered.completedAt !== message.completedAt || (message.role === "assistant" && message.completedAt == null)) return [];
    const { size } = remembered;
    return [{ key: message.id, index, start: 0, end: size, size, lane: 0 }];
  }));
  const measuredWidths = useRef(new Map<string, number>());
  const virtualizer = useVirtualizer({
    count: visibleMessages.length,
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
      return Math.max(0, measured + (visibleMessages.length - initialMeasurementsCache.length) * 400 - (scrollRef.current?.clientHeight ?? 0));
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
  const activeMessage = visibleMessages.at(-1);
  // A later agent turn takes a failed turn's place; shell exchanges and local send errors start none.
  let latestTurnRow = visibleMessages.length - 1;
  while (latestTurnRow > 0 && !startsTurn(visibleMessages[latestTurnRow])) latestTurnRow--;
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
        const m = visibleMessages[item.index];
        const turnStatus = m.parts.find(isTurnStatusPart);
        const turnId = turnStatus?.state?.input?.turnId;
        // A session owns one turn slot, so one recovery disables every status
        // card until its durable admission resolves.
        const recoveryDisabled = turnStatus ? busy || recoveringTurnId !== null : false;
        const latest = item.index === latestTurnRow;
        return (
          <div
            key={m.id}
            data-index={item.index}
            data-message-id={m.id}
            ref={virtualizer.measureElement}
            className="absolute left-0 w-full pb-4"
            style={{ top: item.start }}
            onClickCapture={(event) => {
              if (!(event.target instanceof Element) || !event.target.closest("[data-work-toggle]")) return;
              stickToBottom.current = false;
              virtualizer.setOptions({ ...virtualizer.options, anchorTo: "start" });
            }}
            onPointerDownCapture={() => retainedRows.current.add(m.id)}
            onFocusCapture={() => retainedRows.current.add(m.id)}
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
