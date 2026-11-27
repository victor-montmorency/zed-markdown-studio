//! What the editing tools need to know about a Markdown document.

use std::collections::HashMap;
use std::ops::Range;

use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

#[derive(Debug)]
pub struct Heading {
    pub level: usize,
    pub text: String,
    /// The anchor GitHub gives this heading.
    pub slug: String,
    /// Byte range of the heading in the document.
    pub range: Range<usize>,
}

#[derive(Debug)]
pub struct Link {
    pub target: String,
    pub image: bool,
    pub range: Range<usize>,
}

#[derive(Debug, Default)]
pub struct Outline {
    pub headings: Vec<Heading>,
    pub links: Vec<Link>,
    /// Anchors declared in HTML, as in `<a name="x">`.
    pub html_anchors: Vec<String>,
    /// HTML comments, with their trimmed content.
    pub comments: Vec<(String, Range<usize>)>,
    pub tables: Vec<Range<usize>>,
    pub code_blocks: Vec<Range<usize>>,
}

impl Outline {
    pub fn has_anchor(&self, anchor: &str) -> bool {
        self.headings.iter().any(|h| h.slug == anchor)
            || self.html_anchors.iter().any(|a| a == anchor)
    }

    pub fn find_heading(&self, anchor: &str) -> Option<&Heading> {
        self.headings.iter().find(|h| h.slug == anchor)
    }
}

pub fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_MATH
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
}

pub fn slug(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter_map(|c| match c {
            ' ' => Some('-'),
            '-' | '_' => Some(c),
            c if c.is_alphanumeric() => Some(c),
            _ => None,
        })
        .collect()
}

/// The values of `id="…"` and `name="…"` attributes.
fn html_anchors(html: &str, found: &mut Vec<String>) {
    for attribute in [" id=", " name="] {
        for (at, _) in html.match_indices(attribute) {
            let value = &html[at + attribute.len()..];
            let Some(quote) = value.chars().next().filter(|c| matches!(c, '"' | '\'')) else {
                continue;
            };
            if let Some((value, _)) = value[1..].split_once(quote) {
                found.push(value.to_owned());
            }
        }
    }
}

pub fn outline(text: &str) -> Outline {
    let mut outline = Outline::default();
    let mut heading: Option<(usize, String, Range<usize>)> = None;
    let mut used: HashMap<String, usize> = HashMap::new();

    for (event, range) in Parser::new_ext(text, options()).into_offset_iter() {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                heading = Some((level as usize, String::new(), range));
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((level, text, heading_range)) = heading.take() {
                    let base = slug(text.trim());
                    // A repeated heading gets a numbered anchor.
                    let seen = used.entry(base.clone()).or_default();
                    let slug = match *seen {
                        0 => base,
                        n => format!("{base}-{n}"),
                    };
                    *seen += 1;
                    outline.headings.push(Heading {
                        level,
                        text: text.trim().to_owned(),
                        slug,
                        range: heading_range,
                    });
                }
            }
            Event::Text(t) | Event::Code(t) | Event::InlineMath(t) => {
                if let Some((_, text, _)) = &mut heading {
                    text.push_str(&t);
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                if let Some((_, text, _)) = &mut heading {
                    text.push(' ');
                }
            }
            Event::Start(Tag::Link { dest_url, .. }) => outline.links.push(Link {
                target: dest_url.into_string(),
                image: false,
                range,
            }),
            Event::Start(Tag::Image { dest_url, .. }) => outline.links.push(Link {
                target: dest_url.into_string(),
                image: true,
                range,
            }),
            Event::Start(Tag::Table(_)) => outline.tables.push(range),
            Event::Start(Tag::CodeBlock(_)) => outline.code_blocks.push(range),
            Event::Html(html) | Event::InlineHtml(html) => {
                html_anchors(&html, &mut outline.html_anchors);
                let comment = html
                    .trim()
                    .strip_prefix("<!--")
                    .and_then(|c| c.strip_suffix("-->"));
                if let Some(comment) = comment {
                    outline.comments.push((comment.trim().to_owned(), range));
                }
            }
            _ => {}
        }
    }
    outline
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_headings_like_github() {
        let outline = outline("# A *b* `c_d`!\n## Ünï-code 2.0\n## A b c_d\n");
        let slugs: Vec<_> = outline.headings.iter().map(|h| h.slug.as_str()).collect();
        assert_eq!(slugs, ["a-b-c_d", "ünï-code-20", "a-b-c_d-1"]);
    }

    #[test]
    fn ignores_code_and_front_matter() {
        let outline = outline("---\n# x: y\n---\n\n```\n# no\n[a](b)\n```\n<a name=\"z\"></a>\n");
        assert!(outline.headings.is_empty() && outline.links.is_empty());
        assert!(outline.has_anchor("z"));
    }
}
