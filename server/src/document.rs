//! Text helpers. All offsets exchanged with the browser are UTF-16 code units,
//! which is what both JavaScript strings and LSP positions use.

use tower_lsp::lsp_types::Position;

/// Converts every line ending to `\n`. Browsers do this to `<textarea>` content,
/// so both sides must agree on it. Line/column positions are unaffected.
pub fn normalize(text: String) -> String {
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text
    }
}

/// The byte offset of a UTF-16 offset, or `None` if it is past the end of the
/// text or falls inside a surrogate pair.
pub fn byte_offset(text: &str, utf16: usize) -> Option<usize> {
    let mut units = 0;
    for (byte, c) in text.char_indices() {
        if units >= utf16 {
            return (units == utf16).then_some(byte);
        }
        units += c.len_utf16();
    }
    (units == utf16).then_some(text.len())
}

/// The LSP position of a byte offset that lies on a character boundary.
pub fn position(text: &str, byte: usize) -> Position {
    let before = &text[..byte];
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    Position::new(
        before.matches('\n').count() as u32,
        before[line_start..].encode_utf16().count() as u32,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_line_endings() {
        assert_eq!(normalize("a\r\nb\rc\n".into()), "a\nb\nc\n");
    }

    #[test]
    fn converts_utf16_offsets() {
        let text = "é😀x";
        assert_eq!(byte_offset(text, 0), Some(0));
        assert_eq!(byte_offset(text, 1), Some(2));
        assert_eq!(byte_offset(text, 2), None, "inside a surrogate pair");
        assert_eq!(byte_offset(text, 3), Some(6));
        assert_eq!(byte_offset(text, 4), Some(7));
        assert_eq!(byte_offset(text, 5), None);
    }

    #[test]
    fn positions_count_utf16_columns() {
        let text = "ab\n漢😀z";
        assert_eq!(position(text, 0), Position::new(0, 0));
        assert_eq!(position(text, 3), Position::new(1, 0));
        assert_eq!(position(text, text.len() - 1), Position::new(1, 3));
        assert_eq!(position(text, text.len()), Position::new(1, 4));
    }
}
