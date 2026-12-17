// "Upscale Art" (Art tab). Sends the card's art to Real-ESRGAN through the
// Rust side, swaps in the 4x result, and divides the zoom by the same factor
// so the art keeps exactly the same position and size on the card.
//
// Strength mixes the AI result with a plain (smooth) enlargement of the
// original: 100% is the AI result alone, lower keeps more of the original
// painting's texture. After an upscale, changing the strength re-mixes the
// result right away, without running the AI again.
//
// Also used by batch export (batch.js) via window.upscaleArt({quiet: true}),
// optionally with precomputed: {source, output}: art batch export upscaled
// ahead of time, used if it's for the art now on the card.
(function () {
	'use strict';

	var tauri = window.__TAURI__ && window.__TAURI__.core;
	var STRENGTH_KEY = 'upscaleStrength';
	// Output is 4x the input; refuse art that would come out unreasonably big.
	var MAX_OUTPUT_SIDE = 12000;

	var busy = false;
	// The most recent upscale: {original: canvas, ai: Image, aiSource, result: src}.
	var lastUpscale = null;

	function element(id) {
		return document.querySelector('#' + id);
	}

	function setStatus(text) {
		var status = element('art-upscale-status');
		if (status) {
			status.textContent = text || '';
		}
	}

	function setBusy(value) {
		busy = value;
		var button = element('art-upscale');
		if (button) {
			button.disabled = value;
			button.textContent = value ? 'Upscaling…' : 'Upscale Art';
		}
	}

	// 0..1, from the slider.
	function strength() {
		var slider = element('art-upscale-strength');
		var value = slider ? Number(slider.value) : 100;
		return Math.min(100, Math.max(0, isFinite(value) ? value : 100)) / 100;
	}

	function hasArt() {
		return art && art.naturalWidth > 1 && art.src && !art.src.includes('/img/blank.png');
	}

	function canvasToBlob(canvas) {
		return new Promise(function (resolve, reject) {
			try {
				canvas.toBlob(function (blob) {
					if (blob) {
						resolve(blob);
					} else {
						reject(new Error('could not read the image'));
					}
				}, 'image/png');
			} catch (error) {
				// A site that doesn't allow its images to be read (no CORS).
				reject(new Error("this art's website doesn't allow it to be read; download the image and upload it instead"));
			}
		});
	}

	function blobToDataURL(blob) {
		return new Promise(function (resolve, reject) {
			var reader = new FileReader();
			reader.onload = function () { resolve(reader.result); };
			reader.onerror = function () { reject(reader.error); };
			reader.readAsDataURL(blob);
		});
	}

	function loadImage(source) {
		return new Promise(function (resolve, reject) {
			var image = new Image();
			image.onload = function () { resolve(image); };
			image.onerror = function () { reject(new Error('the upscaled image could not be loaded')); };
			image.src = source;
		});
	}

	// The current art at its own size, as a canvas.
	function copyArt() {
		var canvas = document.createElement('canvas');
		canvas.width = art.naturalWidth;
		canvas.height = art.naturalHeight;
		canvas.getContext('2d').drawImage(art, 0, 0);
		return canvas;
	}

	// strength x AI result + (1 - strength) x smooth enlargement of the original.
	async function mix(upscale, amount) {
		if (amount >= 1) {
			return upscale.aiSource;
		}
		var canvas = document.createElement('canvas');
		canvas.width = upscale.ai.naturalWidth;
		canvas.height = upscale.ai.naturalHeight;
		var context = canvas.getContext('2d');
		context.imageSmoothingEnabled = true;
		context.imageSmoothingQuality = 'high';
		context.drawImage(upscale.original, 0, 0, canvas.width, canvas.height);
		if (amount > 0) {
			context.globalAlpha = amount;
			context.drawImage(upscale.ai, 0, 0);
		}
		return blobToDataURL(await canvasToBlob(canvas));
	}

	function setArtAndWait(source) {
		return new Promise(function (resolve, reject) {
			art.onload = artEdited;
			art.addEventListener('load', function () { resolve(); }, { once: true });
			art.addEventListener('error', function () { reject(new Error('the upscaled image could not be loaded')); }, { once: true });
			uploadArt(source);
		});
	}

	function describe(upscale, amount, seconds) {
		var text = 'Upscaled to ' + upscale.ai.naturalWidth + '×' + upscale.ai.naturalHeight;
		if (seconds !== undefined) {
			text += ' in ' + seconds + ' s';
		}
		return text + ' at ' + Math.round(amount * 100) + '% strength.';
	}

	// Returns {status, ...}. status is one of: done, not-needed, no-art,
	// too-big, unavailable, busy, error.
	async function upscaleArt(options) {
		options = options || {};
		var quiet = Boolean(options.quiet);
		if (busy) {
			return { status: 'busy' };
		}
		if (!tauri) {
			if (!quiet) { notify('Upscaling is only available in the desktop app.', 5); }
			return { status: 'unavailable' };
		}
		if (!hasArt()) {
			if (!quiet) { notify('Add some art first.', 4); }
			return { status: 'no-art' };
		}
		var zoomInput = element('art-zoom');
		var zoom = Number(zoomInput.value) / 100;
		// zoom = card pixels per art pixel. At 1 or below, every card pixel
		// already has its own art pixel, so upscaling can't add detail.
		if (zoom <= 1) {
			if (!quiet) { notify("This art is already sharp at this size, so upscaling wouldn't improve it.", 6); }
			return { status: 'not-needed' };
		}
		var oldWidth = art.naturalWidth;
		var oldHeight = art.naturalHeight;
		if (Math.max(oldWidth, oldHeight) * 4 > MAX_OUTPUT_SIDE) {
			if (!quiet) { notify('This art is already very large, so it was not upscaled.', 6); }
			return { status: 'too-big' };
		}

		setBusy(true);
		setStatus('Upscaling ' + oldWidth + '×' + oldHeight + '…');
		var started = performance.now();
		try {
			var original = copyArt();
			var output;
			var ahead = options.precomputed;
			if (ahead && ahead.source === art.src) {
				// Batch export already upscaled this art while earlier cards were drawn.
				output = ahead.output;
			} else {
				var input = new Uint8Array(await (await canvasToBlob(original)).arrayBuffer());
				output = await tauri.invoke('upscale_image', input);
			}
			var aiSource = await blobToDataURL(new Blob([output], { type: 'image/png' }));
			var upscale = { original: original, ai: await loadImage(aiSource), aiSource: aiSource, result: null };
			var amount = strength();
			var result = await mix(upscale, amount);
			// Keep the art the same size on the card (set before the new art
			// is drawn, so it doesn't flash at 4x).
			var factor = upscale.ai.naturalWidth / oldWidth;
			zoomInput.value = String(Math.round(zoom * 100 / factor * 10000) / 10000);
			await setArtAndWait(result);
			upscale.result = art.src;
			lastUpscale = upscale;
			var seconds = ((performance.now() - started) / 1000).toFixed(1);
			setStatus(describe(upscale, amount, seconds));
			return { status: 'done', width: upscale.ai.naturalWidth, height: upscale.ai.naturalHeight };
		} catch (error) {
			var message = String(error && error.message || error);
			setStatus('');
			if (!quiet) { notify('Upscaling failed: ' + escapeHtml(message), 10); }
			return { status: 'error', error: message };
		} finally {
			setBusy(false);
		}
	}

	// Strength changed after an upscale: re-mix, if the art is still that upscale.
	async function remix() {
		if (busy || !lastUpscale || art.src !== lastUpscale.result) {
			return;
		}
		busy = true;
		try {
			var amount = strength();
			await setArtAndWait(await mix(lastUpscale, amount));
			lastUpscale.result = art.src;
			setStatus(describe(lastUpscale, amount));
		} catch (error) {
			notify('Changing the strength failed: ' + escapeHtml(String(error && error.message || error)), 8);
		} finally {
			busy = false;
		}
	}

	function initStrength() {
		var slider = element('art-upscale-strength');
		var label = element('art-upscale-strength-value');
		if (!slider) {
			return;
		}
		var stored = localStorage.getItem(STRENGTH_KEY);
		if (stored !== null && isFinite(Number(stored))) {
			slider.value = String(Math.min(100, Math.max(0, Number(stored))));
		}
		var showValue = function () { if (label) { label.textContent = slider.value + '%'; } };
		showValue();
		slider.addEventListener('input', showValue);
		slider.addEventListener('change', function () {
			try { localStorage.setItem(STRENGTH_KEY, slider.value); } catch (error) { /* not essential */ }
			remix();
		});
	}

	initStrength();
	// Tell the user up front if the upscaler isn't installed.
	if (tauri) {
		tauri.invoke('upscaler_path').then(function (path) {
			if (!path) {
				setStatus('Upscaler not installed: extract Real-ESRGAN into the "tools" folder (see desktop/README.md).');
			}
		}).catch(function () {});
	}

	window.upscaleArt = upscaleArt;
})();
