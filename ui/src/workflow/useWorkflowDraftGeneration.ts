// AI 排流程的生成编排：一句话 → 阶段进度 → 流式节点预览 → 一次成稿。
// 状态挂在编排页（而不是小弹层）上，切到别的标签再回来不会丢掉正在跑的生成。
import { useCallback, useEffect, useRef, useState } from "react";
import { m } from "../paraglide/messages.js";
import { generateWorkflowDraft } from "../api";
import { createClientTurnId } from "../clientTurnId";
import { onWorkflowDraftDelta, onWorkflowDraftProgress, onWorkflowDraftReasoning, type WorkflowDraftStage } from "../events";
import { useClock } from "../useClock";
import { useLocale } from "../locale";
import {
  generatedToDraftInput,
  parsePartialTasks,
  type WorkflowDraftInput,
  type WorkflowTask,
} from "./model";

/** 生成状态条的阶段与文案；key 与后端 workflowDraft.progress 的 stage 一一对应。 */
export const WORKFLOW_DRAFT_STAGES = [
  { key: "inventory", get label() { return m.wf_gen_stage_inventory(); } },
  { key: "engine", get label() { return m.wf_gen_stage_engine(); } },
  { key: "writing", get label() { return m.wf_gen_stage_writing(); } },
  { key: "reviewing", get label() { return m.wf_gen_stage_reviewing(); } },
] as const;

export interface WorkflowDraftGeneration {
  running: boolean;
  stage: WorkflowDraftStage;
  /** 已等待秒数，生成期间每秒刷新。 */
  elapsed: number;
  /** 模型最新一小段思考（尾部，已压成一行）；为空时不显示。 */
  thinking: string;
  /** 流式到达、已能解析出完整字段的任务；为空时画布保持原样。 */
  previewTasks: WorkflowTask[];
  start: (intent: string) => void;
  stop: () => void;
}

export function useWorkflowDraftGeneration(options: {
  onGenerated: (draft: WorkflowDraftInput) => void;
  onError: (message: string) => void;
}): WorkflowDraftGeneration {
  const locale = useLocale();
  const [running, setRunning] = useState(false);
  const [stage, setStage] = useState<WorkflowDraftStage>("inventory");
  const [startedAt, setStartedAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [thinking, setThinking] = useState("");
  const [previewTasks, setPreviewTasks] = useState<WorkflowTask[]>([]);
  // 当前请求标识与取消句柄：新请求会顶掉旧请求，迟到的结果一律忽略。
  const requestRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // 回调放进 ref：调用方每次渲染新建函数，不该因此重开请求。
  const callbacks = useRef(options);
  callbacks.current = options;

  // 生成期间每秒刷新计时；结束即停（共享可见性门控时钟）。
  const now = useClock(1000, running);
  const liveElapsed = running ? Math.max(0, Math.floor((now - startedAt) / 1000)) : elapsed;

  // 卸载时取消还在跑的生成，服务端随之收尾。
  useEffect(() => () => abortRef.current?.abort(), []);

  const start = useCallback((intent: string) => {
    abortRef.current?.abort();
    const requestId = createClientTurnId();
    const controller = new AbortController();
    requestRef.current = requestId;
    abortRef.current = controller;
    setStage("inventory");
    setStartedAt(Date.now());
    setElapsed(0);
    setThinking("");
    setPreviewTasks([]);
    setRunning(true);

    const active = (id: string) => requestRef.current === id;
    const unsubscribeProgress = onWorkflowDraftProgress((event) => {
      if (!active(event.requestId)) return;
      setStage(event.stage);
      // 校验阶段不再有思考输出；正文开始后后端也会发空串，这里兜底。
      if (event.stage === "reviewing") setThinking("");
    });
    const unsubscribeReasoning = onWorkflowDraftReasoning((event) => {
      if (active(event.requestId)) setThinking(event.text);
    });
    // 同一帧内的多个快照只解析最后一个：每次都是按累计文本重算，丢中间态没有影响。
    let pending: string | null = null;
    let frame = 0;
    const flush = () => {
      frame = 0;
      if (pending === null) return;
      const text = pending;
      pending = null;
      if (active(requestId)) setPreviewTasks(parsePartialTasks(text));
    };
    const unsubscribeDelta = onWorkflowDraftDelta((event) => {
      if (!active(event.requestId)) return;
      pending = event.text;
      if (!frame) frame = window.requestAnimationFrame(flush);
    });

    void generateWorkflowDraft({ intent, locale, requestId }, controller.signal)
      .then((generated) => {
        if (active(requestId)) callbacks.current.onGenerated(generatedToDraftInput(generated));
      })
      .catch((error) => {
        // 用户主动停止或已被新请求顶掉：安静收尾，不弹错误。
        if (controller.signal.aborted || !active(requestId)) return;
        callbacks.current.onError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (requestRef.current !== requestId) return;
        unsubscribeProgress();
        unsubscribeReasoning();
        unsubscribeDelta();
        if (frame) window.cancelAnimationFrame(frame);
        requestRef.current = null;
        abortRef.current = null;
        setRunning(false);
        setThinking("");
        setPreviewTasks([]);
      });
  }, [locale]);

  const stop = useCallback(() => abortRef.current?.abort(), []);

  return { running, stage, elapsed: liveElapsed, thinking, previewTasks, start, stop };
}
