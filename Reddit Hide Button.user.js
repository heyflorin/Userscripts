// ==UserScript==
// @name         Reddit Hide Button
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.1.3
// @description  Puts a Hide button on every post card, next to Share, so hiding a post no longer needs the "..." menu.
// @author       heyflorin
// @match        https://www.reddit.com/*
// @match        https://new.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        none
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Hide%20Button.user.js
// @downloadURL  https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Hide%20Button.user.js
// ==/UserScript==

// HOW IT WORKS
// ---------------------------------------------------------------------------
// Each post's buttons (votes, comments, share) sit in one row inside the
// post's shadow tree. The script adds a "Hide" pill at the end of that row,
// sized and coloured from the pills already there.
//
// Pressing it does exactly what you would do by hand: it finds the "Hide"
// entry of the post's own "..." menu and presses it, opening the menu first
// if Reddit has not built its entries yet. So the hiding itself, the "post
// hidden / undo" notice and everything else is Reddit's own doing - the
// script sends nothing to Reddit by itself.
//
// NARROW CARDS. Where the row has no room for it (two columns in portrait),
// Share and Hide show only their icons, on all cards of that width so they look
// alike. Wider cards keep the words.
//
// If the entry cannot be found the button says so, and a small orange note at
// the bottom of the page lists what the menu contained (tap it to dismiss).

