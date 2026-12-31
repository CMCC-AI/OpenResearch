import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  BookOpen,
  Check,
  Download,
  FolderPlus,
  History,
  Library,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import { listProjects } from "../../api";
import { getLiteratureStatus, resolveLiteratureApiBase } from "../literature/api";
import { stageComposerDraft } from "../../composerStash";
import {
  pendingMaterials,
  prepareMaterialAttachments,
} from "../../materialUploads";
import { getWorkspaceGeneration } from "../../queries/client";
import { useLocale } from "../../locale";
import { m } from "../../paraglide/messages.js";
import { useOptionalAuthSession } from "../AuthSession";
import { briefToMarkdownFile } from "../discoverWorkflows";
import { PlatformFrame } from "../ProductNav";
import {
  ArticleEvidenceDrawer,
  type EvidenceDrawerTab,
} from "./ArticleEvidenceDrawer";
import { ArticleProseRenderer } from "./ArticleProseRenderer";
import { InlineCitedText } from "./InlineCitedText";
import { TrackerEditorModal } from "./TrackerEditorModal";
import {
  addSeedToSubscription,
  buildArticleDiscussionPrompt,
  createTrackingSubscription,
  deleteTrackingSubscription,
  exportArticleToMarkdown,
  extractBlockTopicPhrase,
  fetchTrackingArticle,
  fetchTrackingMeta,
  fetchTrackingSubscriptions,
  submitTrackingFeedback,
  trackingBaseUrl,
  triggerArticleSynthesize,
  triggerTrackingRun,
  updateDeliveryStatus,
  updateTrackingSubscription,
} from "./trackingApi";
import type {
  DownvoteReason,
  SubscriptionDraftPayload,
  TrackingDeliveryItem,
  TrackingSubscription,
  TrackingTemplate,
} from "./trackingTypes";

