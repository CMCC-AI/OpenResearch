/** Keep composer menus inside the visible workspace, including its header. */
export function floatingMenuPlacement(
  anchor: { top: number; bottom: number; right: number; left?: number },
  viewport: { width: number; height: number },
  topInset = 8,
  preferredWidth = 288,
  align: "start" | "end" = "end",
) {
  const gap = 8;
  const width = Math.min(preferredWidth, Math.max(0, viewport.width - gap * 2));
  const above = Math.max(0, anchor.top - topInset - gap);
  const below = Math.max(0, viewport.height - anchor.bottom - gap * 2);
  // 始终朝可用空间更充裕的一侧展开：首页输入框靠上时统一向下，对话页底部时统一向上。
  const upwards = above > below;
  const rawLeft = align === "start" ? (anchor.left ?? anchor.right - width) : anchor.right - width;
  return {
    position: "fixed" as const,
    width,
    left: Math.max(gap, Math.min(rawLeft, viewport.width - width - gap)),
    maxHeight: Math.min(400, upwards ? above : below),
    ...(upwards ? { bottom: viewport.height - anchor.top + gap } : { top: anchor.bottom + gap }),
  };
}
