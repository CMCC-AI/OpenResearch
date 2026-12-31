//! Shared locale normalization, HTTP request extraction, and live change notifications.
//!
//! Supported UI/API locales are `en` (English, default) and `zh-CN` (Simplified Chinese).
//! Policy: Chinese tags (`zh`, `zh-CN`, `zh-Hans`, `zh-SG`, `zh-HK`, `zh-TW`, etc.) map
//! to `Locale::ZhCn`; all other locales fall back to `Locale::En`.

use std::convert::Infallible;
use std::sync::OnceLock;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

pub const HEADER_ORX_LOCALE: &str = "x-orx-locale";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Locale {
    #[default]
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    ZhCn,
}

impl Locale {
    pub const fn as_tag(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::ZhCn => "zh-CN",
        }
    }

    #[allow(dead_code)]
    pub const fn is_zh(self) -> bool {
        matches!(self, Self::ZhCn)
    }

    #[allow(dead_code)]
    pub const fn text<'a>(self, en: &'a str, zh: &'a str) -> &'a str {
        match self {
            Self::En => en,
            Self::ZhCn => zh,
        }
    }

    /// Parse a single BCP 47 / POSIX locale tag into a supported [`Locale`].
    /// Returns `None` for unsupported languages (e.g., `"fr-FR"`).
    pub fn from_tag(raw: &str) -> Option<Self> {
        let cleaned = raw
            .trim()
            .split(['.', '@'])
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if cleaned.is_empty() {
            return None;
        }
        if cleaned == "zh" || cleaned.starts_with("zh-") || cleaned.starts_with("zh_") {
            Some(Self::ZhCn)
        } else if cleaned == "en" || cleaned.starts_with("en-") || cleaned.starts_with("en_") {
            Some(Self::En)
        } else {
            None
        }
    }

    /// Normalize an optional tag to a supported [`Locale`], defaulting to [`Locale::En`].
    #[allow(dead_code)]
    pub fn normalize_or_default(raw: Option<&str>) -> Self {
        raw.and_then(Self::from_tag).unwrap_or(Self::En)
    }

    /// Parse an HTTP `Accept-Language` header respecting `;q=` weights.
    pub fn from_accept_language(header: &str) -> Option<Self> {
        let mut weighted: Vec<(f32, usize, &str)> = header
            .split(',')
            .enumerate()
            .filter_map(|(idx, part)| {
                let mut segments = part.split(';');
                let tag = segments.next()?.trim();
                if tag.is_empty() || tag == "*" {
                    return None;
                }
                let mut q = 1.0_f32;
                for param in segments {
                    let param = param.trim();
                    if let Some(val) = param
                        .strip_prefix("q=")
                        .or_else(|| param.strip_prefix("Q="))
                    {
                        match val.trim().parse::<f32>() {
                            Ok(parsed) if parsed.is_finite() => q = parsed.clamp(0.0, 1.0),
                            _ => return None,
                        }
                    }
                }
                (q > 0.0).then_some((q, idx, tag))
            })
            .collect();
        weighted.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1.cmp(&b.1))
        });
        for (_, _, tag) in weighted {
            if let Some(locale) = Self::from_tag(tag) {
                return Some(locale);
            }
        }
        None
    }

    /// Detect locale from process environment (`ORX_LOCALE`, `LC_ALL`, `LC_MESSAGES`, `LANG`).
    pub fn detect_system() -> Self {
        for key in ["ORX_LOCALE", "LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(value) = std::env::var(key) {
                let trimmed = value.trim();
                if trimmed.is_empty()
                    || trimmed.eq_ignore_ascii_case("c")
                    || trimmed.eq_ignore_ascii_case("posix")
                {
                    continue;
                }
                if let Some(locale) = Self::from_tag(trimmed) {
                    return locale;
                }
            }
        }
        Self::En
    }

    /// Resolve effective local locale: persisted `settings.json.dashboardLocale`, else system.
    pub fn effective_local() -> Self {
        crate::local_settings::persisted_dashboard_locale()
            .as_deref()
            .and_then(Self::from_tag)
            .unwrap_or_else(Self::detect_system)
    }

    /// Resolve locale from HTTP headers: `x-orx-locale` -> `accept-language` -> local effective.
    pub fn from_headers(headers: &HeaderMap) -> Self {
        if let Some(val) = headers
            .get(HEADER_ORX_LOCALE)
            .and_then(|v| v.to_str().ok())
            .and_then(Self::from_tag)
        {
            return val;
        }
        if let Some(val) = headers
            .get(axum::http::header::ACCEPT_LANGUAGE)
            .and_then(|v| v.to_str().ok())
            .and_then(Self::from_accept_language)
        {
            return val;
        }
        Self::effective_local()
    }
}

