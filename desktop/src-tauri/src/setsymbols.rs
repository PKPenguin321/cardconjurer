//! Saves set symbols fetched online (for sets newer than the bundled ones)
//! into the assets folder, at img/setSymbols/cache/<set>-<rarity>.png, so the
//! creator finds them offline next time.
//!
//! Standard library only, so it can be unit-tested without Tauri.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_BYTES: usize = 4 * 1024 * 1024;

/// Where a cached symbol lives, or None if the set code or rarity isn't a
/// plain short code (so nothing can be written outside the cache folder).
pub fn cache_path(asset_root: &Path, set_code: &str, rarity: &str) -> Option<PathBuf> {
    let valid = |text: &str, max: usize| {
        !text.is_empty() && text.len() <= max && text.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    };
    if !valid(set_code, 8) || !valid(rarity, 8) {
        return None;
    }
    Some(asset_root.join("img").join("setSymbols").join("cache").join(format!("{set_code}-{rarity}.png")))
}

/// Saves a PNG set symbol. Returns the path written.
pub fn save(asset_root: &Path, set_code: &str, rarity: &str, png: &[u8]) -> io::Result<PathBuf> {
    let path = cache_path(asset_root, set_code, rarity)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid set code or rarity"))?;
    if !png.starts_with(PNG_SIGNATURE) || png.len() > MAX_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a PNG set symbol"));
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("png.tmp");
    fs::write(&tmp, png)?;
    fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(extra: &[u8]) -> Vec<u8> {
        [PNG_SIGNATURE, extra].concat()
    }

    #[test]
    fn saves_and_overwrites() {
        let root = std::env::temp_dir().join(format!("cc-setsymbol-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let path = save(&root, "eoe", "r", &png(b"1")).unwrap();
        assert!(path.ends_with("img/setSymbols/cache/eoe-r.png"));
        save(&root, "eoe", "r", &png(b"2")).unwrap();
        assert_eq!(fs::read(&path).unwrap(), png(b"2"));
    }

    #[test]
    fn rejects_bad_input() {
        let root = Path::new("/tmp/cc-setsymbol-unused");
        for (code, rarity) in [("../x", "r"), ("eoe", "r/../../a"), ("", "r"), ("EOE", "r"), ("eoe", ""), ("toolongcode", "r")] {
            assert!(cache_path(root, code, rarity).is_none(), "{code} {rarity}");
        }
        assert!(save(Path::new("/tmp"), "eoe", "r", b"<svg/>").is_err());
    }
}
