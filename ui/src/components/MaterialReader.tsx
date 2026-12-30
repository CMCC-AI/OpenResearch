import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, Download, FileText, Folder, FolderOpen, PanelLeft, Search, X } from "lucide-react";
import { projectAssetUrl, projectRequest } from "../readOnlyApi";
import { materialKind, materialLines, materialLink, materialMime, materialStatus, materialTree, materialUrl, type MaterialFile, type MaterialNode, type MaterialPackage } from "../materialReader";
import { loadMaterialPreview } from "../materialPreview";
import { fmtBytes } from "../api";
import { useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { MediaPreview } from "./MediaPreview";
import { MediaToolbarSlot } from "./mediaToolbar";
import { Md } from "./Md";
import { Button, IconButton, IconButtonLink, Input, Spinner } from "./ui";
import { useDialogFocus } from "./useDialogFocus";
import { useReadOnlyWorkspace } from "./ReadOnlyWorkspace";
import { MaterialReadCoverage } from "./MaterialReadCoverage";

export default function MaterialReader({ id, onClose, embedded = false, sessionId }: { id: string; onClose: () => void; embedded?: boolean; sessionId?: string }) {
  const sourceOnly = Boolean(useReadOnlyWorkspace()?.sourceFilesRetained);
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [material, setMaterial] = useState<MaterialPackage | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<"original" | "coverage">(sourceOnly ? "coverage" : "original");
  useDialogFocus(ref, onClose);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setMaterial(null); setError("");
    void (async () => {
      const response = await projectRequest(`/api/materials/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!response.ok) throw new Error(m.mat_reader_manifest_err());
      const value: MaterialPackage = await response.json();
      if (value.id !== id || value.ready === false) throw new Error(m.mat_reader_not_ready());
      materialTree(value.files);
      if (!disposed) setMaterial(value);
    })().catch(cause => { if (!disposed) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { disposed = true; controller.abort(); };
  }, [id, attempt]);
  const reader = <div ref={embedded ? undefined : ref} role={embedded ? "region" : "dialog"} aria-modal={embedded ? undefined : true} aria-labelledby={titleId} tabIndex={embedded ? undefined : -1} className={`@container flex h-full min-h-0 w-full flex-col bg-background text-text ${embedded ? "" : "max-w-6xl border-l border-border shadow-elevated"}`} onClick={event => event.stopPropagation()}>
      {embedded ? <h2 id={titleId} className="sr-only">{m.app_tab_materials()}</h2> : <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3 win-titlebar:pt-9 max-md:mac-titlebar:pt-9">
        <div className="min-w-0"><h2 id={titleId} className="m-0 flex items-center gap-2 font-semibold"><FolderOpen size={19} className="text-primary" />{m.app_tab_materials()}{material ? <span className="text-sm font-normal text-subtext">{m.mat_reader_file_count({ count: material.files.length })}</span> : null}</h2><p className="mb-0 mt-1 text-xs text-subtext">{m.mat_reader_subtitle()}</p></div>
        <IconButton aria-label={m.mat_reader_close_aria()} onClick={onClose}><X size={18} /></IconButton>
      </header>}
      {material && <nav aria-label={m.mat_reader_view_aria()} className="flex shrink-0 gap-2 border-b border-border px-3 py-2"><Button size="small" aria-pressed={view === "original"} disabled={sourceOnly} onClick={() => setView("original")}>{m.mat_reader_tab_original()}</Button><Button size="small" aria-pressed={view === "coverage"} onClick={() => setView("coverage")}>{m.mat_reader_tab_coverage()}</Button></nav>}
      {material && sourceOnly && <p role="note" className="m-0 border-b border-border px-3 py-2 text-xs text-subtext">{m.mat_reader_source_only()}</p>}
      {material ? view === "coverage" ? <MaterialReadCoverage key={material.id} material={material} sessionId={sessionId} /> : <ReaderContent key={material.id} material={material} compact={embedded} /> : <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-5">
        {error ? <><p role="alert" className="text-sm text-accent-red">{error}</p><Button data-initial-focus onClick={() => setAttempt(value => value + 1)}>{m.mat_reader_reload()}</Button></> : <><Spinner /><p role="status" className="text-sm text-subtext">{m.mat_reader_loading_dir()}</p></>}
      </div>}
    </div>;
  return embedded ? reader : createPortal(<div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={onClose}>{reader}</div>, document.body);
}

function ReaderContent({ material, compact = false }: { material: MaterialPackage; compact?: boolean }) {
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState<MaterialFile | null>(null);
  const [directory, setDirectory] = useState(true);
  const [expanded, setExpanded] = useState(() => new Set(materialTree(material.files).filter(node => node.kind === "folder").map(node => node.path)));
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const filtered = useMemo(() => material.files.filter(file => file.path.toLocaleLowerCase().includes(query.toLocaleLowerCase()) && (filter === "all" || materialKind(file) === filter)), [material.files, query, filter]);
  const tree = useMemo(() => materialTree(filtered), [filtered]);
  function openFile(file: MaterialFile) {
    setSelected(file); setDirectory(false);
    setExpanded(previous => {
      const next = new Set(previous);
      const parts = file.path.split("/");
      for (let index = 1; index < parts.length; index++) next.add(parts.slice(0, index).join("/"));
      return next;
    });
  }
  function toggle(path: string) { setExpanded(previous => { const next = new Set(previous); if (next.has(path)) next.delete(path); else next.add(path); return next; }); }
  const download = selected ? projectAssetUrl(materialUrl(material.id, selected.id, "download")) : null;
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className={`${compact ? "flex @2xl:hidden" : "flex"} shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs text-subtext`}>
      <Button size="small" className="@2xl:hidden" onClick={() => setDirectory(value => !value)}><PanelLeft size={14} />{directory ? m.mat_reader_show_content() : m.mat_reader_show_dir()}</Button>
      {!compact && <>
        <span>{m.mat_reader_imported_at({ time: material.createdAt ? new Date(material.createdAt).toLocaleString(locale) : m.mat_cov_unknown() })}</span>
        <span className="truncate">{m.mat_reader_version({ id: material.id.slice(0, 8) })}</span>
      </>}
    </div>
    <div className="flex min-h-0 flex-1">
      <aside aria-label={m.mat_reader_dir_aria()} className={`${directory ? "flex" : "hidden"} w-full shrink-0 flex-col border-r border-border @2xl:flex @2xl:w-64`}>
        <div className="flex flex-col gap-2 border-b border-border p-3">
          <label className="relative"><Search size={15} className="pointer-events-none absolute left-2 top-2.5 text-subtext" /><Input data-initial-focus type="search" aria-label={m.mat_reader_search_aria()} placeholder={m.mat_reader_search_placeholder()} className="w-full pl-7" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <select aria-label={m.mat_reader_filter_aria()} className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm" value={filter} onChange={event => setFilter(event.target.value)}>
            <option value="all">{m.mat_reader_filter_all()}</option><option value="pdf">PDF</option><option value="markdown">Markdown</option><option value="text">{m.mat_reader_filter_text()}</option><option value="image">{m.mat_reader_filter_image()}</option><option value="unsupported">{m.mat_reader_filter_other()}</option>
          </select>
        </div>
        <nav className="min-h-0 flex-1 overflow-auto p-2" aria-label={m.mat_reader_folder_aria()}>
          {tree.length ? <Directory nodes={tree} selected={selected?.id} expanded={expanded} searching={Boolean(query || filter !== "all")} onToggle={toggle} onSelect={openFile} /> : <p role="status" className="p-3 text-sm text-subtext">{m.mat_reader_no_match()}</p>}
        </nav>
        <p className="border-t border-border px-3 py-2 text-xs text-subtext">{m.mat_reader_count_ratio({ shown: filtered.length, total: material.files.length })}</p>
      </aside>
      <section aria-label={m.mat_reader_preview_aria()} className={`${directory ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 flex-col @2xl:flex`}>
        {selected ? <>
          <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div className="min-w-0"><h3 className="m-0 break-words text-sm font-medium">{selected.path}</h3><p className="mb-0 mt-1 text-xs text-subtext">{materialStatus(selected)} · {fmtBytes(selected.size)}</p></div>
            <div className="flex shrink-0 items-center gap-1">{download && <IconButtonLink href={download} download={selected.path.split("/").at(-1)} aria-label={m.mat_reader_download_aria()} data-tip={m.mat_reader_download_tip()}><Download size={16} /></IconButtonLink>}</div>
          </div>
          <details className="shrink-0 border-b border-border px-4 py-2 text-xs text-subtext"><summary className="cursor-pointer">{m.mat_cite_provenance()}</summary><dl className="mt-2 space-y-1"><div>{m.mat_reader_source_id({ id: selected.id })}</div><div className="break-all">{m.mat_cite_package({ id: material.id })}</div><div className="break-all">SHA-256: {selected.sha256}</div>{selected.note && <div>{selected.note}</div>}</dl></details>
          <div ref={setToolbar} className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-2 empty:hidden" />
          <MediaToolbarSlot value={toolbar}><MaterialPreview key={selected.id} material={material} file={selected} onOpen={openFile} /></MediaToolbarSlot>
        </> : <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-subtext"><FolderOpen size={32} /><p className="text-sm">{m.mat_reader_empty_title()}</p><p className="text-xs">{m.mat_reader_empty_hint()}</p></div>}
      </section>
    </div>
  </div>;
}

function Directory({ nodes, selected, expanded, searching, onToggle, onSelect }: { nodes: MaterialNode[]; selected?: string; expanded: Set<string>; searching: boolean; onToggle: (path: string) => void; onSelect: (file: MaterialFile) => void }) {
  return <ul className="m-0 list-none space-y-0.5 p-0">{nodes.map(node => node.kind === "folder" ? <li key={`folder:${node.path}`}>
    <button type="button" aria-expanded={searching || expanded.has(node.path)} className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-2 text-left text-sm hover:bg-surface" onClick={() => onToggle(node.path)}>{searching || expanded.has(node.path) ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}<Folder size={15} className="shrink-0 text-subtext" /><span className="truncate" title={node.path}>{node.name}</span></button>
    {(searching || expanded.has(node.path)) && <div className="pl-3"><Directory nodes={node.children} selected={selected} expanded={expanded} searching={searching} onToggle={onToggle} onSelect={onSelect} /></div>}
  </li> : <li key={node.file.id}><button type="button" aria-current={selected === node.file.id ? "true" : undefined} className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm ${selected === node.file.id ? "bg-surface text-primary" : "hover:bg-surface"}`} onClick={() => onSelect(node.file)}><FileText size={15} className="shrink-0 text-subtext" /><span className="truncate" title={node.path}>{node.name}</span></button></li>)}</ul>;
}

type PreviewState = { content: string; url?: undefined } | { url: string; content?: undefined };
function MaterialPreview({ material, file, onOpen }: { material: MaterialPackage; file: MaterialFile; onOpen: (file: MaterialFile) => void }) {
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [source, setSource] = useState(false);
  const [page, setPage] = useState(0);
  const textContainer = useRef<HTMLDivElement>(null);
  const kind = materialKind(file);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    let objectUrl: string | undefined;
    setPreview(null); setError("");
    void loadMaterialPreview(material.id, file, controller.signal).then(value => {
      if (disposed) return;
      if (value.bytes) {
        objectUrl = URL.createObjectURL(new Blob([new Uint8Array(value.bytes).buffer], { type: materialMime(file) }));
        setPreview({ url: objectUrl });
      } else setPreview({ content: value.content ?? "" });
    }).catch(cause => { if (!disposed) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { disposed = true; controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [material.id, file, retry]);
  const content = preview?.content ?? "";
  const lines = useMemo(() => materialLines(content), [content]);
  useEffect(() => { textContainer.current?.scrollTo(0, 0); }, [page, source]);
  if (error) return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-5 text-center"><p role="alert" className="max-w-lg text-sm text-subtext">{error}</p>{kind !== "unsupported" && <Button onClick={() => setRetry(value => value + 1)}>{m.mat_reader_retry_preview()}</Button>}</div>;
  if (!preview) return <div className="flex flex-1 items-center justify-center gap-2 text-sm text-subtext" role="status"><Spinner />{m.mat_reader_loading_original()}</div>;
  if (preview.url && (kind === "pdf" || kind === "image")) return <div className="min-h-0 flex-1"><MediaPreview kind={kind} url={preview.url} name={file.path.split("/").at(-1)!} download={false} /></div>;
  const renderedMarkdown = kind === "markdown" && content.length <= 64 * 1024 && lines.length <= 2000;
  const first = page * 200;
  function interceptLink(event: MouseEvent<HTMLDivElement>) {
    const anchor = (event.target as Element).closest?.("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (href.startsWith("#")) {
      event.preventDefault();
      let id = href.slice(1); try { id = decodeURIComponent(id); } catch { return; }
      [...(textContainer.current?.querySelectorAll("[id]") ?? [])].find(element => element.id === id)?.scrollIntoView();
    } else if (!/^(https?:|mailto:)/i.test(href)) event.preventDefault();
  }
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2 text-xs text-subtext">
      {renderedMarkdown ? <Button size="small" onClick={() => setSource(value => !value)}>{source ? m.mat_reader_reading_view() : m.mat_reader_source_view()}</Button> : <span>{kind === "markdown" ? m.mat_reader_long_md() : m.mat_reader_readonly_text()}</span>}
      {(!renderedMarkdown || source) && <div className="flex items-center gap-2"><span>{lines.length ? m.mat_reader_line_count({ start: first + 1, end: Math.min(first + 200, lines.length), total: lines.length }) : m.mat_reader_empty_file()}</span><IconButton size="small" aria-label={m.mat_reader_prev_chunk()} disabled={page === 0} onClick={() => setPage(value => value - 1)}><ChevronRight size={14} className="rotate-180" /></IconButton><IconButton size="small" aria-label={m.mat_reader_next_chunk()} disabled={first + 200 >= lines.length} onClick={() => setPage(value => value + 1)}><ChevronRight size={14} /></IconButton></div>}
    </div>
    <div ref={textContainer} className="min-h-0 flex-1 overflow-auto p-4" onClickCapture={interceptLink}>
      {renderedMarkdown && !source ? <Md text={content} resolveFilePath={path => materialLink(material.files, file, path)?.path ?? null} onOpenFile={path => { const target = material.files.find(entry => entry.path === path); if (target) onOpen(target); }} resolveImageSrc={src => {
        const image = materialLink(material.files, file, src);
        if (!image || materialKind(image) !== "image") return [];
        return [{ url: projectAssetUrl(materialUrl(material.id, image.id, "download")), resolveAsset: () => null }];
      }} /> : <div className="space-y-0.5 font-mono text-sm">{lines.slice(first, first + 200).map((line, index) => <div key={first + index} className="flex gap-3"><span aria-hidden="true" className="w-10 shrink-0 select-none text-right text-subtext">{first + index + 1}</span><code className="min-w-0 whitespace-pre-wrap break-words">{line || " "}</code></div>)}{!lines.length && <p className="text-subtext">{m.mat_reader_empty_text()}</p>}</div>}
    </div>
  </div>;
}

export function MaterialReaderPane({ id, sessionId }: { id: string; sessionId?: string }) {
  return <MaterialReader id={id} sessionId={sessionId} embedded onClose={() => {}} />;
}
