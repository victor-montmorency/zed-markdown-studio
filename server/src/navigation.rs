//! LSP navigation features in Zed: document symbols, go-to-definition, and link hover previews.

use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};

use tower_lsp::lsp_types::{
    DocumentSymbol, Location, Position, Range as LspRange, SymbolKind, Url,
};

use crate::analysis::{outline, slug, Heading};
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

/// Finds the exact byte range of the title inside an ATX heading (`## Title ##`).
fn atx_title_range(text: &str, heading: &Heading) -> Option<Range<usize>> {
    let raw = text[heading.range.clone()].trim_end_matches('\n');
    let hashes = raw.bytes().take_while(|&b| b == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let after_hashes = &raw[hashes..];
    let leading_ws = after_hashes.len() - after_hashes.trim_start_matches([' ', '\t']).len();
    if leading_ws == 0 {
        return None;
    }
    let body = &after_hashes[leading_ws..];
    // Strip optional closing ` ###` sequence.
    let trimmed_end = body.trim_end_matches([' ', '\t']);
    let without_closing = trimmed_end.trim_end_matches('#');
    let title =
        if without_closing.len() < trimmed_end.len() && without_closing.ends_with([' ', '\t']) {
            without_closing.trim_end_matches([' ', '\t'])
        } else {
            trimmed_end
        };
    if title.is_empty() {
        return None;
    }
    let start = heading.range.start + hashes + leading_ws;
    Some(start..start + title.len())
}

/// Prepares a rename when the cursor is on an ATX heading.
pub fn prepare_rename(text: &str, at: usize) -> Option<(LspRange, String)> {
    let own = outline(text);
    let heading = own
        .headings
        .iter()
        .find(|h| h.range.start <= at && at <= h.range.end)?;
    let title_range = atx_title_range(text, heading)?;
    Some((
        lsp_range(text, title_range.clone()),
        text[title_range].to_owned(),
    ))
}

/// Renames an ATX heading and updates all same-document `#anchor` links pointing to it.
pub fn rename_heading(
    text: &str,
    at: usize,
    new_name: &str,
) -> Option<Vec<(Range<usize>, String)>> {
    let new_name = new_name.trim();
    if new_name.is_empty() || new_name.contains('\n') {
        return None;
    }
    let own = outline(text);
    let heading = own
        .headings
        .iter()
        .find(|h| h.range.start <= at && at <= h.range.end)?;
    let title_range = atx_title_range(text, heading)?;
    let old_slug = &heading.slug;
    let new_slug = slug(new_name);

    let mut edits = vec![(title_range, new_name.to_owned())];
    if !new_slug.is_empty() && new_slug != *old_slug {
        for link in &own.links {
            if link.image || is_external(&link.target) {
                continue;
            }
            let (path, anchor) = split_target(&link.target);
            if path.is_empty() && anchor.as_deref() == Some(old_slug.as_str()) {
                if let Some(raw_anchor) = link.target.strip_prefix('#') {
                    let link_src = &text[link.range.clone()];
                    let needle = format!("#{raw_anchor}");
                    if let Some(rel) = link_src.rfind(&needle) {
                        let start = link.range.start + rel + 1;
                        edits.push((start..start + raw_anchor.len(), new_slug.clone()));
                    }
                }
            }
        }
    }
    Some(edits)
}

/// Finds all same-document references to the heading or `#anchor` under `at`.
pub fn references(text: &str, at: usize, uri: &Url, include_declaration: bool) -> Vec<Location> {
    let own = outline(text);
    let target_slug = own
        .headings
        .iter()
        .find(|h| h.range.start <= at && at <= h.range.end)
        .map(|h| h.slug.clone())
        .or_else(|| {
            let link = own
                .links
                .iter()
                .find(|l| !l.image && l.range.start <= at && at <= l.range.end)?;
            let (path, anchor) = split_target(&link.target);
            path.is_empty().then_some(anchor).flatten()
        });
    let Some(target_slug) = target_slug else {
        return Vec::new();
    };
    let mut locations = Vec::new();
    if include_declaration {
        if let Some(heading) = own.find_heading(&target_slug) {
            locations.push(Location::new(
                uri.clone(),
                lsp_range(text, heading.range.clone()),
            ));
        }
    }
    for link in &own.links {
        if link.image || is_external(&link.target) {
            continue;
        }
        let (path, anchor) = split_target(&link.target);
        if path.is_empty() && anchor.as_deref() == Some(target_slug.as_str()) {
            locations.push(Location::new(
                uri.clone(),
                lsp_range(text, link.range.clone()),
            ));
        }
    }
    locations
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

    #[test]
    fn renames_heading_and_updates_same_doc_anchors_and_references() {
        let text = "# Intro\n\n## Old Name\n\nSee [here](#old-name) and [again](#old-name).\n";
        let at = text.find("Old Name").unwrap();
        let (_, placeholder) = prepare_rename(text, at).unwrap();
        assert_eq!(placeholder, "Old Name");

        let uri = Url::parse("file:///tmp/test.md").unwrap();
        let refs = references(text, at, &uri, true);
        assert_eq!(refs.len(), 3);
        let refs_no_decl = references(text, text.find("#old-name").unwrap(), &uri, false);
        assert_eq!(refs_no_decl.len(), 2);

        let mut edits = rename_heading(text, at, "New Title").unwrap();
        assert_eq!(edits.len(), 3);
        edits.sort_by_key(|(r, _)| r.start);
        let mut out = text.to_owned();
        for (range, replacement) in edits.into_iter().rev() {
            out.replace_range(range, &replacement);
        }
        assert_eq!(
            out,
            "# Intro\n\n## New Title\n\nSee [here](#new-title) and [again](#new-title).\n"
        );
    }
}
