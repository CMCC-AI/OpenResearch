// The nested file-tree primitives shared by the code browsers: the committed
// CodeTab and the live WorktreeTab's Files view. A flat, sorted, repo-relative
// path list (from a git listing) becomes a nested dir tree that renders as
import { m } from "../paraglide/messages.js";
import { ltr } from "../i18n";
// collapsible rows; clicking a file bubbles its repo-relative path up. Kept
// source-agnostic — the caller decides which checkout the paths came from and
// how a file open resolves.

import { ChevronDown, ChevronRight, Search, X } from "lucide-react";
import type { RefObject } from "react";
import { FileTypeIcon } from "./FileTypeIcon";
import {
  FileRenameInput,
  type FileContextMenuEvent,
} from "./FileTreeActions";
import { tabOpenGestureHandlers, type TabOpenIntent } from "../tabPreview";

const FILE_TREE_ROW_CLASS_NAME = [
  "file-tree-row flex items-center gap-1.5 w-full py-[3px] px-2.5 border-0",
  "bg-transparent text-text text-start cursor-pointer font-[inherit]",
  "[&:hover]:bg-panel [&_>_svg]:shrink-0",
  "[&_>_svg]:text-subtext [&_>_svg.file-tree-chevron]:text-muted",
].join(" ");

const FILE_TREE_CHEVRON_CLASS_NAME = [
  "file-tree-chevron text-muted shrink-0 [button&]:inline-flex",
  "[button&]:items-center [button&]:justify-center [button&]:w-[13px]",
  "[button&]:h-[13px] [button&]:p-0 [button&]:border-0 [button&]:bg-transparent",
  "[button&_>_svg]:transition-transform [button&_>_svg]:duration-120 [button&_>_svg]:ease-standard [button&_>_svg.open]:rotate-90",
].join(" ");

/** A node in the nested tree derived from the flat path list. */
export interface DirNode {
  /** Child directories, keyed by name, sorted on render. */
  dirs: Map<string, DirNode>;
  /** File names directly in this dir. */
  files: string[];
}

function emptyDir(): DirNode {
  return { dirs: new Map(), files: [] };
}

/** Build a nested dir tree from sorted repo-relative paths. */
export function buildTree(entries: string[]): DirNode {
  const root = emptyDir();
  for (const path of entries) {
    const parts = path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i];
      let next = node.dirs.get(name);
      if (!next) {
        next = emptyDir();
        node.dirs.set(name, next);
      }
      node = next;
    }
    node.files.push(parts[parts.length - 1]);
  }
  return root;
}

// Open/closed is a depth rule plus a set of user exceptions: top-level dirs
// default open, deeper ones default closed, and a toggle flips a dir away
// from its default. No seeding pass — dirs appearing in later refreshes
// behave exactly like their siblings.

function DirRow({
  name,
  node,
  path,
  depth,
  toggled,
  autoExpandDirs,
  onToggle,
  onOpenFile,
  renamingPath,
  onContextMenu,
  onRename,
  onCancelRename,
}: {
  name: string;
  node: DirNode;
  /** Repo-relative dir path (toggle-state key). */
  path: string;
  depth: number;
  toggled: ReadonlySet<string>;
  autoExpandDirs?: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onOpenFile: (path: string, intent: TabOpenIntent) => void;
  renamingPath?: string | null;
  onContextMenu?: (event: FileContextMenuEvent, path: string) => void;
  onRename?: (path: string, name: string) => void;
  onCancelRename?: () => void;
}) {
  const defaultOpen = depth === 0;
  const isOpen = autoExpandDirs?.has(path) ? true : toggled.has(path) ? !defaultOpen : defaultOpen;
  return (
    <>
      <button
        type="button"
        className={FILE_TREE_ROW_CLASS_NAME}
        style={{ paddingInlineStart: 8 + depth * 14 }}
        onClick={() => onToggle(path)}
        title={path}
      >
        {isOpen ? (
          <ChevronDown size={13} className={FILE_TREE_CHEVRON_CLASS_NAME} />
        ) : (
          <ChevronRight size={13} className={FILE_TREE_CHEVRON_CLASS_NAME} />
        )}
        <span className="file-tree-name flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{name}</span>
      </button>
      {isOpen && (
        <TreeLevel
          node={node}
          parentPath={path}
          depth={depth + 1}
          toggled={toggled}
          autoExpandDirs={autoExpandDirs}
          onToggle={onToggle}
          onOpenFile={onOpenFile}
          renamingPath={renamingPath}
          onContextMenu={onContextMenu}
          onRename={onRename}
          onCancelRename={onCancelRename}
       />
      )}
    </>
  );
}

