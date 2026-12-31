import {
  ChevronDown,
  MessageSquare,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { m } from "../../paraglide/messages.js";
import { useEffect, useRef, useState } from "react";
import {
  DANMAKU_CATEGORIES,
  DANMAKU_CATEGORY_META,
  DANMAKU_OPACITY_MAX,
  DANMAKU_OPACITY_MIN,
  DANMAKU_PERSONA_META,
  DANMAKU_SPEED_MAX,
  DANMAKU_SPEED_MIN,
  formatDanmakuSpeedLabel,
} from "./danmakuSchema";
import type {
  DanmakuDensity,
  DanmakuDisplayArea,
  DanmakuDisplayMode,
  DanmakuFontSize,
  DanmakuPersonaFilter,
  DanmakuPreferences,
  PaperDanmakuCategory,
  PaperDanmakuItem,
} from "./types";

export interface DanmakuControlPopoverProps {
  preferences: DanmakuPreferences;
  paused: boolean;
  status: "ready" | "pending" | "unavailable";
  canGenerate: boolean;
  isGenerating: boolean;
  totalDanmakuCount: number;
  anchorLabel: string;
  anchorItems: PaperDanmakuItem[];
  onChangePreferences: (next: Partial<DanmakuPreferences>) => void;
  onResetPreferences: () => void;
  onTogglePaused: () => void;
  onReplayAnchor: () => void;
  onRequestGenerate: () => void;
  onAskAI: (item: PaperDanmakuItem) => void;
}

const PERSONA_OPTIONS: Array<{ value: DanmakuPersonaFilter; label: string }> = [
  { value: "all", get label() { return m.dmk_all_personas(); } },
  { value: "mentor", label: DANMAKU_PERSONA_META.mentor.label },
  { value: "reviewer", label: DANMAKU_PERSONA_META.reviewer.label },
  { value: "concise", label: DANMAKU_PERSONA_META.concise.label },
];

const MODE_OPTIONS: Array<{ value: DanmakuDisplayMode; label: string }> = [
  { value: "marquee", get label() { return m.dmk_mode_marquee(); } },
  { value: "bubble", get label() { return m.dmk_mode_bubble(); } },
];

const DENSITY_OPTIONS: Array<{ value: DanmakuDensity; label: string }> = [
  { value: "gentle", get label() { return m.dmk_density_gentle(); } },
  { value: "normal", get label() { return m.dmk_density_normal(); } },
  { value: "dense", get label() { return m.dmk_density_dense(); } },
];

const FONT_OPTIONS: Array<{ value: DanmakuFontSize; label: string }> = [
  { value: "sm", get label() { return m.dmk_size_sm(); } },
  { value: "md", get label() { return m.dmk_size_md(); } },
  { value: "lg", get label() { return m.dmk_size_lg(); } },
];

const AREA_OPTIONS: Array<{ value: DanmakuDisplayArea; label: string }> = [
  { value: "top", get label() { return m.dmk_area_top(); } },
  { value: "half", get label() { return m.dmk_area_half(); } },
  { value: "full", get label() { return m.dmk_area_full(); } },
];

export default function DanmakuControlPopover({
  preferences,
  paused,
  status,
  canGenerate,
  isGenerating,
  totalDanmakuCount,
  anchorLabel,
  anchorItems,
  onChangePreferences,
  onResetPreferences,
  onTogglePaused,
  onReplayAnchor,
  onRequestGenerate,
  onAskAI,
}: DanmakuControlPopoverProps) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapperRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggleCategory = (cat: PaperDanmakuCategory) => {
    const hidden = preferences.hiddenCategories.includes(cat);
    onChangePreferences({
      hiddenCategories: hidden
        ? preferences.hiddenCategories.filter((c) => c !== cat)
        : [...preferences.hiddenCategories, cat],
    });
  };

  return (
    <div ref={wrapperRef} className="relative inline-flex items-center">
      <div className="inline-flex overflow-hidden rounded-lg border border-border bg-background">
        <button
          type="button"
          onClick={() => onChangePreferences({ enabled: !preferences.enabled })}
          aria-pressed={preferences.enabled}
          className={`inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium transition-colors ${
            preferences.enabled
              ? "bg-primary-subtle text-primary"
              : "text-subtext hover:bg-surface hover:text-text"
          }`}
        >
          <MessageSquare size={13} />
          <span>{m.dmk_btn_label()}</span>
          {preferences.enabled && anchorItems.length > 0 && (
            <span className="rounded-full bg-primary px-1.5 text-xs tabular-nums text-background">
              {anchorItems.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-label={m.dmk_settings_aria()}
          aria-expanded={open}
          className="inline-flex cursor-pointer items-center gap-0.5 border-s border-border px-2 py-1.5 text-xs text-subtext hover:bg-surface hover:text-text"
        >
          <SlidersHorizontal size={12} />
          <ChevronDown size={11} />
        </button>
      </div>

      {open && (
        <div className="absolute top-full right-0 z-50 mt-2 w-80 max-w-screen rounded-2xl border border-border bg-background p-4 shadow-dropdown">
          <div className="flex items-center justify-between border-b border-border-variant pb-2.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-text">
              <Sparkles size={14} className="text-primary" />
              {m.dmk_title()}
              {totalDanmakuCount > 0 && (
                <span className="text-xs font-normal text-muted">({totalDanmakuCount})</span>
              )}
            </div>
            <div className="flex items-center gap-1">
              {preferences.enabled && (
                <>
                  <button
                    type="button"
                    onClick={onTogglePaused}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-subtext hover:bg-surface hover:text-text"
                  >
                    {paused ? <Play size={12} /> : <Pause size={12} />}
                    {paused ? m.dmk_resume() : m.dmk_pause()}
                  </button>
                  <button
                    type="button"
                    onClick={onReplayAnchor}
                    title={m.dmk_replay_tip()}
                    className="inline-flex cursor-pointer items-center rounded-md p-1 text-subtext hover:bg-surface hover:text-text"
                  >
                    <RotateCcw size={12} />
                  </button>
                </>
              )}
            </div>
          </div>

          {status !== "ready" && (
            <div className="mt-3 rounded-xl border border-border-variant bg-surface p-3 text-xs text-subtext">
              {status === "pending" || isGenerating ? (
                <p className="m-0">{m.dmk_pending()}</p>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <span>{m.dmk_none()}</span>
                  {canGenerate && (
                    <button
                      type="button"
                      onClick={onRequestGenerate}
                      className="shrink-0 cursor-pointer rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-background"
                    >
                      {m.dmk_generate_now()}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="mt-3 space-y-3 text-xs">
            {/* Mode */}
            <div className="flex items-center justify-between gap-2">
              <span className="text-subtext">{m.dmk_lbl_mode()}</span>
              <div className="inline-flex rounded-lg bg-surface p-0.5">
                {MODE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChangePreferences({ mode: opt.value })}
                    className={`cursor-pointer rounded-md px-2.5 py-1 font-medium ${
                      preferences.mode === opt.value
                        ? "bg-background text-primary shadow-xs"
                        : "text-subtext hover:text-text"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Persona */}
            <div>
              <div className="mb-1.5 text-subtext">{m.dmk_lbl_persona()}</div>
              <div className="grid grid-cols-2 gap-1.5">
                {PERSONA_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChangePreferences({ persona: opt.value })}
                    className={`cursor-pointer rounded-lg border px-2 py-1 text-center font-medium transition-colors ${
                      preferences.persona === opt.value
                        ? "border-primary bg-primary-subtle text-primary"
                        : "border-border-variant text-subtext hover:bg-surface hover:text-text"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Density + Font + Area */}
            <div className="grid grid-cols-3 gap-2">
              <div>
                <div className="mb-1 text-subtext">{m.dmk_lbl_density()}</div>
                <select
                  value={preferences.density}
                  onChange={(e) => onChangePreferences({ density: e.target.value as DanmakuDensity })}
                  className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs text-text"
                >
                  {DENSITY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <div className="mb-1 text-subtext">{m.dmk_lbl_size()}</div>
                <select
                  value={preferences.fontSize}
                  onChange={(e) => onChangePreferences({ fontSize: e.target.value as DanmakuFontSize })}
                  className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs text-text"
                >
                  {FONT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <div className="mb-1 text-subtext">{m.dmk_lbl_area()}</div>
                <select
                  value={preferences.displayArea}
                  onChange={(e) => onChangePreferences({ displayArea: e.target.value as DanmakuDisplayArea })}
                  className="w-full rounded-lg border border-border bg-surface px-2 py-1 text-xs text-text"
                >
                  {AREA_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Speed & Opacity sliders */}
            <div className="space-y-2">
              <label className="flex items-center justify-between text-subtext">
                <span>{m.dmk_lbl_speed()}</span>
                <span className="tabular-nums text-text">
                  {preferences.speed.toFixed(1)}x · {formatDanmakuSpeedLabel(preferences.speed)}
                </span>
              </label>
              <input
                type="range"
                min={DANMAKU_SPEED_MIN}
                max={DANMAKU_SPEED_MAX}
                step={0.1}
                value={preferences.speed}
                onChange={(e) => onChangePreferences({ speed: Number(e.target.value) })}
                className="w-full accent-primary"
              />
              <label className="flex items-center justify-between text-subtext">
                <span>{m.dmk_lbl_opacity()}</span>
                <span className="tabular-nums text-text">{Math.round(preferences.opacity * 100)}%</span>
              </label>
              <input
                type="range"
                min={DANMAKU_OPACITY_MIN}
                max={DANMAKU_OPACITY_MAX}
                step={0.05}
                value={preferences.opacity}
                onChange={(e) => onChangePreferences({ opacity: Number(e.target.value) })}
                className="w-full accent-primary"
              />
            </div>

            {/* Category filter chips */}
            <div>
              <div className="mb-1.5 text-subtext">{m.dmk_lbl_cats()}</div>
              <div className="flex flex-wrap gap-1.5">
                {DANMAKU_CATEGORIES.map((cat) => {
                  const active = !preferences.hiddenCategories.includes(cat);
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => toggleCategory(cat)}
                      className={`cursor-pointer rounded-full px-2.5 py-0.5 text-xs transition-colors ${
                        active
                          ? "bg-primary-subtle font-medium text-primary"
                          : "bg-surface text-muted line-through"
                      }`}
                    >
                      {DANMAKU_CATEGORY_META[cat].label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Current page/section items quick preview */}
            {anchorItems.length > 0 && (
              <div className="border-t border-border-variant pt-2.5">
                <div className="mb-1.5 flex items-center justify-between text-subtext">
                  <span>{m.dmk_anchor_count({ label: anchorLabel, count: anchorItems.length })}</span>
                  <button
                    type="button"
                    onClick={onResetPreferences}
                    className="cursor-pointer text-primary hover:underline"
                  >
                    {m.dmk_reset()}
                  </button>
                </div>
                <div className="max-h-36 space-y-1.5 overflow-y-auto">
                  {anchorItems.slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onAskAI(item);
                        setOpen(false);
                      }}
                      className="block w-full cursor-pointer rounded-lg bg-surface/70 px-2.5 py-1.5 text-start text-xs leading-snug text-text hover:bg-surface"
                    >
                      {item.text}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
