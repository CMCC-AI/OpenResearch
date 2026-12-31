import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Pin } from "lucide-react";
import { m } from "../../paraglide/messages.js";
import { useOptionalAuthSession } from "../AuthSession";
import {
  addSeedToSubscription,
  fetchTrackingSubscriptions,
  trackingBaseUrl,
} from "./trackingApi";

interface AddToTrackingSeedButtonProps {
  arxivId: string;
  compact?: boolean;
}

function normalizeBareId(raw: string): string {
  return raw.replace(/^arxiv:\s*/i, "").replace(/v\d+$/i, "").trim();
}

export function AddToTrackingSeedButton({
  arxivId,
  compact = false,
}: AddToTrackingSeedButtonProps) {
  const auth = useOptionalAuthSession();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const canQuery = Boolean(auth?.user && auth.canAccessResearch);
  const baseUrl = trackingBaseUrl(auth?.accountUrl || "", auth?.sessionSource);
  const bareId = normalizeBareId(arxivId);

  const subsQuery = useQuery({
    queryKey: ["paper-tracking", "subscriptions", baseUrl],
    queryFn: ({ signal }) => fetchTrackingSubscriptions(baseUrl, signal),
    enabled: canQuery && open,
    staleTime: 60_000,
    retry: false,
  });

  if (!bareId) return null;

  const handleAdd = async (subscriptionId: string, name: string) => {
    setAddingId(subscriptionId);
    setNotice(null);
    try {
      await addSeedToSubscription(baseUrl, subscriptionId, bareId);
      await queryClient.invalidateQueries({
        queryKey: ["paper-tracking", "subscriptions"],
      });
      setNotice(m.tracking_seed_added({ name }));
      setTimeout(() => {
        setOpen(false);
        setNotice(null);
      }, 1100);
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : m.tracking_seed_add_failed(),
      );
    } finally {
      setAddingId(null);
    }
  };

  return (
    <div className="relative inline-flex" ref={containerRef}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (!canQuery) {
            void navigate({ to: "/tracking", search: { seed: bareId } });
            return;
          }
          setOpen((v) => !v);
        }}
        title={m.tracking_seed_btn_title()}
        className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-variant bg-background text-subtext transition-colors hover:border-primary hover:text-primary ${
          compact ? "px-2 py-1 text-xs" : "px-2.5 py-1.5 text-xs"
        }`}
      >
        <Pin size={12} aria-hidden="true" />
        <span>{m.tracking_seed_btn_label()}</span>
      </button>

      {open && (
        <div
          role="menu"
          onClick={(e) => e.stopPropagation()}
          className="absolute end-0 bottom-full z-30 mb-1.5 w-60 rounded-xl border border-border bg-background p-2 shadow-popover"
        >
          <div className="px-2 pb-1.5 text-xs font-medium text-subtext">
            {m.tracking_seed_menu_title()}
          </div>
          {subsQuery.isLoading ? (
            <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted">
              <Loader2 size={12} className="animate-spin" />
              <span>{m.tracking_seed_loading()}</span>
            </div>
          ) : subsQuery.data?.subscriptions.length ? (
            <div className="space-y-1">
              {subsQuery.data.subscriptions.map((sub) => {
                const already = sub.seedPaperIds.includes(bareId);
                return (
                  <button
                    key={sub.id}
                    type="button"
                    disabled={already || addingId === sub.id}
                    onClick={() => void handleAdd(sub.id, sub.name)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-start text-xs text-text transition-colors hover:bg-surface disabled:cursor-default disabled:opacity-60"
                  >
                    <span className="truncate">{sub.name}</span>
                    {already ? (
                      <Check size={12} className="shrink-0 text-accent-green" />
                    ) : addingId === sub.id ? (
                      <Loader2 size={12} className="shrink-0 animate-spin" />
                    ) : (
                      <span className="shrink-0 text-muted">
                        {sub.seedPaperIds.length}/10
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                void navigate({ to: "/tracking", search: { seed: bareId } });
              }}
              className="flex w-full cursor-pointer items-center justify-center rounded-lg bg-primary-subtle px-3 py-2 text-xs font-medium text-primary hover:bg-highlight"
            >
              {m.tracking_seed_create_first()}
            </button>
          )}
          {notice && (
            <div className="mt-1.5 rounded-md bg-surface px-2 py-1 text-xs text-subtext">
              {notice}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
