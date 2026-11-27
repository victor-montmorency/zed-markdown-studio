//! Edits offered as code actions: the table of contents and table formatting.

use std::ops::Range;
use std::path::{Path, PathBuf};

use unicode_width::UnicodeWidthStr;

use crate::analysis::{outline, Outline};
use crate::diagnostics::outline_of;
use crate::paths::{is_external, locate, percent_decode};

/// A replacement of a byte range.
#[derive(Debug, PartialEq)]
pub struct Change {
    pub range: Range<usize>,
    pub text: String,
}

const TOC_START: &str = "toc";
const TOC_END: [&str; 2] = ["tocstop", "/toc"];

/// The list of headings, leaving out a lone title heading.
fn contents(outline: &Outline) -> Option<String> {
    let mut headings = &outline.headings[..];
    let titles = headings.iter().filter(|h| h.level == 1).count();
    if titles == 1 && headings.first().is_some_and(|h| h.level == 1) {
        headings = &headings[1..];
    }
    let top = headings.iter().map(|h| h.level).min()?;
    let lines: Vec<String> = headings
        .iter()
        .map(|h| {
            let text = h.text.replace('[', "\\[").replace(']', "\\]");
            format!("{}- [{text}](#{})", "  ".repeat(h.level - top), h.slug)
        })
        .collect();
    Some(lines.join("\n"))
}

/// The byte ranges between existing table of contents markers.
fn toc_region(outline: &Outline) -> Option<Range<usize>> {
    let (_, start) = outline.comments.iter().find(|(c, _)| c == TOC_START)?;
    let (_, end) = outline
        .comments
        .iter()
        .find(|(c, r)| TOC_END.contains(&c.as_str()) && r.start >= start.end)?;
    // The start comment's range may run to the end of its line.
    let start = start.start + outline_len(start);
    Some(start..end.start)
}

fn outline_len(range: &Range<usize>) -> usize {
    range.end - range.start
}

/// Refreshes the contents between the markers, if there are any and they are stale.
pub fn update_toc(text: &str) -> Option<Change> {
    let outline = outline(text);
    let mut range = toc_region(&outline)?;
    // Leave the line break ending the start marker's line in place.
    if text[..range.start].ends_with('\n') {
        range.start -= 1;
    }
    let new = match contents(&outline) {
        Some(list) => format!("\n\n{list}\n\n"),
        None => "\n".into(),
    };
    (text[range.clone()] != new).then_some(Change { range, text: new })
}

/// A new table of contents on the blank line at `at`.
pub fn insert_toc(text: &str, at: usize) -> Option<Change> {
    let outline = outline(text);
    if toc_region(&outline).is_some() || outline.code_blocks.iter().any(|r| r.contains(&at)) {
        return None;
    }
    let start = text[..at].rfind('\n').map_or(0, |i| i + 1);
    let end = text[at..].find('\n').map_or(text.len(), |i| at + i);
    if !text[start..end].trim().is_empty() {
        return None;
    }
    let list = contents(&outline)?;
    let mut new = format!("<!-- toc -->\n\n{list}\n\n<!-- tocstop -->");
    // Keep a blank line between the markers and their neighbours.
    if start > 0 && !text[..start].ends_with("\n\n") {
        new.insert(0, '\n');
    }
    let rest = &text[end..];
    if rest.len() > 1 && !rest.starts_with("\n\n") {
        new.push('\n');
    }
    Some(Change {
        range: start..end,
        text: new,
    })
}

/// The cells of a table row, split at pipes that are not escaped.
fn cells(row: &str) -> Vec<&str> {
    let row = row.trim();
    let row = row.strip_prefix('|').unwrap_or(row);
    let mut cells = Vec::new();
    let mut start = 0;
    let mut escaped = false;
    for (i, c) in row.char_indices() {
        if c == '|' && !escaped {
            cells.push(row[start..i].trim());
            start = i + 1;
        }
        escaped = c == '\\' && !escaped;
    }
    if start < row.len() {
        cells.push(row[start..].trim());
    }
    cells
}

