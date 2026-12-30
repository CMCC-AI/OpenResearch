import { useEffect, useState } from "react";
import { Loader2, Plus, Sparkles, X } from "lucide-react";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { extractTrackingProfile, resolveSeedPapers } from "./trackingApi";
import type {
  SeedPaperSummary,
  StructuredProfile,
  SubscriptionDraftPayload,
  TrackingCategoryOption,
  TrackingSubscription,
  TrackingTemplate,
} from "./trackingTypes";

interface TrackerEditorModalProps {
  open: boolean;
  baseUrl: string;
  editing: TrackingSubscription | null;
  initialTemplate?: TrackingTemplate | null;
  initialSeedId?: string | null;
  categories: TrackingCategoryOption[];
  quickExcludes: string[];
  templates: TrackingTemplate[];
  maxSeeds: number;
  saving?: boolean;
  onClose: () => void;
  onSave: (payload: SubscriptionDraftPayload, id?: string) => Promise<void>;
}

function TagInputGroup({
  label,
  tags,
  placeholder,
  onChange,
}: {
  label: string;
  tags: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");

  const add = () => {
    const val = draft.trim();
    if (!val || tags.includes(val)) {
      setDraft("");
      return;
    }
    onChange([...tags, val].slice(0, 12));
    setDraft("");
  };

  return (
    <div>
      <div className="mb-1.5 text-xs font-medium text-subtext">{label}</div>
      <div className="flex flex-wrap items-center gap-1.5">
        {tags.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2 py-0.5 text-xs text-text"
          >
            <span>{tag}</span>
            <button
              type="button"
              aria-label={m.tracking_editor_remove_tag_aria({ tag })}
              onClick={() => onChange(tags.filter((t) => t !== tag))}
              className="cursor-pointer text-muted hover:text-text"
            >
              <X size={11} />
            </button>
          </span>
        ))}
        <div className="flex items-center gap-1">
          <input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
            placeholder={placeholder}
            className="h-7 w-36 rounded-md border border-border-variant bg-background px-2 text-xs text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
          />
          <button
            type="button"
            onClick={add}
            className="inline-flex h-7 cursor-pointer items-center rounded-md border border-border-variant bg-surface px-1.5 text-xs text-subtext hover:text-text"
          >
            <Plus size={12} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function TrackerEditorModal({
  open,
  baseUrl,
  editing,
  initialTemplate,
  initialSeedId,
  categories,
  quickExcludes,
  templates,
  maxSeeds,
  saving = false,
  onClose,
  onSave,
}: TrackerEditorModalProps) {
  const locale = useLocale();
  const listSep = locale === "zh-CN" ? "\u3001" : ", ";
  const [name, setName] = useState("");
  const [intentDescription, setIntentDescription] = useState("");
  const [profile, setProfile] = useState<StructuredProfile>({
    core_topics: [],
    method_preferences: [],
    strict_boundaries: [],
  });
  const [negativeFilters, setNegativeFilters] = useState<string[]>([]);
  const [selectedCats, setSelectedCats] = useState<string[]>(["cs.AI", "cs.LG"]);
  const [dailyQuota, setDailyQuota] = useState(8);
  const [qualityThreshold, setQualityThreshold] = useState(7.0);
  const [strictMode, setStrictMode] = useState(true);
  const [entityAuthors, setEntityAuthors] = useState<string[]>([]);
  const [entityOrgs, setEntityOrgs] = useState<string[]>([]);
  const [entityRepos, setEntityRepos] = useState<string[]>([]);
  const [seedPapers, setSeedPapers] = useState<SeedPaperSummary[]>([]);
  const [seedInput, setSeedInput] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [resolvingSeed, setResolvingSeed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSeedInput("");
    if (editing) {
      setName(editing.name);
      setIntentDescription(editing.intentDescription);
      setProfile(editing.structuredProfile);
      setNegativeFilters(editing.negativeFilters);
      setSelectedCats(editing.arxivCategories);
      setDailyQuota(editing.dailyQuota);
      setQualityThreshold(editing.qualityThreshold);
      setStrictMode(editing.strictMode);
      setEntityAuthors(editing.trackedEntities.authors || []);
      setEntityOrgs(editing.trackedEntities.orgs || []);
      setEntityRepos(editing.trackedEntities.repos || []);
      setSeedPapers(editing.seedPapers || []);
      setShowAdvanced(
        (editing.trackedEntities.authors?.length || 0) +
          (editing.trackedEntities.orgs?.length || 0) +
          (editing.trackedEntities.repos?.length || 0) >
          0,
      );
      return;
    }
    if (initialTemplate) {
      setName(initialTemplate.name);
      setIntentDescription(initialTemplate.intentDescription);
      setProfile(initialTemplate.structuredProfile);
      setNegativeFilters(initialTemplate.negativeFilters);
      setSelectedCats(initialTemplate.arxivCategories);
      setDailyQuota(initialTemplate.dailyQuota);
      setQualityThreshold(initialTemplate.qualityThreshold);
      setStrictMode(initialTemplate.strictMode);
      setEntityAuthors([]);
      setEntityOrgs([]);
      setEntityRepos([]);
      setSeedPapers([]);
      return;
    }
    setName("");
    setIntentDescription("");
    setProfile({
      core_topics: [],
      method_preferences: [],
      strict_boundaries: [],
    });
    setNegativeFilters(
      quickExcludes.length >= 2
        ? quickExcludes.slice(0, 2)
        : [
            m.tracking_default_exclude_survey(),
            m.tracking_default_exclude_dataset(),
          ],
    );
    setSelectedCats(["cs.AI", "cs.LG"]);
    setDailyQuota(8);
    setQualityThreshold(7.0);
    setStrictMode(true);
    setEntityAuthors([]);
    setEntityOrgs([]);
    setEntityRepos([]);
    setSeedPapers([]);
    if (initialSeedId) {
      setResolvingSeed(true);
      void resolveSeedPapers(baseUrl, [initialSeedId])
        .then((res) => {
          if (res.papers.length > 0) setSeedPapers(res.papers);
        })
        .catch(() => {})
        .finally(() => setResolvingSeed(false));
    }
  }, [open, editing, initialTemplate, initialSeedId, baseUrl]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const applyTemplate = (tpl: TrackingTemplate) => {
    setName(tpl.name);
    setIntentDescription(tpl.intentDescription);
    setProfile(tpl.structuredProfile);
    setNegativeFilters(tpl.negativeFilters);
    setSelectedCats(tpl.arxivCategories);
    setDailyQuota(tpl.dailyQuota);
    setQualityThreshold(tpl.qualityThreshold);
    setStrictMode(tpl.strictMode);
    setError(null);
  };

  const handleExtract = async () => {
    if (intentDescription.trim().length < 10) {
      setError(m.tracking_editor_err_intent_short());
      return;
    }
    setExtracting(true);
    setError(null);
    try {
      const res = await extractTrackingProfile(baseUrl, intentDescription.trim());
      setProfile({
        core_topics: res.core_topics,
        method_preferences: res.method_preferences,
        strict_boundaries: res.strict_boundaries,
      });
      if (res.suggested_categories?.length) {
        setSelectedCats(res.suggested_categories);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : m.tracking_editor_err_extract_failed(),
      );
    } finally {
      setExtracting(false);
    }
  };

  const handleResolveSeed = async () => {
    const raw = seedInput
      .split(/[\s,;\uff0c\uff1b]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!raw.length) return;
    if (seedPapers.length + raw.length > maxSeeds) {
      setError(m.tracking_editor_err_max_seeds({ max: maxSeeds }));
      return;
    }
    setResolvingSeed(true);
    setError(null);
    try {
      const res = await resolveSeedPapers(baseUrl, raw);
      if (res.invalid.length > 0) {
        setError(
          m.tracking_editor_err_invalid_arxiv({
            list: res.invalid.join(listSep),
          }),
        );
      }
      if (res.papers.length > 0) {
        const merged = [...seedPapers];
        for (const p of res.papers) {
          if (!merged.some((x) => x.arxivBaseId === p.arxivBaseId)) {
            merged.push(p);
          }
        }
        setSeedPapers(merged.slice(0, maxSeeds));
        setSeedInput("");
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : m.tracking_editor_err_resolve_failed(),
      );
    } finally {
      setResolvingSeed(false);
    }
  };

  const toggleCategory = (code: string) => {
    setSelectedCats((prev) =>
      prev.includes(code)
        ? prev.filter((c) => c !== code)
        : prev.length < 12
          ? [...prev, code]
          : prev,
    );
  };

  const toggleQuickExclude = (label: string) => {
    setNegativeFilters((prev) =>
      prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError(m.tracking_editor_err_name_required());
      return;
    }
    if (intentDescription.trim().length < 10) {
      setError(m.tracking_editor_err_intent_required());
      return;
    }
    if (selectedCats.length === 0) {
      setError(m.tracking_editor_err_cat_required());
      return;
    }
    setError(null);
    try {
      await onSave(
        {
          name: name.trim(),
          intentDescription: intentDescription.trim(),
          structuredProfile: profile,
          negativeFilters,
          trackedEntities: {
            authors: entityAuthors,
            orgs: entityOrgs,
            repos: entityRepos,
          },
          seedPaperIds: seedPapers.map((p) => p.arxivBaseId),
          arxivCategories: selectedCats,
          dailyQuota,
          qualityThreshold,
          strictMode,
        },
        editing?.id,
      );
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : m.tracking_editor_err_save_failed(),
      );
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-modal-backdrop p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tracker-editor-title"
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-modal"
      >
        <header className="flex shrink-0 items-center justify-between border-b border-border-variant px-6 py-4">
          <h2 id="tracker-editor-title" className="m-0 text-base font-semibold text-text">
            {editing
              ? m.tracking_editor_title_edit()
              : m.tracking_editor_title_new()}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={m.tracking_close()}
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-text"
          >
            <X size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {!editing && templates.length > 0 && (
            <div>
              <div className="mb-2 text-xs font-medium text-subtext">
                {m.tracking_editor_templates_label()}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => applyTemplate(tpl)}
                    className="cursor-pointer rounded-lg border border-border-variant bg-surface px-2.5 py-1 text-xs text-text transition-colors hover:border-primary hover:bg-primary-subtle"
                  >
                    {tpl.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label htmlFor="tracker-name" className="block text-sm font-medium text-text">
              {m.tracking_editor_name_label()}
            </label>
            <input
              id="tracker-name"
              type="text"
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={m.tracking_editor_name_placeholder()}
              className="mt-1.5 w-full rounded-xl border border-border bg-background px-3.5 py-2 text-sm text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
            />
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="tracker-intent" className="text-sm font-medium text-text">
                {m.tracking_editor_intent_label()}
              </label>
              <button
                type="button"
                disabled={extracting}
                onClick={() => void handleExtract()}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-primary-subtle px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-highlight disabled:opacity-50"
              >
                {extracting ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Sparkles size={12} />
                )}
                <span>{m.tracking_editor_extract_btn()}</span>
              </button>
            </div>
            <textarea
              id="tracker-intent"
              rows={3}
              maxLength={1000}
              value={intentDescription}
              onChange={(e) => setIntentDescription(e.target.value)}
              placeholder={m.tracking_editor_intent_placeholder()}
              className="mt-1.5 w-full resize-none rounded-xl border border-border bg-background px-3.5 py-2.5 text-sm text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
            />
            <div className="mt-1 text-end text-xs tabular-nums text-muted">
              {intentDescription.length} / 500
            </div>
          </div>

          <section className="rounded-xl border border-border-variant bg-surface/60 p-4 space-y-3">
            <div className="text-xs font-semibold text-text">
              {m.tracking_editor_profile_title()}
            </div>
            <TagInputGroup
              label={m.tracking_editor_core_topics()}
              tags={profile.core_topics}
              placeholder={m.tracking_editor_core_topics_ph()}
              onChange={(core_topics) => setProfile((p) => ({ ...p, core_topics }))}
            />
            <TagInputGroup
              label={m.tracking_editor_method_prefs()}
              tags={profile.method_preferences}
              placeholder={m.tracking_editor_method_prefs_ph()}
              onChange={(method_preferences) =>
                setProfile((p) => ({ ...p, method_preferences }))
              }
            />
            <TagInputGroup
              label={m.tracking_editor_strict_bounds()}
              tags={profile.strict_boundaries}
              placeholder={m.tracking_editor_strict_bounds_ph()}
              onChange={(strict_boundaries) =>
                setProfile((p) => ({ ...p, strict_boundaries }))
              }
            />
          </section>

          <section>
            <div className="mb-1.5 flex items-center justify-between text-sm font-medium text-text">
              <span>
                {m.tracking_editor_seeds_title({
                  count: seedPapers.length,
                  max: maxSeeds,
                })}
              </span>
              <span className="text-xs font-normal text-muted">
                {m.tracking_editor_seeds_hint()}
              </span>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={seedInput}
                onChange={(e) => setSeedInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleResolveSeed();
                  }
                }}
                placeholder={m.tracking_editor_seeds_placeholder()}
                className="min-w-0 flex-1 rounded-xl border border-border bg-background px-3 py-2 text-xs text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
              />
              <button
                type="button"
                disabled={resolvingSeed || !seedInput.trim()}
                onClick={() => void handleResolveSeed()}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl border border-border bg-surface px-3.5 py-2 text-xs font-medium text-text hover:bg-panel disabled:opacity-50"
              >
                {resolvingSeed && <Loader2 size={12} className="animate-spin" />}
                <span>{m.tracking_editor_seeds_resolve_btn()}</span>
              </button>
            </div>
            {seedPapers.length > 0 && (
              <div className="mt-2.5 space-y-1.5">
                {seedPapers.map((seed) => (
                  <div
                    key={seed.arxivBaseId}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border-variant bg-surface px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 truncate">
                      <span className="me-2 font-mono text-primary">
                        {seed.arxivBaseId}
                      </span>
                      <span className="text-text">{seed.title}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setSeedPapers((prev) =>
                          prev.filter((p) => p.arxivBaseId !== seed.arxivBaseId),
                        )
                      }
                      aria-label={m.tracking_editor_remove_seed_aria({
                        id: seed.arxivBaseId,
                      })}
                      className="shrink-0 cursor-pointer text-muted hover:text-accent-red"
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <div className="mb-2 text-sm font-medium text-text">
              {m.tracking_editor_excludes_title()}
            </div>
            <div className="mb-2 flex flex-wrap gap-1.5">
              {quickExcludes.map((item) => {
                const active = negativeFilters.includes(item);
                return (
                  <button
                    key={item}
                    type="button"
                    onClick={() => toggleQuickExclude(item)}
                    className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                      active
                        ? "border-accent-red bg-accent-red-subtle font-medium text-accent-red"
                        : "border-border-variant bg-background text-subtext hover:border-border"
                    }`}
                  >
                    {item}
                  </button>
                );
              })}
            </div>
            <TagInputGroup
              label={m.tracking_editor_custom_exclude_label()}
              tags={negativeFilters.filter((x) => !quickExcludes.includes(x))}
              placeholder={m.tracking_editor_custom_exclude_ph()}
              onChange={(custom) =>
                setNegativeFilters([
                  ...negativeFilters.filter((x) => quickExcludes.includes(x)),
                  ...custom,
                ])
              }
            />
          </section>

          <section>
            <div className="mb-2 text-sm font-medium text-text">
              {m.tracking_editor_categories_title({
                count: selectedCats.length,
              })}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {categories.map((cat) => {
                const active = selectedCats.includes(cat.code);
                return (
                  <button
                    key={cat.code}
                    type="button"
                    onClick={() => toggleCategory(cat.code)}
                    className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                      active
                        ? "border-primary bg-primary-subtle font-medium text-primary"
                        : "border-border-variant bg-background text-subtext hover:border-border"
                    }`}
                  >
                    {cat.code}
                  </button>
                );
              })}
            </div>
          </section>

          <section className="grid grid-cols-1 gap-4 rounded-xl border border-border-variant bg-surface/50 p-4 sm:grid-cols-3">
            <div>
              <div className="flex items-center justify-between text-xs text-subtext">
                <span>{m.tracking_editor_daily_quota()}</span>
                <span className="font-semibold tabular-nums text-text">
                  {m.tracking_editor_quota_unit({ count: dailyQuota })}
                </span>
              </div>
              <input
                type="range"
                min={3}
                max={20}
                value={dailyQuota}
                onChange={(e) => setDailyQuota(Number(e.target.value))}
                className="mt-2 w-full accent-primary"
              />
            </div>
            <div>
              <div className="flex items-center justify-between text-xs text-subtext">
                <span>{m.tracking_editor_quality_line()}</span>
                <span className="font-semibold tabular-nums text-text">
                  {qualityThreshold.toFixed(1)} / 10
                </span>
              </div>
              <input
                type="range"
                min={5}
                max={9}
                step={0.1}
                value={qualityThreshold}
                onChange={(e) => setQualityThreshold(Number(e.target.value))}
                className="mt-2 w-full accent-primary"
              />
            </div>
            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-text">
              <span>
                <div className="font-medium">
                  {m.tracking_editor_strict_mode()}
                </div>
                <div className="text-muted">
                  {m.tracking_editor_strict_mode_hint()}
                </div>
              </span>
              <input
                type="checkbox"
                checked={strictMode}
                onChange={(e) => setStrictMode(e.target.checked)}
                className="size-4 accent-primary"
              />
            </label>
          </section>

          <section>
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="cursor-pointer text-xs font-medium text-subtext hover:text-text"
            >
              {showAdvanced
                ? m.tracking_editor_entities_hide()
                : m.tracking_editor_entities_show()}
            </button>
            {showAdvanced && (
              <div className="mt-3 space-y-3 rounded-xl border border-border-variant bg-surface/50 p-4">
                <TagInputGroup
                  label={m.tracking_editor_entity_authors()}
                  tags={entityAuthors}
                  placeholder={m.tracking_editor_entity_authors_ph()}
                  onChange={setEntityAuthors}
                />
                <TagInputGroup
                  label={m.tracking_editor_entity_orgs()}
                  tags={entityOrgs}
                  placeholder={m.tracking_editor_entity_orgs_ph()}
                  onChange={setEntityOrgs}
                />
                <TagInputGroup
                  label={m.tracking_editor_entity_repos()}
                  tags={entityRepos}
                  placeholder={m.tracking_editor_entity_repos_ph()}
                  onChange={setEntityRepos}
                />
              </div>
            )}
          </section>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-accent-red bg-accent-red-subtle px-3.5 py-2.5 text-xs text-accent-red"
            >
              {error}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2.5 border-t border-border-variant px-6 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-xl border border-border bg-background px-4 py-2 text-sm text-text hover:bg-surface"
          >
            {m.tracking_cancel()}
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-hover disabled:opacity-50"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            <span>
              {editing
                ? m.tracking_editor_save_btn()
                : m.tracking_editor_create_btn()}
            </span>
          </button>
        </footer>
      </form>
    </div>
  );
}
