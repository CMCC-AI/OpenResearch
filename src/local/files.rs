//! Per-project artifacts directory — a plain folder on the user's machine
//! (`<data dir>/files/<project slug>/`). The filesystem is the source of
//! truth: no registry, no upload step. The dashboard's Artifacts tab is an
//! explorer over this folder. Files may live directly at the root or in any
//! user-chosen nested layout; no user-facing filename receives special handling.
//!
//! Serving is contained to the artifacts dir: requested paths are relative
//! (`is_safe_rel_path`) and must still resolve inside it once symlinks are
//! followed (`resolve_contained`), so nothing outside can be listed, read,
//! or deleted through the API.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{anyhow, Result};
use crate::store::data_dir;

use super::model::LocalProject;

/// Files surfaced by the OS that aren't the user's or the agent's.
const IGNORED: &[&str] = &[".DS_Store", "Thumbs.db"];

/// Listing cap — a runaway directory shouldn't stall the 2Hz event loop.
const MAX_ENTRIES: usize = 2000;

/// `<data dir>/files/`. The physical name stays stable for compatibility even
/// though the product surface is called Artifacts. A pre-v0.1.48 `artifacts/`
/// root is still migrated in place when no `files/` root exists; when both
/// exist, `files/` remains authoritative and the legacy root is untouched.
fn files_root() -> PathBuf {
    files_root_at(&data_dir())
}
fn files_root_at(data: &Path) -> PathBuf {
    let root = data.join("files");
    let legacy = data.join("artifacts");
    if !root.exists() && legacy.is_dir() {
        // Same filesystem (sibling dirs), so a plain rename; on failure fall
        // through — ensure_dir will create the new root and the legacy dir
        // simply stops being served.
        let _ = std::fs::rename(&legacy, &root);
    }
    root
}

/// `<data dir>/files/<slug>/` — slugs are unique per store and filesystem-safe.
pub fn files_dir(project: &LocalProject) -> PathBuf {
    files_root().join(&project.slug)
}

/// Resolve the same legacy layout for an explicitly bound Store, without
/// consulting another profile through the process-global data directory.
pub(crate) fn files_dir_at(data: &Path, slug: &str) -> PathBuf {
    files_root_at(data).join(slug)
}

/// The artifacts dir as the UI sees it, for recognizing artifact paths in chat
/// links. Deliberately NOT canonicalized: the absolute path the agent inlines
/// into the transcript comes from the un-canonicalized `files_dir` (the
/// `{artifacts}` playbook token in `opencode.rs` and report-writing guidance),
/// so the surfaced string must match it byte-for-byte or the UI's prefix match
/// misses on symlinked data dirs (e.g. `/tmp` → `/private/tmp`).
pub fn files_dir_display(project: &LocalProject) -> String {
    files_dir(project).to_string_lossy().into_owned()
}

/// Create the project's artifacts dir if missing and return it.
pub fn ensure_dir(project: &LocalProject) -> Result<PathBuf> {
    let dir = files_dir(project);
    std::fs::create_dir_all(&dir)
        .map_err(|e| anyhow!("Could not create {}: {}", dir.display(), e))?;
    Ok(dir)
}

/// Relative, no `..`/`.` segments, no backslashes — a requested path can't
/// escape the artifacts dir. Lexical only; symlink containment is enforced by
/// `resolve_contained`.
pub fn is_safe_rel_path(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && !p.contains('\\')
        && !p
            .split('/')
            .any(|seg| seg == ".." || seg == "." || seg.is_empty())
}

/// True when `path` resolves (following symlinks) to a location inside
/// `canonical_base`. Anything that fails to resolve is treated as outside.
fn resolves_inside(canonical_base: &Path, path: &Path) -> bool {
    crate::paths::canonicalize(path)
        .map(|c| c.starts_with(canonical_base))
        .unwrap_or(false)
}

/// Metadata for a listed entry: an escaping symlink yields `None` (skip), a
/// contained symlink its *followed* target metadata (`DirEntry::metadata`
/// never follows links). Shared by the tree walk and the fingerprint so both
/// see exactly the same entries.
fn followed_metadata(
    canonical_base: &Path,
    entry: &std::fs::DirEntry,
) -> Option<std::fs::Metadata> {
    let ft = entry.file_type().ok()?;
    if ft.is_symlink() {
        if !resolves_inside(canonical_base, &entry.path()) {
            return None;
        }
        std::fs::metadata(entry.path()).ok()
    } else {
        entry.metadata().ok()
    }
}

