import type { ChatSession } from "../api";

export interface WorkbenchRouteEntry {
  id: string;
  /** Route path for this vertical workbench (e.g. "/apps/metabolomics"). */
  route: string;
  /** Matches sessions belonging to this workbench; future workbenches register here. */
  matchesSession: (session: Pick<ChatSession, "title">) => boolean;
}

export const WORKBENCH_ROUTES: readonly WorkbenchRouteEntry[] = [
  {
    id: "metabolomics",
    route: "/apps/metabolomics",
    matchesSession: (session) => {
      const title = session.title?.trim();
      return (
        title === "\u73af\u5883\u66b4\u9732\u4ee3\u8c22\u7ec4\u5b66\u5de5\u4f5c\u53f0" || // i18n-legacy-cjk
        title === "Environmental Exposure Metabolomics Workbench" ||
        title === "Environmental Exposome Metabolomics Workbench"
      );
    },
  },
];

export function workbenchRouteForSession(
  session: Pick<ChatSession, "projectId" | "id" | "title">,
): { to: "/apps/metabolomics"; search: { project: string; session: string } } | null {
  const match = WORKBENCH_ROUTES.find((entry) => entry.matchesSession(session));
  if (!match) return null;
  return {
    to: match.route as "/apps/metabolomics",
    search: { project: session.projectId, session: session.id },
  };
}
