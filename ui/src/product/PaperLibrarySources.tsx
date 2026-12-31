import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  Download,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  FolderUp,
  List,
  PanelLeftClose,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { IconButton, Input } from "../components/ui";

export interface SourceItem {
  id: string;
  title: string;
  fileName: string;
  folder: string;
  format: string;
  parseStatus: string;
  parseError: string | null;
  pageCount: number;
  packageId: string;
  sourceId: string;
}

export interface ImportEntry {
  file: File;
  folder: string;
}

interface PaperLibrarySourcesProps {
  items: SourceItem[];
  selectedIds: Set<string>;
  uploading: boolean;
  uploadDone: number;
  uploadTotal: number;
  onToggleItem: (id: string) => void;
  onSelectMany: (ids: string[], selected: boolean) => void;
  onImport: (entries: ImportEntry[]) => void;
  onRemoveFromTopic?: (item: SourceItem) => void;
  onDeleteItem?: (item: SourceItem) => void;
  onCollapse: () => void;
  downloadUrl: (item: SourceItem) => string;
}

type FolderNode = {
  name: string;
  path: string;
  children: Map<string, FolderNode>;
  files: SourceItem[];
};

type FlatRow =
  | { kind: "folder"; key: string; name: string; depth: number; ids: string[] }
  | { kind: "file"; key: string; item: SourceItem; depth: number };

const SUPPORTED_FILE = /\.(pdf|txt|md)$/i;

function buildFolderTree(items: SourceItem[]): FolderNode {
  const root: FolderNode = { name: "", path: "", children: new Map(), files: [] };
  for (const item of items) {
    const parts = (item.folder || "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    let cur = root;
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let next = cur.children.get(part);
      if (!next) {
        next = { name: part, path, children: new Map(), files: [] };
        cur.children.set(part, next);
      }
      cur = next;
    }
    cur.files.push(item);
  }
  return root;
}

function collectIds(node: FolderNode): string[] {
  const ids = node.files.map((i) => i.id);
  for (const child of node.children.values()) {
    for (const id of collectIds(child)) ids.push(id);
  }
  return ids;
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, "zh-Hans-CN");
}

function flattenTree(
  node: FolderNode,
  collapsed: Set<string>,
  expandAll: boolean,
  depth: number,
  out: FlatRow[],
) {
  const folders = [...node.children.values()].sort((a, b) => compareText(a.name, b.name));
  for (const folder of folders) {
    const ids = collectIds(folder);
    out.push({ kind: "folder", key: `dir:${folder.path}`, name: folder.name, depth, ids });
    if (expandAll || !collapsed.has(folder.path)) {
      flattenTree(folder, collapsed, expandAll, depth + 1, out);
    }
  }
  const files = [...node.files].sort((a, b) => compareText(a.title, b.title));
  for (const item of files) {
    out.push({ kind: "file", key: `file:${item.id}`, item, depth });
  }
}

async function extractDroppedEntries(dataTransfer: DataTransfer): Promise<ImportEntry[]> {
  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => Boolean(e));

  if (entries.length === 0) {
    return Array.from(dataTransfer.files)
      .filter((f) => SUPPORTED_FILE.test(f.name))
      .map((file) => ({ file, folder: "" }));
  }

  const out: ImportEntry[] = [];
  async function walk(entry: FileSystemEntry, prefix: string): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject),
      );
      if (SUPPORTED_FILE.test(file.name)) out.push({ file, folder: prefix });
      return;
    }
    if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const all: FileSystemEntry[] = [];
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject),
        );
        if (batch.length === 0) break;
        all.push(...batch);
      }
      const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      for (const child of all) await walk(child, dirPrefix);
    }
  }
  for (const entry of entries) await walk(entry, "");
  return out;
}

