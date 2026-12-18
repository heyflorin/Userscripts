// ==UserScript==
// @name         Reddit No Tooltips
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.1.6
// @description  Hides the white tooltip bubbles Reddit pops up next to buttons ("Open navigation", "Expand Navigation"...), on Mac and iOS.
// @match        https://www.reddit.com/*
// @match        https://new.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        none
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/heyflorin/Userscripts/refs/heads/main/Reddit%20No%20Tooltips.user.js
// @updateURL    https://raw.githubusercontent.com/heyflorin/Userscripts/refs/heads/main/Reddit%20No%20Tooltips.user.js
// ==/UserScript==
/* jshint esversion: 11 */

// HOW IT WORKS
// Reddit's tooltips are web components (faceplate-tooltip, rpl-tooltip and
// the like): a wrapper around a button, with the bubble either as a child in
// slot="content" or drawn inside the component's own shadow tree. Many of
// them also live inside OTHER components' shadow trees (the header, the
// sidebar), where a page-level stylesheet cannot reach.
//
// So the same small "hide the bubble" stylesheet is put into the page AND
// into every shadow tree (as a <style> element), found as the page builds
// itself. Nothing is removed
// and no events are blocked: the buttons, their labels for screen readers and
// everything else keep working; the bubbles are just never drawn.
//
// The browser's own little yellow hover labels (from title="...") are a
// different thing and are left alone.

