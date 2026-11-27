//! Edits offered as code actions: the table of contents and table formatting.

use std::ops::Range;

use unicode_width::UnicodeWidthStr;

use crate::analysis::{outline, Outline};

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
}
