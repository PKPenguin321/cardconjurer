// Zoom for the whole app: Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+mouse wheel.
// Uses the webview's real zoom (like a browser's), so everything, including
// dragging art on the card, keeps working. The level is saved by the Rust side
// and applied at startup.
(function () {
	'use strict';

	var tauri = window.__TAURI__ && window.__TAURI__.core;
	if (!tauri) {
		return;
	}

	var STEPS = [0.5, 0.6, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
	var DEFAULT_LEVEL = 0.8;
	var level = DEFAULT_LEVEL;
	var badge = null;
	var badgeTimer = null;
	var wheelCooldown = 0;

	tauri.invoke('get_zoom').then(function (saved) { level = saved; }).catch(function () {});

	function showBadge(value) {
		if (!badge) {
			badge = document.createElement('div');
			badge.className = 'cc-zoom-badge';
			document.body.appendChild(badge);
		}
		badge.textContent = 'Zoom ' + Math.round(value * 100) + '%';
		badge.classList.add('cc-zoom-badge-visible');
		clearTimeout(badgeTimer);
		badgeTimer = setTimeout(function () { badge.classList.remove('cc-zoom-badge-visible'); }, 1200);
	}

	function setLevel(value) {
		tauri.invoke('set_zoom', { level: value }).then(function (applied) {
			level = applied;
			showBadge(applied);
		}).catch(function (error) {
			notify("Couldn't change the zoom: " + error, 5);
		});
	}

	// Next step up (direction 1) or down (-1) from the current level.
	function step(direction) {
		var next;
		if (direction > 0) {
			next = STEPS.find(function (s) { return s > level + 0.001; });
		} else {
			next = STEPS.slice().reverse().find(function (s) { return s < level - 0.001; });
		}
		if (next !== undefined) {
			setLevel(next);
		}
	}

	window.addEventListener('keydown', function (event) {
		if (!(event.ctrlKey || event.metaKey) || event.altKey) {
			return;
		}
		if (event.key === '=' || event.key === '+') {
			step(1);
		} else if (event.key === '-' || event.key === '_') {
			step(-1);
		} else if (event.key === '0') {
			setLevel(DEFAULT_LEVEL);
		} else {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
	}, true);

	window.addEventListener('wheel', function (event) {
		if (!event.ctrlKey) {
			return;
		}
		event.preventDefault();
		// One step per wheel notch, even on fast-scrolling wheels and touchpads.
		var now = Date.now();
		if (now < wheelCooldown) {
			return;
		}
		wheelCooldown = now + 120;
		step(event.deltaY < 0 ? 1 : -1);
	}, { passive: false, capture: true });

	window.cardZoom = { set: setLevel, step: step, reset: function () { setLevel(DEFAULT_LEVEL); } };
})();
