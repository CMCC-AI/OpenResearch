import { useLayoutEffect, useState, type RefObject } from "react";
import { floatingMenuPlacement } from "./floatingMenu";

export function useFloatingMenuPosition(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  { preferredWidth = 288, align = "end" }: { preferredWidth?: number; align?: "start" | "end" } = {},
) {
  const [menuPosition, setMenuPosition] = useState<ReturnType<typeof floatingMenuPlacement> | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPosition(null);
      return;
    }
    const update = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const anchor = trigger.getBoundingClientRect();
      const headerBottom = [...document.querySelectorAll(".product-header, .workspace-global-header")].reduce(
        (bottom, element) => {
          const rect = element.getBoundingClientRect();
          return rect.top >= 0 && rect.top < anchor.top ? Math.max(bottom, rect.bottom + 8) : bottom;
        },
        8,
      );
      setMenuPosition(
        floatingMenuPlacement(
          anchor,
          { width: window.innerWidth, height: window.innerHeight },
          headerBottom,
          preferredWidth,
          align,
        ),
      );
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, triggerRef, preferredWidth, align]);

  return menuPosition;
}
