//! Bind a number to its own unit. A unit elsewhere on the page is not evidence.
use super::{boundary_ok_at, normalize_for_verify, ChunkRef, LocatedValue, PageLines};

pub(super) fn complete(value: &str) -> bool {
    let n = normalize_for_verify(value);
    n.chars().any(|c| c.is_ascii_digit())
        && !n.ends_with(['±', '-', '+', '.', ',', '/', '×'])
        && !n.starts_with('±')
        && n.split('±')
            .all(|part| part.chars().any(|c| c.is_ascii_digit()))
}

fn pair(text: &str, value: &str, unit: &str) -> bool {
    let line = normalize_for_verify(text);
    line.match_indices(value).any(|(i, _)| {
        if !boundary_ok_at(&line, i, value.len()) || line[..i].ends_with('±') {
            return false;
        }
        let suffix = line[i + value.len()..].trim_start();
        let Some(after) = suffix.strip_prefix(unit) else {
            return false;
        };
        !after.starts_with(['/', '^', '-', '·']) && !after.starts_with(char::is_alphanumeric)
    })
}

pub(super) fn cells(line: &str) -> Vec<&str> {
    line.trim()
        .split("    ")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

// Join only the same column across neighboring physical lines. Never concatenate
// the right edge of column one with text in column two.
fn continuations(a: &str, b: &str) -> Vec<String> {
    let first = cells(a);
    let next = cells(b);
    if first.len() != next.len() || first.len() > 2 {
        return Vec::new();
    }
    first
        .into_iter()
        .zip(next)
        .filter_map(|(left, right)| {
            let last = left.chars().next_back()?;
            if !last.is_ascii_digit() && !matches!(last, '±' | '-' | '–' | '—' | '−') {
                return None;
            }
            if matches!(last, '±' | '-' | '–' | '—' | '−')
                && !right.starts_with(|c: char| c.is_ascii_digit())
            {
                return None;
            }
            Some(format!("{left} {right}"))
        })
        .collect()
}

pub(super) fn wrapped_chunks(pages: &[PageLines]) -> Vec<ChunkRef> {
    let mut out = Vec::new();
    for page in pages {
        for (i, lines) in page.lines.windows(2).enumerate() {
            if !lines[0].contains('±') {
                continue;
            }
            for text in continuations(&lines[0], &lines[1]) {
                if text.contains('±') {
                    out.push(ChunkRef {
                        page: page.page,
                        start_line: i as i64 + 1,
                        end_line: i as i64 + 2,
                        text,
                    });
                }
            }
        }
    }
    out
}

fn last_column_header(lines: &[String], i: usize, value: &str, unit: &str) -> bool {
    let row = &lines[i];
    if !row.contains("    ")
        || normalize_for_verify(row.split_whitespace().last().unwrap_or("")) != value
    {
        return false;
    }
    for above in lines[..i].iter().rev().take(30) {
        let Some((_, last)) = above.trim().rsplit_once("    ") else {
            return false;
        };
        if normalize_for_verify(last) == unit {
            return row
                .trim_end()
                .chars()
                .count()
                .abs_diff(above.trim_end().chars().count())
                <= 12;
        }
        if !above.trim_end().ends_with(|c: char| c.is_ascii_digit()) {
            return false;
        }
    }
    false
}

pub(super) fn locate(
    page: &PageLines,
    value: &str,
    unit: &str,
    sample: &str,
) -> Option<LocatedValue> {
    if !complete(value) || unit.is_empty() {
        return None;
    }
    let mut fallback = None;
    for (i, line) in page.lines.iter().enumerate() {
        if !line.chars().any(|c| c.is_ascii_digit()) {
            continue;
        }
        let direct = cells(line).into_iter().find(|s| pair(s, value, unit));
        let (excerpt, extra) = if let Some(cell) = direct {
            (cell.to_owned(), 0)
        } else if last_column_header(&page.lines, i, value, unit) {
            (line.trim().to_owned(), 0)
        } else if let Some(wrapped) = page.lines.get(i + 1).and_then(|next| {
            continuations(line, next).into_iter().find(|joined| {
                pair(joined, value, unit) && !cells(next).iter().any(|cell| pair(cell, value, unit))
            })
        }) {
            (wrapped, 1)
        } else {
            continue;
        };
        let loc = LocatedValue {
            page: page.page,
            line: i as i64 + 1,
            line_end: i as i64 + 1 + extra,
            excerpt,
        };
        if sample.is_empty() || normalize_for_verify(line).contains(sample) {
            return Some(loc);
        }
        fallback.get_or_insert(loc);
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dual_column_uncertainty_keeps_its_unit() {
        let p = PageLines {
            page: 6,
            lines: vec![
                "Mean 49.2 ± 130.9 items m—3".into(),
                "The concentration of fragments was 4.6 ±       unrelated text".into(),
                "10.0 fragments m—3, varying from 0.1           other observations".into(),
            ],
        };
        for (v, u) in [
            ("4.6±", "items m-3"),
            ("4.6±10.0", "items m-3"),
            ("4.6", "fragments m-3"),
            ("49.2±130.9", "items m"),
        ] {
            assert!(locate(&p, v, u, "").is_none())
        }
        let loc = locate(&p, "4.6±10.0", "fragments m-3", "").unwrap();
        assert_eq!((loc.line, loc.line_end), (2, 3));
        assert!(!loc.excerpt.contains("unrelated"));
        assert!(wrapped_chunks(&[p])
            .iter()
            .any(|c| c.text.contains("4.6 ± 10.0 fragments")));
    }
    #[test]
    fn rejects_neighbors_and_qualitative_values() {
        assert!(!complete("no measurable microplastic particles"));
        assert!(!pair("1.5 mg/L and 2.8 items/L", "1.5", "items/l"));
        assert!(!pair("1.5 ± 0.1 items/L", "0.1", "items/l"));
        assert!(pair("892,777 particles km⁻²", "892777", "particles km-2"));
    }
}
