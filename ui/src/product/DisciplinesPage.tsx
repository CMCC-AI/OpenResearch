import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { PlatformFrame } from "./ProductNav";
import { UniversityBadge, type UniversityId } from "./UniversityBadge";
import {
  DISCIPLINE_CATEGORIES,
  DISCIPLINE_PLATFORMS,
  HERO_CRYSTAL_COVER,
  UNIVERSITY_PARTNERS,
  filterDisciplinePlatforms,
  type CoBuildStatus,
  type DisciplineCategory,
  type DisciplinePlatform,
} from "./disciplinesData";

type ModalState =
  | { kind: "platform"; platform: DisciplinePlatform }
  | { kind: "cobuild" }
  | null;

function statusBadgeClass(status: CoBuildStatus): string {
  switch (status) {
    case "重点共建":
      return "discipline-tier-badge--key";
    case "深度协同":
      return "discipline-tier-badge--deep";
    case "重点筹备":
      return "discipline-tier-badge--prep";
  }
}

export function DisciplinesPage() {
  const mainRef = useRef<HTMLElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const modalHeadingId = useId();
  const [searchInput, setSearchInput] = useState("");
  const [selectedDiscipline, setSelectedDiscipline] = useState<DisciplineCategory>("全部");
  const [selectedUniversity, setSelectedUniversity] = useState<UniversityId | "all">("all");
  const [modal, setModal] = useState<ModalState>(null);

  const visiblePlatforms = filterDisciplinePlatforms(DISCIPLINE_PLATFORMS, {
    query: searchInput,
    discipline: selectedDiscipline,
    universityId: selectedUniversity,
  });

  const scrollToSection = (sectionId: string) => {
    const container = mainRef.current;
    const target = document.getElementById(sectionId);
    if (!target) return;
    if (container && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (modal) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [modal]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
    const outside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => {
      pressedOutside = outside(event);
    };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && outside(event) && dialog.open) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  const resetFilters = () => {
    setSearchInput("");
    setSelectedDiscipline("全部");
    setSelectedUniversity("all");
  };

  return (
    <PlatformFrame title="学科广场">
      <main
        ref={mainRef}
        className="min-h-0 flex-1 overflow-y-auto px-7 py-8 [@media((max-width:_960px))]:px-5 max-sm:px-4"
      >
        <div className="mx-auto flex max-w-280 flex-col gap-8">
          <header className="flex flex-col gap-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <h1 className="product-page-title m-0">学科广场</h1>
                <p className="product-page-description m-0 mt-2">
                  发现高校好工具，复用各领域好方法。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border-variant bg-surface px-3 py-1 text-xs font-medium text-subtext">
                  <Sparkles size={13} className="text-primary" aria-hidden="true" />
                  高校联动共建 · 展示入口
                </span>
                <button
                  type="button"
                  onClick={() => setModal({ kind: "cobuild" })}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-background transition-colors hover:bg-primary-hover"
                >
                  共建入驻
                </button>
              </div>
            </div>

            <form
              onSubmit={(event) => {
                event.preventDefault();
                scrollToSection("discipline-platforms");
              }}
              className="discipline-search-shell flex items-center gap-2 rounded-2xl p-1.5"
            >
              <Search size={16} className="ms-3 shrink-0 text-muted" aria-hidden="true" />
              <input
                type="search"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="搜索高校平台、合作院校或研究方向…"
                aria-label="搜索高校平台"
                className="min-w-0 flex-1 border-0 bg-transparent px-1 py-2 text-sm text-text placeholder:text-muted focus:border-0 focus:outline-none"
              />
              {searchInput && (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => setSearchInput("")}
                  className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted hover:bg-surface hover:text-text"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
              <button
                type="submit"
                className="inline-flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-primary px-5 text-sm font-medium text-background transition-colors hover:bg-primary-hover"
              >
                搜索
              </button>
            </form>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div role="group" aria-label="按学科方向筛选" className="flex flex-wrap items-center gap-2">
                {DISCIPLINE_CATEGORIES.map((category) => {
                  const active = selectedDiscipline === category;
                  return (
                    <button
                      key={category}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedDiscipline(category)}
                      className={`inline-flex cursor-pointer items-center rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? "border-primary bg-primary text-background"
                          : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                      }`}
                    >
                      {category}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => scrollToSection("discipline-platforms")}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border-variant bg-background px-3 py-1.5 text-xs font-medium text-subtext transition-colors hover:border-primary hover:text-primary"
                >
                  <span>高校平台</span>
                  <ArrowDown size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => scrollToSection("discipline-ecosystem")}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border-variant bg-background px-3 py-1.5 text-xs font-medium text-subtext transition-colors hover:border-primary hover:text-primary"
                >
                  <span>共建生态</span>
                  <ArrowDown size={12} aria-hidden="true" />
                </button>
              </div>
            </div>
          </header>

          <section
            aria-label="高校共建精选"
            className="discipline-hero relative overflow-hidden rounded-2xl"
          >
            <img
              src={HERO_CRYSTAL_COVER}
              alt=""
              fetchPriority="high"
              className="pointer-events-none absolute inset-y-0 right-0 h-full w-3/5 object-cover object-center max-md:w-full max-md:opacity-35"
            />
            <div className="discipline-hero-scrim relative z-10 flex flex-col items-start gap-4 px-7 py-7 max-sm:px-5 max-sm:py-6">
              <span className="inline-flex items-center rounded-full border border-accent-blue-border bg-accent-blue-subtle px-3 py-1 text-xs font-medium text-primary">
                共建精选
              </span>
              <div className="max-w-140">
                <h2 className="product-page-section-title m-0 text-text">
                  让高校的专业能力，连接更多研究
                </h2>
                <p className="m-0 mt-2 text-sm leading-relaxed text-subtext">
                  中国移动联合北京大学、西安交通大学、北京邮电大学、东南大学，围绕具身智能、算电协同、工业优化、安全对抗、可信科研与精准健康深耕共创。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => scrollToSection("discipline-platforms")}
                  className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-4 text-sm font-medium text-background transition-colors hover:bg-primary-hover"
                >
                  <span>探索高校平台</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setModal({ kind: "cobuild" })}
                  className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-border bg-background/90 px-4 text-sm font-medium text-text transition-colors hover:border-primary hover:text-primary"
                >
                  <span>了解共建机制</span>
                </button>
              </div>
            </div>
          </section>

          <section id="discipline-platforms" aria-labelledby="discipline-platforms-title" className="scroll-mt-4">
            <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
              <div>
                <h2 id="discipline-platforms-title" className="product-page-section-title m-0 text-text">
                  高校平台
                </h2>
                <p className="m-0 mt-1 text-sm text-subtext">
                  走进高校自主建设的专业系统，探索各学科的研究能力。
                </p>
              </div>
              <div role="group" aria-label="按合作高校筛选" className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={selectedUniversity === "all"}
                  onClick={() => setSelectedUniversity("all")}
                  className={`inline-flex cursor-pointer items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    selectedUniversity === "all"
                      ? "border-primary bg-primary-subtle text-primary"
                      : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                  }`}
                >
                  全部院校
                </button>
                {UNIVERSITY_PARTNERS.map((partner) => {
                  const active = selectedUniversity === partner.universityId;
                  return (
                    <button
                      key={partner.universityId}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedUniversity(partner.universityId)}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                        active
                          ? "border-primary bg-primary-subtle text-primary"
                          : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                      }`}
                    >
                      <UniversityBadge universityId={partner.universityId} size={14} />
                      <span>{partner.universityName}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <p className="m-0 mb-5 text-xs text-muted">
              点击「查看能力」前往高校共建平台；当前未配置公网地址的平台将展示共建详情与接入状态。
            </p>

            {visiblePlatforms.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border bg-background/70 px-6 py-12 text-center">
                <p className="m-0 text-sm text-subtext">没有找到符合当前筛选条件的高校平台。</p>
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-border bg-background px-3.5 text-xs font-medium text-text hover:border-primary hover:text-primary"
                >
                  重置筛选
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-5 max-lg:grid-cols-2 max-sm:grid-cols-1">
                {visiblePlatforms.map((item) => (
                  <article
                    key={item.id}
                    className="discipline-card flex h-full flex-col overflow-hidden rounded-2xl border border-border-variant bg-background shadow-hairline"
                  >
                    <div className="relative aspect-video overflow-hidden bg-surface">
                      <img
                        src={item.cover}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="discipline-card-img block h-full w-full object-cover"
                      />
                      <div className="pointer-events-none absolute inset-x-3 top-3 flex items-center justify-between gap-2">
                        <span className="inline-flex items-center rounded-full border border-border-variant bg-background/90 px-2.5 py-0.5 text-xs font-medium text-text shadow-hairline">
                          {item.discipline}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium shadow-hairline ${statusBadgeClass(item.status)}`}
                        >
                          {item.status}
                        </span>
                      </div>
                    </div>

                    <div className="discipline-card-body flex flex-1 flex-col p-5">
                      <h3 className="product-page-card-title m-0 text-text line-clamp-1">
                        {item.title}
                      </h3>
                      <p className="m-0 mt-2 text-sm leading-relaxed text-subtext line-clamp-2">
                        {item.subtitle}
                      </p>
                      <div className="mt-4 flex items-center gap-2 pt-1">
                        <UniversityBadge universityId={item.universityId} size={22} />
                        <span className="text-sm font-medium text-text">{item.universityName}</span>
                        <span className="text-xs text-muted">{item.universityShort}</span>
                      </div>
                    </div>

                    <footer className="discipline-card-footer mt-auto flex items-center justify-between gap-3 border-t border-divider-faint px-5 py-3.5">
                      <span className="min-w-0 truncate text-xs text-muted">
                        {item.ecosystemRole}
                      </span>
                      {item.url ? (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`查看能力：${item.title}`}
                          className="discipline-action-pill inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs font-medium no-underline"
                        >
                          <span>查看能力</span>
                          <ArrowUpRight size={13} aria-hidden="true" />
                        </a>
                      ) : (
                        <button
                          type="button"
                          aria-label={`查看能力：${item.title}`}
                          onClick={() => setModal({ kind: "platform", platform: item })}
                          className="discipline-action-pill inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-medium"
                        >
                          <span>查看能力</span>
                          <ArrowUpRight size={13} aria-hidden="true" />
                        </button>
                      )}
                    </footer>
                  </article>
                ))}
              </div>
            )}

            <p className="m-0 mt-4 text-xs text-muted">
              校徽及标识以高校最终提供素材为准，当前为界面示意。
            </p>
          </section>

          <section id="discipline-ecosystem" aria-labelledby="discipline-ecosystem-title" className="scroll-mt-4">
            <div className="mb-5">
              <h2 id="discipline-ecosystem-title" className="product-page-section-title m-0 text-text">
                高校联动共建生态
              </h2>
              <p className="m-0 mt-1.5 max-w-3xl text-sm leading-relaxed text-subtext">
                以真实科研课题与 3D 教学实验为抓手，联合北大、西交大、北邮、东南等高校将前沿算法、安全攻防与可信核验能力沉淀至 MobileSci 科研广场与“焕新社区”。
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
              {UNIVERSITY_PARTNERS.map((partner) => (
                <article
                  key={partner.universityId}
                  className="flex flex-col gap-3 rounded-2xl border border-border-variant bg-background p-5 shadow-hairline"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <UniversityBadge universityId={partner.universityId} size={28} />
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="m-0 text-base font-semibold text-text">
                            {partner.universityName}
                          </h3>
                          <span className="text-xs font-medium text-muted">
                            {partner.universityShort}
                          </span>
                        </div>
                        <p className="m-0 text-xs text-subtext">
                          {partner.directions.join(" · ")}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusBadgeClass(partner.status)}`}
                    >
                      {partner.status}
                    </span>
                  </div>

                  <p className="m-0 text-sm leading-relaxed text-subtext">
                    {partner.summary}
                  </p>

                  <footer className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-divider-faint pt-3">
                    <span className="text-xs text-muted">
                      {partner.ecosystemRole} · {partner.ecosystemProgress}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedDiscipline("全部");
                        setSelectedUniversity(partner.universityId);
                        scrollToSection("discipline-platforms");
                      }}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      <span>查看该校平台</span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </button>
                  </footer>
                </article>
              ))}
            </div>
          </section>

          <section className="discipline-cta-banner flex flex-wrap items-center justify-between gap-4 rounded-2xl px-6 py-5">
            <div>
              <h2 className="m-0 text-base font-semibold text-text">
                让你的研究方法，被更多人使用
              </h2>
              <p className="m-0 mt-1 text-sm text-subtext">
                共建团队可提交高校平台链接，也可发布可复用科研工作流。
              </p>
            </div>
            <button
              type="button"
              onClick={() => setModal({ kind: "cobuild" })}
              className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-4 text-sm font-medium text-background transition-colors hover:bg-primary-hover"
            >
              <span>参与共建</span>
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          </section>

          <footer className="flex items-center justify-between border-t border-border-variant pt-4 pb-2 text-xs text-muted">
            <span>MobileSci · 学科广场</span>
            <button
              type="button"
              onClick={() => mainRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
              className="inline-flex cursor-pointer items-center gap-1 text-xs text-subtext hover:text-primary"
            >
              <span>回到顶部</span>
              <ArrowUp size={12} aria-hidden="true" />
            </button>
          </footer>
        </div>
      </main>

      <dialog
        ref={dialogRef}
        className="discipline-dialog w-full"
        aria-labelledby={modal ? modalHeadingId : undefined}
        onClose={(event) => {
          event.currentTarget.returnValue = "";
          setModal(null);
        }}
        {...({ closedby: "any" } as Record<string, string>)}
      >
        {modal?.kind === "platform" && (
          <>
            <div className="relative h-44 w-full shrink-0 overflow-hidden bg-surface">
              <img
                src={modal.platform.cover}
                alt=""
                className="block h-full w-full object-cover"
              />
              <span className="absolute top-3 left-4 inline-flex items-center rounded-full border border-border-variant bg-background/90 px-3 py-0.5 text-xs font-medium text-text">
                {modal.platform.discipline}
              </span>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <UniversityBadge universityId={modal.platform.universityId} size={24} />
                  <span className="text-sm font-medium text-text">
                    {modal.platform.universityName}
                  </span>
                  <span className="text-xs text-muted">{modal.platform.universityShort}</span>
                </div>
                <span
                  className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusBadgeClass(modal.platform.status)}`}
                >
                  {modal.platform.status}
                </span>
              </div>

              <div>
                <h1 id={modalHeadingId} className="m-0 text-xl font-semibold text-text">
                  {modal.platform.title}
                </h1>
                <p className="m-0 mt-2 text-sm leading-relaxed text-subtext">
                  {modal.platform.subtitle}
                </p>
              </div>

              <div className="rounded-xl border border-border-variant bg-surface p-4">
                <h2 className="m-0 text-xs font-semibold text-text">核心合作与技术攻关</h2>
                <ul className="m-0 mt-2.5 space-y-2 ps-4 text-sm leading-relaxed text-subtext">
                  {modal.platform.highlights.map((highlight) => (
                    <li key={highlight}>{highlight}</li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-col gap-1.5 rounded-xl border border-accent-blue-border bg-accent-blue-subtle px-4 py-3 text-xs leading-relaxed text-text">
                <div className="flex items-center gap-1.5 font-semibold text-primary">
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>外部跳转地址接入中</span>
                </div>
                <p className="m-0 text-subtext">
                  {modal.platform.ecosystemRole} · {modal.platform.ecosystemProgress} 平台访问地址配置完成后，点击卡片入口将直接在新标签页打开该高校平台。
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <Link
                  to="/projects"
                  search={{ new: true }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-4 text-sm font-medium text-text no-underline transition-colors hover:border-primary hover:text-primary"
                >
                  <span>在 MobileSci 发起相关研究</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </Link>
                <form method="dialog">
                  <button
                    type="submit"
                    value="close"
                    autoFocus
                    className="inline-flex h-9 cursor-pointer items-center rounded-lg bg-primary px-4 text-sm font-medium text-background transition-colors hover:bg-primary-hover"
                  >
                    关闭
                  </button>
                </form>
              </div>
            </div>
          </>
        )}

        {modal?.kind === "cobuild" && (
          <div className="flex flex-col gap-4 p-6">
            <div className="flex items-center gap-2 text-primary">
              <CheckCircle2 size={18} aria-hidden="true" />
              <span className="text-xs font-semibold">高校联动共建 · 学科广场</span>
            </div>
            <h1 id={modalHeadingId} className="m-0 text-xl font-semibold text-text">
              参与高校平台与工作流共建
            </h1>
            <p className="m-0 text-sm leading-relaxed text-subtext">
              MobileSci 学科广场面向高校科研团队与重点实验室开放。首批重点共建院校包括北京大学、西安交通大学、北京邮电大学与东南大学，覆盖具身智能、算电协同、工业优化、安全对抗、可信科研与精准健康等方向。
            </p>
            <div className="rounded-xl border border-border-variant bg-surface p-4 text-sm leading-relaxed text-subtext">
              <ul className="m-0 space-y-1.5 ps-4">
                <li>提交高校自建研究平台入口地址、简介与学科标签，配置后即可支持一键直达。</li>
                <li>沉淀可复用的科研工作流与教学仿真案例，融入 MobileSci 科研生态社区。</li>
              </ul>
            </div>
            <div className="flex justify-end pt-2">
              <form method="dialog">
                <button
                  type="submit"
                  value="close"
                  autoFocus
                  className="inline-flex h-9 cursor-pointer items-center rounded-lg bg-primary px-4 text-sm font-medium text-background transition-colors hover:bg-primary-hover"
                >
                  我知道了
                </button>
              </form>
            </div>
          </div>
        )}
      </dialog>
    </PlatformFrame>
  );
}
