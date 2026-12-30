import type { Project } from "../api";
import { m } from "../paraglide/messages.js";
import { captureNativeProject } from "./captureNativeProject";
import { caseRequest, caseWrite, uploadCaseCover, type FeaturedCaseDetail } from "./featuredCasesApi";

export interface CaseMetadataInput {
  title?: string;
  summary?: string;
  category?: string;
  cover?: string | null;
  coverFile?: File | null;
  coverArtifactPath?: string | null;
}

/** One user action: preserve the original project page, then make it visible in cases. */
export async function addProjectToCases(base: string, project: Pick<Project, "id" | "name">, progress: (message: string) => void, existingId?: string, sourceSessionId?: string, artifactPaths?: string[], meta?: CaseMetadataInput) {
  let current = existingId ? await caseRequest<FeaturedCaseDetail>(base, `admin/cases/${existingId}`) : null;
  if (current && (current.snapshot.workspace?.sourceSessionId || undefined) !== sourceSessionId) throw new Error(m.case_add_session_mismatch());
  if (current?.status === "published") return current.id;
  // Send the project manifest separately from file bytes so a large archive stays resumable.
  const native = await captureNativeProject(project.id, () => progress(m.case_add_preparing()), sourceSessionId, artifactPaths);
  const customTitle = meta?.title?.trim();
  const customSummary = meta?.summary?.trim();
  const customCategory = meta?.category?.trim();
  let resolvedCover: string | null | undefined = meta?.cover;
  if (meta?.coverArtifactPath) {
    const assetKey = `/api/projects/${project.id}/files/file?path=${encodeURIComponent(meta.coverArtifactPath)}`;
    const assetName = native.workspace.assets[assetKey];
    if (assetName) resolvedCover = `asset:${assetName}`;
  }
  if (current) {
    await caseWrite(base, `admin/cases/${current.id}/native`, {
      revision: current.revision,
      workspace: native.workspace,
      ...(customTitle ? { title: customTitle } : {}),
      ...(customSummary ? { summary: customSummary } : {}),
      ...(customCategory ? { category: customCategory } : {}),
      ...(resolvedCover !== undefined ? { cover: resolvedCover } : {}),
    });
  } else {
    const sessions = native.workspace.responses[`/api/chat/sessions?projectId=${project.id}`] as { sessions: { id: string; title: string }[] };
    const summary = sessions.sessions.find((session) => session.id === native.workspace.sessionId)?.title || project.name;
    const defaultTitle = sourceSessionId ? summary : project.name;
    const saved = await caseWrite<{ id: string }>(base, "admin/cases", {
      sourceProjectId: project.id,
      title: customTitle || defaultTitle,
      summary: customSummary || summary,
      category: customCategory || m.case_default_category(),
      ...(resolvedCover !== undefined ? { cover: resolvedCover } : {}),
      snapshot: { sessions: [], projectName: project.name, workspace: native.workspace },
      expectedFileCount: native.assets.length,
    });
    current = { id: saved.id } as FeaturedCaseDetail;
  }
  current = await caseRequest<FeaturedCaseDetail>(base, `admin/cases/${current!.id}`);
  const uploaded = new Set(current.files.map((file) => file.name));
  for (const [index, asset] of native.assets.entries()) {
    if (uploaded.has(asset.name)) continue;
    progress(m.case_add_copying_file({ current: index + 1, total: native.assets.length }));
    const bytes = Uint8Array.from(atob(asset.content), (char) => char.charCodeAt(0));
    await caseRequest(base, `admin/cases/${current.id}/files?name=${encodeURIComponent(asset.name)}`, {
      method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Blob([bytes]),
    });
  }
  if (meta?.coverFile) {
    progress(m.case_add_uploading_cover());
    await uploadCaseCover(base, current.id, meta.coverFile);
  }
  current = await caseRequest<FeaturedCaseDetail>(base, `admin/cases/${current.id}`);
  if (!current || current.files.filter((file) => !file.name.startsWith("cover-")).length !== current.expected_file_count) throw new Error(m.case_add_incomplete());
  progress(m.case_add_publishing());
  await caseWrite(base, `admin/cases/${current.id}/publish`, { revision: current.revision, reviewed: true });
  return current.id;
}
