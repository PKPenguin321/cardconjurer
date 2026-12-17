// Downloads: "Download your card" (PNG and JPEG) and "Download All" hand the
// file's bytes (a Blob) to desktopDownload(), and the app saves them straight
// into the Downloads folder, so it can say exactly where each file went.
// Existing files are never overwritten: a repeat becomes "Name (2).png".
//
// (The website instead builds a data: URL, the whole image written out as
// text inside a link, and "clicks" it. Chromium caps URLs at about 2 MB, so
// full-quality PNGs silently failed to download that way.)
//
// Any other download still goes through the webview; the Rust side reports
// where those were saved, too.
(function () {
	'use strict';

	var tauri = window.__TAURI__;
	if (!tauri) {
		return;
	}

	// Resolves with the saved path, or null if it wasn't saved by the app.
	window.desktopDownload = async function (blob, fileName) {
		try {
			var bytes = new Uint8Array(await blob.arrayBuffer());
			var path = await tauri.core.invoke('save_download', bytes, {
				headers: { 'x-name': encodeURIComponent(fileName) }
			});
			notify('Saved to ' + escapeHtml(path), 6);
			return path;
		} catch (error) {
			var message = String(error && error.message || error);
			if (/not found/i.test(message) && /save_download/.test(message)) {
				// An older app build without save_download: let the webview download it.
				browserDownload(blob, fileName);
				return null;
			}
			notify('Saving "' + escapeHtml(fileName) + '" failed: ' + escapeHtml(message), 10);
			return null;
		}
	};

	function browserDownload(blob, fileName) {
		var url = URL.createObjectURL(blob);
		var link = document.createElement('a');
		link.download = fileName;
		link.href = url;
		document.body.appendChild(link);
		link.click();
		link.remove();
		setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
	}

	if (tauri.event) {
		tauri.event.listen('cc-download-finished', function (event) {
			notify(event.payload ? 'Saved to ' + escapeHtml(event.payload) : 'Download saved.', 6);
		});
		tauri.event.listen('cc-download-failed', function (event) {
			notify('The download failed' + (event.payload ? ' (' + escapeHtml(event.payload) + ')' : '') + '.', 8);
		});
	}
})();
