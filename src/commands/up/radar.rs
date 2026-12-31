use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::papers::{assess_hit_relevance, dedupe_and_merge_hits};
use super::{bad_request, now_ms, ApiError, ApiResult, AppState};
use crate::client::{
    discover_alphaxiv_radar_page, discover_crossref_radar_page, discover_europepmc_radar_page,
    discover_huggingface_radar_page, discover_openalex_radar_page, LitHit, BIORXIV_SOURCE_ID,
};
use crate::error::Result;
use crate::local::model::LocalProject;
use crate::store::radar::StoredRadarFeed;
use crate::store::Store;

pub(super) const RADAR_FRESH_TTL_MS: i64 = 4 * 60 * 60 * 1000;
pub(super) const RADAR_FAILED_BACKOFF: Duration = Duration::from_secs(120);
pub(super) const RADAR_FG_SOFT_DEADLINE: Duration = Duration::from_millis(3_500);
pub(super) const RADAR_FG_GRACE_AFTER_FIRST: Duration = Duration::from_millis(1_200);
pub(super) const RADAR_FG_POST_SOFT_GRACE: Duration = Duration::from_millis(300);
pub(super) const RADAR_FG_HARD_DEADLINE: Duration = Duration::from_millis(7_500);
pub(super) const RADAR_BG_SOFT_DEADLINE: Duration = Duration::from_secs(6);
pub(super) const RADAR_BG_GRACE_AFTER_FIRST: Duration = Duration::from_millis(2_500);
pub(super) const RADAR_BG_POST_SOFT_GRACE: Duration = Duration::from_millis(500);
pub(super) const RADAR_BG_HARD_DEADLINE: Duration = Duration::from_secs(10);
pub(super) const RADAR_PER_CHANNEL_LIMIT: usize = 24;
pub(super) const RADAR_SOURCE_FETCH_LIMIT: u32 = 10;
pub(super) const RADAR_PAGE_SIZE: usize = 10;
pub(super) const RADAR_MAX_STORED_PER_CHANNEL: usize = 160;
#[cfg(not(test))]
pub(super) const RADAR_SCHEDULER_INTERVAL: Duration = Duration::from_secs(30 * 60);
const RADAR_DISCIPLINE_DAYS_BACK: i64 = 540;

#[derive(Debug, Clone, Copy)]
pub(super) struct DisciplineRadarPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub label_en: &'static str,
    pub query: &'static str,
    pub scope: &'static str,
}

impl DisciplineRadarPreset {
    pub(super) fn localized_label(&self, locale: crate::locale::Locale) -> &'static str {
        locale.text(self.label_en, self.label)
    }
}

pub(super) const DISCIPLINE_RADAR_PRESETS: &[DisciplineRadarPreset] = &[
    DisciplineRadarPreset {
        id: "ai-agent",
        label: "AI / Agent 前沿",
        label_en: "AI / Agent Frontiers",
        query: "coding agent harness LLM",
        scope: "ai",
    },
    DisciplineRadarPreset {
        id: "embodied",
        label: "具身智能",
        label_en: "Embodied AI",
        query: "embodied AI robotics world model",
        scope: "ai",
    },
    DisciplineRadarPreset {
        id: "compute-grid",
        label: "算电协同",
        label_en: "Compute-Grid Synergy",
        query: "data center power grid scheduling optimization",
        scope: "engineering",
    },
    DisciplineRadarPreset {
        id: "industrial",
        label: "工业优化",
        label_en: "Industrial Optimization",
        query: "industrial process optimization surrogate model",
        scope: "engineering",
    },
    DisciplineRadarPreset {
        id: "safety",
        label: "安全对抗",
        label_en: "Safety & Alignment",
        query: "LLM agent safety red teaming alignment",
        scope: "ai",
    },
    DisciplineRadarPreset {
        id: "trustworthy",
        label: "可信科研",
        label_en: "Trustworthy Science",
        query: "scientific reasoning verification hallucination",
        scope: "ai",
    },
    DisciplineRadarPreset {
        id: "precision-health",
        label: "精准健康",
        label_en: "Precision Health",
        query: "protein design multimodal biomedical",
        scope: "biomed",
    },
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RadarChannelSpec {
    pub channel_key: String,
    pub kind: String,
    pub preset_id: String,
    pub label: String,
    pub query: String,
    pub scope: String,
    pub published_after_days: Option<i64>,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct FetchDeadlines {
    pub soft: Duration,
    pub grace_after_first: Duration,
    pub post_soft_grace: Duration,
    pub hard: Duration,
}

impl FetchDeadlines {
    pub const FOREGROUND: Self = Self {
        soft: RADAR_FG_SOFT_DEADLINE,
        grace_after_first: RADAR_FG_GRACE_AFTER_FIRST,
        post_soft_grace: RADAR_FG_POST_SOFT_GRACE,
        hard: RADAR_FG_HARD_DEADLINE,
    };

    pub const BACKGROUND: Self = Self {
        soft: RADAR_BG_SOFT_DEADLINE,
        grace_after_first: RADAR_BG_GRACE_AFTER_FIRST,
        post_soft_grace: RADAR_BG_POST_SOFT_GRACE,
        hard: RADAR_BG_HARD_DEADLINE,
    };
}

fn discipline_spec(preset: &DisciplineRadarPreset) -> RadarChannelSpec {
    RadarChannelSpec {
        channel_key: format!("discipline:{}", preset.id),
        kind: "discipline".to_string(),
        preset_id: preset.id.to_string(),
        label: preset.label.to_string(),
        query: preset.query.to_string(),
        scope: preset.scope.to_string(),
        published_after_days: Some(RADAR_DISCIPLINE_DAYS_BACK),
    }
}

/// Howard Hinnant's civil-from-days algorithm (UTC days since 1970-01-01).
pub(super) fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year as i32, m as u32, d as u32)
}

/// Howard Hinnant's days-from-civil algorithm (UTC days since 1970-01-01).
pub(super) fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = i64::from(y) - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = i64::from(m);
    let d = i64::from(d);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub(super) fn rolling_published_after(now_ms_val: i64, days_back: i64) -> String {
    let today_days = now_ms_val.div_euclid(86_400_000);
    let (y, m, d) = civil_from_days(today_days - days_back);
    format!("{y:04}-{m:02}-{d:02}")
}

pub(super) fn parse_pub_date_days(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.len() < 4 {
        return None;
    }
    let year: i32 = s.get(..4)?.parse().ok()?;
    if !(1900..=2100).contains(&year) {
        return None;
    }
    let (month, day) = if s.len() >= 7 && s.as_bytes().get(4) == Some(&b'-') {
        let m: u32 = s.get(5..7)?.parse().ok()?;
        if !(1..=12).contains(&m) {
            return None;
        }
        let d = if s.len() >= 10 && s.as_bytes().get(7) == Some(&b'-') {
            let parsed_d: u32 = s.get(8..10)?.parse().ok()?;
            if !(1..=31).contains(&parsed_d) {
                1
            } else {
                parsed_d
            }
        } else {
            15
        };
        (m, d)
    } else {
        (6, 15)
    };
    Some(days_from_civil(year, month, day))
}

fn is_generic_project_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.chars().count() < 2 {
        return true;
    }
    matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "default"
            | "test"
            | "demo"
            | "project"
            | "new project"
            | "untitled"
            | "新建项目"
            | "默认项目"
            | "测试"
    )
}

fn contains_cjk(text: &str) -> bool {
    text.chars()
        .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c))
}

const CJK_RESEARCH_PHRASES: &[(&str, &str)] = &[
    ("具身智能", "embodied AI robotics"),
    ("大模型", "large language model"),
    ("语言模型", "language model"),
    ("智能体", "LLM agent"),
    ("算电协同", "data center power grid optimization"),
    ("工业优化", "industrial optimization"),
    ("安全对抗", "LLM safety red teaming"),
    ("安全对齐", "LLM safety alignment"),
    ("越狱", "LLM jailbreak defense"),
    ("红队", "red teaming"),
    ("可信科研", "scientific verification hallucination"),
    ("幻觉", "hallucination verification"),
    ("蛋白设计", "protein design"),
    ("蛋白质", "protein design"),
    ("代谢组学", "metabolomics"),
    ("精准健康", "biomedical multimodal"),
    ("精准医疗", "precision medicine biomedical"),
    ("生物医学", "biomedical"),
    ("强化学习", "reinforcement learning"),
    ("知识图谱", "knowledge graph"),
    ("检索增强", "retrieval augmented generation"),
    ("多模态", "multimodal foundation model"),
    ("图神经网络", "graph neural network"),
    ("联邦学习", "federated learning"),
    ("扩散模型", "diffusion model"),
    ("机器人", "robotics"),
    ("微电网", "microgrid energy optimization"),
    ("电池", "battery energy optimization"),
    ("新能源", "renewable energy grid"),
    ("药物发现", "drug discovery molecular"),
    ("分子", "molecular"),
    ("医学影像", "medical imaging"),
    ("时间序列", "time series forecasting"),
    ("代码生成", "code generation"),
    ("污染物", "environmental pollutants"),
    ("致衰", "aging"),
];

