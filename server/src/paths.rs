//! How link targets in a document relate to files.

use std::path::{Path, PathBuf};

/// Whether a link target has a scheme or a host, so it is not a local file.
pub fn is_external(target: &str) -> bool {
    let scheme = target.split_once(':').is_some_and(|(scheme, _)| {
        // One letter would be a Windows drive.
        scheme.len() > 1
            && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    });
    scheme || target.starts_with("//")
}

/// Decodes `%20` and the like, leaving malformed sequences as they are.
pub fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%')
            .then(|| text.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(byte) => {
                decoded.push(byte);
                i += 3;
            }
            None => {
                decoded.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// The file a relative link names. A leading `/` means the workspace root.
pub fn locate(document: &Path, roots: &[PathBuf], link: &str) -> Option<PathBuf> {
    let directory = document.parent()?;
    Some(match link.strip_prefix('/') {
        Some(rest) => roots
            .iter()
            .find(|root| document.starts_with(root))
            .map_or(directory, PathBuf::as_path)
            .join(rest),
        None => directory.join(link),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_external_targets_apart() {
        for target in ["https://a.b", "mailto:x@y", "//host/x", "data:image/png,"] {
            assert!(is_external(target), "{target}");
        }
        for target in ["a.md", "../b:c", "C:/x", "#anchor", "/root.md"] {
            assert!(!is_external(target), "{target}");
        }
    }

    #[test]
    fn decodes_percent_sequences() {
        assert_eq!(percent_decode("a%20b%C3%A9%zz%2"), "a bé%zz%2");
    }
}
