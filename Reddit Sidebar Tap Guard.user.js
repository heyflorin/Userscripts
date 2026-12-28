// ==UserScript==
// @name         Reddit Sidebar Tap Guard
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.1.0
// @description  Tapping Reddit's collapsed sidebar only opens it. The same tap no longer goes through to a menu item inside and takes you to another page.
// @author       heyflorin
// @match        https://www.reddit.com/*
// @match        https://new.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        none
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Sidebar%20Tap%20Guard.user.js
// @downloadURL  https://raw.githubusercontent.com/heyflorin/Userscripts/main/Reddit%20Sidebar%20Tap%20Guard.user.js
// ==/UserScript==

// HOW IT WORKS
// ---------------------------------------------------------------------------
// A tap first acts as a hover, which slides the collapsed sidebar out, and then
// as a click, which lands on whatever menu item is under the finger by then.
//
// The script notes whether the sidebar was open at the very start of the tap,
// before the page reacts to it. If it was not, the click that follows is
// dropped when it lands on something inside the sidebar. A tap or click that
// starts with the sidebar open, pinned or shown by hovering, works as usual, as
// do the round handle and the keyboard.
//
// Whether it is open is read from where the round handle on its edge is:
// Reddit keeps calling the sidebar collapsed while it is only peeking out, and
// its box can stay wide while it is hidden. Without a handle (narrow windows,
// where the menu is a drawer) nothing is done.

(function () {
    'use strict';

    // One copy per page (the extension can inject a script twice).
    const page = document.documentElement;
    if (page) {
        page.removeAttribute('data-rstg-alive');
        document.dispatchEvent(new Event('rstg:ping'));
        if (page.hasAttribute('data-rstg-alive')) return;
    }
    document.addEventListener('rstg:ping', () => document.documentElement.setAttribute('data-rstg-alive', ''));

    const PANEL = '#left-sidebar-container, div[id^="flex-left-nav-"], #left-sidebar';
    const HANDLE = 'button[id^="flex-nav-"]';
    const OPEN_MIN = 150;       // the handle is at least this far right when open, px
    const CLICK_WAIT = 1000;    // a click later than this after the tap is not its click

    function handle() {
        let best = null;
        for (const el of document.querySelectorAll(HANDLE)) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === 'hidden') continue;
            const x = r.left + r.width / 2;
            if (!best || x > best.x) best = { el, x };
        }
        return best;
    }
    // Most of the way out counts as open; still sliding does not.
    function isOpen(h) {
        const panel = document.querySelector('#left-sidebar');
        return h.x >= Math.max(OPEN_MIN, panel ? panel.offsetWidth * 0.8 : 0);
    }

    let tap = null;             // { id, x: handle's place, closed, ended }
    function begin(e) {
        if (!e.isTrusted || (tap && tap.id === e.pointerId && !tap.ended)) return;
        const h = handle();
        tap = { id: e.pointerId, x: h ? h.x : 0, closed: !!h && !isOpen(h), ended: 0 };
    }
    // A finger announces itself with pointerover, ahead of pointerdown, and the
    // page may open the sidebar on that already. A mouse hovers first: only its
    // press counts.
    window.addEventListener('pointerover', (e) => { if (e.pointerType === 'touch') begin(e); }, true);
    window.addEventListener('pointerdown', begin, true);
    const end = (e) => { if (tap && tap.id === e.pointerId) tap.ended = performance.now(); };
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);

    window.addEventListener('click', (e) => {
        const t = tap;
        if (!t || !t.closed || !e.isTrusted || e.detail === 0) return;      // 0: keyboard
        if (t.ended && performance.now() - t.ended > CLICK_WAIT) return;
        const path = e.composedPath().filter(n => n.nodeType === 1);
        if (path.some(n => n.matches(HANDLE))) return;
        const panel = path.find(n => n.matches(PANEL));
        if (!panel) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        openIfStuck(panel, t);
    }, true);

    // The tap normally opens the sidebar by itself. Not if it hid again on its
    // own while the browser still counts the last tap as hovering over it: then
    // nothing new happens, and with the click dropped the tap would do nothing.
    function openIfStuck(panel, t) {
        const still = () => {
            const h = handle();
            return tap === t && h && !isOpen(h) && h.x < t.x + 8 ? h : null;
        };
        setTimeout(() => {
            if (!still()) return;
            for (let n = panel; n && n !== document.body; n = n.parentElement) {
                for (const type of ['pointerenter', 'mouseenter']) n.dispatchEvent(new MouseEvent(type));
            }
            panel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            setTimeout(() => { const h = still(); if (h) h.el.click(); }, 250);
        }, 300);
    }
})();
