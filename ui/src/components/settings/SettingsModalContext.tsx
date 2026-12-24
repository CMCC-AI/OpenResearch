import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type SettingsModalTab =
  | "general"
  | "appearance"
  | "account"
  | "quota"
  | "desktop"
  | "connections"
  | "compute"
  | "integrations"
  | "storage"
  | "about";

export interface OpenSettingsOptions {
  rowId?: string;
  computeView?: "backends" | "instances";
}

interface SettingsModalContextValue {
  open: boolean;
  tab: SettingsModalTab;
  openSettings: (tab?: SettingsModalTab, opts?: OpenSettingsOptions) => void;
  closeSettings: () => void;
}

const SettingsModalContext = createContext<SettingsModalContextValue | null>(null);

const LazySettingsModalDialog = lazy(() =>
  import("./SettingsShell").then((mod) => ({ default: mod.SettingsModalDialog })),
);

const VALID_TABS = new Set<string>([
  "general",
  "appearance",
  "account",
  "quota",
  "desktop",
  "connections",
  "compute",
  "integrations",
  "storage",
  "about",
]);

function isValidTab(value: unknown): value is SettingsModalTab {
  return typeof value === "string" && VALID_TABS.has(value);
}

export function SettingsModalProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<SettingsModalTab>("general");
  const [rowId, setRowId] = useState<string | null>(null);
  const [computeView, setComputeView] = useState<"backends" | "instances">("backends");
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const openSettings = useCallback(
    (nextTab?: SettingsModalTab, opts?: OpenSettingsOptions) => {
      if (typeof document !== "undefined" && !open) {
        returnFocusRef.current = document.activeElement as HTMLElement | null;
      }
      if (nextTab) setTab(nextTab);
      setRowId(opts?.rowId ?? null);
      if (opts?.computeView) setComputeView(opts.computeView);
      setOpen(true);
    },
    [open],
  );

  const closeSettings = useCallback(() => {
    setOpen(false);
    setRowId(null);
    const el = returnFocusRef.current;
    returnFocusRef.current = null;
    if (el && el.isConnected) {
      requestAnimationFrame(() => el.focus());
    }
  }, []);

  // Global shortcut: Cmd+, (macOS) / Ctrl+, (Windows/Linux)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key !== ",") return;
      event.preventDefault();
      if (open) closeSettings();
      else openSettings();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, openSettings, closeSettings]);

  // Native desktop menu bar / system tray trigger
  useEffect(() => {
    const onNativeOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ tab?: unknown }>).detail;
      const requested = isValidTab(detail?.tab) ? detail.tab : undefined;
      openSettings(requested);
    };
    window.addEventListener("orx:open-settings", onNativeOpen);
    return () => window.removeEventListener("orx:open-settings", onNativeOpen);
  }, [openSettings]);

  const value = useMemo(
    () => ({ open, tab, openSettings, closeSettings }),
    [open, tab, openSettings, closeSettings],
  );

  return (
    <SettingsModalContext value={value}>
      {children}
      {open && (
        <Suspense fallback={null}>
          <LazySettingsModalDialog
            tab={tab}
            initialRowId={rowId}
            computeView={computeView}
            onSelectTab={(next) => {
              setTab(next);
              setRowId(null);
            }}
            onComputeViewChange={setComputeView}
            onClose={closeSettings}
          />
        </Suspense>
      )}
    </SettingsModalContext>
  );
}

export function useSettingsModal(): SettingsModalContextValue {
  const ctx = useContext(SettingsModalContext);
  if (!ctx) throw new Error("useSettingsModal must be used inside SettingsModalProvider");
  return ctx;
}

export function useOptionalSettingsModal(): SettingsModalContextValue | null {
  return useContext(SettingsModalContext);
}