fn infer_scope_from_text(lower_text: &str) -> &'static str {
    const BIOMED_KWS: &[&str] = &[
        "protein",
        "biomed",
        "medical",
        "clinical",
        "metabolomics",
        "drug",
        "gene",
        "cell",
        "health",
        "tumor",
        "cancer",
        "分子",
        "蛋白",
        "医学",
        "医疗",
        "代谢",
        "健康",
        "生物",
        "药物",
        "临床",
        "基因",
    ];
    const ENG_KWS: &[&str] = &[
        "power grid",
        "energy",
        "battery",
        "microgrid",
        "industrial",
        "surrogate",
        "scheduling",
        "manufacturing",
        "control",
        "grid",
        "算电",
        "电力",
        "电网",
        "微电网",
        "电池",
        "工业",
        "能源",
        "调度",
        "制造",
    ];
    const AI_KWS: &[&str] = &[
        "llm",
        "agent",
        "language model",
        "embodied",
        "robotics",
        "multimodal",
        "diffusion",
        "reinforcement",
        "reasoning",
        "alignment",
        "red teaming",
        "hallucination",
        "knowledge graph",
        "retrieval",
        "transformer",
        "coding",
        "harness",
        "智能体",
        "大模型",
        "具身",
        "多模态",
        "强化学习",
        "安全",
        "对齐",
        "幻觉",
        "可信",
        "机器人",
        "代码",
    ];

    if BIOMED_KWS.iter().any(|kw| lower_text.contains(kw)) {
        return "biomed";
    }
    if ENG_KWS.iter().any(|kw| lower_text.contains(kw)) {
        return "engineering";
    }
    if AI_KWS.iter().any(|kw| lower_text.contains(kw)) {
        return "ai";
    }
    "all"
}

pub(super) fn derive_project_radar_spec(project: &LocalProject) -> RadarChannelSpec {
    let trimmed = project.name.trim();
    if is_generic_project_name(trimmed) {
        let query = "agent harness LLM".to_string();
        let scope = "ai".to_string();
        return RadarChannelSpec {
            channel_key: "project:ai:agent harness llm".to_string(),
            kind: "project".to_string(),
            preset_id: "project".to_string(),
            label: trimmed.to_string(),
            query,
            scope,
            published_after_days: None,
        };
    }

    let ascii_words: Vec<String> = trimmed
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .filter(|w| w.len() >= 2)
        .map(str::to_string)
        .collect();

    let mut derived_query = trimmed.to_string();
    if contains_cjk(trimmed) && ascii_words.len() < 2 {
        let mut tokens: Vec<String> = Vec::new();
        let mut seen = HashSet::new();
        for w in &ascii_words {
            let lower = w.to_ascii_lowercase();
            if seen.insert(lower) {
                tokens.push(w.clone());
            }
        }
        for (zh, en) in CJK_RESEARCH_PHRASES {
            if trimmed.contains(zh) {
                for part in en.split_whitespace() {
                    let lower = part.to_ascii_lowercase();
                    if seen.insert(lower) {
                        tokens.push(part.to_string());
                    }
                }
            }
        }
        if !tokens.is_empty() {
            derived_query = tokens.into_iter().take(6).collect::<Vec<_>>().join(" ");
        }
    }

    let combined_lower = format!(
        "{} {}",
        trimmed.to_ascii_lowercase(),
        derived_query.to_ascii_lowercase()
    );
    let scope = infer_scope_from_text(&combined_lower).to_string();
    let normalized_query = derived_query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let channel_key = format!("project:{scope}:{normalized_query}");

    RadarChannelSpec {
        channel_key,
        kind: "project".to_string(),
        preset_id: "project".to_string(),
        label: trimmed.to_string(),
        query: derived_query,
        scope,
        published_after_days: None,
    }
}

pub(super) fn radar_sources_for_scope(scope: &str, disabled: &[String]) -> Vec<&'static str> {
    let preferred: &[&str] = match scope {
        "ai" => &["huggingface", "openalex", "alphaxiv"],
        "engineering" => &["openalex", "alphaxiv", "crossref"],
        "biomed" => &["openalex", "europepmc", "biorxiv"],
        _ => &["openalex", "alphaxiv", "huggingface"],
    };
    let mut selected: Vec<&'static str> = preferred
        .iter()
        .copied()
        .filter(|src| !disabled.iter().any(|d| d == src))
        .collect();
    if selected.is_empty() {
        const FALLBACKS: &[&str] = &[
            "openalex",
            "alphaxiv",
            "huggingface",
            "europepmc",
            "crossref",
            "biorxiv",
        ];
        selected = FALLBACKS
            .iter()
            .copied()
            .filter(|src| !disabled.iter().any(|d| d == src))
            .take(2)
            .collect();
    }
    selected
}

#[derive(Debug, Clone)]
pub(super) struct RadarFetchPageOptions {
    pub published_after: Option<String>,
    pub published_before: Option<String>,
    pub page: u32,
}

async fn fetch_radar_source_live(
    source: &str,
    query: &str,
    limit: u32,
    opts: &RadarFetchPageOptions,
) -> Result<Vec<LitHit>> {
    let page = opts.page.max(1);
    let after = if page >= 3 {
        None
    } else {
        opts.published_after.as_deref()
    };
    let before = if page > 1 {
        opts.published_before.as_deref()
    } else {
        None
    };
    match source {
        "huggingface" => discover_huggingface_radar_page(query, limit, after, before).await,
        "openalex" => discover_openalex_radar_page(query, limit, after, None, None, page).await,
        "alphaxiv" => discover_alphaxiv_radar_page(query, limit, after, before).await,
        "biorxiv" => {
            discover_openalex_radar_page(query, limit, after, None, Some(BIORXIV_SOURCE_ID), page)
                .await
        }
        "europepmc" => discover_europepmc_radar_page(query, limit, after, before, page).await,
        "crossref" => discover_crossref_radar_page(query, limit, after, None, page).await,
        _ => Ok(Vec::new()),
    }
}