(function () {
    'use strict';

    // One copy per page (the extension can inject a script twice).
    {
        const root = document.documentElement;
        root.removeAttribute('data-rhb-alive');
        document.dispatchEvent(new Event('rhb:ping'));
        if (root.hasAttribute('data-rhb-alive')) return;
        document.addEventListener('rhb:ping', () => document.documentElement.setAttribute('data-rhb-alive', ''));
    }

    const VERSION = '0.1.3';
    const LABELS = ['hide', 'hide post'];          // the menu entry's text, lower case
    const MENU = 'shreddit-post-overflow-menu';
    const ICON = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z"/><circle cx="10" cy="10" r="2.4"/><path d="M3.5 3.5l13 13"/></svg>';

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // Every element under root, through open shadow roots.
    function* deep(root, depth = 0) {
        if (!root || depth > 8) return;
        for (const el of root.querySelectorAll('*')) {
            yield el;
            if (el.shadowRoot) yield* deep(el.shadowRoot, depth + 1);
        }
    }

    // --- the row -------------------------------------------------------------

    function findRow(post) {
        for (const root of [post.shadowRoot, post]) {
            if (!root) continue;
            const comments = root.querySelector('[data-post-click-location="comments-button"], [name="comments-action-button"]');
            const vote = root.querySelector('[data-post-click-location="vote"]') ||
                root.querySelector('button[upvote]');
            if (!comments || !vote) continue;
            // The nearest box that holds both pills.
            let row = comments.parentElement;
            while (row && !row.contains(vote)) row = row.parentElement;
            if (row) return { row, pill: comments };
        }
        return null;
    }

    // The stacking level Reddit gives its own pill: set on the pill itself or on
    // a box around it inside the row.
    function liftOf(pill, row) {
        for (let n = pill; n && n !== row; n = n.parentElement) {
            const z = parseInt(getComputedStyle(n).zIndex, 10);
            if (z > 0) return z;
        }
        return 1;
    }

    function makeButton(row, pill, post) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rhb-hide';
        b.title = 'Hide this post';
        b.setAttribute('aria-label', 'Hide this post');
        b.innerHTML = ICON + '<span>Hide</span>';
        const ps = getComputedStyle(pill);
        const h = parseFloat(ps.height) || 32;
        const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
        b.style.cssText = [
            'all: unset', 'box-sizing: border-box', 'display: inline-flex', 'align-items: center', 'gap: 6px',
            'flex: none', 'cursor: pointer', 'white-space: nowrap', '-webkit-tap-highlight-color: transparent',
            'height: ' + h + 'px', 'padding: 0 12px', 'border-radius: 999px',
            'background: var(--color-secondary-background, rgba(128,128,128,.2))',
            'color: var(--color-secondary-onBackground, inherit)',
            'font-family: ' + ps.fontFamily, 'font-size: ' + ps.fontSize, 'font-weight: ' + ps.fontWeight,
            'line-height: 1', gap ? '' : 'margin-left: 8px',
            // Reddit lays an invisible link to the post over the whole card and
            // lifts its own buttons above it. Without the same lift a tap on
            // this button lands on that link and opens the post. No higher than
            // Reddit's own, though, or it is drawn over the page header too.
            'position: relative', 'z-index: ' + liftOf(pill, row), 'pointer-events: auto',
        ].filter(Boolean).join(' !important; ') + ' !important;';
        b.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            hide(post, b);
        });
        return b;
    }

    // --- icons only where the words do not fit -------------------------------

    const fits = new Map();          // row -> { post, row, b, own, undo, share }
    const tight = new Map();         // post id -> widest row its words did not fit in
    const MIN_GAP = 6;               // least space kept before the Hide button

    // Every element in the row as drawn: through slots and open shadow roots.
    function* drawn(root, depth = 0) {
        if (depth > 12) return;
        const kids = root.localName === 'slot' && root.assignedElements().length ? root.assignedElements()
            : (root.shadowRoot || root).children;
        for (const el of kids) { yield el; yield* drawn(el, depth + 1); }
    }

    // Reddit's Share button: the parts that hold the word, and its icon.
    function findShare(row, b) {
        const words = [];
        let icon = null, button = null, host = null;
        for (const el of drawn(row)) {
            if (el === b || b.contains(el)) continue;
            if (!host && el.localName.includes('share') && el.getBoundingClientRect().width > 40) host = el;
            const own = Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim().toLowerCase();
            if (own === 'share' && el.localName !== 'title' && el.getBoundingClientRect().width > 2) words.push(el);
        }
        if (!words.length) return host && { words, host };
        for (let n = words[0]; n && n !== row; n = n.assignedSlot || n.parentElement || n.getRootNode().host) {
            if (!icon) icon = n.querySelector('svg');
            if (n.localName === 'button' || n.localName === 'a') { button = n; break; }
        }
        return { words, icon, button };
    }

    // Where the row is cut off on the right.
    function limitOf(row, post) {
        let right = Infinity;
        for (let n = row; n; n = n.assignedSlot || n.parentElement || n.getRootNode().host) {
            if (n === row || getComputedStyle(n).overflowX !== 'visible') right = Math.min(right, n.getBoundingClientRect().right);
            if (n === post) break;
        }
        return right;
    }

    function setCompact(f, on) {
        const word = f.b.querySelector('span');
        if (!on) {
            for (const [el, prop, value, priority] of f.undo.splice(0).reverse()) {
                if (value) el.style.setProperty(prop, value, priority); else el.style.removeProperty(prop);
            }
            word.style.removeProperty('display');
            f.share = null;
            return;
        }
        if (!f.b.dataset.failed) word.style.setProperty('display', 'none', 'important');
        if (f.share && [f.share.host, ...f.share.words].every(w => !w || w.isConnected)) return;
        f.share = findShare(f.row, f.b);
        if (!f.share) return;
        const set = (el, prop, value) => {
            f.undo.push([el, prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
            el.style.setProperty(prop, value, 'important');
        };
        const { words, icon, button, host } = f.share;
        if (host) {                  // its inside cannot be read: show only its start, the icon
            for (const [k, v] of [['display', 'inline-block'], ['flex-shrink', '0'], ['max-width', '40px'], ['overflow', 'hidden'], ['border-radius', '999px']]) set(host, k, v);
            return;
        }
        for (const w of words) {
            if (w.querySelector('svg')) { set(w, 'font-size', '0'); set(w, 'column-gap', '0'); }
            else set(w, 'display', 'none');
        }
        // The space that kept the icon and the word apart.
        for (let n = icon; n && n !== button; n = n.parentElement) { set(n, 'margin-left', '0'); set(n, 'margin-right', '0'); }
        if (button && !button.hasAttribute('aria-label')) button.setAttribute('aria-label', 'Share');
    }

    // Two cards or more that are too narrow decide for all cards as narrow; a
    // single one, with an unusually long row, only for itself.
    const tightWidth = () => [...tight.values()].sort((a, b) => b - a)[1] || 0;

    function fit(f) {
        const { row, b, post } = f;
        if (!row.isConnected || b.parentElement !== row) { release(f); return; }
        const left = row.getBoundingClientRect().left, limit = limitOf(row, post), width = limit - left;
        if (!(width > 0) || !b.getBoundingClientRect().width) return;       // not laid out
        b.style.setProperty('padding', '0 12px', 'important');
        b.style.setProperty('margin-left', f.margin, 'important');
        const over = () => b.getBoundingClientRect().right - limit;
        if (width > Math.max(f.own, tightWidth()) + 1) {
            setCompact(f, false);
            if (over() <= 1) return;
            const before = tightWidth();
            f.own = width;
            tight.set(post.id || b, width);
            if (tightWidth() > before) for (const other of [...fits.values()]) if (other !== f) fit(other);
        }
        setCompact(f, true);
        // Large numbers can still push it out: tighten the button, then the space before it.
        if (over() > 1) b.style.setProperty('padding', '0 8px', 'important');
        const extra = over();
        if (extra > 0) {
            let prev = -Infinity;
            const at = b.getBoundingClientRect().left;
            for (const el of drawn(row)) {
                if (el === b || b.contains(el)) continue;
                const e = el.getBoundingClientRect();
                if (e.width > 0 && e.height > 0 && e.right <= at + 1) prev = Math.max(prev, e.right);
            }
            const room = prev === -Infinity ? 0 : at - prev - MIN_GAP;
            if (room > 0) b.style.setProperty('margin-left', (parseFloat(f.margin) - Math.min(room, extra)) + 'px', 'important');
        }
    }

    const sizes = new ResizeObserver(entries => {
        const todo = new Set();
        for (const e of entries) for (const f of fits.values()) if (f.row === e.target || f.watched.includes(e.target)) todo.add(f);
        for (const f of todo) fit(f);
    });
    function release(f) {
        for (const el of [f.row, ...f.watched]) sizes.unobserve(el);
        fits.delete(f.row);
    }
    // The row, and what is in it: numbers grow, and Reddit draws Share late or anew.
    function keepFitting(post, row, b) {
        for (const f of [...fits.values()]) if (!f.row.isConnected || f.b === b) release(f);
        const watched = Array.from(row.children).filter(el => el !== b)
            .flatMap(el => el.localName === 'slot' ? el.assignedElements({ flatten: true }) : [el]);
        const f = { post, row, b, own: 0, undo: [], share: null, watched, margin: getComputedStyle(b).marginLeft };
        fits.set(row, f);
        for (const el of [row, ...watched]) sizes.observe(el);
        fit(f);
    }

    const buttons = new WeakMap();   // post -> its Hide button

    function pass() {
        let waiting = false;
        for (const post of document.querySelectorAll('shreddit-post')) {
            const found = findRow(post);
            if (!found) { waiting = true; continue; }       // not rendered yet
            let b = buttons.get(post);
            if (b && b.parentElement === found.row) continue;
            if (!b) { b = makeButton(found.row, found.pill, post); buttons.set(post, b); }
            found.row.appendChild(b);
            keepFitting(post, found.row, b);
        }
        return waiting;
    }

    // --- pressing Reddit's own "Hide" ---------------------------------------

    const textOf = el => (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();

    function findEntry(root) {
        let best = null;
        for (const el of deep(root)) {
            if (el.localName === 'faceplate-tracker' && el.getAttribute('noun') === 'hide') return el;
            if (el.localName === 'style' || el.localName === 'script' || el.localName === 'svg') continue;
            if (LABELS.includes(textOf(el))) best = el;      // the last match is the innermost
        }
        return best;
    }

    function press(el) {
        el.click();   // the click travels up to whichever part of the entry listens for it
    }

    async function hide(post, button) {
        if (button.dataset.busy) return;
        button.dataset.busy = '1';
        const label = button.querySelector('span');
        try {
            const menu = post.querySelector(MENU) || post.shadowRoot?.querySelector(MENU);
            if (!menu) throw new Error('no ' + MENU + ' in this post');
            let entry = findEntry(menu.shadowRoot) || findEntry(menu);
            if (!entry) {
                // Reddit builds the entries when the menu is first opened.
                let trigger = null;
                for (const el of deep(menu.shadowRoot || menu)) {
                    if (el.localName === 'button') { trigger = el; break; }
                }
                if (!trigger) throw new Error('no button in ' + MENU);
                trigger.click();
                for (let i = 0; i < 50 && !entry; i++) {
                    await sleep(60);
                    entry = findEntry(menu.shadowRoot) || findEntry(menu);
                }
                if (!entry) { trigger.click(); throw new Error('no "Hide" entry after opening the menu'); }
            }
            press(entry);
        } catch (err) {
            label.textContent = 'Can’t hide';
            button.dataset.failed = '1';
            label.style.removeProperty('display');
            setTimeout(() => {
                label.textContent = 'Hide';
                delete button.dataset.failed;
                const f = [...fits.values()].find(f => f.b === button);
                if (f) fit(f);
            }, 2500);
            report(post, err);
        } finally {
            delete button.dataset.busy;
        }
    }

    // What the menu held, on screen, so it can be screenshotted.
    function report(post, err) {
        const menu = post.querySelector(MENU) || post.shadowRoot?.querySelector(MENU);
        const lines = ['Reddit Hide Button ' + VERSION + ': ' + err.message];
        if (menu) {
            lines.push('menu in ' + (post.contains(menu) ? 'post' : 'post shadow') + ', shadow ' + (menu.shadowRoot ? 'open' : 'none/closed'));
            const seen = [];
            for (const el of deep(menu.shadowRoot || menu)) {
                if (seen.length >= 40) break;
                const own = Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ').trim();
                const attrs = ['noun', 'role', 'slot', 'id'].map(a => el.getAttribute(a) ? a + '=' + el.getAttribute(a) : '').filter(Boolean).join(' ');
                if (own || attrs || el.localName.includes('-')) seen.push(el.localName + (attrs ? '[' + attrs + ']' : '') + (own ? ' "' + own.slice(0, 24) + '"' : ''));
            }
            lines.push(seen.join(' | ') || '(empty)');
        } else {
            lines.push('post children: ' + Array.from(post.children).slice(0, 20).map(c => c.localName + (c.slot ? '[' + c.slot + ']' : '')).join(' | '));
        }
        let box = document.getElementById('rhb-note');
        if (!box) {
            box = document.createElement('div');
            box.id = 'rhb-note';
            box.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;background:#e25a00;color:#fff;' +
                'font:12px/1.4 ui-monospace,Menlo,monospace;padding:10px 12px;border-radius:8px;white-space:pre-wrap;word-break:break-word;max-height:45vh;overflow:auto;';
            box.addEventListener('click', () => box.remove());
            document.body.appendChild(box);
        }
        box.textContent = lines.join('\n');
    }

    // --- when to look --------------------------------------------------------

    let timer = 0, backoff = 1;
    function run() {
        timer = 0;
        if (document.hidden) return;
        // A post whose buttons are not drawn yet: look again, less and less often.
        if (pass()) { setTimeout(arm, Math.min(500 * backoff, 15000)); backoff = Math.min(backoff * 2, 32); }
    }
    function arm() { if (!timer) timer = setTimeout(run, 250); }
    function changed() { backoff = 1; arm(); }

    const isPostNode = n => n.nodeType === 1 && (n.localName === 'shreddit-post' || !!n.querySelector?.('shreddit-post'));
    new MutationObserver(ms => {
        for (const m of ms) {
            if (Array.from(m.addedNodes).some(isPostNode)) { changed(); return; }
        }
    }).observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) changed(); });
    changed();
})();
