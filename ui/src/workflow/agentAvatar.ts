import { appHref } from "../appBasePath.ts";
import { expertRoles } from "../research.ts";

/** 自定义专家的头像池：从专家团头像里挑一批，按 id 哈希稳定分配，同一个专家每次看到的都是同一张。 */
const customAvatarPool = [
  "as-asset-auditor",
  "as-code-data-engineer",
  "as-evidence-writer",
  "as-experiment-designer",
  "as-experiment-diagnostician",
  "as-experiment-operator",
  "as-feasibility-advisor",
  "as-figure-citation-editor",
  "as-independent-reviewer",
  "as-intent-router",
  "as-literature-researcher",
  "as-literature-strategist",
  "as-methodology-designer",
  "as-outline-architect",
  "as-paper-evidence-analyst",
  "as-quality-citation-auditor",
  "as-research-package-curator",
  "as-research-planner",
  "as-research-synthesizer",
  "as-result-analyst",
];

/** djb2 哈希：只需要把 id 稳定映射到池子里的一张头像，不需要加密强度。 */
function hashId(id: string): number {
  let hash = 5381;
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash << 5) + hash + id.charCodeAt(index)) >>> 0;
  }
  return hash;
}

/** 内置专家沿用科研专家团面板里的头像；自定义专家从头像池里按 id 稳定挑一张，加载失败由调用方回退到通用图标。 */
export function agentAvatarSrc(agentId: string): string | null {
  const name = agentId in expertRoles
    ? agentId
    : customAvatarPool[hashId(agentId) % customAvatarPool.length];
  return appHref(`/research-experts/${name}.png`);
}