/// Axum request extractor resolving the active [`Locale`] for an HTTP call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestLocale(pub Locale);

impl<S> FromRequestParts<S> for RequestLocale
where
    S: Send + Sync,
{
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(Locale::from_headers(&parts.headers)))
    }
}

fn locale_channel() -> &'static broadcast::Sender<Locale> {
    static TX: OnceLock<broadcast::Sender<Locale>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, _) = broadcast::channel(16);
        tx
    })
}

/// Subscribe to runtime locale changes triggered by `PUT /api/settings/locale`.
#[allow(dead_code)]
pub fn subscribe_locale_changes() -> broadcast::Receiver<Locale> {
    locale_channel().subscribe()
}

/// Broadcast a locale change to listeners (e.g., native desktop shell menus in P1).
pub fn notify_locale_change(locale: Locale) {
    let _ = locale_channel().send(locale);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{header, HeaderValue};

    #[test]
    fn from_tag_maps_chinese_and_english_variants() {
        assert_eq!(Locale::from_tag("en"), Some(Locale::En));
        assert_eq!(Locale::from_tag("en-US"), Some(Locale::En));
        assert_eq!(Locale::from_tag("en_GB.UTF-8"), Some(Locale::En));
        assert_eq!(Locale::from_tag("zh"), Some(Locale::ZhCn));
        assert_eq!(Locale::from_tag("zh-CN"), Some(Locale::ZhCn));
        assert_eq!(Locale::from_tag("zh-Hans"), Some(Locale::ZhCn));
        assert_eq!(Locale::from_tag("zh-SG"), Some(Locale::ZhCn));
        assert_eq!(Locale::from_tag("zh-TW"), Some(Locale::ZhCn));
        assert_eq!(Locale::from_tag("zh_CN.UTF-8@euro"), Some(Locale::ZhCn));
        assert_eq!(Locale::from_tag("fr-FR"), None);
        assert_eq!(Locale::from_tag(""), None);
    }

    #[test]
    fn normalize_or_default_falls_back_to_english() {
        assert_eq!(Locale::normalize_or_default(None), Locale::En);
        assert_eq!(Locale::normalize_or_default(Some("fr-FR")), Locale::En);
        assert_eq!(Locale::normalize_or_default(Some("ja-JP")), Locale::En);
        assert_eq!(Locale::normalize_or_default(Some("zh-Hans")), Locale::ZhCn);
    }

    #[test]
    fn accept_language_respects_quality_weights() {
        assert_eq!(
            Locale::from_accept_language("fr-FR,zh-CN;q=0.8,en;q=0.5"),
            Some(Locale::ZhCn)
        );
        assert_eq!(
            Locale::from_accept_language("zh-CN;q=0.5,en-US;q=0.9"),
            Some(Locale::En)
        );
        assert_eq!(
            Locale::from_accept_language("zh-CN;q=0,en;q=0.2"),
            Some(Locale::En)
        );
        assert_eq!(Locale::from_accept_language("fr-FR,de-DE;q=0.9"), None);
    }

    #[test]
    fn from_headers_prefers_explicit_orx_locale() {
        let mut headers = HeaderMap::new();
        headers.insert(HEADER_ORX_LOCALE, HeaderValue::from_static("zh-CN"));
        headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static("en-US"));
        assert_eq!(Locale::from_headers(&headers), Locale::ZhCn);

        headers.insert(HEADER_ORX_LOCALE, HeaderValue::from_static("en"));
        headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static("zh-CN"));
        assert_eq!(Locale::from_headers(&headers), Locale::En);
    }
}
