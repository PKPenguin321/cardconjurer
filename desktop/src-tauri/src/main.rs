// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod cards;
mod export;
mod setsymbols;
mod upscale;
mod zoom;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cards::CardStore;
use tauri::http::{header, Response};
use tauri::ipc::{InvokeBody, Request};
use tauri::webview::DownloadEvent;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

/// The app's own URL scheme. WebView2 on Windows exposes custom schemes as
/// `http://<scheme>.localhost/`; other platforms use `<scheme>://localhost/`.
const SCHEME: &str = "cc";

type CommandResult<T> = Result<T, String>;

/// Where to look for things that live next to the app (assets, tools).
#[derive(Clone)]
struct AppPaths {
    asset_root: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
}

impl AppPaths {
    fn search_dirs(&self) -> Vec<&Path> {
        [self.asset_root.as_deref(), self.exe_dir.as_deref()].into_iter().flatten().collect()
    }
}

/// Only one upscale runs at a time, so the GPU isn't asked for two at once.
#[derive(Clone, Default)]
struct UpscaleLock(Arc<Mutex<()>>);

// --- saved cards ------------------------------------------------------------

#[tauri::command]
fn cards_list(store: State<'_, CardStore>) -> CommandResult<Vec<String>> {
    store.list().map_err(|e| e.to_string())
}

#[tauri::command]
fn cards_get(store: State<'_, CardStore>, key: String) -> CommandResult<Option<String>> {
    store.get(&key).map_err(|e| e.to_string())
}

/// Returns the file the card was saved to.
#[tauri::command]
fn cards_set(store: State<'_, CardStore>, key: String, data: String) -> CommandResult<String> {
    store.set(&key, &data).map(|path| path.display().to_string()).map_err(|e| e.to_string())
}

#[tauri::command]
fn cards_remove(store: State<'_, CardStore>, key: String) -> CommandResult<()> {
    store.remove(&key).map_err(|e| e.to_string())
}

#[tauri::command]
fn cards_clear(store: State<'_, CardStore>) -> CommandResult<()> {
    store.clear().map_err(|e| e.to_string())
}

/// Where saved cards live, so the UI can tell the user.
#[tauri::command]
fn cards_folder(store: State<'_, CardStore>) -> String {
    store.dir().display().to_string()
}

// --- upscaling ----------------------------------------------------------------

/// Path of the upscaler, or `None` if it isn't installed.
#[tauri::command]
fn upscaler_path(paths: State<'_, AppPaths>) -> Option<String> {
    upscale::find_tool(&paths.search_dirs()).map(|p| p.display().to_string())
}

/// Body: the art as PNG bytes. Optional header `x-model`. Returns PNG bytes.
#[tauri::command]
async fn upscale_image(
    request: Request<'_>,
    paths: State<'_, AppPaths>,
    lock: State<'_, UpscaleLock>,
) -> CommandResult<tauri::ipc::Response> {
    let InvokeBody::Raw(input) = request.body() else {
        return Err("expected the art as PNG bytes".into());
    };
    let input = input.clone();
    let model = header_text(&request, "x-model").unwrap_or_else(|| upscale::DEFAULT_MODEL.to_string());
    let tool = upscale::find_tool(&paths.search_dirs()).ok_or_else(|| {
        format!(
            "the upscaler isn't installed. Extract Real-ESRGAN (realesrgan-ncnn-vulkan) into a \"tools\" folder next to the app, or set {}",
            upscale::TOOL_ENV_VAR
        )
    })?;
    let lock = lock.inner().clone();
    let output = tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        upscale::run(&tool, &input, &model)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(output))
}

// --- exporting ----------------------------------------------------------------

/// Body: image bytes. Headers (percent-encoded): `x-folder`, `x-name`,
/// `x-extension` (png or jpg). Returns the path written.
#[tauri::command]
async fn save_export(request: Request<'_>) -> CommandResult<String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected image bytes".into());
    };
    let bytes = bytes.clone();
    let folder = header_text(&request, "x-folder").ok_or("no export folder given")?;
    let name = header_text(&request, "x-name").unwrap_or_else(|| "card".into());
    let extension = header_text(&request, "x-extension").unwrap_or_else(|| "png".into());
    tauri::async_runtime::spawn_blocking(move || export::save(Path::new(&folder), &name, &extension, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map(|path| path.display().to_string())
        .map_err(|e| e.to_string())
}

/// Saves one of the creator's downloads (a card image, "Download All") to
/// the Downloads folder. Body: the file's bytes. Header `x-name`: the file
/// name, percent-encoded. Returns the path written.
#[tauri::command]
async fn save_download(app: AppHandle, request: Request<'_>) -> CommandResult<String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the file's bytes".into());
    };
    let bytes = bytes.clone();
    let name = header_text(&request, "x-name").unwrap_or_else(|| "card.png".into());
    let folder = app.path().download_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (stem, extension) = export::split_file_name(&name);
        export::save(&folder, stem, extension, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
    .map(|path| path.display().to_string())
    .map_err(|e| e.to_string())
}

/// Saves a set symbol fetched online into the assets folder
/// (img/setSymbols/cache), so it's available offline next time.
/// Body: PNG bytes. Headers: `x-set`, `x-rarity`.
#[tauri::command]
async fn cache_set_symbol(request: Request<'_>, paths: State<'_, AppPaths>) -> CommandResult<String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected PNG bytes".into());
    };
    let bytes = bytes.clone();
    let set_code = header_text(&request, "x-set").ok_or("no set code given")?;
    let rarity = header_text(&request, "x-rarity").ok_or("no rarity given")?;
    let root = paths.asset_root.clone().ok_or("the assets folder wasn't found")?;
    tauri::async_runtime::spawn_blocking(move || setsymbols::save(&root, &set_code, &rarity, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map(|path| path.display().to_string())
        .map_err(|e| e.to_string())
}

/// Default batch export folder: Pictures\Card Conjurer.
#[tauri::command]
fn default_export_folder(app: AppHandle) -> CommandResult<String> {
    let base = app
        .path()
        .picture_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|e| e.to_string())?;
    Ok(base.join("Card Conjurer").display().to_string())
}

