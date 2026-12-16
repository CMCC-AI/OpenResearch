use super::*;

// --- embedded SPA ----------------------------------------------------------

/// ui/dist, embedded at release build time (debug builds read from disk).
#[derive(rust_embed::RustEmbed)]
#[folder = "ui/dist"]
struct UiDist;

const NOT_BUILT_PAGE: &str = "<!doctype html><html><head><title>orx up</title></head>\
<body style=\"font-family:system-ui;background:#111;color:#ddd;display:grid;place-items:center;height:100vh;margin:0\">\
<div><h1>UI not built</h1><p>Run <code>pnpm build</code> in <code>ui/</code>, then rebuild orx.</p>\
<p>The API is live at <code>/api/health</code>.</p></div></body></html>";

fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript",
        Some("css") => "text/css",
        Some("svg") => "image/svg+xml",
        Some("json") | Some("map") => "application/json",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("mjs") => "text/javascript",
        Some("wasm") => "application/wasm",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn is_static_asset_path(path: &str) -> bool {
    matches!(
        path.rsplit('.').next(),
        Some(
            "js" | "mjs"
                | "css"
                | "svg"
                | "png"
                | "webp"
                | "jpg"
                | "jpeg"
                | "ico"
                | "woff"
                | "woff2"
                | "ttf"
                | "wasm"
                | "map"
        )
    )
}

/// Local `orx` always hosts the SPA at `/`. Injecting a static `<base href="/" />`
/// before `<script>`/`<link>` ensures Chromium's HTML preload scanner resolves
/// `./assets/*` from `/` on deep links instead of hitting `<route>/assets/*`.
fn with_local_root_base(bytes: Vec<u8>) -> Vec<u8> {
    let Ok(html) = std::str::from_utf8(&bytes) else {
        return bytes;
    };
    let head_prefix = html.split("<script").next().unwrap_or("");
    if head_prefix.contains("<base ") {
        return bytes;
    }
    if let Some((head, tail)) = html.split_once("<meta charset=\"UTF-8\" />") {
        let mut out = String::with_capacity(html.len() + 24);
        out.push_str(head);
        out.push_str("<meta charset=\"UTF-8\" />\n    <base href=\"/\" />");
        out.push_str(tail);
        return out.into_bytes();
    }
    bytes
}

fn asset_response(path: &str, file: rust_embed::EmbeddedFile) -> Response {
    // index.html must revalidate every load or browsers heuristically cache it
    // and keep loading a stale (hashed) bundle; the hashed assets themselves
    // are immutable by name. favicon.svg is likewise served under a fixed name.
    let cache = if path == "index.html" || path == "favicon.svg" {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    };
    let body = if path == "index.html" {
        with_local_root_base(file.data.into_owned())
    } else {
        file.data.into_owned()
    };
    (
        [
            (header::CONTENT_TYPE, mime_for(path)),
            (header::CACHE_CONTROL, cache),
        ],
        body,
    )
        .into_response()
}

/// Every non-/api path: exact asset if it exists, index.html
/// otherwise (SPA client routing), friendly page when the UI isn't built.
pub(crate) async fn spa(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.starts_with("api/") || path == "api" {
        return not_found("route").into_response();
    }
    let candidate = if path.is_empty() { "index.html" } else { path };
    if let Some(file) = UiDist::get(candidate) {
        return asset_response(candidate, file);
    }
    if is_static_asset_path(candidate) {
        return not_found("asset").into_response();
    }
    match UiDist::get("index.html") {
        Some(file) => asset_response("index.html", file),
        None => Html(NOT_BUILT_PAGE).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_static_root_base_for_deep_link_preload_scanner() {
        let html = "<!doctype html><html><head><meta charset=\"UTF-8\" /><script>document.write('<base href=\"/\">');</script><link rel=\"stylesheet\" href=\"./assets/a.css\"></head></html>";
        let rewritten = String::from_utf8(with_local_root_base(html.as_bytes().to_vec())).unwrap();
        assert!(rewritten.contains("<meta charset=\"UTF-8\" />\n    <base href=\"/\" />"));
        assert_eq!(
            String::from_utf8(with_local_root_base(rewritten.as_bytes().to_vec())).unwrap(),
            rewritten
        );
        assert!(!is_static_asset_path("projects/1.2"));
        assert!(is_static_asset_path("settings/assets/index.css"));
    }
}
