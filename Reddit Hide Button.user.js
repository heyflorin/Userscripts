// ==UserScript==
// @name         Reddit Hide Button
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.1.2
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

    const VERSION = '0.1.2';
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
            setTimeout(() => { label.textContent = 'Hide'; }, 2500);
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