/// Join `rel_path` onto `base` and resolve it, requiring the result to stay
/// inside `base` once every symlink is followed. `is_safe_rel_path` already
/// blocks lexical escapes (`..`); this closes the remaining hole — a symlink
/// inside the dir pointing outside it. Internal symlinks still work.
///
/// Check and use are separate syscalls, so a link swapped in between could
/// still escape — accepted: the API is localhost-only and the artifacts dir is
/// written by the same user it would expose.
fn resolve_contained(base: &Path, rel_path: &str) -> Result<PathBuf> {
    if !is_safe_rel_path(rel_path) {
        return Err(anyhow!("invalid file path: {rel_path}"));
    }
    let canonical_base = crate::paths::canonicalize(base)
        .map_err(|e| anyhow!("Could not resolve {}: {}", base.display(), e))?;
    let path = canonical_base.join(rel_path);
    let canonical = crate::paths::canonicalize(&path)
        .map_err(|e| anyhow!("Could not read {}: {}", path.display(), e))?;
    if !canonical.starts_with(&canonical_base) {
        return Err(anyhow!("path escapes the artifacts directory: {rel_path}"));
    }
    Ok(canonical)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FilePresentation {
    Image,
    Audio,
    Video,
    Pdf,
    Text,
    Unknown,
    Download,
}

impl FilePresentation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Pdf => "pdf",
            Self::Text => "text",
            Self::Unknown => "unknown",
            Self::Download => "download",
        }
    }
}

/// Best-effort content type from a file extension (serving files).
pub fn content_type_for_path(path: &str) -> &'static str {
    let extension = path
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "md" | "markdown" | "mdx" => "text/markdown; charset=utf-8",
        "apng" => "image/apng",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "ico" => "image/x-icon",
        "jfif" | "jpg" | "jpeg" => "image/jpeg",
        "jxl" => "image/jxl",
        "pbm" => "image/x-portable-bitmap",
        "pgm" => "image/x-portable-graymap",
        "png" => "image/png",
        "pnm" => "image/x-portable-anymap",
        "ppm" => "image/x-portable-pixmap",
        "svg" => "image/svg+xml",
        "tif" | "tiff" => "image/tiff",
        "webp" => "image/webp",
        "aac" => "audio/aac",
        "aif" | "aiff" => "audio/aiff",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "mid" | "midi" => "audio/midi",
        "mp3" => "audio/mpeg",
        "oga" | "ogg" => "audio/ogg",
        "opus" => "audio/opus",
        "wav" => "audio/wav",
        "weba" => "audio/webm",
        "3gp" => "video/3gpp",
        "avi" => "video/x-msvideo",
        "m4v" | "mp4" => "video/mp4",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "mpeg" | "mpg" => "video/mpeg",
        "ogv" => "video/ogg",
        "webm" => "video/webm",
        "pdf" => "application/pdf",
        "eps" | "ps" => "application/postscript",
        "7z" => "application/x-7z-compressed",
        "bz2" => "application/x-bzip2",
        "gz" | "tgz" => "application/gzip",
        "rar" => "application/vnd.rar",
        "tar" => "application/x-tar",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "ods" => "application/vnd.oasis.opendocument.spreadsheet",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "eot" => "application/vnd.ms-fontobject",
        "otf" => "font/otf",
        "ttf" => "font/ttf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "json" | "jsonl" | "ipynb" => "application/json",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "txt" | "log" | "rst" | "bib" | "cfg" | "cmake" | "conf" | "dart" | "dockerignore"
        | "editorconfig" | "env" | "ex" | "exs" | "fs" | "fsx" | "gitattributes" | "gitignore"
        | "gitmodules" | "gql" | "graphql" | "gradle" | "hs" | "ini" | "jl" | "lock" | "lua"
        | "m" | "mm" | "nix" | "npmrc" | "properties" | "proto" | "qmd" | "r" | "rmd" | "swift"
        | "tex" => "text/plain; charset=utf-8",
        "htm" | "html" => "text/html; charset=utf-8",
        "xml" => "application/xml",
        "c" | "cc" | "cpp" | "cs" | "go" | "h" | "hpp" | "java" | "kt" | "php" | "pl" | "py"
        | "rb" | "rs" | "scala" | "sh" | "sql" | "toml" | "ts" | "tsx" | "vue" | "yaml" | "yml" => {
            "text/plain; charset=utf-8"
        }
        "css" => "text/css; charset=utf-8",
        "js" | "jsx" | "mjs" => "text/javascript; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn presentation_for_path(path: &str) -> FilePresentation {
    let content_type = content_type_for_path(path);
    if content_type.starts_with("image/") {
        FilePresentation::Image
    } else if content_type.starts_with("audio/") {
        FilePresentation::Audio
    } else if content_type.starts_with("video/") {
        FilePresentation::Video
    } else if content_type == "application/pdf" {
        FilePresentation::Pdf
    } else if content_type.starts_with("text/")
        || matches!(content_type, "application/json" | "application/xml")
        || matches!(
            path.rsplit('/')
                .next()
                .unwrap_or(path)
                .to_ascii_lowercase()
                .as_str(),
            "cargo.lock"
                | "dockerfile"
                | "gemfile"
                | "justfile"
                | "license"
                | "makefile"
                | "readme"
        )
        || path
            .rsplit('/')
            .next()
            .is_some_and(|name| name.starts_with(".env"))
    {
        FilePresentation::Text
    } else if content_type != "application/octet-stream" {
        FilePresentation::Download
    } else {
        FilePresentation::Unknown
    }
}

