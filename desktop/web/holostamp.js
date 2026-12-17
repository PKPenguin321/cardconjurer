// Holo stamps on import (Import/Save tab option, also used by batch export).
//
// Rare and mythic printings get the holo stamp in the frame's color, in the
// notch at the bottom of the card; commons and uncommons get none, as on real
// cards (this also removes the stamp the Universes Beyond auto-frame always
// adds). Runs after an import has finished updating the card, since
// auto-frame rebuilds the frame list.
//
// The rules text keeps clear of stamps (see the drawFrames hook below).
//
// Supported frame families: regular M15 (and its snow and Nyx styles),
// Universes Beyond, the "Accurate" Universes Beyond style, and etched. Other
// frames are left alone.
(function () {
	'use strict';

	var OPTION_KEY = 'autoHoloStamp';
	var COLOR_LETTERS = {
		'White': 'w', 'Blue': 'u', 'Black': 'b', 'Red': 'r', 'Green': 'g',
		'Multicolored': 'm', 'Artifact': 'a', 'Vehicle': 'a', 'Land': 'l', 'Colorless': 'c'
	};
	var COLOR_NAMES = { w: 'White', u: 'Blue', b: 'Black', r: 'Red', g: 'Green', m: 'Multicolored', a: 'Artifact', l: 'Land', c: 'Colorless', gray: 'Gray' };
	// Stamps this code (or auto-frame) adds; special ones like the Gray or
	// Gold stamp a user placed by hand are kept.
	var COLORED_STAMP = /^(White|Blue|Black|Red|Green|Multicolored|Artifact|Land|Colorless|Vehicle)( Land)? Holo Stamp$/;
	var RIGHT_HALF = { src: '/img/frames/maskRightHalf.png', name: 'Right Half' };

	// Where each frame family keeps its stamps. `letters` lists the colors it
	// has; others use `fallback`.
	var FAMILIES = [
		{
			test: '/img/frames/m15/new/ub/',
			src: function (letter) { return '/img/frames/m15/new/ub/stamp/' + letter + '.png'; },
			letters: 'wubrgmal', fallback: 'gray',
			bounds: { x: 857 / 2015, y: 2534 / 2814, width: 299 / 2015, height: 137 / 2814 }
		},
		{
			test: '/img/frames/m15/ub/',
			src: function (letter) { return '/img/frames/m15/ub/regular/stamp/' + letter + '.png'; },
			letters: 'wubrgmal', fallback: 'gray',
			bounds: { x: 0.4254, y: 0.9005, width: 0.1494, height: 0.0486 }
		},
		{
			test: /\/img\/frames\/m15\/(regular|snow|nyx)\//i,
			src: function (letter) { return '/img/frames/m15/holoStamps/m15HoloStamp' + letter.toUpperCase() + '.png'; },
			letters: 'wubrgmalc', fallback: 'c',
			bounds: { x: 0.436, y: 0.9034, width: 0.128, height: 0.0458 }
		},
		{
			test: '/img/frames/etched/',
			src: function (letter) { return '/img/frames/etched/regular/holo/' + letter + '.png'; },
			letters: 'wubrgmalc', fallback: 'c',
			bounds: { x: 0.42, y: 0.9062, width: 0.16, height: 0.0453 }
		}
	];

	function optionBox() {
		return document.querySelector('#import-holo-stamp');
	}

	function enabled() {
		var box = optionBox();
		return Boolean(box && box.checked);
	}

	function familyFor(src) {
		return FAMILIES.find(function (family) {
			return typeof family.test === 'string' ? src.indexOf(family.test) !== -1 : family.test.test(src);
		}) || null;
	}

	function isRightHalf(frame) {
		return (frame.masks || []).some(function (mask) { return mask.name === 'Right Half'; });
	}

	// "Red Frame" -> 'r'; "Blue Land Frame" -> 'u'.
	function letterFor(frame) {
		var color = frame.name.replace(/ Frame$/, '').replace(/ Land$/, '');
		return COLOR_LETTERS[color] || null;
	}

	function makeStamp(family, letter, rightHalf) {
		if (family.letters.indexOf(letter) === -1) {
			letter = family.fallback;
		}
		return {
			name: COLOR_NAMES[letter] + ' Holo Stamp',
			src: family.src(letter),
			masks: rightHalf ? [Object.assign({}, RIGHT_HALF)] : [],
			bounds: Object.assign({}, family.bounds)
		};
	}

	// Rebuilds the frame list on the page from card.frames (as loading a saved card does).
	async function redrawFrameList() {
		document.querySelector('#frame-list').innerHTML = null;
		card.frames.reverse();
		for (var frame of card.frames) {
			await addFrame([], frame);
		}
		card.frames.reverse();
		drawFrames();
	}

	// Returns what it did: 'added', 'removed', 'unchanged' or 'unsupported'.
	async function applyHoloStamp(rarity) {
		var wantsStamp = rarity === 'rare' || rarity === 'mythic';
		var frames = card.frames || [];
		var mainFrames = frames.filter(function (frame) { return / Frame$/.test(frame.name) && frame.src; });
		var main = mainFrames.find(function (frame) { return !isRightHalf(frame); });
		var family = main ? familyFor(main.src) : null;
		var existing = frames.filter(function (frame) { return COLORED_STAMP.test(frame.name); });

		var wanted = [];
		if (wantsStamp && family && letterFor(main)) {
			wanted.push(makeStamp(family, letterFor(main), false));
			var right = mainFrames.find(isRightHalf);
			if (right && letterFor(right) && letterFor(right) !== letterFor(main)) {
				wanted.push(makeStamp(family, letterFor(right), true));
			}
		}

		var same = existing.length === wanted.length && existing.every(function (frame, i) { return frame.src === wanted[i].src; });
		if (same) {
			return wantsStamp && !family ? 'unsupported' : 'unchanged';
		}
		if (wantsStamp && !wanted.length) {
			return 'unsupported';
		}
		// Stamps go on top of the other layers.
		card.frames = wanted.concat(frames.filter(function (frame) { return !COLORED_STAMP.test(frame.name); }));
		await redrawFrameList();
		return wanted.length ? 'added' : 'removed';
	}

	// After each import (importCard() and the print dropdown both go through
	// changeCardIndex), once the card has settled.
	var originalChangeCardIndex = window.changeCardIndex;
	if (typeof originalChangeCardIndex === 'function' && window.afterCardSettles) {
		window.changeCardIndex = function () {
			var result = originalChangeCardIndex.apply(this, arguments);
			var imported = window.scryfallCard && scryfallCard[document.querySelector('#import-index').value];
			if (imported && enabled()) {
				afterCardSettles(function () { return applyHoloStamp(imported.rarity); });
			}
			return result;
		};
	}

	// The rules text is laid out to stay above a stamp (creator-23.js,
	// stampAvoidHeight), so redraw it whenever stamps are added or removed,
	// by the import option or by hand from the frame list.
	var stampSignature = '';
	var originalDrawFrames = window.drawFrames;
	if (typeof originalDrawFrames === 'function') {
		window.drawFrames = function () {
			var result = originalDrawFrames.apply(this, arguments);
			var signature = (card.frames || [])
				.filter(function (frame) { return /Stamp/.test(frame.name || '') && frame.bounds; })
				.map(function (frame) { return frame.name + '@' + frame.bounds.y; })
				.join('|');
			if (signature !== stampSignature) {
				stampSignature = signature;
				drawTextBuffer();
			}
			return result;
		};
	}

	var box = optionBox();
	if (box) {
		box.checked = localStorage.getItem(OPTION_KEY) === 'true';
		box.addEventListener('change', function () {
			try { localStorage.setItem(OPTION_KEY, box.checked); } catch (error) { /* not essential */ }
		});
	}

	window.applyHoloStamp = applyHoloStamp;
})();
