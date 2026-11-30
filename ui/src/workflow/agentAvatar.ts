import { appHref } from "../appBasePath.ts";
import { expertRoles } from "../research.ts";

/** 内置专家沿用科研专家团面板里的头像；自定义专家没有头像，返回 null，由调用方回退到通用图标。 */
export function agentAvatarSrc(agentId: string): string | null {
  return agentId in expertRoles ? appHref(`/research-experts/${agentId}.png`) : null;
}
