//! LSP navigation features in Zed: document symbols, go-to-definition, and link hover previews.

use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};

use tower_lsp::lsp_types::{
    DocumentSymbol, Location, Position, Range as LspRange, SymbolKind, Url,
};

use crate::analysis::{outline, Heading};
use crate::document::position;
use crate::paths::{is_external, locate, percent_decode};

/// Maximum file size read for cross-file go-to-definition and hover previews.
const MAX_READ: u64 = 2 * 1024 * 1024;
/// Maximum preview lines shown in a hover card.
const MAX_PREVIEW_LINES: usize = 8;

fn lsp_range(text: &str, bytes: Range<usize>) -> LspRange {
    LspRange::new(position(text, bytes.start), position(text, bytes.end))
}

fn is_markdown(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
        matches!(
            e.to_ascii_lowercase().as_str(),
            "md" | "markdown" | "mdown" | "mkd" | "mdx"
        )
    })
}

fn read_markdown(path: &Path) -> Option<String> {
    let size = fs::metadata(path).ok()?.len();
    (is_markdown(path) && size <= MAX_READ)
        .then(|| fs::read_to_string(path).ok())
        .flatten()
        .map(|s| s.replace("\r\n", "\n"))
}

/// Builds a nested heading outline tree for Zed's document symbol panel.
pub fn document_symbols(text: &str) -> Vec<DocumentSymbol> {
    let headings = outline(text).headings;
    if headings.is_empty() {
        return Vec::new();
    }
    build_tree(text, &headings, 0, headings.len(), text.len())
}

fn build_tree(
    text: &str,
    headings: &[Heading],
    start: usize,
    end: usize,
    section_end: usize,
) -> Vec<DocumentSymbol> {
    let mut symbols = Vec::new();
    let mut i = start;
    while i < end {
        let heading = &headings[i];
        let mut next = i + 1;
        while next < end && headings[next].level > heading.level {
            next += 1;
        }
        let range_end = if next < end {
            headings[next].range.start
        } else {
            section_end
        };
        let sel_end = heading.range.start
            + text[heading.range.start..heading.range.end]
                .trim_end_matches('\n')
                .len();
        let selection_range = lsp_range(text, heading.range.start..sel_end);
        let range = lsp_range(text, heading.range.start..range_end.max(sel_end));
        let children = build_tree(text, headings, i + 1, next, range_end);
        let name = if heading.text.is_empty() {
            "(untitled)".to_owned()
        } else {
            heading.text.clone()
        };
        #[allow(deprecated)]
        symbols.push(DocumentSymbol {
            name,
            detail: Some(format!("H{}", heading.level)),
            kind: SymbolKind::STRING,
            tags: None,
            deprecated: None,
            range,
            selection_range,
            children: (!children.is_empty()).then_some(children),
        });
        i = next;
    }
    symbols
}

/// Splits a link target into its decoded path and optional decoded `#anchor`.
fn split_target(target: &str) -> (String, Option<String>) {
    let (path, anchor) = match target.split_once('#') {
        Some((p, a)) => (p, Some(percent_decode(a))),
        None => (target, None),
    };
    let path = percent_decode(path.split('?').next().unwrap_or_default());
    (path, anchor.filter(|a| !a.is_empty()))
}

/// Resolves Go to Definition (`gd`) on a Markdown link or image at byte offset `at`.
pub fn goto_definition(
    text: &str,
    at: usize,
    uri: &Url,
    document: Option<&Path>,
    roots: &[PathBuf],
) -> Option<Location> {
    let own = outline(text);
    let link = own
        .links
        .iter()
        .find(|l| l.range.start <= at && at <= l.range.end)?;
    if link.target.is_empty() || is_external(&link.target) {
        return None;
    }
    let (path, anchor) = split_target(&link.target);
    if path.is_empty() {
        let heading = own.find_heading(anchor.as_deref()?)?;
        return Some(Location::new(
            uri.clone(),
            lsp_range(text, heading.range.clone()),
        ));
    }
    let file = locate(document?, roots, &path)?;
    if !file.is_file() {
        return None;
    }
    let target_uri = Url::from_file_path(&file).ok()?;
    let range = anchor
        .as_deref()
        .and_then(|slug| {
            let content = read_markdown(&file)?;
            let heading = outline(&content).find_heading(slug)?.range.clone();
            Some(lsp_range(&content, heading))
        })
        .unwrap_or_else(|| LspRange::new(Position::new(0, 0), Position::new(0, 0)));
    Some(Location::new(target_uri, range))
}

