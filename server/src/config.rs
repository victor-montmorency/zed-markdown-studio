//! User settings (`lsp.markdown-studio-lsp.settings` in Zed).

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Config {
    pub preview: Preview,
    pub diagnostics: Diagnostics,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct Diagnostics {
    /// Warn about links to missing files and headings.
    pub links: bool,
    /// Warn about missing images.
    pub images: bool,
}

impl Default for Diagnostics {
    fn default() -> Self {
        Self {
            links: true,
            images: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct Preview {
    /// First port to try; the next ten are fallbacks. `0` picks any free port.
    pub port: u16,
    /// Open the editor when the first Markdown file is opened.
    pub open_on_start: bool,
    /// Launch a browser. When `false` the URL is only written to the log.
    pub open_browser: bool,
    /// Scroll the editor to Zed's cursor.
    pub follow_cursor: bool,
    /// Where pasted images are saved, relative to the document's directory.
    pub image_dir: String,
}

impl Default for Preview {
    fn default() -> Self {
        Self {
            port: 7878,
            open_on_start: false,
            open_browser: true,
            follow_cursor: true,
            image_dir: "assets".into(),
        }
    }
}

impl Config {
    /// `None` when there are no settings or they are invalid.
    pub fn parse(value: Value) -> Option<Self> {
        if !value.is_object() {
            return None;
        }
        serde_json::from_value(value).ok()
    }
}
