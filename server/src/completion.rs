//! Completions inside link targets: heading anchors and relative paths.

use std::fs;
use std::path::{Path, PathBuf};

use crate::analysis::outline;
use crate::diagnostics::outline_of;
use crate::paths::{locate, percent_decode};

/// Directories are not listed further than this.
const MAX_ENTRIES: usize = 1000;

#[derive(Debug, PartialEq)]
pub enum Kind {
    Heading,
    Folder,
    File,
}

#[derive(Debug)]
pub struct Item {
    pub label: String,
    pub insert: String,
    pub detail: Option<String>,
    pub kind: Kind,
    /// Items sort by this.
    pub order: String,
}

#[derive(Debug)]
pub struct Completions {
    /// The byte offset where the replaced text starts; it ends at the cursor.
    pub start: usize,
    pub items: Vec<Item>,
}

/// Characters that would end or break a link target.
fn encode(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            ' ' => "%20".into(),
            '(' => "%28".into(),
            ')' => "%29".into(),
            '#' => "%23".into(),
            '%' => "%25".into(),
            c => c.to_string(),
        })
        .collect()
}

pub fn complete(
    text: &str,
    at: usize,
    document: Option<&Path>,
    roots: &[PathBuf],
) -> Option<Completions> {
    let line = &text[text[..at].rfind('\n').map_or(0, |i| i + 1)..at];
    let open = line.rfind("](")?;
    let target = &line[open + 2..];
    if target.contains([')', ' ', '<', '"']) {
        return None;
    }
    let own = outline(text);
    // An unclosed block runs to the end, where the cursor may be.
    if own.code_blocks.iter().any(|r| r.start < at && at <= r.end) {
        return None;
    }
    let image = line[..open]
        .rfind('[')
        .is_some_and(|i| line[..i].ends_with('!'));

    if let Some((path, partial)) = target.split_once('#') {
        let headings = if path.is_empty() {
            own.headings
        } else {
            let file = locate(document?, roots, &percent_decode(path))?;
            outline_of(&file)?.headings
        };
        let items = headings
            .into_iter()
            .enumerate()
            .map(|(i, h)| Item {
                label: h.slug.clone(),
                insert: h.slug,
                detail: Some(format!("{} {}", "#".repeat(h.level), h.text)),
                kind: Kind::Heading,
                order: format!("{i:05}"),
            })
            .collect();
        return Some(Completions {
            start: at - partial.len(),
            items,
        });
    }

    // Complete the last path segment.
    let split = target.rfind('/').map_or(0, |i| i + 1);
    let (parent, partial) = target.split_at(split);
    let document = document?;
    let directory = locate(document, roots, &percent_decode(parent))?;
    let mut items: Vec<Item> = fs::read_dir(directory)
        .ok()?
        .flatten()
        .take(MAX_ENTRIES)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let path = entry.path();
            if name.starts_with('.') || path == document {
                return None;
            }
            let folder = path.is_dir();
            let is_image = path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"]
                    .contains(&e.to_ascii_lowercase().as_str())
            });
            // An image link wants image files first.
            let rank = if folder {
                1
            } else if is_image == image {
                0
            } else {
                2
            };
            let label = if folder {
                format!("{name}/")
            } else {
                name.clone()
            };
            let insert = if folder {
                format!("{}/", encode(&name))
            } else {
                encode(&name)
            };
            Some(Item {
                order: format!("{rank}{label}"),
                label,
                insert,
                detail: None,
                kind: if folder { Kind::Folder } else { Kind::File },
            })
        })
        .collect();
    items.sort_by(|a, b| a.order.cmp(&b.order));
    Some(Completions {
        start: at - partial.len(),
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(found: &Completions) -> Vec<&str> {
        found.items.iter().map(|i| i.label.as_str()).collect()
    }

    #[test]
    fn completes_anchors_and_paths() {
        let dir = std::env::temp_dir().join(format!("mds-complete-{}", std::process::id()));
        fs::create_dir_all(dir.join("img")).unwrap();
        for (name, content) in [("a b.md", "## Other\n"), ("pic.png", ""), (".hidden", "")] {
            fs::write(dir.join(name), content).unwrap();
        }
        let doc = dir.join("doc.md");
        fs::write(&doc, "").unwrap();
        let at_end = |text: &str| complete(text, text.len(), Some(&doc), &[]);

        let found = at_end("# One\n[x](#o").unwrap();
        assert_eq!((labels(&found), found.start), (vec!["one"], 11));
        assert_eq!(labels(&at_end("[x](a%20b.md#").unwrap()), ["other"]);

        let found = at_end("[x](").unwrap();
        assert_eq!(labels(&found), ["a b.md", "img/", "pic.png"]);
        assert_eq!(found.items[0].insert, "a%20b.md");
        assert_eq!(labels(&at_end("![x](").unwrap())[0], "pic.png");
        assert_eq!(at_end("[x](img/p").unwrap().start, 8);

        assert!(at_end("plain (").is_none());
        assert!(at_end("[x](done) ").is_none());
        assert!(at_end("```\n[x](").is_none());
        fs::remove_dir_all(dir).ok();
    }
}
