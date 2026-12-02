import { setScopedQueryData } from "../../queries/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { getEnvVarsQuery } from "../../queries/settings";
import { Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { deleteEnvVar, setEnvVar, type EnvVar } from "../../api";
import { m } from "../../paraglide/messages.js";
import { ltr } from "../../i18n";
import {
  Badge,
  Button,
  IconButton,
  Input,
  LoadingRow,
  showAlert,
  Spinner,
} from "../ui";
import { HF_TOKEN_RE, HfHintRow } from "./ComputeCloudSections";
import { SETTINGS_CARD_CLASS_NAME } from "./shared";

// Keys runs typically need (HF_TOKEN is also read by orx itself), always
// shown as rows alongside custom variables.
const RECOMMENDED_ENV_KEYS = ["TINKER_API_KEY", "HF_TOKEN", "WANDB_API_KEY"];

function showEnvError(name: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  showAlert(message.includes(name) ? message : `${name}: ${message}`, "error");
}

/** One variable row. Set: masked value + delete. Unset: inline value input. */
function EnvRow({
  name,
  entry,
  onVars,
}: {
  name: string;
  entry: EnvVar | undefined;
  onVars: (vars: EnvVar[]) => void;
}) {
  const setEnvVarMutation = useMutation({ mutationFn: (args: Parameters<typeof setEnvVar>) => setEnvVar(...args) });
  const deleteEnvVarMutation = useMutation({ mutationFn: deleteEnvVar });

  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!value.trim() || saving) return;
    setSaving(true);
    try {
      onVars(await setEnvVarMutation.mutateAsync([name, value.trim()]));
      setValue("");
    } catch (err) {
      showEnvError(name, err);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (saving) return;
    setSaving(true);
    try {
      onVars(await deleteEnvVarMutation.mutateAsync(name));
    } catch (err) {
      showEnvError(name, err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <tr>
        <td className="font-mono text-sm">{name}</td>
        <td className="text-base text-subtext">
          {entry ? (
            <>
              {entry.maskedValue}
              {entry.inProcessEnv && <Badge>{m.settings_page_overridden_by_env()}</Badge>}
            </>
          ) : (
            <Input
              variant="inline"
              className="text-base"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                }
                if (e.key === "Escape" && !saving) setValue("");
              }}
              placeholder={m.settings_page_value()}
              aria-label={m.a11y_value_for({ name: ltr(name) })}
              autoComplete="new-password"
              disabled={saving}
            />
          )}
        </td>
        <td>
          {entry ? (
            <IconButton
              className="[&:hover:not(:disabled)]:text-accent-red"
              title={m.a11y_delete_item({ name: ltr(name) })}
              aria-label={m.a11y_delete_item({ name: ltr(name) })}
              onClick={() => void remove()}
              disabled={saving}
            >
              <Trash2 size={13} />
            </IconButton>
          ) : (
            value.trim() && (
              <Button size="small" onClick={() => void save()} disabled={saving}>
                {saving ? m.common_saving() : m.common_save()}
              </Button>
            )
          )}
        </td>
      </tr>
      {!entry && name !== "HF_TOKEN" && HF_TOKEN_RE.test(value.trim()) && <HfHintRow />}
    </>
  );
}

/** The in-table row for a new custom variable (opened by “Add variable”). */
function AddVarRow({
  onVars,
  onDone,
}: {
  onVars: (vars: EnvVar[]) => void;
  onDone: () => void;
}) {
  const setEnvVarMutation = useMutation({ mutationFn: (args: Parameters<typeof setEnvVar>) => setEnvVar(...args) });

  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!key.trim() || !value.trim() || saving) return;
    setSaving(true);
    try {
      onVars(await setEnvVarMutation.mutateAsync([key.trim(), value.trim()]));
      onDone();
    } catch (err) {
      showEnvError(key.trim(), err);
    } finally {
      setSaving(false);
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void save();
    }
    if (e.key === "Escape" && !saving) onDone();
  };

  return (
    <>
      <tr>
        <td>
          <Input
            autoFocus
            variant="inline"
            className="font-mono text-sm"
            type="text"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="MY_API_KEY"
            aria-label={m.settings_page_new_variable_key()}
            autoComplete="off"
            spellCheck={false}
            disabled={saving}
          />
        </td>
        <td>
          <Input
            variant="inline"
            className="text-base"
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={m.settings_page_value()}
            aria-label={m.settings_page_new_variable_value()}
            autoComplete="new-password"
            disabled={saving}
          />
        </td>
        <td>
          <Button size="small"
            onClick={() => void save()}
            disabled={saving || !key.trim() || !value.trim()}
          >
            {saving ? m.common_saving() : m.common_save()}
          </Button>
          <IconButton
            title={m.settings_page_cancel()}
            aria-label={m.settings_page_cancel_new_variable()}
            onClick={onDone}
            disabled={saving}
          >
            <X size={13} />
          </IconButton>
        </td>
      </tr>
      {key.trim() !== "HF_TOKEN" && HF_TOKEN_RE.test(value.trim()) && <HfHintRow />}
    </>
  );
}

export function EnvVarsSection() {
  const varsOptions = getEnvVarsQuery();
  const varsQuery = useQuery(varsOptions);
  const vars = varsQuery.data ?? null;
  const setVars = (value: React.SetStateAction<EnvVar[] | null>) => {
    setScopedQueryData(varsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = vars ? null : varsQuery.error?.message ?? null;
  const [adding, setAdding] = useState(false);

  // Recommended keys first (fixed order), then custom variables in file order.
  const customKeys =
    vars === null ? [] : vars.map((v) => v.key).filter((k) => !RECOMMENDED_ENV_KEYS.includes(k));
  const names = [...RECOMMENDED_ENV_KEYS, ...customKeys];

  return (
    <>
      <div className="mb-4.5 flex items-center justify-between gap-4">
        <p className="m-0 text-base leading-relaxed text-text">
          {m.settings_page_variables_available_to_runs_and_the_research_agent()}
        </p>
        <Button size="small" className="shrink-0"
          onClick={() => setAdding(true)}
          disabled={adding || vars === null}
        >
          <Plus size={12} /> {m.settings_page_add_variable()}
        </Button>
      </div>
      <div className={SETTINGS_CARD_CLASS_NAME}>
        {loadError ? (
          <div className="error">{loadError}</div>
        ) : vars === null ? (
          <LoadingRow>
            <Spinner /> {m.settings_page_loading()}
          </LoadingRow>
        ) : (
          <table className="env-table w-full table-fixed border-collapse text-base [&_td:first-child]:w-[32%] [&_td:first-child]:wrap-anywhere [&_.badge]:ms-2 [&_td]:h-12 [&_td]:pt-0 [&_td]:pe-2.5 [&_td]:pb-0 [&_td]:ps-0 [&_td]:align-middle [&_td]:border-b [&_td]:border-b-border-variant [&_tr:last-child_td]:border-b-0 [&_td:last-child]:w-29 [&_td:last-child]:whitespace-nowrap [&_td:last-child]:text-end [&_td[colspan]]:whitespace-normal [&_td[colspan]]:text-start [&_.icon-btn]:ms-2 [&_.icon-btn]:align-middle">
            <tbody>
              {names.map((name) => (
                <EnvRow
                  key={name}
                  name={name}
                  entry={vars.find((v) => v.key === name)}
                  onVars={setVars}
                />
              ))}
              {adding && (
                <AddVarRow onVars={setVars} onDone={() => setAdding(false)} />
              )}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
