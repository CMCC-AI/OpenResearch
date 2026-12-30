//! Pure paper knowledge-graph construction, topic clustering fallback, and
//! deterministic briefing extracted from `src/commands/up/paper_intel.rs`.
//!
//! Zero dependency on `axum`, `tokio`, `reqwest`, or `Store`.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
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
pub struct GraphEdge {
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
pub struct TopicCluster {
    pub id: String,
    pub label: String,
    pub count: usize,
    pub representative_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorHighlight {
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
pub struct DeterministicBrief {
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
pub struct BriefHighlight {
    pub paper_index: usize,
    pub title: String,
    pub citations: Option<i64>,
    pub year: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperGraph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub clusters: Vec<TopicCluster>,
}

pub fn paper_node_key(hit: &crate::LitHit, idx: usize) -> String {
    format!("{}:{}:{}", hit.source, hit.id, idx)
}

pub fn extract_year(date: Option<&str>) -> Option<String> {
    let raw = date?.trim();
    let y = raw.get(..4)?;
    y.bytes().all(|b| b.is_ascii_digit()).then(|| y.to_string())
}

pub fn is_stopword(word: &str) -> bool {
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

pub fn capitalize_word(w: &str) -> String {
    let mut chars = w.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

pub fn normalize_topic_token(word: &str) -> String {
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

pub fn infer_fallback_topics(
    papers: &[crate::LitHit],
    query: Option<&str>,
    is_zh: bool,
) -> Vec<String> {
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
                None => (if is_zh {
                    "综合研究"
                } else {
                    "General Research"
                })
                .to_string(),
            }
        })
        .collect()
}

pub fn slugify_cluster(label: &str) -> String {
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

pub fn build_paper_graph(
    papers: &[crate::LitHit],
) -> (PaperGraph, DeterministicBrief, Vec<(String, Vec<usize>)>) {
    build_paper_graph_with_query(papers, None)
}

pub fn extract_benchmarks_for_paper(title: &str, abstract_text: &str) -> Vec<String> {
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

pub fn clean_github_repo_label(url: &str) -> String {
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

pub fn build_paper_graph_with_query(
    papers: &[crate::LitHit],
    query: Option<&str>,
) -> (PaperGraph, DeterministicBrief, Vec<(String, Vec<usize>)>) {
    build_paper_graph_with_locale(papers, query, "zh-CN")
}

pub fn build_paper_graph_with_locale(
    papers: &[crate::LitHit],
    query: Option<&str>,
    locale: &str,
) -> (PaperGraph, DeterministicBrief, Vec<(String, Vec<usize>)>) {
    let is_zh = locale.trim().to_ascii_lowercase().starts_with("zh");
    let general_label = if is_zh {
        "综合研究"
    } else {
        "General Research"
    };
    let other_label = if is_zh {
        "其他方向"
    } else {
        "Other Topics"
    };
    let fallback_topics = infer_fallback_topics(papers, query, is_zh);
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
        if label != general_label {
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
                other_label.to_string()
            }
        })
        .collect();

    let mut nodes: Vec<GraphNode> = Vec::with_capacity(papers.len());
    let mut oa_id_to_idx: HashMap<String, usize> = HashMap::new();
    let mut cluster_members: HashMap<String, Vec<usize>> = HashMap::new();

    for (idx, paper) in papers.iter().enumerate() {
        let label = assigned_labels[idx].clone();
        let cluster_id = if label == other_label {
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
            let id = if label == other_label {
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
                        label: Some((if is_zh { "引用" } else { "Cites" }).to_string()),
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
                        label: Some((if is_zh { "同作者" } else { "Co-author" }).to_string()),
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
                label: Some(if is_zh {
                    format!("共引 {shared}")
                } else {
                    format!("Co-cited {shared}")
                }),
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
                        label: Some((if is_zh { "同主题" } else { "Same Topic" }).to_string()),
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
            cluster_label: (if is_zh {
                "检索主题"
            } else {
                "Search Topic"
            })
            .to_string(),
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
                label: Some((if is_zh { "子方向" } else { "Subtopic" }).to_string()),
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
            cluster_label: (if is_zh { "开源代码" } else { "Open Source" }).to_string(),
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
                label: Some((if is_zh { "开源" } else { "Code" }).to_string()),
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
            cluster_label: (if is_zh { "评测基准" } else { "Benchmark" }).to_string(),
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
                label: Some((if is_zh { "评测" } else { "Eval" }).to_string()),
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
            cluster_label: (if is_zh { "核心作者" } else { "Key Author" }).to_string(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LitHit;

    fn sample_hit(id: &str, title: &str, year: &str, author: &str) -> LitHit {
        serde_json::from_value(serde_json::json!({
            "source": "openalex",
            "id": id,
            "title": title,
            "abstract": "A study of CRISPR base editing efficiency in primary cells.",
            "authors": [author],
            "publicationDate": format!("{year}-01-01"),
            "venue": "Nature",
            "citations": 42,
            "doi": format!("10.1000/{id}"),
        }))
        .expect("sample LitHit")
    }

    #[test]
    fn build_paper_graph_creates_deterministic_nodes_clusters_and_edges() {
        let papers = vec![
            sample_hit("p1", "CRISPR Base Editing Survey", "2024", "Alice Smith"),
            sample_hit(
                "p2",
                "Prime Editing in Primary Cells",
                "2025",
                "Alice Smith",
            ),
        ];
        let (graph, summary, _anchors) =
            build_paper_graph_with_query(&papers, Some("crispr editing"));
        assert!(graph.nodes.len() >= 2);
        assert!(!graph.clusters.is_empty());
        assert!(!summary.clusters.is_empty());
        assert!(graph.edges.iter().any(|e| e.kind == "authored"));
    }

    #[test]
    fn build_paper_graph_with_locale_localizes_labels_without_changing_cluster_ids() {
        let papers = vec![
            sample_hit("p1", "CRISPR Base Editing Survey", "2024", "Alice Smith"),
            sample_hit(
                "p2",
                "Prime Editing in Primary Cells",
                "2025",
                "Alice Smith",
            ),
        ];
        let (zh_graph, _, _) =
            build_paper_graph_with_locale(&papers, Some("crispr editing"), "zh-CN");
        let (en_graph, _, _) = build_paper_graph_with_locale(&papers, Some("crispr editing"), "en");

        let zh_ids: Vec<&str> = zh_graph.clusters.iter().map(|c| c.id.as_str()).collect();
        let en_ids: Vec<&str> = en_graph.clusters.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(zh_ids, en_ids);

        assert!(en_graph
            .nodes
            .iter()
            .filter(|n| n.kind == "author")
            .all(|n| n.cluster_label == "Key Author"));
        assert!(en_graph
            .edges
            .iter()
            .filter(|e| e.kind == "shared_author")
            .all(|e| e.label.as_deref() == Some("Co-author")));
        if let Some(root) = en_graph.nodes.iter().find(|n| n.key == "query:root") {
            assert_eq!(root.cluster_label, "Search Topic");
        }
        assert!(en_graph
            .edges
            .iter()
            .filter(|e| e.id.starts_with("root-topic-"))
            .all(|e| e.label.as_deref() == Some("Subtopic")));
        let has_cjk = |s: &str| s.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
        for n in &en_graph.nodes {
            assert!(
                !has_cjk(&n.cluster_label),
                "unexpected CJK in node cluster_label: {}",
                n.cluster_label
            );
        }
        for e in &en_graph.edges {
            if let Some(label) = &e.label {
                assert!(!has_cjk(label), "unexpected CJK in edge label: {}", label);
            }
        }
    }
}
