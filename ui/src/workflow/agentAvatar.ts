import { appHref } from "../appBasePath.ts";
import { expertRoles } from "../research.ts";

/** 自定义专家的专属头像池：与内置专家同风格的 3D 卡通人物头像，但人物造型和背景配色
 * 都是独立的一套，不会顶着某位内置专家的脸。新建/编辑时用户可以从中挑一张（存进
 * agent 的 icon 字段）；没挑的按 id 哈希稳定分配，每次看到同一张。
 * 新增头像请用 scripts/generate-agent-avatar.mjs 注册，避免漏改池子。 */
export const customAvatarPool = [
  "custom-01",
  "custom-02",
  "custom-03",
  "custom-04",
  "custom-05",
  "custom-06",
];

/** djb2 哈希：只需要把 id 稳定映射到池子里的一张头像，不需要加密强度。 */
function hashId(id: string): number {
  let hash = 5381;
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash << 5) + hash + id.charCodeAt(index)) >>> 0;
  }
  return hash;
}

/** 头像池条目的图片地址，供表单里的图标选择器直接渲染。 */
export function customAvatarSrc(name: string): string {
  return appHref(`/research-experts/${name}.png`);
}

/** 研究负责人（用户本人）的头像：与专家团同一套 3D 卡通风格，紫色底区别于内置专家。 */
export function researchLeadAvatarSrc(): string {
  return appHref("/research-experts/research-lead.png");
}

/** 内置专家沿用科研专家团面板里的卡通头像（as-*.png）；自定义专家优先用用户选定的
 * 头像池条目（icon），没选的从专属卡通头像池（custom-*.png）按 id 稳定挑一张。
 * 两类头像前缀不同，人物和配色也不重复，不会撞脸；加载失败由调用方回退到通用图标。 */
export function agentAvatarSrc(agentId: string, icon?: string | null): string | null {
  if (agentId in expertRoles) return appHref(`/research-experts/${agentId}.png`);
  const name = icon && customAvatarPool.includes(icon)
    ? icon
    : customAvatarPool[hashId(agentId) % customAvatarPool.length];
  return appHref(`/research-experts/${name}.png`);
}
