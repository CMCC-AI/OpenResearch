import { deleteChatSession, endResearchStudy, getResearchStudy, HttpResponseError } from "./api";

/**
 * Returns true when deleting a session was rejected because an associated research
 * study is still active. Prefers the structured `RESEARCH_ACTIVE` error code and
 * falls back to bilingual message matching for backward compatibility.
 */
export const researchBlocksSessionDelete = (errorOrMessage: unknown): boolean => {
  if (errorOrMessage instanceof HttpResponseError && errorOrMessage.code === "RESEARCH_ACTIVE") {
    return true;
  }
  const message =
    typeof errorOrMessage === "string"
      ? errorOrMessage
      : errorOrMessage instanceof Error
        ? errorOrMessage.message
        : "";
  if (message.includes("\u7814\u7a76\u8fd8\u6ca1\u7ed3\u675f")) return true; // i18n-legacy-cjk
  const lower = message.toLowerCase();
  return lower.includes("active research") || lower.includes("research study is still active");
};

/**
 * 结束会话关联的研究后再删除会话。
 * 结束研究有副作用（专家任务不再自动开始、不能再修订计划），调用方必须先取得用户同意。
 */
export async function deleteSessionEndingResearch(sessionId: string, personal = false) {
  // 研究读取要和删除走同一作用域：个人空间里的会话不能读到只读案例的快照。
  const { study } = await getResearchStudy(sessionId, undefined, personal);
  // 守卫触发时必然有研究；查不到就重试删除，让后端给出原始原因。
  if (!study) return deleteChatSession(sessionId, personal);
  await endResearchStudy(study.id, study.plans.at(-1)?.version ?? 0);
  return deleteChatSession(sessionId, personal);
}
