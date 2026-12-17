//! Saving files to a folder: batch-exported card images, and the creator's
//! downloads (card images, "Download All"), which go to the Downloads folder.
//!
//! Standard library only, so it can be unit-tested without Tauri.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const MAX_STEM_CHARS: usize = 120;
const WINDOWS_RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Saves `bytes` as `<folder>/<name>.<extension>`, never overwriting: if the
/// name is taken, adds " (2)", " (3)" and so on. Returns the path written.
pub fn save(folder: &Path, name: &str, extension: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    if !folder.is_absolute() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "the export folder must be a full path, like C:\\Users\\You\\Pictures"));
    }
    let extension = match extension.to_ascii_lowercase().as_str() {
        "png" => "png",
        "jpg" | "jpeg" => "jpg",
        "cardconjurer" => "cardconjurer",
        "json" => "json",
        other => return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("unsupported image type {other:?}"))),
    };
    fs::create_dir_all(folder)?;
    let stem = file_stem_for(name);
    for n in 1..10_000 {
        let file_name = if n == 1 { format!("{stem}.{extension}") } else { format!("{stem} ({n}).{extension}") };
        let path = folder.join(file_name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                if let Err(err) = file.write_all(bytes).and_then(|_| file.sync_all()) {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err(err);
                }
                return Ok(path);
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "too many files with this name"))
}

/// Splits "Fire // Ice.png" into ("Fire // Ice", "png"). Only the text after
/// the last dot counts as the extension, so slashes in card names are kept
/// for `file_stem_for` to clean up.
pub fn split_file_name(name: &str) -> (&str, &str) {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() && !extension.is_empty() && !extension.contains(['/', '\\', ' ']) => {
            (stem, extension)
        }
        _ => (name, ""),
    }
}

/// A card name turned into a Windows-safe file name (without extension).
pub fn file_stem_for(name: &str) -> String {
    let mut stem: String = name
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .take(MAX_STEM_CHARS)
        .collect();
    while stem.ends_with(' ') || stem.ends_with('.') {
        stem.pop();
    }
    let stem = stem.trim_start().to_string();
    if stem.is_empty() {
        return "card".into();
    }
    let base = stem.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    if WINDOWS_RESERVED.contains(&base.as_str()) {
        return format!("_{stem}");
    }
    stem
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-export-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn saves_without_overwriting() {
        let dir = temp_dir("save");
        let a = save(&dir, "Lightning Bolt", "png", b"1").unwrap();
        let b = save(&dir, "Lightning Bolt", "png", b"2").unwrap();
        let c = save(&dir, "Lightning Bolt", "jpeg", b"3").unwrap();
        assert_eq!(a.file_name().unwrap(), "Lightning Bolt.png");
        assert_eq!(b.file_name().unwrap(), "Lightning Bolt (2).png");
        assert_eq!(c.file_name().unwrap(), "Lightning Bolt.jpg");
        assert_eq!(fs::read(&a).unwrap(), b"1");
        assert_eq!(fs::read(&b).unwrap(), b"2");
    }

    #[test]
    fn rejects_bad_input() {
        let dir = temp_dir("bad");
        assert!(save(Path::new("relative/folder"), "x", "png", b"").is_err());
        assert!(save(&dir, "x", "exe", b"").is_err());
    }

    #[test]
    fn splits_file_names() {
        assert_eq!(split_file_name("Fire // Ice.png"), ("Fire // Ice", "png"));
        assert_eq!(split_file_name("saved-cards.cardconjurer"), ("saved-cards", "cardconjurer"));
        assert_eq!(split_file_name("Mr. Orfeo, the Boulder.jpeg"), ("Mr. Orfeo, the Boulder", "jpeg"));
        assert_eq!(split_file_name("no extension"), ("no extension", ""));
        assert_eq!(split_file_name("Dr. Who"), ("Dr. Who", ""));
        let dir = temp_dir("download");
        let (stem, ext) = split_file_name("Fire // Ice.png");
        assert_eq!(save(&dir, stem, ext, b"x").unwrap().file_name().unwrap(), "Fire __ Ice.png");
        assert!(save(&dir, "saved-cards", "cardconjurer", b"[]").is_ok());
    }

    #[test]
    fn makes_windows_safe_names() {
        assert_eq!(file_stem_for("Fire // Ice"), "Fire __ Ice");
        assert_eq!(file_stem_for("What?*"), "What__");
        assert_eq!(file_stem_for("Trailing... "), "Trailing");
        assert_eq!(file_stem_for("CON"), "_CON");
        assert_eq!(file_stem_for("con.txt"), "_con.txt");
        assert_eq!(file_stem_for("Console"), "Console");
        assert_eq!(file_stem_for("   "), "card");
        assert_eq!(file_stem_for("Lim-Dûl the Necromancer"), "Lim-Dûl the Necromancer");
    }
}
