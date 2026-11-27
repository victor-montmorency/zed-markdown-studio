//! Local images: showing those the document refers to, and saving pasted ones.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Larger uploads are refused.
pub const MAX_UPLOAD: usize = 20 * 1024 * 1024;

/// The content type of an image file, judged by its name.
pub fn content_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

/// The extension for image data, judged by its first bytes. SVG is left out:
/// it can carry scripts.
fn sniff(data: &[u8]) -> Option<&'static str> {
    match data {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        [_, _, _, _, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f', ..] => Some("avif"),
        [b'B', b'M', ..] => Some("bmp"),
        _ => None,
    }
}

/// The image file that `link` in a document names. It must lie inside the
/// workspace or the document's directory, after following symlinks. A link
/// starting with `/` is relative to the workspace root.
pub fn resolve(document: &Path, roots: &[PathBuf], link: &str) -> Option<PathBuf> {
    let directory = document.parent()?;
    let root = roots.iter().find(|root| document.starts_with(root));
    let target = match link.strip_prefix('/') {
        Some(rest) => root.map_or(directory, PathBuf::as_path).join(rest),
        None => directory.join(link),
    };
    let target = target.canonicalize().ok()?;
    let allowed = [Some(directory), root.map(PathBuf::as_path)]
        .into_iter()
        .flatten()
        .filter_map(|dir| dir.canonicalize().ok())
        .any(|dir| target.starts_with(dir));
    (allowed && target.is_file() && content_type(&target).is_some()).then_some(target)
}

#[derive(Debug)]
pub enum SaveError {
    NotAnImage,
    BadDirectory,
    Io(io::Error),
}

impl From<io::Error> for SaveError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// A safe file name stem from whatever the browser suggests.
fn stem(name: &str) -> String {
    // Cut the extension, which is judged from the data instead.
    let name = match name.rsplit_once('.') {
        Some((stem, extension)) if !extension.contains(['/', '\\']) => stem,
        _ => name,
    };
    let mut stem = String::new();
    for c in name.chars().take(60) {
        if c.is_alphanumeric() || c == '_' {
            stem.push(c);
        } else if !stem.is_empty() && !stem.ends_with('-') {
            stem.push('-');
        }
    }
    let stem = stem.trim_end_matches('-');
    // What browsers call a pasted screenshot says nothing, so date it.
    if stem.is_empty() || stem == "image" {
        let seconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        format!("image-{seconds}")
    } else {
        stem.to_owned()
    }
}

/// Saves an uploaded image under `image_dir`, never replacing a file. Returns
/// the path to write in the document.
pub fn save(
    document: &Path,
    image_dir: &str,
    name: &str,
    data: &[u8],
) -> Result<String, SaveError> {
    let extension = sniff(data).ok_or(SaveError::NotAnImage)?;
    // Only plain names, so the setting cannot point outside the directory.
    let parts: Vec<&str> = Path::new(image_dir)
        .components()
        .filter(|c| *c != Component::CurDir)
        .map(|c| match c {
            Component::Normal(part) => part.to_str().ok_or(SaveError::BadDirectory),
            _ => Err(SaveError::BadDirectory),
        })
        .collect::<Result<_, _>>()?;
    let base = document.parent().ok_or(SaveError::BadDirectory)?;
    let directory = parts.iter().fold(base.to_owned(), |dir, p| dir.join(p));
    fs::create_dir_all(&directory)?;

    let stem = stem(name);
    for n in 0..1000 {
        let suffix = if n == 0 {
            String::new()
        } else {
            format!("-{n}")
        };
        let file_name = format!("{stem}{suffix}.{extension}");
        let mut options = OpenOptions::new();
        match options
            .write(true)
            .create_new(true)
            .open(directory.join(&file_name))
        {
            Ok(mut file) => {
                file.write_all(data)?;
                let mut link = parts.clone();
                link.push(&file_name);
                return Ok(link.join("/"));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Err(io::Error::from(io::ErrorKind::AlreadyExists).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";

    /// An empty directory removed when dropped.
    struct Dir(PathBuf);

    impl Dir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("mds-{name}-{}", std::process::id()));
            fs::remove_dir_all(&path).ok();
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }

    #[test]
    fn serves_only_images_inside_the_workspace() {
        let dir = Dir::new("resolve");
        let root = dir.0.join("project");
        fs::create_dir_all(root.join("docs")).unwrap();
        for file in [
            "project/logo.png",
            "project/docs/a.png",
            "project/secret.txt",
            "out.png",
        ] {
            fs::write(dir.0.join(file), PNG).unwrap();
        }
        let doc = root.join("docs/readme.md");
        let roots = vec![root.clone()];
        let found = |link| resolve(&doc, &roots, link).is_some();

        assert!(found("a.png"));
        assert!(found("../logo.png"));
        assert!(found("/logo.png"));
        assert!(!found("../../out.png"));
        assert!(!found("../secret.txt"));
        assert!(!found("missing.png"));
        let outside = dir.0.join("out.png");
        assert!(!found(outside.to_str().unwrap()));
        // Without a workspace only the document's directory is open.
        assert!(resolve(&doc, &[], "../logo.png").is_none());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("docs/link.png")).unwrap();
            assert!(!found("link.png"));
        }
    }

    #[test]
    fn saves_without_overwriting() {
        let dir = Dir::new("save");
        let doc = dir.0.join("readme.md");
        let save = |name| save(&doc, "assets", name, PNG).unwrap();
        assert_eq!(save("My Shot.PNG"), "assets/My-Shot.png");
        assert_eq!(save("My Shot.png"), "assets/My-Shot-1.png");
        assert_eq!(save("../../etc/pass wd"), "assets/etc-pass-wd.png");
        assert!(save("image.png").starts_with("assets/image-"));
        assert!(dir.0.join("assets/My-Shot-1.png").is_file());
    }

    #[test]
    fn refuses_other_data_and_directories() {
        let dir = Dir::new("refuse");
        let doc = dir.0.join("readme.md");
        assert!(matches!(
            save(&doc, "assets", "a.png", b"<svg/>"),
            Err(SaveError::NotAnImage)
        ));
        for image_dir in ["../out", "/tmp", "a/../../b"] {
            assert!(matches!(
                save(&doc, image_dir, "a.png", PNG),
                Err(SaveError::BadDirectory)
            ));
        }
    }
}