export function TreeLevel({
  node,
  parentPath,
  depth,
  toggled,
  autoExpandDirs,
  onToggle,
  onOpenFile,
  renamingPath,
  onContextMenu,
  onRename,
  onCancelRename,
}: {
  node: DirNode;
  parentPath: string;
  depth: number;
  toggled: ReadonlySet<string>;
  autoExpandDirs?: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onOpenFile: (path: string, intent: TabOpenIntent) => void;
  renamingPath?: string | null;
  onContextMenu?: (event: FileContextMenuEvent, path: string) => void;
  onRename?: (path: string, name: string) => void;
  onCancelRename?: () => void;
}) {
  const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
  const fileNames = [...node.files].sort((a, b) => a.localeCompare(b));
  return (
    <>
      {dirNames.map((name) => {
        const path = parentPath ? `${parentPath}/${name}` : name;
        return (
          <DirRow
            key={`d:${path}`}
            name={name}
            node={node.dirs.get(name)!}
            path={path}
            depth={depth}
            toggled={toggled}
            autoExpandDirs={autoExpandDirs}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
            renamingPath={renamingPath}
            onContextMenu={onContextMenu}
            onRename={onRename}
            onCancelRename={onCancelRename}
         />
        );
      })}
      {fileNames.map((name) => {
        const path = parentPath ? `${parentPath}/${name}` : name;
        if (renamingPath === path && onRename && onCancelRename) {
          return (
            <div
              key={`f:${path}`}
              className={FILE_TREE_ROW_CLASS_NAME}
              style={{ paddingInlineStart: 8 + depth * 14 }}
            >
              <FileTypeIcon name={name} />
              <FileRenameInput
                name={name}
                onCommit={(next) => onRename(path, next)}
                onCancel={onCancelRename}
             />
            </div>
          );
        }
        const openHandlers = tabOpenGestureHandlers<HTMLButtonElement>((intent) =>
          onOpenFile(path, intent),
        );
        return (
          <button
            key={`f:${path}`}
            type="button"
            className={FILE_TREE_ROW_CLASS_NAME}
            style={{ paddingInlineStart: 8 + depth * 14 }}
            {...openHandlers}
            onContextMenu={(event) => {
              if (!onContextMenu) return;
              event.preventDefault();
              onContextMenu(event, path);
            }}
            onKeyDown={(event) => {
              if (onContextMenu && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
                event.preventDefault();
                onContextMenu(event, path);
                return;
              }
              openHandlers.onKeyDown(event);
            }}
            title={m.a11y_keep_open({ name: ltr(path) })}
          >
            <FileTypeIcon name={name} />
            <span className="file-tree-name flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{name}</span>
          </button>
        );
      })}
    </>
  );
}

/** Shared scoped filter bar for CodeTab, WorktreeTab, and ArtifactsTab. */
export function FileTreeFilterBar({
  inputRef,
  query,
  matchCount,
  totalCount,
  onQueryChange,
  onOpenFirstMatch,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  matchCount: number;
  totalCount: number;
  onQueryChange: (value: string) => void;
  onOpenFirstMatch?: () => void;
}) {
  const hasQuery = query.trim().length > 0;
  return (
    <div className="flex shrink-0 items-center gap-1.5 border-b border-b-border-variant bg-background px-2 py-1.5">
      <div className="relative flex min-w-0 flex-1 items-center">
        <Search size={12} className="pointer-events-none absolute start-2 text-muted" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          placeholder={m.code_filter_placeholder()}
          aria-label={m.code_filter_aria()}
          className="h-6 w-full rounded border border-border bg-panel ps-6.5 pe-6 text-xs text-text placeholder:text-muted focus:border-primary focus:outline-none"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (query) {
                onQueryChange("");
              } else {
                event.currentTarget.blur();
              }
              return;
            }
            // IME-safe Enter: never trigger open while confirming a CJK composition candidate.
            if (event.key === "Enter" && !(event.nativeEvent.isComposing || event.keyCode === 229)) {
              if (onOpenFirstMatch && hasQuery && matchCount > 0) {
                event.preventDefault();
                event.stopPropagation();
                onOpenFirstMatch();
              }
            }
          }}
        />
        {query && (
          <button
            type="button"
            aria-label={m.code_filter_clear()}
            className="absolute end-1 inline-flex h-4 w-4 items-center justify-center rounded text-muted hover:bg-background hover:text-text"
            onClick={() => {
              onQueryChange("");
              inputRef.current?.focus();
            }}
          >
            <X size={11} aria-hidden="true" />
          </button>
        )}
      </div>
      {hasQuery && (
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted" aria-live="polite">
          {matchCount}/{totalCount}
        </span>
      )}
    </div>
  );
}