pub fn content_disposition_for_path(path: &str) -> &'static str {
    if matches!(
        presentation_for_path(path),
        FilePresentation::Download | FilePresentation::Unknown
    ) || matches!(
        content_type_for_path(path),
        "application/xml" | "text/html; charset=utf-8"
    ) {
        "attachment"
    } else {
        "inline"
    }
}

/// One node of the artifacts tree: a file or a directory with its children.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactEntry {
    pub name: String,
    /// Directory-relative, `/`-joined — the id for read/delete endpoints.
    pub path: String,
    pub is_dir: bool,
    /// 0 for directories.
    pub size: u64,
    pub modified_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presentation: Option<FilePresentation>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<ArtifactEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactsListing {
    /// Absolute path of the artifacts dir, shown in the UI so the user can
    /// write or drop files into it.
    pub dir: String,
    pub entries: Vec<ArtifactEntry>,
    pub truncated: bool,
}

fn mtime_ms(md: &std::fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_ignored(name: &str) -> bool {
    name.starts_with('.') || IGNORED.contains(&name)
}

fn is_curated_output_ignored(name: &str) -> bool {
    is_ignored(name)
        || name == "raw_results"
        || name.ends_with("_backup")
        || name.ends_with(".tmp")
        || name.ends_with(".pyc")
        || name.contains(".bak")
}

fn outputs_curated_root(project: &LocalProject) -> Option<PathBuf> {
    if !super::metabolomics::project_has_metabolomics_workspace(project) {
        return None;
    }
    if files_dir(project).join("outputs").exists() {
        return None;
    }
    let out_dir = super::metabolomics::project_outputs_dir(project);
    crate::paths::canonicalize(&out_dir)
        .ok()
        .filter(|path| path.is_dir())
}

fn collect_curated_output_tree(
    canonical_base: &Path,
    dir: &Path,
    rel_prefix: &str,
    seen: &mut usize,
) -> (Vec<ArtifactEntry>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (out, false);
    };
    for entry in entries.flatten() {
        if *seen >= MAX_ENTRIES {
            return (out, true);
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_curated_output_ignored(&name) {
            continue;
        }
        let Some(md) = followed_metadata(canonical_base, &entry) else {
            continue;
        };
        *seen += 1;
        let rel = format!("{rel_prefix}/{name}");
        if md.is_dir() {
            let (children, hit) =
                collect_curated_output_tree(canonical_base, &entry.path(), &rel, seen);
            truncated |= hit;
            if !children.is_empty() {
                out.push(ArtifactEntry {
                    name,
                    path: rel,
                    is_dir: true,
                    size: 0,
                    modified_at: mtime_ms(&md),
                    presentation: None,
                    children,
                });
            }
        } else if md.is_file() {
            let presentation = presentation_for_path(&rel);
            out.push(ArtifactEntry {
                name,
                path: rel,
                is_dir: false,
                size: md.len(),
                modified_at: mtime_ms(&md),
                presentation: Some(presentation),
                children: Vec::new(),
            });
        }
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    (out, truncated)
}

fn hash_curated_output_dir(base: &Path, dir: &Path, hasher: &mut DefaultHasher, seen: &mut usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if *seen >= MAX_ENTRIES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_curated_output_ignored(&name) {
            continue;
        }
        let Some(md) = followed_metadata(base, &entry) else {
            continue;
        };
        *seen += 1;
        if let Ok(rel) = entry.path().strip_prefix(base) {
            rel.to_string_lossy().hash(hasher);
        }
        if md.is_dir() {
            hash_curated_output_dir(base, &entry.path(), hasher, seen);
        } else {
            md.len().hash(hasher);
            mtime_ms(&md).hash(hasher);
        }
    }
}

/// Recursively build the tree under `dir`, counting nodes against
/// `MAX_ENTRIES`. Returns (children, hit_cap). Symlinks resolving outside
/// `canonical_base` are skipped — the serve endpoints would refuse them.
fn collect_tree(
    canonical_base: &Path,
    dir: &Path,
    rel_prefix: &str,
    seen: &mut usize,
) -> (Vec<ArtifactEntry>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (out, false);
    };
    for entry in entries.flatten() {
        if *seen >= MAX_ENTRIES {
            return (out, true);
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_ignored(&name) {
            continue;
        }
        let Some(md) = followed_metadata(canonical_base, &entry) else {
            continue;
        };
        *seen += 1;
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        if md.is_dir() {
            let (children, hit) = collect_tree(canonical_base, &entry.path(), &rel, seen);
            truncated |= hit;
            out.push(ArtifactEntry {
                name,
                path: rel,
                is_dir: true,
                size: 0,
                modified_at: mtime_ms(&md),
                presentation: None,
                children,
            });
        } else if md.is_file() {
            let presentation = presentation_for_path(&rel);
            out.push(ArtifactEntry {
                name,
                path: rel,
                is_dir: false,
                size: md.len(),
                modified_at: mtime_ms(&md),
                presentation: Some(presentation),
                children: Vec::new(),
            });
        }
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    (out, truncated)
}

/// Scan the artifacts dir (creating it if missing) into a plain file tree.
pub fn list(project: &LocalProject) -> Result<ArtifactsListing> {
    let dir = ensure_dir(project)?;
    let canonical = crate::paths::canonicalize(&dir)
        .map_err(|e| anyhow!("Could not resolve {}: {}", dir.display(), e))?;
    let mut seen = 0;
    let (mut entries, mut truncated) = collect_tree(&canonical, &canonical, "", &mut seen);
    if let Some(canonical_out) = outputs_curated_root(project) {
        let mut children = Vec::new();
        for subdir_name in super::metabolomics::CURATED_OUTPUT_ARTIFACT_SUBDIRS {
            if seen >= MAX_ENTRIES {
                truncated = true;
                break;
            }
            let subdir = canonical_out.join(subdir_name);
            let Ok(md) = std::fs::symlink_metadata(&subdir) else {
                continue;
            };
            if md.is_dir() && resolves_inside(&canonical_out, &subdir) {
                seen += 1;
                let (sub_children, hit) = collect_curated_output_tree(
                    &canonical_out,
                    &subdir,
                    &format!("outputs/{subdir_name}"),
                    &mut seen,
                );
                truncated |= hit;
                if !sub_children.is_empty() {
                    children.push(ArtifactEntry {
                        name: (*subdir_name).to_string(),
                        path: format!("outputs/{subdir_name}"),
                        is_dir: true,
                        size: 0,
                        modified_at: mtime_ms(&md),
                        presentation: None,
                        children: sub_children,
                    });
                }
            }
        }
        if !children.is_empty() {
            children.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
            let out_modified = std::fs::metadata(&canonical_out)
                .map(|m| mtime_ms(&m))
                .unwrap_or(0);
            entries.push(ArtifactEntry {
                name: "outputs".to_string(),
                path: "outputs".to_string(),
                is_dir: true,
                size: 0,
                modified_at: out_modified,
                presentation: None,
                children,
            });
            entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
        }
    }
    Ok(ArtifactsListing {
        dir: dir.to_string_lossy().into_owned(),
        entries,
        truncated,
    })
}

/// Explicit case exports browse only the selected conversation's research roots.
/// Ordinary artifact polling retains its small, independent listing budget.
pub fn case_entries(
    base: &Path,
    roots: &[String],
    selected: Option<&str>,
    recursive: bool,
) -> Result<Vec<ArtifactEntry>> {
    const CASE_ENTRIES: usize = 20_000;
    fn entry(
        path: &Path,
        scope: &Path,
        relative: &str,
        depth: usize,
        budget: &mut usize,
        ancestors: &mut Vec<PathBuf>,
    ) -> Result<ArtifactEntry> {
        let canonical = crate::paths::canonicalize(path)?;
        if !canonical.starts_with(scope) {
            return Err(anyhow!("成果链接指向所选对话之外：{relative}"));
        }
        if *budget == 0 {
            return Err(anyhow!(
                "所选成果目录超过 20,000 条记录，请选择更小的子目录"
            ));
        }
        *budget -= 1;
        let md = std::fs::metadata(&canonical)?;
        let mut children = Vec::new();
        if md.is_dir() && depth > 0 {
            if ancestors.contains(&canonical) {
                return Err(anyhow!("成果目录存在循环链接：{relative}"));
            }
            ancestors.push(canonical.clone());
            for child in std::fs::read_dir(path)? {
                let child = child?;
                let name = child.file_name().to_string_lossy().into_owned();
                if !is_ignored(&name) {
                    children.push(entry(
                        &child.path(),
                        scope,
                        &format!("{relative}/{name}"),
                        depth - 1,
                        budget,
                        ancestors,
                    )?);
                }
            }
            ancestors.pop();
            children.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
        } else if md.is_dir() && depth == 0 && ancestors.len() >= 64 {
            return Err(anyhow!("成果目录层级过深：{relative}"));
        }
        Ok(ArtifactEntry {
            name: relative.rsplit('/').next().unwrap_or(relative).to_owned(),
            path: relative.to_owned(),
            is_dir: md.is_dir(),
            size: if md.is_file() { md.len() } else { 0 },
            modified_at: mtime_ms(&md),
            presentation: md.is_file().then(|| presentation_for_path(relative)),
            children,
        })
    }
    let mut out = Vec::new();
    let mut budget = CASE_ENTRIES;
    for root in roots {
        if !is_safe_rel_path(root) {
            return Err(anyhow!("成果目录无效"));
        }
        let relative = match selected {
            Some(path) if path == root || path.starts_with(&format!("{root}/")) => path,
            Some(_) => continue,
            None => root,
        };
        if !is_safe_rel_path(relative) {
            return Err(anyhow!("成果路径无效"));
        }
        let root_path = base.join(root);
        if !root_path.exists() && selected.is_none() {
            continue;
        }
        let canonical_base = crate::paths::canonicalize(base)?;
        let scope = crate::paths::canonicalize(&root_path)?;
        if scope != canonical_base.join(root) {
            return Err(anyhow!("成果目录越界"));
        }
        out.push(entry(
            &base.join(relative),
            &scope,
            relative,
            if recursive { 64 } else { 1 },
            &mut budget,
            &mut Vec::new(),
        )?);
    }
    if selected.is_some() && out.is_empty() {
        return Err(anyhow!("只能选择当前对话关联的成果目录"));
    }
    Ok(out)
}

/// A contained artifact path suitable for streaming without buffering.
pub fn file_path(project: &LocalProject, rel_path: &str) -> Result<PathBuf> {
    if let Some(sub_rel) = rel_path.strip_prefix("outputs/") {
        if let Some(canonical_out) = outputs_curated_root(project) {
            if is_safe_rel_path(sub_rel) {
                let first = sub_rel.split('/').next().unwrap_or("");
                if super::metabolomics::CURATED_OUTPUT_ARTIFACT_SUBDIRS.contains(&first)
                    && !sub_rel.split('/').any(is_curated_output_ignored)
                {
                    return resolve_contained(&canonical_out, sub_rel);
                }
            }
        }
    }
    resolve_contained(&files_dir(project), rel_path)
}

/// Delete a file or folder in the artifacts dir.
///
/// The final component is deleted literally — a symlink is removed, never
/// followed — but every parent segment must resolve inside the artifacts dir, or
/// `a/b` with `a -> /elsewhere` would delete outside it.
pub fn delete_entry(project: &LocalProject, rel_path: &str) -> Result<()> {
    if !is_safe_rel_path(rel_path) {
        return Err(anyhow!("invalid file path: {rel_path}"));
    }
    let base = files_dir(project);
    let parent = match rel_path.rsplit_once('/') {
        Some((parent_rel, _)) => resolve_contained(&base, parent_rel)?,
        None => crate::paths::canonicalize(&base)
            .map_err(|e| anyhow!("Could not resolve {}: {}", base.display(), e))?,
    };
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let path = parent.join(name);
    let md = std::fs::symlink_metadata(&path)
        .map_err(|e| anyhow!("Could not stat {}: {}", path.display(), e))?;
    if md.is_dir() {
        std::fs::remove_dir_all(&path)
    } else {
        std::fs::remove_file(&path)
    }
    .map_err(|e| anyhow!("Could not delete {}: {}", path.display(), e))
}

/// Cheap change fingerprint (paths + sizes + mtimes) for the SSE diff loop.
/// A missing dir hashes to a stable value, so first creation is a change.
pub fn fingerprint(project: &LocalProject) -> u64 {
    let mut hasher = DefaultHasher::new();
    let mut seen = 0;
    if let Ok(canonical) = crate::paths::canonicalize(files_dir(project)) {
        hash_dir(&canonical, &canonical, &mut hasher, &mut seen);
    }
    if let Some(canonical_out) = outputs_curated_root(project) {
        for subdir_name in super::metabolomics::CURATED_OUTPUT_ARTIFACT_SUBDIRS {
            if seen >= MAX_ENTRIES {
                break;
            }
            let subdir = canonical_out.join(subdir_name);
            if subdir.is_dir() && resolves_inside(&canonical_out, &subdir) {
                hash_curated_output_dir(&canonical_out, &subdir, &mut hasher, &mut seen);
            }
        }
    }
    hasher.finish()
}

/// Hash the tree under `dir`, skipping (like `collect_tree`) symlinks that
/// resolve outside `base`, so the fingerprint tracks exactly what's listed.
fn hash_dir(base: &Path, dir: &Path, hasher: &mut DefaultHasher, seen: &mut usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if *seen >= MAX_ENTRIES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_ignored(&name) {
            continue;
        }
        let Some(md) = followed_metadata(base, &entry) else {
            continue;
        };
        *seen += 1;
        if let Ok(rel) = entry.path().strip_prefix(base) {
            rel.to_string_lossy().hash(hasher);
        }
        if md.is_dir() {
            hash_dir(base, &entry.path(), hasher, seen);
        } else {
            md.len().hash(hasher);
            mtime_ms(&md).hash(hasher);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    /// Fresh scratch dir with a `base/` (the artifacts dir under test) and an
    /// `outside/` holding a file symlinks will try to escape to.
    fn scratch() -> (PathBuf, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("orx-files-{}", uuid::Uuid::new_v4()));
        let base = root.join("base");
        let outside = root.join("outside");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        (root, base, outside)
    }

    #[test]
    fn case_selection_leaves_large_intermediate_data_and_other_studies_in_source() {
        let (root, base, _) = scratch();
        let study = "research/study_selected";
        std::fs::create_dir_all(base.join(format!("{study}/paper"))).unwrap();
        std::fs::create_dir_all(base.join(format!("{study}/features"))).unwrap();
        std::fs::create_dir_all(base.join("research/study_other")).unwrap();
        std::fs::write(base.join(format!("{study}/paper/report.md")), "report").unwrap();
        for n in 0..2100 {
            std::fs::write(base.join(format!("{study}/features/{n}.parquet")), "data").unwrap();
        }
        let roots = vec![study.to_owned()];
        let shallow = case_entries(&base, &roots, None, false).unwrap();
        assert_eq!(shallow[0].children.len(), 2);
        assert!(shallow[0]
            .children
            .iter()
            .all(|row| row.children.is_empty()));
        let selected = format!("{study}/paper");
        let exported = case_entries(&base, &roots, Some(&selected), true).unwrap();
        assert_eq!(exported.len(), 1);
        assert_eq!(
            exported[0].children[0].path,
            format!("{selected}/report.md")
        );
        assert_eq!(
            std::fs::read_dir(base.join(format!("{study}/features")))
                .unwrap()
                .count(),
            2100
        );
        assert!(case_entries(&base, &roots, Some("research/study_other"), true).is_err());
        assert!(case_entries(
            &base,
            &roots,
            Some("research/study_selected/../study_other"),
            true
        )
        .is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn case_selection_rejects_symlinks_to_other_studies_and_cycles() {
        let (root, base, outside) = scratch();
        std::fs::create_dir_all(base.join("research/study_a/paper")).unwrap();
        std::fs::create_dir_all(base.join("research/study_b")).unwrap();
        symlink(
            base.join("research/study_b"),
            base.join("research/study_a/foreign"),
        )
        .unwrap();
        symlink(
            base.join("research/study_a/paper"),
            base.join("research/study_a/paper/loop"),
        )
        .unwrap();
        let roots = vec!["research/study_a".into()];
        assert!(case_entries(&base, &roots, Some("research/study_a/foreign"), true).is_err());
        assert!(case_entries(&base, &roots, Some("research/study_a/paper"), true).is_err());
        symlink(outside, base.join("research/linked")).unwrap();
        assert!(case_entries(&base, &["research/linked".into()], None, false).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_lexical_escapes() {
        let (root, base, _) = scratch();
        for bad in ["../x", "/etc/passwd", "a/../b", "a/./b", "", "a\\b"] {
            assert!(resolve_contained(&base, bad).is_err(), "accepted {bad:?}");
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn blocks_symlink_file_escape() {
        let (root, base, outside) = scratch();
        symlink(outside.join("secret.txt"), base.join("link.txt")).unwrap();
        assert!(resolve_contained(&base, "link.txt").is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn blocks_symlink_dir_escape() {
        let (root, base, outside) = scratch();
        symlink(&outside, base.join("sub")).unwrap();
        assert!(resolve_contained(&base, "sub/secret.txt").is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn allows_internal_symlink() {
        let (root, base, _) = scratch();
        std::fs::write(base.join("real.txt"), "data").unwrap();
        symlink("real.txt", base.join("alias.txt")).unwrap();
        let resolved = resolve_contained(&base, "alias.txt").unwrap();
        assert_eq!(std::fs::read_to_string(resolved).unwrap(), "data");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn allows_regular_files() {
        let (root, base, _) = scratch();
        std::fs::create_dir(base.join("exp")).unwrap();
        std::fs::write(base.join("exp/report.md"), "# T").unwrap();
        assert!(resolve_contained(&base, "exp/report.md").is_ok());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn listing_skips_escaping_symlinks_keeps_internal() {
        let (root, base, outside) = scratch();
        std::fs::write(base.join("real.txt"), "data").unwrap();
        symlink("real.txt", base.join("alias.txt")).unwrap();
        symlink(outside.join("secret.txt"), base.join("leak.txt")).unwrap();
        symlink(&outside, base.join("leakdir")).unwrap();
        let canonical = crate::paths::canonicalize(&base).unwrap();
        let (entries, truncated) = collect_tree(&canonical, &canonical, "", &mut 0);
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["alias.txt", "real.txt"]);
        assert!(!truncated);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn listing_gives_project_and_experiment_names_no_special_order() {
        let (root, base, _) = scratch();
        for name in ["project", "baseline", "notes"] {
            std::fs::create_dir(base.join(name)).unwrap();
        }
        std::fs::write(base.join("summary.md"), "# Summary").unwrap();
        let canonical = crate::paths::canonicalize(&base).unwrap();
        let (entries, truncated) = collect_tree(&canonical, &canonical, "", &mut 0);
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["baseline", "notes", "project", "summary.md"]);
        assert!(!truncated);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn report_md_is_an_ordinary_nested_file() {
        let (root, base, _) = scratch();
        std::fs::create_dir(base.join("exp")).unwrap();
        std::fs::write(base.join("exp/analysis.md"), "# Analysis").unwrap();
        std::fs::write(base.join("exp/report.md"), "# Report").unwrap();
        let canonical = crate::paths::canonicalize(&base).unwrap();
        let (entries, _) = collect_tree(&canonical, &canonical, "", &mut 0);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "exp");
        let names: Vec<&str> = entries[0]
            .children
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["analysis.md", "report.md"]);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn content_types_cover_browser_media_families() {
        for (path, expected_type, expected_presentation) in [
            ("figure.AVIF", "image/avif", FilePresentation::Image),
            ("figure.jpeg", "image/jpeg", FilePresentation::Image),
            (
                "figure.ppm",
                "image/x-portable-pixmap",
                FilePresentation::Image,
            ),
            ("figure.svg", "image/svg+xml", FilePresentation::Image),
            ("sample.flac", "audio/flac", FilePresentation::Audio),
            ("sample.m4a", "audio/mp4", FilePresentation::Audio),
            ("sample.webm", "video/webm", FilePresentation::Video),
            ("sample.mov", "video/quicktime", FilePresentation::Video),
            ("paper.pdf", "application/pdf", FilePresentation::Pdf),
            (
                "source.rs",
                "text/plain; charset=utf-8",
                FilePresentation::Text,
            ),
            (
                "Makefile",
                "application/octet-stream",
                FilePresentation::Text,
            ),
            (
                ".gitignore",
                "text/plain; charset=utf-8",
                FilePresentation::Text,
            ),
            (
                "Cargo.lock",
                "text/plain; charset=utf-8",
                FilePresentation::Text,
            ),
            (
                ".env.local",
                "application/octet-stream",
                FilePresentation::Text,
            ),
            (
                "archive.bin",
                "application/octet-stream",
                FilePresentation::Unknown,
            ),
            (
                "drawing.eps",
                "application/postscript",
                FilePresentation::Download,
            ),
        ] {
            assert_eq!(
                content_type_for_path(path),
                expected_type,
                "wrong type for {path}"
            );
            assert_eq!(presentation_for_path(path), expected_presentation);
        }
        assert_eq!(content_disposition_for_path("page.html"), "attachment");
        assert_eq!(content_disposition_for_path("figure.svg"), "inline");
    }
}

#[cfg(test)]
mod metabolomics_bridge_tests {
    use super::*;

    #[test]
    fn curated_metabolomics_outputs_appear_in_project_files_without_msdial_noise() {
        let temp = std::env::temp_dir().join(format!("orx-files-meta-{}", uuid::Uuid::new_v4()));
        let repo = temp.join("repo");
        std::fs::create_dir_all(repo.join("outputs/report")).unwrap();
        std::fs::create_dir_all(repo.join("outputs/msdial/raw_results")).unwrap();
        std::fs::write(repo.join("outputs/report/scientific_report.md"), "# Report").unwrap();
        std::fs::write(repo.join("outputs/msdial/huge.mdmsp"), "noise").unwrap();

        let project = LocalProject {
            id: "meta-bridge-1".into(),
            name: "Meta Bridge".into(),
            slug: format!("meta-bridge-{}", uuid::Uuid::new_v4()),
            github_owner: String::new(),
            github_repo: String::new(),
            github_sync_enabled: false,
            baseline_branch: "main".into(),
            repo_path: repo.to_string_lossy().into_owned(),
            run_command: None,
            paper_id: None,
            created_at: 1,
            updated_at: 1,
        };
        super::super::metabolomics::ensure_workbench_state(&project).unwrap();
        let files_root = ensure_dir(&project).unwrap();
        std::fs::write(files_root.join("chat-note.md"), "# Note").unwrap();

        let listing = list(&project).expect("list project artifacts");
        let outputs_node = listing
            .entries
            .iter()
            .find(|e| e.is_dir && e.path == "outputs")
            .expect("curated outputs root should be listed");
        assert!(outputs_node
            .children
            .iter()
            .any(|c| c.path == "outputs/report"));
        assert!(!outputs_node
            .children
            .iter()
            .any(|c| c.path == "outputs/msdial"));
        assert!(listing.entries.iter().any(|e| e.path == "chat-note.md"));

        let resolved =
            file_path(&project, "outputs/report/scientific_report.md").expect("resolve report");
        assert!(resolved.ends_with("scientific_report.md"));
        assert!(file_path(&project, "outputs/msdial/huge.mdmsp").is_err());

        let _ = std::fs::remove_dir_all(&files_root);
        let _ = std::fs::remove_dir_all(&temp);
    }
}
