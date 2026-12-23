// ==UserScript==
// @name         Reddit Centered Search
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.1.9
// @description  Centres Reddit's search box in the window, so it lines up with Safari's address bar, with the sidebar expanded or collapsed. Also keeps the back arrow clear of the sidebar and its handle, and the iPad / iPhone status bar solid when Reddit runs as a Home Screen app.
// @author       heyflorin
// @match        https://www.reddit.com/*
// @match        https://new.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        none
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Centered%20Search.user.js
// @downloadURL  https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Centered%20Search.user.js
// ==/UserScript==

// HOW IT WORKS
// ---------------------------------------------------------------------------
// Reddit lays its search box out inside the header's middle column, which is
// not the middle of the window: it sits left of centre, and moves when the
// sidebar opens or closes. Safari's address bar is centred in the window.
//
// The script measures where the visible search pill is, works out how far its
// centre is from the centre of the window, and shifts the search element by
// that much (position: relative + left, so nothing else in the header moves
// and no layout is rebuilt). The shift is limited so the box never runs into
// the buttons beside it; on a narrow window that can mean a smaller shift or
// none.
//
// BACK ARROW. On a post, Reddit puts a back arrow at the left end of the
// header. With the sidebar running the full height of the window, the sidebar
// and the round handle on its edge cover it. The arrow is shifted to just
// right of the handle, wherever the handle is, so it is clear with the sidebar
// expanded, collapsed, or moving. If nothing is in its way it is left alone.
//
// STATUS BAR. As a Home Screen app on iPad and iPhone, posts showed through
// behind the clock while scrolling. The system only fills that area if it finds
// a fixed or sticky element at the very top of the page that is full width,
// more than 10px high and has a solid background-color (theme-color is not
// looked at). So a strip like that is added, in the header's own colour. It
// paints nothing over the header (background-clip: text) and lets taps through;
// a backing in the same colour hangs above it, where the status bar is.
//
// NO FLASH. The script starts before the page is drawn and, while the page
// loads, re-measures on every frame just before the browser paints it, so the
// box is already in place on the first frame it appears in and stays there as
// the rest of the header arrives. The same per-frame following runs for a
// moment after a tap, a key press or a window resize, and for as long as the
// sidebar is moving, so everything tracks its animation instead of jumping at
// the end. The sidebar's own state is watched too, so opening or closing it by
// any means (its button, a keyboard shortcut, another script) is acted on in
// the same frame. Otherwise it checks once a second.

