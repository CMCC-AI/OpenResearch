import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import {
  fmtBytes,
  moveDataDir,
  validateDataDir,
  type DataDirSettings,
  type DataDirValidation,
} from "../../api";
import { appBasePath } from "../../appBasePath";
import { onDataDirMove } from "../../events";
import { ltr } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { useOptionalAuthSession } from "../../product/AuthSession";
import { isCloudWorkspace } from "../../product/CloudWorkspace";
import { getDataDirQuery } from "../../queries/settings";
import { storageMode, type StoragePolicy } from "../../storagePolicy";
import { ProgressBar } from "../ProgressBar";
import { Button, LoadingRow, Spinner } from "../ui";
import {
  FORM_CLASS_NAME,
  KV_CLASS_NAME,
  SETTINGS_CARD_CLASS_NAME,
  SETTINGS_NOTE_CLASS_NAME,
} from "./shared";

const DATA_DIR_SOURCE_LABEL: Record<DataDirSettings["source"], () => string> = {
  env: m.storage_source_env,
  config: m.storage_source_saved,
  xdg: m.storage_source_xdg,
  default: m.storage_source_default,
};

const MOVE_PHASE_LABELS: Record<string, () => string> = {
  preparing: m.storage_preparing,
  copying: m.storage_copying,
  verifying: m.storage_verifying,
  finalizing: m.storage_finalizing,
};
const movePhaseLabel = (phase: string) => MOVE_PHASE_LABELS[phase]?.() ?? phase;

type MoveState =
  | { kind: "idle" }
  | { kind: "moving"; phase: string; copied: number; total: number }
  | { kind: "done"; oldPathLeft?: string }
  | { kind: "error"; message: string };

export function StorageTab() {
  const session = useOptionalAuthSession();
  const mode = storageMode(session?.storage, !!appBasePath || isCloudWorkspace(), session?.loading ?? false);
  if (mode === "loading") return <LoadingRow><Spinner /> {m.settings_page_loading()}</LoadingRow>;
  if (mode === "managed") return <ManagedStorageTab accountUrl={session?.accountUrl ?? ""} userId={session?.user?.id ?? ""} canInspect={session?.storage?.canInspect === true} />;
  return <LocalStorageTab />;
}

function ManagedStorageTab({ accountUrl, userId, canInspect }: { accountUrl: string; userId: string; canInspect: boolean }) {
  const query = useQuery({
    queryKey: ["managedStorage", accountUrl, userId],
    enabled: canInspect && !!accountUrl && !!userId,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }): Promise<StoragePolicy> => {
      const response = await fetch(`${accountUrl}/api/platform/storage`, { credentials: "include", cache: "no-store", signal });
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) throw new Error(m.storage_managed_unavailable());
      const data = await response.json() as StoragePolicy;
      if (!data.managed || !data.canInspect || typeof data.current !== "string") throw new Error(m.storage_managed_unavailable());
      return data;
    },
  });
  return <>
    <h2>{m.settings_page_storage()}</h2>
    <div className={SETTINGS_CARD_CLASS_NAME}>
      <h3>{m.storage_managed_title()}</h3>
      <p className="text-sm leading-relaxed text-subtext">{m.storage_managed_description()}</p>
      {canInspect && <>
        <p className="text-sm text-subtext">{m.storage_managed_admin_note()}</p>
        {query.isPending ? <LoadingRow><Spinner /> {m.settings_page_loading()}</LoadingRow> : query.isError ? <p role="alert" className="text-sm text-subtext">{m.storage_managed_unavailable()}</p> : query.data?.current ? <div className={KV_CLASS_NAME}><span className="k">{m.settings_page_current()}</span><span className="v break-all">{query.data.current}</span></div> : null}
        <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()} className="mt-3 inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm"><RefreshCw size={14} />{m.settings_page_refresh()}</button>
      </>}
    </div>
  </>;
}