/// Opens a folder in Explorer (creating it if needed).
#[tauri::command]
fn open_folder(path: String) -> CommandResult<()> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err("the folder must be a full path".into());
    }
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    let opener = if cfg!(windows) { "explorer" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(opener).arg(&path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// --- zoom -----------------------------------------------------------------------

fn zoom_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|dir| dir.join("zoom.txt")).map_err(|e| e.to_string())
}

/// The saved zoom level (1.0 = 100%).
#[tauri::command]
fn get_zoom(app: AppHandle) -> f64 {
    zoom_file(&app).map(|path| zoom::load(&path)).unwrap_or(zoom::DEFAULT)
}

/// Zooms the window and remembers the level. Returns the level applied.
#[tauri::command]
fn set_zoom(app: AppHandle, window: tauri::WebviewWindow, level: f64) -> CommandResult<f64> {
    let level = zoom::clamp(level);
    window.set_zoom(level).map_err(|e| e.to_string())?;
    zoom::save(&zoom_file(&app)?, level).map_err(|e| e.to_string())?;
    Ok(level)
}

/// Reads a percent-encoded header (so non-ASCII card names survive).
fn header_text(request: &Request<'_>, name: &str) -> Option<String> {
    let raw = request.headers().get(name)?.to_str().ok()?;
    assets::percent_decode(raw).filter(|s| !s.is_empty())
}

fn main() {
    let exe = std::env::current_exe().ok();
    let build_repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let asset_root = assets::find_root(exe.as_deref(), &build_repo).map(|p| assets::without_verbatim_prefix(p.canonicalize().unwrap_or(p)));
    match &asset_root {
        Some(root) => println!("Serving CardConjurer files from {}", root.display()),
        None => eprintln!("CardConjurer files not found; set {}", assets::ASSETS_ENV_VAR),
    }
    let paths = AppPaths {
        asset_root: asset_root.clone(),
        exe_dir: exe.as_deref().and_then(Path::parent).map(|dir| assets::without_verbatim_prefix(dir.to_path_buf())),
    };
    let served_root: Arc<Option<PathBuf>> = Arc::new(asset_root);

    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol(SCHEME, move |_ctx, request, responder| {
            let root = Arc::clone(&served_root);
            let path = request.uri().path().to_string();
            // Read files off the UI thread; frame images can be several MB each.
            tauri::async_runtime::spawn_blocking(move || {
                let asset = assets::serve(root.as_ref().as_deref(), &path);
                let response = Response::builder()
                    .status(asset.status)
                    .header(header::CONTENT_TYPE, asset.content_type)
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(asset.body)
                    .expect("valid response");
                responder.respond(response);
            });
        })
        .manage(paths)
        .manage(UpscaleLock::default())
        .invoke_handler(tauri::generate_handler![
            cards_list,
            cards_get,
            cards_set,
            cards_remove,
            cards_clear,
            cards_folder,
            upscaler_path,
            upscale_image,
            save_export,
            save_download,
            cache_set_symbol,
            default_export_folder,
            open_folder,
            get_zoom,
            set_zoom
        ])
        .setup(|app| {
            let cards_dir = app.path().app_data_dir()?.join("cards");
            app.manage(CardStore::new(cards_dir)?);

            let start_url = if cfg!(windows) {
                format!("http://{SCHEME}.localhost/")
            } else {
                format!("{SCHEME}://localhost/")
            };
            // Tell the page where downloads (card images, "Download All") were saved.
            let last_download: Arc<Mutex<Option<PathBuf>>> = Arc::default();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol(start_url.parse()?))
                .title("Card Conjurer")
                .inner_size(1440.0, 960.0)
                .min_inner_size(900.0, 600.0)
                .on_download(move |webview, event| {
                    match event {
                        DownloadEvent::Requested { destination, .. } => {
                            *last_download.lock().unwrap_or_else(|p| p.into_inner()) = Some(destination.clone());
                        }
                        DownloadEvent::Finished { path, success, .. } => {
                            let requested = last_download.lock().unwrap_or_else(|p| p.into_inner()).take();
                            let shown = path.or(requested).map(|p| p.display().to_string()).unwrap_or_default();
                            let name = if success { "cc-download-finished" } else { "cc-download-failed" };
                            if let Err(err) = webview.emit(name, shown) {
                                eprintln!("Couldn't report the download: {err}");
                            }
                        }
                        _ => {}
                    }
                    true // allow the download
                })
                .build()?;
            // Apply the saved zoom before the page shows, so it doesn't jump.
            let level = zoom_file(app.handle()).map(|path| zoom::load(&path)).unwrap_or(zoom::DEFAULT);
            if let Err(err) = window.set_zoom(level) {
                eprintln!("Couldn't set the zoom level: {err}");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Card Conjurer");
}
