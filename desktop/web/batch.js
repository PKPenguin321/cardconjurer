// Batch export (Import/Save tab): for each card name, import it from
// Scryfall, optionally force a frame style and upscale the art, then save the
// finished card image to a folder.
//
// The creator has no "import finished" signal (importing sets off Scryfall
// requests, debounced text and frame updates, frame scripts and image loads),
// so this waits until all of that is idle and the card has stopped changing.
(function () {
	'use strict';

	var tauri = window.__TAURI__ && window.__TAURI__.core;
	var SETTINGS_KEY = 'batchExportSettings';
	var QUIET_MS = 1200;         // card must be unchanged and idle this long
	var CARD_TIMEOUT_MS = 60000; // give up on one card after this
	var JPEG_QUALITY = 0.92;

	var running = false;
	var stopRequested = false;

	function element(id) {
		return document.querySelector('#' + id);
	}
	function sleep(ms) {
		return new Promise(function (resolve) { setTimeout(resolve, ms); });
	}

	// --- activity tracking -------------------------------------------------

	var pendingRequests = 0;
	var pendingScripts = 0;
	var pendingDraws = 0;
	var busyUntil = 0;

	// Requests made while backgroundDepth > 0, or marked ccBackground, are
	// lookups for upcoming cards: the current card doesn't wait for them.
	var backgroundDepth = 0;

	// Scryfall's API limits (scryfall.com/docs/api/rate-limits): /cards/search,
	// /cards/named, /cards/random and /cards/collection at most 2 per second,
	// everything else at most 10 per second. Every request to api.scryfall.com
	// in the app (the creator's own, batch export's, lookups ahead) is queued
	// to stay within them. Images (*.scryfall.io) have no limits.
	var lastScryfallRequest = 0;
	var lastScryfallSearch = 0;

	function scryfallDelay(url) {
		var match = /^https:\/\/api\.scryfall\.com\/([^?#]*)/i.exec(url || '');
		if (!match) {
			return 0;
		}
		var isSearch = /^cards\/(search|named|random|collection)\b/i.test(match[1]);
		var now = Date.now();
		var at = Math.max(now, lastScryfallRequest + 100, isSearch ? lastScryfallSearch + 550 : 0);
		lastScryfallRequest = at;
		if (isSearch) {
			lastScryfallSearch = at;
		}
		return at - now;
	}

	var originalOpen = XMLHttpRequest.prototype.open;
	XMLHttpRequest.prototype.open = function (method, url) {
		this.ccUrl = String(url);
		return originalOpen.apply(this, arguments);
	};

	var originalSend = XMLHttpRequest.prototype.send;
	XMLHttpRequest.prototype.send = function () {
		var xhr = this;
		var args = arguments;
		var tracked = !(backgroundDepth > 0 || xhr.ccBackground);
		var settled = false;
		var done = function () {
			if (tracked && !settled) {
				settled = true;
				pendingRequests = Math.max(0, pendingRequests - 1);
			}
		};
		if (tracked) {
			pendingRequests++;
			xhr.addEventListener('loadend', done);
		}
		var delay = scryfallDelay(xhr.ccUrl);
		if (delay <= 0) {
			try {
				return originalSend.apply(xhr, args);
			} catch (error) {
				done();
				throw error;
			}
		}
		setTimeout(function () {
			try {
				originalSend.apply(xhr, args);
			} catch (error) {
				done();
			}
		}, delay);
	};

	// Frame packs and mana symbols load as <script> tags.
	new MutationObserver(function (mutations) {
		mutations.forEach(function (mutation) {
			mutation.addedNodes.forEach(function (node) {
				if (node.tagName === 'SCRIPT' && node.src) {
					pendingScripts++;
					var done = function () { pendingScripts = Math.max(0, pendingScripts - 1); };
					node.addEventListener('load', done, { once: true });
					node.addEventListener('error', done, { once: true });
				}
			});
		});
	}).observe(document.head, { childList: true });

	// Async drawing functions: count calls still running.
	['drawText', 'bottomInfoEdited', 'addFrame', 'autoFrame'].forEach(function (name) {
		var original = window[name];
		if (typeof original !== 'function') {
			return;
		}
		window[name] = function () {
			pendingDraws++;
			var result;
			try {
				result = original.apply(this, arguments);
			} catch (error) {
				pendingDraws = Math.max(0, pendingDraws - 1);
				throw error;
			}
			Promise.resolve(result).finally(function () { pendingDraws = Math.max(0, pendingDraws - 1); });
			return result;
		};
	});

	// Debounced updates (text redraw, auto frame) run 500 ms after they're requested.
	['drawTextBuffer', 'autoFrameBuffer'].forEach(function (name) {
		var original = window[name];
		if (typeof original !== 'function') {
			return;
		}
		window[name] = function () {
			busyUntil = Math.max(busyUntil, Date.now() + 700);
			return original.apply(this, arguments);
		};
	});

	function imagesLoaded() {
		var images = [window.art, window.setSymbol, window.watermark];
		(card.frames || []).forEach(function (frame) {
			images.push(frame.image);
			(frame.masks || []).forEach(function (mask) { images.push(mask.image); });
		});
		return images.every(function (image) { return !image || image.complete; });
	}

	function fingerprint() {
		return JSON.stringify(card, function (key, value) {
			if (value instanceof HTMLImageElement || value instanceof HTMLCanvasElement) {
				return undefined;
			}
			if (typeof value === 'string' && value.length > 4096) {
				return value.length + ':' + value.slice(0, 64) + value.slice(-64);
			}
			return value;
		});
	}

	// Tasks queued with afterCardSettles() that haven't run yet. The batch
	// waits for them; the tasks themselves don't wait for each other.
	var pendingTasks = 0;

	function isIdle(ignoreTasks) {
		return pendingRequests === 0 && pendingScripts === 0 && pendingDraws === 0 &&
			(ignoreTasks || pendingTasks === 0) && Date.now() > busyUntil && imagesLoaded();
	}

	async function waitUntilSettled(timeoutMs, forTask) {
		var started = Date.now();
		var lastPrint = null;
		var lastChange = Date.now();
		for (;;) {
			if (stopRequested && !forTask) {
				throw new Error('stopped');
			}
			var print = fingerprint();
			if (!isIdle(forTask) || print !== lastPrint) {
				lastPrint = print;
				lastChange = Date.now();
			} else if (Date.now() - lastChange >= QUIET_MS) {
				return;
			}
			if (Date.now() - started > timeoutMs) {
				throw new Error('timed out waiting for the card to finish loading');
			}
			await sleep(100);
		}
	}

	// Runs task() once the card has finished updating (Scryfall requests,
	// auto-frame, frame scripts, images), e.g. to adjust frames after an
	// import. A running batch waits for it before saving the card.
	window.afterCardSettles = function (task) {
		pendingTasks++;
		(async function () {
			try {
				await waitUntilSettled(CARD_TIMEOUT_MS, true);
				await task();
			} catch (error) {
				console.warn('afterCardSettles task failed:', error);
			} finally {
				pendingTasks--;
			}
		})();
	};

	// --- one card -------------------------------------------------------

	// One card per line, as typed: "Six", "4 Lightning Bolt (M10) 146".
	// The set and number are read later by parseCardRequest(). Skips blank
	// lines and comments.
	function parseNames(text) {
		return text.split(/\r?\n/)
			.map(function (line) { return line.trim(); })
			.filter(function (line) { return line && !line.startsWith('#') && !line.startsWith('//'); });
	}

	// --- choosing a printing when a line has no set code -------------------

	// Printings outside normal set releases (Secret Lair, promos, Un-sets,
	// memorabilia...) are only used when nothing else fits.
	var SPECIAL_SET_TYPES = ['box', 'promo', 'memorabilia', 'funny', 'token', 'minigame', 'alchemy'];
	var STYLE_NAMES = { regular: 'regular', borderless: 'borderless', extended: 'extended art', showcase: 'showcase', fullart: 'full art' };

	function printingStyle(card) {
		var effects = card.frame_effects || [];
		if (card.border_color === 'borderless') {
			return 'borderless';
		}
		if (effects.indexOf('showcase') !== -1) {
			return 'showcase';
		}
		if (effects.indexOf('extendedart') !== -1) {
			return 'extended';
		}
		if (card.full_art) {
			return 'fullart';
		}
		return 'regular';
	}

	function getJson(url) {
		return new Promise(function (resolve, reject) {
			var request = new XMLHttpRequest();
			request.onreadystatechange = function () {
				if (this.readyState !== 4) {
					return;
				}
				if (this.status === 200) {
					resolve(JSON.parse(this.responseText));
				} else if (this.status === 404) {
					resolve(null);
				} else {
					reject(new Error(this.status ? 'Scryfall returned an error (' + this.status + ')' : "couldn't reach Scryfall"));
				}
			};
			request.open('GET', url, true);
			request.ccBackground = true; // only used for lookups ahead of time
			request.send();
		});
	}

	// All printings of a card, then the best one for the chosen style and age.
	// Resolves with {card, fellBack} or null if Scryfall has no such card.
	async function findPreferredPrinting(name, style, age) {
		var language = element('import-language').value;
		var url = 'https://api.scryfall.com/cards/search?unique=prints&order=released&include_extras=true&include_variations=true&q=' +
			encodeURIComponent('!"' + name.replace(/"/g, '') + '" lang:' + language);
		var printings = [];
		for (var page = 0; url && page < 6; page++) {
			var data = await getJson(url);
			if (!data) {
				break;
			}
			printings = printings.concat(data.data || []);
			url = data.has_more ? data.next_page : null;
			// (requests are spaced out by the Scryfall throttle above)
		}
		printings = printings.filter(function (card) {
			return !card.digital && card.layout !== 'art_series';
		});
		if (!printings.length) {
			return null;
		}
		var candidates = style === 'any' ? printings : printings.filter(function (card) { return printingStyle(card) === style; });
		var fellBack = !candidates.length;
		if (fellBack) {
			candidates = printings;
		}
		var special = function (card) { return card.promo || SPECIAL_SET_TYPES.indexOf(card.set_type) !== -1 ? 1 : 0; };
		candidates.sort(function (a, b) {
			var byDate = (a.released_at || '').localeCompare(b.released_at || '');
			return special(a) - special(b) || (age === 'oldest' ? byDate : -byDate);
		});
		return { card: candidates[0], fellBack: fellBack };
	}

	// Cards to hand to importCard() (faces split, the face named first), and a
	// description of the printing used.
	function asImport(card, wantedName) {
		var cards = [];
		processScryfallCard(card, cards);
		var wanted = normalizeCardName(wantedName);
		cards.sort(function (a, b) { return (normalizeCardName(b.name) === wanted) - (normalizeCardName(a.name) === wanted); });
		cards.forEach(function (item) { item.ccExactPrint = true; });
		return cards;
	}

	function describePrinting(card) {
		return (card.set || '').toUpperCase() + ' #' + card.collector_number + ', ' + STYLE_NAMES[printingStyle(card)];
	}

	// Finds what to import for one line. Resolves with {cards, printing}.
	async function searchCard(line, settings) {
		var request = parseCardRequest(line);
		if (request.set) {
			var exact = await new Promise(function (resolve, reject) {
				fetchScryfallPrint(request, resolve, function (message) { reject(new Error(message)); });
			});
			return { cards: exact, printing: describePrinting(exact[0]) };
		}
		var found = await findPreferredPrinting(request.name, settings.printStyle, settings.printAge);
		if (!found) {
			throw new Error("not found on Scryfall (check the spelling, or whether you're online)");
		}
		var printing = describePrinting(found.card);
		if (found.fellBack) {
			printing += '; no ' + STYLE_NAMES[settings.printStyle] + ' printing';
		}
		return { cards: asImport(found.card, request.name), printing: printing };
	}

	function canvasBytes(type) {
		return new Promise(function (resolve, reject) {
			window.cardCanvas.toBlob(function (blob) {
				if (!blob) {
					reject(new Error('could not render the card image'));
					return;
				}
				blob.arrayBuffer().then(function (buffer) { resolve(new Uint8Array(buffer)); }, reject);
			}, type, type === 'image/jpeg' ? JPEG_QUALITY : undefined);
		});
	}

	async function exportCard(settings, fallbackName) {
		await drawCard();
		var png = settings.png;
		var bytes = await canvasBytes(png ? 'image/png' : 'image/jpeg');
		var name = (getCardName() || '').trim();
		if (!name || name === 'unnamed') {
			name = fallbackName;
		}
		return tauri.invoke('save_export', bytes, {
			headers: {
				'x-folder': encodeURIComponent(settings.folder),
				'x-name': encodeURIComponent(name),
				'x-extension': png ? 'png' : 'jpg'
			}
		});
	}

	async function processItem(item, settings, queue) {
		step('looking up on Scryfall');
		var found = await item.lookup.promise;
		step('importing ' + found.printing.split(';')[0]);
		importCard(found.cards);
		step('waiting for the frame, text and art');
		await waitUntilSettled(CARD_TIMEOUT_MS);
		var notes = [found.printing];
		if (settings.upscale) {
			step('waiting for the upscaler');
			var ready = await takeUpscale(item, queue);
			step('upscaling art');
			var result = await upscaleArt({ quiet: true, precomputed: ready });
			if (result.status === 'done') {
				step('redrawing with the upscaled art');
				await waitUntilSettled(CARD_TIMEOUT_MS);
				notes.push('upscaled');
			} else if (result.status === 'error') {
				throw new Error('upscaling failed: ' + result.error);
			} else if (result.status === 'not-needed') {
				notes.push('art already sharp');
			} else if (result.status === 'unavailable') {
				throw new Error('upscaler unavailable');
			}
		}
		step('saving');
		var path = await exportCard(settings, parseCardRequest(item.line).name);
		return { path: path, note: notes.join('; ') };
	}

	// --- working ahead: lookups and upscales for upcoming cards ---------------

	// Upscaled art waiting to be used, at most this many at a time (each is ~8 MB).
	var MAX_UPSCALES_AHEAD = 3;

	function deferred() {
		var d = { settled: false };
		d.promise = new Promise(function (resolve, reject) {
			d.resolve = function (value) { d.settled = true; resolve(value); };
			d.reject = function (error) { d.settled = true; reject(error); };
		});
		d.promise.catch(function () {});
		return d;
	}

	// Finds every card's printing, in order, while cards are being drawn.
	async function lookUpAll(items, settings) {
		for (var i = 0; i < items.length; i++) {
			if (stopRequested) {
				items.slice(i).forEach(function (item) { item.lookup.reject(new Error('stopped')); });
				return;
			}
			var pending;
			backgroundDepth++;
			try {
				pending = searchCard(items[i].line, settings);
			} finally {
				backgroundDepth--;
			}
			try {
				items[i].lookup.resolve(await pending);
			} catch (error) {
				items[i].lookup.reject(error);
			}
		}
	}

	function artOf(found) {
		var first = found && found.cards && found.cards[0];
		return first && first.image_uris && first.image_uris.art_crop;
	}

	function imageBytes(url) {
		return new Promise(function (resolve, reject) {
			var image = new Image();
			image.crossOrigin = 'anonymous';
			image.onload = function () {
				var canvas = document.createElement('canvas');
				canvas.width = image.naturalWidth;
				canvas.height = image.naturalHeight;
				canvas.getContext('2d').drawImage(image, 0, 0);
				canvas.toBlob(function (blob) {
					if (!blob) {
						reject(new Error('could not read the art'));
						return;
					}
					blob.arrayBuffer().then(function (buffer) { resolve(new Uint8Array(buffer)); }, reject);
				}, 'image/png');
			};
			image.onerror = function () { reject(new Error('could not download the art')); };
			image.src = url;
		});
	}

	// Upscales each card's art on the graphics card, in order, while earlier
	// cards are drawn and saved.
	async function upscaleAhead(items, queue) {
		for (var i = 0; i < items.length; i++) {
			var item = items[i];
			if (stopRequested) {
				break;
			}
			var url = null;
			try {
				url = artOf(await item.lookup.promise);
			} catch (error) {
				// The card wasn't found; the drawing loop reports it.
			}
			if (!url) {
				item.upscaled.resolve(null);
				continue;
			}
			while (queue.waiting >= MAX_UPSCALES_AHEAD && !stopRequested) {
				await sleep(200);
			}
			if (stopRequested) {
				break;
			}
			try {
				var output = await tauri.invoke('upscale_image', await imageBytes(url));
				queue.waiting++;
				item.upscaled.resolve({ source: url, output: output });
			} catch (error) {
				item.upscaled.resolve(null); // the drawing loop will try again and report the error
			}
			queue.done++;
		}
		items.forEach(function (item) { if (!item.upscaled.settled) { item.upscaled.resolve(null); } });
	}

	async function takeUpscale(item, queue) {
		var ready = await item.upscaled.promise;
		if (ready && !item.taken) {
			item.taken = true;
			queue.waiting--;
		}
		return ready;
	}

	// --- progress -------------------------------------------------------------

	var progress = { index: 0, total: 0, line: '', text: '', since: 0, timer: null, queue: null };

	function renderProgress() {
		var seconds = Math.floor((Date.now() - progress.since) / 1000);
		setProgress('Card ' + (progress.index + 1) + ' of ' + progress.total + ': ' + progress.line + ' — ' +
			progress.text + '…' + (seconds >= 2 ? ' ' + seconds + ' s' : '') +
			(progress.queue ? ' · upscaled ahead: ' + progress.queue.done + ' of ' + progress.total : ''));
	}

	function step(text) {
		if (stopRequested) {
			throw new Error('stopped');
		}
		progress.text = text;
		progress.since = Date.now();
		renderProgress();
	}

	// --- running a batch ----------------------------------------------------

	function readSettings() {
		return {
			names: element('batch-names').value,
			upscale: element('batch-upscale').checked,
			forceFrame: element('batch-force-frame').checked,
			frame: element('batch-frame').value,
			png: element('batch-png').checked,
			folder: element('batch-folder').value.trim(),
			printStyle: element('batch-print-style').value,
			printAge: element('batch-print-age').value
		};
	}

	function saveSettings() {
		try {
			localStorage.setItem(SETTINGS_KEY, JSON.stringify(readSettings()));
		} catch (error) {
			// Settings are a convenience; ignore storage errors.
		}
	}

	function setProgress(text) {
		element('batch-progress').textContent = text;
	}

	function addResult(ok, text) {
		var item = document.createElement('li');
		item.className = ok ? 'cc-batch-ok' : 'cc-batch-failed';
		item.textContent = (ok ? '✓ ' : '✗ ') + text;
		element('batch-results').appendChild(item);
	}

	function setRunning(value) {
		running = value;
		var button = element('batch-run');
		button.textContent = value ? 'Stop' : 'Run';
		['batch-names', 'batch-upscale', 'batch-force-frame', 'batch-frame', 'batch-png', 'batch-folder', 'batch-print-style', 'batch-print-age'].forEach(function (id) {
			element(id).disabled = value;
		});
	}

	async function runBatch() {
		if (running) {
			stopRequested = true;
			setProgress('Stopping after the current card…');
			return;
		}
		if (!tauri) {
			notify('Batch export is only available in the desktop app.', 5);
			return;
		}
		var settings = readSettings();
		var names = parseNames(settings.names);
		if (!names.length) {
			notify('Enter at least one card name, one per line.', 5);
			return;
		}
		if (!settings.folder) {
			notify('Choose a folder to save the cards to.', 5);
			return;
		}
		saveSettings();

		// Force the frame style for this run without changing the saved setting.
		var autoFrameSelect = element('autoFrame');
		var autoLoadVersion = element('autoLoadFrameVersion');
		var previousFrame = autoFrameSelect.value;
		var previousAutoLoad = autoLoadVersion ? autoLoadVersion.checked : null;
		if (settings.forceFrame) {
			autoFrameSelect.value = settings.frame;
			if (autoLoadVersion) { autoLoadVersion.checked = true; }
		}

		stopRequested = false;
		setRunning(true);
		element('batch-results').innerHTML = '';
		var bar = element('batch-bar');
		bar.max = names.length;
		bar.value = 0;
		bar.hidden = false;
		progress.total = names.length;
		progress.timer = setInterval(renderProgress, 500);
		var saved = 0;
		var failed = 0;
		// Look up every card, and upscale their art, ahead of drawing them.
		var items = names.map(function (line) { return { line: line, lookup: deferred(), upscaled: deferred(), taken: false }; });
		var queue = { done: 0, waiting: 0 };
		progress.queue = settings.upscale ? queue : null;
		lookUpAll(items, settings);
		if (settings.upscale) {
			upscaleAhead(items, queue);
		}
		try {
			for (var i = 0; i < names.length; i++) {
				if (stopRequested) {
					break;
				}
				progress.index = i;
				progress.line = names[i];
				try {
					var result = await processItem(items[i], settings, queue);
					saved++;
					var fileName = result.path.split(/[\\/]/).pop();
					addResult(true, names[i] + ' → ' + fileName + (result.note ? ' (' + result.note + ')' : ''));
				} catch (error) {
					var message = String(error && error.message || error);
					if (message === 'stopped') {
						break;
					}
					failed++;
					addResult(false, names[i] + ': ' + message);
				} finally {
					// Upscaled art for a card that failed before using it: free its slot.
					items[i].upscaled.promise.then(function (ready) { if (ready && !this.taken) { this.taken = true; queue.waiting--; } }.bind(items[i]));
				}
				bar.value = i + 1;
			}
		} finally {
			if (settings.forceFrame) {
				autoFrameSelect.value = previousFrame;
				if (autoLoadVersion && previousAutoLoad !== null) { autoLoadVersion.checked = previousAutoLoad; }
			}
			clearInterval(progress.timer);
			setRunning(false);
			var summary = 'Saved ' + saved + ' of ' + names.length + (failed ? ', ' + failed + ' failed' : '') + (stopRequested ? ' (stopped)' : '') + '.';
			setProgress(summary);
			stopRequested = false;
			if (window.cardHistory) {
				cardHistory.reset();
			}
		}
	}

	// --- setup ----------------------------------------------------------------

	function init() {
		if (!element('batch-run')) {
			return;
		}
		// Frame styles: the same list as "Automatically update frame".
		var frameSelect = element('batch-frame');
		Array.from(element('autoFrame').options).forEach(function (option) {
			if (option.value === 'false') {
				return;
			}
			var copy = option.cloneNode(true);
			copy.selected = false;
			frameSelect.appendChild(copy);
		});

		var stored = {};
		try {
			stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
		} catch (error) {
			stored = {};
		}
		element('batch-names').value = stored.names || '';
		element('batch-upscale').checked = Boolean(stored.upscale);
		element('batch-force-frame').checked = Boolean(stored.forceFrame);
		if (stored.frame) { frameSelect.value = stored.frame; }
		element('batch-png').checked = stored.png !== false;
		element('batch-folder').value = stored.folder || '';
		element('batch-print-style').value = stored.printStyle || 'regular';
		element('batch-print-age').value = stored.printAge || 'newest';
		if (!stored.folder && tauri) {
			tauri.invoke('default_export_folder').then(function (folder) {
				if (!element('batch-folder').value) { element('batch-folder').value = folder; }
			}).catch(function () {});
		}

		['batch-names', 'batch-upscale', 'batch-force-frame', 'batch-frame', 'batch-png', 'batch-folder', 'batch-print-style', 'batch-print-age'].forEach(function (id) {
			element(id).addEventListener('change', saveSettings);
		});
		element('batch-run').addEventListener('click', runBatch);
		element('batch-open-folder').addEventListener('click', function () {
			var folder = element('batch-folder').value.trim();
			if (tauri && folder) {
				tauri.invoke('open_folder', { path: folder }).catch(function (error) {
					notify("Couldn't open the folder: " + error, 6);
				});
			}
		});
	}

	init();
})();
