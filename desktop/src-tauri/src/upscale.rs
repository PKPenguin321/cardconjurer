//! AI upscaling of card art with Real-ESRGAN (realesrgan-ncnn-vulkan).
//!
//! The app doesn't bundle the upscaler; the user drops the portable release
//! into a `tools` folder. It runs on the GPU through Vulkan, so it works on
//! AMD, Nvidia and Intel graphics.
//!
//! Standard library only, so it can be unit-tested without Tauri.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

/// Model suited to paintings and photos (MTG art). Upscales 4x.
pub const DEFAULT_MODEL: &str = "realesrgan-x4plus";
/// Optional override: path to the upscaler executable or the folder holding it.
pub const TOOL_ENV_VAR: &str = "CARDCONJURER_UPSCALER";
pub const TOOL_EXE: &str = if cfg!(windows) { "realesrgan-ncnn-vulkan.exe" } else { "realesrgan-ncnn-vulkan" };

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
static RUN_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Finds the upscaler. Checks the `CARDCONJURER_UPSCALER` environment
/// variable, then a `tools` folder in each of `search_dirs`: the executable
/// directly in `tools/`, in `tools/realesrgan/`, or in any other folder
/// inside `tools/` (so the release zip can be extracted as-is).
pub fn find_tool(search_dirs: &[&Path]) -> Option<PathBuf> {
    if let Some(value) = std::env::var_os(TOOL_ENV_VAR) {
        let path = PathBuf::from(value);
        for candidate in [path.clone(), path.join(TOOL_EXE)] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for dir in search_dirs {
        let tools = dir.join("tools");
        for candidate in [tools.join(TOOL_EXE), tools.join("realesrgan").join(TOOL_EXE)] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        let Ok(entries) = fs::read_dir(&tools) else { continue };
        let mut subdirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        subdirs.sort();
        if let Some(found) = subdirs.into_iter().map(|d| d.join(TOOL_EXE)).find(|p| p.is_file()) {
            return Some(found);
        }
    }
    None
}

/// Upscales a PNG. Returns the upscaled PNG's bytes.
pub fn run(tool: &Path, input_png: &[u8], model: &str) -> Result<Vec<u8>, String> {
    if !input_png.starts_with(PNG_SIGNATURE) {
        return Err("the art must be sent as a PNG".into());
    }
    if model.is_empty() || !model.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("invalid model name {model:?}"));
    }
    let tool_dir = tool.parent().ok_or("upscaler path has no folder")?;
    let models = tool_dir.join("models");
    if !models.join(format!("{model}.param")).is_file() {
        return Err(format!("model {model} not found in {}", models.display()));
    }

    let work = std::env::temp_dir().join(format!(
        "cardconjurer-upscale-{}-{}",
        std::process::id(),
        RUN_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&work).map_err(|e| format!("couldn't create a temporary folder: {e}"))?;
    let result = run_in(&work, tool, tool_dir, input_png, model);
    let _ = fs::remove_dir_all(&work);
    result
}

fn run_in(work: &Path, tool: &Path, tool_dir: &Path, input_png: &[u8], model: &str) -> Result<Vec<u8>, String> {
    let input = work.join("input.png");
    let output = work.join("output.png");
    fs::write(&input, input_png).map_err(|e| format!("couldn't write the art to a temporary file: {e}"))?;

    let mut command = Command::new(tool);
    command
        .arg("-i").arg(&input)
        .arg("-o").arg(&output)
        .arg("-n").arg(model)
        // Relative on purpose: the tool resolves -m against its own folder, and
        // mangles absolute paths it doesn't recognize (like \\?\C:\...).
        .arg("-m").arg("models")
        .current_dir(tool_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let finished = command.output().map_err(|e| format!("couldn't start {}: {e}", tool.display()))?;

    if !finished.status.success() || !output.is_file() {
        let stderr = String::from_utf8_lossy(&finished.stderr);
        let detail: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
        let detail = detail[detail.len().saturating_sub(3)..].join(" / ");
        return Err(if detail.is_empty() {
            format!("the upscaler exited with {}", finished.status)
        } else {
            format!("the upscaler failed: {detail}")
        });
    }
    fs::read(&output).map_err(|e| format!("couldn't read the upscaled image: {e}"))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-upscale-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A stand-in for the real upscaler: copies -i to -o, or fails.
    fn fake_tool(dir: &Path, script_body: &str) -> PathBuf {
        fs::create_dir_all(dir.join("models")).unwrap();
        fs::write(dir.join("models").join(format!("{DEFAULT_MODEL}.param")), "").unwrap();
        let tool = dir.join(TOOL_EXE);
        fs::write(&tool, format!("#!/bin/sh\n{script_body}\n")).unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        tool
    }

    fn png(extra: &[u8]) -> Vec<u8> {
        [PNG_SIGNATURE, extra].concat()
    }

    #[test]
    fn finds_tool_in_extracted_release_folder() {
        let root = temp_dir("find");
        assert_eq!(find_tool(&[&root]), None);
        let release = root.join("tools").join("realesrgan-ncnn-vulkan-20220424-windows");
        let tool = fake_tool(&release, "exit 0");
        assert_eq!(find_tool(&[Path::new("/nowhere"), &root]), Some(tool));
    }

    #[test]
    fn runs_tool_and_returns_output() {
        let dir = temp_dir("run");
        // Copy the file after -i to the path after -o.
        let tool = fake_tool(&dir, r#"while [ $# -gt 0 ]; do case "$1" in -i) in="$2";; -o) out="$2";; esac; shift; done; cp "$in" "$out""#);
        let input = png(b"art");
        assert_eq!(run(&tool, &input, DEFAULT_MODEL).unwrap(), input);
    }

    #[test]
    fn reports_tool_errors() {
        let dir = temp_dir("fail");
        let tool = fake_tool(&dir, "echo 'vkCreateInstance failed' >&2; exit 1");
        let err = run(&tool, &png(b""), DEFAULT_MODEL).unwrap_err();
        assert!(err.contains("vkCreateInstance failed"), "{err}");
    }

    #[test]
    fn validates_input() {
        let dir = temp_dir("validate");
        let tool = fake_tool(&dir, "exit 0");
        assert!(run(&tool, b"not a png", DEFAULT_MODEL).is_err());
        assert!(run(&tool, &png(b""), "../evil").is_err());
        assert!(run(&tool, &png(b""), "missing-model").unwrap_err().contains("not found"));
    }
}
