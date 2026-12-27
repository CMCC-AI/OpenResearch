export interface FileTreeFilterResult {
  matchedPaths: string[];
  matchedPathSet: Set<string>;
  autoExpandDirs: Set<string>;
  firstMatch: string | null;
}

/** Split a filter query into lower-cased non-empty whitespace-delimited tokens. */
export function tokenizeTreeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** Collect every ancestor directory path for a slash-delimited relative path. */
function collectAncestorDirs(path: string, target: Set<string>) {
  let slash = path.indexOf("/");
  while (slash !== -1) {
    target.add(path.slice(0, slash));
    slash = path.indexOf("/", slash + 1);
  }
}

/**
 * Filter flat repo-relative file paths using case-insensitive multi-token matching.
 * Returns matched paths, a lookup set, ancestor dirs to auto-expand, and firstMatch.
 */
export function filterFilePaths(
  paths: readonly string[],
  query: string,
): FileTreeFilterResult {
  const tokens = tokenizeTreeQuery(query);
  if (tokens.length === 0) {
    return {
      matchedPaths: [...paths],
      matchedPathSet: new Set(paths),
      autoExpandDirs: new Set(),
      firstMatch: paths[0] ?? null,
    };
  }
  const matchedPaths: string[] = [];
  const matchedPathSet = new Set<string>();
  const autoExpandDirs = new Set<string>();
  for (const path of paths) {
    const lower = path.toLowerCase();
    if (tokens.every((token) => lower.includes(token))) {
      matchedPaths.push(path);
      matchedPathSet.add(path);
      collectAncestorDirs(path, autoExpandDirs);
    }
  }
  return {
    matchedPaths,
    matchedPathSet,
    autoExpandDirs,
    firstMatch: matchedPaths[0] ?? null,
  };
}

export interface ArtifactLikeEntry {
  path: string;
  isDir?: boolean;
  children?: ArtifactLikeEntry[];
}

export interface ArtifactFilterResult<T extends ArtifactLikeEntry> {
  entries: T[];
  matchCount: number;
  autoExpandDirs: Set<string>;
  firstMatch: string | null;
}

/** Recursively filter nested artifact tree entries while preserving matching ancestors. */
export function filterArtifactEntries<T extends ArtifactLikeEntry>(
  entries: readonly T[],
  query: string,
): ArtifactFilterResult<T> {
  const tokens = tokenizeTreeQuery(query);
  if (tokens.length === 0) {
    return {
      entries: [...entries],
      matchCount: 0,
      autoExpandDirs: new Set(),
      firstMatch: null,
    };
  }
  let matchCount = 0;
  let firstMatch: string | null = null;
  const autoExpandDirs = new Set<string>();

  const visit = (nodes: readonly T[]): T[] => {
    const kept: T[] = [];
    for (const node of nodes) {
      const lower = node.path.toLowerCase();
      const selfMatches = tokens.every((token) => lower.includes(token));
      if (node.isDir) {
        const filteredChildren = node.children
          ? visit(node.children as unknown as readonly T[])
          : [];
        if (filteredChildren.length > 0 || selfMatches) {
          if (filteredChildren.length > 0) {
            autoExpandDirs.add(node.path);
          }
          kept.push({ ...node, children: filteredChildren });
        }
      } else if (selfMatches) {
        matchCount += 1;
        if (firstMatch === null) firstMatch = node.path;
        collectAncestorDirs(node.path, autoExpandDirs);
        kept.push(node);
      }
    }
    return kept;
  };

  return {
    entries: visit(entries),
    matchCount,
    autoExpandDirs,
    firstMatch,
  };
}
