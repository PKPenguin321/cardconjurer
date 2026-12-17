// Set symbols for sets newer than the ones bundled with CardConjurer.
//
// When a set symbol image fails to load from the bundled files, try in turn:
//   1. a copy saved earlier (img/setSymbols/cache/<set>-<rarity>.png),
//   2. hexproof.io (rarity-colored symbols; its generic placeholder for
//      sets it doesn't have yet is skipped),
//   3. Scryfall's icon for the set, which is a plain black shape, colored here
//      by rarity with an outline.
// Whatever is found online is saved to the cache, so it works offline next time.
//
// Also redraws the text when the set symbol changes, so the type line can make
// room for it (creator-23.js, setSymbolAvoidWidth).
(function () {
	'use strict';

	var tauri = window.__TAURI__ && window.__TAURI__.core;
	var BUNDLED = /\/img\/setSymbols\/official\/([a-z0-9]+)-([a-z]+)\.(svg|png)$/i;
	var CACHED = /\/img\/setSymbols\/cache\/([a-z0-9]+)-([a-z]+)\.png$/i;
	var HEXPROOF = /api\.hexproof\.io\/symbols\/set\/([a-z0-9]+)\/([a-z]+)/i;
	// [gradient stops, outline color]
	var RARITY_STYLES = {
		c: [['#1d1d1d', '#3a3a3a', '#1d1d1d'], '#ffffff'],
		u: [['#6c7480', '#e3e9f0', '#6c7480'], '#000000'],
		r: [['#9e8541', '#eadca6', '#9e8541'], '#000000'],
		m: [['#be3d1c', '#f7a520', '#be3d1c'], '#000000'],
		s: [['#5d2a83', '#b97fe0', '#5d2a83'], '#000000']
	};

	if (!window.setSymbol) {
		return;
	}

	var originalOnError = setSymbol.onerror;

	setSymbol.onerror = function () {
		var src = this.src || '';
		var match;
		if ((match = src.match(BUNDLED))) {
			this.src = '/img/setSymbols/cache/' + match[1].toLowerCase() + '-' + match[2].toLowerCase() + '.png';
		} else if ((match = src.match(CACHED))) {
			this.src = 'https://api.hexproof.io/symbols/set/' + match[1].toLowerCase() + '/' + match[2].toLowerCase();
		} else if ((match = src.match(HEXPROOF))) {
			fromScryfall(match[1].toLowerCase(), match[2].toLowerCase(), src);
		} else if (originalOnError) {
			originalOnError.call(this);
		}
	};

	// hexproof.io answers sets it doesn't have yet with a small generic Magic
	// symbol (about 50 px) instead of an error. Real symbols from it are much
	// larger, so a tiny image from there (or one cached from there earlier)
	// means "not found": use Scryfall's icon instead.
	var PLACEHOLDER_MAX_SIZE = 64;

	function isPlaceholder(image) {
		return image.naturalWidth > 0 && image.naturalWidth <= PLACEHOLDER_MAX_SIZE &&
			image.naturalHeight <= PLACEHOLDER_MAX_SIZE;
	}

	// Save symbols that came from hexproof.io.
	setSymbol.addEventListener('load', function () {
		var src = setSymbol.src || '';
		var placeholder = (src.match(HEXPROOF) || src.match(CACHED));
		if (placeholder && isPlaceholder(setSymbol)) {
			// Replaces the cached copy too, once Scryfall's icon is found.
			fromScryfall(placeholder[1].toLowerCase(), placeholder[2].toLowerCase(), src);
			return;
		}
		var match = src.match(HEXPROOF);
		if (match) {
			try {
				var canvas = document.createElement('canvas');
				canvas.width = setSymbol.naturalWidth || 256;
				canvas.height = setSymbol.naturalHeight || 256;
				canvas.getContext('2d').drawImage(setSymbol, 0, 0, canvas.width, canvas.height);
				canvas.toBlob(function (blob) {
					if (blob) { blob.arrayBuffer().then(function (buffer) { saveToCache(match[1].toLowerCase(), match[2].toLowerCase(), new Uint8Array(buffer)); }); }
				}, 'image/png');
			} catch (error) {
				// The site didn't allow reading the image; just don't cache it.
			}
		}
		redrawText();
	});

	function redrawText() {
		if (typeof drawTextBuffer === 'function') {
			drawTextBuffer();
		}
	}

	// Moving or resizing the symbol by hand goes through setSymbolEdited.
	var originalSetSymbolEdited = window.setSymbolEdited;
	if (typeof originalSetSymbolEdited === 'function') {
		window.setSymbolEdited = function () {
			var result = originalSetSymbolEdited.apply(this, arguments);
			redrawText();
			return result;
		};
	}

	function saveToCache(setCode, rarity, bytes) {
		if (!tauri) {
			return;
		}
		tauri.invoke('cache_set_symbol', bytes, {
			headers: { 'x-set': encodeURIComponent(setCode), 'x-rarity': encodeURIComponent(rarity) }
		}).catch(function (error) {
			console.warn('Could not save the set symbol:', error);
		});
	}

	function request(url, asJson) {
		return new Promise(function (resolve, reject) {
			var xhr = new XMLHttpRequest();
			xhr.onreadystatechange = function () {
				if (this.readyState !== 4) {
					return;
				}
				if (this.status === 200) {
					try {
						resolve(asJson ? JSON.parse(this.responseText) : this.responseText);
					} catch (error) {
						reject(error);
					}
				} else {
					reject(new Error('request failed (' + this.status + ')'));
				}
			};
			xhr.open('GET', url, true);
			xhr.send();
		});
	}

	async function fromScryfall(setCode, rarity, failedSrc) {
		try {
			var set = await request('https://api.scryfall.com/sets/' + setCode, true);
			var svg = await request(set.icon_svg_uri, false);
			var symbol = await colorSymbol(svg, rarity);
			// Skip if another set symbol was loaded in the meantime.
			if (setSymbol.src !== failedSrc) {
				return;
			}
			setSymbol.src = symbol.dataURL;
			saveToCache(setCode, rarity, symbol.bytes);
		} catch (error) {
			console.warn('No set symbol found for ' + setCode + ':', error);
			if (setSymbol.src === failedSrc && originalOnError) {
				originalOnError.call(setSymbol);
			}
		}
	}

	// A black SVG shape -> a rarity-colored PNG with an outline.
	function colorSymbol(svgText, rarity) {
		var style = RARITY_STYLES[rarity] || RARITY_STYLES[rarity.charAt(0)] || RARITY_STYLES.m;
		var viewBox = (svgText.match(/viewBox\s*=\s*["']([^"']+)["']/i) || [])[1];
		var box = viewBox ? viewBox.trim().split(/[\s,]+/).map(Number) : [0, 0, 100, 100];
		var height = 400;
		var width = Math.max(1, Math.round(height * box[2] / box[3]));
		// Give the SVG an explicit size so it rasterizes sharply.
		var sized = svgText.replace(/<svg\b([^>]*)>/i, function (tag, attributes) {
			return '<svg' + attributes.replace(/\s(width|height)\s*=\s*["'][^"']*["']/gi, '') + ' width="' + width + '" height="' + height + '">';
		});
		return new Promise(function (resolve, reject) {
			var url = URL.createObjectURL(new Blob([sized], { type: 'image/svg+xml' }));
			var image = new Image();
			image.onload = function () {
				URL.revokeObjectURL(url);
				var outline = Math.max(2, Math.round(height * 0.03));
				var canvas = document.createElement('canvas');
				canvas.width = width + 2 * outline + 2;
				canvas.height = height + 2 * outline + 2;
				var context = canvas.getContext('2d');
				var origin = outline + 1;
				var outlineShape = tint(image, width, height, function () { return style[1]; });
				for (var step = 0; step < 24; step++) {
					var angle = step / 24 * 2 * Math.PI;
					context.drawImage(outlineShape, origin + Math.cos(angle) * outline, origin + Math.sin(angle) * outline);
				}
				context.drawImage(tint(image, width, height, function (ctx) {
					var gradient = ctx.createLinearGradient(0, 0, width, 0);
					gradient.addColorStop(0, style[0][0]);
					gradient.addColorStop(0.5, style[0][1]);
					gradient.addColorStop(1, style[0][2]);
					return gradient;
				}), origin, origin);
				var dataURL = canvas.toDataURL('image/png');
				canvas.toBlob(function (blob) {
					blob.arrayBuffer().then(function (buffer) { resolve({ dataURL: dataURL, bytes: new Uint8Array(buffer) }); }, reject);
				}, 'image/png');
			};
			image.onerror = function () {
				URL.revokeObjectURL(url);
				reject(new Error("couldn't read the set icon"));
			};
			image.src = url;
		});
	}

	// The image's shape filled with one color or gradient.
	function tint(image, width, height, fillFor) {
		var canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		var context = canvas.getContext('2d');
		context.drawImage(image, 0, 0, width, height);
		context.globalCompositeOperation = 'source-in';
		context.fillStyle = fillFor(context);
		context.fillRect(0, 0, width, height);
		return canvas;
	}

	window.colorSetSymbol = colorSymbol;
})();
