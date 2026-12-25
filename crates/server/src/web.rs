use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, ensure};
use axum::{
    body::Body,
    extract::State,
    http::{HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};

#[derive(Clone, Debug)]
pub(crate) struct WebAssets {
    root: PathBuf,
}

impl WebAssets {
    pub(crate) fn from_dir(path: impl AsRef<Path>) -> Result<Self> {
        let root = std::fs::canonicalize(path.as_ref()).with_context(|| {
            format!(
                "WIREYN_WEB_DIR does not exist or cannot be resolved: {}",
                path.as_ref().display()
            )
        })?;
        let assets = Self { root };
        ensure!(
            assets.resolve(Path::new("index.html")).is_some(),
            "WIREYN_WEB_DIR must contain index.html: {}",
            assets.root.display()
        );
        Ok(assets)
    }

    fn resolve(&self, relative: &Path) -> Option<PathBuf> {
        let file = self.root.join(relative).canonicalize().ok()?;
        (file.starts_with(&self.root) && file.is_file()).then_some(file)
    }

    pub(crate) fn display_info(&self) -> std::path::Display<'_> {
        self.root.display()
    }
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn parse_safe_relative(raw_path: &str) -> Option<PathBuf> {
    let trimmed = raw_path.trim_start_matches('/');
    if trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let mut rel = PathBuf::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains('\0') || seg.contains('\\') {
            return None;
        }
        let p = Path::new(seg);
        let mut comps = p.components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(name)), None) => rel.push(name),
            _ => return None,
        }
    }
    Some(rel)
}

fn decode_percent_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_reserved_api_path(path: &str) -> bool {
    path == "/healthz" || path == "/v1" || path.starts_with("/v1/")
}

async fn file_response(file_path: &Path, cache_control: &'static str, head_only: bool) -> Response {
    let bytes = match tokio::fs::read(file_path).await {
        Ok(b) => b,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    let len = bytes.len();
    let body = if head_only {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type_for(file_path)),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
        ),
    );
    if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, val);
    }
    resp
}

pub(crate) async fn serve(State(assets): State<WebAssets>, method: Method, uri: Uri) -> Response {
    let head_only = match method {
        Method::GET => false,
        Method::HEAD => true,
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    };

    let Some(decoded_path) = decode_percent_path(uri.path()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if is_reserved_api_path(&decoded_path) {
        return StatusCode::NOT_FOUND.into_response();
    }

    let Some(rel) = parse_safe_relative(&decoded_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    if !rel.as_os_str().is_empty()
        && let Some(canon) = assets.resolve(&rel)
    {
        let is_immutable = rel
            .components()
            .next()
            .is_some_and(|c| c.as_os_str() == "assets");
        let cache = if is_immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return file_response(&canon, cache, head_only).await;
    }

    // SPA fallback only for extension-less routes.
    let last_has_ext = rel
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.contains('.'));
    if !last_has_ext && let Some(index) = assets.resolve(Path::new("index.html")) {
        return file_response(&index, "no-cache", head_only).await;
    }

    StatusCode::NOT_FOUND.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::any};
    use uuid::Uuid;

    fn make_temp_web_dir() -> Result<PathBuf> {
        let dir = std::env::temp_dir().join(format!("wireyn-web-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("assets"))?;
        std::fs::write(
            dir.join("index.html"),
            "<!doctype html><title>Wireyn</title>",
        )?;
        std::fs::write(dir.join("assets/app.js"), "console.log('ok');")?;
        Ok(dir)
    }

    #[tokio::test]
    async fn serves_static_assets_spa_fallback_and_blocks_traversal_and_api() -> Result<()> {
        let dir = make_temp_web_dir()?;
        let assets = WebAssets::from_dir(&dir)?;
        let router = Router::new().fallback_service(any(serve).with_state(assets));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, router).await });

        let http = reqwest::Client::new();
        let root = http.get(format!("{base}/")).send().await?;
        assert_eq!(root.status(), 200);
        assert_eq!(root.headers()[header::X_FRAME_OPTIONS], "DENY");
        assert!(
            root.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()?
                .contains("frame-ancestors 'none'")
        );
        assert!(root.text().await?.contains("<title>Wireyn</title>"));

        let js = http.get(format!("{base}/assets/app.js")).send().await?;
        assert_eq!(js.status(), 200);
        assert_eq!(
            js.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=31536000, immutable")
        );
        assert!(js.text().await?.contains("console.log"));

        let spa = http.get(format!("{base}/activities/123")).send().await?;
        assert_eq!(spa.status(), 200);
        assert!(spa.text().await?.contains("<title>Wireyn</title>"));

        let missing_asset = http.get(format!("{base}/assets/missing.js")).send().await?;
        assert_eq!(missing_asset.status(), 404);

        let missing_api = http.get(format!("{base}/v1/missing")).send().await?;
        assert_eq!(missing_api.status(), 404);

        let traversal = http.get(format!("{base}/%2e%2e/secret.txt")).send().await?;
        assert_eq!(traversal.status(), 404);

        let bad_method = http.post(format!("{base}/")).send().await?;
        assert_eq!(bad_method.status(), 405);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
