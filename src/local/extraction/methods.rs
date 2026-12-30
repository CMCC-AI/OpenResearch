//! Focused method retrieval. Keep the object of sampling and the action together,
//! without mixing two columns from a PDF or treating a literature review as a study.
use super::{
    is_bibliography_like, keywords_for, normalize_for_verify, ChunkRef, ColumnDef, PageLines,
};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Kind {
    Sampling,
    Detection,
}
pub(super) fn kind(c: &ColumnDef) -> Option<Kind> {
    if c.key.contains("sampling_method")
        || c.label.contains("采样方法")
        || c.label.contains("采集方法")
    {
        Some(Kind::Sampling)
    } else if c.key.contains("detection_technique")
        || c.label.contains("检测技术")
        || c.label.contains("鉴定方法")
    {
        Some(Kind::Detection)
    } else {
        None
    }
}

pub(super) fn instruction(k: Kind) -> &'static str {
    match k{
        Kind::Sampling=>"只取目标样本最初采集时实际使用的主要器具名称。取网具、采水器或泵的最短完整名称；保留网具类型，尺寸可另写。不要把测流仪、容器、实验室筛分过滤等后处理工具当作采样器。不同介质必须区分，水样不填底泥采样器。",
        Kind::Detection=>"只取作者实际用于样本鉴定的主要仪器或技术，优先照抄技术缩写（保留连字符），其次取显微镜名称；不拼接品牌、型号、前处理和参数。"
    }
}

fn contains_any(s: &str, terms: &[&str]) -> bool {
    terms.iter().any(|term| s.contains(term))
}

fn action(s: &str) -> bool {
    contains_any(
        s,
        &[
            "collected",
            "were sampled",
            "we sampled",
            "using a ",
            "using an ",
            "sampling with",
            "we used",
            "was used",
            "were used",
            "we performed",
            "analyzed by",
            "analysed by",
            "were identified",
            "were examined",
            "was employed",
            "were analyzed",
            "were analysed",
            "本研究采用",
            "本研究使用",
            "采集了",
            "我们使用",
            "мы использовали",
            "были отобраны",
        ],
    )
}

pub(super) fn chunks(pages: &[PageLines], col: &ColumnDef, k: Kind, query: &str) -> Vec<ChunkRef> {
    let water = contains_any(query, &["地表水", "水样", "surface water"])
        && !contains_any(query, &["沉积物", "底泥", "sediment"]);
    // Filter each line before creating the neighboring context. Otherwise a
    // rejected sediment sampler can leak back through an adjacent water line.
    let relevant = |text: &str| {
        let norm = text.to_lowercase();
        if contains_any(
            &norm,
            &[
                "is necessary to develop",
                "should be used",
                "regulation recommends",
                "recommended for",
                "建议采用",
                "建议使用",
            ],
        ) {
            return false;
        }
        !(water
            && k == Kind::Sampling
            && contains_any(
                &norm,
                &["sediment", "soil ", "bottom grab", "底泥", "沉积物"],
            )
            && !contains_any(&norm, &["water", "水样"]))
    };
    let keywords = keywords_for(&format!("{} {}", col.label, col.desc));
    let signals: &[&str] = match k {
        Kind::Sampling => &[
            " net", "trawl", "sampler", "pump", "bottle", "mesh", "sampling", "采样", "采水",
            "采集",
        ],
        Kind::Detection => &[
            "spectro",
            "microscop",
            "ftir",
            "ft-ir",
            "raman",
            "chromatograph",
            "py-gc",
            "光谱",
            "鉴定",
            "显微镜",
        ],
    };
    let mut candidates = Vec::new();
    for pg in pages {
        for (i, line) in pg.lines.iter().enumerate() {
            let cells = super::measurement::cells(line);
            for (index, cell) in cells.iter().enumerate() {
                let norm = normalize_for_verify(cell);
                let direct = contains_any(&norm, signals);
                if !direct && !keywords.iter().any(|kw| norm.contains(kw)) {
                    continue;
                }
                if !relevant(cell) || is_bibliography_like(cell, &norm) {
                    continue;
                }
                let start = i.saturating_sub(2);
                let end = (i + 2).min(pg.lines.len() - 1);
                let context = pg.lines[start..=end]
                    .iter()
                    .filter_map(|l| {
                        let parts = super::measurement::cells(l);
                        (parts.len() == cells.len() && relevant(parts[index])).then(|| parts[index])
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                let lower = context.to_lowercase();
                if !action(&lower) {
                    continue;
                }
                let mut score = 3 * i32::from(direct)
                    + 4 * i32::from(action(&lower))
                    + 2 * i32::from(action(&norm));
                if water
                    && contains_any(
                        &lower,
                        &["surface water", "water samples", "水样", "地表水"],
                    )
                {
                    score += 4
                }
                if k == Kind::Sampling
                    && contains_any(&norm, &[" net", "trawl", "using a", "using an", "采水器"])
                {
                    score += 4
                }
                if k == Kind::Detection
                    && contains_any(&norm, &["spectro", "ftir", "ft-ir", "raman", "光谱"])
                {
                    score += 4
                }
                candidates.push((
                    score,
                    ChunkRef {
                        page: pg.page,
                        start_line: start as i64 + 1,
                        end_line: end as i64 + 1,
                        text: context.chars().take(1400).collect(),
                    },
                ));
            }
        }
    }
    candidates.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    let mut seen = std::collections::HashSet::new();
    candidates
        .into_iter()
        .map(|(_, c)| c)
        .filter(|c| seen.insert(c.text.clone()))
        .take(14)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn method_evidence_respects_medium_and_observation() {
        let col = ColumnDef {
            key: "sampling_method".into(),
            label: "采样方法".into(),
            desc: String::new(),
        };
        let page = PageLines {
            page: 3,
            lines: vec![
                "other text      Surface water samples were collected using a net.".into(),
                "more text       Sediment samples were collected with a grab sampler.".into(),
            ],
        };
        let found = chunks(&[page], &col, Kind::Sampling, "地表水");
        assert_eq!(found.len(), 1);
        assert!(!found[0].text.contains("other text"));
        assert!(!found[0].text.contains("grab sampler"));
        let review = PageLines {
            page: 1,
            lines: vec!["Regulation recommends FTIR or Raman spectroscopy.".into()],
        };
        assert!(chunks(&[review], &col, Kind::Detection, "地表水").is_empty());
    }
}
