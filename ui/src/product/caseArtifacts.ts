import { runtimeFetch } from "../runtimeRequest.ts";
import { m } from "../paraglide/messages.js";
import type { ArtifactEntry, ProjectArtifacts } from "../api";

export interface CaseArtifacts extends ProjectArtifacts {
  scope: "conversation-results";
  sessionId: string;
  roots: { path: string; title: string }[];
}
export function selectedArtifactPaths(paths: readonly string[]) {
  const sorted = [...new Set(paths)].sort();
  if (sorted.some(path => !path || path.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(path) || path.split("/").some(part => !part || part === "." || part === ".."))) throw new Error(m.case_art_invalid_path());
  return sorted.filter(path => !sorted.some(parent => parent !== path && path.startsWith(`${parent}/`)));
}
export async function listCaseArtifacts(projectId: string, sessionId: string, path?: string, recursive = false, request: typeof runtimeFetch = runtimeFetch): Promise<CaseArtifacts> {
  const query = new URLSearchParams({ sessionId, recursive: String(recursive) });
  if (path) query.set("path", path);
  const response = await request(`/api/projects/${encodeURIComponent(projectId)}/case-artifacts?${query}`, { credentials: "include", cache: "no-store" });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status === 404) throw new Error(m.case_art_unsupported_executor());
    throw new Error(body?.error || m.case_art_read_failed({ status: response.status }));
  }
  const listing = await response.json() as CaseArtifacts;
  if (listing.scope !== "conversation-results" || listing.sessionId !== sessionId || listing.truncated || !Array.isArray(listing.roots) || !Array.isArray(listing.entries)) throw new Error(m.case_art_incomplete());
  return listing;
}
export function mergeCaseArtifacts(listings: CaseArtifacts[], paths: readonly string[]): ProjectArtifacts {
  const entries = new Map<string, ArtifactEntry>();
  const selected = selectedArtifactPaths(paths);
  function add(entry: ArtifactEntry) {
    if (!selected.some(path => entry.path === path || entry.path.startsWith(`${path}/`))) throw new Error(m.case_art_unselected_file());
    entries.set(entry.path, { ...entry, children: [] });
    for (const child of entry.children ?? []) add(child);
  }
  for (const listing of listings) {
    if (listing.dir !== listings[0].dir || listing.sessionId !== listings[0].sessionId) throw new Error(m.case_art_source_changed());
    for (const entry of listing.entries) add(entry);
  }
  for (const path of [...entries.keys()]) {
    let parent = path;
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      if (!entries.has(parent)) entries.set(parent, { name: parent.split("/").at(-1)!, path: parent, isDir: true, size: 0, modifiedAt: 0, children: [] });
    }
  }
  const roots: ArtifactEntry[] = [];
  for (const entry of entries.values()) {
    const parent = entry.path.includes("/") ? entries.get(entry.path.slice(0, entry.path.lastIndexOf("/"))) : null;
    if (parent) parent.children!.push(entry); else roots.push(entry);
  }
  function sort(rows: ArtifactEntry[]) { rows.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name)); for (const row of rows) if (row.children?.length) sort(row.children); }
  sort(roots);
  return { dir: listings[0]?.dir ?? "", entries: roots, truncated: false };
}
export function artifactSelectionSummary(listing: ProjectArtifacts) {
  let files = 0, bytes = 0;
  function visit(rows: ArtifactEntry[]) { for (const row of rows) { if (row.isDir) visit(row.children ?? []); else { files++; bytes += row.size; } } }
  visit(listing.entries);
  return { files, bytes };
}
export async function selectedCaseArtifacts(projectId: string, sessionId: string, paths: readonly string[], request: typeof runtimeFetch = runtimeFetch) {
  const selected = selectedArtifactPaths(paths);
  if (selected.length > 200) throw new Error(m.case_art_too_many_paths());
  if (!selected.length) { const base = await listCaseArtifacts(projectId, sessionId, undefined, false, request); return { dir: base.dir, entries: [], truncated: false }; }
  const listings: CaseArtifacts[] = [];
  for (const path of selected) listings.push(await listCaseArtifacts(projectId, sessionId, path, true, request));
  const listing = mergeCaseArtifacts(listings, selected);
  const summary = artifactSelectionSummary(listing);
  if (summary.files > 2000 || summary.bytes > 512 * 1024 * 1024) throw new Error(m.case_art_exceeds_limit({ files: summary.files.toLocaleString(), mb: (summary.bytes / 1024 / 1024).toFixed(1) }));
  return listing;
}
