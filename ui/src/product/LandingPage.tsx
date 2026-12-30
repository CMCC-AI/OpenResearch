import { useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction, RefObject, KeyboardEvent, ReactNode } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Search, Lightbulb, FlaskConical, Code2, ChartNoAxesCombined, ArrowRight, ArrowUpRight, ArrowDown, Play, Pause, X, Check, Copy, Users as UsersThree, GitBranch, ShieldCheck, RefreshCw as ArrowsClockwise, Layers as Stack, CircleCheck as CheckCircle, Globe } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { LOCALE_DISPLAY_NAMES, setLocale, useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { getLandingContent } from "./landingContent";
import { ResearchDiagram } from "./LandingResearchDiagram";
import { WorkflowJourney } from "./WorkflowJourney";
import { AnthropicInsightsSection } from "./AnthropicInsightsSection";
import { BenchmarkComparison } from "./BenchmarkComparison";
import { HeroDownloadDropdown, LandingDownloadSection } from "./LandingDownload";
import { landingAsset } from "./landingAssets";
import { useAuthSession } from "./AuthSession";
import "./landing.css";

type Modal = { type: "image"; image: string; title: string; asset?: boolean; } | { type: "prompt"; title: string; body: string; stage?: number; };
type StateSetter<T> = Dispatch<SetStateAction<T>>;
function handleTabKeys(event: KeyboardEvent<HTMLElement>) {
  const keys = [
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
    "Home",
    "End",
  ];
  if (!keys.includes(event.key) || (event.target as HTMLElement).getAttribute("role") !== "tab")
    return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')],
    i = tabs.indexOf(event.target as HTMLButtonElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (i +
            (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) +
            tabs.length) %
          tabs.length;
  event.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}
const icons: Record<string, LucideIcon> = {
  branch: GitBranch,
  cycle: ArrowsClockwise,
  users: UsersThree,
  shield: ShieldCheck,
};
function useVisible(ref: RefObject<HTMLElement | null>, margin = "0px", threshold = 0.1) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([e]) => setVisible(e.isIntersecting),
      { rootMargin: margin, threshold },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, margin, threshold]);
  return visible;
}
function useReduced() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const q = matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(q.matches);
    sync();
    q.addEventListener("change", sync);
    return () => q.removeEventListener("change", sync);
  }, []);
  return reduced;
}
function Media({ name, alt, priority = false, className = "" }: { name: string; alt: string; priority?: boolean; className?: string }) {
  return (
    <img
      className={className}
      src={landingAsset(`${name}-1800.webp`)}
      srcSet={`${landingAsset(`${name}-960.webp`)} 960w, ${landingAsset(`${name}-1800.webp`)} 1800w`}
      sizes="(max-width: 700px) 94vw, (max-width: 1100px) 85vw, 1100px"
      alt={alt}
      width="1800"
      height="1004"
      loading={priority ? "eager" : "lazy"}
      decoding="async"
      fetchPriority={priority ? "high" : "auto"}
    />
  );
}
function SectionHeading({ eyebrow, title, description, center = false }: { eyebrow: string; title: ReactNode; description?: string; center?: boolean }) {
  return (
    <div className={`section-heading ${center ? "center" : ""}`}>
      <p className="eyebrow">{eyebrow}</p>
      <h2>{title}</h2>
      {description && <p className="section-description">{description}</p>}
    </div>
  );
}
function Brand({ footer = false }: { footer?: boolean }) {
  return (
    <a
      href="#top"
      className={`brand ${footer ? "brand-footer" : ""}`}
      aria-label={m.landing_brand_home_aria()}
    >
      <img src={landingAsset("jiutian.webp")} width="32" height="32" alt={m.landing_jiutian_alt()} />
      <strong>MobileSci</strong>
    </a>
  );
}
function ProductVideo() {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useVisible(ref);
  const reduced = useReduced();
  const [selected, setSelected] = useState(0);
  const [playing, setPlaying] = useState(true);
  const screens: [string, string][] = [
    ["showcase-chat", m.landing_screen_chat()],
    ["showcase-discover", m.landing_screen_discover()],
    ["showcase-reading", m.landing_screen_reading()],
    ["showcase-capabilities", m.landing_screen_capabilities()],
    ["showcase-experts", m.landing_screen_experts()],
  ];
  useEffect(() => {
    if (!visible || !playing || reduced) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible")
        setSelected((i) => (i + 1) % screens.length);
    }, 4800);
    return () => clearInterval(timer);
  }, [visible, playing, reduced, selected, screens.length]);
  return (
    <div className="hero-showcase" ref={ref}>
      <div className="showcase-top">
        <span>
          <i className="status-dot" /> {m.landing_showcase_workspace()}
        </span>
        <span className="tour-label">{m.landing_showcase_tour()}</span>
      </div>
      <div
        className="carousel-window"
        aria-roledescription={m.landing_showcase_carousel_role()}
        aria-label={m.landing_showcase_carousel_aria()}
      >
        <div
          className="carousel-track"
          style={{ transform: `translateX(-${selected * 100}%)` }}
        >
          {screens.map(([image, title], i) => (
            <div
              className="carousel-slide"
              key={image}
              aria-hidden={i !== selected}
            >
              <Media
                name={image}
                alt={m.landing_showcase_alt({ title })}
                priority={i === 0}
              />
            </div>
          ))}
        </div>
      </div>
      <div className="carousel-toolbar">
        <span className="carousel-current">{screens[selected][1]}</span>
        <div className="carousel-dots" aria-label={m.landing_showcase_dots_aria()}>
          {screens.map(([image, title], i) => (
            <button
              key={image}
              className={selected === i ? "active" : ""}
              aria-label={m.landing_showcase_view_aria({ title })}
              aria-pressed={selected === i}
              onClick={() => {
                setSelected(i);
                setPlaying(false);
              }}
            />
          ))}
        </div>
        <button
          className="carousel-play"
          aria-label={playing ? m.landing_showcase_pause() : m.landing_showcase_play()}
          onClick={() => setPlaying((v) => !v)}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
      </div>
    </div>
  );
}
function Workflow({ onOpen }: { onOpen: () => void }) {
  const { stages } = getLandingContent();
  const steps = [
    { icon: Search, capabilities: m.landing_workflow_step_1() },
    { icon: Lightbulb, capabilities: m.landing_workflow_step_2() },
    { icon: FlaskConical, capabilities: m.landing_workflow_step_3() },
    { icon: Code2, capabilities: m.landing_workflow_step_4() },
    { icon: ChartNoAxesCombined, capabilities: m.landing_workflow_step_5() },
  ];

  return (
    <section id="workflow" className="section workflow doubao-skill-section" aria-labelledby="workflow-title">
      <div className="workflow-journey-layout">
        <div className="workflow-journey-copy">
          <h2 id="workflow-title">{m.landing_workflow_title_1()}<br />{m.landing_workflow_title_2()}</h2>
          <p className="workflow-overview-description">{m.landing_workflow_desc()}</p>
          <ol className="workflow-stage-list" aria-label={m.landing_workflow_list_aria()}>
            {steps.map((step, index) => {
              const Icon = step.icon;
              return <li key={stages[index].id}>
                <Icon size={21} strokeWidth={1.5} aria-hidden="true" />
                <div>
                  <div className="workflow-stage-list-title"><h3>{stages[index].label}</h3><span>0{index + 1}</span></div>
                  <p>{step.capabilities}</p>
                </div>
              </li>;
            })}
          </ol>
        </div>
        <WorkflowJourney onOpen={onOpen} />
      </div>
    </section>
  );
}
function Mechanisms() {
  const { mechanisms } = getLandingContent();
  const [selected, setSelected] = useState(0);
  return (
    <section className="section advantages doubao-delivery-section" id="technology">
      <SectionHeading
        eyebrow="BUILT FOR REAL RESEARCH"
        title={m.landing_tech_title()}
        description={m.landing_tech_desc()}
      />
      <div className="doubao-delivery-layout">
        <div
          className="doubao-delivery-tabs"
          role="tablist"
          aria-label={m.landing_tech_tabs_aria()}
          aria-orientation="vertical"
          onKeyDown={handleTabKeys}
        >
          {mechanisms.map((item, i) => {
            const Icon = icons[item.icon];
            const isSelected = selected === i;
            return (
              <button
                key={item.icon}
                type="button"
                role="tab"
                id={`advantage-${i}`}
                aria-controls="advantage-panel"
                aria-selected={isSelected}
                tabIndex={isSelected ? 0 : -1}
                onClick={() => setSelected(i)}
              >
                <span className="doubao-tab-title">
                  <Icon size={25} strokeWidth={1.6} aria-hidden="true" />
                  <strong>{item.label}</strong>
                </span>
                <small className="doubao-tab-desc">{item.subtitle}</small>
                <span className="doubao-tab-line" aria-hidden="true" />
              </button>
            );
          })}
        </div>
        <div
          className="doubao-delivery-panel"
          role="tabpanel"
          id="advantage-panel"
          aria-labelledby={`advantage-${selected}`}
        >
          <ResearchDiagram selected={selected} />
        </div>
      </div>
    </section>
  );
}
function Trinity() {
  const { trinity } = getLandingContent();
  const [selected, setSelected] = useState(0);
  const item = trinity[selected];
  return (
    <section className="trinity-section" id="trinity">
      <div className="section">
        <SectionHeading
          eyebrow="THREE PILLARS. ONE RESEARCH EXPERIENCE."
          title={m.landing_trinity_title()}
          description={m.landing_trinity_desc()}
        />
        <div className="trinity-layout">
          <div
            className="trinity-illustration"
            role="tablist"
            aria-label={m.landing_trinity_tabs_aria()}
            onKeyDown={handleTabKeys}
          >
            <img
              className="trinity-art-image"
              src={landingAsset("trinity-sculpture-960.webp")}
              srcSet={`${landingAsset("trinity-sculpture-480.webp")} 480w, ${landingAsset("trinity-sculpture-960.webp")} 960w`}
              sizes="(max-width: 760px) 90vw, 42vw"
              width="1254"
              height="1254"
              alt={m.landing_trinity_alt()}
              loading="lazy"
              decoding="async"
            />
            {trinity.map((x, i) => (
              <button
                key={x.en}
                className={`trinity-image-tab image-tab-${i}`}
                id={`pillar-${i}`}
                role="tab"
                aria-selected={selected === i}
                tabIndex={selected === i ? 0 : -1}
                aria-controls="pillar-panel"
                aria-label={x.name}
                onClick={() => setSelected(i)}
              >
                <span className="sr-only">{x.name}</span>
              </button>
            ))}
          </div>
          <div
            className="pillar-copy"
            role="tabpanel"
            id="pillar-panel"
            aria-labelledby={`pillar-${selected}`}
          >
            <span className="pillar-eyebrow">
              0{selected + 1} / {item.en}
            </span>
            <h3>{item.headline}</h3>
            <p>{item.text}</p>
            <div className="pillar-tags">
              {item.tags.map((tag) => (
                <span key={tag}>
                  <CheckCircle size={16} />
                  {tag}
                </span>
              ))}
            </div>
            <span className="pillar-hint">
              {m.landing_trinity_hint()} <ArrowRight size={14} />
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
function Benchmark() {
  return <BenchmarkComparison />;
}
function PromptWall({ onPrompt }: { onPrompt: (title: string, body: string) => void }) {
  const { prompts } = getLandingContent();
  const ref = useRef<HTMLDivElement>(null);
  const visible = useVisible(ref);
  return (
    <section className="prompt-section" ref={ref}>
      <div className="section prompt-heading">
        <SectionHeading
          eyebrow="A STARTING POINT FOR EVERY QUESTION"
          title={m.landing_prompt_title()}
          description={m.landing_prompt_desc()}
        />
      </div>
      <div className="prompt-viewport">
        {[prompts.slice(0, 12), prompts.slice(12)].map((row, r) => (
          <div className={`prompt-track track-${r}`} key={r} style={{ animationPlayState: visible ? "running" : "paused" }}>
            {[...row, ...row].map(([title, body], i) => (
              <button
                className="prompt-card"
                key={`${r}-${i}`}
                onClick={() => onPrompt(title, body)}
                tabIndex={i >= row.length ? -1 : 0}
                aria-hidden={i >= row.length ? true : undefined}
              >
                <span>
                  <Stack size={19} />
                  {title}
                  <ArrowUpRight size={16} className="prompt-arrow" />
                </span>
                <p>{body}</p>
              </button>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
function DialogContent({ modal, setModal }: { modal: Modal | null; setModal: StateSetter<Modal | null> }) {
  const ref = useRef<HTMLDialogElement>(null),
    [copied, setCopied] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (modal) {
      dialog.showModal();
      setCopied(false);
    } else dialog.close();
  }, [modal]);
  async function copy() {
    try {
      if (modal?.type !== "prompt") return;
      await navigator.clipboard.writeText(modal.body);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <dialog
      ref={ref}
      aria-label={modal?.title || m.landing_modal_default_title()}
      className={`site-dialog ${modal?.type === "image" ? "image-dialog" : ""}`}
      onCancel={() => setModal(null)}
      onClick={(e) => {
        if (e.target === ref.current) setModal(null);
      }}
    >
      <button
        className="dialog-close"
        onClick={() => setModal(null)}
        aria-label={m.landing_modal_close_aria()}
      >
        <X size={22} />
      </button>
      {modal?.type === "image" ? (
        <>
          <h2>{modal.title}</h2>
          {modal.asset ? <div className="workflow-detail-scroll" tabIndex={0} role="region" aria-label={m.landing_modal_scroll_aria()}>
            <img className="workflow-detail-image" src={landingAsset(modal.image)} width="1440" height="1056" alt={m.landing_modal_workflow_alt()} />
          </div> : <Media name={modal.image} alt={modal.title} />}
          <p className="dialog-caption">
            {modal.asset ? m.landing_modal_caption_workflow() : m.landing_modal_caption_screen()}
          </p>
        </>
      ) : modal?.type === "prompt" ? (
        <>
          <span className="mini-eyebrow">YOUR NEXT RESEARCH QUESTION</span>
          <h2>{modal.title}</h2>
          <p className="prompt-detail">{modal.body}</p>
          <div className="dialog-actions">
            <button className="button button-dark" onClick={copy}>
              {copied ? <Check size={17} /> : <Copy size={17} />}{" "}
              {copied ? m.landing_modal_copied() : m.landing_modal_copy()}
            </button>
            <button
              className="text-button"
              onClick={() => {
                setModal(null);
                document
                  .getElementById("workflow")
                  ?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
              }}
            >
              {m.landing_modal_view_caps()} <ArrowRight size={17} />
            </button>
          </div>
          <p className="dialog-caption">{m.landing_modal_footer_hint()}</p>
        </>
      ) : null}
    </dialog>
  );
}
function useScrollReveal() {
  useEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const elements = [
      ...document.querySelectorAll(
        ".product-landing .section-heading,.product-landing .doubao-showcase-frame,.product-landing .advantage-art,.product-landing .insights-artwork-frame,.product-landing .trinity-illustration",
      ),
    ];
    elements.forEach((e) => e.classList.add("scroll-reveal"));
    const observer = new IntersectionObserver(
      (entries) =>
        entries.forEach(({ isIntersecting, target }) => {
          if (isIntersecting) {
            target.classList.add("is-visible");
            observer.unobserve(target);
          }
        }),
      { threshold: 0.06, rootMargin: "0px 0px -20px 0px" },
    );
    elements.forEach((e) => observer.observe(e));
    return () => {
      observer.disconnect();
      elements.forEach((e) =>
        e.classList.remove("scroll-reveal", "is-visible"),
      );
    };
  }, []);
}
export function LandingPage() {
  const locale = useLocale();
  const nextLocale = locale === "zh-CN" ? "en" : "zh-CN";
  const { stages } = getLandingContent();
  const pageRef = useRef<HTMLDivElement>(null);
  const { loading, user, login } = useAuthSession();
  const navigate = useNavigate();
  const location = useLocation();
  const startResearch = () => {
    if (user) void navigate({ to: "/projects", search: {} });
    else login();
  };
  const scrollToSection = (id: string, behavior?: ScrollBehavior) => {
    const page = pageRef.current;
    const target = document.getElementById(id);
    if (!page || !target) return;
    const prefersReduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const top = Math.max(
      0,
      target.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop - 88,
    );
    page.scrollTo({
      top,
      behavior: behavior ?? (prefersReduced ? "auto" : "smooth"),
    });
  };
  useScrollReveal();
  const [scrolled, setScrolled] = useState(false),
    [modal, setModal] = useState<Modal | null>(null);
  useEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const sync = () => setScrolled(page.scrollTop > 540);
    page.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => page.removeEventListener("scroll", sync);
  }, []);
  useEffect(() => {
    const rawHash = location.hash?.replace(/^#/, "");
    if (!rawHash) return;
    const raf = window.requestAnimationFrame(() => {
      scrollToSection(rawHash, "auto");
    });
    return () => window.cancelAnimationFrame(raf);
  }, [location.hash]);
  return (
    <div ref={pageRef} className="product-landing h-full overflow-y-auto" lang={locale}>
      <a className="skip-link" href="#workflow">{m.landing_skip_to_content()}</a>
      <header className={`site-header ${scrolled ? "light" : ""}`}>
        <Brand />
        <nav aria-label={m.landing_nav_aria()}>
          <a href="#workflow">{m.landing_nav_workflow()}</a>
          <a href="#technology">{m.landing_nav_technology()}</a>
          <a href="#insights">{m.landing_nav_insights()}</a>
          <a href="#trinity">{m.landing_nav_trinity()}</a>
          <a href="#benchmark">{m.landing_nav_benchmark()}</a>
          <a
            href="#download"
            onClick={(event) => {
              event.preventDefault();
              scrollToSection("download");
            }}
          >
            {m.landing_nav_download()}
          </a>
        </nav>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-current/20 bg-transparent px-2.5 py-1 text-xs font-medium text-inherit transition-opacity hover:opacity-80"
            aria-label={m.landing_switch_lang_aria()}
            onClick={() => setLocale(nextLocale)}
          >
            <Globe size={13} aria-hidden="true" />
            <span>{LOCALE_DISPLAY_NAMES[nextLocale]}</span>
          </button>
          <button className="nav-cta" type="button" disabled={loading} onClick={startResearch}>
            {m.landing_nav_cta()} <ArrowUpRight size={14} />
          </button>
        </div>
      </header>
      <main>
        <section id="top" className="hero">
          <div className="hero-copy">
            <img
              className="hero-mark"
              src={landingAsset("science-mark.webp")}
              alt={m.landing_hero_mark_alt()}
              width="133"
              height="133"
              fetchPriority="high"
            />
            <p className="hero-product">
              <strong>MobileSci</strong>
              <span>AI for Science</span>
              <span>{m.landing_hero_subtitle()}</span>
            </p>
            <h1>
              <span>{m.landing_hero_title_1()}</span>
              <span>{m.landing_hero_title_2()}</span>
            </h1>
            <p className="hero-description">
              {m.landing_hero_desc_1()}
              <br className="mobile-break" />
              {m.landing_hero_desc_2()}
            </p>
            <div className="hero-cta-group">
              <button className="button button-white" disabled={loading} onClick={startResearch}>
                {m.landing_hero_cta()} <ArrowRight size={18} />
              </button>
              <HeroDownloadDropdown onJumpToSection={() => scrollToSection("download")} />
            </div>
            <a className="hero-explore" href="#workflow">
              {m.landing_hero_explore()} <ArrowDown size={13} />
            </a>
          </div>
          <ProductVideo />
          <div className="hero-trust">
            <span>
              {m.landing_hero_trust_1()}
              <br className="mobile-break" />
              {m.landing_hero_trust_2()}
            </span>
            <div>
              <strong>5</strong>
              <span>{m.landing_stat_stages()}</span>
            </div>
            <div>
              <strong>20<span>+</span></strong>
              <span>{m.landing_stat_steps()}</span>
            </div>
            <div>
              <strong>50<span>+</span></strong>
              <span>{m.landing_stat_agents()}</span>
            </div>
          </div>
        </section>
        <Workflow onOpen={() => setModal({ type: "image", image: "workflow-journey-1440.webp", title: m.landing_workflow_modal_title(), asset: true })} />
        <Mechanisms />
        <AnthropicInsightsSection />
        <Trinity />
        <Benchmark />
        <PromptWall
          onPrompt={(title, body) => setModal({ type: "prompt", title, body, stage: Math.max(0, stages.findIndex((item) => item.tags.includes(title))) })}
        />
        <LandingDownloadSection onStartResearch={startResearch} loading={loading} />
        <section className="closing" id="explore">
          <img
            src={landingAsset("science-mark.webp")}
            width="72"
            height="72"
            alt=""
            loading="lazy"
          />
          <h2>
            {m.landing_closing_title_1()}
            <br className="mobile-break" />
            {m.landing_closing_title_2()}
          </h2>
          <p>
            {m.landing_closing_desc_1()}
            <br />
            {m.landing_closing_desc_2()}
          </p>
          <button className="button button-dark" disabled={loading} onClick={startResearch}>
            {m.landing_closing_cta()} <ArrowRight size={18} />
          </button>
          <span className="closing-note">{m.landing_closing_note()}</span>
        </section>
      </main>
      <footer>
        <Brand footer />
        <span>{m.landing_footer_org()}</span>
        <span className="footer-copyright">
          © {new Date().getFullYear()} MobileSci
        </span>
        <a href="#top">
          {m.landing_footer_top()} <ArrowUpRight size={14} />
        </a>
      </footer>
      <DialogContent modal={modal} setModal={setModal} />
    </div>
  );
}
