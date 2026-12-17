//! The window's zoom level, saved between launches in a small text file.
//!
//! Standard library only, so it can be unit-tested without Tauri.

use std::fs;
use std::io;
use std::path::Path;

/// 80%: at 100% the creator is big enough that the card doesn't fit on a
/// 1080p screen.
pub const DEFAULT: f64 = 0.8;
pub const MIN: f64 = 0.3;
pub const MAX: f64 = 3.0;

pub fn clamp(level: f64) -> f64 {
    if level.is_finite() { level.clamp(MIN, MAX) } else { DEFAULT }
}

/// The saved zoom level, or the default if there isn't a valid one.
pub fn load(path: &Path) -> f64 {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| text.trim().parse::<f64>().ok())
        .filter(|level| level.is_finite())
        .map(clamp)
        .unwrap_or(DEFAULT)
}

pub fn save(path: &Path, level: f64) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(path, format!("{}\n", clamp(level)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_loads_and_clamps() {
        let dir = std::env::temp_dir().join(format!("cc-zoom-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("zoom.txt");
        assert_eq!(load(&path), DEFAULT);
        save(&path, 0.67).unwrap();
        assert_eq!(load(&path), 0.67);
        save(&path, 10.0).unwrap();
        assert_eq!(load(&path), MAX);
        fs::write(&path, "garbage").unwrap();
        assert_eq!(load(&path), DEFAULT);
        assert_eq!(clamp(f64::NAN), DEFAULT);
        assert_eq!(clamp(0.1), MIN);
    }
}
