import { useEffect, useState } from "react";
import { Loader2, Plus, Sparkles, X } from "lucide-react";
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
              aria-label={`移除 ${tag}`}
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
    setNegativeFilters(["纯 Survey 综述", "纯数据集 / Benchmark"]);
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
      setError("请先输入至少 10 字的追踪描述");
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
      setError(err instanceof Error ? err.message : "结构化提炼失败");
    } finally {
      setExtracting(false);
    }
  };

  const handleResolveSeed = async () => {
    const raw = seedInput
      .split(/[\s,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!raw.length) return;
    if (seedPapers.length + raw.length > maxSeeds) {
      setError(`最多锚定 ${maxSeeds} 篇种子论文`);
      return;
    }
    setResolvingSeed(true);
    setError(null);
    try {
      const res = await resolveSeedPapers(baseUrl, raw);
      if (res.invalid.length > 0) {
        setError(`无法识别以下 arXiv ID/链接：${res.invalid.join("、")}`);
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
      setError(err instanceof Error ? err.message : "解析种子论文失败");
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
      setError("请输入追踪主题名称");
      return;
    }
    if (intentDescription.trim().length < 10) {
      setError("请输入至少 10 字的自然语言追踪描述");
      return;
    }
    if (selectedCats.length === 0) {
      setError("请至少选择一个 arXiv 学科分类");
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
      setError(err instanceof Error ? err.message : "保存失败");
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
            {editing ? "编辑追踪主题规则" : "新建论文追踪主题"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface hover:text-text"
          >
            <X size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {!editing && templates.length > 0 && (
            <div>
              <div className="mb-2 text-xs font-medium text-subtext">
                从预置模板快速填充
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
              追踪主题名称
            </label>
            <input
              id="tracker-name"
              type="text"
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：大模型推理系统加速"
              className="mt-1.5 w-full rounded-xl border border-border bg-background px-3.5 py-2 text-sm text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
            />
          </div>

          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="tracker-intent" className="text-sm font-medium text-text">
                自然语言追踪描述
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
                <span>提炼结构化边界</span>
              </button>
            </div>
            <textarea
              id="tracker-intent"
              rows={3}
              maxLength={1000}
              value={intentDescription}
              onChange={(e) => setIntentDescription(e.target.value)}
              placeholder="描述你关注的具体研究问题、偏好方法论、以及要排除的擦边方向（建议 20~500 字）…"
              className="mt-1.5 w-full resize-none rounded-xl border border-border bg-background px-3.5 py-2.5 text-sm text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
            />
            <div className="mt-1 text-end text-xs tabular-nums text-muted">
              {intentDescription.length} / 500
            </div>
          </div>

          <section className="rounded-xl border border-border-variant bg-surface/60 p-4 space-y-3">
            <div className="text-xs font-semibold text-text">
              结构化边界标签（可直接增删微调）
            </div>
            <TagInputGroup
              label="核心焦点"
              tags={profile.core_topics}
              placeholder="添加核心主题"
              onChange={(core_topics) => setProfile((p) => ({ ...p, core_topics }))}
            />
            <TagInputGroup
              label="偏好方法论"
              tags={profile.method_preferences}
              placeholder="添加方法偏好"
              onChange={(method_preferences) =>
                setProfile((p) => ({ ...p, method_preferences }))
              }
            />
            <TagInputGroup
              label="严格边界限制"
              tags={profile.strict_boundaries}
              placeholder="添加硬边界"
              onChange={(strict_boundaries) =>
                setProfile((p) => ({ ...p, strict_boundaries }))
              }
            />
          </section>

          <section>
            <div className="mb-1.5 flex items-center justify-between text-sm font-medium text-text">
              <span>种子论文锚定（{seedPapers.length}/{maxSeeds}）</span>
              <span className="text-xs font-normal text-muted">永久正向锚点</span>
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
                placeholder="粘贴 arXiv ID 或链接，如 2401.12345"
                className="min-w-0 flex-1 rounded-xl border border-border bg-background px-3 py-2 text-xs text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
              />
              <button
                type="button"
                disabled={resolvingSeed || !seedInput.trim()}
                onClick={() => void handleResolveSeed()}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl border border-border bg-surface px-3.5 py-2 text-xs font-medium text-text hover:bg-panel disabled:opacity-50"
              >
                {resolvingSeed && <Loader2 size={12} className="animate-spin" />}
                <span>解析添加</span>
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
                      aria-label={`移除种子 ${seed.arxivBaseId}`}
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
              负向排除规则（L2 一票否决）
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
              label="自定义排除短语"
              tags={negativeFilters.filter((x) => !quickExcludes.includes(x))}
              placeholder="输入排除词回车"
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
              arXiv 学科分类（已选 {selectedCats.length} 项）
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
                <span>每日推送上限</span>
                <span className="font-semibold tabular-nums text-text">
                  {dailyQuota} 篇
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
                <span>绝对质量线</span>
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
                <div className="font-medium">宁缺毋滥严格模式</div>
                <div className="text-muted">低于质量线绝不凑数</div>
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
              {showAdvanced ? "收起关注实体追踪 ▴" : "配置关注实体（作者 / 机构 / 开源项目） ▾"}
            </button>
            {showAdvanced && (
              <div className="mt-3 space-y-3 rounded-xl border border-border-variant bg-surface/50 p-4">
                <TagInputGroup
                  label="关注作者"
                  tags={entityAuthors}
                  placeholder="如 Tri Dao"
                  onChange={setEntityAuthors}
                />
                <TagInputGroup
                  label="关注机构 / 实验室"
                  tags={entityOrgs}
                  placeholder="如 DeepSeek"
                  onChange={setEntityOrgs}
                />
                <TagInputGroup
                  label="关注开源项目"
                  tags={entityRepos}
                  placeholder="如 vllm"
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
            取消
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-hover disabled:opacity-50"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            <span>{editing ? "保存规则" : "创建并启用追踪"}</span>
          </button>
        </footer>
      </form>
    </div>
  );
}