function LocalStorageTab() {
  const settingsOptions = getDataDirQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const loadError = settings ? null : settingsQuery.error?.message ?? null;
  const [path, setPath] = useState("");
  const [checking, setChecking] = useState(false);
  const [validation, setValidation] = useState<DataDirValidation | null>(null);
  const [move, setMove] = useState<MoveState>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) setPath((current) => current || settings.current);
  }, [settings]);

  // Subscribe to move progress streamed over the shared SSE.
  useEffect(() => {
    return onDataDirMove((ev) => {
      if (ev.type === "progress") {
        // The "preparing" tick reports total 0 (sized after the checkpoint);
        // keep the last known non-zero total so the bar doesn't flicker to 0.
        setMove((m) => {
          const prevTotal = m.kind === "moving" ? m.total : 0;
          return {
            kind: "moving",
            phase: ev.phase,
            copied: ev.copiedBytes,
            total: ev.totalBytes || prevTotal,
          };
        });
      } else if (ev.type === "done") {
        setMove({ kind: "done", oldPathLeft: ev.oldPathLeft });
        setValidation(null);
        // The acknowledged snapshot seeds the new path.
        setPath("");
      } else if (ev.type === "error") {
        setMove({ kind: "error", message: ev.error });
      }
    });
  }, []);

  const envForced = settings?.source === "env";
  const trimmed = path.trim();
  const unchanged = settings !== null && trimmed === settings.current;

  async function check() {
    if (checking || !trimmed) return;
    setChecking(true);
    setError(null);
    setValidation(null);
    try {
      setValidation(await validateDataDir(trimmed));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }

  async function startMove(e: React.FormEvent) {
    e.preventDefault();
    if (move.kind === "moving" || !trimmed || unchanged) return;
    setError(null);
    // Confirm — this relocates all projects' data. Same-disk moves are atomic;
    // cross-disk moves copy and leave the old folder for you to remove.
    if (
      !window.confirm(m.storage_move_confirm({ path: ltr(trimmed) }))
    )
      return;
    setMove({ kind: "moving", phase: "preparing", copied: 0, total: validation?.treeBytes ?? 0 });
    try {
      await moveDataDir(trimmed);
      // 202 accepted — progress/done arrive over SSE. Nothing else to do here.
    } catch (err) {
      // 409 in-flight guard or a validation error surfaces here.
      setMove({ kind: "idle" });
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <h2>{m.settings_page_storage()}</h2>
      <p className="settings-sub mt-0 mx-0 mb-4.5 text-sm leading-relaxed text-subtext">
        {m.settings_storage_description()}
      </p>
      {loadError ? (
        <div className={SETTINGS_CARD_CLASS_NAME}>
          <div className="error">{loadError}</div>
        </div>
      ) : !settings ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_loading()}
        </LoadingRow>
      ) : (
        <div className={SETTINGS_CARD_CLASS_NAME}>
          <div className="settings-card-head mb-3">
            <h3>{m.settings_page_data_directory()}</h3>
          </div>
          <div className={KV_CLASS_NAME}>
            <span className="k">{m.settings_page_current()}</span>
            <span className="v">{settings.current}</span>
            <span className="k">{m.settings_page_source()}</span>
            <span className="v">{DATA_DIR_SOURCE_LABEL[settings.source]()}</span>
          </div>

          {!envForced && (
            <form className={FORM_CLASS_NAME} onSubmit={startMove}>
              <label>
                {m.settings_page_new_location()}
                <input
                  className="text-sm"
                  type="text"
                  value={path}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setValidation(null);
                  }}
                  placeholder="/absolute/path/to/openresearch"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={move.kind === "moving"}
                />
              </label>

              {validation && !validation.error && validation.ok && (
                <p className={SETTINGS_NOTE_CLASS_NAME}>
                  {m.settings_page_ready_to_move()} {fmtBytes(validation.treeBytes ?? 0)}
                  {validation.freeBytes != null && ` — ${m.storage_free_at_target({ size: ltr(fmtBytes(validation.freeBytes)) })}`}
                  {validation.sameFilesystem ? m.storage_same_disk() : ""}.
                </p>
              )}
              {validation && validation.ok === false && validation.error && (
                <div className="error">{validation.error}</div>
              )}
              {error && <div className="error">{error}</div>}

              {move.kind === "moving" && (
                <ProgressBar
                  value={move.copied}
                  max={move.total}
                  label={movePhaseLabel(move.phase)}
                  caption={
                    move.total > 0 ? (
                      <span className="text-sm">
                        {fmtBytes(move.copied)} / {fmtBytes(move.total)}
                      </span>
                    ) : undefined
                  }
                />
              )}
              {move.kind === "done" && (
                <p className={SETTINGS_NOTE_CLASS_NAME}>
                  {m.settings_page_moved_orx_is_now_using_the_new_location()}
                  {move.oldPathLeft && (
                    <>
                      {" "}
                      {m.settings_old_copy_left({ path: ltr(move.oldPathLeft) })}
                    </>
                  )}
                </p>
              )}
              {move.kind === "error" && <div className="error">{m.settings_page_move_failed()} {move.message}</div>}

              <div className="actions">
                <Button
                  type="button"

                  onClick={check}
                  disabled={checking || !trimmed || unchanged || move.kind === "moving"}
                >
                  {checking ? m.common_checking() : m.settings_check()}
                </Button>
                <Button variant="primary"
                  type="submit"

                  disabled={!trimmed || unchanged || move.kind === "moving"}
                >
                  {move.kind === "moving" ? m.storage_moving() : m.storage_move_here()}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </>
  );
}
