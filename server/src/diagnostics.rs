//! Warnings for links and images that point nowhere.

use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};

use crate::analysis::{outline, Outline};
use crate::config::Diagnostics;
use crate::paths::{is_external, locate, percent_decode};

/// Larger files are not read to check an anchor in them.
const MAX_READ: u64 = 2 * 1024 * 1024;

pub struct Problem {
    pub range: Range<usize>,
    pub message: String,
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

/// The outline of another Markdown file.
pub fn outline_of(path: &Path) -> Option<Outline> {
    let size = fs::metadata(path).ok()?.len();
    (is_markdown(path) && size <= MAX_READ)
        .then(|| fs::read_to_string(path).ok())
        .flatten()
        .map(|text| outline(&text.replace("\r\n", "\n")))
}

pub fn check(
    text: &str,
    document: Option<&Path>,
    roots: &[PathBuf],
    enabled: &Diagnostics,
) -> Vec<Problem> {
    let own = outline(text);
    let mut problems = Vec::new();
    for link in &own.links {
        let wanted = if link.image {
            enabled.images
        } else {
            enabled.links
        };
        if !wanted || link.target.is_empty() || is_external(&link.target) {
            continue;
        }
        let (path, anchor) = match link.target.split_once('#') {
            Some((path, anchor)) => (path, Some(percent_decode(anchor))),
            None => (link.target.as_str(), None),
        };
        let path = percent_decode(path.split('?').next().unwrap_or_default());
        let mut report = |message| {
            problems.push(Problem {
                range: link.range.clone(),
                message,
            })
        };
        if path.is_empty() {
            if let Some(anchor) = anchor.filter(|a| !a.is_empty() && !own.has_anchor(a)) {
                report(format!("No heading matches #{anchor}"));
            }
            continue;
        }
        let Some(file) = document.and_then(|d| locate(d, roots, &path)) else {
            continue;
        };
        if !file.exists() {
            report(format!("File not found: {path}"));
        } else if let Some(anchor) = anchor.filter(|a| !a.is_empty()) {
            if outline_of(&file).is_some_and(|other| !other.has_anchor(&anchor)) {
                report(format!("No heading in {path} matches #{anchor}"));
            }
        }
    }
    problems
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_missing_files_and_anchors() {
        let dir = std::env::temp_dir().join(format!("mds-diag-{}", std::process::id()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/other file.md"), "# There\n").unwrap();
        let doc = dir.join("a.md");
        let text = "# Here\n\
            [ok](#here) [ok](sub/other%20file.md#there) [ok](https://x.y/z) [ok](sub) [ok](#)\n\
            [a](#gone) [b](sub/other%20file.md#gone) [c](missing.md) ![d](missing.png) [e](/sub/no)\n";
        let found = |enabled: &Diagnostics| -> Vec<String> {
            check(text, Some(&doc), std::slice::from_ref(&dir), enabled)
                .into_iter()
                .map(|p| p.message)
                .collect()
        };
        assert_eq!(
            found(&Diagnostics::default()),
            [
                "No heading matches #gone",
                "No heading in sub/other file.md matches #gone",
                "File not found: missing.md",
                "File not found: missing.png",
                "File not found: /sub/no",
            ]
        );
        let images_only = Diagnostics {
            links: false,
            images: true,
        };
        assert_eq!(found(&images_only), ["File not found: missing.png"]);
        fs::remove_dir_all(dir).ok();
    }
}
