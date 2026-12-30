import { runtimeFetch } from "../runtimeRequest";
import { m } from "../paraglide/messages.js";
import type { ChatSession, Project, ProjectArtifacts, CodeTree, Run, Experiment, ProjectFile } from "../api";
import { canonicalRequest } from "../readOnlyApi";
import type { NativeProjectSnapshot } from "./nativeProjectSnapshot";
import { selectedCaseArtifacts, selectedArtifactPaths } from "./caseArtifacts";
import { sha256Hex } from "./sha256";

export interface NativeCapture { workspace: NativeProjectSnapshot; assets: { name: string; content: string }[] }
const encode = (bytes: Uint8Array) => { let value = ""; for (let at = 0; at < bytes.length; at += 32768) value += String.fromCharCode(...bytes.subarray(at, at + 32768)); return btoa(value); };

/** Capture the API responses consumed by the actual project page without flattening them. */
export async function captureNativeProject(projectId: string, progress: (message: string) => void = () => {}, sourceSessionId?: string, artifactPaths?: string[]): Promise<NativeCapture> {
  const workspace: NativeProjectSnapshot = { version: 1, ...(sourceSessionId ? { sourceSessionId } : {}), projectId, sessionId: "", responses: {}, assets: {} };
  if (artifactPaths !== undefined) {
    if (!sourceSessionId) throw new Error(m.case_cap_pick_session());
    workspace.fileScope = { kind: "conversation-results", artifactPaths: selectedArtifactPaths(artifactPaths) };
  }
  const scopedFiles = workspace.fileScope;
  const assets: NativeCapture["assets"] = [];
  let total = 0;
  async function read<T>(path: string): Promise<T> {
    const key = canonicalRequest(path);
    if (key in workspace.responses) return workspace.responses[key] as T;
    const response = await runtimeFetch(path, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(m.case_cap_res_failed({ status: response.status, path }));
    const value = await response.json() as T;
    workspace.responses[key] = value;
    return value;
  }
  // Older executors have no range endpoint. Preserve that absence rather
  // than fabricate an empty summary or query the viewer's executor later.
  const missingCoverage = new Set<string>();
  async function captureCoverage(id: string, files: { id: string }[]) {
    const base = `/api/materials/${encodeURIComponent(id)}/coverage`;
    if (missingCoverage.has(base) || base in workspace.responses) return;
    progress(m.case_cap_copying_coverage());
    for (const path of [base, ...files.map(file => `${base}?source=${encodeURIComponent(file.id)}`)]) {
      const response = await runtimeFetch(path, { credentials: "include", cache: "no-store" });
      if (response.status === 404 && path === base) {
        const detail = await response.json().catch(() => null);
        if (detail?.error === "route not found") { missingCoverage.add(base); return; }
        throw new Error(m.case_cap_coverage_lost());
      }
      if (!response.ok) throw new Error(m.case_cap_coverage_incomplete({ status: response.status }));
      workspace.responses[canonicalRequest(path)] = await response.json();
    }
  }
  async function asset(path: string, filename: string) {
    const key = canonicalRequest(path);
    if (workspace.assets[key]) return;
    progress(m.case_cap_copying_file({ name: filename }));
    const response = await runtimeFetch(path, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(m.case_cap_file_failed({ status: response.status, name: filename }));
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    if (reader) for (;;) { const {done,value}=await reader.read(); if(done)break; size+=value.byteLength; if(size>128*1024*1024){await reader.cancel();throw new Error(m.case_cap_file_too_large({ name: filename }));}chunks.push(value); }
    const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) {bytes.set(chunk,offset);offset+=chunk.byteLength;}
    const digest = await sha256Hex(bytes);
    const extension = filename.match(/\.[a-z0-9]{1,10}$/i)?.[0] || ".bin";
    const name = `native-${digest}${extension}`;
    if (!assets.some((file)=>file.name===name)) { total+=size; if(total>512*1024*1024 || assets.length>=2000)throw new Error(m.case_cap_total_too_large()); assets.push({name,content:encode(bytes)}); }
    workspace.assets[key]=name;
  }
  const source = (await read<{projects:Project[]}>("/api/projects")).projects.find((project)=>project.id===projectId);
  if(!source)throw new Error(m.case_cap_no_project());
  workspace.responses["/api/projects"]={projects:[source]};
  const sessionPath = `/api/chat/sessions?projectId=${projectId}`;
  const allSessions = (await read<{sessions:ChatSession[]}>(sessionPath)).sessions;
  if (sourceSessionId && !allSessions.some(session => session.id === sourceSessionId)) throw new Error(m.case_cap_no_session());
  const selectedIds = new Set(sourceSessionId ? [sourceSessionId] : allSessions.map(session => session.id));
  const researchRunIds = new Set<string>();
  // Include expert descendants and sessions referenced by their research plans.
  for (;;) {
    const previousSize = selectedIds.size;
    for (const session of allSessions) if (session.parentSessionId && selectedIds.has(session.parentSessionId)) selectedIds.add(session.id);
    for (const session of allSessions.filter(session => selectedIds.has(session.id))) {
      if (session.busy) throw new Error(m.case_cap_busy_session());
      const research = await read<{study?: import("../research").ResearchStudy | null; runs?: Run[]}>(`/api/research/sessions/${session.id}`);
      for (const run of research.runs ?? []) researchRunIds.add(run.id);
      for (const plan of research.study?.plans ?? []) for (const task of plan.tasks) {
        if (task.sessionId && allSessions.some(row => row.id === task.sessionId)) selectedIds.add(task.sessionId);
      }
    }
    if (selectedIds.size === previousSize) break;
  }
  const before = { sessions: allSessions.filter(session => selectedIds.has(session.id)) };
  workspace.responses[canonicalRequest(sessionPath)] = { sessions: before.sessions.map(session => ({ ...session, parentSessionId: selectedIds.has(session.parentSessionId ?? "") ? session.parentSessionId : null, sideParentSessionId: selectedIds.has(session.sideParentSessionId ?? "") ? session.sideParentSessionId : null })) };
  const experimentPath = `/api/projects/${projectId}/experiments`;
  const allExperiments = (await read<{experiments:Experiment[]}>(experimentPath)).experiments;
  const allRuns = (await read<{runs:Run[]}>(`/api/projects/${projectId}/runs`)).runs;
  const researchExperimentIds = new Set(allRuns.filter(run => researchRunIds.has(run.id)).map(run => run.experimentId));
  const experiments = allExperiments.filter(experiment => !sourceSessionId || selectedIds.has(experiment.chatSessionId ?? "") || researchExperimentIds.has(experiment.id));
  const experimentIds = new Set(experiments.map(experiment => experiment.id));
  const runs = allRuns.filter(run => !sourceSessionId || experimentIds.has(run.experimentId));
  workspace.responses[canonicalRequest(experimentPath)] = { experiments };
  workspace.responses[`/api/projects/${projectId}/runs`] = { runs };
  if(runs.some((run)=>run.status==="running"||run.status==="starting"))throw new Error(m.case_cap_busy_run());
  const state = await read<{lastTaskId:string|null}>(`/api/projects/${projectId}/ui-state`);
  workspace.sessionId = sourceSessionId || (state.lastTaskId && selectedIds.has(state.lastTaskId) ? state.lastTaskId : before.sessions.find((session)=>!session.parentSessionId)?.id || before.sessions[0]?.id || "");
  if(!workspace.sessionId)throw new Error(m.case_cap_no_history());
  if (sourceSessionId) workspace.responses[`/api/projects/${projectId}/ui-state`] = { lastTaskId: sourceSessionId };
  const global = await read<{workspace:unknown}>("/api/settings/ui-state");
  workspace.responses["/api/settings/ui-state"]={...global,workspace:sourceSessionId ? null : global.workspace};
  const activity = await read<{activity:{projectId:string}[]}>("/api/projects/activity");
  workspace.responses["/api/projects/activity"]={activity:sourceSessionId ? [] : activity.activity.filter((row)=>row.projectId===projectId)};
  await read("/api/harnesses");
  await read(`/api/skills?project=${projectId}`);
  for (const harness of new Set(before.sessions.map((session) => session.harness))) await read(`/api/skills?${new URLSearchParams({harness,project:projectId})}`);
  await read(`/api/settings/compute?projectId=${projectId}`);
  const artifacts = scopedFiles
    ? await selectedCaseArtifacts(projectId, sourceSessionId!, scopedFiles.artifactPaths, runtimeFetch)
    : await read<ProjectArtifacts>(`/api/projects/${projectId}/files`);
  workspace.responses[`/api/projects/${projectId}/files`] = artifacts;
  if(artifacts.truncated)throw new Error(m.case_cap_artifacts_incomplete());
  async function tree(query: string) {
    const listing=await read<CodeTree>(`/api/projects/${projectId}/code-tree${query ? `?${query}` : ""}`);
    if(listing.truncated)throw new Error(m.case_cap_tree_incomplete());
    for(const path of listing.entries) {
      const params=new URLSearchParams(query);params.set("path",path);
      const file=await read<ProjectFile>(`/api/projects/${projectId}/file?${params}`);
      if(!file.notFound) {
        const raw=`/api/projects/${projectId}/file/raw?${params}`;
        await asset(raw,path);
        if(listing.path) {
          const absolute=`${listing.path.replace(/\/$/,"")}/${path}`;
          workspace.assets[canonicalRequest(`/api/files/abs/raw?path=${encodeURIComponent(absolute)}`)]=workspace.assets[canonicalRequest(raw)];
          workspace.responses[canonicalRequest(`/api/files/abs?path=${encodeURIComponent(absolute)}`)]=file;
        }
      }
    }
  }
  if (!scopedFiles) {
    await tree("");
    await tree(new URLSearchParams({ref:source.baselineBranch}).toString());
  } else {
    workspace.responses[`/api/projects/${projectId}/code-tree`] = { path: source.repoPath, entries: [], truncated: false };
    workspace.responses[canonicalRequest(`/api/projects/${projectId}/code-tree?${new URLSearchParams({ref:source.baselineBranch})}`)] = { path: source.repoPath, entries: [], truncated: false };
  }
  const copyArtifacts=async(entries:ProjectArtifacts["entries"])=>{for(const entry of entries)if(entry.isDir)await copyArtifacts(entry.children??[]);else {
      const raw=`/api/projects/${projectId}/files/file?path=${encodeURIComponent(entry.path)}`;
      await asset(raw,entry.name);
      workspace.assets[canonicalRequest(`/api/files/abs/raw?path=${encodeURIComponent(`${artifacts.dir}/${entry.path}`)}`)]=workspace.assets[canonicalRequest(raw)];
    }};
  await copyArtifacts(artifacts.entries);
  for(const session of before.sessions) {
    progress(m.case_cap_copying_session({ title: session.title || session.id }));
    const messages=await read<{messages:{parts:{type:string;text?:string;name?:string}[]}[];queued:unknown[]}>(`/api/chat/sessions/${session.id}/messages`);
    if(messages.queued?.length)throw new Error(m.case_cap_queued());
    const saved = (workspace.responses[canonicalRequest(sessionPath)] as {sessions:ChatSession[]}).sessions.find(row => row.id === session.id)!;
    workspace.responses[`/api/chat/sessions/${session.id}`]={session: saved};
    await read(`/api/research/sessions/${session.id}`);
    const wt=scopedFiles ? { exists: false } : await read<{exists:boolean}>(`/api/chat/sessions/${session.id}/worktree`);
    workspace.responses[`/api/chat/sessions/${session.id}/worktree`] = wt;
    if(wt.exists)await tree(new URLSearchParams({sessionId:session.id}).toString());
    for(const message of messages.messages)for(const part of message.parts)if(!scopedFiles&&part.type==="image"&&part.text&&!part.text.startsWith("data:"))await asset(`/api/chat/attachments/${encodeURIComponent(part.text)}`,part.name||part.text);
    for (const message of messages.messages) for (const part of message.parts) if (part.type === "material" && part.text) {
      const material = await read<{ id: string; files: { id: string; path: string }[] }>(`/api/materials/${encodeURIComponent(part.text)}`);
      if (!scopedFiles) for (const file of material.files) await asset(`/api/materials/${encodeURIComponent(material.id)}/${encodeURIComponent(file.id)}/download`, file.path.split("/").at(-1) || file.id);
      await captureCoverage(material.id, material.files);
    }
  }
  for(const experiment of experiments){if (!scopedFiles) await tree(new URLSearchParams({ref:experiment.branchName}).toString());await read(`/api/experiments/${experiment.id}/diff`);}
  for(const run of runs){
    await read(`/api/runs/${run.id}/diff`);
    const chunks:Uint8Array[]=[];let offset=0;
    for(;;){const response=await read<{dataBase64:string;nextOffset:number;eof:boolean}>(`/api/runs/${run.id}/log?offset=${offset}`);const chunk=Uint8Array.from(atob(response.dataBase64),(char)=>char.charCodeAt(0));chunks.push(chunk);if(response.eof)break;if(response.nextOffset<=offset)throw new Error(m.case_cap_log_incomplete());offset=response.nextOffset;}
    const size=chunks.reduce((sum,chunk)=>sum+chunk.length,0);const bytes=new Uint8Array(size);offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    workspace.responses[canonicalRequest(`/api/runs/${run.id}/log?offset=0`)]={dataBase64:encode(bytes),nextOffset:size,eof:true};
  }
  const after=await runtimeFetch(`/api/chat/sessions?projectId=${projectId}`,{credentials:"include",cache:"no-store"}).then((response)=>response.json()) as typeof before;
  const scopedAfter = { sessions: sourceSessionId ? after.sessions.filter(session => selectedIds.has(session.id) || selectedIds.has(session.parentSessionId ?? "")) : after.sessions };
  if(JSON.stringify(scopedAfter)!==JSON.stringify(before))throw new Error(m.case_cap_session_changed());
  // All package summaries must overlap one stable interval, including CLI
  // reads that do not update a chat's timestamp. Ignore observation timestamps.
  for (const [path, captured] of Object.entries(workspace.responses)) {
    if (!/^\/api\/materials\/[^/]+\/coverage$/.test(path)) continue;
    const response = await runtimeFetch(path, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new Error(m.case_cap_coverage_recheck_failed());
    const latest = await response.json();
    if (JSON.stringify(latest.coverage) !== JSON.stringify((captured as { coverage: unknown }).coverage)) throw new Error(m.case_cap_coverage_changed());
  }
  return {workspace,assets};
}