// The status bar part stands on its own, ahead of the "one copy per page" check
// below: an older copy of this script (from a browser extension, say) that got
// there first would otherwise keep it from running.
(function () {
    'use strict';

    const root = document.documentElement;
    const alive = (name) => {
        root.removeAttribute('data-' + name + '-alive');
        document.dispatchEvent(new Event(name + ':ping'));
        return root.hasAttribute('data-' + name + '-alive');
    };
    if (!root || alive('rcsb')) return;
    document.addEventListener('rcsb:ping', () => root.setAttribute('data-rcsb-alive', ''));
    const OTHER = alive('rcs');
    const BY_TAG = !!(document.currentScript && document.currentScript.src);
    const SOURCE = document.currentScript && document.currentScript.src ? document.currentScript.src.replace(/^.*(?=\?)/, 'Proxygen ') : 'an extension';

    // --- Status bar (Home Screen app on iPad / iPhone only) --------------------
    const VERSION = '0.1.9';
    const touch = navigator.maxTouchPoints > 0;
    const mode = ['standalone', 'fullscreen', 'minimal-ui'].find(m => window.matchMedia('(display-mode: ' + m + ')').matches) || 'browser';
    const homeScreenApp = touch && (navigator.standalone === true || mode !== 'browser');
    const setAll = (el, css) => { for (const k in css) el.style.setProperty(k, css[k], 'important'); };
    // Ordinary tags, not made-up ones: pages commonly hide custom elements that
    // were never defined (:not(:defined)), which left all of this invisible.
    // Not <div>s either: page-level rules hide some of those.
    const make = (tag, id) => {
        const el = document.createElement(tag);
        el.id = id;
        setAll(el, { visibility: 'visible', opacity: '1', transform: 'none', 'clip-path': 'none', 'max-width': 'none', 'max-height': 'none', 'min-height': '0' });
        return el;
    };
    let strip = null, stripLook = '';

    function solid(el) {
        const c = getComputedStyle(el).backgroundColor;
        const m = /^rgba\((?:[^,]+,){3}\s*([\d.]+)\s*\)$/.exec(c) || /\/\s*([\d.]+)\s*\)$/.exec(c);
        return !c || c === 'transparent' || (m && parseFloat(m[1]) < 0.75) ? '' : c;
    }
    // What the header looks like: its colour, and how far down the screen its
    // painted part starts (below the status bar, if the page runs under it).
    function headerLook() {
        const root = document.documentElement;
        const header = document.querySelector('header');
        let colour = '', from = '', top = 0;
        for (let n = header && (header.querySelector('nav') || header); n; n = n.parentElement) {
            const c = solid(n);
            if (!c) continue;
            colour = c;
            from = n.localName;
            if (n !== root && n !== document.body) top = n.getBoundingClientRect().top;
            break;
        }
        // Painted some other way (a pseudo-element, a sibling): Reddit's page colour.
        if (!colour) {
            colour = getComputedStyle(root).getPropertyValue('--color-neutral-background').trim();
            from = 'variable';
        }
        if (!colour) {
            colour = root.classList.contains('theme-light') ? '#ffffff' : '#0e1113';
            from = 'default';
        }
        return { colour, from, top: top > 0 && top < 80 ? Math.ceil(top) : 0 };
    }
    function syncStatusBar() {
        if (!homeScreenApp || !document.querySelector('header')) return;
        if (!strip) {
            strip = make('aside', 'rcs-statusbar');
            strip.setAttribute('aria-hidden', 'true');
            setAll(strip, {
                display: 'block', position: 'fixed', top: '0', left: '0', right: '0', height: '11px',
                margin: '0', padding: '0', border: '0', 'z-index': '2147483646', 'pointer-events': 'none',
                '-webkit-background-clip': 'text', 'background-clip': 'text',
            });
            const back = make('p', 'rcs-statusbar-back');
            setAll(back, { display: 'block', margin: '0', padding: '0', position: 'absolute', top: '-80px', left: '0', right: '0', 'pointer-events': 'none' });
            strip.appendChild(back);
        }
        const look = headerLook();
        const key = look.colour + '|' + look.top;
        if (key !== stripLook) {
            stripLook = key;
            strip.style.setProperty('background-color', look.colour, 'important');
            setAll(strip.firstChild, {
                'background-color': look.colour,
                height: 'calc(80px + max(' + look.top + 'px, env(safe-area-inset-top, 0px)))',
            });
        }
        if (!strip.isConnected) document.documentElement.appendChild(strip);
    }

    // TEMPORARY: what this device reports, on screen, to be screenshotted.
    // Tap it to dismiss it for good. Nothing is sent anywhere.
    const NOTE_KEY = 'rcs-note-' + VERSION;
    let noteEl = null, noteOff = false;
    try { noteOff = !!localStorage.getItem(NOTE_KEY); } catch (e) { /* shown each time */ }
    function note() {
        if (noteOff || !document.body) return;
        if (!noteEl) {
            noteEl = make('aside', 'rcs-note');
            setAll(noteEl, {
                display: 'block', position: 'fixed', left: '12px', right: '12px', top: '140px', 'z-index': '2147483647',
                'padding-top': 'env(safe-area-inset-top, 0px)', background: '#e25a00', color: '#fff', 'border-radius': '10px',
            });
            const text = make('p', 'rcs-note-text');
            setAll(text, { display: 'block', margin: '0', color: '#fff', padding: '10px 12px', font: '13px/1.45 ui-monospace, Menlo, monospace', 'white-space': 'pre-wrap', 'overflow-wrap': 'anywhere' });
            noteEl.appendChild(text);
            noteEl.addEventListener('click', () => {
                noteOff = true;
                try { localStorage.setItem(NOTE_KEY, '1'); } catch (e) { /* this page only */ }
                noteEl.remove();
            });
        }
        if (!noteEl.isConnected) document.body.appendChild(noteEl);
        const n = Math.round, vv = window.visualViewport, look = headerLook();
        const box = el => { if (!el) return 'none'; const r = el.getBoundingClientRect(); return n(r.left) + ',' + n(r.top) + ' ' + n(r.width) + 'x' + n(r.height); };
        const header = document.querySelector('header');
        const chain = [];
        for (let e = header && (header.querySelector('nav') || header); e && e !== document.body && chain.length < 7; e = e.parentElement) {
            const cs = getComputedStyle(e);
            chain.push(e.localName + ' ' + cs.position + ' [' + box(e) + '] bg ' + cs.backgroundColor + (cs.backdropFilter && cs.backdropFilter !== 'none' ? ' blur' : ''));
        }
        const metas = Array.from(document.querySelectorAll('meta[name="viewport"], meta[name^="apple-mobile"], meta[name="theme-color"]'))
            .map(m => m.name + '=' + m.content).join(' | ');
        const lines = [
            'Status bar check, Centered Search ' + VERSION + ' (screenshot this, then tap to close)',
            'loaded from ' + SOURCE + ', another copy already running: ' + (OTHER ? 'YES' : 'no'),
            'app: standalone=' + navigator.standalone + ' mode=' + mode + ' touch=' + navigator.maxTouchPoints + ' -> ' + (homeScreenApp ? 'yes' : 'NO'),
            'page top ' + (vv ? vv.pageTop : '?') + ' scroll ' + scrollY + ' hidden ' + document.hidden + (problem ? ' PROBLEM ' + problem : ''),
            'window ' + innerWidth + 'x' + innerHeight + ' screen ' + screen.width + 'x' + screen.height + ' view ' + (vv ? n(vv.width) + 'x' + n(vv.height) + ' at ' + n(vv.offsetTop) + ' x' + vv.scale.toFixed(2) : '?') +
                ' safe-top ' + getComputedStyle(noteEl).paddingTop,
            'colour ' + look.colour + ' from ' + look.from + ', header paint starts ' + look.top,
            'strip ' + (strip && strip.isConnected ? box(strip) + ' back ' + box(strip.firstChild) : 'none'),
            ...chain,
            metas,
        ].join('\n');
        if (noteEl.firstChild.textContent !== lines) noteEl.firstChild.textContent = lines;
    }

    // Not held back while the page is hidden or over-scrolled, like the rest of
    // this script is: a fixed strip moves nothing, and an app whose page starts
    // below the status bar may report being over-scrolled all the time.
    let problem = '';
    const attempt = (fn) => { try { fn(); } catch (e) { problem = fn.name + ': ' + e; } };
    const tick = () => { attempt(syncStatusBar); attempt(note); };
    if (touch || BY_TAG) {
        tick();
        document.addEventListener('DOMContentLoaded', tick);
        setInterval(tick, 1000);
    }
})();

