// ==UserScript==
// @name         Reddit Pull to Refresh
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.1.0
// @description  Pull down at the top of the page to refresh Reddit when it runs as a Home Screen app on iPhone or iPad, where there is no reload button.
// @author       heyflorin
// @match        https://www.reddit.com/*
// @match        https://new.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        none
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Pull%20to%20Refresh.user.js
// @downloadURL  https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Pull%20to%20Refresh.user.js
// ==/UserScript==

// HOW IT WORKS
// ---------------------------------------------------------------------------
// Safari has its own pull to refresh, a Home Screen app has none. So this only
// runs in the Home Screen app.
//
// A drag that starts with the page at the very top and goes down brings a round
// indicator out from under Reddit's header. Its ring fills as you pull. Let go
// once it is full and the page reloads; push back up first and nothing happens.
//
// The page itself is left alone: the listeners are passive, so scrolling stays
// as smooth as it was and iOS does its normal bounce. The indicator floats over
// the page and only its transform and opacity change, because a layout change
// during that bounce can leave the page stuck below the top (see Reddit Multi
// Column).
//
// Nothing happens when the drag starts in something else that scrolls or floats
// (sidebar, menus, dialogs, the image viewer), while the page is zoomed in,
// while you are writing something, or without a connection: a failed reload
// would leave the app on an error page with no way back.