export function PaperLibrarySources({
  items,
  selectedIds,
  uploading,
  uploadDone,
  uploadTotal,
  onToggleItem,
  onSelectMany,
  onImport,
  onRemoveFromTopic,
  onDeleteItem,
  onCollapse,
  downloadUrl,
}: PaperLibrarySourcesProps) {
  const [search, setSearch] = useState("");
  const [view, setView] = useState<"tree" | "list">("tree");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) =>
      [i.title, i.fileName, i.folder || ""].some((s) => (s || "").toLowerCase().includes(q)),
    );
  }, [items, search]);

  const rows = useMemo<FlatRow[]>(() => {
    if (view === "list") {
      return [...filtered]
        .sort((a, b) => compareText(a.title, b.title))
        .map((item) => ({ kind: "file" as const, key: `file:${item.id}`, item, depth: 0 }));
    }
    const out: FlatRow[] = [];
    flattenTree(buildFolderTree(filtered), collapsed, Boolean(search.trim()), 0, out);
    return out;
  }, [filtered, view, collapsed, search]);

  const selectableIds = useMemo(
    () => items.filter((i) => i.parseStatus === "parsed").map((i) => i.id),
    [items],
  );
  const selectableIdSet = useMemo(() => new Set(selectableIds), [selectableIds]);
  const allSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));
  const someSelected = selectableIds.some((id) => selectedIds.has(id));

  return (
    <aside
      className={`m-3 mr-0 flex w-60 shrink-0 flex-col overflow-hidden rounded-2xl border bg-surface lg:w-64 xl:w-76 ${
        dragOver ? "border-primary" : "border-border-variant"
      }`}
      aria-label="文献来源目录"
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        void extractDroppedEntries(e.dataTransfer).then((entries) => {
          if (entries.length > 0) onImport(entries);
        });
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.txt,.md"
        className="hidden"
        aria-label="选择论文文件"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []).map((file) => ({
            file,
            folder: "",
          }));
          if (files.length > 0) onImport(files);
          e.target.value = "";
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        aria-label="选择文件夹"
        {...{ webkitdirectory: "" }}
        onChange={(e) => {
          const entries = Array.from(e.target.files ?? [])
            .filter((file) => SUPPORTED_FILE.test(file.name))
            .map((file) => {
              const rel = file.webkitRelativePath || file.name;
              const parts = rel.split("/");
              return { file, folder: parts.slice(0, -1).join("/") };
            });
          if (entries.length > 0) onImport(entries);
          e.target.value = "";
        }}
      />

      <div className="flex items-center justify-between px-3.5 pt-3 pb-2">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-text">文献来源</span>
          <span className="rounded-full bg-background px-1.5 py-px text-xs text-muted tabular-nums">
            {items.length}
          </span>
        </div>
        <IconButton size="small" onClick={onCollapse} title="收起文献侧栏" aria-label="收起文献侧栏">
          <PanelLeftClose size={14} />
        </IconButton>
      </div>

      <div className="flex items-center gap-1.5 px-3 pb-2.5">
        <button
          type="button"
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
          className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full border border-border bg-background text-xs font-medium text-text transition-colors hover:border-primary hover:text-primary disabled:opacity-45"
        >
          <Plus size={14} aria-hidden="true" />
          {uploading ? `导入中 ${uploadDone}/${uploadTotal}` : "添加来源"}
        </button>
        <IconButton
          size="small"
          className="h-8 w-8 shrink-0 rounded-full border border-border bg-background text-text hover:border-primary hover:text-primary"
          disabled={uploading}
          onClick={() => folderInputRef.current?.click()}
          title="上传文件夹（保留目录结构）"
          aria-label="上传文件夹"
        >
          <FolderUp size={14} />
        </IconButton>
      </div>

      <div className="px-3 pb-2.5">
        <div className="relative">
          <Search
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索来源…"
            aria-label="搜索来源"
            className="h-8 bg-background pl-8 pr-7 text-xs"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="清空搜索"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-text"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between px-3 pb-2">
        <div className="inline-flex rounded-md border border-border-variant bg-background p-0.5">
          <button
            type="button"
            onClick={() => setView("tree")}
            className={`flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
              view === "tree"
                ? "bg-surface font-medium text-text shadow-xs"
                : "text-subtext hover:text-text"
            }`}
          >
            <FolderTree size={12} aria-hidden="true" />
            目录
          </button>
          <button
            type="button"
            onClick={() => setView("list")}
            className={`flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
              view === "list"
                ? "bg-surface font-medium text-text shadow-xs"
                : "text-subtext hover:text-text"
            }`}
          >
            <List size={12} aria-hidden="true" />
            列表
          </button>
        </div>

        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-subtext">
          <input
            type="checkbox"
            className="size-3.5 accent-primary disabled:opacity-40"
            checked={allSelected}
            disabled={selectableIds.length === 0}
            ref={(el) => {
              if (el) el.indeterminate = !allSelected && someSelected;
            }}
            onChange={() => onSelectMany(selectableIds, !allSelected)}
            aria-label="全选可检索文献"
          />
          全选
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">
        {rows.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs leading-5 text-muted">
            {items.length === 0 ? (
              <>
                还没有文献来源
                <br />
                可添加 PDF、拖入文件或整个文件夹
              </>
            ) : (
              "没有匹配的来源"
            )}
          </p>
        ) : (
          rows.map((row) => {
            if (row.kind === "folder") {
              const isOpen = Boolean(search.trim()) || !collapsed.has(extractFolderPath(row));
              const folderSelectableIds = row.ids.filter((id) => selectableIdSet.has(id));
              const checkedCount = folderSelectableIds.filter((id) => selectedIds.has(id)).length;
              const folderChecked = folderSelectableIds.length > 0 && checkedCount === folderSelectableIds.length;
              return (
                <div
                  key={row.key}
                  className="group flex items-center gap-1 rounded-md pr-1.5 hover:bg-highlight"
                >
                  <button
                    type="button"
                    style={{ paddingLeft: `${row.depth * 16 + 6}px` }}
                    onClick={() =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        const path = extractFolderPath(row);
                        if (next.has(path)) next.delete(path);
                        else next.add(path);
                        return next;
                      })
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1.5 pr-1 text-left text-xs text-text"
                    aria-expanded={isOpen}
                    title={row.name}
                  >
                    <ChevronRight
                      size={12}
                      className={`shrink-0 text-muted transition-transform ${isOpen ? "rotate-90" : ""}`}
                      aria-hidden="true"
                    />
                    {isOpen ? (
                      <FolderOpen size={14} className="shrink-0 text-muted" aria-hidden="true" />
                    ) : (
                      <Folder size={14} className="shrink-0 text-muted" aria-hidden="true" />
                    )}
                    <span className="min-w-0 truncate font-medium">{row.name}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted tabular-nums">{row.ids.length}</span>
                  </button>
                  <input
                    type="checkbox"
                    className="size-3.5 shrink-0 accent-primary disabled:opacity-40"
                    checked={folderChecked}
                    disabled={folderSelectableIds.length === 0}
                    ref={(el) => {
                      if (el) el.indeterminate = checkedCount > 0 && !folderChecked;
                    }}
                    onChange={() => onSelectMany(folderSelectableIds, !folderChecked)}
                    aria-label={`勾选目录 ${row.name}`}
                  />
                </div>
              );
            }

            const item = row.item;
            const checked = selectedIds.has(item.id);
            const parsed = item.parseStatus === "parsed";
            return (
              <div
                key={row.key}
                className="group flex items-center gap-1.5 rounded-md py-1.5 pr-1.5 hover:bg-highlight"
                style={{ paddingLeft: `${row.depth * 16 + 22}px` }}
              >
                <FileText size={14} className="shrink-0 text-muted" aria-hidden="true" />
                <label
                  htmlFor={`pl-src-${item.id}`}
                  title={item.folder ? `${item.folder}/${item.fileName}` : item.fileName}
                  className={`min-w-0 flex-1 truncate text-xs ${
                    parsed ? "cursor-pointer text-text" : "cursor-default text-muted"
                  }`}
                >
                  {item.title}
                </label>
                {!parsed && (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 text-xs text-accent-amber"
                    title={item.parseError ?? "无法提取正文，仅可下载原件"}
                  >
                    <AlertCircle size={12} aria-hidden="true" />
                    <span className="sr-only">解析失败，不可勾选</span>
                  </span>
                )}
                <a
                  href={downloadUrl(item)}
                  download={item.fileName}
                  title="下载原件"
                  aria-label={`下载 ${item.title}`}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-surface hover:text-text focus:opacity-100"
                >
                  <Download size={12} />
                </a>
                {onRemoveFromTopic && (
                  <button type="button" title="移出专题，保留资料" aria-label={`移出专题 ${item.title}`}
                    onClick={() => onRemoveFromTopic(item)}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted hover:bg-surface hover:text-text">
                    <span aria-hidden="true">−</span>
                  </button>
                )}
                {onDeleteItem && (
                  <button
                    type="button"
                    onClick={() => onDeleteItem(item)}
                    title="从资料库删除"
                    aria-label={`删除 ${item.title}`}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-surface hover:text-accent-red focus:opacity-100"
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                )}
                <input
                  id={`pl-src-${item.id}`}
                  type="checkbox"
                  className="size-3.5 shrink-0 accent-primary disabled:opacity-40"
                  checked={checked}
                  disabled={!parsed}
                  onChange={() => onToggleItem(item.id)}
                  title={parsed ? undefined : item.parseError ?? "解析失败，不可勾选"}
                  aria-label={`选择 ${item.title}`}
                />
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}

function extractFolderPath(row: { key: string }): string {
  return row.key.replace(/^dir:/, "");
}