export function PaperTrackingPage({ initialSeed }: { initialSeed?: string }) {
  const locale = useLocale();
  const auth = useOptionalAuthSession();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const baseUrl = trackingBaseUrl(auth?.accountUrl || "", auth?.sessionSource);
  const selectedSubStorageKey = "mobilesci.paperTracking.selectedSubId";
  const [selectedSubId, setSelectedSubId] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(selectedSubStorageKey) || null;
    } catch {
      return null;
    }
  });
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSub, setEditingSub] = useState<TrackingSubscription | null>(
    null,
  );
  const [editorTemplate, setEditorTemplate] =
    useState<TrackingTemplate | null>(null);
  const [editorSeedId, setEditorSeedId] = useState<string | null>(null);
  const [savingSub, setSavingSub] = useState(false);
  const [runningSub, setRunningSub] = useState(false);
  const [savingToProject, setSavingToProject] = useState(false);
  const [busyPaperId, setBusyPaperId] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const prevJobRef = useRef<{ subId: string; status: string } | null>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<EvidenceDrawerTab>("paper");
  const [selectedPaperId, setSelectedPaperId] = useState<string | null>(null);

  const [blockDialog, setBlockDialog] = useState<{
    item: TrackingDeliveryItem;
    phrase: string;
    loading: boolean;
  } | null>(null);
  const [deleteConfirmSub, setDeleteConfirmSub] =
    useState<TrackingSubscription | null>(null);
  const [toast, setToast] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const showToast = (kind: "ok" | "error", text: string) => {
    setToast({ kind, text });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3800);
  };

  const metaQuery = useQuery({
    queryKey: ["paper-tracking", "meta", baseUrl, locale],
    queryFn: ({ signal }) => fetchTrackingMeta(baseUrl, signal),
    staleTime: 300_000,
    retry: false,
  });

  const subsQuery = useQuery({
    queryKey: ["paper-tracking", "subscriptions", baseUrl],
    queryFn: ({ signal }) => fetchTrackingSubscriptions(baseUrl, signal),
    staleTime: 30_000,
    retry: 2,
  });

  const litApiBase = resolveLiteratureApiBase(
    auth?.accountUrl || "",
    auth?.sessionSource,
  );
  const deepLitStatusQuery = useQuery({
    queryKey: ["literature-native", "status", litApiBase],
    queryFn: ({ signal }) => getLiteratureStatus(litApiBase, signal),
    retry: false,
    staleTime: 120_000,
    refetchOnWindowFocus: false,
  });

  const projectsQuery = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => listProjects(signal),
    staleTime: 60_000,
    retry: false,
  });

  const subscriptions = subsQuery.data?.subscriptions || [];
  const activeSub =
    subscriptions.find((s) => s.id === selectedSubId) ||
    subscriptions[0] ||
    null;

  useEffect(() => {
    if (activeSub && activeSub.id !== selectedSubId) {
      setSelectedSubId(activeSub.id);
    }
    if (activeSub) {
      try {
        window.localStorage.setItem(selectedSubStorageKey, activeSub.id);
      } catch {
        /* ignore storage failures */
      }
    }
  }, [activeSub, selectedSubId]);

  useEffect(() => {
    setSelectedVersion(null);
  }, [activeSub?.id]);

  useEffect(() => {
    if (initialSeed && subsQuery.isSuccess && !editorOpen) {
      setEditingSub(null);
      setEditorTemplate(null);
      setEditorSeedId(initialSeed);
      setEditorOpen(true);
    }
  }, [initialSeed, subsQuery.isSuccess]);

  const articleQuery = useQuery({
    queryKey: [
      "paper-tracking",
      "article",
      baseUrl,
      activeSub?.id || "",
      selectedVersion ?? "latest",
    ],
    queryFn: ({ signal }) =>
      fetchTrackingArticle(baseUrl, activeSub!.id, {
        version: selectedVersion,
        signal,
      }),
    enabled: Boolean(activeSub),
    staleTime: 10_000,
    retry: 2,
    refetchInterval: (query) =>
      query.state.data?.activeJob?.status === "running" ? 3000 : false,
    placeholderData: (prev) =>
      prev?.article?.subscriptionId === activeSub?.id ? prev : undefined,
  });

  const deepLitWebUrl = deepLitStatusQuery.data?.connected
    ? "/literature"
    : null;
  const deepLitSsoLogin = false;

  const openCitationDrawer = (paperId: string) => {
    setSelectedPaperId(paperId);
    setDrawerTab("paper");
    setDrawerOpen(true);
  };

  const openDrawerTab = (tab: EvidenceDrawerTab) => {
    setDrawerTab(tab);
    setDrawerOpen(true);
  };

  const handleSaveSubscription = async (
    payload: SubscriptionDraftPayload,
    id?: string,
  ) => {
    setSavingSub(true);
    try {
      if (id) {
        const res = await updateTrackingSubscription(baseUrl, id, payload);
        await queryClient.invalidateQueries({
          queryKey: ["paper-tracking", "subscriptions"],
        });
        setSelectedSubId(res.subscription.id);
        if (res.job?.status === "running") {
          await queryClient.invalidateQueries({
            queryKey: ["paper-tracking", "article"],
          });
          showToast("ok", m.tracking_toast_updated_running());
        } else {
          showToast("ok", m.tracking_toast_updated());
        }
      } else {
        const res = await createTrackingSubscription(baseUrl, payload);
        await queryClient.invalidateQueries({
          queryKey: ["paper-tracking", "subscriptions"],
        });
        setSelectedSubId(res.subscription.id);
        setSelectedVersion(null);
        await queryClient.invalidateQueries({
          queryKey: ["paper-tracking", "article"],
        });
        showToast("ok", m.tracking_toast_created());
      }
      if (initialSeed) {
        void navigate({
          to: "/tracking",
          search: { seed: undefined },
          replace: true,
        });
      }
    } finally {
      setSavingSub(false);
    }
  };

  const handleRunUpdate = async (subId: string, forceSync = false) => {
    setRunningSub(true);
    try {
      await triggerTrackingRun(baseUrl, subId, { forceSync });
      setSelectedVersion(null);
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "article"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "meta"],
      });
      showToast("ok", m.tracking_toast_run_started());
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_run_failed(),
      );
    } finally {
      setRunningSub(false);
    }
  };

  const handleSynthesizeOnly = async (subId: string) => {
    setRunningSub(true);
    try {
      await triggerArticleSynthesize(baseUrl, subId);
      setSelectedVersion(null);
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "article"],
      });
      showToast("ok", m.tracking_toast_synth_started());
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_synth_failed(),
      );
    } finally {
      setRunningSub(false);
    }
  };

  const handleTogglePause = async (sub: TrackingSubscription) => {
    const nextStatus = sub.trackStatus === "paused" ? "active" : "paused";
    try {
      await updateTrackingSubscription(baseUrl, sub.id, {
        trackStatus: nextStatus,
      });
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "subscriptions"],
      });
      showToast(
        "ok",
        nextStatus === "paused"
          ? m.tracking_toast_paused()
          : m.tracking_toast_resumed(),
      );
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_action_failed(),
      );
    }
  };

  const confirmDeleteSub = async () => {
    if (!deleteConfirmSub) return;
    const sub = deleteConfirmSub;
    setDeleteConfirmSub(null);
    try {
      await deleteTrackingSubscription(baseUrl, sub.id);
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "subscriptions"],
      });
      setSelectedSubId(null);
      showToast("ok", m.tracking_toast_deleted());
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_delete_failed(),
      );
    }
  };

  const handleLaunchSession = (prompt: string) => {
    const generation = getWorkspaceGeneration();
    const firstProjectId = projectsQuery.data?.[0]?.id;
    if (firstProjectId) {
      stageComposerDraft(generation, `${firstProjectId}:new`, prompt);
      void navigate({
        to: "/projects/$projectId/tasks/new",
        params: { projectId: firstProjectId },
      });
    } else {
      stageComposerDraft(generation, "research-home", prompt);
      void navigate({ to: "/projects" });
    }
  };

  const handleExportMarkdown = () => {
    if (!activeSub || !articleQuery.data?.article) return;
    const md = exportArticleToMarkdown(activeSub, articleQuery.data);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeSub.name}-v${articleQuery.data.article.version}.md`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("ok", m.tracking_toast_exported());
  };

  const handleSaveToProject = async () => {
    if (!activeSub || !articleQuery.data?.article) return;
    const targetProject = projectsQuery.data?.[0];
    if (!targetProject) {
      showToast("error", m.tracking_toast_need_project());
      return;
    }
    setSavingToProject(true);
    try {
      const md = exportArticleToMarkdown(activeSub, articleQuery.data);
      const file = briefToMarkdownFile(
        `${activeSub.name}-v${articleQuery.data.article.version}`,
        md,
      );
      await prepareMaterialAttachments(
        targetProject.id,
        pendingMaterials([file]),
      );
      showToast(
        "ok",
        m.tracking_toast_saved_to_project({
          version: articleQuery.data.article.version,
          name: targetProject.name,
        }),
      );
    } catch (err) {
      showToast(
        "error",
        err instanceof Error
          ? err.message
          : m.tracking_toast_save_project_failed(),
      );
    } finally {
      setSavingToProject(false);
    }
  };

  const handleMarkDeepReading = (item: TrackingDeliveryItem) => {
    if (item.status === "unread" || item.status === "viewed") {
      void updateDeliveryStatus(baseUrl, item.id, "deep_reading")
        .then(() =>
          queryClient.invalidateQueries({
            queryKey: ["paper-tracking", "article"],
          }),
        )
        .catch(() => {});
    }
  };

  const handleToggleBookmark = async (item: TrackingDeliveryItem) => {
    setBusyPaperId(item.arxivBaseId);
    const nextStatus = item.status === "bookmarked" ? "viewed" : "bookmarked";
    try {
      await updateDeliveryStatus(baseUrl, item.id, nextStatus);
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "article"],
      });
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_action_failed(),
      );
    } finally {
      setBusyPaperId(null);
    }
  };

  const handleAddSeedFromDrawer = async (item: TrackingDeliveryItem) => {
    if (!activeSub) return;
    setBusyPaperId(item.arxivBaseId);
    try {
      await addSeedToSubscription(baseUrl, activeSub.id, item.arxivBaseId);
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "subscriptions"],
      });
      showToast(
        "ok",
        m.tracking_toast_seed_added({ id: item.arxivBaseId }),
      );
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_seed_add_failed(),
      );
    } finally {
      setBusyPaperId(null);
    }
  };

  const handleUpvote = async (item: TrackingDeliveryItem) => {
    if (!activeSub) return;
    setBusyPaperId(item.arxivBaseId);
    try {
      await submitTrackingFeedback(baseUrl, {
        subscriptionId: activeSub.id,
        arxivBaseId: item.arxivBaseId,
        signalScope: "ranking_active",
        eventType: "upvote",
      });
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "article"],
      });
      showToast("ok", m.tracking_toast_upvote_ok());
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_submit_failed(),
      );
    } finally {
      setBusyPaperId(null);
    }
  };

  const handleDownvote = async (
    item: TrackingDeliveryItem,
    reason: DownvoteReason,
  ) => {
    if (!activeSub) return;
    setBusyPaperId(item.arxivBaseId);
    try {
      await submitTrackingFeedback(baseUrl, {
        subscriptionId: activeSub.id,
        arxivBaseId: item.arxivBaseId,
        signalScope: "ranking_active",
        eventType: "downvote",
        reasonTag: reason,
      });
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "article"],
      });
      showToast(
        "ok",
        reason === "incremental"
          ? m.tracking_toast_downvote_novelty()
          : m.tracking_toast_downvote_ok(),
      );
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_submit_failed(),
      );
    } finally {
      setBusyPaperId(null);
    }
  };

  const handleRequestBlockTopic = (item: TrackingDeliveryItem) => {
    setBlockDialog({ item, phrase: "", loading: true });
    void extractBlockTopicPhrase(baseUrl, item.arxivBaseId)
      .then((res) => {
        setBlockDialog((prev) =>
          prev ? { ...prev, phrase: res.phrase, loading: false } : null,
        );
      })
      .catch(() => {
        setBlockDialog((prev) =>
          prev
            ? {
                ...prev,
                phrase: item.tags[0] || item.paper.title.slice(0, 18),
                loading: false,
              }
            : null,
        );
      });
  };

  const confirmBlockTopic = async () => {
    if (!activeSub || !blockDialog || !blockDialog.phrase.trim()) return;
    const { item, phrase } = blockDialog;
    setBusyPaperId(item.arxivBaseId);
    setBlockDialog(null);
    try {
      await submitTrackingFeedback(baseUrl, {
        subscriptionId: activeSub.id,
        arxivBaseId: item.arxivBaseId,
        signalScope: "ranking_active",
        eventType: "block_topic",
        reasonTag: "block_topic",
        blockPhrase: phrase.trim(),
      });
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "article"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "subscriptions"],
      });
      showToast(
        "ok",
        m.tracking_toast_block_added({ phrase: phrase.trim() }),
      );
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? err.message : m.tracking_toast_block_failed(),
      );
    } finally {
      setBusyPaperId(null);
    }
  };

  const meta = metaQuery.data;
  const bundle = articleQuery.data;
  const article = bundle?.article || null;
  const entries = bundle?.entries || [];
  const historyVersions = bundle?.historyVersions || [];
  const latestVersion = bundle?.latestVersion ?? article?.version ?? null;
  const viewingVersion = bundle?.viewingVersion ?? article?.version ?? null;
  const isHistorical = Boolean(bundle?.isHistorical);
  const citationsById = bundle?.citationsById || {};
  const citationIndex = article?.citationIndex || {};
  const latestRun = bundle?.latestRun || null;
  const activeJob = bundle?.activeJob || null;
  const isJobRunning = activeJob?.status === "running";
  const maxTrackers = meta?.limits.maxTrackers ?? 3;
  const libraryCount = Object.keys(citationsById).length;
  const articleLoading =
    articleQuery.isLoading || (Boolean(activeSub) && articleQuery.isPending);

  useEffect(() => {
    if (!isJobRunning || !activeJob?.startedAt) {
      setElapsedSec(0);
      return;
    }
    const startMs = new Date(activeJob.startedAt).getTime();
    const update = () => {
      setElapsedSec(
        Math.max(0, Math.floor((Date.now() - startMs) / 1000)),
      );
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [isJobRunning, activeJob?.startedAt]);

  useEffect(() => {
    if (!activeSub) return;
    const prev = prevJobRef.current;
    const curStatus = activeJob?.status || "idle";
    if (
      prev &&
      prev.subId === activeSub.id &&
      prev.status === "running" &&
      curStatus !== "running" &&
      curStatus !== "failed"
    ) {
      void queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "subscriptions"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "meta"],
      });
      if (article) {
        showToast("ok", m.tracking_toast_article_updated());
      }
    }
    prevJobRef.current = { subId: activeSub.id, status: curStatus };
  }, [activeSub?.id, activeJob?.status, article?.version]);

  const formatElapsed = (sec: number) => {
    const m_ = Math.floor(sec / 60);
    const s = sec % 60;
    return m_ > 0
      ? m.tracking_elapsed_min_sec({ m: m_, s: String(s).padStart(2, "0") })
      : m.tracking_elapsed_sec({ s });
  };

  const stageIndex =
    activeJob?.stage === "writing"
      ? 2
      : activeJob?.stage === "screening"
        ? 1
        : 0;

  return (
    <PlatformFrame title={m.tracking_page_title()}>
      <main className="min-h-0 flex-1 overflow-y-auto px-7 py-8 [@media((max-width:_960px))]:px-5 max-sm:px-4">
        <div className="mx-auto max-w-220 space-y-6">
          {toast && (
            <div
              role="status"
              className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
                toast.kind === "error"
                  ? "border-accent-red bg-accent-red-subtle text-accent-red"
                  : "border-accent-green bg-accent-green-subtle text-accent-green"
              }`}
            >
              {toast.text}
            </div>
          )}

          {subsQuery.isLoading && (
            <div className="space-y-4">
              <div className="h-12 animate-pulse rounded-2xl border border-border-variant bg-surface/60" />
              <div className="h-56 animate-pulse rounded-2xl border border-border-variant bg-surface/60" />
              <div className="h-44 animate-pulse rounded-2xl border border-border-variant bg-surface/60" />
            </div>
          )}

          {subsQuery.error && (
            <section
              role="alert"
              className="flex items-start gap-3 rounded-xl border border-accent-amber bg-accent-amber-subtle px-5 py-4 text-sm text-text"
            >
              <AlertCircle
                size={18}
                className="mt-0.5 shrink-0 text-accent-amber"
              />
              <div>
                <div className="font-semibold">
                  {m.tracking_service_error_title()}
                </div>
                <p className="mt-1 mb-0 text-xs text-subtext">
                  {subsQuery.error instanceof Error
                    ? subsQuery.error.message
                    : m.tracking_service_error_hint()}
                </p>
              </div>
            </section>
          )}

          {/* Cold-start onboarding */}
          {subsQuery.isSuccess && subscriptions.length === 0 && (
            <div className="space-y-8 py-4">
              <header className="max-w-2xl">
                <h1 className="product-page-title m-0">
                  {m.tracking_page_title()}
                </h1>
                <p className="mt-2.5 mb-0 text-sm leading-relaxed text-subtext">
                  {m.tracking_page_subtitle()}
                </p>
                <div className="mt-5">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingSub(null);
                      setEditorTemplate(null);
                      setEditorSeedId(null);
                      setEditorOpen(true);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-hover"
                  >
                    <Plus size={16} aria-hidden="true" />
                    <span>{m.tracking_create_first_btn()}</span>
                  </button>
                </div>
              </header>

              {meta?.templates && meta.templates.length > 0 && (
                <section>
                  <div className="mb-3 flex items-center gap-1.5 text-sm font-semibold text-text">
                    <Sparkles
                      size={14}
                      className="text-primary"
                      aria-hidden="true"
                    />
                    <span>{m.tracking_templates_heading()}</span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {meta.templates.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => {
                          setEditingSub(null);
                          setEditorTemplate(tpl);
                          setEditorSeedId(null);
                          setEditorOpen(true);
                        }}
                        className="group flex cursor-pointer flex-col items-start rounded-2xl border border-border-variant bg-background p-5 text-start shadow-hairline transition-colors hover:border-primary hover:bg-surface/60"
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-text group-hover:text-primary">
                            {tpl.name}
                          </span>
                          <span className="text-xs text-muted">
                            {m.tracking_template_quota({
                              count: tpl.dailyQuota,
                            })}
                          </span>
                        </div>
                        <p className="mt-1.5 mb-3 text-xs leading-relaxed text-subtext">
                          {tpl.tagline}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {tpl.arxivCategories.slice(0, 3).map((cat) => (
                            <span
                              key={cat}
                              className="rounded-md bg-surface px-2 py-0.5 text-xs text-muted"
                            >
                              {cat}
                            </span>
                          ))}
                        </div>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}

          {/* Active living article workspace */}
          {subscriptions.length > 0 && activeSub && (
            <>
              {/* Tracker bar + actions */}
              <div className="flex flex-wrap items-center gap-2 border-b border-border-variant pb-4">
                <div className="flex flex-wrap items-center gap-2">
                  {subscriptions.map((sub) => {
                    const selected = sub.id === activeSub.id;
                    return (
                      <button
                        key={sub.id}
                        type="button"
                        onClick={() => setSelectedSubId(sub.id)}
                        className={`inline-flex cursor-pointer items-center gap-2 rounded-xl border px-3.5 py-1.5 text-sm transition-colors ${
                          selected
                            ? "border-primary bg-primary-subtle font-medium text-primary"
                            : "border-border-variant bg-background text-subtext hover:border-border hover:text-text"
                        }`}
                      >
                        <span
                          className={`size-1.5 rounded-full ${
                            sub.trackStatus === "paused"
                              ? "bg-accent-amber"
                              : "bg-accent-green"
                          }`}
                        />
                        <span>{sub.name}</span>
                      </button>
                    );
                  })}
                  {subscriptions.length < maxTrackers && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingSub(null);
                        setEditorTemplate(null);
                        setEditorSeedId(null);
                        setEditorOpen(true);
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-xl border border-dashed border-border bg-transparent px-2.5 py-1.5 text-xs text-subtext transition-colors hover:border-primary hover:text-primary"
                    >
                      <Plus size={13} aria-hidden="true" />
                      <span>
                        {m.tracking_new_btn({
                          count: subscriptions.length,
                          max: maxTrackers,
                        })}
                      </span>
                    </button>
                  )}
                </div>

                <div className="ms-auto flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => openDrawerTab("history")}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext hover:border-border hover:text-text"
                  >
                    <History size={12} aria-hidden="true" />
                    <span className="tabular-nums">
                      {m.tracking_history_btn({ count: historyVersions.length })}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openDrawerTab("library")}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext hover:border-border hover:text-text"
                  >
                    <Library size={12} aria-hidden="true" />
                    <span className="tabular-nums">
                      {m.tracking_library_btn({ count: libraryCount })}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTogglePause(activeSub)}
                    title={
                      activeSub.trackStatus === "paused"
                        ? m.tracking_resume_title()
                        : m.tracking_pause_title()
                    }
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext hover:border-border hover:text-text"
                  >
                    {activeSub.trackStatus === "paused" ? (
                      <>
                        <Play size={12} />
                        <span>{m.tracking_resume_btn()}</span>
                      </>
                    ) : (
                      <>
                        <Pause size={12} />
                        <span>{m.tracking_pause_btn()}</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingSub(activeSub);
                      setEditorTemplate(null);
                      setEditorSeedId(null);
                      setEditorOpen(true);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1.5 text-xs text-subtext hover:border-border hover:text-text"
                  >
                    <SlidersHorizontal size={12} />
                    <span>{m.tracking_rules_btn()}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteConfirmSub(activeSub)}
                    aria-label={m.tracking_delete_aria()}
                    className="inline-flex cursor-pointer items-center justify-center rounded-lg border border-border-variant bg-background p-1.5 text-muted hover:border-accent-red hover:text-accent-red"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              {articleLoading && (
                <div className="space-y-4">
                  <div className="h-56 animate-pulse rounded-2xl border border-border-variant bg-surface/60" />
                  <div className="h-44 animate-pulse rounded-2xl border border-border-variant bg-surface/60" />
                </div>
              )}

              {!articleLoading && articleQuery.isError && !article && (
                <section
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent-amber bg-accent-amber-subtle px-5 py-4 text-sm text-text"
                >
                  <div className="flex items-start gap-3">
                    <AlertCircle
                      size={18}
                      className="mt-0.5 shrink-0 text-accent-amber"
                    />
                    <div>
                      <div className="font-semibold">
                        {m.tracking_load_article_error()}
                      </div>
                      <p className="mt-1 mb-0 text-xs text-subtext">
                        {articleQuery.error instanceof Error
                          ? articleQuery.error.message
                          : m.tracking_load_article_hint()}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void articleQuery.refetch()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text hover:bg-surface"
                  >
                    <RefreshCw size={12} />
                    <span>{m.tracking_reload_btn()}</span>
                  </button>
                </section>
              )}

              {/* Automatic background generation progress card (first article) */}
              {!articleLoading && !article && isJobRunning && (
                <section className="rounded-2xl border border-border-variant bg-background px-7 py-8">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2 text-base font-semibold text-text">
                        <Loader2
                          size={16}
                          className="animate-spin text-primary"
                          aria-hidden="true"
                        />
                        <span>
                          {m.tracking_generating_title({
                            name: activeSub.name,
                          })}
                        </span>
                      </div>
                      <p className="m-0 text-xs text-subtext">
                        {activeJob?.stageMessage ||
                          m.tracking_generating_default_msg()}
                      </p>
                    </div>
                    <span className="rounded-lg bg-surface px-2.5 py-1 font-mono text-xs tabular-nums text-subtext">
                      {m.tracking_elapsed_label({
                        time: formatElapsed(elapsedSec),
                      })}
                    </span>
                  </div>

                  <ol className="mt-6 grid list-none grid-cols-1 gap-3 p-0 md:grid-cols-3">
                    {[
                      m.tracking_stage_sync(),
                      m.tracking_stage_screen(),
                      m.tracking_stage_write(),
                    ].map((label, idx) => {
                      const done = idx < stageIndex;
                      const current = idx === stageIndex;
                      return (
                        <li
                          key={label}
                          className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-3 ${
                            current
                              ? "border-primary bg-primary-subtle/40"
                              : done
                                ? "border-accent-green bg-accent-green-subtle/40"
                                : "border-border-variant bg-surface/40"
                          }`}
                        >
                          <span
                            className={`flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                              done
                                ? "bg-accent-green text-white"
                                : current
                                  ? "bg-primary text-white"
                                  : "bg-surface text-muted"
                            }`}
                          >
                            {done ? (
                              <Check size={11} />
                            ) : current ? (
                              <Loader2 size={11} className="animate-spin" />
                            ) : (
                              idx + 1
                            )}
                          </span>
                          <div className="min-w-0 text-xs font-semibold text-text">
                            {label}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              )}

              {/* Background job failure state when no article exists yet */}
              {!articleLoading &&
                !article &&
                !isJobRunning &&
                activeJob?.status === "failed" && (
                  <section
                    role="alert"
                    className="rounded-2xl border border-accent-amber bg-accent-amber-subtle px-6 py-6"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="flex items-start gap-3">
                        <AlertCircle
                          size={18}
                          className="mt-0.5 shrink-0 text-accent-amber"
                        />
                        <div>
                          <div className="text-sm font-semibold text-text">
                            {m.tracking_first_gen_failed()}
                          </div>
                          <p className="mt-1 mb-0 text-xs text-subtext">
                            {activeJob.error ||
                              m.tracking_first_gen_failed_hint()}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {(bundle?.pendingDeliveryCount ?? 0) > 0 ? (
                          <>
                            <button
                              type="button"
                              disabled={runningSub}
                              onClick={() =>
                                void handleSynthesizeOnly(activeSub.id)
                              }
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-white hover:bg-primary-hover disabled:opacity-50"
                            >
                              <Sparkles size={12} />
                              <span>{m.tracking_resynthesize_btn()}</span>
                            </button>
                            <button
                              type="button"
                              disabled={runningSub}
                              onClick={() =>
                                void handleRunUpdate(activeSub.id, false)
                              }
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text hover:bg-surface disabled:opacity-50"
                            >
                              <RefreshCw size={12} />
                              <span>{m.tracking_rescreen_write_btn()}</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={runningSub}
                            onClick={() =>
                              void handleRunUpdate(activeSub.id, true)
                            }
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-white hover:bg-primary-hover disabled:opacity-50"
                          >
                            <RefreshCw size={12} />
                            <span>{m.tracking_retry_attempt_btn()}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </section>
                )}

              {/* Empty / zero-match state */}
              {!articleLoading &&
                !articleQuery.isError &&
                !article &&
                !isJobRunning &&
                activeJob?.status !== "failed" && (
                  <section className="rounded-2xl border border-border-variant bg-background px-8 py-12 text-center">
                    <BookOpen
                      size={28}
                      className="mx-auto text-primary/70"
                      aria-hidden="true"
                    />
                    <h2 className="mt-4 mb-0 text-lg font-semibold text-text">
                      {bundle?.pendingDeliveryCount
                        ? m.tracking_empty_pending({
                            count: bundle.pendingDeliveryCount,
                          })
                        : latestRun && latestRun.selectedCount === 0
                          ? m.tracking_empty_zero_match({
                              count: latestRun.scannedCount,
                            })
                          : m.tracking_empty_not_started({
                              name: activeSub.name,
                            })}
                    </h2>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                      {bundle?.pendingDeliveryCount ? (
                        <button
                          type="button"
                          disabled={runningSub}
                          onClick={() => void handleSynthesizeOnly(activeSub.id)}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-5 py-2.5 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-50"
                        >
                          <Sparkles size={14} />
                          <span>{m.tracking_generate_now_btn()}</span>
                        </button>
                      ) : latestRun && latestRun.selectedCount === 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingSub(activeSub);
                            setEditorTemplate(null);
                            setEditorSeedId(null);
                            setEditorOpen(true);
                          }}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-5 py-2.5 text-sm font-medium text-white hover:bg-primary-hover"
                        >
                          <SlidersHorizontal size={14} />
                          <span>{m.tracking_adjust_rules_btn()}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={runningSub}
                        onClick={() => void handleRunUpdate(activeSub.id, true)}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-border bg-background px-4 py-2.5 text-sm font-medium text-text hover:bg-surface disabled:opacity-50"
                      >
                        <RefreshCw size={14} />
                        <span>
                          {latestRun && latestRun.selectedCount === 0
                            ? m.tracking_check_new_btn()
                            : m.tracking_start_pipeline_btn()}
                        </span>
                      </button>
                    </div>
                  </section>
                )}

              {/* Living Field Synthesis Article */}
              {!articleLoading && article && (
                <article className="space-y-10 pb-12">
                  {isJobRunning && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary bg-primary-subtle/40 px-4 py-2.5 text-xs text-text">
                      <div className="flex items-center gap-2">
                        <Loader2
                          size={13}
                          className="animate-spin text-primary"
                        />
                        <span className="font-medium">
                          {activeJob?.stageMessage ||
                            m.tracking_bg_updating_default()}
                        </span>
                      </div>
                      <span className="font-mono tabular-nums text-subtext">
                        {m.tracking_elapsed_label({
                          time: formatElapsed(elapsedSec),
                        })}
                      </span>
                    </div>
                  )}

                  {!isJobRunning && activeJob?.status === "failed" && (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber bg-accent-amber-subtle px-4 py-2.5 text-xs text-text"
                    >
                      <div className="flex items-center gap-2">
                        <AlertCircle size={13} className="text-accent-amber" />
                        <span>
                          {m.tracking_bg_update_failed({
                            error:
                              activeJob.error || m.tracking_please_retry_later(),
                          })}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(bundle?.pendingDeliveryCount ?? 0) > 0 ? (
                          <>
                            <button
                              type="button"
                              disabled={runningSub}
                              onClick={() =>
                                void handleSynthesizeOnly(activeSub.id)
                              }
                              className="cursor-pointer rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-primary hover:bg-surface disabled:opacity-50"
                            >
                              {m.tracking_retry_write_btn()}
                            </button>
                            <button
                              type="button"
                              disabled={runningSub}
                              onClick={() =>
                                void handleRunUpdate(activeSub.id, false)
                              }
                              className="cursor-pointer rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-text hover:bg-surface disabled:opacity-50"
                            >
                              {m.tracking_rescreen_btn()}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={runningSub}
                            onClick={() =>
                              void handleRunUpdate(activeSub.id, true)
                            }
                            className="cursor-pointer rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-primary hover:bg-surface disabled:opacity-50"
                          >
                            {m.tracking_retry()}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {isHistorical && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber bg-accent-amber-subtle px-4 py-2.5 text-xs text-text">
                      <div className="flex flex-wrap items-center gap-2">
                        <History size={13} className="text-accent-amber" />
                        <span className="font-medium">
                          {m.tracking_viewing_history({
                            version: article.version,
                          })}
                        </span>
                        {article.lastBatchDate && (
                          <span className="text-subtext">
                            {m.tracking_updated_on({
                              date: article.lastBatchDate,
                            })}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedVersion(null)}
                        className="cursor-pointer rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-primary hover:bg-surface"
                      >
                        {m.tracking_back_to_latest({
                          version: latestVersion ?? article.version,
                        })}
                      </button>
                    </div>
                  )}

                  {/* Editorial Header */}
                  <header className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                        <button
                          type="button"
                          title={m.tracking_view_history_title()}
                          onClick={() => openDrawerTab("history")}
                          className="cursor-pointer rounded-md bg-primary-subtle px-2 py-0.5 font-mono font-semibold text-primary transition-colors hover:bg-primary hover:text-white"
                        >
                          v{article.version}
                        </button>
                        <span className="tabular-nums">
                          {m.tracking_meta_updates({
                            count: article.totalUpdates,
                          })}
                        </span>
                        <span className="text-border">·</span>
                        <span className="tabular-nums">
                          {m.tracking_meta_papers({
                            count: article.totalPapersIntegrated,
                          })}
                        </span>
                        {article.lastBatchDate && (
                          <>
                            <span className="text-border">·</span>
                            <span className="tabular-nums">
                              {m.tracking_meta_last_updated({
                                date: article.lastBatchDate,
                              })}
                            </span>
                          </>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => openDrawerTab("audit")}
                        className="cursor-pointer text-xs text-muted underline-offset-4 hover:text-primary hover:underline"
                      >
                        {m.tracking_audit_link()}
                      </button>
                    </div>

                    <h1 className="m-0 text-3xl font-bold leading-tight tracking-tight text-pretty text-text max-sm:text-2xl">
                      {article.title}
                    </h1>
                    {article.subtitle && (
                      <p className="m-0 text-base leading-relaxed text-pretty text-subtext">
                        {article.subtitle}
                      </p>
                    )}

                    {/* Compact article toolbar */}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={runningSub || isJobRunning}
                        onClick={() => void handleRunUpdate(activeSub.id, true)}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-primary-hover disabled:opacity-50"
                      >
                        {runningSub || isJobRunning ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        <span>
                          {runningSub || isJobRunning
                            ? m.tracking_updating_btn()
                            : m.tracking_update_now_btn()}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleLaunchSession(
                            buildArticleDiscussionPrompt(activeSub, article),
                          )
                        }
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text transition-colors hover:bg-surface"
                      >
                        <MessageSquare size={13} className="text-primary" />
                        <span>{m.tracking_discuss_article_btn()}</span>
                      </button>
                      <button
                        type="button"
                        disabled={savingToProject}
                        onClick={() => void handleSaveToProject()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border-variant bg-background px-3 py-1.5 text-xs text-subtext transition-colors hover:border-border hover:text-text disabled:opacity-50"
                      >
                        {savingToProject ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <FolderPlus size={13} />
                        )}
                        <span>{m.tracking_save_to_project_btn()}</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleExportMarkdown}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border-variant bg-background px-3 py-1.5 text-xs text-subtext transition-colors hover:border-border hover:text-text"
                      >
                        <Download size={13} />
                        <span>{m.tracking_export_md_btn()}</span>
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 border-t border-border-variant pt-3 text-xs text-muted">
                      <span>{m.tracking_boundary_label()}</span>
                      {activeSub.arxivCategories.slice(0, 4).map((cat) => (
                        <span
                          key={cat}
                          className="rounded-md bg-surface px-1.5 py-0.5 text-subtext"
                        >
                          {cat}
                        </span>
                      ))}
                      <span className="ms-1 tabular-nums">
                        {m.tracking_seed_count({
                          count: activeSub.seedPaperIds.length,
                        })}
                      </span>
                      <span className="text-border">·</span>
                      <span className="tabular-nums">
                        {m.tracking_exclude_count({
                          count: activeSub.negativeFilters.length,
                        })}
                      </span>
                    </div>
                  </header>

                  {/* Executive Overview */}
                  <section className="rounded-2xl border border-border-variant bg-surface/50 px-7 py-6">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-primary">
                        {m.tracking_section_overview()}
                      </span>
                    </div>
                    <ArticleProseRenderer
                      text={article.executiveOverview}
                      citationIndex={citationIndex}
                      citationsById={citationsById}
                      onSelectPaper={openCitationDrawer}
                    />
                  </section>

                  {/* Key Threads */}
                  {article.keyThreads.length > 0 && (
                    <section className="space-y-4">
                      <h2 className="m-0 text-xl font-semibold text-text">
                        {m.tracking_section_threads()}
                      </h2>
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        {article.keyThreads.map((thread, idx) => (
                          <div
                            key={idx}
                            className="flex flex-col rounded-2xl border border-border-variant bg-background p-5 shadow-hairline"
                          >
                            <h3 className="m-0 text-base font-semibold leading-snug text-text">
                              {thread.heading}
                            </h3>
                            <p className="mt-2.5 mb-0 text-sm leading-7 text-pretty text-subtext">
                              <InlineCitedText
                                text={thread.summary}
                                citationIndex={citationIndex}
                                citationsById={citationsById}
                                onSelectPaper={openCitationDrawer}
                              />
                            </p>
                            {thread.takeaways.length > 0 && (
                              <ul className="mt-3 mb-0 space-y-1.5 border-t border-border-variant ps-4 pt-3 text-xs leading-relaxed text-text">
                                {thread.takeaways.map((tk, tIdx) => (
                                  <li key={tIdx}>
                                    <InlineCitedText
                                      text={tk}
                                      citationIndex={citationIndex}
                                      citationsById={citationsById}
                                      onSelectPaper={openCitationDrawer}
                                    />
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Open Questions */}
                  {article.openQuestions.length > 0 && (
                    <section className="space-y-3">
                      <h2 className="m-0 text-xl font-semibold text-text">
                        {m.tracking_section_questions()}
                      </h2>
                      <div className="divide-y divide-border-variant overflow-hidden rounded-2xl border border-border-variant bg-background">
                        {article.openQuestions.map((oq, idx) => (
                          <div
                            key={idx}
                            className="flex flex-wrap items-start justify-between gap-4 px-5 py-4"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="text-sm font-semibold leading-snug text-pretty text-text">
                                <InlineCitedText
                                  text={oq.question}
                                  citationIndex={citationIndex}
                                  citationsById={citationsById}
                                  onSelectPaper={openCitationDrawer}
                                />
                              </div>
                              {oq.context && (
                                <p className="m-0 text-xs leading-relaxed text-subtext">
                                  <InlineCitedText
                                    text={oq.context}
                                    citationIndex={citationIndex}
                                    citationsById={citationsById}
                                    onSelectPaper={openCitationDrawer}
                                  />
                                </p>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                handleLaunchSession(
                                  buildArticleDiscussionPrompt(
                                    activeSub,
                                    article,
                                    oq.question,
                                  ),
                                )
                              }
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1.5 text-xs font-medium text-primary transition-colors hover:border-primary hover:bg-primary-subtle"
                            >
                              <MessageSquare size={12} />
                              <span>
                                {m.tracking_discuss_question_btn()}
                              </span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Chronological Progress Chronicle */}
                  <section className="space-y-5 border-t border-border-variant pt-8">
                    <div className="flex flex-wrap items-end justify-between gap-2">
                      <h2 className="m-0 text-xl font-semibold text-text">
                        {m.tracking_section_chronicle()}
                      </h2>
                      {latestRun && latestRun.selectedCount === 0 && (
                        <span className="rounded-lg bg-surface px-2.5 py-1 text-xs text-muted">
                          {m.tracking_recent_scan_empty({
                            count: latestRun.scannedCount,
                          })}
                        </span>
                      )}
                    </div>

                    <div className="space-y-8 border-s border-border-variant ps-6 max-sm:ps-4">
                      {entries.map((entry, idx) => (
                        <div key={entry.id} className="relative space-y-4">
                          <span
                            className={`absolute -start-[29px] top-1.5 size-2.5 rounded-full border-2 border-background max-sm:-start-[21px] ${
                              idx === 0 ? "bg-primary" : "bg-border-strong"
                            }`}
                            aria-hidden="true"
                          />
                          <header className="space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                              <span className="font-mono font-semibold tabular-nums text-text">
                                {m.tracking_entry_number({
                                  num: String(entry.entryNumber).padStart(
                                    2,
                                    "0",
                                  ),
                                })}
                              </span>
                              <span className="tabular-nums">
                                {entry.batchDate}
                              </span>
                              {idx === 0 && (
                                <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
                                  {m.tracking_entry_latest()}
                                </span>
                              )}
                              <span className="rounded bg-surface px-1.5 py-0.5 tabular-nums text-subtext">
                                {m.tracking_entry_papers_count({
                                  count: entry.paperIds.length,
                                })}
                              </span>
                            </div>
                            <h3 className="m-0 text-xl font-bold leading-snug text-pretty text-text">
                              {entry.headline}
                            </h3>
                          </header>

                          {entry.deltaSummary && (
                            <p className="m-0 rounded-xl bg-highlight/55 px-4 py-3 text-sm leading-relaxed text-pretty text-text">
                              <InlineCitedText
                                text={entry.deltaSummary}
                                citationIndex={citationIndex}
                                citationsById={citationsById}
                                onSelectPaper={openCitationDrawer}
                              />
                            </p>
                          )}

                          <div className="space-y-6">
                            {entry.sections.map((sec, sIdx) => (
                              <div key={sIdx} className="space-y-2.5">
                                <h4 className="m-0 text-lg font-semibold text-text">
                                  {sec.heading}
                                </h4>
                                <ArticleProseRenderer
                                  text={sec.body}
                                  citationIndex={citationIndex}
                                  citationsById={citationsById}
                                  onSelectPaper={openCitationDrawer}
                                  compact
                                />
                              </div>
                            ))}
                          </div>

                          {/* Footnote strip for this chronicle entry */}
                          {entry.paperIds.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 border-t border-border-variant pt-3">
                              <span className="me-1 text-xs text-muted">
                                {m.tracking_entry_refs_label()}
                              </span>
                              {entry.paperIds.map((pid) => {
                                const num = citationIndex[pid];
                                const cited = citationsById[pid];
                                if (!cited) return null;
                                return (
                                  <button
                                    key={pid}
                                    type="button"
                                    title={cited.paper.title}
                                    onClick={() => openCitationDrawer(pid)}
                                    className="inline-flex max-w-60 cursor-pointer items-center gap-1 rounded-md border border-border-variant bg-surface px-2 py-0.5 text-xs text-subtext transition-colors hover:border-primary hover:bg-primary-subtle hover:text-primary"
                                  >
                                    <span className="font-mono font-medium tabular-nums text-primary">
                                      [{num ?? "?"}]
                                    </span>
                                    <span className="truncate">
                                      {cited.paper.title}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                </article>
              )}
            </>
          )}
        </div>
      </main>

      <ArticleEvidenceDrawer
        open={drawerOpen}
        tab={drawerTab}
        selectedPaperId={selectedPaperId}
        citationIndex={citationIndex}
        citationsById={citationsById}
        seedPaperIds={activeSub?.seedPaperIds || []}
        historyVersions={historyVersions}
        viewingVersion={viewingVersion}
        latestVersion={latestVersion}
        latestRun={latestRun}
        deepLitWebUrl={deepLitWebUrl}
        deepLitSsoLogin={deepLitSsoLogin}
        busy={Boolean(busyPaperId && busyPaperId === selectedPaperId)}
        onTabChange={setDrawerTab}
        onSelectPaper={(pid) => {
          setSelectedPaperId(pid);
          setDrawerTab("paper");
        }}
        onSelectVersion={(ver) => setSelectedVersion(ver)}
        onClose={() => setDrawerOpen(false)}
        onLaunchSession={handleLaunchSession}
        onMarkDeepReading={handleMarkDeepReading}
        onToggleBookmark={(it) => void handleToggleBookmark(it)}
        onAddSeed={(it) => void handleAddSeedFromDrawer(it)}
        onUpvote={(it) => void handleUpvote(it)}
        onDownvote={(it, r) => void handleDownvote(it, r)}
        onRequestBlockTopic={handleRequestBlockTopic}
      />

      <TrackerEditorModal
        open={editorOpen}
        baseUrl={baseUrl}
        editing={editingSub}
        initialTemplate={editorTemplate}
        initialSeedId={editorSeedId}
        categories={meta?.categories || []}
        quickExcludes={meta?.quickExcludes || []}
        templates={meta?.templates || []}
        maxSeeds={meta?.limits.maxSeeds ?? 10}
        saving={savingSub}
        onClose={() => {
          setEditorOpen(false);
          setEditorSeedId(null);
        }}
        onSave={handleSaveSubscription}
      />

      {deleteConfirmSub && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-modal-backdrop p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setDeleteConfirmSub(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-border bg-background p-5 shadow-modal"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-text">
              <Trash2 size={16} className="text-accent-red" />
              <span>{m.tracking_delete_modal_title()}</span>
            </div>
            <p className="mt-2 mb-4 text-xs leading-relaxed text-subtext">
              {m.tracking_delete_modal_desc({ name: deleteConfirmSub.name })}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmSub(null)}
                className="cursor-pointer rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-text hover:bg-surface"
              >
                {m.tracking_cancel()}
              </button>
              <button
                type="button"
                onClick={() => void confirmDeleteSub()}
                className="cursor-pointer rounded-lg bg-accent-red px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90"
              >
                {m.tracking_delete_confirm_btn()}
              </button>
            </div>
          </div>
        </div>
      )}

      {blockDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-modal-backdrop p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setBlockDialog(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-border bg-background p-5 shadow-modal"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-text">
              <ShieldAlert size={16} className="text-accent-red" />
              <span>{m.tracking_block_modal_title()}</span>
            </div>
            <p className="mt-2 mb-3 text-xs leading-relaxed text-subtext">
              {m.tracking_block_modal_desc()}
            </p>
            <input
              type="text"
              disabled={blockDialog.loading}
              value={blockDialog.phrase}
              onChange={(e) =>
                setBlockDialog((prev) =>
                  prev ? { ...prev, phrase: e.target.value } : null,
                )
              }
              placeholder={
                blockDialog.loading
                  ? m.tracking_block_extracting()
                  : m.tracking_block_placeholder()
              }
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-text focus-visible:border-primary focus-visible:outline-none"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBlockDialog(null)}
                className="cursor-pointer rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-text hover:bg-surface"
              >
                {m.tracking_cancel()}
              </button>
              <button
                type="button"
                disabled={blockDialog.loading || !blockDialog.phrase.trim()}
                onClick={() => void confirmBlockTopic()}
                className="cursor-pointer rounded-lg bg-accent-red px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {m.tracking_block_confirm_btn()}
              </button>
            </div>
          </div>
        </div>
      )}
    </PlatformFrame>
  );
}
