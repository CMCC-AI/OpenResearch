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
    matchesSession: (session) => session.title?.trim() === "环境暴露代谢组学工作台",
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