/// Extracts a concise Markdown preview starting at `start` up to `MAX_PREVIEW_LINES`.
fn section_snippet(text: &str, start: usize) -> String {
    let lines: Vec<&str> = text[start..].lines().take(MAX_PREVIEW_LINES).collect();
    let mut snippet = lines.join("\n").trim_end().to_owned();
    if text[start..].lines().nth(MAX_PREVIEW_LINES).is_some() {
        snippet.push_str("\n…");
    }
    snippet
}

/// Returns a hover preview (Markdown content and link byte range) for a link at `at`.
pub fn hover(
    text: &str,
    at: usize,
    document: Option<&Path>,
    roots: &[PathBuf],
) -> Option<(String, Range<usize>)> {
    let own = outline(text);
    let link = own
        .links
        .iter()
        .find(|l| !l.image && l.range.start <= at && at <= l.range.end)?;
    if link.target.is_empty() || is_external(&link.target) {
        return None;
    }
    let (path, anchor) = split_target(&link.target);
    if path.is_empty() {
        let heading = own.find_heading(anchor.as_deref()?)?;
        let snippet = section_snippet(text, heading.range.start);
        return Some((snippet, link.range.clone()));
    }
    let file = locate(document?, roots, &path)?;
    let content = read_markdown(&file)?;
    let start = match anchor.as_deref() {
        Some(slug) => outline(&content).find_heading(slug)?.range.start,
        None => 0,
    };
    let snippet = section_snippet(&content, start);
    if snippet.is_empty() {
        return None;
    }
    Some((format!("`{path}`\n\n{snippet}"), link.range.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn builds_nested_document_symbols() {
        let text = "# Title\n\nIntro\n\n## Section A\n\n### Sub A1\n\n## Section B\n";
        let symbols = document_symbols(text);
        assert_eq!(symbols.len(), 1);
        assert_eq!(symbols[0].name, "Title");
        let level2 = symbols[0].children.as_ref().unwrap();
        assert_eq!(level2.len(), 2);
        assert_eq!(level2[0].name, "Section A");
        assert_eq!(level2[1].name, "Section B");
        let level3 = level2[0].children.as_ref().unwrap();
        assert_eq!(level3.len(), 1);
        assert_eq!(level3[0].name, "Sub A1");
        assert_eq!(level3[0].selection_range.start.line, 6);
    }

    #[test]
    fn resolves_local_and_cross_file_definitions_and_hovers() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mds-nav-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let other = dir.join("other.md");
        fs::write(&other, "# Other\n\n## Details\n\nImportant detail line.\n").unwrap();

        let doc = dir.join("main.md");
        let text = "# Top\n\nSee [details](other.md#details) and [top](#top).\n";
        let uri = Url::from_file_path(&doc).unwrap();
        let roots = vec![dir.clone()];

        let cross_at = text.find("other.md").unwrap();
        let loc = goto_definition(text, cross_at, &uri, Some(&doc), &roots).unwrap();
        assert_eq!(loc.uri, Url::from_file_path(&other).unwrap());
        assert_eq!(loc.range.start.line, 2);

        let local_at = text.find("#top").unwrap();
        let loc = goto_definition(text, local_at, &uri, Some(&doc), &roots).unwrap();
        assert_eq!(loc.uri, uri);
        assert_eq!(loc.range.start.line, 0);

        let (preview, _) = hover(text, cross_at, Some(&doc), &roots).unwrap();
        assert!(preview.contains("## Details"));
        assert!(preview.contains("Important detail line."));

        let _ = fs::remove_dir_all(&dir);
    }
}