fn pad(cell: &str, width: usize, left: bool, right: bool) -> String {
    let space = width.saturating_sub(cell.width());
    let before = match (left, right) {
        (true, true) => space / 2,
        (false, true) => space,
        _ => 0,
    };
    format!("{}{cell}{}", " ".repeat(before), " ".repeat(space - before))
}

/// Toggles a task list checkbox (`[ ]` ↔ `[x]`) on the line containing `at`.
pub fn toggle_task(text: &str, at: usize) -> Option<Change> {
    let own = outline(text);
    if own.code_blocks.iter().any(|r| r.contains(&at)) {
        return None;
    }
    let line_start = text[..at].rfind('\n').map_or(0, |i| i + 1);
    let line_end = text[at..].find('\n').map_or(text.len(), |i| at + i);
    let line = &text[line_start..line_end];

    let mut idx = 0;
    let bytes = line.as_bytes();
    while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t' | b'>') {
        idx += 1;
    }
    let rest = &line[idx..];
    let marker_len = if rest.starts_with("- ") || rest.starts_with("* ") || rest.starts_with("+ ") {
        2
    } else {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0
            && matches!(rest.as_bytes().get(digits), Some(b'.' | b')'))
            && rest.as_bytes().get(digits + 1) == Some(&b' ')
        {
            digits + 2
        } else {
            return None;
        }
    };
    let box_start = line_start + idx + marker_len;
    let after = &text[box_start..line_end];
    if after.starts_with("[ ] ") || after == "[ ]" {
        Some(Change {
            range: box_start + 1..box_start + 2,
            text: "x".into(),
        })
    } else if after.starts_with("[x] ")
        || after.starts_with("[X] ")
        || after == "[x]"
        || after == "[X]"
    {
        Some(Change {
            range: box_start + 1..box_start + 2,
            text: " ".into(),
        })
    } else {
        None
    }
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0; b.len() + 1];
    for (i, &ca) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

/// Suggests quick-fix anchor replacements when the link at `at` has a broken `#anchor`.
pub fn fix_anchor(
    text: &str,
    at: usize,
    document: Option<&Path>,
    roots: &[PathBuf],
) -> Vec<(String, Change)> {
    let own = outline(text);
    let Some((link_target, link_range)) = own
        .links
        .iter()
        .find(|l| !l.image && l.range.start <= at && at <= l.range.end)
        .map(|l| (l.target.clone(), l.range.clone()))
    else {
        return Vec::new();
    };
    if is_external(&link_target) {
        return Vec::new();
    }
    let Some((raw_path, raw_anchor)) = link_target.split_once('#') else {
        return Vec::new();
    };
    let anchor = percent_decode(raw_anchor);
    if anchor.is_empty() {
        return Vec::new();
    }
    let path = percent_decode(raw_path.split('?').next().unwrap_or_default());
    let target_outline = if path.is_empty() {
        own
    } else {
        let Some(file) = document.and_then(|d| locate(d, roots, &path)) else {
            return Vec::new();
        };
        let Some(other) = outline_of(&file) else {
            return Vec::new();
        };
        other
    };
    if target_outline.has_anchor(&anchor) {
        return Vec::new();
    }

    // Locate the `#raw_anchor` span inside the raw Markdown link text.
    let link_src = &text[link_range.clone()];
    let needle = format!("#{raw_anchor}");
    let Some(rel_pos) = link_src.rfind(&needle) else {
        return Vec::new();
    };
    let replace_range =
        (link_range.start + rel_pos + 1)..(link_range.start + rel_pos + needle.len());

    let lower = anchor.to_lowercase();
    let mut ranked: Vec<(usize, String)> = target_outline
        .headings
        .iter()
        .filter_map(|h| {
            let d = edit_distance(&lower, &h.slug);
            let close = d <= 3 || h.slug.starts_with(&lower) || h.slug.contains(&lower);
            close.then_some((d, h.slug.clone()))
        })
        .collect();
    ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    ranked.dedup_by(|a, b| a.1 == b.1);
    ranked
        .into_iter()
        .take(3)
        .map(|(_, slug)| {
            (
                format!("Change anchor to #{slug}"),
                Change {
                    range: replace_range.clone(),
                    text: slug,
                },
            )
        })
        .collect()
}

