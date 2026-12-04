//! Delegated visual inspection for text-only models.
use std::path::{Path, PathBuf};
use std::time::Duration;

use clap::Args;

use crate::error::{anyhow, Result};
use crate::local::harness::{chat_harness, resolve_vision_model_probed, ImageInspect};
use crate::store::Store;

#[derive(Args, Debug)]
pub struct VisionArgs {
    /// Path to the image file to inspect.
    pub path: PathBuf,
    /// Question or inspection instruction for the vision model.
    #[arg(
        long,
        default_value = "Describe what is shown in this image accurately, including any text, numbers, labels, plots, axes, or errors."
    )]
    pub prompt: String,
    /// Project id for use outside an agent session.
    #[arg(long)]
    pub project: Option<String>,
    /// Harness id to run the vision model through (defaults to session harness or opencode).
    #[arg(long)]
    pub harness: Option<String>,
    /// Explicit vision-capable model id to use instead of auto-selection.
    #[arg(long)]
    pub model: Option<String>,
    /// Timeout in seconds for the delegated vision call.
    #[arg(long, default_value_t = 120)]
    pub timeout_secs: u64,
}

fn is_supported_image_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| {
            matches!(
                ext.as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "tif" | "tiff"
            )
        })
}

fn validate_image_path(path: &Path, allowed_roots: &[PathBuf]) -> Result<PathBuf> {
    if !is_supported_image_extension(path) {
        return Err(anyhow!(
            "Unsupported image format for `{}` (supported: png, jpg, jpeg, gif, webp, bmp, tif, tiff).",
            path.display()
        ));
    }
    let canonical = std::fs::canonicalize(path)
        .map_err(|e| anyhow!("Cannot access image `{}`: {e}", path.display()))?;
    if !canonical.is_file() {
        return Err(anyhow!("`{}` is not a file.", path.display()));
    }
    if !allowed_roots.is_empty()
        && !allowed_roots
            .iter()
            .filter_map(|root| std::fs::canonicalize(root).ok())
            .any(|root| canonical.starts_with(&root))
    {
        return Err(anyhow!(
            "Image `{}` is outside the current project workspace, materials, and attachments.",
            path.display()
        ));
    }
    Ok(canonical)
}

pub async fn run(args: VisionArgs) -> Result<()> {
    let store = Store::open()?;
    let session = crate::local::chat::launching_chat_session()
        .map(|id| {
            store
                .get_chat_session(&id)?
                .ok_or_else(|| anyhow!("agent session not found"))
        })
        .transpose()?;

    if let (Some(session), Some(requested_project)) = (&session, &args.project) {
        if session.project_id != *requested_project {
            return Err(anyhow!("不能跨项目读取图像"));
        }
    }

    let project_id = session
        .as_ref()
        .map(|s| s.project_id.clone())
        .or(args.project.clone());

    let mut allowed_roots = Vec::new();
    if let Some(ref pid) = project_id {
        let project = store
            .get_local_project(pid)?
            .ok_or_else(|| anyhow!("project not found"))?;
        if !project.repo_path.trim().is_empty() {
            allowed_roots.push(PathBuf::from(project.repo_path));
        }
        if let Ok(cwd) = std::env::current_dir() {
            allowed_roots.push(cwd);
        }
        allowed_roots.push(crate::local::materials::root());
        if let Ok(att) = crate::local::chat::attachments_dir() {
            allowed_roots.push(att);
        }
    }

    let canonical_path = validate_image_path(&args.path, &allowed_roots)?;

    let preferred_harness = args
        .harness
        .as_deref()
        .or_else(|| session.as_ref().map(|s| s.harness.as_str()))
        .unwrap_or("opencode");

    let target_harness = if preferred_harness == "opencode" {
        "opencode"
    } else {
        // Currently OpenCode owns delegated read-only image inspection; fall back
        // to it when another harness is active.
        "opencode"
    };

    let harness_impl = chat_harness(target_harness)
        .ok_or_else(|| anyhow!("Vision harness `{target_harness}` is unavailable"))?;

    let preferred_model = args.model.as_deref().or_else(|| {
        session
            .as_ref()
            .filter(|s| s.harness == target_harness)
            .and_then(|s| s.model.as_deref())
    });

    let vision_model = match args.model.as_deref() {
        Some(explicit) => explicit.to_string(),
        None => resolve_vision_model_probed(target_harness, preferred_model)
            .await
            .ok_or_else(|| {
                anyhow!("No vision-capable model is currently available in `{target_harness}`.")
            })?,
    };

    let output = harness_impl
        .inspect_image(ImageInspect {
            image_path: &canonical_path,
            prompt: &args.prompt,
            model: &vision_model,
            timeout: Duration::from_secs(args.timeout_secs),
        })
        .await?;

    println!("{output}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_image_path_enforces_extension_and_allowed_roots() {
        let dir = std::env::temp_dir().join(format!("orx-vision-test-{}", uuid::Uuid::new_v4()));
        let allowed = dir.join("workspace");
        let outside = dir.join("outside");
        std::fs::create_dir_all(&allowed).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let good_img = allowed.join("plot.PNG");
        std::fs::write(&good_img, b"fake png").unwrap();
        let bad_ext = allowed.join("notes.txt");
        std::fs::write(&bad_ext, b"text").unwrap();
        let outside_img = outside.join("secret.png");
        std::fs::write(&outside_img, b"fake png").unwrap();

        assert!(validate_image_path(&good_img, std::slice::from_ref(&allowed)).is_ok());
        assert!(validate_image_path(&bad_ext, std::slice::from_ref(&allowed)).is_err());
        assert!(validate_image_path(&outside_img, std::slice::from_ref(&allowed)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
