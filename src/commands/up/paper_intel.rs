use super::*;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::{Stream, StreamExt as _};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GraphNode {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paper_index: Option<usize>,
    pub source: String,
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citations: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub votes: Option<i64>,
    pub cluster_id: String,
    pub cluster_label: String,
    pub kind: String,
    pub has_code: bool,
    pub has_oa: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oa_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tldr: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub abstract_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GraphEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: String,
    pub weight: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TopicCluster {
    pub id: String,
    pub label: String,
    pub count: usize,
    pub representative_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AnchorHighlight {
    pub id: String,
    pub source: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citations: Option<i64>,
    pub cited_by_count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oa_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeterministicBrief {
    pub total_papers: usize,
    pub open_source_count: usize,
    pub open_access_count: usize,
    pub anchor_count: usize,
    pub cluster_mode: String,
    #[serde(default)]
    pub anchors: Vec<AnchorHighlight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_cited: Option<BriefHighlight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest: Option<BriefHighlight>,
    pub clusters: Vec<TopicCluster>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BriefHighlight {
    pub paper_index: usize,
    pub title: String,
    pub citations: Option<i64>,
    pub year: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PaperGraph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub clusters: Vec<TopicCluster>,
}

fn paper_node_key(hit: &crate::client::LitHit, idx: usize) -> String {
    format!("{}:{}:{}", hit.source, hit.id, idx)
}

fn extract_year(date: Option<&str>) -> Option<String> {
    let raw = date?.trim();
    let y = raw.get(..4)?;
    y.bytes().all(|b| b.is_ascii_digit()).then(|| y.to_string())
}

fn is_stopword(word: &str) -> bool {
    matches!(
        word,
        "about"
            | "above"
            | "after"
            | "among"
            | "analysis"
            | "approach"
            | "approaches"
            | "based"
            | "benchmark"
            | "between"
            | "beyond"
            | "case"
            | "data"
            | "deep"
            | "design"
            | "during"
            | "efficient"
            | "empirical"
            | "evaluation"
            | "framework"
            | "from"
            | "general"
            | "high"
            | "improving"
            | "into"
            | "large"
            | "learning"
            | "method"
            | "methods"
            | "model"
            | "models"
            | "multi"
            | "neural"
            | "network"
            | "networks"
            | "novel"
            | "over"
            | "paper"
            | "performance"
            | "research"
            | "review"
            | "scale"
            | "study"
            | "survey"
            | "system"
            | "systems"
            | "task"
            | "tasks"
            | "that"
            | "their"
            | "this"
            | "through"
            | "toward"
            | "towards"
            | "under"
            | "using"
            | "with"
            | "without"
    )
}

fn capitalize_word(w: &str) -> String {
    let mut chars = w.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

fn normalize_topic_token(word: &str) -> String {
    let lower = word.to_ascii_lowercase();
    match lower.as_str() {
        "agents" => "agent".to_string(),
        "models" => "model".to_string(),
        "harnesses" => "harness".to_string(),
        "benchmarks" => "benchmark".to_string(),
        "systems" => "system".to_string(),
        "workflows" => "workflow".to_string(),
        "methods" => "method".to_string(),
        "tasks" => "task".to_string(),
        "tools" => "tool".to_string(),
        "datasets" => "dataset".to_string(),
        "frameworks" => "framework".to_string(),
        "architectures" => "architecture".to_string(),
        "pipelines" => "pipeline".to_string(),
        "evaluations" => "evaluation".to_string(),
        "environments" => "environment".to_string(),
        _ => lower,
    }
}

fn infer_fallback_topics(papers: &[crate::client::LitHit], query: Option<&str>) -> Vec<String> {
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut per_paper_tokens: Vec<Vec<String>> = Vec::with_capacity(papers.len());
    let query_tokens: HashSet<String> = query
        .unwrap_or("")
        .split(|c: char| !c.is_alphanumeric())
        .map(normalize_topic_token)
        .filter(|t| t.len() >= 3)
        .collect();

    for paper in papers {
        let mut seen = HashSet::new();
        let mut tokens = Vec::new();
        for raw in paper.title.split(|c: char| !c.is_alphanumeric()) {
            let norm = normalize_topic_token(raw);
            if norm.len() >= 4
                && !norm.chars().all(|c| c.is_ascii_digit())
                && !is_stopword(&norm)
                && !query_tokens.contains(&norm)
                && seen.insert(norm.clone())
            {
                *df.entry(norm.clone()).or_insert(0) += 1;
                tokens.push(norm);
            }
        }
        per_paper_tokens.push(tokens);
    }

    let total = papers.len().max(1);
    per_paper_tokens
        .into_iter()
        .map(|tokens| {
            // Prefer mid-frequency shared domain words over overly common query echoes.
            let best = tokens
                .into_iter()
                .filter_map(|t| {
                    let freq = *df.get(&t)?;
                    if freq >= 2 && freq * 10 <= total * 7 {
                        Some((freq, t))
                    } else {
                        None
                    }
                })
                .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
            match best {
                Some((_, w)) => capitalize_word(&w),
                None => "综合研究".to_string(),
            }
        })
        .collect()
}

fn slugify_cluster(label: &str) -> String {
    let slug: String = label
        .chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "other".to_string()
    } else {
        format!("cluster-{trimmed}")
    }
}

pub(crate) fn build_paper_graph(
    papers: &[crate::client::LitHit],
) -> (PaperGraph, DeterministicBrief, Vec<(String, Vec<usize>)>) {
    build_paper_graph_with_query(papers, None)
}

fn extract_benchmarks_for_paper(title: &str, abstract_text: &str) -> Vec<String> {
    const KNOWN_BENCHMARKS: &[&str] = &[
        "SWE-bench",
        "HumanEval",
        "MBPP",
        "MMLU",
        "GSM8K",
        "GPQA",
        "Terminal-Bench",
        "WebArena",
        "OSWorld",
        "GAIA",
        "TAU-bench",
        "LiveCodeBench",
        "AIME",
        "ARC-AGI",
        "ImageNet",
        "COCO",
        "LIBERO",
        "CALVIN",
        "BioASQ",
        "PubMedQA",
        "lm-evaluation-harness",
    ];
    let combined = format!("{title} {abstract_text}");
    let lower = combined.to_ascii_lowercase();
    let mut found: Vec<String> = Vec::new();
    let mut push_unique = |name: String| {
        if !found.iter().any(|b| b.eq_ignore_ascii_case(&name)) {
            found.push(name);
        }
    };

    for &bench in KNOWN_BENCHMARKS {
        if lower.contains(&bench.to_ascii_lowercase()) {
            push_unique(bench.to_string());
        }
    }

    for token in combined.split(|c: char| !(c.is_alphanumeric() || c == '-' || c == '_')) {
        if token.len() < 5 || token.len() > 32 {
            continue;
        }
        let lower_tok = token.to_ascii_lowercase();
        let has_bench_suffix = lower_tok.ends_with("-bench") || lower_tok.ends_with("bench");
        let starts_upper = token.chars().next().is_some_and(|c| c.is_ascii_uppercase());
        if has_bench_suffix && starts_upper {
            push_unique(token.to_string());
        }
    }
    found.truncate(4);
    found
}

fn clean_github_repo_label(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let stripped = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .unwrap_or(trimmed);
    let parts: Vec<&str> = stripped.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 2 {
        format!("{}/{}", parts[0], parts[1])
    } else {
        stripped.to_string()
    }
}

pub(crate) fn build_paper_graph_with_query(
    papers: &[crate::client::LitHit],
    query: Option<&str>,
) -> (PaperGraph, DeterministicBrief, Vec<(String, Vec<usize>)>) {
    let fallback_topics = infer_fallback_topics(papers, query);
    let raw_labels: Vec<String> = papers
        .iter()
        .enumerate()
        .map(|(i, p)| {
            p.topics
                .first()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| fallback_topics[i].clone())
        })
        .collect();

    let mut label_counts: HashMap<String, usize> = HashMap::new();
    for label in &raw_labels {
        if label != "综合研究" {
            *label_counts.entry(label.clone()).or_insert(0) += 1;
        }
    }
    let mut sorted_labels: Vec<(String, usize)> = label_counts.into_iter().collect();
    sorted_labels.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let top_labels: HashSet<String> = sorted_labels.into_iter().take(5).map(|(l, _)| l).collect();

    let assigned_labels: Vec<String> = raw_labels
        .into_iter()
        .map(|l| {
            if top_labels.contains(&l) {
                l
            } else {
                "其他方向".to_string()
            }
        })
        .collect();

    let mut nodes: Vec<GraphNode> = Vec::with_capacity(papers.len());
    let mut oa_id_to_idx: HashMap<String, usize> = HashMap::new();
    let mut cluster_members: HashMap<String, Vec<usize>> = HashMap::new();

    for (idx, paper) in papers.iter().enumerate() {
        let label = assigned_labels[idx].clone();
        let cluster_id = if label == "其他方向" {
            "other".to_string()
        } else {
            slugify_cluster(&label)
        };
        let key = paper_node_key(paper, idx);
        cluster_members.entry(label.clone()).or_default().push(idx);
        if let Some(oa_id) = paper
            .openalex_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            oa_id_to_idx.insert(oa_id.to_string(), idx);
        }
        nodes.push(GraphNode {
            key,
            paper_index: Some(idx),
            source: paper.source.clone(),
            id: paper.id.clone(),
            title: paper.title.clone(),
            year: extract_year(paper.publication_date.as_deref()),
            citations: paper.citations,
            votes: paper.votes,
            cluster_id,
            cluster_label: label,
            kind: "paper".to_string(),
            has_code: paper.github_repo.is_some(),
            has_oa: paper.oa_url.is_some(),
            artifact_type: None,
            count: None,
            url: None,
            authors: paper.authors.iter().take(4).cloned().collect(),
            venue: paper.venue.clone(),
            oa_url: paper.oa_url.clone(),
            github_repo: paper.github_repo.clone(),
            tldr: paper.tldr.clone(),
            abstract_text: paper.abstract_.clone(),
        });
    }

    let mut clusters: Vec<TopicCluster> = cluster_members
        .iter()
        .map(|(label, member_idxs)| {
            let mut sorted_idxs = member_idxs.clone();
            sorted_idxs.sort_by(|&a, &b| {
                papers[b]
                    .citations
                    .unwrap_or(0)
                    .cmp(&papers[a].citations.unwrap_or(0))
            });
            let id = if label == "其他方向" {
                "other".to_string()
            } else {
                slugify_cluster(label)
            };
            TopicCluster {
                id,
                label: label.clone(),
                count: member_idxs.len(),
                representative_keys: sorted_idxs
                    .into_iter()
                    .take(3)
                    .map(|idx| nodes[idx].key.clone())
                    .collect(),
            }
        })
        .collect();
    clusters.sort_by(|a, b| {
        (a.id == "other")
            .cmp(&(b.id == "other"))
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.label.cmp(&b.label))
    });

    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut seen_pairs: HashSet<(usize, usize, &'static str)> = HashSet::new();

    // 1. Direct citation edges among retrieved papers
    let ref_sets: Vec<HashSet<&str>> = papers
        .iter()
        .map(|p| p.references.iter().map(String::as_str).collect())
        .collect();

    for (i, refs) in ref_sets.iter().enumerate() {
        for &r in refs {
            if let Some(&target_idx) = oa_id_to_idx.get(r) {
                if target_idx != i && seen_pairs.insert((i, target_idx, "cites")) {
                    edges.push(GraphEdge {
                        id: format!("cites-{i}-{target_idx}"),
                        source: nodes[i].key.clone(),
                        target: nodes[target_idx].key.clone(),
                        kind: "cites".to_string(),
                        weight: 3,
                        label: Some("引用".to_string()),
                    });
                }
            }
        }
    }

    // 2. Co-citation / bibliographic coupling & shared authors
    let author_sets: Vec<HashSet<String>> = papers
        .iter()
        .map(|p| {
            p.authors
                .iter()
                .map(|a| a.trim().to_lowercase())
                .filter(|a| !a.is_empty())
                .collect()
        })
        .collect();

    let mut co_cited_candidates: Vec<(usize, usize, usize)> = Vec::new();
    for i in 0..papers.len() {
        for j in (i + 1)..papers.len() {
            let shared_refs = if !ref_sets[i].is_empty() && !ref_sets[j].is_empty() {
                ref_sets[i].intersection(&ref_sets[j]).count()
            } else {
                0
            };
            if shared_refs >= 2 {
                co_cited_candidates.push((i, j, shared_refs));
            }
            if !author_sets[i].is_empty() && !author_sets[j].is_empty() {
                let shared_authors = author_sets[i].intersection(&author_sets[j]).count();
                if shared_authors >= 1 && seen_pairs.insert((i, j, "shared_author")) {
                    edges.push(GraphEdge {
                        id: format!("author-{i}-{j}"),
                        source: nodes[i].key.clone(),
                        target: nodes[j].key.clone(),
                        kind: "shared_author".to_string(),
                        weight: shared_authors,
                        label: Some("同作者".to_string()),
                    });
                }
            }
        }
    }
    co_cited_candidates.sort_by_key(|a| std::cmp::Reverse(a.2));
    for (i, j, shared) in co_cited_candidates.into_iter().take(24) {
        if seen_pairs.insert((i, j, "co_cited")) {
            edges.push(GraphEdge {
                id: format!("cocite-{i}-{j}"),
                source: nodes[i].key.clone(),
                target: nodes[j].key.clone(),
                kind: "co_cited".to_string(),
                weight: shared,
                label: Some(format!("共引 {shared}")),
            });
        }
    }

    // 3. Light intra-cluster edges when citation links are sparse
    if edges.len() < papers.len() / 2 {
        for cluster in &clusters {
            if cluster.id == "other" || cluster.count < 2 {
                continue;
            }
            let member_indices: Vec<usize> = nodes
                .iter()
                .enumerate()
                .filter(|(_, n)| n.cluster_id == cluster.id)
                .map(|(idx, _)| idx)
                .take(4)
                .collect();
            for pair in member_indices.windows(2) {
                let (a, b) = (pair[0], pair[1]);
                if seen_pairs.insert((a, b, "shared_topic")) {
                    edges.push(GraphEdge {
                        id: format!("topic-{a}-{b}"),
                        source: nodes[a].key.clone(),
                        target: nodes[b].key.clone(),
                        kind: "shared_topic".to_string(),
                        weight: 1,
                        label: Some("同主题".to_string()),
                    });
                }
            }
        }
    }

    // 4. Foundational external anchors cited by >= 2 retrieved papers
    let mut external_ref_citers: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, refs) in ref_sets.iter().enumerate() {
        for &r in refs {
            if !oa_id_to_idx.contains_key(r) {
                external_ref_citers
                    .entry(r.to_string())
                    .or_default()
                    .push(i);
            }
        }
    }
    let mut anchors: Vec<(String, Vec<usize>)> = external_ref_citers
        .into_iter()
        .filter(|(_, citers)| citers.len() >= 2)
        .collect();
    anchors.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));
    anchors.truncate(4);

    let top_cited = papers
        .iter()
        .enumerate()
        .filter(|(_, p)| p.citations.unwrap_or(0) > 0)
        .max_by_key(|(_, p)| p.citations.unwrap_or(0))
        .map(|(i, p)| BriefHighlight {
            paper_index: i + 1,
            title: p.title.clone(),
            citations: p.citations,
            year: extract_year(p.publication_date.as_deref()),
        });

    let newest = papers
        .iter()
        .enumerate()
        .filter(|(_, p)| p.publication_date.is_some())
        .max_by(|(_, a), (_, b)| a.publication_date.cmp(&b.publication_date))
        .map(|(i, p)| BriefHighlight {
            paper_index: i + 1,
            title: p.title.clone(),
            citations: p.citations,
            year: extract_year(p.publication_date.as_deref()),
        });

    let summary = DeterministicBrief {
        total_papers: papers.len(),
        open_source_count: papers.iter().filter(|p| p.github_repo.is_some()).count(),
        open_access_count: papers.iter().filter(|p| p.oa_url.is_some()).count(),
        anchor_count: anchors.len(),
        cluster_mode: "deterministic".to_string(),
        anchors: Vec::new(),
        top_cited,
        newest,
        clusters: clusters.clone(),
    };

    // 5. Add Concept / Topic Hub nodes + "belongs_to" edges so every search forms a connected map
    let non_other_clusters: Vec<&TopicCluster> =
        clusters.iter().filter(|c| c.id != "other").collect();
    let root_query_label = query.map(str::trim).filter(|q| !q.is_empty());
    let has_root_hub = root_query_label.is_some() && non_other_clusters.len() >= 2;
    if let Some(q_label) = root_query_label.filter(|_| has_root_hub) {
        nodes.push(GraphNode {
            key: "query:root".to_string(),
            paper_index: None,
            source: "openalex".to_string(),
            id: q_label.to_string(),
            title: q_label.to_string(),
            year: None,
            citations: None,
            votes: None,
            cluster_id: "root".to_string(),
            cluster_label: "检索主题".to_string(),
            kind: "topic".to_string(),
            has_code: false,
            has_oa: false,
            artifact_type: None,
            count: Some(papers.len()),
            url: None,
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
    }

    for cluster in &clusters {
        if cluster.count == 0 {
            continue;
        }
        let topic_key = format!("topic:{}", cluster.id);
        nodes.push(GraphNode {
            key: topic_key.clone(),
            paper_index: None,
            source: "openalex".to_string(),
            id: cluster.id.clone(),
            title: cluster.label.clone(),
            year: None,
            citations: None,
            votes: None,
            cluster_id: cluster.id.clone(),
            cluster_label: cluster.label.clone(),
            kind: "topic".to_string(),
            has_code: false,
            has_oa: false,
            artifact_type: None,
            count: Some(cluster.count),
            url: None,
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
        if has_root_hub && cluster.id != "other" {
            edges.push(GraphEdge {
                id: format!("root-topic-{}", cluster.id),
                source: "query:root".to_string(),
                target: topic_key.clone(),
                kind: "belongs_to".to_string(),
                weight: 2,
                label: Some("子方向".to_string()),
            });
        }
        for (idx, node) in nodes.iter().take(papers.len()).enumerate() {
            if node.cluster_id == cluster.id {
                edges.push(GraphEdge {
                    id: format!("topic-paper-{}-{}", cluster.id, idx),
                    source: topic_key.clone(),
                    target: node.key.clone(),
                    kind: "belongs_to".to_string(),
                    weight: 1,
                    label: None,
                });
            }
        }
    }

    // 6. Add GitHub repo & Benchmark artifact nodes
    let mut repo_nodes: HashMap<String, (String, String, Vec<usize>)> = HashMap::new();
    let mut bench_nodes: HashMap<String, (String, Vec<usize>)> = HashMap::new();
    for (idx, paper) in papers.iter().enumerate() {
        if let Some(repo_url) = paper
            .github_repo
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let label = clean_github_repo_label(repo_url);
            let norm = label.to_ascii_lowercase();
            let entry = repo_nodes
                .entry(norm)
                .or_insert_with(|| (label, repo_url.to_string(), Vec::new()));
            entry.2.push(idx);
        }
        for bench in extract_benchmarks_for_paper(&paper.title, &paper.abstract_) {
            let norm = bench.to_ascii_lowercase();
            let entry = bench_nodes
                .entry(norm)
                .or_insert_with(|| (bench, Vec::new()));
            if !entry.1.contains(&idx) {
                entry.1.push(idx);
            }
        }
    }

    let mut sorted_repos: Vec<(String, String, String, Vec<usize>)> = repo_nodes
        .into_iter()
        .map(|(norm, (label, url, idxs))| (norm, label, url, idxs))
        .collect();
    sorted_repos.sort_by(|a, b| b.3.len().cmp(&a.3.len()).then_with(|| a.1.cmp(&b.1)));
    for (norm, label, url, idxs) in sorted_repos.into_iter().take(10) {
        let key = format!("repo:{norm}");
        nodes.push(GraphNode {
            key: key.clone(),
            paper_index: None,
            source: "huggingface".to_string(),
            id: label.clone(),
            title: label,
            year: None,
            citations: None,
            votes: None,
            cluster_id: "artifact".to_string(),
            cluster_label: "开源代码".to_string(),
            kind: "artifact".to_string(),
            has_code: true,
            has_oa: false,
            artifact_type: Some("repo".to_string()),
            count: Some(idxs.len()),
            url: Some(url),
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
        for idx in idxs {
            edges.push(GraphEdge {
                id: format!("impl-{idx}-{norm}"),
                source: nodes[idx].key.clone(),
                target: key.clone(),
                kind: "implements".to_string(),
                weight: 2,
                label: Some("开源".to_string()),
            });
        }
    }

    let mut sorted_benches: Vec<(String, String, Vec<usize>)> = bench_nodes
        .into_iter()
        .map(|(norm, (label, idxs))| (norm, label, idxs))
        .collect();
    sorted_benches.sort_by(|a, b| b.2.len().cmp(&a.2.len()).then_with(|| a.1.cmp(&b.1)));
    for (norm, label, idxs) in sorted_benches.into_iter().take(8) {
        let key = format!("bench:{norm}");
        nodes.push(GraphNode {
            key: key.clone(),
            paper_index: None,
            source: "openalex".to_string(),
            id: label.clone(),
            title: label,
            year: None,
            citations: None,
            votes: None,
            cluster_id: "artifact".to_string(),
            cluster_label: "评测基准".to_string(),
            kind: "artifact".to_string(),
            has_code: false,
            has_oa: false,
            artifact_type: Some("benchmark".to_string()),
            count: Some(idxs.len()),
            url: None,
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
        for idx in idxs {
            edges.push(GraphEdge {
                id: format!("eval-{idx}-{norm}"),
                source: nodes[idx].key.clone(),
                target: key.clone(),
                kind: "evaluates_on".to_string(),
                weight: 1,
                label: Some("评测".to_string()),
            });
        }
    }

    // 7. Add frequent author nodes (>= 2 papers in batch, capped at 8)
    let mut author_papers: HashMap<String, (String, Vec<usize>)> = HashMap::new();
    for (idx, paper) in papers.iter().enumerate() {
        for author in &paper.authors {
            let trimmed = author.trim();
            if trimmed.is_empty() {
                continue;
            }
            let norm = trimmed.to_lowercase();
            let entry = author_papers
                .entry(norm)
                .or_insert_with(|| (trimmed.to_string(), Vec::new()));
            if !entry.1.contains(&idx) {
                entry.1.push(idx);
            }
        }
    }
    let mut frequent_authors: Vec<(String, String, Vec<usize>)> = author_papers
        .into_iter()
        .filter(|(_, (_, idxs))| idxs.len() >= 2)
        .map(|(norm, (display, idxs))| (norm, display, idxs))
        .collect();
    frequent_authors.sort_by(|a, b| b.2.len().cmp(&a.2.len()).then_with(|| a.1.cmp(&b.1)));
    for (norm, display, idxs) in frequent_authors.into_iter().take(8) {
        let key = format!("author:{norm}");
        nodes.push(GraphNode {
            key: key.clone(),
            paper_index: None,
            source: "openalex".to_string(),
            id: display.clone(),
            title: display,
            year: None,
            citations: None,
            votes: None,
            cluster_id: "author".to_string(),
            cluster_label: "核心作者".to_string(),
            kind: "author".to_string(),
            has_code: false,
            has_oa: false,
            artifact_type: None,
            count: Some(idxs.len()),
            url: None,
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
        for idx in idxs {
            edges.push(GraphEdge {
                id: format!("authored-{norm}-{idx}"),
                source: key.clone(),
                target: nodes[idx].key.clone(),
                kind: "authored".to_string(),
                weight: 1,
                label: None,
            });
        }
    }

    (
        PaperGraph {
            nodes,
            edges,
            clusters,
        },
        summary,
        anchors,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BuildGraphReq {
    papers: Vec<crate::client::LitHit>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    resolve_anchors: Option<bool>,
}

fn strip_json_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    let no_open = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .trim();
    no_open.strip_suffix("```").unwrap_or(no_open).trim()
}

pub(super) fn extract_json_object(raw: &str) -> &str {
    let stripped = strip_json_fence(raw);
    if stripped.starts_with('{') && stripped.ends_with('}') {
        return stripped;
    }
    if let (Some(start), Some(end)) = (stripped.find('{'), stripped.rfind('}')) {
        if start <= end {
            return &stripped[start..=end];
        }
    }
    stripped
}

pub(super) fn parse_llm_cluster_assignments(
    raw: &str,
    paper_count: usize,
) -> Option<Vec<(String, Vec<usize>)>> {
    if paper_count == 0 {
        return None;
    }
    let parsed: Value = serde_json::from_str(extract_json_object(raw)).ok()?;
    let clusters_arr = parsed["clusters"].as_array()?;
    let mut assigned = vec![false; paper_count];
    let mut result: Vec<(String, Vec<usize>)> = Vec::new();

    for item in clusters_arr.iter().take(6) {
        let label = item["label"].as_str().map(str::trim).unwrap_or("");
        if label.is_empty() {
            continue;
        }
        let mut indices = Vec::new();
        if let Some(nums) = item["papers"].as_array() {
            for v in nums {
                let one_based = v.as_u64().unwrap_or(0) as usize;
                if one_based >= 1 && one_based <= paper_count {
                    let idx = one_based - 1;
                    if !assigned[idx] {
                        assigned[idx] = true;
                        indices.push(idx);
                    }
                }
            }
        }
        if !indices.is_empty() {
            result.push((label.chars().take(18).collect(), indices));
        }
    }

    if result.is_empty() {
        return None;
    }
    let remaining: Vec<usize> = assigned
        .into_iter()
        .enumerate()
        .filter_map(|(idx, used)| (!used).then_some(idx))
        .collect();
    if !remaining.is_empty() {
        result.push(("其他方向".to_string(), remaining));
    }
    Some(result)
}

async fn cluster_papers_with_llm(
    cfg: &BriefLlmConfig,
    query: Option<&str>,
    papers: &[crate::client::LitHit],
) -> Option<Vec<(String, Vec<usize>)>> {
    if papers.len() < 3 {
        return None;
    }
    let count = papers.len().min(50);
    let mut listing = Vec::with_capacity(count);
    for (idx, p) in papers.iter().take(count).enumerate() {
        if p.title.chars().count() < 40 && !p.abstract_.is_empty() {
            let abs: String = p.abstract_.chars().take(60).collect();
            listing.push(format!("[{}] {} — {}", idx + 1, p.title, abs));
        } else {
            listing.push(format!("[{}] {}", idx + 1, p.title));
        }
    }
    let topic_hint = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("学术检索");
    let prompt = format!(
        "针对检索主题「{topic_hint}」，请将以下 [1]..[{count}] 篇论文按研究问题与方法聚类为 4–5 个中文研究子方向。\n\
        要求：\n\
        - label 使用简练统一的中文方向名（≤14字，例如「Coding Agent 架构与框架」「评测基准与成本分析」「自进化与协同优化」「具身与领域应用」）；\n\
        - 请将全部 [1]..[{count}] 篇论文逐一归入最贴切的一个方向，尽量不要遗漏（仅将完全不相关的极少数例外留空）；\n\
        - papers 为归属于该方向的 1-based 编号数组；\n\
        - 严格输出 JSON（不要代码块或多余文字）：{{\"clusters\": [{{\"label\": \"...\", \"papers\": [1, 2]}}]}}\n\n{}",
        listing.join("\n")
    );

    let endpoint = format!("{}/chat/completions", cfg.base_url);
    let payload = build_chat_completions_payload(
        &cfg.model,
        json!([
            { "role": "system", "content": "你是学术文献主题聚类助手，只返回合法 JSON。" },
            { "role": "user", "content": prompt }
        ]),
        false,
        None,
        cfg.supports_temperature.then_some(0.1),
    );
    let res = apply_optional_bearer(crate::client::http().post(&endpoint), &cfg.api_key)
        .timeout(LLM_JSON_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let body: Value = res.json().await.ok()?;
    let content = body["choices"][0]["message"]["content"].as_str()?;
    parse_llm_cluster_assignments(content, papers.len())
}

#[allow(dead_code)]
fn apply_semantic_clusters(
    graph: &mut PaperGraph,
    summary: &mut DeterministicBrief,
    query: Option<&str>,
    paper_count: usize,
    assignments: Vec<(String, Vec<usize>)>,
) {
    // Strip deterministic topic hubs & belongs_to edges.
    graph.nodes.retain(|n| n.kind != "topic");
    graph.edges.retain(|e| e.kind != "belongs_to");

    let mut topic_clusters: Vec<TopicCluster> = Vec::with_capacity(assignments.len());
    let mut new_topic_nodes: Vec<GraphNode> = Vec::new();
    let mut new_edges: Vec<GraphEdge> = Vec::new();
    let mut non_other_ids: Vec<String> = Vec::new();

    for (cluster_idx, (label, indices)) in assignments.into_iter().enumerate() {
        let cluster_id = if label == "其他方向" {
            "other".to_string()
        } else {
            format!("llm-{}-{}", cluster_idx, slugify_cluster(&label))
        };
        if cluster_id != "other" {
            non_other_ids.push(cluster_id.clone());
        }
        let mut rep_keys = Vec::new();
        for &idx in &indices {
            if let Some(node) = graph.nodes.get_mut(idx) {
                node.cluster_id = cluster_id.clone();
                node.cluster_label = label.clone();
                if rep_keys.len() < 3 {
                    rep_keys.push(node.key.clone());
                }
            }
        }
        let topic_key = format!("topic:{cluster_id}");
        new_topic_nodes.push(GraphNode {
            key: topic_key.clone(),
            paper_index: None,
            source: "openalex".to_string(),
            id: cluster_id.clone(),
            title: label.clone(),
            year: None,
            citations: None,
            votes: None,
            cluster_id: cluster_id.clone(),
            cluster_label: label.clone(),
            kind: "topic".to_string(),
            has_code: false,
            has_oa: false,
            artifact_type: None,
            count: Some(indices.len()),
            url: None,
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
        for &idx in &indices {
            if let Some(paper_node) = graph.nodes.get(idx) {
                new_edges.push(GraphEdge {
                    id: format!("topic-paper-{cluster_id}-{idx}"),
                    source: topic_key.clone(),
                    target: paper_node.key.clone(),
                    kind: "belongs_to".to_string(),
                    weight: 1,
                    label: None,
                });
            }
        }
        topic_clusters.push(TopicCluster {
            id: cluster_id,
            label,
            count: indices.len(),
            representative_keys: rep_keys,
        });
    }

    if let Some(q_label) = query.map(str::trim).filter(|s| !s.is_empty()) {
        if non_other_ids.len() >= 2 {
            new_topic_nodes.insert(
                0,
                GraphNode {
                    key: "query:root".to_string(),
                    paper_index: None,
                    source: "openalex".to_string(),
                    id: q_label.to_string(),
                    title: q_label.to_string(),
                    year: None,
                    citations: None,
                    votes: None,
                    cluster_id: "root".to_string(),
                    cluster_label: "检索主题".to_string(),
                    kind: "topic".to_string(),
                    has_code: false,
                    has_oa: false,
                    artifact_type: None,
                    count: Some(paper_count),
                    url: None,
                    authors: Vec::new(),
                    venue: None,
                    oa_url: None,
                    github_repo: None,
                    tldr: None,
                    abstract_text: String::new(),
                },
            );
            for cid in non_other_ids {
                new_edges.push(GraphEdge {
                    id: format!("root-topic-{cid}"),
                    source: "query:root".to_string(),
                    target: format!("topic:{cid}"),
                    kind: "belongs_to".to_string(),
                    weight: 2,
                    label: Some("子方向".to_string()),
                });
            }
        }
    }

    graph.nodes.extend(new_topic_nodes);
    graph.edges.extend(new_edges);
    graph.clusters = topic_clusters.clone();
    summary.clusters = topic_clusters;
    summary.cluster_mode = "llm".to_string();
}

pub(super) async fn build_graph_api(Json(req): Json<BuildGraphReq>) -> ApiResult {
    let (mut graph, mut summary, anchors) =
        build_paper_graph_with_query(&req.papers, req.query.as_deref());
    let should_resolve = req.resolve_anchors.unwrap_or(true);

    let resolved_res = if should_resolve && !anchors.is_empty() {
        let anchor_ids: Vec<String> = anchors.iter().map(|(id, _)| id.clone()).collect();
        tokio::time::timeout(
            Duration::from_secs(4),
            crate::client::fetch_openalex_works_by_ids(&anchor_ids),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
    } else {
        None
    };

    if let Some(resolved) = resolved_res {
        let resolved_by_id: HashMap<String, crate::client::LitHit> = resolved
            .into_iter()
            .filter_map(|hit| hit.openalex_id.clone().map(|id| (id, hit)))
            .collect();
        let mut added_anchors = 0;
        let mut anchor_highlights = Vec::new();
        for (anchor_id, citer_indices) in anchors {
            let Some(anchor_hit) = resolved_by_id.get(&anchor_id) else {
                continue;
            };
            let anchor_key = format!("anchor:{anchor_id}");
            let year = extract_year(anchor_hit.publication_date.as_deref());
            let authors: Vec<String> = anchor_hit.authors.iter().take(4).cloned().collect();
            anchor_highlights.push(AnchorHighlight {
                id: anchor_hit.id.clone(),
                source: "openalex".to_string(),
                title: anchor_hit.title.clone(),
                year: year.clone(),
                citations: anchor_hit.citations,
                cited_by_count: citer_indices.len(),
                authors: authors.clone(),
                oa_url: anchor_hit.oa_url.clone(),
                venue: anchor_hit.venue.clone(),
            });
            graph.nodes.push(GraphNode {
                key: anchor_key.clone(),
                paper_index: None,
                source: "openalex".to_string(),
                id: anchor_hit.id.clone(),
                title: anchor_hit.title.clone(),
                year,
                citations: anchor_hit.citations,
                votes: None,
                cluster_id: "anchor".to_string(),
                cluster_label: "共引奠基锚点".to_string(),
                kind: "anchor".to_string(),
                has_code: false,
                has_oa: anchor_hit.oa_url.is_some(),
                artifact_type: None,
                count: None,
                url: None,
                authors,
                venue: anchor_hit.venue.clone(),
                oa_url: anchor_hit.oa_url.clone(),
                github_repo: None,
                tldr: None,
                abstract_text: anchor_hit.abstract_.clone(),
            });
            for citer_idx in citer_indices {
                if let Some(citer_node) = graph.nodes.get(citer_idx) {
                    graph.edges.push(GraphEdge {
                        id: format!("anchor-cite-{citer_idx}-{anchor_id}"),
                        source: citer_node.key.clone(),
                        target: anchor_key.clone(),
                        kind: "cites".to_string(),
                        weight: 2,
                        label: Some("奠基引用".to_string()),
                    });
                }
            }
            added_anchors += 1;
        }
        anchor_highlights.sort_by(|a, b| {
            b.cited_by_count
                .cmp(&a.cited_by_count)
                .then_with(|| b.citations.unwrap_or(0).cmp(&a.citations.unwrap_or(0)))
        });
        summary.anchor_count = added_anchors;
        summary.anchors = anchor_highlights;
    }
    Ok(Json(json!({ "graph": graph, "summary": summary })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClusterPapersReq {
    papers: Vec<crate::client::LitHit>,
    #[serde(default)]
    query: Option<String>,
}

pub(super) async fn cluster_papers_api(Json(req): Json<ClusterPapersReq>) -> ApiResult {
    let Some(cfg) = resolve_brief_llm_config() else {
        return Ok(Json(json!({
            "configured": false,
            "clusters": [],
        })));
    };
    let Some(assignments) = cluster_papers_with_llm(&cfg, req.query.as_deref(), &req.papers).await
    else {
        return Ok(Json(json!({
            "configured": true,
            "model": cfg.model,
            "clusters": [],
        })));
    };
    let clusters: Vec<Value> = assignments
        .into_iter()
        .enumerate()
        .map(|(cluster_idx, (label, paper_indices))| {
            let id = if label == "其他方向" {
                "other".to_string()
            } else {
                format!("llm-{}-{}", cluster_idx, slugify_cluster(&label))
            };
            json!({
                "id": id,
                "label": label,
                "count": paper_indices.len(),
                "paperIndices": paper_indices,
            })
        })
        .collect();
    Ok(Json(json!({
        "configured": true,
        "model": cfg.model,
        "clusters": clusters,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BatchTldrItem {
    key: String,
    title: String,
    #[serde(default)]
    abstract_text: String,
    #[serde(default)]
    tldr: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BatchTldrReq {
    #[serde(default)]
    query: Option<String>,
    papers: Vec<BatchTldrItem>,
}

pub(super) async fn batch_tldr_api(Json(req): Json<BatchTldrReq>) -> ApiResult {
    if req.papers.is_empty() {
        return Ok(Json(json!({ "configured": true, "items": {} })));
    }
    let Some(cfg) = resolve_brief_llm_config() else {
        return Ok(Json(json!({
            "configured": false,
            "items": {},
            "message": "尚未配置论文发现大模型，请前往「系统管理员 → 大模型接入」配置后使用。",
        })));
    };
    let batch: Vec<&BatchTldrItem> = req.papers.iter().take(10).collect();
    let mut listing = Vec::with_capacity(batch.len());
    for (i, item) in batch.iter().enumerate() {
        let abs: String = item.abstract_text.chars().take(420).collect();
        let tldr_note = item
            .tldr
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|t| format!(" | TLDR: {t}"))
            .unwrap_or_default();
        listing.push(format!(
            "[{}] {}{}\n摘要：{}",
            i + 1,
            item.title.trim(),
            tldr_note,
            abs
        ));
    }
    let topic = req
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("科研检索");
    let prompt = format!(
        "针对主题「{topic}」，请为以下 {} 篇论文各提炼 1 条高密度中文核心结论（≤55字），格式尽量包含「研究目标/方法 + 核心结论或指标」。\n\
        严格返回 JSON（不要代码块）：{{\"items\": [{{\"index\": 1, \"tldr\": \"...\"}}]}}\n\n{}",
        batch.len(),
        listing.join("\n\n")
    );
    let endpoint = format!("{}/chat/completions", cfg.base_url);
    let payload = build_chat_completions_payload(
        &cfg.model,
        json!([
            { "role": "system", "content": "你是学术文献结构化摘要助手，只返回合法 JSON。" },
            { "role": "user", "content": prompt }
        ]),
        false,
        None,
        cfg.supports_temperature.then_some(0.1),
    );
    let res = apply_optional_bearer(crate::client::http().post(&endpoint), &cfg.api_key)
        .timeout(LLM_JSON_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .map_err(|e| bad_request(summarize_llm_request_error("批量 TL;DR 请求", &e)))?;
    if !res.status().is_success() {
        return Err(bad_request(format!(
            "模型接口返回错误 ({})",
            res.status().as_u16()
        )));
    }
    let body: Value = res
        .json()
        .await
        .map_err(|e| bad_request(summarize_llm_parse_error("批量 TL;DR 响应", &e)))?;
    let content = body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("");
    let parsed = serde_json::from_str::<Value>(extract_json_object(content)).unwrap_or(Value::Null);
    let mut items_map = serde_json::Map::new();
    if let Some(arr) = parsed["items"].as_array() {
        for entry in arr {
            let idx = entry["index"].as_u64().unwrap_or(0) as usize;
            let tldr = entry["tldr"].as_str().map(str::trim).unwrap_or("");
            if idx >= 1 && idx <= batch.len() && !tldr.is_empty() {
                items_map.insert(batch[idx - 1].key.clone(), Value::String(tldr.to_string()));
            }
        }
    }
    Ok(Json(json!({
        "configured": true,
        "model": cfg.model,
        "items": Value::Object(items_map),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RewriteQueryReq {
    query: String,
    #[serde(default)]
    scope: Option<String>,
}

fn deterministic_query_rewrite(query: &str) -> Value {
    let trimmed = query.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower == "harness" {
        return json!({
            "configured": false,
            "needsRewrite": true,
            "reason": "单英文词「harness」在宠物用品、汽车线束、生物医学和 AI 智能体间存在强歧义",
            "englishQuery": "agent harness LLM coding evaluation",
            "booleanQuery": "(\"agent harness\" OR \"coding agent scaffold\") AND (\"evaluation\" OR \"benchmark\")",
            "suggestedScope": "ai",
            "keywords": ["agent harness", "coding agent", "evaluation", "scaffold"]
        });
    }
    json!({
        "configured": false,
        "needsRewrite": false,
        "reason": "",
        "englishQuery": trimmed,
        "booleanQuery": trimmed,
        "suggestedScope": "all",
        "keywords": []
    })
}

pub(super) async fn rewrite_query_api(Json(req): Json<RewriteQueryReq>) -> ApiResult {
    let trimmed = req.query.trim();
    if trimmed.is_empty() {
        return Err(bad_request("query is required"));
    }
    let Some(cfg) = resolve_brief_llm_config() else {
        return Ok(Json(deterministic_query_rewrite(trimmed)));
    };
    let scope_hint = req.scope.as_deref().unwrap_or("all");
    let prompt = format!(
        "用户正在学术论文搜索引擎中检索：「{trimmed}」（当前学科范围：{scope_hint}）。\n\
        请判断该检索词是否属于：1) 中文自然语言研究问题（需翻译并扩展为英文学术检索词），2) 单薄易歧义词（如 harness / agent / scale），或 3) 过长口语描述。\n\
        若是，请给出高质量中英双语布尔扩展式与建议学科；若原本已经是清晰的英文学术短语，则将 needsRewrite 设为 false。\n\
        严格输出 JSON（不要代码块）：\n\
        {{\n\
          \"needsRewrite\": true,\n\
          \"reason\": \"一句话解释为何建议改写（≤30字）\",\n\
          \"englishQuery\": \"适合多数据库直接检索的 3-6 个英文关键词\",\n\
          \"booleanQuery\": \"(\\\"term1\\\" OR \\\"term2\\\") AND (\\\"term3\\\" OR \\\"term4\\\")\",\n\
          \"suggestedScope\": \"ai | biomed | engineering | all\",\n\
          \"keywords\": [\"关键词1\", \"关键词2\", \"关键词3\", \"关键词4\"]\n\
        }}"
    );
    let endpoint = format!("{}/chat/completions", cfg.base_url);
    let payload = build_chat_completions_payload(
        &cfg.model,
        json!([
            { "role": "system", "content": "你是学术检索式优化专家，只返回合法 JSON。" },
            { "role": "user", "content": prompt }
        ]),
        false,
        None,
        cfg.supports_temperature.then_some(0.1),
    );
    let res = apply_optional_bearer(crate::client::http().post(&endpoint), &cfg.api_key)
        .timeout(LLM_FAST_TIMEOUT)
        .json(&payload)
        .send()
        .await;
    let Ok(res) = res else {
        return Ok(Json(deterministic_query_rewrite(trimmed)));
    };
    if !res.status().is_success() {
        return Ok(Json(deterministic_query_rewrite(trimmed)));
    }
    let Ok(body) = res.json::<Value>().await else {
        return Ok(Json(deterministic_query_rewrite(trimmed)));
    };
    let content = body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("");
    let Ok(parsed) = serde_json::from_str::<Value>(extract_json_object(content)) else {
        return Ok(Json(deterministic_query_rewrite(trimmed)));
    };
    let needs_rewrite = parsed["needsRewrite"].as_bool().unwrap_or(false);
    let english_query = parsed["englishQuery"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed);
    let boolean_query = parsed["booleanQuery"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(english_query);
    let suggested_scope = match parsed["suggestedScope"].as_str().unwrap_or("all") {
        "ai" => "ai",
        "biomed" => "biomed",
        "engineering" => "engineering",
        _ => "all",
    };
    let keywords: Vec<String> = parsed["keywords"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(str::to_string)
                .take(6)
                .collect()
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "configured": true,
        "model": cfg.model,
        "needsRewrite": needs_rewrite,
        "reason": parsed["reason"].as_str().unwrap_or("").trim(),
        "englishQuery": english_query,
        "booleanQuery": boolean_query,
        "suggestedScope": suggested_scope,
        "keywords": keywords,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnowballQ {
    id: Option<String>,
    doi: Option<String>,
    arxiv_id: Option<String>,
    title: Option<String>,
    limit: Option<u32>,
}

pub(super) async fn snowball_api(Query(q): Query<SnowballQ>) -> ApiResult {
    let limit = q.limit.unwrap_or(8).clamp(1, 15);
    let result = crate::client::fetch_paper_snowball(
        q.id.as_deref(),
        q.doi.as_deref(),
        q.arxiv_id.as_deref(),
        q.title.as_deref(),
        limit,
    )
    .await
    .map_err(bad_request)?;
    Ok(Json(json!(result)))
}

struct BriefLlmConfig {
    origin: &'static str,
    provider: String,
    base_url: String,
    api_key: String,
    model: String,
    supports_temperature: bool,
}

fn build_chat_completions_payload(
    model: &str,
    messages: Value,
    stream: bool,
    max_tokens: Option<u32>,
    temperature: Option<f64>,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("model".to_string(), json!(model));
    map.insert("messages".to_string(), messages);
    if stream {
        map.insert("stream".to_string(), json!(true));
    }
    if let Some(limit) = max_tokens {
        map.insert("max_tokens".to_string(), json!(limit));
    }
    if let Some(temp) = temperature {
        map.insert("temperature".to_string(), json!(temp));
    }
    Value::Object(map)
}

const LLM_STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const LLM_STREAM_READ_TIMEOUT: Duration = Duration::from_secs(120);
const LLM_FAST_TIMEOUT: Duration = Duration::from_secs(60);
const LLM_JSON_TIMEOUT: Duration = Duration::from_secs(240);
const LLM_HEAVY_TIMEOUT: Duration = Duration::from_secs(300);

fn llm_stream_http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::net::remote_client()
            .connect_timeout(LLM_STREAM_CONNECT_TIMEOUT)
            .read_timeout(LLM_STREAM_READ_TIMEOUT)
            .build()
            .expect("paper_intel stream http client")
    })
}

async fn send_deterministic_brief_fallback(
    tx: &tokio::sync::mpsc::Sender<Event>,
    query: &str,
    papers: &[crate::client::LitHit],
    summary: &DeterministicBrief,
    reason: &str,
) {
    let fallback = build_deterministic_fallback_markdown(query, papers, summary, Some(reason));
    let _ = tx
        .send(
            Event::default()
                .event("delta")
                .data(json!({ "text": fallback }).to_string()),
        )
        .await;
    let _ = tx
        .send(
            Event::default()
                .event("done")
                .data(json!({ "mode": "deterministic" }).to_string()),
        )
        .await;
}

fn env_or_synced(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .or_else(|| {
            crate::config::synced_env_var(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        })
}

fn parse_opencode_llm_config(config: &Value) -> Option<BriefLlmConfig> {
    let providers = config.get("provider")?.as_object()?;
    let default_model_str = config.get("model").and_then(Value::as_str).unwrap_or("");
    let (preferred_provider, preferred_model) = default_model_str
        .split_once('/')
        .map(|(p, m)| (Some(p), Some(m)))
        .unwrap_or((None, None));

    let extract_from =
        |pid: &str, pval: &Value, model_hint: Option<&str>| -> Option<BriefLlmConfig> {
            let npm = pval.get("npm").and_then(Value::as_str).unwrap_or("");
            if npm == "@ai-sdk/anthropic" || npm == "@ai-sdk/google" {
                return None;
            }
            let base_url = pval
                .pointer("/options/baseURL")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| s.starts_with("http://") || s.starts_with("https://"))?
                .trim_end_matches('/')
                .to_string();
            let api_key = pval
                .pointer("/options/apiKey")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('{'))
                .unwrap_or("")
                .to_string();
            let model = model_hint
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    pval.get("models")
                        .and_then(Value::as_object)
                        .and_then(|m| m.keys().next().cloned())
                })?;
            let supports_temperature = pval
                .get("models")
                .and_then(|m| m.get(&model))
                .and_then(|m| m.get("temperature"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let base_url = normalize_brief_base_url(base_url);
            Some(BriefLlmConfig {
                origin: "opencode",
                provider: pid.to_string(),
                base_url,
                api_key,
                model,
                supports_temperature,
            })
        };

    if let Some(pid) = preferred_provider {
        if let Some(pval) = providers.get(pid) {
            if let Some(cfg) = extract_from(pid, pval, preferred_model) {
                return Some(cfg);
            }
        }
    }

    for (pid, pval) in providers {
        if let Some(cfg) = extract_from(pid, pval, None) {
            return Some(cfg);
        }
    }
    None
}

fn read_opencode_llm_config() -> Option<BriefLlmConfig> {
    let global = crate::local::harness::xdg_config_home()
        .join("opencode")
        .join("opencode.json");
    let mut paths = vec![global];
    if let Some(custom) = crate::local::shell_env::var("OPENCODE_CONFIG") {
        paths.push(std::path::PathBuf::from(custom));
    }
    if let Some(custom_dir) = crate::local::shell_env::var("OPENCODE_CONFIG_DIR") {
        let p = std::path::PathBuf::from(custom_dir).join("opencode.json");
        if !paths.contains(&p) {
            paths.push(p);
        }
    }

    let mut merged = serde_json::Map::new();
    for path in paths {
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&text) {
                for (k, v) in obj {
                    merged.insert(k, v);
                }
            }
        }
    }
    if let Some(inline) = crate::local::shell_env::var("OPENCODE_CONFIG_CONTENT") {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&inline.to_string_lossy()) {
            for (k, v) in obj {
                merged.insert(k, v);
            }
        }
    }
    parse_opencode_llm_config(&Value::Object(merged))
}

fn read_platform_gateway_llm_config() -> Option<BriefLlmConfig> {
    let (provider, base_url, api_key, model) = crate::local::platform_gateway::first_llm_config()?;
    Some(BriefLlmConfig {
        origin: "platform-gateway",
        provider,
        base_url,
        api_key,
        model,
        supports_temperature: true,
    })
}

fn read_local_models_llm_config() -> Option<BriefLlmConfig> {
    let connections = crate::local::local_models::read().ok()?;
    for (id, conn) in connections {
        let base_url = conn.base_url.trim().trim_end_matches('/').to_string();
        if base_url.is_empty() {
            continue;
        }
        let Some(model) = conn.models.keys().next().cloned() else {
            continue;
        };
        return Some(BriefLlmConfig {
            origin: "local-models",
            provider: id,
            base_url,
            api_key: conn.api_key.trim().to_string(),
            model,
            supports_temperature: true,
        });
    }
    None
}

fn resolve_brief_llm_config() -> Option<BriefLlmConfig> {
    let custom_model = env_or_synced("ORX_BRIEF_MODEL");
    let custom_base = env_or_synced("ORX_BRIEF_BASE_URL");
    let custom_key = env_or_synced("ORX_BRIEF_API_KEY");

    // Tier 1: Dedicated Paper Discovery LLM config (works with or without API key for internal gateways)
    if let (Some(base), Some(model)) = (custom_base.as_ref(), custom_model.as_ref()) {
        return Some(BriefLlmConfig {
            origin: "dedicated",
            provider: "dedicated".to_string(),
            base_url: base.trim_end_matches('/').to_string(),
            api_key: custom_key.unwrap_or_default(),
            model: model.clone(),
            supports_temperature: true,
        });
    }
    if let Some(key) = custom_key {
        return Some(BriefLlmConfig {
            origin: "dedicated",
            provider: "dedicated".to_string(),
            base_url: custom_base
                .or_else(|| env_or_synced("OPENAI_BASE_URL"))
                .unwrap_or_else(|| "https://api.openai.com/v1".to_string())
                .trim_end_matches('/')
                .to_string(),
            api_key: key,
            model: custom_model.unwrap_or_else(|| "gpt-4o-mini".to_string()),
            supports_temperature: true,
        });
    }

    // Tier 2: Platform Admin OpenCode config (opencode.json)
    if let Some(cfg) = read_opencode_llm_config() {
        return Some(cfg);
    }

    // Tier 3: Connected MobileSci platform quota gateway / local inference models
    if let Some(cfg) = read_platform_gateway_llm_config() {
        return Some(cfg);
    }
    if let Some(cfg) = read_local_models_llm_config() {
        return Some(cfg);
    }

    // Tier 4: Standard provider environment variables
    if let Some(key) = env_or_synced("OPENAI_API_KEY") {
        return Some(BriefLlmConfig {
            origin: "env",
            provider: "openai".to_string(),
            base_url: env_or_synced("OPENAI_BASE_URL")
                .unwrap_or_else(|| "https://api.openai.com/v1".to_string())
                .trim_end_matches('/')
                .to_string(),
            api_key: key,
            model: custom_model.unwrap_or_else(|| "gpt-4o-mini".to_string()),
            supports_temperature: true,
        });
    }
    if let Some(key) = env_or_synced("OPENROUTER_API_KEY") {
        return Some(BriefLlmConfig {
            origin: "env",
            provider: "openrouter".to_string(),
            base_url: "https://openrouter.ai/api/v1".to_string(),
            api_key: key,
            model: custom_model.unwrap_or_else(|| "openai/gpt-4o-mini".to_string()),
            supports_temperature: true,
        });
    }
    if let Some(key) = env_or_synced("DEEPSEEK_API_KEY") {
        return Some(BriefLlmConfig {
            origin: "env",
            provider: "deepseek".to_string(),
            base_url: "https://api.deepseek.com/v1".to_string(),
            api_key: key,
            model: custom_model.unwrap_or_else(|| "deepseek-chat".to_string()),
            supports_temperature: true,
        });
    }
    if let Some(key) = env_or_synced("DASHSCOPE_API_KEY") {
        return Some(BriefLlmConfig {
            origin: "env",
            provider: "dashscope".to_string(),
            base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1".to_string(),
            api_key: key,
            model: custom_model.unwrap_or_else(|| "qwen-plus".to_string()),
            supports_temperature: true,
        });
    }
    None
}

/// Rewrites `host.docker.internal` to `127.0.0.1` when running on a host where
/// Docker's container-to-host alias does not resolve.
fn normalize_brief_base_url(base_url: String) -> String {
    use std::net::ToSocketAddrs;
    if rewrite_docker_host_url(&base_url).is_some()
        && ("host.docker.internal", 80).to_socket_addrs().is_err()
    {
        if let Some(rewritten) = rewrite_docker_host_url(&base_url) {
            return rewritten;
        }
    }
    base_url
}

fn rewrite_docker_host_url(base_url: &str) -> Option<String> {
    for scheme in ["http://", "https://"] {
        if let Some(rest) = base_url.strip_prefix(scheme) {
            if let Some(after_host) = rest.strip_prefix("host.docker.internal") {
                if after_host.is_empty()
                    || after_host.starts_with(':')
                    || after_host.starts_with('/')
                {
                    return Some(format!("{scheme}127.0.0.1{after_host}"));
                }
            }
        }
    }
    None
}

/// Logs the full transport error server-side and returns a user-facing summary
/// without exposing internal URLs, hosts, or ports.
fn summarize_llm_request_error(action: &str, err: &reqwest::Error) -> String {
    eprintln!("orx up: {action}失败: {err}");
    if err.is_timeout() {
        format!("{action}超时，请稍后重试")
    } else if err.is_connect() {
        format!("{action}失败：无法连接模型服务，请联系管理员检查模型配置")
    } else {
        format!("{action}失败，模型服务暂时不可用，请稍后重试")
    }
}

/// Logs the full response-parse error server-side and returns a clean message.
fn summarize_llm_parse_error(action: &str, err: &reqwest::Error) -> String {
    eprintln!("orx up: 解析{action}失败: {err}");
    format!("解析{action}失败，模型返回格式异常")
}

fn apply_optional_bearer(req: reqwest::RequestBuilder, api_key: &str) -> reqwest::RequestBuilder {
    if api_key.trim().is_empty() {
        req
    } else {
        req.bearer_auth(api_key.trim())
    }
}

fn discover_llm_settings_json() -> Value {
    let base_url = env_or_synced("ORX_BRIEF_BASE_URL").unwrap_or_default();
    let model = env_or_synced("ORX_BRIEF_MODEL").unwrap_or_default();
    let key = env_or_synced("ORX_BRIEF_API_KEY").unwrap_or_default();
    let effective = resolve_brief_llm_config();
    json!({
        "dedicated": {
            "configured": !base_url.is_empty() && !model.is_empty(),
            "baseUrl": base_url,
            "model": model,
            "hasApiKey": !key.is_empty(),
            "maskedApiKey": (!key.is_empty()).then(|| mask_token(&key)),
        },
        "effective": match effective {
            Some(cfg) => json!({
                "configured": true,
                "origin": cfg.origin,
                "provider": cfg.provider,
                "baseUrl": cfg.base_url,
                "model": cfg.model,
            }),
            None => json!({
                "configured": false,
                "origin": Value::Null,
                "provider": Value::Null,
                "baseUrl": Value::Null,
                "model": Value::Null,
            }),
        }
    })
}

pub(super) async fn discover_llm_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(discover_llm_settings_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("discover-llm task failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetDiscoverLlmReq {
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    clear_api_key: bool,
    #[serde(default)]
    clear_all: bool,
}

pub(super) async fn set_discover_llm_settings(Json(req): Json<SetDiscoverLlmReq>) -> ApiResult {
    tokio::task::spawn_blocking(move || {
        if req.clear_all {
            crate::config::remove_synced_env_var("ORX_BRIEF_BASE_URL")
                .map_err(|e| ApiError::from(anyhow!("failed to clear base URL: {e}")))?;
            crate::config::remove_synced_env_var("ORX_BRIEF_MODEL")
                .map_err(|e| ApiError::from(anyhow!("failed to clear model: {e}")))?;
            crate::config::remove_synced_env_var("ORX_BRIEF_API_KEY")
                .map_err(|e| ApiError::from(anyhow!("failed to clear API key: {e}")))?;
            return Ok(Json(discover_llm_settings_json()));
        }

        let base_url = req.base_url.trim().trim_end_matches('/').to_string();
        let model = req.model.trim().to_string();
        if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
            return Err(bad_request("Base URL 必须以 http:// 或 https:// 开头"));
        }
        if model.is_empty() {
            return Err(bad_request("Model ID 不能为空"));
        }

        let mut pairs: Vec<(&str, String)> =
            vec![("ORX_BRIEF_BASE_URL", base_url), ("ORX_BRIEF_MODEL", model)];
        if req.clear_api_key {
            crate::config::remove_synced_env_var("ORX_BRIEF_API_KEY")
                .map_err(|e| ApiError::from(anyhow!("failed to clear API key: {e}")))?;
        } else if let Some(key) = req
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
        {
            pairs.push(("ORX_BRIEF_API_KEY", key.to_string()));
        }

        let refs: Vec<(&str, &str)> = pairs.iter().map(|(k, v)| (*k, v.as_str())).collect();
        crate::config::write_synced_env_vars(&refs)
            .map_err(|e| ApiError::from(anyhow!("保存论文发现模型配置失败: {e}")))?;
        Ok(Json(discover_llm_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("discover-llm save failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TestDiscoverLlmReq {
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    api_key: Option<String>,
}

pub(super) async fn test_discover_llm_settings(Json(req): Json<TestDiscoverLlmReq>) -> ApiResult {
    let fallback = resolve_brief_llm_config();
    let base_url = req
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/').to_string())
        .or_else(|| fallback.as_ref().map(|c| c.base_url.clone()))
        .ok_or_else(|| bad_request("请先填写 Base URL 与 Model ID，或保存配置后再测试"))?;
    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| fallback.as_ref().map(|c| c.model.clone()))
        .ok_or_else(|| bad_request("请先填写 Model ID"))?;
    let api_key = req
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| env_or_synced("ORX_BRIEF_API_KEY"))
        .or_else(|| fallback.as_ref().map(|c| c.api_key.clone()))
        .unwrap_or_default();

    let supports_temperature = fallback
        .as_ref()
        .filter(|c| c.model == model)
        .map(|c| c.supports_temperature)
        .unwrap_or(true);

    let endpoint = format!("{base_url}/chat/completions");
    let started = std::time::Instant::now();
    let payload = build_chat_completions_payload(
        &model,
        json!([{ "role": "user", "content": "Reply OK" }]),
        false,
        Some(16),
        supports_temperature.then_some(0.0),
    );
    let req_builder = apply_optional_bearer(crate::client::http().post(&endpoint), &api_key)
        .timeout(LLM_FAST_TIMEOUT)
        .json(&payload);

    match req_builder.send().await {
        Ok(res) if res.status().is_success() => {
            let duration_ms = started.elapsed().as_millis() as u64;
            Ok(Json(json!({
                "ok": true,
                "message": "模型连通性验证成功，可用于研究简报、中文速读与图谱语义增强",
                "durationMs": duration_ms,
                "model": model,
                "baseUrl": base_url,
            })))
        }
        Ok(res) => {
            let status = res.status().as_u16();
            let text = res.text().await.unwrap_or_default();
            let snippet: String = text.chars().take(180).collect();
            let duration_ms = started.elapsed().as_millis() as u64;
            Ok(Json(json!({
                "ok": false,
                "message": format!("接口返回 HTTP {status}: {snippet}"),
                "durationMs": duration_ms,
                "model": model,
                "baseUrl": base_url,
            })))
        }
        Err(err) => {
            let duration_ms = started.elapsed().as_millis() as u64;
            Ok(Json(json!({
                "ok": false,
                "message": format!("连接模型服务失败: {err}"),
                "durationMs": duration_ms,
                "model": model,
                "baseUrl": base_url,
            })))
        }
    }
}

fn build_deterministic_fallback_markdown(
    query: &str,
    papers: &[crate::client::LitHit],
    summary: &DeterministicBrief,
    reason: Option<&str>,
) -> String {
    let mut lines = Vec::new();
    lines.push(format!(
        "### 「{query}」检索态势速览（共 {} 篇去重文献）",
        summary.total_papers
    ));
    lines.push(String::new());
    lines.push(format!(
        "- **数据分布**：开放全文（OA）{} 篇 · 附开源代码 {} 篇 · 共引奠基锚点 {} 篇。",
        summary.open_access_count, summary.open_source_count, summary.anchor_count
    ));
    if let Some(top) = &summary.top_cited {
        lines.push(format!(
            "- **高引代表作**：[{}] 《{}》（{}，{} 次引用）",
            top.paper_index,
            top.title,
            top.year.as_deref().unwrap_or("年份未知"),
            top.citations.unwrap_or(0)
        ));
    }
    if let Some(newest) = &summary.newest {
        lines.push(format!(
            "- **最新进展**：[{}] 《{}》（{}）",
            newest.paper_index,
            newest.title,
            newest.year.as_deref().unwrap_or("近期")
        ));
    }
    if !summary.clusters.is_empty() {
        lines.push(String::new());
        lines.push("### 自动主题聚类".to_string());
        for cluster in summary.clusters.iter().take(5) {
            let refs: Vec<String> = papers
                .iter()
                .enumerate()
                .filter(|(idx, p)| {
                    let key = paper_node_key(p, *idx);
                    cluster.representative_keys.contains(&key)
                })
                .map(|(idx, p)| format!("[{}] {}", idx + 1, p.title))
                .collect();
            if refs.is_empty() {
                lines.push(format!("- **{}**（{} 篇）", cluster.label, cluster.count));
            } else {
                lines.push(format!(
                    "- **{}**（{} 篇）：{}",
                    cluster.label,
                    cluster.count,
                    refs.join("；")
                ));
            }
        }
    }
    lines.push(String::new());
    let hint = reason.unwrap_or(
        "当前环境未配置直连模型 Key，已自动生成结构化统计简报；在「设置 → 环境变量」中配置 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 或 `OPENROUTER_API_KEY` 即可启用 AI 深度综述结论。",
    );
    lines.push(format!("> {hint}"));
    lines.join("\n")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DiscoverBriefReq {
    query: String,
    papers: Vec<crate::client::LitHit>,
}

pub(super) async fn discover_brief_stream_api(
    Json(req): Json<DiscoverBriefReq>,
) -> std::result::Result<Sse<impl Stream<Item = std::result::Result<Event, Infallible>>>, ApiError>
{
    let query = req.query.trim().to_string();
    if query.is_empty() {
        return Err(bad_request("query is required"));
    }
    if req.papers.is_empty() {
        return Err(bad_request("papers must not be empty"));
    }

    let (_, summary, _) = build_paper_graph(&req.papers);
    let llm_config = resolve_brief_llm_config();
    let papers = req.papers;

    let (tx, rx) = mpsc::channel::<Event>(64);
    tokio::spawn(async move {
        let cited_papers: Vec<Value> = papers
            .iter()
            .take(12)
            .enumerate()
            .map(|(i, p)| {
                json!({
                    "index": i + 1,
                    "source": p.source,
                    "id": p.id,
                    "title": p.title,
                })
            })
            .collect();

        let meta_payload = json!({
            "configured": llm_config.is_some(),
            "origin": llm_config.as_ref().map(|c| c.origin),
            "provider": llm_config.as_ref().map(|c| c.provider.as_str()),
            "model": llm_config.as_ref().map(|c| c.model.as_str()),
            "summary": summary,
            "citedPapers": cited_papers,
        });
        if tx
            .send(
                Event::default()
                    .event("meta")
                    .data(meta_payload.to_string()),
            )
            .await
            .is_err()
        {
            return;
        }

        let Some(cfg) = llm_config else {
            let fallback = build_deterministic_fallback_markdown(&query, &papers, &summary, None);
            let _ = tx
                .send(
                    Event::default()
                        .event("delta")
                        .data(json!({ "text": fallback }).to_string()),
                )
                .await;
            let _ = tx
                .send(
                    Event::default()
                        .event("done")
                        .data(json!({ "mode": "deterministic" }).to_string()),
                )
                .await;
            return;
        };

        let mut context_lines = Vec::new();
        for (i, p) in papers.iter().take(12).enumerate() {
            let abs_snippet: String = p.abstract_.chars().take(360).collect();
            let tldr_note = p
                .tldr
                .as_deref()
                .map(|t| format!(" | TLDR: {t}"))
                .unwrap_or_default();
            context_lines.push(format!(
                "[{}] Title: {} | Date: {} | Citations: {} | Source: {}{}\nAbstract: {}",
                i + 1,
                p.title,
                p.publication_date.as_deref().unwrap_or("unknown"),
                p.citations.unwrap_or(0),
                p.source,
                tldr_note,
                abs_snippet
            ));
        }

        let cluster_note = summary
            .clusters
            .iter()
            .map(|c| format!("{} ({}篇)", c.label, c.count))
            .collect::<Vec<_>>()
            .join("、");

        let prompt = format!(
            "请基于以下针对关键词「{query}」检索到的真实论文，用中文撰写一份精炼、客观的研究简报。\n\
            检索主题分布：{cluster_note}\n\n\
            严格规则：\n\
            1. 只能依据下方编号论文 [1]..[12] 的事实作答，禁止编造未提供的结论或数字。\n\
            2. 每条核心观点或代表作必须附带内联引用编号（例如 [1]、[2][5]）。\n\
            3. 按以下四个小节输出简洁 Markdown：\n\
               ### 一句话研究现状\n\
               ### 主流技术路线与代表作\n\
               ### 学界共识与现存瓶颈\n\
               ### 推荐阅读路径\n\n\
            论文列表：\n{}",
            context_lines.join("\n\n")
        );

        let client = llm_stream_http();
        let endpoint = format!("{}/chat/completions", cfg.base_url);
        let payload = build_chat_completions_payload(
            &cfg.model,
            json!([
                { "role": "system", "content": "你是一位严谨的科研文献分析专家，擅长从多篇论文摘要中提炼研究脉络与结论，并严格标注 [n] 引用。" },
                { "role": "user", "content": prompt }
            ]),
            true,
            None,
            cfg.supports_temperature.then_some(0.2),
        );
        let req_res = apply_optional_bearer(client.post(&endpoint), &cfg.api_key)
            .json(&payload)
            .send()
            .await;

        let Ok(res) = req_res else {
            send_deterministic_brief_fallback(
                &tx,
                &query,
                &papers,
                &summary,
                "模型接口连接失败，已自动切换为确定性统计简报。",
            )
            .await;
            return;
        };

        if !res.status().is_success() {
            let status = res.status().as_u16();
            send_deterministic_brief_fallback(
                &tx,
                &query,
                &papers,
                &summary,
                &format!("模型接口返回状态 {status}，已自动切换为确定性统计简报。"),
            )
            .await;
            return;
        }

        let mut stream = res.bytes_stream();
        let mut buf = String::new();
        let mut emitted_content = false;
        while let Some(chunk_res) = stream.next().await {
            let Ok(bytes) = chunk_res else {
                break;
            };
            buf.push_str(&String::from_utf8_lossy(&bytes).replace("\r\n", "\n"));
            while let Some(pos) = buf.find('\n') {
                let line = buf[..pos].trim().to_string();
                buf.drain(..=pos);
                if !line.starts_with("data:") {
                    continue;
                }
                let data = line.trim_start_matches("data:").trim();
                if data == "[DONE]" {
                    if !emitted_content {
                        send_deterministic_brief_fallback(
                            &tx,
                            &query,
                            &papers,
                            &summary,
                            "模型未返回有效简报正文，已自动切换为确定性统计简报。",
                        )
                        .await;
                        return;
                    }
                    let _ = tx
                        .send(
                            Event::default()
                                .event("done")
                                .data(json!({ "mode": "llm" }).to_string()),
                        )
                        .await;
                    return;
                }
                if let Ok(parsed) = serde_json::from_str::<Value>(data) {
                    if let Some(content) = parsed["choices"][0]["delta"]["content"].as_str() {
                        if !content.is_empty() {
                            emitted_content = true;
                            if tx
                                .send(
                                    Event::default()
                                        .event("delta")
                                        .data(json!({ "text": content }).to_string()),
                                )
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }
                    }
                }
            }
        }
        if !emitted_content {
            send_deterministic_brief_fallback(
                &tx,
                &query,
                &papers,
                &summary,
                "模型未返回有效简报正文，已自动切换为确定性统计简报。",
            )
            .await;
            return;
        }
        let _ = tx
            .send(
                Event::default()
                    .event("done")
                    .data(json!({ "mode": "llm" }).to_string()),
            )
            .await;
    });

    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|ev| (Ok(ev), rx))
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct QuickSummaryReq {
    title: String,
    #[serde(default)]
    abstract_text: String,
    #[serde(default)]
    tldr: Option<String>,
}

pub(super) async fn quick_summary_api(Json(req): Json<QuickSummaryReq>) -> ApiResult {
    if req.title.trim().is_empty() {
        return Err(bad_request("title is required"));
    }
    let Some(cfg) = resolve_brief_llm_config() else {
        return Ok(Json(json!({
            "configured": false,
            "message": "未检测到可用的模型配置，请前往「系统管理员 → 大模型接入」配置论文发现专用模型。",
        })));
    };

    let endpoint = format!("{}/chat/completions", cfg.base_url);
    let client = crate::client::http();
    let user_content = format!(
        "请阅读以下论文标题与摘要，输出严格的 JSON 对象（不要加 markdown 代码块），包含三个字段：\n\
        - \"zhTldr\": 一句话中文核心贡献（不超过40字）\n\
        - \"zhAbstract\": 中文精简摘要（2-4句，准确概括方法与核心结果）\n\
        - \"tags\": 2到3个简短中文技术标签数组（例如 [\"方法创新\", \"Benchmark\", \"Agent\"]）\n\n\
        Title: {}\nTLDR: {}\nAbstract: {}",
        req.title.trim(),
        req.tldr.as_deref().unwrap_or(""),
        req.abstract_text.chars().take(2000).collect::<String>()
    );

    let payload = build_chat_completions_payload(
        &cfg.model,
        json!([
            { "role": "system", "content": "你是严谨的学术论文速读助手，只返回合法 JSON。" },
            { "role": "user", "content": user_content }
        ]),
        false,
        None,
        cfg.supports_temperature.then_some(0.1),
    );
    let res = apply_optional_bearer(client.post(&endpoint), &cfg.api_key)
        .timeout(LLM_JSON_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .map_err(|e| bad_request(summarize_llm_request_error("模型请求", &e)))?;

    if !res.status().is_success() {
        return Err(bad_request(format!(
            "模型接口返回错误 ({})",
            res.status().as_u16()
        )));
    }
    let body = res
        .json::<Value>()
        .await
        .map_err(|e| bad_request(summarize_llm_parse_error("模型响应", &e)))?;
    let content = body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .trim();
    let cleaned = content
        .strip_prefix("```json")
        .or_else(|| content.strip_prefix("```"))
        .unwrap_or(content)
        .trim()
        .strip_suffix("```")
        .unwrap_or(content)
        .trim();

    if let Ok(parsed) = serde_json::from_str::<Value>(extract_json_object(cleaned)) {
        return Ok(Json(json!({
            "configured": true,
            "zhTldr": parsed["zhTldr"].as_str().unwrap_or(""),
            "zhAbstract": parsed["zhAbstract"].as_str().unwrap_or(""),
            "tags": parsed["tags"].as_array().cloned().unwrap_or_default(),
        })));
    }

    Ok(Json(json!({
        "configured": true,
        "zhTldr": "",
        "zhAbstract": cleaned,
        "tags": [],
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EnrichGraphReq {
    query: String,
    papers: Vec<crate::client::LitHit>,
}

pub(super) async fn enrich_graph_api(Json(req): Json<EnrichGraphReq>) -> ApiResult {
    let Some(cfg) = resolve_brief_llm_config() else {
        return Ok(Json(json!({
            "configured": false,
            "message": "尚未配置论文发现大模型，请前往「系统管理员 → 大模型接入」配置专用模型后启用 AI 语义关系抽取。",
            "nodes": [],
            "edges": [],
        })));
    };
    if req.papers.is_empty() {
        return Ok(Json(json!({
            "configured": true,
            "model": cfg.model,
            "nodes": [],
            "edges": [],
        })));
    }

    let papers_slice: Vec<&crate::client::LitHit> = req.papers.iter().take(12).collect();
    let mut listing = Vec::new();
    for (idx, p) in papers_slice.iter().enumerate() {
        let abs: String = p.abstract_.chars().take(280).collect();
        listing.push(format!("[{}] {} — {}", idx + 1, p.title, abs));
    }
    let prompt = format!(
        "针对研究关键词「{}」，分析以下编号论文 [1]..[{}] 之间的技术演进与方法关系，输出严格 JSON（不含代码块）：\n\
        {{\n\
          \"relations\": [{{\"from\": 1, \"to\": 2, \"kind\": \"improves|compares|extends|contrasts\", \"label\": \"≤8字中文关系\"}}],\n\
          \"methods\": [{{\"paper\": 1, \"name\": \"核心方法或基准名\", \"kind\": \"method|benchmark\"}}]\n\
        }}\n\
        仅输出有明确依据的关系（最多 8 条 relations，最多 10 个 methods）。\n\n{}",
        req.query.trim(),
        papers_slice.len(),
        listing.join("\n")
    );

    let endpoint = format!("{}/chat/completions", cfg.base_url);
    let payload = build_chat_completions_payload(
        &cfg.model,
        json!([
            { "role": "system", "content": "你是严谨的科研知识图谱抽取助手，只返回合法 JSON。" },
            { "role": "user", "content": prompt }
        ]),
        false,
        None,
        cfg.supports_temperature.then_some(0.1),
    );
    let res = apply_optional_bearer(crate::client::http().post(&endpoint), &cfg.api_key)
        .timeout(LLM_HEAVY_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .map_err(|e| bad_request(summarize_llm_request_error("AI 图谱增强请求", &e)))?;

    if !res.status().is_success() {
        return Err(bad_request(format!(
            "AI 图谱增强接口返回错误 ({})",
            res.status().as_u16()
        )));
    }
    let body = res
        .json::<Value>()
        .await
        .map_err(|e| bad_request(summarize_llm_parse_error("图谱增强响应", &e)))?;
    let content = body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .trim();
    let cleaned = content
        .strip_prefix("```json")
        .or_else(|| content.strip_prefix("```"))
        .unwrap_or(content)
        .trim()
        .strip_suffix("```")
        .unwrap_or(content)
        .trim();

    let parsed = serde_json::from_str::<Value>(cleaned).unwrap_or_else(|_| json!({}));
    let mut new_nodes: Vec<GraphNode> = Vec::new();
    let mut new_edges: Vec<GraphEdge> = Vec::new();

    if let Some(relations) = parsed["relations"].as_array() {
        for (idx, rel) in relations.iter().take(10).enumerate() {
            let from_1 = rel["from"].as_u64().unwrap_or(0) as usize;
            let to_1 = rel["to"].as_u64().unwrap_or(0) as usize;
            if from_1 == 0
                || to_1 == 0
                || from_1 > papers_slice.len()
                || to_1 > papers_slice.len()
                || from_1 == to_1
            {
                continue;
            }
            let kind = match rel["kind"].as_str().unwrap_or("compares") {
                "improves" | "compares" | "extends" | "contrasts" => {
                    rel["kind"].as_str().unwrap_or("compares")
                }
                _ => "compares",
            };
            let label = rel["label"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("方法关联")
                .to_string();
            let src_key = paper_node_key(papers_slice[from_1 - 1], from_1 - 1);
            let dst_key = paper_node_key(papers_slice[to_1 - 1], to_1 - 1);
            new_edges.push(GraphEdge {
                id: format!("ai-rel-{idx}-{from_1}-{to_1}"),
                source: src_key,
                target: dst_key,
                kind: kind.to_string(),
                weight: 2,
                label: Some(label),
            });
        }
    }

    let mut method_map: HashMap<String, (String, String, Vec<usize>)> = HashMap::new();
    if let Some(methods) = parsed["methods"].as_array() {
        for item in methods.iter().take(12) {
            let paper_1 = item["paper"].as_u64().unwrap_or(0) as usize;
            let Some(name) = item["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if paper_1 == 0 || paper_1 > papers_slice.len() {
                continue;
            }
            let kind = if item["kind"].as_str() == Some("benchmark") {
                "benchmark"
            } else {
                "method"
            };
            let norm = name.to_ascii_lowercase();
            let entry = method_map
                .entry(norm)
                .or_insert_with(|| (name.to_string(), kind.to_string(), Vec::new()));
            if !entry.2.contains(&(paper_1 - 1)) {
                entry.2.push(paper_1 - 1);
            }
        }
    }
    for (norm, (name, art_kind, paper_idxs)) in method_map {
        let key = format!("ai-{art_kind}:{norm}");
        new_nodes.push(GraphNode {
            key: key.clone(),
            paper_index: None,
            source: "openalex".to_string(),
            id: name.clone(),
            title: name,
            year: None,
            citations: None,
            votes: None,
            cluster_id: "artifact".to_string(),
            cluster_label: if art_kind == "benchmark" {
                "评测基准".to_string()
            } else {
                "核心方法".to_string()
            },
            kind: "artifact".to_string(),
            has_code: false,
            has_oa: false,
            artifact_type: Some(art_kind.clone()),
            count: Some(paper_idxs.len()),
            url: None,
            authors: Vec::new(),
            venue: None,
            oa_url: None,
            github_repo: None,
            tldr: None,
            abstract_text: String::new(),
        });
        for p_idx in paper_idxs {
            let paper_key = paper_node_key(papers_slice[p_idx], p_idx);
            new_edges.push(GraphEdge {
                id: format!("ai-art-{p_idx}-{norm}"),
                source: paper_key,
                target: key.clone(),
                kind: if art_kind == "benchmark" {
                    "evaluates_on".to_string()
                } else {
                    "implements".to_string()
                },
                weight: 1,
                label: Some(if art_kind == "benchmark" {
                    "评测".to_string()
                } else {
                    "方法".to_string()
                }),
            });
        }
    }

    Ok(Json(json!({
        "configured": true,
        "model": cfg.model,
        "nodes": new_nodes,
        "edges": new_edges,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ComparePapersReq {
    #[serde(default)]
    query: Option<String>,
    papers: Vec<crate::client::LitHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompareRow {
    pub paper_index: usize,
    pub title: String,
    pub core_problem: String,
    pub architecture: String,
    pub benchmarks: String,
    pub gains: String,
    pub limitations: String,
}

fn escape_md_cell(s: &str) -> String {
    s.replace('|', "\\|").replace('\n', " ").trim().to_string()
}

pub(super) fn build_compare_markdown(rows: &[CompareRow], synthesis: &str) -> String {
    let mut lines = vec![
        "| # | 论文 | 核心问题 | 架构与方法 | 评测基准 | 效果与成本增益 | 局限性 |".to_string(),
        "| --- | --- | --- | --- | --- | --- | --- |".to_string(),
    ];
    for r in rows {
        lines.push(format!(
            "| [{}] | {} | {} | {} | {} | {} | {} |",
            r.paper_index + 1,
            escape_md_cell(&r.title),
            escape_md_cell(&r.core_problem),
            escape_md_cell(&r.architecture),
            escape_md_cell(&r.benchmarks),
            escape_md_cell(&r.gains),
            escape_md_cell(&r.limitations),
        ));
    }
    if !synthesis.trim().is_empty() {
        lines.push(String::new());
        lines.push("### 综合结论与选型建议".to_string());
        lines.push(synthesis.trim().to_string());
    }
    lines.join("\n")
}

fn deterministic_compare_rows(papers: &[crate::client::LitHit]) -> Vec<CompareRow> {
    papers
        .iter()
        .enumerate()
        .map(|(idx, p)| {
            let benches = extract_benchmarks_for_paper(&p.title, &p.abstract_);
            let snippet: String = p
                .tldr
                .as_deref()
                .unwrap_or(&p.abstract_)
                .chars()
                .take(110)
                .collect();
            CompareRow {
                paper_index: idx,
                title: p.title.clone(),
                core_problem: if snippet.is_empty() {
                    "暂无摘要".to_string()
                } else {
                    format!("{snippet}…")
                },
                architecture: p
                    .topics
                    .iter()
                    .take(2)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" / "),
                benchmarks: if benches.is_empty() {
                    "未显式提及".to_string()
                } else {
                    benches.join(", ")
                },
                gains: match (p.citations, p.github_repo.is_some()) {
                    (Some(c), true) => format!("引用 {c} · 开源实现"),
                    (Some(c), false) => format!("引用 {c}"),
                    (None, true) => "提供开源实现".to_string(),
                    (None, false) => "预印本/待补充".to_string(),
                },
                limitations: "需进一步精读全文核实实验细节".to_string(),
            }
        })
        .collect()
}

pub(super) async fn compare_papers_api(Json(req): Json<ComparePapersReq>) -> ApiResult {
    let papers: Vec<crate::client::LitHit> = req.papers.into_iter().take(6).collect();
    if papers.is_empty() {
        return Err(bad_request("请至少选择 1 篇论文进行对比"));
    }

    let fallback_rows = deterministic_compare_rows(&papers);
    let Some(cfg) = resolve_brief_llm_config() else {
        let md = build_compare_markdown(
            &fallback_rows,
            "尚未接入大模型，当前展示基于论文元数据的基础对照表。",
        );
        return Ok(Json(json!({
            "configured": false,
            "message": "尚未配置论文发现大模型，请前往「系统管理员 → 大模型接入」配置后获取 AI 深度横向对比分析。",
            "rows": fallback_rows,
            "synthesis": "",
            "markdown": md,
        })));
    };

    let mut listing = Vec::with_capacity(papers.len());
    for (idx, p) in papers.iter().enumerate() {
        let abs: String = p
            .tldr
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&p.abstract_)
            .chars()
            .take(500)
            .collect();
        listing.push(format!(
            "[{}] 《{}》 ({}, source={}, code={}, oa={})\n摘要：{}",
            idx + 1,
            p.title,
            p.publication_date.as_deref().unwrap_or("未知日期"),
            p.source,
            p.github_repo.as_deref().unwrap_or("无"),
            p.oa_url.as_deref().unwrap_or("无"),
            abs
        ));
    }
    let query_hint = req
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("多篇候选文献");

    let prompt = format!(
        "围绕研究方向「{query_hint}」，请对以下 [1]..[{}] 篇论文进行横向对比，严格输出 JSON（不要代码块）：\n\
        {{\n\
          \"rows\": [\n\
            {{\n\
              \"paperIndex\": 0,\n\
              \"title\": \"简短论文标题\",\n\
              \"coreProblem\": \"核心痛点/问题（≤35字）\",\n\
              \"architecture\": \"核心架构与方法设计（≤45字）\",\n\
              \"benchmarks\": \"评测基准/数据集（≤30字）\",\n\
              \"gains\": \"效果与成本增益（≤35字）\",\n\
              \"limitations\": \"主要局限或适用边界（≤35字）\"\n\
            }}\n\
          ],\n\
          \"synthesis\": \"100字以内中文综合对比结论与优先精读建议（引用 [1] 等编号）\"\n\
        }}\n\
        注意 paperIndex 为 0-based 整数且覆盖全部候选论文。\n\n{}",
        papers.len(),
        listing.join("\n\n")
    );

    let endpoint = format!("{}/chat/completions", cfg.base_url);
    let payload = build_chat_completions_payload(
        &cfg.model,
        json!([
            { "role": "system", "content": "你是严谨的科研文献横向评测助手，只输出合法 JSON。" },
            { "role": "user", "content": prompt }
        ]),
        false,
        None,
        cfg.supports_temperature.then_some(0.15),
    );

    let res = apply_optional_bearer(crate::client::http().post(&endpoint), &cfg.api_key)
        .timeout(LLM_HEAVY_TIMEOUT)
        .json(&payload)
        .send()
        .await
        .map_err(|e| bad_request(summarize_llm_request_error("AI 横向对比请求", &e)))?;

    if !res.status().is_success() {
        return Err(bad_request(format!(
            "AI 横向对比接口返回错误 ({})",
            res.status().as_u16()
        )));
    }
    let body: Value = res
        .json()
        .await
        .map_err(|e| bad_request(summarize_llm_parse_error("对比响应", &e)))?;
    let content = body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("");
    let parsed: Value =
        serde_json::from_str(strip_json_fence(content)).unwrap_or_else(|_| json!({}));

    let mut rows = Vec::new();
    if let Some(arr) = parsed["rows"].as_array() {
        for (pos, item) in arr.iter().take(papers.len()).enumerate() {
            let idx = item["paperIndex"]
                .as_u64()
                .map(|n| n as usize)
                .filter(|&n| n < papers.len())
                .unwrap_or(pos);
            let paper = &papers[idx];
            rows.push(CompareRow {
                paper_index: idx,
                title: item["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&paper.title)
                    .to_string(),
                core_problem: item["coreProblem"].as_str().unwrap_or("—").to_string(),
                architecture: item["architecture"].as_str().unwrap_or("—").to_string(),
                benchmarks: item["benchmarks"].as_str().unwrap_or("—").to_string(),
                gains: item["gains"].as_str().unwrap_or("—").to_string(),
                limitations: item["limitations"].as_str().unwrap_or("—").to_string(),
            });
        }
    }
    if rows.is_empty() {
        rows = fallback_rows;
    }
    let synthesis = parsed["synthesis"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    let markdown = build_compare_markdown(&rows, &synthesis);

    Ok(Json(json!({
        "configured": true,
        "model": cfg.model,
        "rows": rows,
        "synthesis": synthesis,
        "markdown": markdown,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DiscoverHistoryOwnerQuery {
    pub owner: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DiscoverHistoryItemQuery {
    pub owner: Option<String>,
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SaveDiscoverHistoryBody {
    pub owner_key: Option<String>,
    pub meta: crate::store::discover_history::DiscoverHistoryMeta,
    pub snapshot: Value,
}

pub(super) async fn list_discover_history_api(
    Query(q): Query<DiscoverHistoryOwnerQuery>,
) -> ApiResult {
    let items = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let owner = crate::store::discover_history::normalize_owner_key(q.owner.as_deref());
        store.list_discover_history(&owner)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(Json(json!({ "items": items })))
}

pub(super) async fn save_discover_history_api(
    Json(body): Json<SaveDiscoverHistoryBody>,
) -> ApiResult {
    let items = tokio::task::spawn_blocking(move || {
        let snapshot_json = serde_json::to_string(&body.snapshot)?;
        let owner_key =
            crate::store::discover_history::normalize_owner_key(body.owner_key.as_deref());
        let input = crate::store::discover_history::UpsertDiscoverHistoryInput {
            owner_key,
            id: body.meta.id,
            query: body.meta.query,
            scope: body.meta.scope,
            source: body.meta.source,
            updated_at: body.meta.updated_at,
            paper_count: body.meta.paper_count,
            core_paper_count: body.meta.core_paper_count,
            has_graph: body.meta.has_graph,
            has_brief: body.meta.has_brief,
            cluster_labels: body.meta.cluster_labels,
            snapshot_json,
        };
        let store = Store::open()?;
        store.upsert_discover_history(&input)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(Json(json!({ "items": items })))
}

pub(super) async fn get_discover_history_item_api(
    Query(q): Query<DiscoverHistoryItemQuery>,
) -> ApiResult {
    let raw_snapshot = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let owner = crate::store::discover_history::normalize_owner_key(q.owner.as_deref());
        store.get_discover_history_snapshot(&owner, &q.id)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    let Some(raw) = raw_snapshot else {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "Discover history snapshot not found".into(),
        ));
    };
    let snapshot: Value = serde_json::from_str(&raw)
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!({ "snapshot": snapshot })))
}

pub(super) async fn delete_discover_history_item_api(
    Query(q): Query<DiscoverHistoryItemQuery>,
) -> ApiResult {
    let items = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let owner = crate::store::discover_history::normalize_owner_key(q.owner.as_deref());
        store.delete_discover_history(&owner, &q.id)?;
        store.list_discover_history(&owner)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(Json(json!({ "items": items })))
}

pub(super) async fn clear_discover_history_api(
    Query(q): Query<DiscoverHistoryOwnerQuery>,
) -> ApiResult {
    tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let owner = crate::store::discover_history::normalize_owner_key(q.owner.as_deref());
        store.clear_discover_history(&owner)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::build_paper_graph;
    use crate::client::LitHit;

    fn sample_hit(source: &str, id: &str, title: &str) -> LitHit {
        LitHit {
            source: source.to_string(),
            id: id.to_string(),
            title: title.to_string(),
            abstract_: String::new(),
            publication_date: Some("2025-01-10".to_string()),
            votes: None,
            citations: Some(10),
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

    #[test]
    fn builds_cites_cocited_author_edges_clusters_and_anchors() {
        let mut p1 = sample_hit("openalex", "W1", "Agent Harness Cost Analysis on SWE-bench");
        p1.openalex_id = Some("W1".into());
        p1.topics = vec!["Agent Evaluation".into()];
        p1.authors = vec!["Alice Chen".into()];
        p1.citations = Some(120);
        p1.references = vec!["W900".into(), "W901".into(), "W902".into()];

        let mut p2 = sample_hit(
            "openalex",
            "W2",
            "Self-Improving Agent Harness on SWE-bench",
        );
        p2.openalex_id = Some("W2".into());
        p2.topics = vec!["Agent Evaluation".into()];
        p2.authors = vec!["Alice Chen".into(), "Bob Li".into()];
        p2.github_repo = Some("https://github.com/org/harness-eval".into());
        p2.oa_url = Some("https://arxiv.org/pdf/2501.00002".into());
        p2.references = vec!["W1".into(), "W900".into(), "W901".into()];

        let (graph, summary, anchors) = build_paper_graph(&[p1, p2]);
        assert!(graph
            .nodes
            .iter()
            .any(|n| n.kind == "paper" && n.id == "W1"));
        assert!(graph
            .nodes
            .iter()
            .any(|n| n.kind == "topic" && n.title == "Agent Evaluation"));
        assert!(graph.nodes.iter().any(|n| n.kind == "artifact"
            && n.artifact_type.as_deref() == Some("repo")
            && n.title == "org/harness-eval"));
        assert!(graph.nodes.iter().any(|n| n.kind == "artifact"
            && n.artifact_type.as_deref() == Some("benchmark")
            && n.title == "SWE-bench"));
        assert!(graph
            .nodes
            .iter()
            .any(|n| n.kind == "author" && n.title == "Alice Chen" && n.count == Some(2)));

        assert!(graph
            .edges
            .iter()
            .any(|e| e.kind == "cites" && e.source.contains("W2") && e.target.contains("W1")));
        assert!(graph.edges.iter().any(|e| e.kind == "co_cited"));
        assert!(graph.edges.iter().any(|e| e.kind == "shared_author"));
        assert!(graph.edges.iter().any(|e| e.kind == "belongs_to"));
        assert!(graph.edges.iter().any(|e| e.kind == "implements"));
        assert!(graph.edges.iter().any(|e| e.kind == "evaluates_on"));
        assert!(graph.edges.iter().any(|e| e.kind == "authored"));

        assert_eq!(summary.total_papers, 2);
        assert_eq!(summary.open_source_count, 1);
        assert_eq!(summary.open_access_count, 1);
        assert_eq!(summary.anchor_count, 2);
        assert_eq!(anchors[0].0, "W900");
        assert_eq!(anchors[1].0, "W901");
        assert_eq!(graph.clusters[0].label, "Agent Evaluation");
        assert_eq!(graph.clusters[0].count, 2);
    }

    #[test]
    fn parses_opencode_llm_config_and_skips_non_openai_providers() {
        let cfg = serde_json::json!({
            "model": "anthropic/claude-sonnet",
            "provider": {
                "anthropic": {
                    "npm": "@ai-sdk/anthropic",
                    "options": { "baseURL": "https://api.anthropic.com", "apiKey": "sk-ant" },
                    "models": { "claude-sonnet": {} }
                },
                "deepseek": {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": { "baseURL": "https://api.deepseek.com/v1/", "apiKey": "sk-ds" },
                    "models": { "deepseek-chat": {} }
                }
            }
        });
        let resolved = super::parse_opencode_llm_config(&cfg)
            .expect("should fall back to openai-compatible provider");
        assert_eq!(resolved.origin, "opencode");
        assert_eq!(resolved.provider, "deepseek");
        assert_eq!(resolved.base_url, "https://api.deepseek.com/v1");
        assert_eq!(resolved.api_key, "sk-ds");
        assert_eq!(resolved.model, "deepseek-chat");
        assert!(resolved.supports_temperature);
    }

    #[test]
    fn parses_opencode_llm_config_disables_temperature_when_model_forbids_it() {
        let cfg = serde_json::json!({
            "model": "moonshotai-cn/kimi-k3",
            "provider": {
                "moonshotai-cn": {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": {
                        "baseURL": "http://host.docker.internal:20281/api/platform/model-gateway/v1",
                        "apiKey": "tok-123"
                    },
                    "models": {
                        "kimi-k3": {
                            "temperature": false
                        }
                    }
                }
            }
        });
        let resolved = super::parse_opencode_llm_config(&cfg).expect("should resolve");
        assert_eq!(resolved.model, "kimi-k3");
        assert!(!resolved.supports_temperature);

        let payload = super::build_chat_completions_payload(
            &resolved.model,
            serde_json::json!([{ "role": "user", "content": "hi" }]),
            true,
            None,
            resolved.supports_temperature.then_some(0.2),
        );
        assert!(payload.get("temperature").is_none());
        assert_eq!(payload.get("stream"), Some(&serde_json::json!(true)));
    }

    #[test]
    fn infers_fallback_clusters_when_topics_absent() {
        let p1 = sample_hit(
            "alphaxiv",
            "2601.01",
            "Embodied Robotics Navigation with Agents",
        );
        let p2 = sample_hit(
            "huggingface",
            "2601.02",
            "Embodied Robotics Manipulation Benchmark",
        );
        let p3 = sample_hit("core", "300", "Unrelated Chemistry Note");

        let (graph, summary, _) = build_paper_graph(&[p1, p2, p3]);
        assert_eq!(summary.total_papers, 3);
        assert!(graph
            .clusters
            .iter()
            .any(|c| c.label == "Embodied" || c.label == "Robotics"));
    }

    #[test]
    fn parses_llm_cluster_assignments_and_builds_compare_markdown() {
        let raw = r#"```json
        {"clusters": [
          {"label": "编码评测与成本", "papers": [1, 3]},
          {"label": "自进化架构", "papers": [2]}
        ]}
        ```"#;
        let parsed = super::parse_llm_cluster_assignments(raw, 4).expect("should parse");
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0], ("编码评测与成本".to_string(), vec![0, 2]));
        assert_eq!(parsed[1], ("自进化架构".to_string(), vec![1]));
        assert_eq!(parsed[2], ("其他方向".to_string(), vec![3]));

        let md = super::build_compare_markdown(
            &[super::CompareRow {
                paper_index: 0,
                title: "HarnessTax".into(),
                core_problem: "Token 成本高".into(),
                architecture: "预算裁剪".into(),
                benchmarks: "SWE-bench".into(),
                gains: "-35% tokens".into(),
                limitations: "仅测 Python".into(),
            }],
            "建议优先精读 [1]。",
        );
        assert!(md.contains("| [1] | HarnessTax |"));
        assert!(md.contains("建议优先精读 [1]。"));
    }

    #[test]
    fn extracts_prose_wrapped_json_and_normalizes_plural_topics() {
        let wrapped = "下面是聚类结果：\n```json\n{\"clusters\": [{\"label\": \"Agent 架构\", \"papers\": [1, 2]}]}\n```\n请查收。";
        let parsed = super::parse_llm_cluster_assignments(wrapped, 2).expect("should parse");
        assert_eq!(parsed, vec![("Agent 架构".to_string(), vec![0, 1])]);

        let p1 = sample_hit("alphaxiv", "1", "Self-Improving Agents for Coding");
        let p2 = sample_hit("huggingface", "2", "Multi-Step Agent Memory");
        let p3 = sample_hit("core", "3", "Unrelated Hardware Study");
        let (_, summary, _) = super::build_paper_graph_with_query(&[p1, p2, p3], Some("harness"));
        let labels: Vec<&str> = summary.clusters.iter().map(|c| c.label.as_str()).collect();
        assert!(labels.contains(&"Agent"));
        assert!(!labels.contains(&"Agents"));
    }

    #[test]
    fn rewrites_docker_host_url_only_on_exact_host_boundary() {
        assert_eq!(
            super::rewrite_docker_host_url(
                "http://host.docker.internal:20281/api/platform/model-gateway/v1"
            )
            .as_deref(),
            Some("http://127.0.0.1:20281/api/platform/model-gateway/v1")
        );
        assert_eq!(
            super::rewrite_docker_host_url("https://host.docker.internal/v1").as_deref(),
            Some("https://127.0.0.1/v1")
        );
        assert_eq!(
            super::rewrite_docker_host_url("https://host.docker.internal.example.com/v1"),
            None
        );
        assert_eq!(
            super::rewrite_docker_host_url("https://api.openai.com/v1"),
            None
        );
    }
}
