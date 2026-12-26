// Brand mark for the OpenCode harness, rendered inline because the UI is
// rust-embedded and CSP-locked.

import type { HarnessId } from "../api";

export function HarnessLogo({ harness: _harness, size = 16 }: { harness: HarnessId; size?: number }) {
  return (
    <svg className="block shrink-0" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M22 24H2V0h20zM17 4.8H7v14.4h10z" />
    </svg>
  );
}