/// Aligns the columns of the table containing `at`.
pub fn format_table(text: &str, at: usize) -> Option<Change> {
    let table = outline(text).tables.into_iter().find(|t| {
        let line = text[..t.start].rfind('\n').map_or(0, |i| i + 1);
        (line..t.end).contains(&at)
    })?;
    format_table_range(text, table)
}

/// Formats all tables and refreshes an existing table of contents, leaving
/// everything else in the document byte-for-byte untouched.
pub fn format_document(text: &str) -> Vec<Change> {
    let mut changes: Vec<Change> = outline(text)
        .tables
        .into_iter()
        .filter_map(|table| format_table_range(text, table))
        .collect();
    if let Some(toc) = update_toc(text) {
        let overlaps = changes
            .iter()
            .any(|c| c.range.start < toc.range.end && toc.range.start < c.range.end);
        if !overlaps {
            changes.push(toc);
        }
    }
    changes.sort_by_key(|c| c.range.start);
    changes
}

fn format_table_range(text: &str, table: Range<usize>) -> Option<Change> {
    let first = text[..table.start].rfind('\n').map_or(0, |i| i + 1);
    let end = first + text[first..table.end].trim_end().len();

    // Each line keeps what precedes the table on it: indentation, quote marks.
    let mut prefixes = Vec::new();
    let mut rows = Vec::new();
    for (i, line) in text[first..end].split('\n').enumerate() {
        let skip = if i == 0 {
            let before = table.start - first;
            before + line[before..].len() - line[before..].trim_start().len()
        } else {
            line.len() - line.trim_start_matches([' ', '\t', '>']).len()
        };
        prefixes.push(&line[..skip]);
        rows.push(cells(&line[skip..]));
    }
    if rows.len() < 2 {
        return None;
    }
    let alignment: Vec<(bool, bool)> = rows[1]
        .iter()
        .map(|c| (c.starts_with(':'), c.ends_with(':')))
        .collect();
    let columns = rows.iter().map(Vec::len).max()?;
    let mut widths = vec![3; columns];
    for (_, row) in rows.iter().enumerate().filter(|(i, _)| *i != 1) {
        for (column, cell) in row.iter().enumerate() {
            widths[column] = widths[column].max(cell.width());
        }
    }

    let lines: Vec<String> = rows
        .iter()
        .enumerate()
        .map(|(i, row)| {
            let count = if i == 1 { alignment.len() } else { row.len() };
            let cells: Vec<String> = (0..count)
                .map(|column| {
                    let (left, right) = alignment.get(column).copied().unwrap_or_default();
                    let width = widths[column];
                    if i == 1 {
                        let dashes = width - usize::from(left) - usize::from(right);
                        let colon = |on| if on { ":" } else { "" };
                        format!("{}{}{}", colon(left), "-".repeat(dashes), colon(right))
                    } else {
                        pad(row[column], width, left, right)
                    }
                })
                .collect();
            format!("{}| {} |", prefixes[i], cells.join(" | "))
        })
        .collect();
    let new = lines.join("\n");
    let range = first..end;
    (text[range.clone()] != new).then_some(Change { range, text: new })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(text: &str, change: Change) -> String {
        format!(
            "{}{}{}",
            &text[..change.range.start],
            change.text,
            &text[change.range.end..]
        )
    }

    #[test]
    fn inserts_then_updates_contents() {
        let text = "# Title\n\n\n## One [x]\n\n### Two\n";
        let inserted = apply(text, insert_toc(text, 9).unwrap());
        assert_eq!(
            inserted,
            "# Title\n\n<!-- toc -->\n\n- [One \\[x\\]](#one-x)\n  - [Two](#two)\n\n\
             <!-- tocstop -->\n\n## One [x]\n\n### Two\n"
        );
        assert_eq!(update_toc(&inserted), None, "already current");
        assert_eq!(insert_toc(&inserted, 8), None, "only one");

        let renamed = inserted.replace("### Two", "### Three");
        let updated = apply(&renamed, update_toc(&renamed).unwrap());
        assert!(updated.contains("  - [Three](#three)\n\n<!-- tocstop -->\n\n## One"));
        assert_eq!(update_toc(&updated), None);
    }

    #[test]
    fn fills_empty_markers() {
        let text = "<!-- toc -->\n<!-- /toc -->\n## A\n";
        assert_eq!(
            apply(text, update_toc(text).unwrap()),
            "<!-- toc -->\n\n- [A](#a)\n\n<!-- /toc -->\n## A\n"
        );
    }

    #[test]
    fn offers_contents_only_on_blank_lines() {
        assert_eq!(insert_toc("## a\ntext\n", 6), None);
        assert_eq!(insert_toc("no headings\n\n", 12), None);
        assert_eq!(insert_toc("## a\n```\n\n```\n", 9), None);
    }

    #[test]
    fn aligns_columns() {
        let text = "x\n\n|a|long header|c|\n|:-|:-:|--:|\n|漢字 \\| y|b|1|\n|only|\n\nz\n";
        let formatted = apply(text, format_table(text, 4).unwrap());
        assert_eq!(
            formatted,
            "x\n\n\
             | a         | long header |   c |\n\
             | :-------- | :---------: | --: |\n\
             | 漢字 \\| y |      b      |   1 |\n\
             | only      |\n\nz\n"
        );
        assert_eq!(format_table(&formatted, 4), None, "already formatted");
        assert_eq!(format_table(text, 0), None, "outside the table");
    }

    #[test]
    fn keeps_quote_and_list_prefixes() {
        let text = "> |a|b|\n> |-|-|\n> |1|2|\n";
        assert_eq!(
            apply(text, format_table(text, 3).unwrap()),
            "> | a   | b   |\n> | --- | --- |\n> | 1   | 2   |\n"
        );
        let text = "- |a|\n  |-|\n";
        assert_eq!(
            apply(text, format_table(text, 3).unwrap()),
            "- | a   |\n  | --- |\n"
        );
    }

    #[test]
    fn formats_all_tables_and_toc() {
        let text = "# T\n\n<!-- toc -->\n<!-- tocstop -->\n\n## A\n\n|x|y|\n|-|-|\n|1|2|\n\n## B\n\n|aa|bb|\n|--|--|\n|3|4|\n";
        let changes = format_document(text);
        assert_eq!(changes.len(), 3);
        let mut out = text.to_owned();
        for change in changes.into_iter().rev() {
            out.replace_range(change.range, &change.text);
        }
        assert!(out.contains("- [A](#a)\n- [B](#b)"));
        assert!(out.contains("| x   | y   |"));
        assert!(out.contains("| aa  | bb  |"));
        assert!(format_document(&out).is_empty());
    }

    #[test]
    fn toggles_task_checkbox() {
        let text = "- [ ] todo\n> 1. [x] done\n";
        assert_eq!(
            apply(text, toggle_task(text, 4).unwrap()),
            "- [x] todo\n> 1. [x] done\n"
        );
        assert_eq!(
            apply(text, toggle_task(text, 16).unwrap()),
            "- [ ] todo\n> 1. [ ] done\n"
        );
        assert_eq!(toggle_task("plain line\n", 2), None);
    }

    #[test]
    fn suggests_closest_anchor_fix() {
        let text = "# Setup Guide\n\n## Usage\n\nSee [setup](#setup-guid).\n";
        let at = text.find("#setup-guid").unwrap();
        let fixes = fix_anchor(text, at, None, &[]);
        assert_eq!(fixes.len(), 1);
        assert_eq!(fixes[0].0, "Change anchor to #setup-guide");
        assert_eq!(
            apply(
                text,
                Change {
                    range: fixes[0].1.range.clone(),
                    text: fixes[0].1.text.clone()
                }
            ),
            "# Setup Guide\n\n## Usage\n\nSee [setup](#setup-guide).\n"
        );
    }
}
