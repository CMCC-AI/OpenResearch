import { useState } from "react";
import { m } from "../paraglide/messages.js";
import { useQueryClient } from "@tanstack/react-query";
import { modelLabel, switchResearchModel, type ChatSession } from "../api";
import { getChatMessagesQuery, listChatSessionsQuery } from "../queries/chat";
import { workspaceKey } from "../queries/client";
import type { ResearchStudy } from "../research";
import { ModelPicker, type ModelSelection } from "./ModelPicker";
import { Badge, Button, showAlert, Spinner } from "./ui";

/** A quota-exhausted model stops the whole study. This card is the recovery
 * path: it switches the lead's model (experts that inherit follow), clears the
 * block, resumes the study and lets the server start the continuation turn. */
export function ModelQuotaCard({ study, session, onSwitched }: { study: ResearchStudy; session?: ChatSession; onSwitched?: (selection: ModelSelection) => void }) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const block = study.modelBlock;
  if (!block || study.status === "stopped") return null;

  const current: ModelSelection | null = picked ?? (session ? {
    harness: session.harness,
    model: session.model,
    serviceTier: session.serviceTier,
    permissionMode: session.permissionMode,
    reasoningLevel: session.reasoningLevel,
  } : null);
  const blocked = block.model ? modelLabel(block.model) : m.model_quota_current();
  // 只有 opencode 有可选的模型目录；其他 harness（以及额度定期重置的场景）
  // 走“沿用当前模型”的恢复：服务端空 model 即只清阻断继续。
  const pickable = session?.harness === "opencode";

  const submit = async () => {
    if (working) return;
    if (pickable && !current?.model) return;
    setWorking(true);
    setError(null);
    try {
      const result = await switchResearchModel(study.id, {
        model: current?.model ?? "",
        serviceTier: current?.serviceTier ?? null,
        reasoningLevel: current?.reasoningLevel ?? null,
      });
      void queryClient.invalidateQueries({ queryKey: workspaceKey("researchStudy", study.sessionId) });
      void queryClient.invalidateQueries({ queryKey: listChatSessionsQuery(study.projectId).queryKey });
      void queryClient.invalidateQueries({ queryKey: getChatMessagesQuery(study.sessionId).queryKey });
      // 沿用原模型的恢复不改变任何选择，不写 preferred-agent 状态。
      if (pickable && current) onSwitched?.(current);
      if (result.resumeError) showAlert(m.model_quota_resume_err({ error: result.resumeError }), "error");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  return (
    <section
      aria-label={m.model_quota_aria()}
      className="model-quota-card mb-2 flex flex-col gap-2 rounded-lg border border-border bg-background p-3 shadow-control"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="error" size="small">{m.model_quota_badge()}</Badge>
        <strong className="text-sm font-medium text-text">{m.model_quota_title()}</strong>
      </div>
      <p className="m-0 text-sm text-subtext">
        {m.model_quota_blocked({ model: blocked })}
        {pickable ? m.model_quota_pickable_hint() : m.model_quota_reset_hint()}
      </p>
      {pickable ? (
        <div className="flex flex-wrap items-center gap-2">
          <ModelPicker value={current} onSelect={setPicked} lockHarness />
          <Button
            variant="primary"
            size="small"
            disabled={!current?.model || working}
            onClick={() => void submit()}
          >
            {working && <Spinner aria-hidden="true" />}
            {m.model_quota_switch_btn()}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="small" disabled={working} onClick={() => void submit()}>
            {working && <Spinner aria-hidden="true" />}
            {m.model_quota_retry_btn()}
          </Button>
        </div>
      )}
      {error && <p role="alert" className="m-0 text-xs text-accent-red">{error}</p>}
    </section>
  );
}