(function() {
    'use strict';

    // Any element whose tag name says it is a tooltip.
    const TIP = ':is(faceplate-tooltip, rpl-tooltip, shreddit-tooltip, faceplate-tooltip-v2)';
    const isTip = (el) => /(^|-)tooltip(-|$)/.test(el.localName);

    // Used everywhere: bubbles given as children of a tooltip, or marked as one.
    const CSS_ANY = `
${TIP} > [slot="content"],
${TIP} > [slot="tooltip"],
[role="tooltip"] { display: none !important; visibility: hidden !important; pointer-events: none !important; }
`;
    // Used inside a tooltip component's own shadow tree: everything except the
    // default slot (the button it wraps) is the bubble.
    const CSS_TIP = CSS_ANY + `
slot[name], [popover], [part~="tooltip"], [part~="content"], [part~="popup"], [part~="arrow"] {
    display: none !important; visibility: hidden !important; pointer-events: none !important; }
/* ...and whatever else is in there that does not hold that default slot:
   the bubble's box and its little arrow, which otherwise stay behind empty. */
:not(slot:not([name])):not(:has(slot:not([name]))) {
    display: none !important; visibility: hidden !important; pointer-events: none !important; }
:host::before, :host::after, :has(> slot:not([name]))::before, :has(> slot:not([name]))::after {
    content: none !important; display: none !important; }
`;

    // The bubble itself is drawn one level further in: a tooltip's shadow tree
    // holds an <rpl-popper class="tooltip">, and THAT component's shadow tree
    // holds the white box (part="popup") and its arrow (part="arrow"). The
    // same popper component also draws real menus, so only poppers that
    // belong to a tooltip get this.
    const CSS_POP = CSS_ANY + `
.popup:not(:has(slot:not([name]))), [part~="popup"]:not(:has(slot:not([name]))),
.popup--arrow, [part~="arrow"] {
    display: none !important; visibility: hidden !important; pointer-events: none !important; }
`;
    const isTipPopper = (host) => {
        if (!/(^|-)popper(-|$)/.test(host.localName)) return false;
        if (host.classList.contains('tooltip')) return true;
        const outer = host.getRootNode();
        return !!(outer && outer.host && isTip(outer.host)) || !!host.closest(TIP);
    };

    // A <style> element in each tree, NOT adoptedStyleSheets: Reddit's
    // components replace a tree's adopted sheets with their own when they
    // start up (about a second after the page appears), which silently threw
    // this script's sheet away. An element stays; if a component does drop
    // it while redrawing, it is put back.
    const MARK = 'data-rnt';
    const tipRoots = new WeakSet(), popRoots = new WeakSet(), puts = new WeakMap();
    function addStyle(root) {
        if (root !== document && root.querySelector('style[' + MARK + ']')) return;
        const n = (puts.get(root) || 0) + 1;
        if (n > 50) return;               // never fight a component forever
        puts.set(root, n);
        const st = document.createElement('style');
        st.setAttribute(MARK, '');
        st.textContent = tipRoots.has(root) ? CSS_TIP : popRoots.has(root) ? CSS_POP : CSS_ANY;
        (root === document ? (document.head || document.documentElement) : root).appendChild(st);
    }

    const observer = new MutationObserver((records) => {
        const seen = new Set();
        for (const rec of records) {
            for (const n of rec.addedNodes) if (n.nodeType === 1) scan(n);
            const root = rec.target.getRootNode ? rec.target.getRootNode() : null;
            if (root && root !== document && done.has(root)) seen.add(root);
        }
        for (const root of seen) addStyle(root);
        if (!document.querySelector('style[' + MARK + ']')) addStyle(document);
    });
    const done = new WeakSet();
    const WATCH = { childList: true, subtree: true };

    // Every shadow tree seen so far (plus the page itself).
    const roots = new Set([document]);
    // A shadow tree: style it, look inside it, and watch it for more.
    function adopt(root, host) {
        if (!root || done.has(root)) return;
        done.add(root);
        roots.add(root);
        if (isTip(host)) tipRoots.add(root);
        else if (isTipPopper(host)) popRoots.add(root);
        addStyle(root);
        observer.observe(root, WATCH);
        for (const el of root.querySelectorAll('*')) check(el);
    }
    // Only custom elements (a dash in the name) can carry a shadow tree that
    // Reddit made. One that is not set up yet is looked at again when it is.
    const waiting = new Set();
    function check(el) {
        if (el.localName.indexOf('-') < 0) return;
        if (el.shadowRoot) { adopt(el.shadowRoot, el); return; }
        const name = el.localName;
        if (waiting.has(name) || !window.customElements || customElements.get(name)) {
            // Defined already but no tree yet: it may attach one a moment later.
            if (isTip(el)) setTimeout(() => { if (el.shadowRoot) adopt(el.shadowRoot, el); }, 0);
            return;
        }
        waiting.add(name);
        customElements.whenDefined(name).then(() => {
            waiting.delete(name);
            requestAnimationFrame(() => {
                for (const e of deepAll(name)) if (e.shadowRoot) adopt(e.shadowRoot, e);
            });
        }, () => waiting.delete(name));
    }
    function scan(node) {
        check(node);
        for (const el of node.querySelectorAll('*')) check(el);
    }
    // Every element with this tag name, through the shadow trees seen so far.
    function deepAll(name) {
        const out = [];
        for (const r of roots) {
            if (r !== document && !r.host?.isConnected) { roots.delete(r); continue; }
            out.push(...r.querySelectorAll(name));
        }
        return out;
    }

    // Shadow trees made from now on are caught as they are created, where the
    // script is allowed to see the page's own functions.
    try {
        const orig = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function(init) {
            const root = orig.call(this, init);
            try { adopt(root, this); } catch (e) { /* never break the page */ }
            return root;
        };
    } catch (e) { /* not possible here: the scan below still finds open trees */ }

    function start() {
        addStyle(document);
        observer.observe(document.documentElement, WATCH);
        scan(document.documentElement);
    }
    if (document.documentElement) start();
    else new MutationObserver((_, o) => { if (document.documentElement) { o.disconnect(); start(); } }).observe(document, { childList: true });

    // Late safety net: components that were set up between scans.
    let sweeps = 0;
    const sweep = () => {
        scan(document.documentElement);
        for (const r of [...roots]) if (r !== document) for (const el of r.querySelectorAll('*')) check(el);
        for (const r of roots) if (r !== document) addStyle(r);
        if (++sweeps < 8) setTimeout(sweep, 1000 * sweeps);
    };
    document.addEventListener('DOMContentLoaded', sweep);
})();