(function () {
    'use strict';

    const PULL = 120;           // finger travel that triggers a refresh, px
    const SLOP = 10;            // travel before the drag's direction is judged, px
    const SIZE = 40;            // indicator, px
    const REST = 16;            // its distance below the header when fully out, px
    const GIVE_UP = 15000;      // hide the spinner if the reload never happens, ms

    // navigator.standalone exists on Apple devices only. Android's installed apps
    // already have pull to refresh.
    const homeScreenApp = navigator.maxTouchPoints > 0 && 'standalone' in navigator &&
        (navigator.standalone === true ||
            ['standalone', 'fullscreen', 'minimal-ui'].some(m => window.matchMedia('(display-mode: ' + m + ')').matches));
    if (!homeScreenApp || window.top !== window) return;

    // One copy per page (an extension and the loader can both bring it in).
    const root = document.documentElement;
    if (root) {
        root.removeAttribute('data-rptr-alive');
        document.dispatchEvent(new Event('rptr:ping'));
        if (root.hasAttribute('data-rptr-alive')) return;
    }
    document.addEventListener('rptr:ping', () => document.documentElement.setAttribute('data-rptr-alive', ''));

    // --- Indicator -------------------------------------------------------------
    const SVG = 'http://www.w3.org/2000/svg';
    const RADIUS = 9;
    const ROUND = 2 * Math.PI * RADIUS;
    const setAll = (el, css) => { for (const k in css) el.style.setProperty(k, css[k], 'important'); };
    let box = null, disc, svg, ring, spin = null;

    function build() {
        // The box starts at the header's lower edge and clips, so the disc
        // slides out from under the header.
        box = document.createElement('aside');
        box.id = 'rptr-box';
        box.setAttribute('aria-hidden', 'true');
        setAll(box, {
            display: 'block', visibility: 'visible', position: 'fixed', left: '0', right: '0', top: '0',
            height: (SIZE + REST + 16) + 'px', margin: '0', padding: '0', border: '0', background: 'none',
            overflow: 'hidden', 'pointer-events': 'none', 'z-index': '2147483000',
        });
        disc = document.createElement('span');
        setAll(disc, {
            display: 'block', position: 'absolute', top: '0', left: '50%', width: SIZE + 'px', height: SIZE + 'px',
            'margin-left': -SIZE / 2 + 'px', 'border-radius': '50%', 'box-sizing': 'border-box',
            background: 'var(--color-neutral-background, Canvas)',
            border: '1px solid var(--color-neutral-border, rgba(128,128,128,.35))',
            'box-shadow': '0 2px 8px rgba(0,0,0,.3)',
        });
        svg = document.createElementNS(SVG, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        setAll(svg, { display: 'block', width: '24px', height: '24px', margin: '7px' });
        ring = document.createElementNS(SVG, 'circle');
        for (const [k, v] of [['cx', 12], ['cy', 12], ['r', RADIUS]]) ring.setAttribute(k, v);
        setAll(ring, {
            fill: 'none', stroke: 'var(--color-neutral-content-weak, #8a8a8a)', 'stroke-width': '2.5px',
            'stroke-linecap': 'round', 'stroke-dasharray': String(ROUND),
        });
        svg.appendChild(ring);
        disc.appendChild(svg);
        box.appendChild(disc);
    }

    // Lower edge of Reddit's header, or 0 if it is not at the top of the window.
    function headerBottom() {
        for (const el of document.querySelectorAll('reddit-header-large, reddit-header-small, shreddit-header, header')) {
            if (el.closest('shreddit-post, article')) continue;
            const r = el.getBoundingClientRect();
            if (r.width > window.innerWidth / 2 && r.height > 20 && r.height < 200 && r.top < 60) return Math.max(0, r.bottom);
        }
        return 0;
    }

    function draw(pulled, smooth) {
        const p = Math.max(0, Math.min(1, pulled / PULL));
        setAll(disc, {
            transition: smooth ? 'transform .2s ease-out, opacity .2s ease-out' : 'none',
            transform: 'translateY(' + ((SIZE + REST) * p - SIZE) + 'px)',
            opacity: String(Math.min(1, p * 2)),
        });
        ring.style.setProperty('stroke-dashoffset', String(ROUND * (1 - p * 0.8)), 'important');
        ring.style.setProperty('stroke', p >= 1
            ? 'var(--color-brand-background, #ff4500)' : 'var(--color-neutral-content-weak, #8a8a8a)', 'important');
        if (!spin) svg.style.setProperty('transform', 'rotate(' + (p * 270 - 90) + 'deg)', 'important');
    }

    let hideTimer = 0;
    function show() {
        clearTimeout(hideTimer);
        if (!box) build();
        box.style.setProperty('top', headerBottom() + 'px', 'important');
        if (!box.isConnected) document.documentElement.appendChild(box);
    }
    function hide() {
        if (!box || !box.isConnected) return;
        if (spin) { spin.cancel(); spin = null; }
        draw(0, true);
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => box.remove(), 250);
    }

    // --- Refresh ---------------------------------------------------------------
    let refreshing = false, giveUp = 0;
    function refresh() {
        if (navigator.onLine === false) { hide(); return; }
        refreshing = true;
        draw(PULL, true);
        // !important in a style beats an animation, so make way for it.
        svg.style.removeProperty('transform');
        spin = svg.animate([{ transform: 'rotate(180deg)' }, { transform: 'rotate(540deg)' }], { duration: 800, iterations: Infinity });
        giveUp = setTimeout(done, GIVE_UP);
        // Two frames, so the spinner is on screen before the page goes.
        requestAnimationFrame(() => requestAnimationFrame(() => location.reload()));
    }
    function done() {
        clearTimeout(giveUp);
        refreshing = false;
        hide();
    }
    window.addEventListener('pageshow', (e) => { if (e.persisted && refreshing) done(); });

    // --- Gesture ---------------------------------------------------------------
    const isHeader = (el) => /(^|-)header(-|$)/.test(el.localName);

    function writing() {
        if (/\/submit(\/|$)/.test(location.pathname)) return true;
        let el = document.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
        if (el && (el.isContentEditable || el.localName === 'input' || el.localName === 'textarea')) return true;
        // A comment that was started and left.
        for (const box of document.querySelectorAll('shreddit-composer [contenteditable="true"], shreddit-composer textarea')) {
            if ((box.value || box.textContent || '').trim()) return true;
        }
        return false;
    }

    // Does this drag belong to the page, not to something on top of it?
    function onPage(path) {
        for (const el of path) {
            if (el.nodeType !== 1 || el === document.body || el === document.documentElement) continue;
            if (el.localName === 'dialog' || el.localName === 'input' || el.getAttribute('role') === 'dialog' || el.hasAttribute('popover')) return false;
            const cs = getComputedStyle(el);
            if (/auto|scroll/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) return false;
            if (cs.position === 'fixed') return isHeader(el) || !!el.querySelector('header') || !!el.closest('header');
        }
        return true;
    }
    // A page that is held still belongs to whatever is open over it.
    const held = () => [document.documentElement, document.body].some(el => el && getComputedStyle(el).overflowY === 'hidden');
    const zoomed = () => !!window.visualViewport && window.visualViewport.scale > 1.01;

    let pull = null;            // { id, x, y, dy, on }
    function drop() {
        if (pull && pull.on) hide();
        pull = null;
    }

    window.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) { drop(); return; }
        if (refreshing || window.scrollY > 0 || zoomed() || held() || writing() || !onPage(e.composedPath())) return;
        const t = e.touches[0];
        pull = { id: t.identifier, x: t.clientX, y: t.clientY, dy: 0, on: false };
    }, { passive: true, capture: true });

    window.addEventListener('touchmove', (e) => {
        if (!pull) return;
        const t = Array.from(e.touches).find(n => n.identifier === pull.id);
        if (!t || window.scrollY > 0) { drop(); return; }
        const dx = t.clientX - pull.x, dy = t.clientY - pull.y;
        if (!pull.on) {
            if (Math.hypot(dx, dy) < SLOP) return;
            // Sideways (a gallery, the sidebar) or up: not a pull.
            if (dy < Math.abs(dx) * 1.5) { drop(); return; }
            pull.on = true;
            show();
        }
        pull.dy = dy;
        draw(dy - SLOP, false);
    }, { passive: true, capture: true });

    window.addEventListener('touchend', () => {
        if (!pull) return;
        const go = pull.on && pull.dy - SLOP >= PULL;
        if (!go) { drop(); return; }
        pull = null;
        refresh();
    }, { passive: true, capture: true });
    window.addEventListener('touchcancel', drop, { passive: true, capture: true });
})();
