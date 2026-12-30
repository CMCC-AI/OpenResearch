import { BookmarkPlus, MessageSquare, Pause, Play, Sparkles, X } from "lucide-react";
import { m } from "../../paraglide/messages.js";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { DANMAKU_CATEGORY_META, DANMAKU_PERSONA_META } from "./danmakuSchema";
import type {
  DanmakuDensity,
  DanmakuDisplayArea,
  DanmakuDisplayMode,
  DanmakuFontSize,
  DanmakuPreferences,
  PaperDanmakuItem,
} from "./types";

interface PaperDanmakuOverlayProps {
  paperId: string;
  anchorKey: string;
  items: PaperDanmakuItem[];
  preferences: DanmakuPreferences;
  paused: boolean;
  isSelectingText: boolean;
  replayNonce: number;
  onTogglePause: () => void;
  onSwitchMode: (mode: DanmakuDisplayMode) => void;
  onAskAI: (item: PaperDanmakuItem) => void;
  onSaveNote?: (item: PaperDanmakuItem) => void;
}

interface ActiveMarqueeEntry {
  instanceId: string;
  item: PaperDanmakuItem;
  laneTopPx: number;
  durationSec: number;
}

interface ActiveBubbleEntry {
  instanceId: string;
  item: PaperDanmakuItem;
}

const FONT_CLASS: Record<DanmakuFontSize, { text: string; laneStep: number; px: number }> = {
  sm: { text: "text-xs", laneStep: 34, px: 12 },
  md: { text: "text-sm", laneStep: 40, px: 14 },
  lg: { text: "text-base", laneStep: 46, px: 16 },
};

const BASE_CADENCE_MS: Record<DanmakuDensity, number> = {
  gentle: 3800,
  normal: 2300,
  dense: 1300,
};

function computeLayout(stageHeight: number, area: DanmakuDisplayArea, fontSize: DanmakuFontSize, density: DanmakuDensity) {
  const font = FONT_CLASS[fontSize];
  const areaHeight =
    area === "full"
      ? Math.max(300, Math.floor(stageHeight * 0.8))
      : area === "half"
        ? Math.max(200, Math.floor(stageHeight * 0.5))
        : Math.max(110, Math.floor(stageHeight * 0.28));
  const rawLanes = Math.max(2, Math.floor(areaHeight / font.laneStep));
  const laneCount =
    area === "full"
      ? Math.min(11, Math.max(5, rawLanes))
      : area === "half"
        ? Math.min(7, Math.max(3, rawLanes))
        : Math.min(4, Math.max(2, rawLanes));
  const maxBubbles = density === "dense" ? (area === "full" ? 5 : 4) : density === "normal" ? 3 : 2;
  return { font, laneCount, maxBubbles };
}

