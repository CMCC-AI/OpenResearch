import { Monitor, Moon, Sun } from "lucide-react";
import { useChatWidth, type ChatWidth } from "../../chatWidth";
import { setLocale, useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { isLocale, type Locale } from "../../paraglide/runtime.js";
import { useThemePreference, type ThemePreference } from "../../theme";
import { OptionPicker } from "../ModelPicker";
import {
  PROJECT_DEFAULT_ROW_CLASS_NAME,
  SEGMENT_BUTTON_CLASS_NAME,
  SETTINGS_CARD_CLASS_NAME,
} from "./shared";

const THEME_OPTIONS: {
  value: ThemePreference;
  label: () => string;
  icon: typeof Monitor;
}[] = [
    { value: "system", label: m.settings_theme_system, icon: Monitor },
    { value: "light", label: m.settings_theme_light, icon: Sun },
    { value: "dark", label: m.settings_theme_dark, icon: Moon },
  ];

const CHAT_WIDTH_OPTIONS: { value: ChatWidth; label: () => string }[] = [
  { value: "balanced", label: m.settings_chat_width_balanced },
  { value: "wide", label: m.settings_chat_width_wide },
  { value: "full", label: m.settings_chat_width_full },
];

const LOCALE_CHOICES: { id: Locale; label: string }[] = [
  { id: "en", label: "English" },
  { id: "zh-CN", label: "简体中文" },
  { id: "fa", label: "فارسی" },
  { id: "ar", label: "العربية" },
  { id: "es", label: "Español" },
  { id: "hi", label: "हिन्दी" },
  { id: "ko", label: "한국어" },
  { id: "ja", label: "日本語" },
  { id: "pl", label: "Polski" },
];

export function AppearanceTab() {
  const locale = useLocale();
  const [preference, setPreference] = useThemePreference();
  const [chatWidth, setChatWidth] = useChatWidth();

  // Arrow keys move selection relative to the focused radio, with focus
  // following the new choice (WAI-ARIA radio pattern).
  const onKeyDown = (e: React.KeyboardEvent) => {
    const dir =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!dir) return;
    e.preventDefault();
    const radios = [
      ...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ];
    const from = radios.findIndex((r) => r === document.activeElement);
    const anchor =
      from === -1 ? THEME_OPTIONS.findIndex((o) => o.value === preference) : from;
    const next = (anchor + dir + THEME_OPTIONS.length) % THEME_OPTIONS.length;
    setPreference(THEME_OPTIONS[next].value);
    radios[next]?.focus();
  };

  return (
    <>
      <h2>{m.settings_appearance_heading()}</h2>
      <div className={`${SETTINGS_CARD_CLASS_NAME} mt-3`}>
        <div className={`${PROJECT_DEFAULT_ROW_CLASS_NAME} pb-3.5`}>
          <div className="project-default-title text-base font-medium">{m.settings_theme_heading()}</div>
          <div
            className="theme-segmented inline-flex flex-none gap-0.5 p-0.5 border border-border rounded-md bg-surface"
            role="radiogroup"
            aria-label={m.settings_theme_heading()}
            onKeyDown={onKeyDown}
          >
            {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={preference === value}
                tabIndex={preference === value ? 0 : -1}
                className={`${SEGMENT_BUTTON_CLASS_NAME} ${preference === value ? "on" : ""}`}
                onClick={() => setPreference(value)}
              >
                <Icon size={14} />
                {label()}
              </button>
            ))}
          </div>
        </div>
        <div className={`${PROJECT_DEFAULT_ROW_CLASS_NAME} flex-wrap gap-y-2 pb-3.5`}>
          <div>
            <div className="project-default-title text-base font-medium">{m.settings_chat_width_heading()}</div>
            <p className="text-sm text-subtext">{m.settings_chat_width_description()}</p>
          </div>
          <div
            className="theme-segmented inline-flex flex-none gap-0.5 p-0.5 border border-border rounded-md bg-surface"
            role="group"
            aria-label={m.settings_chat_width_heading()}
          >
            {CHAT_WIDTH_OPTIONS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={chatWidth === value}
                className={`${SEGMENT_BUTTON_CLASS_NAME} ${chatWidth === value ? "on" : ""}`}
                onClick={() => setChatWidth(value)}
              >
                {label()}
              </button>
            ))}
          </div>
        </div>
        <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
          <div className="project-default-title text-base font-medium">{m.settings_language_heading()}</div>
          <div className="w-52 flex-none">
            <OptionPicker
              choices={LOCALE_CHOICES}
              value={locale}
              variant="field"
              dropDown
              onSelect={(next) => {
                if (isLocale(next)) setLocale(next);
              }}
            />
          </div>
        </div>
      </div>
    </>
  );
}