(function () {
    'use strict';

    // One copy per page (the extension can inject a script twice).
    {
        const root = document.documentElement;
        if (root) {
            root.removeAttribute('data-rcs-alive');
            document.dispatchEvent(new Event('rcs:ping'));
            if (root.hasAttribute('data-rcs-alive')) return;
        }
        document.addEventListener('rcs:ping', () => document.documentElement.setAttribute('data-rcs-alive', ''));
    }

    const GAP = 12;        // least space kept to the buttons on either side
    const MIN_WIDTH = 200; // narrower than this it is not a search box (an icon on phones)
    const HOSTS = [
        'reddit-search-large',
        'header search-dynamic-id-cache-controller',
        'header [role="search"]',
        'header form[action*="/search"]',
    ];

    let host = null;       // the element that is shifted
    let applied = 0;       // the shift currently on it, px
    let viaLeft = true;

    function findHost() {
        for (const sel of HOSTS) {
            const el = document.querySelector(sel);
            if (el) return el;
        }
        return null;
    }

    function deepInput(root, depth) {
        if (!root || depth > 6) return null;
        const hit = root.querySelector('input');
        if (hit) return hit;
        for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
                const inner = deepInput(el.shadowRoot, depth + 1);
                if (inner) return inner;
            }
        }
        return null;
    }

    // The rounded box you see. The search element itself can be wider than it.
    function pillOf(el) {
        let best = null;
        let n = deepInput(el.shadowRoot, 0) || deepInput(el, 0);
        while (n && n !== el) {
            if (n.nodeType === 1 && n.localName !== 'input') {
                const cs = getComputedStyle(n);
                if (parseFloat(cs.borderTopLeftRadius) > 0 && n.getBoundingClientRect().width >= MIN_WIDTH) best = n;
            }
            n = n.parentElement || n.getRootNode()?.host || null;
        }
        return best || el;
    }

    function clear() {
        if (host && applied) {
            host.style.removeProperty(viaLeft ? 'left' : 'translate');
            if (viaLeft && host.dataset.rcsRel) host.style.removeProperty('position');
            delete host.dataset.rcsRel;
        }
        applied = 0;
    }

    function put(dx) {
        if (Math.abs(dx - applied) < 0.5) return;
        if (!dx) { clear(); return; }
        if (!applied) {
            const pos = getComputedStyle(host).position;
            viaLeft = pos === 'static' || pos === 'relative';
            if (pos === 'static') { host.style.position = 'relative'; host.dataset.rcsRel = '1'; }
        }
        if (viaLeft) host.style.setProperty('left', dx + 'px', 'important');
        else host.style.setProperty('translate', dx + 'px', 'important');
        applied = dx;
    }

    // iOS rubber band at the top of the page: no page writes while it runs.
    const bouncing = () => window.scrollY < 0 || (window.visualViewport ? window.visualViewport.pageTop < 0 : false);

    // --- Back arrow ----------------------------------------------------------
    let arrow = null;      // the element that is shifted
    let arrowShift = 0;    // the shift currently on it, px

    function findArrow() {
        const el = document.querySelector('header pdp-back-button') || document.querySelector('pdp-back-button');
        if (!el) return null;
        // A wrapper without a box of its own cannot be moved; its button can.
        if (getComputedStyle(el).display !== 'contents') return el;
        return (el.shadowRoot && el.shadowRoot.querySelector('a, button')) || el.querySelector('a, button');
    }

    // position: relative + left, because a translate does nothing to an inline
    // element, which is what a custom element is unless told otherwise.
    let arrowProp = 'left';
    function putArrow(dx) {
        if (Math.abs(dx - arrowShift) < 0.5) return;
        if (!dx) {
            arrow.style.removeProperty(arrowProp);
            arrow.style.removeProperty('transition');
            if (arrow.dataset.rcsRel) arrow.style.removeProperty('position');
            delete arrow.dataset.rcsRel;
        } else {
            if (!arrowShift) {
                const pos = getComputedStyle(arrow).position;
                arrowProp = pos === 'static' || pos === 'relative' ? 'left' : 'translate';
                if (pos === 'static') { arrow.style.position = 'relative'; arrow.dataset.rcsRel = '1'; }
            }
            arrow.style.setProperty('transition', 'none', 'important');   // move with the sidebar, not after it
            arrow.style.setProperty(arrowProp, dx + 'px', 'important');
        }
        arrowShift = dx;
    }

    // Watch the sidebar's state: the classes and styles on the handle and
    // everything around it, and on the page grid (flex-nav-expanded/collapsed).
    // An observer runs before the browser paints, so the change and the
    // arrow's move land in the same frame.
    let sidebarParts = [];
    const sidebarObserver = new MutationObserver(() => { sync(); follow(700); });
    function watchSidebar() {
        const parts = new Set(document.querySelectorAll('.flex-nav-collapsed, .flex-nav-expanded, #left-sidebar-container, #left-sidebar'));
        for (const h of document.querySelectorAll('button[id^="flex-nav-"]')) {
            for (let n = h; n && n.nodeType === 1; n = n.parentElement) parts.add(n);
        }
        const list = [...parts];
        if (list.length === sidebarParts.length && list.every((n, i) => n === sidebarParts[i])) return;
        sidebarObserver.disconnect();
        sidebarParts = list;
        for (const n of list) sidebarObserver.observe(n, { attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-expanded'], childList: true });
    }

    // While the sidebar toggles, Reddit can hide, rebuild or misplace the handle
    // for a moment. Taking that at face value would drop the arrow back to its
    // original spot and then move it out again. So the handle's resting place is
    // remembered for each sidebar state, and used until the handle is back.
    const DOUBT_MS = 800;       // a missing handle is believed after this long
    const REST_MS = 400;        // unmoved for this long, the handle is at rest
    const REST_KEY = 'rcs-handle-rest';
    let rest = {};
    try { rest = JSON.parse(sessionStorage.getItem(REST_KEY)) || {}; } catch (e) { /* start empty */ }
    let lastEdge = null, lastState = '', movedAt = 0;   // the handle at the last look
    let wasNear = false, doubtSince = 0;
    const sidebarState = () => document.querySelector('.flex-nav-expanded') ? 'expanded'
        : document.querySelector('.flex-nav-collapsed') ? 'collapsed' : 'unknown';

    function syncArrow() {
        const el = findArrow();
        if (el !== arrow) {
            if (arrow) putArrow(0);
            arrow = el;
            arrowShift = 0;
        }
        if (!arrow) return;
        // Reddit re-rendered the arrow and wiped the shift.
        if (arrowShift && !arrow.style.getPropertyValue(arrowProp)) arrowShift = 0;
        const a = arrow.getBoundingClientRect();
        if (a.width <= 0 || a.height <= 0) return;
        if (a.bottom <= 0) return;     // scrolled away: nothing to see, keep the shift

        // The handle straddles the sidebar's edge, so its right side is the
        // furthest point of both. (The sidebar's own box is not a safe guide to
        // its width: it can stay wide while collapsed.)
        let edge = -Infinity, near = false;
        for (const h of document.querySelectorAll('button[id^="flex-nav-"]')) {
            const b = h.getBoundingClientRect();
            if (b.width <= 0 || b.height <= 0 || getComputedStyle(h).visibility === 'hidden') continue;
            edge = Math.max(edge, b.right);
            if (b.top < a.bottom + GAP && b.bottom > a.top - GAP) near = true;
        }
        // Reddit's own sidebar starts below the header and covers nothing.
        for (const p of document.querySelectorAll('div[id^="flex-left-nav-"], #left-sidebar')) {
            const b = p.getBoundingClientRect();
            if (b.width > 0 && b.top < a.bottom - 1 && b.bottom > a.top + 1) near = true;
        }
        const now = performance.now(), state = sidebarState();
        const lowest = Math.min(...Object.values(rest));            // Infinity when nothing is known
        const seen = edge !== -Infinity;
        const doubtful = wasNear && (!seen || !near || (lowest !== Infinity && edge < lowest - 2));
        if (doubtful && !doubtSince) doubtSince = now;
        if (!doubtful) doubtSince = 0;
        if (doubtful && now - doubtSince < DOUBT_MS) {
            follow(DOUBT_MS + 100);
            if (!(state in rest)) return;                           // nothing better known: stay put
            edge = rest[state];
            near = true;
        } else if (seen) {
            if (edge !== lastEdge || state !== lastState) {
                lastEdge = edge; lastState = state; movedAt = now;
                follow(REST_MS + 100);                              // still moving: keep following
            } else if (near && now - movedAt >= REST_MS && rest[state] !== edge) {
                rest[state] = edge;
                try { sessionStorage.setItem(REST_KEY, JSON.stringify(rest)); } catch (e) { /* this page only */ }
            }
        }
        wasNear = seen ? near : near && doubtful && now - doubtSince < DOUBT_MS;
        const home = a.left - arrowShift;                           // where Reddit put it
        putArrow(near ? Math.ceil(Math.max(0, edge + GAP - home)) : 0);
    }

    // Reddit fills the header in as you move between pages: place a new arrow
    // before it is painted rather than at the next once-a-second check.
    let watched = null;
    const headerObserver = new MutationObserver(() => { sync(); follow(300); });
    function watchHeader() {
        const header = document.querySelector('header');
        if (header === watched) return;
        headerObserver.disconnect();
        watched = header;
        if (header) headerObserver.observe(header, { childList: true, subtree: true });
    }
    // The same when Reddit rewrites the arrow's own style. Moving the arrow
    // triggers this once more, and that pass changes nothing.
    let watchedArrow = null;
    const arrowObserver = new MutationObserver(() => sync());
    function watchArrow() {
        if (arrow === watchedArrow) return;
        arrowObserver.disconnect();
        watchedArrow = arrow;
        if (arrow) arrowObserver.observe(arrow, { attributes: true, attributeFilter: ['style', 'class'] });
    }

    function sync() {
        if (bouncing()) return;
        watchHeader();
        watchSidebar();
        syncArrow();                    // first: the search box keeps clear of it
        watchArrow();
        if (!host || !host.isConnected) {
            applied = 0;
            host = findHost();
            if (!host) return;
        }
        const pill = pillOf(host);
        const r = pill.getBoundingClientRect();
        if (r.width < MIN_WIDTH || r.height <= 0) { clear(); return; }

        const left = r.left - applied, right = r.right - applied;   // where Reddit put it
        const rootRect = document.documentElement.getBoundingClientRect();
        const centre = rootRect.left + document.documentElement.clientWidth / 2;
        let want = centre - (left + right) / 2;

        // Keep clear of the header's other controls.
        let min = -Infinity, max = Infinity;
        const header = host.closest('header') || document.querySelector('header');
        if (header) {
            for (const el of header.querySelectorAll('a[href], button, [role="button"]')) {
                if (host.contains(el) || el.contains(host) || (arrow && arrow.contains(el))) continue;
                const e = el.getBoundingClientRect();
                if (e.width <= 0 || e.bottom <= r.top || e.top >= r.bottom) continue;
                if (e.left >= right - 1) max = Math.min(max, e.left - GAP - right);
                else if (e.right <= left + 1) min = Math.max(min, e.right + GAP - left);
            }
        }
        // The arrow always counts as being on the left, even where moving it
        // clear of the sidebar brought it past the search box's own left edge.
        if (arrow) {
            const e = arrow.getBoundingClientRect();
            if (e.width > 0 && e.bottom > r.top && e.top < r.bottom) min = Math.max(min, e.right + GAP - left);
        }
        if (min > max) want = 0;
        else want = Math.max(min, Math.min(max, want));
        put(Math.round(want * 2) / 2);
    }

    // follow(ms): re-measure on every frame, just before it is painted, for
    // the next ms milliseconds.
    let raf = 0, until = 0;
    function frame() {
        raf = 0;
        sync();
        if (performance.now() < until) raf = requestAnimationFrame(frame);
    }
    function follow(ms) {
        until = Math.max(until, performance.now() + ms);
        if (!raf) raf = requestAnimationFrame(frame);
    }

    window.addEventListener('resize', () => follow(300));
    window.addEventListener('pageshow', () => follow(300));
    window.visualViewport?.addEventListener('resize', () => follow(300));
    document.addEventListener('visibilitychange', () => follow(300));
    document.addEventListener('click', () => follow(700), true);   // the sidebar toggle and its animation
    document.addEventListener('keydown', () => follow(700), true);
    document.addEventListener('transitionrun', (e) => { if (sidebarParts.includes(e.target)) follow(700); }, true);
    setInterval(() => { if (!document.hidden) sync(); }, 1000);

    // From before the first paint until the page has settled.
    follow(15000);
    const settled = () => { until = Math.min(until, performance.now() + 2000); };
    if (document.readyState === 'complete') settled();
    else window.addEventListener('load', settled);
    if (document.documentElement) sync();
})();
