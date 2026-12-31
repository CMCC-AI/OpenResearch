import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Blocks, Check, Code2, Copy, Cpu, FlaskConical, Search, Sparkles, Terminal } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { useLocale } from "../locale";
import { uploadUserSkill } from "../api";
import { Badge, Button, Input, showAlert, Spinner } from "../components/ui";
import { ErrorState } from "../components/ErrorState";
import { CapabilityTile } from "./CapabilityTile";
import {
  buildAgentIntentForOperators,
  buildSkillMarkdownFromOperators,
  getScientificOperatorSource,
  listScientificOperators,
  operatorFetchAndRunCommand,
  resolveOperatorBaseUrl,
  textToBase64,
  type OperatorDomainId,
  type ScientificOperator,
} from "./scientificOperators";

function domainBadgeLabel(domain: OperatorDomainId): string {
  switch (domain) {
    case "bio_med":
      return m.wf_op_domain_bio_med();
    case "chem_ms":
      return m.wf_op_domain_chem_ms();
    case "image_ml":
      return m.wf_op_domain_image_ml();
  }
}

export function ScientificOperatorLibrary({
  onSkillCreated,
  onCreateAgentWithOperators,
}: {
  onSkillCreated?: (skillName: string) => void | Promise<unknown>;
  onCreateAgentWithOperators?: (ops: ScientificOperator[], intent: string) => void;
}) {
  const locale = useLocale();
  const catalogQuery = useQuery({
    queryKey: ["scientificOperatorsCatalog", locale],
    queryFn: ({ signal }) => listScientificOperators(signal),
  });

  const [domainFilter, setDomainFilter] = useState<"all" | OperatorDomainId>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [showSource, setShowSource] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const catalog = catalogQuery.data;
  const baseUrl = resolveOperatorBaseUrl(catalog?.runtime.baseUrl);
  const operators = catalog?.operators ?? [];
  const domains = catalog?.domains ?? [];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return operators.filter((op) => {
      if (domainFilter !== "all" && op.domain !== domainFilter) return false;
      if (!q) return true;
      const hay = [op.name, op.id, op.summary, ...op.tags, ...op.dependencies, ...op.inputs].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [operators, domainFilter, query]);

  const selected = operators.find((op) => op.id === selectedId) ?? null;
  const checkedOps = operators.filter((op) => checkedIds.includes(op.id));

  const sourceQuery = useQuery({
    queryKey: ["scientificOperatorSource", selected?.scriptPath ?? ""],
    queryFn: ({ signal }) => getScientificOperatorSource(selected!.scriptPath, signal),
    enabled: Boolean(selected && showSource),
  });

  function toggleChecked(id: string) {
    setCheckedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  async function generateSkill(ops: ScientificOperator[], key: string) {
    if (ops.length === 0) return;
    setBusyKey(key);
    try {
      const { slug, markdown } = buildSkillMarkdownFromOperators(ops, baseUrl);
      const saved = await uploadUserSkill({
        filename: `${slug}.md`,
        contentBase64: textToBase64(markdown),
      });
      await onSkillCreated?.(saved.name);
      showAlert(m.wf_op_skill_created({ name: saved.name }), "success");
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyKey(null);
    }
  }

  function triggerAgentCreation(ops: ScientificOperator[]) {
    if (ops.length === 0) return;
    const intent = buildAgentIntentForOperators(ops, baseUrl);
    if (onCreateAgentWithOperators) {
      onCreateAgentWithOperators(ops, intent);
    } else {
      void navigator.clipboard?.writeText(intent);
      showAlert(m.wf_op_prompt_copied(), "success");
    }
  }

  async function copyCommand(op: ScientificOperator) {
    const cmd = operatorFetchAndRunCommand(op, baseUrl);
    try {
      await navigator.clipboard.writeText(cmd);
      showAlert(m.wf_op_cmd_copied(), "success");
    } catch {
      showAlert(cmd, "info");
    }
  }

  if (catalogQuery.isPending) {
    return (
      <div role="status" className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-subtext">
        <Spinner />{m.wf_op_loading()}
      </div>
    );
  }

  if (catalogQuery.error) {
    return (
      <ErrorState
        title={m.wf_op_load_err()}
        detail={catalogQuery.error instanceof Error ? catalogQuery.error.message : undefined}
        onRetry={() => void catalogQuery.refetch()}
      />
    );
  }

  if (selected) {
    const cmd = operatorFetchAndRunCommand(selected, baseUrl);
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button variant="ghost" onClick={() => { setSelectedId(null); setShowSource(false); }}>
              <ArrowLeft size={14} />{m.wf_op_back()}
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" onClick={() => void copyCommand(selected)}>
                <Copy size={14} />{m.wf_op_copy_cmd()}
              </Button>
              <Button variant="ghost" disabled={busyKey !== null} onClick={() => void generateSkill([selected], `skill:${selected.id}`)}>
                {busyKey === `skill:${selected.id}` ? <Spinner /> : <Blocks size={14} />}{m.wf_op_gen_skill_one()}
              </Button>
              <Button variant="primary" disabled={busyKey !== null} onClick={() => triggerAgentCreation([selected])}>
                <Sparkles size={14} />{m.wf_op_ai_agent()}
              </Button>
            </div>
          </div>

          <section className="rounded-xl border border-border bg-background p-5">
            <div className="flex flex-wrap items-start gap-4">
              <CapabilityTile kind="skill" name={selected.name} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="m-0 text-lg font-medium text-text">{selected.name}</h2>
                  <Badge variant="default">{domainBadgeLabel(selected.domain)}</Badge>
                  <Badge variant={selected.compute === "gpu_recommended" ? "warning" : "success"}>
                    {selected.compute === "gpu_recommended" ? m.wf_op_gpu_rec() : m.wf_op_cpu_light()}
                  </Badge>
                  <span className="text-xs text-subtext">v{selected.version} · {selected.id}</span>
                </div>
                <p className="mb-0 mt-2 text-sm leading-relaxed text-subtext">{selected.summary}</p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {selected.tags.map((tag) => (
                    <span key={tag} className="rounded-md bg-surface-hover px-2 py-0.5 text-xs text-subtext">{tag}</span>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
            <section className="rounded-xl border border-border bg-background p-4">
              <h3 className="m-0 text-sm font-medium text-text">{m.wf_op_io_title()}</h3>
              <div className="mt-3 flex flex-col gap-2 text-xs text-subtext">
                <div><strong className="text-text">{m.wf_op_io_in()}</strong>{selected.inputs.join("; ")}</div>
                <div><strong className="text-text">{m.wf_op_io_out()}</strong>{selected.outputs.join(", ")}</div>
                <div><strong className="text-text">{m.wf_op_io_deps()}</strong>{selected.dependencies.join(", ")}</div>
                <div><strong className="text-text">{m.wf_op_io_path()}</strong><code>{selected.scriptPath}</code></div>
              </div>
            </section>

            <section className="rounded-xl border border-border bg-background p-4">
              <h3 className="m-0 flex items-center gap-1.5 text-sm font-medium text-text">
                <Terminal size={14} />{m.wf_op_cli_title()}
              </h3>
              <pre className="mb-0 mt-3 overflow-x-auto rounded-lg bg-surface-hover p-3 text-xs leading-relaxed text-text"><code>{cmd}</code></pre>
            </section>
          </div>

          <section className="rounded-xl border border-border bg-background p-4">
            <h3 className="m-0 text-sm font-medium text-text">{m.wf_op_params_title()}</h3>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-subtext">
                    <th className="py-2 pe-4 font-medium">{m.wf_op_th_flag()}</th>
                    <th className="py-2 pe-4 font-medium">{m.wf_op_th_req()}</th>
                    <th className="py-2 font-medium">{m.wf_op_th_desc()}</th>
                  </tr>
                </thead>
                <tbody>
                  {selected.parameters.map((param) => (
                    <tr key={param.flag} className="border-b border-border/50 last:border-0">
                      <td className="py-2 pe-4 font-mono text-text">{param.flag}</td>
                      <td className="py-2 pe-4 text-subtext">{param.required ? m.wf_op_yes() : m.wf_op_no()}</td>
                      <td className="py-2 text-subtext">{param.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="rounded-xl border border-border bg-background p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 flex items-center gap-1.5 text-sm font-medium text-text">
                <Code2 size={14} />{m.wf_op_src_title()}
              </h3>
              <Button size="small" variant="ghost" onClick={() => setShowSource((v) => !v)}>
                {showSource ? m.wf_op_src_hide() : m.wf_op_src_show()}
              </Button>
            </div>
            {showSource && (
              sourceQuery.isPending ? (
                <p className="mt-3 flex items-center gap-2 text-xs text-subtext"><Spinner />{m.wf_op_src_loading()}</p>
              ) : sourceQuery.error ? (
                <p className="mt-3 text-xs text-accent-red">{sourceQuery.error instanceof Error ? sourceQuery.error.message : m.wf_op_src_err()}</p>
              ) : (
                <pre className="mb-0 mt-3 max-h-96 overflow-auto rounded-lg bg-surface-hover p-3 text-xs leading-relaxed text-text"><code>{sourceQuery.data}</code></pre>
              )
            )}
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
        <header className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="m-0 flex items-center gap-2 text-lg font-normal text-text">
              <FlaskConical size={18} className="text-primary" />{m.wf_op_lib_title()}
              <span className="text-xs text-subtext">{m.wf_op_lib_count({ count: operators.length })}</span>
            </h2>
            {checkedOps.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <span className="text-xs text-subtext">{m.wf_op_selected_count({ count: checkedOps.length })}</span>
                <Button size="small" variant="ghost" onClick={() => setCheckedIds([])}>{m.wf_op_clear()}</Button>
                <Button size="small" variant="ghost" disabled={busyKey !== null} onClick={() => void generateSkill(checkedOps, "bundle-skill")}>
                  {busyKey === "bundle-skill" ? <Spinner /> : <Blocks size={14} />}{m.wf_op_bundle_skill()}
                </Button>
                <Button size="small" variant="primary" disabled={busyKey !== null} onClick={() => triggerAgentCreation(checkedOps)}>
                  <Sparkles size={14} />{m.wf_op_ai_agent()}
                </Button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-0 flex-1 sm:max-w-xs">
              <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-subtext" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={m.wf_op_search_ph()}
                aria-label={m.wf_op_search_aria()}
                className="ps-8"
              />
            </label>
            <div role="group" aria-label={m.wf_op_filter_domain_aria()} className="flex flex-wrap items-center gap-1.5">
              <Button size="small" variant="ghost" active={domainFilter === "all"} onClick={() => setDomainFilter("all")}>
                {m.wf_agent_filter_all()} <span className="text-xs text-subtext">{operators.length}</span>
              </Button>
              {domains.map((domain) => {
                const count = operators.filter((op) => op.domain === domain.id).length;
                return (
                  <Button
                    key={domain.id}
                    size="small"
                    variant="ghost"
                    active={domainFilter === domain.id}
                    onClick={() => setDomainFilter(domain.id)}
                  >
                    {domain.shortName} <span className="text-xs text-subtext">{count}</span>
                  </Button>
                );
              })}
            </div>
          </div>
        </header>

        {filtered.length === 0 ? (
          <p role="status" className="m-0 py-6 text-sm text-subtext">{m.wf_op_empty()}</p>
        ) : (
          <div className="grid grid-cols-3 gap-4 max-lg:grid-cols-2 max-sm:grid-cols-1">
            {filtered.map((op) => {
              const checked = checkedIds.includes(op.id);
              return (
                <article
                  key={op.id}
                  className={`relative flex min-w-0 flex-col rounded-xl border p-4 transition-colors ${
                    checked ? "border-primary bg-surface-hover/40" : "border-border-variant bg-background hover:border-border"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedId(op.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 border-0 bg-transparent p-0 text-start"
                    >
                      <CapabilityTile kind="skill" name={op.name} size="md" />
                      <div className="min-w-0 flex-1">
                        <strong className="block truncate text-sm font-medium text-text">{op.name}</strong>
                        <span className="mt-0.5 block text-xs text-subtext">{domainBadgeLabel(op.domain)}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={m.wf_op_check_aria({ name: op.name })}
                      title={m.wf_op_check_title()}
                      onClick={() => toggleChecked(op.id)}
                      className={`flex size-5 shrink-0 cursor-pointer items-center justify-center rounded border transition-colors ${
                        checked ? "border-primary bg-primary text-background" : "border-border bg-background text-transparent hover:border-text"
                      }`}
                    >
                      <Check size={12} />
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => setSelectedId(op.id)}
                    className="mt-3 flex-1 cursor-pointer border-0 bg-transparent p-0 text-start"
                  >
                    <p className="m-0 line-clamp-3 text-xs leading-relaxed text-subtext">{op.summary}</p>
                  </button>

                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded bg-surface-hover px-1.5 py-0.5 text-xs text-subtext">
                      <Cpu size={11} />{op.compute === "gpu_recommended" ? m.wf_op_gpu_short() : m.wf_op_cpu_short()}
                    </span>
                    {op.tags.slice(0, 3).map((tag) => (
                      <span key={tag} className="rounded bg-surface-hover px-1.5 py-0.5 text-xs text-subtext">{tag}</span>
                    ))}
                  </div>

                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-3">
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={busyKey !== null}
                      onClick={() => void generateSkill([op], `skill:${op.id}`)}
                    >
                      {busyKey === `skill:${op.id}` ? <Spinner /> : <Blocks size={13} />}{m.wf_op_gen_skill_short()}
                    </Button>
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={busyKey !== null}
                      onClick={() => triggerAgentCreation([op])}
                    >
                      <Sparkles size={13} />{m.wf_op_ai_agent_short()}
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
