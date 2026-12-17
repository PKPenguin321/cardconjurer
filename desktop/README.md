# Card Conjurer Desktop

A Windows desktop app for the CardConjurer card creator, built with
[Tauri 2](https://tauri.app) (Rust backend, the system's WebView2 for the UI).

- **Offline:** frames, fonts and scripts are served from disk through the
  app's own `cc://` URL scheme. Only the optional Scryfall import and
  set-symbol lookups use the internet.
- **No 5 MB limit:** saved cards are files on disk, not browser localStorage.
- **Creator only:** the home page, menu and other tools are left out.

## Requirements (Windows)

1. Rust via [rustup](https://rustup.rs), MSVC toolchain (the default on Windows).
2. Visual Studio Build Tools with the "Desktop development with C++" workload.
3. WebView2, which is already installed on Windows 10 and 11.

## Run and build

From `desktop/src-tauri`:

```
cargo run                 # debug build, opens the app
cargo build --release     # optimized build: target/release/cardconjurer-desktop.exe
cargo test                # storage and file-serving tests
```

No Node.js or Tauri CLI needed. (The Tauri CLI, `cargo install tauri-cli`,
only matters later for making an installer.)

## Packaging

From `desktop`, in PowerShell:

```
.\package.ps1          # builds desktop\release\Card Conjurer\
.\package.ps1 -Zip     # same, plus Card Conjurer.zip
.\package.ps1 -SkipBuild   # refresh the assets only
```

The result is a portable folder: `Card Conjurer.exe` plus an `assets` folder
holding only what the creator uses (css, js, img, fonts, creator, core,
local_art, desktop\web). Release builds don't open a console window. Run the
exe from anywhere; it doesn't need installing. Windows 10 and 11 already have
WebView2. Saved cards stay in `%APPDATA%`, so replacing the folder with a newer
build keeps them.

If PowerShell refuses to run the script, run it once with:
`powershell -ExecutionPolicy Bypass -File .\package.ps1`

The app finds the CardConjurer files by looking, in order, at:

1. the `CARDCONJURER_ASSETS` environment variable,
2. the folder the .exe is in, its parent folders, and an `assets` folder next to any of them,
3. the repo it was built from.

So running the .exe from `target/release` inside the repo just works.

## How it fits together

| Path | What it does |
| --- | --- |
| `src-tauri/src/main.rs` | Opens the window, registers the `cc://` scheme and the card commands. |
| `src-tauri/src/assets.rs` | Serves repo files; `/` is `web/shell.html` with `creator/index.html` inserted. |
| `src-tauri/src/cards.rs` | Saved cards, one JSON file each. |
| `web/shell.html` | The page around the creator (styles, theme, notifications). |
| `web/card-store.js` | `cardStore`, used by `js/creator-23.js` for saving and loading cards. |
| `web/history.js` | Undo/redo: snapshots of `card` after each edit, plus the bar under the preview and Ctrl+Z / Ctrl+Y. |
| `web/upscale.js` | "Upscale Art" button (Art tab). |
| `web/batch.js` | Batch export (Import/Save tab). |
| `src-tauri/src/upscale.rs` | Runs Real-ESRGAN on the art. |
| `src-tauri/src/export.rs` | Saves batch-exported images to a folder. |
| `web/holostamp.js` | "Add a holo stamp to rares and mythics" import option. |
| `web/desktop.css` | Styles for the desktop-only additions. |

Changes to `js/creator-23.js` are marked `// DESKTOP`. They replace its
localStorage card storage with `cardStore`. Settings such as auto-fit
still use localStorage, since they're tiny.

## Zoom

The app opens at 80% zoom, so the whole card fits on a 1080p screen. Change it
with Ctrl+= and Ctrl+- (or Ctrl+mouse wheel); Ctrl+0 goes back to 80%. The
level is saved in `%APPDATA%\com.cardconjurer.desktop\zoom.txt`.

## Upscaling art

"Upscale Art" (Art tab) and the batch export's upscale option use
[Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN), which runs on the
graphics card (AMD, Nvidia or Intel, through Vulkan). It isn't bundled:

1. Download `realesrgan-ncnn-vulkan-20220424-windows.zip` from the
   [v0.2.5.0 release](https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0).
2. Extract it into a `tools` folder at the repo root, so you have
   `tools\realesrgan-ncnn-vulkan-20220424-windows\realesrgan-ncnn-vulkan.exe`
   with its `models` folder beside it. (`tools\realesrgan\` works too.)

`tools/` is git-ignored, and `package.ps1` copies it into the app's `assets`
folder when it's there. You can also point `CARDCONJURER_UPSCALER` at the
executable. It uses the `realesrgan-x4plus` model (4x, made for photos and
paintings). The zoom is divided by the same factor, so the art keeps its place
on the card. Art already drawn at 100% zoom or smaller is left alone, since
upscaling can't make it sharper.

The Strength slider mixes the AI result with a plain, smooth enlargement of the
original: 100% is the AI result alone, lower keeps more of the painting's
brushwork where the AI smooths it away. After upscaling, changing the strength
re-mixes the art immediately, without running the AI again. Batch export uses
the same setting.

## Batch export

Import/Save tab, under "Batch export". Enter card names, one per line
(decklist lines like `4 Lightning Bolt (M10) 146` work). Each card is
imported from Scryfall with your current import settings, optionally given
one frame style and upscaled art, then saved as PNG or JPEG (quality 0.92) to
the folder, which defaults to `Pictures\Card Conjurer`. Existing files are
never overwritten; repeats get ` (2)`, ` (3)` and so on. A line can name a printing with a set code and optional collector number,
like `Six (MH3) 169`. For lines without one, the batch picks a printing by
frame (Regular by default; or borderless, extended art, showcase, full art,
any) and age (newest or oldest). It prefers normal set releases over Secret
Lair, promos and Arena-only versions, and falls back to the closest match if
there's no printing of that kind. The status line shows each step (with a
timer), and each result says which printing was used. To get the set,
number, rarity and copyright year from each printing, tick "Enable imports"
under "Enable importing collector information" in the Collector tab.

The batch works ahead: it looks up every card's printing in the background
and, with upscaling on, upscales upcoming cards' art on the graphics card
while earlier cards are drawn and saved (up to 3 finished upscales waiting,
about 8 MB each). The status line shows how many are upscaled ahead.

All requests to Scryfall's API, from the creator and the batch, are spaced to
stay within Scryfall's published limits: searches at least 550 ms apart (their
limit is 2 per second) and other API calls at least 100 ms apart. Card images
come from `cards.scryfall.io`, which has no limit.

## Holo stamps

With "Add a holo stamp to rares and mythics" ticked (Import/Save tab), an
imported rare or mythic gets the holo stamp in its frame's color (both colors,
split, on hybrid frames), and commons and uncommons get none. It runs after
auto-frame has finished, and batch export waits for it. It works with regular
M15 frames (including snow and Nyx), Universes Beyond, Accurate Universes
Beyond, and etched frames; other frames are left alone, as are stamps added by
hand like the Gray or Gold ones.

## Set symbols for newer sets

The bundled set symbols stop around Outlaws of Thunder Junction (2024). For a
newer set, if the bundled image is missing, the app tries a copy it saved
earlier, then hexproof.io, then Scryfall's set icon colored by rarity. Whatever
it finds online is saved to `img/setSymbols/cache/` in the assets folder, so it
works offline afterwards. The type line's text box ends just before the set
symbol, so long type lines shrink instead of running under it.

## Saved cards

Saving a card, and downloading a card image or "Download All", shows a
"Saved to ..." notice with the file's location.

Saved cards are stored in `%APPDATA%\com.cardconjurer.desktop\cards\`, one
`.json` file per card. Each file has the same `{"key": ..., "data": ...}`
shape as an entry in the website's "Download All" export.

To bring cards over from the website: on the website, use
**Download All** under saved cards. Then in the app, choose that file with
the upload button under **Download All**.