export default function PaperDanmakuOverlay({
  paperId,
  anchorKey,
  items,
  preferences,
  paused,
  isSelectingText,
  replayNonce,
  onTogglePause,
  onSwitchMode,
  onAskAI,
  onSaveNote,
}: PaperDanmakuOverlayProps) {
  const scopeKey = `${paperId}::${anchorKey}::${preferences.mode}::${replayNonce}`;
  const stageRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef(0);
  const laneFreeRef = useRef<Map<number, number>>(new Map());
  const latestPrefsRef = useRef(preferences);
  latestPrefsRef.current = preferences;
  const stageSizeRef = useRef({ width: 920, height: 680 });
  const [stageWidth, setStageWidth] = useState(920);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [marqueeEntries, setMarqueeEntries] = useState<ActiveMarqueeEntry[]>([]);
  const [bubbleEntries, setBubbleEntries] = useState<ActiveBubbleEntry[]>([]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const w = Math.round(el.clientWidth);
      const h = Math.round(el.clientHeight);
      if (w > 0 && h > 0) {
        stageSizeRef.current = { width: w, height: h };
        setStageWidth(w);
      }
    };
    sync();
    const obs = new ResizeObserver(sync);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Reset scope state when page/tab/mode/replay changes
  useEffect(() => {
    cursorRef.current = 0;
    laneFreeRef.current.clear();
    setMarqueeEntries([]);
    setBubbleEntries([]);
  }, [scopeKey]);

  useEffect(() => {
    if (!preferences.enabled || paused || isSelectingText || hoveredId !== null || items.length === 0) {
      return;
    }

    let cancelled = false;
    let timer: number | undefined;

    const emitNext = () => {
      if (cancelled) return;
      const prefs = latestPrefsRef.current;
      const idx = cursorRef.current;
      if (idx >= items.length) {
        if (!prefs.loop) return;
        cursorRef.current = 0;
      }
      const currentIdx = cursorRef.current;
      const item = items[currentIdx % items.length];
      cursorRef.current = currentIdx + 1;
      const instanceId = `${item.id}-${Date.now()}-${currentIdx}`;
      const { width, height } = stageSizeRef.current;
      const { font, laneCount, maxBubbles } = computeLayout(height, prefs.displayArea, prefs.fontSize, prefs.density);

      if (prefs.mode === "marquee") {
        const now = Date.now();
        let chosenLane = currentIdx % laneCount;
        let earliest = Number.POSITIVE_INFINITY;
        for (let o = 0; o < laneCount; o++) {
          const lane = (chosenLane + o) % laneCount;
          const freeAt = laneFreeRef.current.get(lane) ?? 0;
          if (freeAt <= now) {
            chosenLane = lane;
            break;
          }
          if (freeAt < earliest) {
            earliest = freeAt;
            chosenLane = lane;
          }
        }
        const approxPx = Math.max(180, item.text.length * font.px * 1.05 + 88);
        const speedPxPerSec = 92 * prefs.speed;
        const durationSec = Math.max(6, Math.min(26, (width + approxPx + 80) / speedPxPerSec));
        const laneClearMs = Math.round(((approxPx + 96) / speedPxPerSec) * 1000);
        laneFreeRef.current.set(chosenLane, now + laneClearMs);

        setMarqueeEntries((prev) => [
          ...prev.slice(-24),
          { instanceId, item, laneTopPx: 14 + chosenLane * font.laneStep, durationSec },
        ]);
      } else {
        setBubbleEntries((prev) => {
          const deduped = prev.filter((e) => e.item.id !== item.id);
          return [...deduped.slice(-(maxBubbles - 1)), { instanceId, item }];
        });
      }

      const cadence = Math.round(BASE_CADENCE_MS[prefs.density] / Math.max(0.5, prefs.speed));
      timer = window.setTimeout(emitNext, cadence);
    };

    timer = window.setTimeout(emitNext, 450);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [scopeKey, items, preferences.enabled, preferences.loop, paused, isSelectingText, hoveredId]);

  const personaAccent = useMemo(
    () => ({
      mentor: "border-accent-blue-border bg-background/92 text-text",
      reviewer: "border-accent-amber bg-background/92 text-text",
      concise: "border-border bg-background/92 text-text",
    }),
    [],
  );

  if (!preferences.enabled || items.length === 0) return null;
  const fontMeta = FONT_CLASS[preferences.fontSize];

  return (
    <div
      ref={stageRef}
      style={{ "--lit-stage-width": `${stageWidth}px` } as CSSProperties}
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      {/* Marquee pills */}
      {preferences.mode === "marquee" &&
        marqueeEntries.map((entry) => (
          <button
            key={entry.instanceId}
            type="button"
            data-paused={paused || isSelectingText ? "true" : "false"}
            onMouseEnter={() => setHoveredId(entry.instanceId)}
            onMouseLeave={() => setHoveredId((prev) => (prev === entry.instanceId ? null : prev))}
            onAnimationEnd={() =>
              setMarqueeEntries((prev) => prev.filter((e) => e.instanceId !== entry.instanceId))
            }
            onClick={() => onAskAI(entry.item)}
            style={{
              top: `${entry.laneTopPx}px`,
              left: "100%",
              opacity: preferences.opacity,
              animationDuration: `${entry.durationSec}s`,
            }}
            title={m.dmk_ask_tip()}
            className={`lit-danmaku-marquee pointer-events-auto absolute inline-flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 shadow-control backdrop-blur-xs transition-shadow hover:shadow-floating ${fontMeta.text} ${personaAccent[entry.item.persona]}`}
          >
            <span className="rounded-full bg-primary-subtle px-1.5 py-0.5 text-xs font-medium text-primary">
              {DANMAKU_PERSONA_META[entry.item.persona].shortLabel} · {DANMAKU_CATEGORY_META[entry.item.category].label}
            </span>
            <span>{entry.item.text}</span>
          </button>
        ))}

      {/* Bubble mode cards */}
      {preferences.mode === "bubble" && bubbleEntries.length > 0 && (
        <div
          style={{ opacity: preferences.opacity }}
          className="pointer-events-auto absolute top-4 right-4 flex w-80 max-w-full flex-col gap-2.5"
        >
          {bubbleEntries.map((entry) => (
            <div
              key={entry.instanceId}
              className={`rounded-xl border p-3 shadow-floating backdrop-blur-sm ${personaAccent[entry.item.persona]}`}
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="rounded-md bg-primary-subtle px-1.5 py-0.5 text-xs font-medium text-primary">
                  {DANMAKU_PERSONA_META[entry.item.persona].label} · {DANMAKU_CATEGORY_META[entry.item.category].label}
                </span>
                <button
                  type="button"
                  aria-label={m.dmk_close_aria()}
                  onClick={() =>
                    setBubbleEntries((prev) => prev.filter((e) => e.instanceId !== entry.instanceId))
                  }
                  className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted hover:bg-surface hover:text-text"
                >
                  <X size={12} />
                </button>
              </div>
              <p className={`m-0 leading-relaxed text-text ${fontMeta.text}`}>{entry.item.text}</p>
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onAskAI(entry.item)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-primary-subtle px-2 py-1 text-xs font-medium text-primary hover:opacity-90"
                >
                  <Sparkles size={12} />
                  {m.dmk_ask_ai()}
                </button>
                {onSaveNote && (
                  <button
                    type="button"
                    onClick={() => onSaveNote(entry.item)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border-variant px-2 py-1 text-xs text-subtext hover:bg-surface hover:text-text"
                  >
                    <BookmarkPlus size={12} />
                    {m.dmk_save_note()}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Subtle corner quick control */}
      <div className="pointer-events-auto absolute right-4 bottom-4 flex items-center gap-1 rounded-full border border-border-variant bg-background/90 px-2 py-1 text-xs text-subtext shadow-control backdrop-blur-xs">
        <button
          type="button"
          onClick={onTogglePause}
          className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 hover:bg-surface hover:text-text"
        >
          {paused ? <Play size={12} /> : <Pause size={12} />}
          {paused ? m.dmk_resume() : m.dmk_pause()}
        </button>
        <span className="h-3 w-px bg-border-variant" />
        <button
          type="button"
          onClick={() => onSwitchMode(preferences.mode === "marquee" ? "bubble" : "marquee")}
          className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 hover:bg-surface hover:text-text"
        >
          <MessageSquare size={12} />
          {preferences.mode === "marquee" ? m.dmk_to_bubble() : m.dmk_to_marquee()}
        </button>
      </div>
    </div>
  );
}