pub(super) async fn fetch_channel_with_deadlines<F, Fut>(
    sources: Vec<&'static str>,
    deadlines: FetchDeadlines,
    fetcher: F,
) -> (Vec<LitHit>, Vec<String>, Vec<String>)
where
    F: Fn(&'static str) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Vec<LitHit>>> + Send + 'static,
{
    if sources.is_empty() {
        return (Vec::new(), Vec::new(), Vec::new());
    }

    let started = tokio::time::Instant::now();
    let soft_at = started + deadlines.soft;
    let hard_at = started + deadlines.hard;
    let mut first_hit_at: Option<tokio::time::Instant> = None;

    let mut set = tokio::task::JoinSet::new();
    for src in sources {
        let fut = fetcher(src);
        set.spawn(async move { (src, fut.await) });
    }

    let mut all_hits = Vec::new();
    let mut contributing = Vec::new();
    let mut errors = Vec::new();

    loop {
        let now = tokio::time::Instant::now();
        let cutoff = match first_hit_at {
            None => hard_at,
            Some(t0) => {
                if t0 < soft_at {
                    (t0 + deadlines.grace_after_first).min(soft_at)
                } else {
                    (t0 + deadlines.post_soft_grace).min(hard_at)
                }
            }
        };
        if now >= cutoff {
            break;
        }
        match tokio::time::timeout_at(cutoff, set.join_next()).await {
            Ok(Some(Ok((src, Ok(mut hits))))) => {
                if !hits.is_empty() {
                    if first_hit_at.is_none() {
                        first_hit_at = Some(tokio::time::Instant::now());
                    }
                    contributing.push(src.to_string());
                    all_hits.append(&mut hits);
                }
            }
            Ok(Some(Ok((src, Err(err))))) => {
                errors.push(format!("{src}: {err}"));
            }
            Ok(Some(Err(join_err))) => {
                errors.push(format!("task failed: {join_err}"));
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }

    drop(set);
    (all_hits, contributing, errors)
}

pub(super) fn rank_radar_hits(
    hits: &[LitHit],
    query: &str,
    scope: &str,
    now_ms_val: i64,
) -> Vec<LitHit> {
    let today_days = now_ms_val.div_euclid(86_400_000);
    let mut scored: Vec<(i64, bool, LitHit)> = hits
        .iter()
        .cloned()
        .map(|mut hit| {
            let assessment = assess_hit_relevance(&hit, query, scope);
            let mut score = assessment.score;
            if let Some(pub_days) = parse_pub_date_days(hit.publication_date.as_deref()) {
                let age = today_days - pub_days;
                score += if age <= 14 {
                    28
                } else if age <= 30 {
                    22
                } else if age <= 90 {
                    16
                } else if age <= 180 {
                    10
                } else if age <= 365 {
                    4
                } else if age > 1095 {
                    -10
                } else {
                    0
                };
            }
            if let Some(votes) = hit.votes.filter(|&v| v > 0) {
                score += votes.min(70) / 5;
            }
            if let Some(cit) = hit.citations.filter(|&c| c > 0) {
                score += (((cit as f64) + 1.0).ln() * 2.0) as i64;
            }
            if hit.github_repo.is_some() {
                score += 8;
            }
            if hit.tldr.is_some() {
                score += 5;
            }
            hit.relevance_score = Some(score);
            hit.low_relevance = None;
            (score, assessment.consumer_noise, hit)
        })
        .collect();

    if scored.iter().any(|(_, noise, _)| !*noise) {
        scored.retain(|(_, noise, _)| !*noise);
    }

    scored.sort_by(|(sa, _, a), (sb, _, b)| {
        sb.cmp(sa)
            .then_with(|| b.publication_date.cmp(&a.publication_date))
            .then_with(|| b.votes.unwrap_or(0).cmp(&a.votes.unwrap_or(0)))
            .then_with(|| b.citations.unwrap_or(0).cmp(&a.citations.unwrap_or(0)))
    });

    scored.into_iter().map(|(_, _, h)| h).collect()
}

pub(super) fn pick_diverse_sources(papers: Vec<LitHit>, limit: usize) -> Vec<LitHit> {
    if limit == 0 || papers.is_empty() {
        return Vec::new();
    }
    let mut buckets: Vec<(String, Vec<LitHit>)> = Vec::new();
    let mut bucket_idx: HashMap<String, usize> = HashMap::new();
    for paper in papers {
        if let Some(&idx) = bucket_idx.get(&paper.source) {
            buckets[idx].1.push(paper);
        } else {
            let idx = buckets.len();
            bucket_idx.insert(paper.source.clone(), idx);
            buckets.push((paper.source.clone(), vec![paper]));
        }
    }

    let mut out = Vec::with_capacity(limit.min(buckets.iter().map(|(_, v)| v.len()).sum()));
    let mut round = 0usize;
    while out.len() < limit {
        let mut added = false;
        for (_, list) in &buckets {
            if let Some(item) = list.get(round) {
                out.push(item.clone());
                added = true;
                if out.len() >= limit {
                    break;
                }
            }
        }
        if !added {
            break;
        }
        round += 1;
    }
    out
}

pub(super) fn derive_signal_reason(
    paper: &LitHit,
    channel_kind: &str,
    today_days: i64,
) -> Option<&'static str> {
    if channel_kind == "project" {
        return Some("项目相关");
    }
    if paper.votes.unwrap_or(0) >= 15 {
        return Some("社区热门");
    }
    if paper.github_repo.is_some() {
        return Some("开源代码");
    }
    if paper.citations.unwrap_or(0) >= 50 {
        return Some("高引前沿");
    }
    if parse_pub_date_days(paper.publication_date.as_deref())
        .is_some_and(|pub_days| today_days - pub_days <= 30)
    {
        return Some("最新发表");
    }
    None
}

fn paper_identity_key(paper: &LitHit) -> String {
    format!("{}:{}", paper.source, paper.id)
}

fn normalized_paper_title(title: &str) -> String {
    title
        .trim()
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn oldest_published_before_date(papers: &[LitHit]) -> Option<String> {
    let min_days = papers
        .iter()
        .filter_map(|p| parse_pub_date_days(p.publication_date.as_deref()))
        .min()?;
    let (y, m, d) = civil_from_days(min_days - 1);
    Some(format!("{y:04}-{m:02}-{d:02}"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RadarSearchTarget {
    pub query: String,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RadarProjectTab {
    pub id: String,
    pub name: String,
    pub query: String,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RadarFeedEntry {
    pub paper: LitHit,
    pub badge_label: String,
    pub channel_kind: String,
    pub preset_id: String,
    pub scope: String,
    pub search_query: String,
    pub signal_reason: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RadarFeedResponse {
    pub tab: String,
    pub status: &'static str,
    pub refreshing: bool,
    pub fetched_at: Option<i64>,
    pub search_target: RadarSearchTarget,
    pub projects: Vec<RadarProjectTab>,
    pub entries: Vec<RadarFeedEntry>,
    pub sources_used: Vec<String>,
    pub last_error: Option<String>,
    pub next_offset: usize,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
pub(super) struct RadarFeedQuery {
    pub tab: Option<String>,
    pub force: Option<String>,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
}

fn is_truthy(val: Option<&str>) -> bool {
    matches!(
        val.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes")
    )
}

struct InFlightGuard {
    map: Arc<Mutex<HashMap<String, Arc<watch::Sender<bool>>>>>,
    key: String,
    tx: Arc<watch::Sender<bool>>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.map.lock() {
            if guard
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.tx))
            {
                guard.remove(&self.key);
            }
        }
        let _ = self.tx.send(true);
    }
}

type BoxedRadarFetcher = Arc<
    dyn Fn(
            &'static str,
            String,
            u32,
            RadarFetchPageOptions,
        ) -> Pin<Box<dyn Future<Output = Result<Vec<LitHit>>> + Send>>
        + Send
        + Sync,
>;

pub(super) struct RadarManager {
    in_flight: Arc<Mutex<HashMap<String, Arc<watch::Sender<bool>>>>>,
    failed_backoff: Arc<Mutex<HashMap<String, Instant>>>,
    data_dir_move_in_progress: Arc<AtomicBool>,
    data_dir_gate: Arc<tokio::sync::Mutex<()>>,
    custom_store_dir: Option<PathBuf>,
    fetcher: BoxedRadarFetcher,
}

impl RadarManager {
    pub(super) fn new(
        data_dir_move_in_progress: Arc<AtomicBool>,
        data_dir_gate: Arc<tokio::sync::Mutex<()>>,
    ) -> Self {
        let fetcher: BoxedRadarFetcher = Arc::new(|source, query, limit, opts| {
            Box::pin(async move { fetch_radar_source_live(source, &query, limit, &opts).await })
        });
        Self {
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            failed_backoff: Arc::new(Mutex::new(HashMap::new())),
            data_dir_move_in_progress,
            data_dir_gate,
            custom_store_dir: None,
            fetcher,
        }
    }

    #[cfg(test)]
    fn new_for_test(store_dir: PathBuf, fetcher: BoxedRadarFetcher) -> Self {
        Self {
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            failed_backoff: Arc::new(Mutex::new(HashMap::new())),
            data_dir_move_in_progress: Arc::new(AtomicBool::new(false)),
            data_dir_gate: Arc::new(tokio::sync::Mutex::new(())),
            custom_store_dir: Some(store_dir),
            fetcher,
        }
    }

    fn is_in_flight(&self, channel_key: &str) -> bool {
        self.in_flight
            .lock()
            .map(|m| m.contains_key(channel_key))
            .unwrap_or(false)
    }

    fn clear_backoff(&self, channel_key: &str) {
        if let Ok(mut map) = self.failed_backoff.lock() {
            map.remove(channel_key);
        }
    }

    fn in_backoff(&self, channel_key: &str) -> bool {
        let Ok(mut map) = self.failed_backoff.lock() else {
            return false;
        };
        if let Some(&until) = map.get(channel_key) {
            if Instant::now() < until {
                return true;
            }
            map.remove(channel_key);
        }
        false
    }

    fn mark_backoff(&self, channel_key: &str) {
        if let Ok(mut map) = self.failed_backoff.lock() {
            map.insert(
                channel_key.to_string(),
                Instant::now() + RADAR_FAILED_BACKOFF,
            );
        }
    }

    async fn persist_channel_success(
        &self,
        spec: &RadarChannelSpec,
        papers: &[LitHit],
        sources: &[String],
        fetched_at: i64,
    ) -> Result<StoredRadarFeed> {
        let papers_json = serde_json::to_string(papers)?;
        let sources_json = serde_json::to_string(sources)?;
        let feed = StoredRadarFeed {
            channel_key: spec.channel_key.clone(),
            kind: spec.kind.clone(),
            label: spec.label.clone(),
            query: spec.query.clone(),
            scope: spec.scope.clone(),
            papers_json,
            sources_json,
            fetched_at,
            last_error: None,
        };
        if self.data_dir_move_in_progress.load(Ordering::SeqCst) {
            return Ok(feed);
        }
        let _gate = self.data_dir_gate.lock().await;
        if self.data_dir_move_in_progress.load(Ordering::SeqCst) {
            return Ok(feed);
        }
        let custom_dir = self.custom_store_dir.clone();
        let feed_clone = feed.clone();
        tokio::task::spawn_blocking(move || {
            let store = match custom_dir {
                Some(dir) => Store::open_at(dir)?,
                None => Store::open()?,
            };
            store.upsert_radar_feed(&feed_clone)
        })
        .await
        .map_err(|e| crate::error::anyhow!("radar store write failed: {e}"))??;
        Ok(feed)
    }

    async fn persist_channel_error(&self, channel_key: &str, error: &str) {
        if self.data_dir_move_in_progress.load(Ordering::SeqCst) {
            return;
        }
        let _gate = self.data_dir_gate.lock().await;
        if self.data_dir_move_in_progress.load(Ordering::SeqCst) {
            return;
        }
        let custom_dir = self.custom_store_dir.clone();
        let key = channel_key.to_string();
        let err_owned = error.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            let store = match custom_dir {
                Some(dir) => Store::open_at(dir)?,
                None => Store::open()?,
            };
            store.update_radar_feed_error(&key, Some(&err_owned))
        })
        .await;
    }

    async fn execute_channel_refresh(
        &self,
        spec: &RadarChannelSpec,
        deadlines: FetchDeadlines,
    ) -> Option<StoredRadarFeed> {
        let now = now_ms();
        let published_after = spec
            .published_after_days
            .map(|days| rolling_published_after(now, days));
        let disabled = crate::config::disabled_lit_sources();
        let sources = radar_sources_for_scope(&spec.scope, &disabled);
        let fetcher = self.fetcher.clone();
        let query = spec.query.clone();

        let (raw_hits, contributing, errors) =
            fetch_channel_with_deadlines(sources, deadlines, move |src| {
                fetcher(
                    src,
                    query.clone(),
                    RADAR_SOURCE_FETCH_LIMIT,
                    RadarFetchPageOptions {
                        published_after: published_after.clone(),
                        published_before: None,
                        page: 1,
                    },
                )
            })
            .await;

        let merged = dedupe_and_merge_hits(raw_hits);
        let ranked = rank_radar_hits(&merged, &spec.query, &spec.scope, now);
        let picked = pick_diverse_sources(ranked, RADAR_PER_CHANNEL_LIMIT);

        if picked.is_empty() {
            self.mark_backoff(&spec.channel_key);
            let err_msg = if !errors.is_empty() {
                errors.join("; ")
            } else {
                "暂无匹配文献".to_string()
            };
            self.persist_channel_error(&spec.channel_key, &err_msg)
                .await;
            return None;
        }

        self.clear_backoff(&spec.channel_key);
        self.persist_channel_success(spec, &picked, &contributing, now)
            .await
            .ok()
    }

    async fn fetch_more_for_channel(
        self: &Arc<Self>,
        spec: &RadarChannelSpec,
        existing_papers: &[LitHit],
        deadlines: FetchDeadlines,
    ) -> Option<StoredRadarFeed> {
        if existing_papers.len() >= RADAR_MAX_STORED_PER_CHANNEL {
            return None;
        }
        let now = now_ms();
        let next_page = (existing_papers.len() / RADAR_PAGE_SIZE).max(1) as u32 + 1;
        let published_before = oldest_published_before_date(existing_papers);
        let published_after = if next_page >= 3 {
            None
        } else {
            spec.published_after_days
                .map(|days| rolling_published_after(now, days))
        };
        let disabled = crate::config::disabled_lit_sources();
        let sources = radar_sources_for_scope(&spec.scope, &disabled);
        let fetcher = self.fetcher.clone();
        let query = spec.query.clone();

        let (raw_hits, contributing, _errors) =
            fetch_channel_with_deadlines(sources, deadlines, move |src| {
                fetcher(
                    src,
                    query.clone(),
                    RADAR_SOURCE_FETCH_LIMIT,
                    RadarFetchPageOptions {
                        published_after: published_after.clone(),
                        published_before: published_before.clone(),
                        page: next_page,
                    },
                )
            })
            .await;

        let merged = dedupe_and_merge_hits(raw_hits);
        let ranked = rank_radar_hits(&merged, &spec.query, &spec.scope, now);
        let diversified = pick_diverse_sources(ranked, RADAR_PER_CHANNEL_LIMIT);

        let mut seen_ids: HashSet<String> =
            existing_papers.iter().map(paper_identity_key).collect();
        let mut seen_titles: HashSet<String> = existing_papers
            .iter()
            .map(|p| normalized_paper_title(&p.title))
            .collect();

        let mut new_items = Vec::new();
        for paper in diversified {
            let key = paper_identity_key(&paper);
            let title_key = normalized_paper_title(&paper.title);
            if seen_ids.contains(&key)
                || (!title_key.is_empty() && seen_titles.contains(&title_key))
            {
                continue;
            }
            seen_ids.insert(key);
            if !title_key.is_empty() {
                seen_titles.insert(title_key);
            }
            new_items.push(paper);
        }

        if new_items.is_empty() {
            return None;
        }

        let mut combined = existing_papers.to_vec();
        combined.extend(new_items);
        combined.truncate(RADAR_MAX_STORED_PER_CHANNEL);

        let mut existing_sources: Vec<String> = self
            .load_feeds_map(std::slice::from_ref(&spec.channel_key))
            .await
            .ok()
            .and_then(|m| {
                m.get(&spec.channel_key)
                    .map(|f| parse_cached_sources(Some(f)))
            })
            .unwrap_or_default();
        for src in contributing {
            if !existing_sources.contains(&src) {
                existing_sources.push(src);
            }
        }

        self.persist_channel_success(spec, &combined, &existing_sources, now)
            .await
            .ok()
    }

    pub(super) fn ensure_channel_bg(
        self: &Arc<Self>,
        spec: RadarChannelSpec,
        ignore_backoff: bool,
    ) -> bool {
        if !ignore_backoff && self.in_backoff(&spec.channel_key) {
            return false;
        }
        let guard = {
            let Ok(mut map) = self.in_flight.lock() else {
                return false;
            };
            if map.contains_key(&spec.channel_key) {
                return true;
            }
            let (tx, _rx) = watch::channel(false);
            let tx = Arc::new(tx);
            map.insert(spec.channel_key.clone(), tx.clone());
            InFlightGuard {
                map: self.in_flight.clone(),
                key: spec.channel_key.clone(),
                tx,
            }
        };

        let mgr = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            let _ = mgr
                .execute_channel_refresh(&spec, FetchDeadlines::BACKGROUND)
                .await;
        });
        true
    }

    pub(super) async fn refresh_channel_fg(
        self: &Arc<Self>,
        spec: RadarChannelSpec,
        deadlines: FetchDeadlines,
    ) -> Option<StoredRadarFeed> {
        enum Acquisition {
            Leader(InFlightGuard),
            Follower(watch::Receiver<bool>),
        }

        let acq = {
            let Ok(mut map) = self.in_flight.lock() else {
                return None;
            };
            if let Some(existing) = map.get(&spec.channel_key) {
                Acquisition::Follower(existing.subscribe())
            } else {
                let (tx, _rx) = watch::channel(false);
                let tx = Arc::new(tx);
                map.insert(spec.channel_key.clone(), tx.clone());
                Acquisition::Leader(InFlightGuard {
                    map: self.in_flight.clone(),
                    key: spec.channel_key.clone(),
                    tx,
                })
            }
        };

        match acq {
            Acquisition::Follower(mut rx) => {
                let _ = tokio::time::timeout(deadlines.hard, rx.wait_for(|&done| done)).await;
                let custom_dir = self.custom_store_dir.clone();
                let key = spec.channel_key.clone();
                tokio::task::spawn_blocking(move || {
                    let store = match custom_dir {
                        Some(dir) => Store::open_at(dir).ok()?,
                        None => Store::open().ok()?,
                    };
                    store.get_radar_feed(&key).ok().flatten()
                })
                .await
                .ok()
                .flatten()
            }
            Acquisition::Leader(guard) => {
                let _guard = guard;
                self.execute_channel_refresh(&spec, deadlines).await
            }
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) async fn serve_feed(
        self: &Arc<Self>,
        tab_raw: &str,
        force: bool,
    ) -> std::result::Result<RadarFeedResponse, ApiError> {
        self.serve_feed_page(tab_raw, force, 0, RADAR_PAGE_SIZE)
            .await
    }

    pub(super) async fn serve_feed_page(
        self: &Arc<Self>,
        tab_raw: &str,
        force: bool,
        offset: usize,
        limit: usize,
    ) -> std::result::Result<RadarFeedResponse, ApiError> {
        let tab = tab_raw.trim();
        let tab = if tab.is_empty() { "all" } else { tab };
        let limit = limit.clamp(1, 30);

        let custom_dir = self.custom_store_dir.clone();
        let projects = tokio::task::spawn_blocking(move || -> Result<Vec<LocalProject>> {
            let store = match custom_dir {
                Some(dir) => Store::open_at(dir)?,
                None => Store::open()?,
            };
            Ok(store
                .list_local_projects()?
                .into_iter()
                .filter(|p| !p.is_quick_chat())
                .collect())
        })
        .await
        .map_err(|e| ApiError::from(crate::error::anyhow!("load projects failed: {e}")))??;

        let project_tabs: Vec<(LocalProject, RadarChannelSpec)> = projects
            .iter()
            .take(2)
            .cloned()
            .map(|p| {
                let spec = derive_project_radar_spec(&p);
                (p, spec)
            })
            .collect();

        let projects_meta: Vec<RadarProjectTab> = project_tabs
            .iter()
            .map(|(p, spec)| RadarProjectTab {
                id: p.id.clone(),
                name: p.name.clone(),
                query: spec.query.clone(),
                scope: spec.scope.clone(),
            })
            .collect();

        if let Some(pid) = tab.strip_prefix("project:") {
            let target = project_tabs
                .iter()
                .find(|(p, _)| p.id == pid)
                .map(|(_, s)| s.clone())
                .or_else(|| {
                    projects
                        .iter()
                        .find(|p| p.id == pid)
                        .map(derive_project_radar_spec)
                });
            let Some(spec) = target else {
                return Ok(RadarFeedResponse {
                    tab: tab.to_string(),
                    status: "empty",
                    refreshing: false,
                    fetched_at: None,
                    search_target: RadarSearchTarget {
                        query: "agent harness LLM".to_string(),
                        scope: "ai".to_string(),
                    },
                    projects: projects_meta,
                    entries: Vec::new(),
                    sources_used: Vec::new(),
                    last_error: None,
                    next_offset: offset,
                    has_more: false,
                });
            };
            return self
                .serve_single_channel(tab, spec, projects_meta, offset, limit, force)
                .await;
        }

        if tab != "all" {
            let Some(preset) = DISCIPLINE_RADAR_PRESETS.iter().find(|p| p.id == tab) else {
                return Err(bad_request("unknown radar tab"));
            };
            let spec = discipline_spec(preset);
            return self
                .serve_single_channel(tab, spec, projects_meta, offset, limit, force)
                .await;
        }

        self.serve_all_feed(project_tabs, projects_meta, offset, limit, force)
            .await
    }

    async fn serve_all_feed(
        self: &Arc<Self>,
        project_tabs: Vec<(LocalProject, RadarChannelSpec)>,
        projects_meta: Vec<RadarProjectTab>,
        offset: usize,
        limit: usize,
        force: bool,
    ) -> std::result::Result<RadarFeedResponse, ApiError> {
        let ai_spec = discipline_spec(&DISCIPLINE_RADAR_PRESETS[0]);
        let primary_project = project_tabs.first().map(|(_, s)| s.clone());

        // Deterministic channel order for shift-free pagination across "all".
        let mut all_channels: Vec<RadarChannelSpec> = Vec::new();
        if let Some(ref ps) = primary_project {
            all_channels.push(ps.clone());
        }
        all_channels.push(ai_spec.clone());
        if let Some((_, secondary)) = project_tabs.get(1) {
            if !all_channels
                .iter()
                .any(|c| c.channel_key == secondary.channel_key)
            {
                all_channels.push(secondary.clone());
            }
        }
        for preset in DISCIPLINE_RADAR_PRESETS.iter().skip(1) {
            let spec = discipline_spec(preset);
            if !all_channels
                .iter()
                .any(|c| c.channel_key == spec.channel_key)
            {
                all_channels.push(spec);
            }
        }

        let all_keys: Vec<String> = all_channels.iter().map(|c| c.channel_key.clone()).collect();
        let core_keys: Vec<String> = {
            let mut k = vec![ai_spec.channel_key.clone()];
            if let Some(ref ps) = primary_project {
                k.push(ps.channel_key.clone());
            }
            k
        };

        let mut cached_map = self.load_feeds_map(&all_keys).await?;
        let now = now_ms();

        if offset == 0 {
            let ai_papers = parse_cached_papers(cached_map.get(&ai_spec.channel_key));
            let proj_papers = primary_project
                .as_ref()
                .map(|ps| parse_cached_papers(cached_map.get(&ps.channel_key)))
                .unwrap_or_default();

            if force {
                self.clear_backoff(&ai_spec.channel_key);
                if let Some(ref ps) = primary_project {
                    self.clear_backoff(&ps.channel_key);
                }
                let (ai_res, proj_res) = match primary_project.clone() {
                    Some(ps) => {
                        let (a, p) = tokio::join!(
                            self.refresh_channel_fg(ai_spec.clone(), FetchDeadlines::FOREGROUND),
                            self.refresh_channel_fg(ps, FetchDeadlines::FOREGROUND),
                        );
                        (a, Some(p))
                    }
                    None => (
                        self.refresh_channel_fg(ai_spec.clone(), FetchDeadlines::FOREGROUND)
                            .await,
                        None,
                    ),
                };
                let reload_needed = ai_res.is_none() || matches!(proj_res, Some(None));
                if let Some(feed) = ai_res {
                    cached_map.insert(feed.channel_key.clone(), feed);
                }
                if let Some(Some(feed)) = proj_res {
                    cached_map.insert(feed.channel_key.clone(), feed);
                }
                if reload_needed {
                    cached_map = self.load_feeds_map(&all_keys).await?;
                }
            } else if !ai_papers.is_empty() || !proj_papers.is_empty() {
                if is_channel_stale(cached_map.get(&ai_spec.channel_key), now) {
                    self.ensure_channel_bg(ai_spec.clone(), false);
                }
                if let Some(ref ps) = primary_project {
                    if is_channel_stale(cached_map.get(&ps.channel_key), now) {
                        self.ensure_channel_bg(ps.clone(), false);
                    }
                }
            } else {
                // True cold start for "all": fetch synchronously with bounded FG deadlines
                let (ai_res, proj_res) = match primary_project.clone() {
                    Some(ps) => {
                        let (a, p) = tokio::join!(
                            self.refresh_channel_fg(ai_spec.clone(), FetchDeadlines::FOREGROUND),
                            self.refresh_channel_fg(ps, FetchDeadlines::FOREGROUND),
                        );
                        (a, Some(p))
                    }
                    None => (
                        self.refresh_channel_fg(ai_spec.clone(), FetchDeadlines::FOREGROUND)
                            .await,
                        None,
                    ),
                };
                if let Some(feed) = ai_res {
                    cached_map.insert(feed.channel_key.clone(), feed);
                }
                if let Some(Some(feed)) = proj_res {
                    cached_map.insert(feed.channel_key.clone(), feed);
                }
                if ai_res_missing_and_proj_missing(&cached_map, &core_keys) {
                    cached_map = self.load_feeds_map(&all_keys).await?;
                }
            }
        }

        let mut expanded = false;
        let mut expansion_added = false;
        let mut stream = self.build_all_stream(
            &ai_spec,
            primary_project.as_ref(),
            &all_channels,
            &cached_map,
            now,
        );

        if offset > 0 && stream.len() < offset.saturating_add(limit) {
            expanded = true;
            let uncached: Vec<RadarChannelSpec> = all_channels
                .iter()
                .filter(|c| parse_cached_papers(cached_map.get(&c.channel_key)).is_empty())
                .take(2)
                .cloned()
                .collect();

            if !uncached.is_empty() {
                if uncached.len() == 2 {
                    let (r0, r1) = tokio::join!(
                        self.refresh_channel_fg(uncached[0].clone(), FetchDeadlines::FOREGROUND),
                        self.refresh_channel_fg(uncached[1].clone(), FetchDeadlines::FOREGROUND),
                    );
                    if let Some(feed) = r0 {
                        expansion_added = true;
                        cached_map.insert(feed.channel_key.clone(), feed);
                    }
                    if let Some(feed) = r1 {
                        expansion_added = true;
                        cached_map.insert(feed.channel_key.clone(), feed);
                    }
                } else if let Some(feed) = self
                    .refresh_channel_fg(uncached[0].clone(), FetchDeadlines::FOREGROUND)
                    .await
                {
                    expansion_added = true;
                    cached_map.insert(feed.channel_key.clone(), feed);
                }
            } else if !all_channels.is_empty() {
                let start = (offset / limit) % all_channels.len();
                let mut targets = vec![all_channels[start].clone()];
                if all_channels.len() > 1 {
                    let second = (start + 1) % all_channels.len();
                    targets.push(all_channels[second].clone());
                }
                if targets.len() == 2 {
                    let p0 = parse_cached_papers(cached_map.get(&targets[0].channel_key));
                    let p1 = parse_cached_papers(cached_map.get(&targets[1].channel_key));
                    let (r0, r1) = tokio::join!(
                        self.fetch_more_for_channel(&targets[0], &p0, FetchDeadlines::FOREGROUND),
                        self.fetch_more_for_channel(&targets[1], &p1, FetchDeadlines::FOREGROUND),
                    );
                    if let Some(feed) = r0 {
                        expansion_added = true;
                        cached_map.insert(feed.channel_key.clone(), feed);
                    }
                    if let Some(feed) = r1 {
                        expansion_added = true;
                        cached_map.insert(feed.channel_key.clone(), feed);
                    }
                } else {
                    let p0 = parse_cached_papers(cached_map.get(&targets[0].channel_key));
                    if let Some(feed) = self
                        .fetch_more_for_channel(&targets[0], &p0, FetchDeadlines::FOREGROUND)
                        .await
                    {
                        expansion_added = true;
                        cached_map.insert(feed.channel_key.clone(), feed);
                    }
                }
            }

            if expansion_added {
                stream = self.build_all_stream(
                    &ai_spec,
                    primary_project.as_ref(),
                    &all_channels,
                    &cached_map,
                    now_ms(),
                );
            }
        }

        let current_now = now_ms();
        let total_stream = stream.len();
        let page_entries: Vec<RadarFeedEntry> =
            stream.into_iter().skip(offset).take(limit).collect();
        let next_offset = offset + page_entries.len();

        let has_uncached_remaining = all_channels
            .iter()
            .any(|c| parse_cached_papers(cached_map.get(&c.channel_key)).is_empty());
        let can_expand_more = all_channels.iter().any(|c| {
            parse_cached_papers(cached_map.get(&c.channel_key)).len() < RADAR_MAX_STORED_PER_CHANNEL
        });

        let has_more = if offset == 0 {
            !page_entries.is_empty()
                && (next_offset < total_stream || has_uncached_remaining || can_expand_more)
        } else if expanded && !expansion_added && next_offset >= total_stream {
            false
        } else {
            !page_entries.is_empty()
                && (next_offset < total_stream || has_uncached_remaining || can_expand_more)
        };

        let mut sources_set = HashSet::new();
        let mut sources_used = Vec::new();
        for ch in &all_channels {
            if let Some(feed) = cached_map.get(&ch.channel_key) {
                for s in parse_cached_sources(Some(feed)) {
                    if sources_set.insert(s.clone()) {
                        sources_used.push(s);
                    }
                }
            }
        }

        let ai_feed = cached_map.get(&ai_spec.channel_key);
        let proj_feed = primary_project
            .as_ref()
            .and_then(|ps| cached_map.get(&ps.channel_key));

        let ai_stale = is_channel_stale(ai_feed, current_now);
        let proj_stale = primary_project
            .as_ref()
            .is_some_and(|_| is_channel_stale(proj_feed, current_now));

        let refreshing = self.is_in_flight(&ai_spec.channel_key)
            || primary_project
                .as_ref()
                .is_some_and(|ps| self.is_in_flight(&ps.channel_key));

        let fetched_at = [
            ai_feed.map(|f| f.fetched_at),
            proj_feed.map(|f| f.fetched_at),
        ]
        .into_iter()
        .flatten()
        .max();

        let status = if total_stream == 0 {
            "empty"
        } else if ai_stale || proj_stale {
            "stale"
        } else {
            "fresh"
        };

        let last_error = ai_feed
            .and_then(|f| f.last_error.clone())
            .or_else(|| proj_feed.and_then(|f| f.last_error.clone()));

        Ok(RadarFeedResponse {
            tab: "all".to_string(),
            status,
            refreshing,
            fetched_at,
            search_target: RadarSearchTarget {
                query: ai_spec.query.clone(),
                scope: ai_spec.scope.clone(),
            },
            projects: projects_meta,
            entries: page_entries,
            sources_used,
            last_error,
            next_offset,
            has_more,
        })
    }

    fn build_all_stream(
        &self,
        ai_spec: &RadarChannelSpec,
        project_spec: Option<&RadarChannelSpec>,
        all_channels: &[RadarChannelSpec],
        cached_map: &HashMap<String, StoredRadarFeed>,
        now_val: i64,
    ) -> Vec<RadarFeedEntry> {
        let today_days = now_val.div_euclid(86_400_000);
        let mut tier0: Vec<RadarFeedEntry> = Vec::new();
        let mut seen_keys = HashSet::new();
        let mut cursors: HashMap<String, usize> = HashMap::new();

        // Tier 0 (first page): up to 3 from primary_project + up to 7 (or 10) from ai-agent,
        // sorted by publication_date desc within Tier 0 so the first page stays crisp.
        if let Some(ps) = project_spec {
            if let Some(feed) = cached_map.get(&ps.channel_key) {
                let mut taken = 0usize;
                for paper in parse_cached_papers(Some(feed)) {
                    let cur = cursors.entry(ps.channel_key.clone()).or_insert(0);
                    *cur += 1;
                    let key = paper_identity_key(&paper);
                    if seen_keys.insert(key) {
                        let signal_reason = derive_signal_reason(&paper, "project", today_days);
                        tier0.push(RadarFeedEntry {
                            paper,
                            badge_label: ps.label.clone(),
                            channel_kind: "project".to_string(),
                            preset_id: "project".to_string(),
                            scope: ps.scope.clone(),
                            search_query: ps.query.clone(),
                            signal_reason,
                        });
                        taken += 1;
                        if taken >= 3 {
                            break;
                        }
                    }
                }
            }
        }

        let ai_quota = if project_spec.is_some() { 7 } else { 10 };
        if let Some(feed) = cached_map.get(&ai_spec.channel_key) {
            let mut taken = 0usize;
            for paper in parse_cached_papers(Some(feed)) {
                let cur = cursors.entry(ai_spec.channel_key.clone()).or_insert(0);
                *cur += 1;
                let key = paper_identity_key(&paper);
                if seen_keys.insert(key) {
                    let signal_reason = derive_signal_reason(&paper, "discipline", today_days);
                    tier0.push(RadarFeedEntry {
                        paper,
                        badge_label: ai_spec.label.clone(),
                        channel_kind: "discipline".to_string(),
                        preset_id: ai_spec.preset_id.clone(),
                        scope: ai_spec.scope.clone(),
                        search_query: ai_spec.query.clone(),
                        signal_reason,
                    });
                    taken += 1;
                    if taken >= ai_quota {
                        break;
                    }
                }
            }
        }

        tier0.sort_by(|a, b| {
            b.paper
                .publication_date
                .as_deref()
                .unwrap_or("")
                .cmp(a.paper.publication_date.as_deref().unwrap_or(""))
        });

        let mut stream = tier0;
        let papers_by_channel: HashMap<String, Vec<LitHit>> = all_channels
            .iter()
            .map(|ch| {
                (
                    ch.channel_key.clone(),
                    parse_cached_papers(cached_map.get(&ch.channel_key)),
                )
            })
            .collect();

        // Subsequent slots: walk rounds across all channels in fixed order taking chunks of 5.
        const CHUNK_SIZE: usize = 5;
        loop {
            let mut any_added = false;
            for ch in all_channels {
                let Some(papers) = papers_by_channel.get(&ch.channel_key) else {
                    continue;
                };
                let cur = cursors.entry(ch.channel_key.clone()).or_insert(0);
                let mut taken = 0usize;
                while *cur < papers.len() && taken < CHUNK_SIZE {
                    let paper = papers[*cur].clone();
                    *cur += 1;
                    let key = paper_identity_key(&paper);
                    if seen_keys.insert(key) {
                        let signal_reason = derive_signal_reason(&paper, &ch.kind, today_days);
                        stream.push(RadarFeedEntry {
                            paper,
                            badge_label: ch.label.clone(),
                            channel_kind: ch.kind.clone(),
                            preset_id: ch.preset_id.clone(),
                            scope: ch.scope.clone(),
                            search_query: ch.query.clone(),
                            signal_reason,
                        });
                        taken += 1;
                        any_added = true;
                    }
                }
            }
            if !any_added {
                break;
            }
        }

        stream
    }

    async fn serve_single_channel(
        self: &Arc<Self>,
        tab: &str,
        spec: RadarChannelSpec,
        projects_meta: Vec<RadarProjectTab>,
        offset: usize,
        limit: usize,
        force: bool,
    ) -> std::result::Result<RadarFeedResponse, ApiError> {
        let keys = vec![spec.channel_key.clone()];
        let mut cached_map = self.load_feeds_map(&keys).await?;
        let now = now_ms();
        let existing_papers = parse_cached_papers(cached_map.get(&spec.channel_key));
        let mut tried_expand = false;
        let mut expand_added = false;

        if offset == 0 {
            if force {
                self.clear_backoff(&spec.channel_key);
                if let Some(feed) = self
                    .refresh_channel_fg(spec.clone(), FetchDeadlines::FOREGROUND)
                    .await
                {
                    cached_map.insert(feed.channel_key.clone(), feed);
                } else {
                    cached_map = self.load_feeds_map(&keys).await?;
                }
            } else if !existing_papers.is_empty() {
                if is_channel_stale(cached_map.get(&spec.channel_key), now) {
                    self.ensure_channel_bg(spec.clone(), false);
                }
            } else if let Some(feed) = self
                .refresh_channel_fg(spec.clone(), FetchDeadlines::FOREGROUND)
                .await
            {
                cached_map.insert(feed.channel_key.clone(), feed);
            } else {
                cached_map = self.load_feeds_map(&keys).await?;
            }
        } else if existing_papers.len() < offset.saturating_add(limit) {
            tried_expand = true;
            if let Some(feed) = self
                .fetch_more_for_channel(&spec, &existing_papers, FetchDeadlines::FOREGROUND)
                .await
            {
                expand_added = true;
                cached_map.insert(feed.channel_key.clone(), feed);
            }
        }

        let current_now = now_ms();
        let feed_opt = cached_map.get(&spec.channel_key);
        let papers = parse_cached_papers(feed_opt);
        let total_papers = papers.len();
        let today_days = current_now.div_euclid(86_400_000);
        let entries: Vec<RadarFeedEntry> = papers
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|paper| {
                let signal_reason = derive_signal_reason(&paper, &spec.kind, today_days);
                RadarFeedEntry {
                    paper,
                    badge_label: spec.label.clone(),
                    channel_kind: spec.kind.clone(),
                    preset_id: spec.preset_id.clone(),
                    scope: spec.scope.clone(),
                    search_query: spec.query.clone(),
                    signal_reason,
                }
            })
            .collect();

        let next_offset = offset + entries.len();
        let has_more = if tried_expand && !expand_added && next_offset >= total_papers {
            false
        } else {
            !entries.is_empty()
                && (next_offset < total_papers || total_papers < RADAR_MAX_STORED_PER_CHANNEL)
        };

        let refreshing = self.is_in_flight(&spec.channel_key);
        let status = if total_papers == 0 {
            "empty"
        } else if is_channel_stale(feed_opt, current_now) {
            "stale"
        } else {
            "fresh"
        };

        Ok(RadarFeedResponse {
            tab: tab.to_string(),
            status,
            refreshing,
            fetched_at: feed_opt.map(|f| f.fetched_at),
            search_target: RadarSearchTarget {
                query: spec.query.clone(),
                scope: spec.scope.clone(),
            },
            projects: projects_meta,
            entries,
            sources_used: parse_cached_sources(feed_opt),
            last_error: feed_opt.and_then(|f| f.last_error.clone()),
            next_offset,
            has_more,
        })
    }

    async fn load_feeds_map(
        &self,
        keys: &[String],
    ) -> std::result::Result<HashMap<String, StoredRadarFeed>, ApiError> {
        let custom_dir = self.custom_store_dir.clone();
        let keys_owned = keys.to_vec();
        tokio::task::spawn_blocking(move || {
            let store = match custom_dir {
                Some(dir) => Store::open_at(dir)?,
                None => Store::open()?,
            };
            store.get_radar_feeds(&keys_owned)
        })
        .await
        .map_err(|e| ApiError::from(crate::error::anyhow!("radar store read failed: {e}")))?
        .map_err(ApiError::from)
    }

    #[cfg(not(test))]
    async fn run_prewarm_pass(self: &Arc<Self>, stopping: &AtomicBool) {
        if stopping.load(Ordering::SeqCst) {
            return;
        }
        let custom_dir = self.custom_store_dir.clone();
        let snapshot = tokio::task::spawn_blocking(
            move || -> Result<(HashMap<String, i64>, Vec<LocalProject>)> {
                let store = match custom_dir {
                    Some(dir) => Store::open_at(dir)?,
                    None => Store::open()?,
                };
                let timestamps = store.list_radar_feed_timestamps()?;
                let projects = store
                    .list_local_projects()?
                    .into_iter()
                    .filter(|p| !p.is_quick_chat())
                    .take(2)
                    .collect();
                Ok((timestamps, projects))
            },
        )
        .await;

        let Ok(Ok((timestamps, projects))) = snapshot else {
            return;
        };

        let now = now_ms();
        let is_due = |key: &str| {
            timestamps
                .get(key)
                .is_none_or(|&ts| now.saturating_sub(ts) >= RADAR_FRESH_TTL_MS)
        };

        // Priority 1: default AI/Agent channel + top 2 recent projects (up to 2 concurrent)
        let mut priority1 = vec![discipline_spec(&DISCIPLINE_RADAR_PRESETS[0])];
        for p in &projects {
            priority1.push(derive_project_radar_spec(p));
        }

        let mut p1_due: Vec<RadarChannelSpec> = priority1
            .into_iter()
            .filter(|s| is_due(&s.channel_key))
            .collect();

        for chunk in p1_due.chunks_mut(2) {
            if stopping.load(Ordering::SeqCst) {
                return;
            }
            if chunk.len() == 2 {
                let s0 = chunk[0].clone();
                let s1 = chunk[1].clone();
                let _ = tokio::join!(
                    self.refresh_channel_fg(s0, FetchDeadlines::BACKGROUND),
                    self.refresh_channel_fg(s1, FetchDeadlines::BACKGROUND),
                );
            } else if let Some(s0) = chunk.first() {
                let _ = self
                    .refresh_channel_fg(s0.clone(), FetchDeadlines::BACKGROUND)
                    .await;
            }
        }

        // Priority 2: remaining 6 discipline presets staggered gently
        for preset in DISCIPLINE_RADAR_PRESETS.iter().skip(1) {
            if stopping.load(Ordering::SeqCst) {
                return;
            }
            let spec = discipline_spec(preset);
            if is_due(&spec.channel_key) {
                let _ = self
                    .refresh_channel_fg(spec, FetchDeadlines::BACKGROUND)
                    .await;
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}

fn ai_res_missing_and_proj_missing(
    map: &HashMap<String, StoredRadarFeed>,
    keys: &[String],
) -> bool {
    keys.iter().any(|k| !map.contains_key(k))
}

fn is_channel_stale(feed: Option<&StoredRadarFeed>, now_val: i64) -> bool {
    match feed {
        None => true,
        Some(f) => {
            f.papers_json == "[]" || now_val.saturating_sub(f.fetched_at) >= RADAR_FRESH_TTL_MS
        }
    }
}

fn parse_cached_papers(feed: Option<&StoredRadarFeed>) -> Vec<LitHit> {
    feed.and_then(|f| serde_json::from_str::<Vec<LitHit>>(&f.papers_json).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.source != "alphaxiv" || !crate::client::is_alphaxiv_exclusive_slug(&p.id))
        .collect()
}

fn parse_cached_sources(feed: Option<&StoredRadarFeed>) -> Vec<String> {
    feed.and_then(|f| serde_json::from_str::<Vec<String>>(&f.sources_json).ok())
        .unwrap_or_default()
}

#[cfg(not(test))]
pub(super) fn spawn_radar_scheduler(radar: Arc<RadarManager>, stopping: Arc<AtomicBool>) {
    let disabled = std::env::var("ORX_DISABLE_RADAR_PREWARM")
        .ok()
        .is_some_and(|v| is_truthy(Some(&v)));
    if disabled {
        return;
    }
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        while !stopping.load(Ordering::SeqCst) {
            radar.run_prewarm_pass(&stopping).await;
            let ticks = (RADAR_SCHEDULER_INTERVAL.as_secs() / 5).max(1);
            for _ in 0..ticks {
                if stopping.load(Ordering::SeqCst) {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    });
}

fn localize_radar_response(resp: &mut RadarFeedResponse, locale: crate::locale::Locale) {
    if locale == crate::locale::Locale::ZhCn {
        return;
    }
    let localize_reason = |r: &str| -> Option<&'static str> {
        match r {
            "项目相关" => Some("Project Related"),
            "社区热门" => Some("Trending"),
            "开源代码" => Some("Open Source"),
            "高引前沿" => Some("Highly Cited"),
            "最新发表" => Some("Latest"),
            _ => None,
        }
    };
    for entry in &mut resp.entries {
        if let Some(preset) = DISCIPLINE_RADAR_PRESETS
            .iter()
            .find(|p| p.id == entry.preset_id)
        {
            entry.badge_label = preset.localized_label(locale).to_string();
        }
        if let Some(reason) = entry.signal_reason.and_then(localize_reason) {
            entry.signal_reason = Some(reason);
        }
    }
    if resp.last_error.as_deref() == Some("暂无匹配文献") {
        resp.last_error = Some("No matching papers found".to_string());
    }
}

pub(super) async fn get_radar_feed_api(
    crate::locale::RequestLocale(locale): crate::locale::RequestLocale,
    State(state): State<AppState>,
    Query(q): Query<RadarFeedQuery>,
) -> ApiResult {
    let tab = q.tab.as_deref().unwrap_or("all");
    let force = is_truthy(q.force.as_deref());
    let offset = q.offset.unwrap_or(0);
    let limit = q.limit.unwrap_or(RADAR_PAGE_SIZE).clamp(1, 30);
    let mut resp = state
        .radar
        .serve_feed_page(tab, force, offset, limit)
        .await?;
    localize_radar_response(&mut resp, locale);
    Ok(Json(serde_json::to_value(resp).map_err(|e| {
        ApiError::from(crate::error::anyhow!("serialize radar response: {e}"))
    })?))
}

pub(super) async fn refresh_radar_feed_api(
    crate::locale::RequestLocale(locale): crate::locale::RequestLocale,
    State(state): State<AppState>,
    Query(q): Query<RadarFeedQuery>,
) -> ApiResult {
    let tab = q.tab.as_deref().unwrap_or("all");
    let mut resp = state.radar.serve_feed(tab, true).await?;
    localize_radar_response(&mut resp, locale);
    Ok(Json(serde_json::to_value(resp).map_err(|e| {
        ApiError::from(crate::error::anyhow!("serialize radar response: {e}"))
    })?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::atomic::AtomicUsize;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("orx-radar-engine-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sample_hit(source: &str, id: &str, title: &str, date: &str) -> LitHit {
        LitHit {
            source: source.to_string(),
            id: id.to_string(),
            title: title.to_string(),
            abstract_: "Research paper abstract about coding agents and benchmarks.".to_string(),
            publication_date: Some(date.to_string()),
            votes: None,
            citations: None,
            snippets: Vec::new(),
            doi: None,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url: None,
            authors: Vec::new(),
            venue: None,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }

    fn make_project(id: &str, name: &str, updated_at: i64) -> LocalProject {
        LocalProject {
            id: id.to_string(),
            name: name.to_string(),
            slug: id.to_string(),
            github_owner: String::new(),
            github_repo: String::new(),
            github_sync_enabled: false,
            baseline_branch: "main".to_string(),
            repo_path: "/tmp/repo".to_string(),
            run_command: None,
            paper_id: None,
            created_at: updated_at,
            updated_at,
        }
    }

    #[test]
    fn civil_date_and_rolling_window_roundtrip() {
        let days = days_from_civil(2026, 12, 9);
        assert_eq!(civil_from_days(days), (2026, 12, 9));
        let now_2026_12_09_ms = days * 86_400_000 + 3_600_000;
        assert_eq!(rolling_published_after(now_2026_12_09_ms, 9), "2026-11-30");
        assert_eq!(
            parse_pub_date_days(Some("2026-12-09")),
            Some(days_from_civil(2026, 12, 9))
        );
        assert_eq!(
            parse_pub_date_days(Some("2026-12")),
            Some(days_from_civil(2026, 12, 15))
        );
        assert_eq!(
            parse_pub_date_days(Some("2026")),
            Some(days_from_civil(2026, 6, 15))
        );
        assert_eq!(parse_pub_date_days(Some("bad")), None);
    }

    #[test]
    fn derive_project_radar_spec_augments_cjk_and_infers_scope() {
        let generic = derive_project_radar_spec(&make_project("p0", "默认项目", 100));
        assert_eq!(generic.query, "agent harness LLM");
        assert_eq!(generic.scope, "ai");

        let cjk_ai = derive_project_radar_spec(&make_project("p1", "具身智能机器人操作", 200));
        assert_eq!(cjk_ai.scope, "ai");
        assert!(cjk_ai.query.contains("embodied"));
        assert!(cjk_ai.query.contains("robotics"));

        let cjk_biomed =
            derive_project_radar_spec(&make_project("p2", "非靶向代谢组学与蛋白设计", 300));
        assert_eq!(cjk_biomed.scope, "biomed");
        assert!(cjk_biomed.query.contains("metabolomics"));
        assert!(cjk_biomed.query.contains("protein"));

        let eng = derive_project_radar_spec(&make_project(
            "p3",
            "Data center power grid scheduling",
            400,
        ));
        assert_eq!(eng.scope, "engineering");
        assert_eq!(eng.query, "Data center power grid scheduling");
    }

    #[test]
    fn rank_radar_hits_prioritizes_recent_relevant_and_filters_noise_and_diversifies() {
        let now_ms_val = days_from_civil(2026, 12, 9) * 86_400_000;
        let mut recent = sample_hit(
            "huggingface",
            "hf-1",
            "Coding Agent Harness Evaluation",
            "2026-12-05",
        );
        recent.votes = Some(35);
        let old = sample_hit(
            "openalex",
            "oa-1",
            "Coding Agent Harness Evaluation",
            "2021-01-01",
        );
        let mut noise = sample_hit("crossref", "cr-1", "Dog Harness Buying Guide", "2026-12-08");
        noise.abstract_ = "RadPaws LED harness pet collar dog leash.".to_string();

        let ranked = rank_radar_hits(
            &[noise, old.clone(), recent.clone()],
            "coding agent harness LLM",
            "ai",
            now_ms_val,
        );
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].id, "hf-1");

        let diverse = pick_diverse_sources(
            vec![
                sample_hit("huggingface", "1", "A", "2026-12-05"),
                sample_hit("huggingface", "2", "B", "2026-12-04"),
                sample_hit("openalex", "3", "C", "2026-12-03"),
                sample_hit("alphaxiv", "4", "D", "2026-12-02"),
            ],
            3,
        );
        assert_eq!(diverse.len(), 3);
        let sources: HashSet<&str> = diverse.iter().map(|p| p.source.as_str()).collect();
        assert_eq!(sources.len(), 3);
    }

    #[tokio::test]
    async fn fetch_channel_with_deadlines_cuts_off_hanging_straggler_and_hard_deadlines() {
        let deadlines = FetchDeadlines {
            soft: Duration::from_millis(120),
            grace_after_first: Duration::from_millis(50),
            post_soft_grace: Duration::from_millis(30),
            hard: Duration::from_millis(250),
        };
        let started = tokio::time::Instant::now();
        let (hits, sources, _) = fetch_channel_with_deadlines(
            vec!["huggingface", "openalex"],
            deadlines,
            |src| async move {
                if src == "huggingface" {
                    Ok(vec![sample_hit("huggingface", "1", "Fast", "2026-12-01")])
                } else {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    Ok(vec![sample_hit("openalex", "2", "Slow", "2026-12-01")])
                }
            },
        )
        .await;
        assert!(started.elapsed() < Duration::from_millis(240));
        assert_eq!(hits.len(), 1);
        assert_eq!(sources, vec!["huggingface"]);

        let started_hard = tokio::time::Instant::now();
        let (none_hits, _, _) =
            fetch_channel_with_deadlines(vec!["openalex"], deadlines, |_| async move {
                tokio::time::sleep(Duration::from_secs(5)).await;
                Ok(Vec::new())
            })
            .await;
        assert!(none_hits.is_empty());
        assert!(started_hard.elapsed() < Duration::from_millis(450));
    }

    #[tokio::test]
    async fn radar_manager_swr_cold_fresh_stale_coalesce_and_preserve_on_error() {
        let dir = TestDir::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let fail_mode = Arc::new(AtomicBool::new(false));

        let calls_c = calls.clone();
        let fail_c = fail_mode.clone();
        let fetcher: BoxedRadarFetcher = Arc::new(move |src, _query, _limit, _opts| {
            let calls_inner = calls_c.clone();
            let fail_inner = fail_c.clone();
            Box::pin(async move {
                calls_inner.fetch_add(1, Ordering::SeqCst);
                if fail_inner.load(Ordering::SeqCst) {
                    return Err(crate::error::anyhow!("simulated upstream failure"));
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
                Ok(vec![sample_hit(
                    src,
                    &format!("{src}-p1"),
                    "Coding Agent Harness",
                    "2026-12-08",
                )])
            })
        });

        let mgr = Arc::new(RadarManager::new_for_test(
            dir.path().to_path_buf(),
            fetcher,
        ));

        // 1. Cold start -> fetches live and saves to SQLite
        let cold = mgr.serve_feed("ai-agent", false).await.unwrap();
        assert_eq!(cold.status, "fresh");
        assert!(!cold.entries.is_empty());
        let after_cold_calls = calls.load(Ordering::SeqCst);
        assert!(after_cold_calls >= 1);

        // 2. Fresh hit -> zero upstream calls
        let fresh = mgr.serve_feed("ai-agent", false).await.unwrap();
        assert_eq!(fresh.status, "fresh");
        assert_eq!(fresh.entries.len(), cold.entries.len());
        assert_eq!(calls.load(Ordering::SeqCst), after_cold_calls);

        // 3. Make channel stale -> returns cached papers immediately, triggers single-flight bg refresh
        {
            let store = Store::open_at(dir.path().to_path_buf()).unwrap();
            let mut feed = store
                .get_radar_feed("discipline:ai-agent")
                .unwrap()
                .unwrap();
            feed.fetched_at = now_ms() - RADAR_FRESH_TTL_MS - 10_000;
            store.upsert_radar_feed(&feed).unwrap();
        }
        let (stale_a, stale_b) = tokio::join!(
            mgr.serve_feed("ai-agent", false),
            mgr.serve_feed("ai-agent", false),
        );
        let stale_a = stale_a.unwrap();
        let stale_b = stale_b.unwrap();
        assert_eq!(stale_a.status, "stale");
        assert!(!stale_a.entries.is_empty());
        assert_eq!(stale_b.status, "stale");
        // Wait briefly for coalesced background refresh to settle
        tokio::time::sleep(Duration::from_millis(80)).await;
        let after_stale_calls = calls.load(Ordering::SeqCst);
        // Only one background refresh cycle should have executed (3 sources at most)
        assert!(after_stale_calls > after_cold_calls);
        assert!(after_stale_calls <= after_cold_calls + 3);

        // 4. Force refresh fails -> preserves cached papers and sets last_error
        fail_mode.store(true, Ordering::SeqCst);
        let failed = mgr.serve_feed("all", true).await.unwrap();
        assert!(!failed.entries.is_empty());
        assert!(failed
            .last_error
            .as_deref()
            .is_some_and(|e| e.contains("simulated upstream failure")));

        // 5. Concurrent foreground refreshes coalesce via watch without waiting for hard deadline
        fail_mode.store(false, Ordering::SeqCst);
        let before_fg_calls = calls.load(Ordering::SeqCst);
        let spec = discipline_spec(&DISCIPLINE_RADAR_PRESETS[1]);
        let started_fg = tokio::time::Instant::now();
        let (fg_a, fg_b) = tokio::join!(
            mgr.refresh_channel_fg(spec.clone(), FetchDeadlines::FOREGROUND),
            mgr.refresh_channel_fg(spec, FetchDeadlines::FOREGROUND),
        );
        assert!(started_fg.elapsed() < Duration::from_secs(1));
        assert!(fg_a.is_some());
        assert!(fg_b.is_some());
        let after_fg_calls = calls.load(Ordering::SeqCst);
        assert!(after_fg_calls > before_fg_calls);
        assert!(after_fg_calls <= before_fg_calls + 3);
    }

    #[tokio::test]
    async fn single_channel_pagination_fetches_more_without_duplicates_and_stops_when_exhausted() {
        let dir = TestDir::new();
        let fetcher: BoxedRadarFetcher = Arc::new(move |src, _query, _limit, opts| {
            Box::pin(async move {
                if opts.page == 1 {
                    Ok((0..6)
                        .map(|i| {
                            sample_hit(
                                src,
                                &format!("{src}-p1-{i}"),
                                &format!("Coding Agent Harness Paper {src} {i}"),
                                &format!("2026-12-{:02}", 20 - i),
                            )
                        })
                        .collect())
                } else if opts.page == 2 {
                    Ok((0..4)
                        .map(|i| {
                            sample_hit(
                                src,
                                &format!("{src}-p2-{i}"),
                                &format!("Coding Agent Harness Older {src} {i}"),
                                &format!("2026-11-{:02}", 20 - i),
                            )
                        })
                        .collect())
                } else {
                    Ok(Vec::new())
                }
            })
        });

        let mgr = Arc::new(RadarManager::new_for_test(
            dir.path().to_path_buf(),
            fetcher,
        ));

        let page1 = mgr.serve_feed_page("ai-agent", false, 0, 10).await.unwrap();
        assert_eq!(page1.entries.len(), 10);
        assert_eq!(page1.next_offset, 10);
        assert!(page1.has_more);

        // 18 cached (< 20) triggers page 2 fetch (12 new -> 30 total), so page 2 is full (10).
        let page2 = mgr
            .serve_feed_page("ai-agent", false, 10, 10)
            .await
            .unwrap();
        assert_eq!(page2.entries.len(), 10);
        assert_eq!(page2.next_offset, 20);
        assert!(page2.has_more);

        let page3 = mgr
            .serve_feed_page("ai-agent", false, 20, 10)
            .await
            .unwrap();
        assert_eq!(page3.entries.len(), 10);
        assert_eq!(page3.next_offset, 30);

        let ids1: HashSet<String> = page1
            .entries
            .iter()
            .map(|e| paper_identity_key(&e.paper))
            .collect();
        let ids2: HashSet<String> = page2
            .entries
            .iter()
            .map(|e| paper_identity_key(&e.paper))
            .collect();
        let ids3: HashSet<String> = page3
            .entries
            .iter()
            .map(|e| paper_identity_key(&e.paper))
            .collect();
        assert!(ids1.is_disjoint(&ids2));
        assert!(ids1.is_disjoint(&ids3));
        assert!(ids2.is_disjoint(&ids3));

        // Exhausted upstream yields empty page and has_more = false
        let page4 = mgr
            .serve_feed_page("ai-agent", false, 30, 10)
            .await
            .unwrap();
        assert!(page4.entries.is_empty());
        assert!(!page4.has_more);
    }

    #[tokio::test]
    async fn all_tab_pagination_expands_into_other_discipline_channels() {
        let dir = TestDir::new();
        let fetcher: BoxedRadarFetcher = Arc::new(move |src, query, _limit, opts| {
            Box::pin(async move {
                let tag: String = query.chars().take(12).collect();
                Ok((0..5)
                    .map(|i| {
                        sample_hit(
                            src,
                            &format!("{src}-{tag}-p{}-{i}", opts.page),
                            &format!("Research Paper {tag} {src} p{} {i}", opts.page),
                            &format!("2026-12-{:02}", 25 - (i % 20)),
                        )
                    })
                    .collect())
            })
        });

        let mgr = Arc::new(RadarManager::new_for_test(
            dir.path().to_path_buf(),
            fetcher,
        ));

        let page1 = mgr.serve_feed_page("all", false, 0, 10).await.unwrap();
        assert_eq!(page1.entries.len(), 10);
        assert_eq!(page1.next_offset, 10);
        assert!(page1.has_more);

        let page2 = mgr.serve_feed_page("all", false, 10, 10).await.unwrap();
        assert_eq!(page2.entries.len(), 10);
        assert_eq!(page2.next_offset, 20);
        assert!(page2.has_more);

        let ids1: HashSet<String> = page1
            .entries
            .iter()
            .map(|e| paper_identity_key(&e.paper))
            .collect();
        let ids2: HashSet<String> = page2
            .entries
            .iter()
            .map(|e| paper_identity_key(&e.paper))
            .collect();
        assert!(ids1.is_disjoint(&ids2));
        // Should pull in at least one non-ai-agent discipline channel on page 2
        assert!(page2.entries.iter().any(|e| e.preset_id != "ai-agent"));
    }
}
