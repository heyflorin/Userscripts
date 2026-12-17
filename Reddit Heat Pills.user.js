// ==UserScript==
// @name         Reddit Heat Pills
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.4.6
// @description  Tints each post's vote and comment pills by how they rank against the other posts currently loaded, so busy posts stand out at a glance.
// @match        https://www.reddit.com/*
// @match        https://new.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        none
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/heyflorin/Userscripts/refs/heads/main/Reddit%20Heat%20Pills.user.js
// @updateURL    https://raw.githubusercontent.com/heyflorin/Userscripts/refs/heads/main/Reddit%20Heat%20Pills.user.js
// ==/UserScript==
/* jshint esversion: 11 */

// HOW IT WORKS
// ---------------------------------------------------------------------------
// Every <shreddit-post> carries its numbers as attributes (score,
// comment-count). On each pass the script ranks every loaded post against the
// others, separately for votes and for comments, and turns that percentile
// into a "heat" between 0 and 1:
//
//   - every post is tinted: the lowest-ranked gets a faint wash, and the
//     tint strengthens up to a solid fill for the top post;
//   - raise FLOOR (e.g. 0.5 = the median) to leave posts at or below that
//     percentile with Reddit's own grey pill instead.
//
// Votes run warm (amber -> deep orangered), comments run cool (cyan ->
// blue), so "heavily upvoted" and "heavily discussed" read as two different
// signals. The tint is painted as an overlay on top of Reddit's own pill
// background, which keeps it at home in both the light and the dark theme;
// the text and arrows are white wherever that is readable, and dark ink on
// the pale tints. A pill you have voted on keeps Reddit's own
// upvote/downvote colour.
//
// SUBREDDIT SIZE. 500 votes means little in a subreddit of ten million and a
// lot in one of twenty thousand, so before ranking each number is divided by
// subscribers ^ SUB_WEIGHT. Subscriber counts come from Reddit's own JSON API
// (one batched request for the subreddits on screen, same origin, your normal
// session) and are cached in localStorage for SUB_TTL_DAYS. Until a count
// arrives, or if it can't be had (private subreddit, profile post), the post
// is treated as coming from a typical-sized subreddit among those loaded.
// SUB_WEIGHT = 0 turns this off and makes no requests; 1 is a pure
// per-subscriber rate, which lets tiny subreddits dominate; 0.5 is a middle
// ground. On a single subreddit's page it changes nothing.
//
// FRESHNESS. 150 votes in two hours says more than 150 votes in a day, so
// each number is also divided by (age in hours + AGE_OFFSET_H) ^ AGE_WEIGHT.
// That is a damped rate: AGE_WEIGHT = 1 would be plain votes-per-hour, which
// over-rewards brand-new posts with a handful of votes; 0.6 lets a young post
// that is doing well pull ahead of an older one with similar numbers without
// burying an old post that is genuinely huge. AGE_OFFSET_H keeps posts only
// minutes old from being divided by almost nothing. AGE_WEIGHT = 0 turns it
// off. A post whose date can't be read is treated as having the typical age
// of those loaded.
//
// THE HEAT MENU. A "Heat" button is added beside Reddit's sort / view menus
// (or pinned bottom-right if they can't be found). Its choices are remembered:
//
//   - "Sort by heat": works on top of whichever Reddit sort is selected
//     (Hot, New, Top...). Reddit's own order is decided on its servers
//     (Hot is classically log10(score) + age / 12.5h; today's version is
//     not public), so it can't be replaced, only re-arranged afterwards.
//     This option re-orders the posts already on the page by heat score
//     instead. Reddit loads the feed a page at a time and unloads pages
//     that scroll far away, so posts are re-ordered WITHIN each loaded page,
//     hottest first, never across pages; that keeps everything you have
//     scrolled past where it was. With the Reddit Multi Column script
//     (0.3.33+) the order is handed to its grid; without it, CSS `order` is
//     used.
//   - "Votes / Comments / Both" (a three-way pill under the sort, greyed out
//     while it is off): what the sort looks at. With Both
//     it is the geometric mean of the two, so a post needs both to lead.
//   - "Adjust for Freshness / Subreddit size": switch those two factors on or
//     off. They apply to the pill colours as well as the sort.
//
// Ranks are relative to what is in the DOM right now, so colours shift as
// more posts load while scrolling. Pages with fewer than MIN_POSTS posts
// (e.g. a single post's comment page) are left untouched.
// ---------------------------------------------------------------------------

(function () {
    'use strict';

    const MIN_POSTS = 4;     // need this many posts before a ranking means anything
    const FLOOR = 0;         // 0 = tint every post; e.g. 0.5 leaves the lower half grey
    const CURVE = 1.4;       // >1 keeps mid-ranked posts subtle and saves the punch for the top
    const MIN_ALPHA = 0.16;  // tint strength at the bottom of the ramp (1 = solid at the very top)

    const SUB_WEIGHT = 0.5;  // 0 = ignore subreddit size, 1 = pure votes-per-subscriber
    const SUB_TTL_DAYS = 3;  // how long a cached subscriber count is trusted
    const SUB_MIN = 1000;    // subreddits smaller than this count as this size

    const AGE_WEIGHT = 0.6;  // 0 = ignore post age, 1 = pure votes-per-hour
    const AGE_OFFSET_H = 2;  // hours added to every post's age before dividing

    const RAMPS = {
        votes:    { attr: 'score',         cool: [255, 176, 0],  hot: [226, 61, 0] },
        comments: { attr: 'comment-count', cool: [53, 200, 232], hot: [47, 123, 255] },
    };

    // Reddit's neutral pill colour per theme; only used to judge text contrast.
    const PILL_BASE = { light: [229, 235, 238], dark: [42, 50, 54] };
    const INK = [15, 26, 28];
    const WHITE = [255, 255, 255];

    const STYLE_ID = 'rhp-style';
    const MARK = 'data-rhp-in';
    // One sheet, added to every root that holds part of a pill. The arrows and
    // icons set their own colour and background, and may sit in a nested
    // shadow root or be slotted in from outside, so each such piece is marked.
    const CSS = `
[data-rhp] {
    background-image: linear-gradient(var(--rhp-bg), var(--rhp-bg)) !important;
    color: var(--rhp-fg) !important;
}
/* Arrows and icons take the pill's text colour, hovered or not: Reddit's own
   orange / periwinkle hover colours vanish against a tinted pill. */
[data-rhp] *,
[${MARK}],
[${MARK}] *,
:host([${MARK}]) * {
    color: inherit !important;
}
/* The arrow buttons paint their own opaque circle over the pill; clear it so
   the tint shows through edge to edge... */
[data-rhp] button, [data-rhp] button *,
[${MARK}] button, [${MARK}] button *,
button[${MARK}], button[${MARK}] *,
:host([${MARK}]) button, :host([${MARK}]) button * {
    background-color: transparent !important;
}
/* ...and on hover show a soft highlight in the text colour instead. */
[data-rhp] button:hover,
[${MARK}] button:hover,
button[${MARK}]:hover,
:host([${MARK}]) button:hover {
    background-color: color-mix(in srgb, currentColor 24%, transparent) !important;
}`;

    // --- settings ------------------------------------------------------------

    const SET_KEY = 'rhp-settings';
    const S = { sort: false, votes: true, comments: true, fresh: true, size: true };
    try { Object.assign(S, JSON.parse(localStorage.getItem(SET_KEY) || '{}')); } catch (e) { /* defaults */ }
    const saveSettings = () => {
        try { localStorage.setItem(SET_KEY, JSON.stringify(S)); } catch (e) { /* not persisted */ }
    };

    // --- colour maths --------------------------------------------------------

    const lerp = (a, b, t) => a + (b - a) * t;

    function luminance([r, g, b]) {
        const f = v => {
            v /= 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    }

    function contrast(a, b) {
        const la = luminance(a), lb = luminance(b);
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    }

    function isDark() {
        const cl = document.documentElement.classList;
        if (cl.contains('theme-dark')) return true;
        if (cl.contains('theme-light')) return false;
        return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    // heat 0..1 -> { bg: translucent overlay colour, fg: text colour }
    function colours(ramp, heat, dark) {
        const rgb = ramp.cool.map((c, i) => Math.round(lerp(c, ramp.hot[i], heat)));
        const alpha = lerp(MIN_ALPHA, 1, heat);
        const base = dark ? PILL_BASE.dark : PILL_BASE.light;
        const shown = rgb.map((c, i) => lerp(base[i], c, alpha));
        // White wherever it is readable; dark ink only on the pale tints.
        const fg = contrast(shown, WHITE) >= 3 ? WHITE : INK;
        return {
            bg: `rgba(${rgb.join(', ')}, ${alpha.toFixed(3)})`,
            fg: `rgb(${fg.join(', ')})`,
        };
    }

    // --- finding things ------------------------------------------------------

    function findPill(post, kind) {
        for (const root of [post.shadowRoot, post]) {
            if (!root) continue;
            let el = null;
            if (kind === 'votes') {
                el = root.querySelector('[data-post-click-location="vote"]');
                if (!el) {
                    // Fallback: the nearest box holding both arrows.
                    el = root.querySelector('button[upvote]');
                    while (el && !el.querySelector('button[downvote]')) el = el.parentElement;
                }
            } else {
                el = root.querySelector(
                    '[data-post-click-location="comments-button"], [name="comments-action-button"]'
                );
            }
            if (el) return el;
        }
        return null;
    }

    function readValue(post, pill, ramp) {
        let raw = post.getAttribute(ramp.attr);
        if (raw === null && pill) {
            raw = pill.querySelector('faceplate-number')?.getAttribute('number') ?? null;
        }
        if (raw === null || raw === '') return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : null;
    }

    // --- post age ------------------------------------------------------------

    function ageHoursOf(post) {
        let stamp = post.getAttribute('created-timestamp');
        if (!stamp) {
            // Fallback: the "2 hr. ago" element in the post header.
            const sel = 'faceplate-timeago[ts], time[datetime]';
            const el = post.querySelector(sel) || post.shadowRoot?.querySelector(sel);
            stamp = el?.getAttribute('ts') || el?.getAttribute('datetime');
        }
        const t = stamp ? Date.parse(stamp) : NaN;
        return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 36e5) : null;
    }

    // Median of the non-null numbers in a list, or fallback if there are none.
    function typicalOf(list, fallback) {
        const known = list.filter(v => v !== null).sort((a, b) => a - b);
        return known.length ? known[known.length >> 1] : fallback;
    }

    // --- subreddit sizes -----------------------------------------------------

    const SUB_KEY = 'rhp-subscribers';
    const subs = new Map();        // lowercased name -> subscriber count, or null if unobtainable
    const subQueue = new Set();    // names waiting for the next request
    const subAsked = new Set();    // names already requested this page load
    let subTimer = 0;

    try {
        const now = Date.now();
        const saved = JSON.parse(localStorage.getItem(SUB_KEY) || '{}');
        for (const [name, [count, at]] of Object.entries(saved)) {
            if (now - at < SUB_TTL_DAYS * 864e5) subs.set(name, count);
        }
    } catch (e) { /* no or unreadable cache: start empty */ }

    function saveSubs(fresh) {
        try {
            const now = Date.now();
            const saved = JSON.parse(localStorage.getItem(SUB_KEY) || '{}');
            for (const [name, entry] of Object.entries(saved)) {
                if (now - entry[1] >= SUB_TTL_DAYS * 864e5) delete saved[name];
            }
            for (const [name, count] of fresh) saved[name] = [count, now];
            localStorage.setItem(SUB_KEY, JSON.stringify(saved));
        } catch (e) { /* storage full or blocked: keep the in-memory copy */ }
    }

    function subredditOf(post) {
        let name = post.getAttribute('subreddit-prefixed-name') || post.getAttribute('subreddit-name');
        if (!name) {
            const m = /^\/r\/([^/]+)\//.exec(post.getAttribute('permalink') || '');
            name = m && ('r/' + m[1]);
        }
        if (!name || /^u(ser)?\//i.test(name)) return null;   // profile posts have no subreddit
        return name.replace(/^r\//i, '').toLowerCase();
    }

    // Subscriber count for a post's subreddit if known; otherwise queues a
    // lookup and returns null.
    function subscribersOf(post) {
        const name = subredditOf(post);
        if (!name) return null;
        if (subs.has(name)) return subs.get(name);
        if (!subAsked.has(name)) {
            subAsked.add(name);
            subQueue.add(name);
            if (!subTimer) subTimer = setTimeout(fetchSubs, 400);
        }
        return null;
    }

    async function fetchSubs() {
        subTimer = 0;
        const names = Array.from(subQueue).slice(0, 50);
        for (const n of names) subQueue.delete(n);
        if (subQueue.size) subTimer = setTimeout(fetchSubs, 1500);
        if (!names.length) return;

        const fresh = new Map();
        try {
            // One request for the whole batch.
            const res = await fetch('/api/info.json?raw_json=1&sr_name=' + names.map(encodeURIComponent).join(','),
                { credentials: 'same-origin' });
            if (res.ok) {
                for (const child of (await res.json())?.data?.children || []) {
                    const d = child?.data;
                    if (d?.display_name && Number.isFinite(d.subscribers)) {
                        fresh.set(d.display_name.toLowerCase(), d.subscribers);
                    }
                }
            }
        } catch (e) { /* fall through to one-by-one */ }

        // Anything the batch didn't answer: ask individually, gently.
        for (const name of names) {
            if (fresh.has(name)) continue;
            try {
                const res = await fetch('/r/' + encodeURIComponent(name) + '/about.json?raw_json=1',
                    { credentials: 'same-origin' });
                if (res.status === 429) break;             // rate limited: stop asking
                const n = res.ok ? (await res.json())?.data?.subscribers : null;
                if (Number.isFinite(n)) fresh.set(name, n);
            } catch (e) { /* leave unknown */ }
            await new Promise(r => setTimeout(r, 300));
        }

        for (const name of names) subs.set(name, fresh.has(name) ? fresh.get(name) : null);
        if (fresh.size) saveSubs(fresh);
        schedule();
    }

    // Everything rendered inside el, following shadow roots and slots.
    function composed(el, out = []) {
        const kids = el.localName === 'slot' ? el.assignedElements() : el.children;
        for (const k of kids) { out.push(k); composed(k, out); }
        if (el.shadowRoot) {
            for (const k of el.shadowRoot.children) {
                if (k.localName !== 'style') { out.push(k); composed(k, out); }
            }
        }
        return out;
    }

    // Shadow roots are invisible to the document observer, and Reddit renders
    // (and re-renders) a post's action row on its own schedule, so each root
    // is watched directly.
    const watched = new WeakSet();
    function watch(root) {
        if (!(root instanceof ShadowRoot) || watched.has(root)) return;
        watched.add(root);
        new MutationObserver(schedule).observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['aria-pressed', 'number'],
        });
    }

    // The pills live in shadow roots, which page CSS cannot reach, so the
    // rules are added to whichever root the element is in.
    function ensureStyle(el) {
        const root = el.getRootNode();
        watch(root);
        const host = root instanceof ShadowRoot ? root : document.head || document.documentElement;
        if (host.querySelector('#' + STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = CSS;
        host.appendChild(style);
    }

    function paint(pill, kind, col) {
        const inner = composed(pill);
        // A pill you have voted on keeps Reddit's own colours.
        if (col && inner.some(e => e.getAttribute('aria-pressed') === 'true')) col = null;
        if (!col) {
            if (pill.hasAttribute('data-rhp')) {
                pill.removeAttribute('data-rhp');
                pill.style.removeProperty('--rhp-bg');
                pill.style.removeProperty('--rhp-fg');
                for (const e of inner) if (e.hasAttribute(MARK)) e.removeAttribute(MARK);
            }
            for (const e of inner) if (e.shadowRoot) watch(e.shadowRoot);
            return;
        }
        ensureStyle(pill);
        for (const e of inner) {
            if (e.shadowRoot) {
                watch(e.shadowRoot);
                if (!e.shadowRoot.querySelector('#' + STYLE_ID)) {
                    const style = document.createElement('style');
                    style.id = STYLE_ID;
                    style.textContent = CSS;
                    e.shadowRoot.appendChild(style);
                }
            }
            if (e.shadowRoot || e.assignedSlot) {
                if (!e.hasAttribute(MARK)) e.setAttribute(MARK, '');
                if (e.assignedSlot) ensureStyle(e);
            }
        }
        if (pill.getAttribute('data-rhp') !== kind) pill.setAttribute('data-rhp', kind);
        if (pill.style.getPropertyValue('--rhp-bg') !== col.bg) pill.style.setProperty('--rhp-bg', col.bg);
        if (pill.style.getPropertyValue('--rhp-fg') !== col.fg) pill.style.setProperty('--rhp-fg', col.fg);
    }

    // --- Reddit's own sort ----------------------------------------------------

    const sortDropdowns = () => Array.from(document.querySelectorAll('shreddit-sort-dropdown'));

    // --- re-ordering the feed --------------------------------------------------

    const ORDER = 'data-rhp-order';
    const FLEXED = 'data-rhp-flex';

    // Higher = hotter. Depends only on the post itself (and its weight), so a
    // page's order doesn't reshuffle as other pages load.
    function sortKey(post, w) {
        const v = Math.max(0, readValue(post, null, RAMPS.votes) ?? 0);
        const c = Math.max(0, readValue(post, null, RAMPS.comments) ?? 0);
        if (S.votes && S.comments) return Math.sqrt((v + 1) * (c + 1)) / w;
        return (S.votes ? v : c) / w;
    }

    function applyOrder(posts, weight) {
        const active = S.sort;
        if (!active && !document.querySelector('[' + ORDER + ']')) return;   // never used: touch nothing

        // Group cards by the page of the feed they arrived in.
        const pages = new Map();
        for (const post of posts) {
            const card = post.closest('article') || post;
            const page = card.parentElement;
            if (!page) continue;
            if (!pages.has(page)) pages.set(page, []);
            pages.get(page).push({ card, key: sortKey(post, weight.get(post) || 1) });
        }

        let changed = false;
        const gridded = (document.documentElement.getAttribute('data-rmc-status') || '').startsWith('engaged');
        for (const [page, cards] of pages) {
            // Inactive: hand back Reddit's own order rather than leaving ours.
            const ranked = active
                ? cards.map((c, i) => ({ ...c, i })).sort((a, b) => (b.key - a.key) || (a.i - b.i))
                : cards;
            ranked.forEach((c, pos) => {
                if (c.card.getAttribute(ORDER) !== String(pos)) {
                    c.card.setAttribute(ORDER, pos);
                    changed = true;
                }
            });

            // Without the Multi Column grid, show the order with CSS.
            const flex = active && !gridded;
            if (flex !== page.hasAttribute(FLEXED) || (flex && changed)) {
                if (flex) {
                    page.setAttribute(FLEXED, '');
                    let cur = -1;
                    const kids = Array.from(page.children);
                    for (const k of kids) {
                        if (k.hasAttribute(ORDER)) cur = Number(k.getAttribute(ORDER));
                        k.style.order = cur;          // separators follow their post
                    }
                    // Whatever trails the last post (later pages, the loader) stays last.
                    for (let i = kids.length - 1; i >= 0; i--) {
                        if (kids[i].hasAttribute(ORDER) || kids[i].localName === 'hr') break;
                        kids[i].style.order = 100000;
                    }
                } else {
                    page.removeAttribute(FLEXED);
                    for (const k of page.children) k.style.removeProperty('order');
                }
            }
        }
        // Tell the Multi Column grid to lay out again.
        if (changed) document.dispatchEvent(new CustomEvent('rhp:order'));
    }

    // --- the Heat menu -----------------------------------------------------------

    const UI_CSS = `
[${FLEXED}] { display: flex !important; flex-direction: column !important; }
#rhp-control { position: relative; display: inline-flex; vertical-align: middle; margin-left: 8px;
    font-weight: 600; font-size: 12px; line-height: 16px; z-index: 5; }
#rhp-control.rhp-floating { position: fixed; right: 16px; bottom: 16px; z-index: 1000; }
#rhp-control > button { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
    height: 32px; padding: 0 10px; border-radius: 999px; font: inherit;
    color: var(--color-secondary-weak, #8ba2ad); }
#rhp-control > button:hover, #rhp-control > button[aria-expanded="true"] {
    background: var(--color-secondary-background-hover, rgba(128,128,128,.2)); }
#rhp-control.rhp-floating > button { background: #e23d00; color: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
#rhp-control .rhp-dot { width: 8px; height: 8px; border-radius: 50%; background: #8ba2ad; }
#rhp-control.rhp-on .rhp-dot { background: #e23d00; box-shadow: 0 0 0 3px rgba(226,61,0,.25); }
#rhp-control.rhp-floating .rhp-dot { background: #fff; }
/* Fixed and placed by script, so it can't be clipped by the header row or
   run off the edge of the window. */
#rhp-panel { position: fixed; box-sizing: border-box; width: max-content; max-width: calc(100vw - 16px);
    max-height: calc(100vh - 16px); overflow: auto; padding: 12px 14px;
    border-radius: 12px; font-weight: 400; font-size: 14px; line-height: 20px; letter-spacing: normal;
    text-align: left; text-transform: none; white-space: normal; cursor: default;
    background: #fff; color: #0f1a1c; border: 1px solid rgba(0,0,0,.12);
    box-shadow: 0 8px 24px rgba(0,0,0,.25); }
#rhp-control.rhp-dark #rhp-panel { background: #181c1f; color: #eef1f3; border-color: rgba(255,255,255,.14); }
#rhp-panel[hidden] { display: none; }
#rhp-panel label { font-weight: 400; display: flex; align-items: center; gap: 8px; padding: 4px 0; cursor: pointer; white-space: nowrap; }
#rhp-panel input { accent-color: #e23d00; width: 16px; height: 16px; margin: 0; }
#rhp-panel .rhp-head { margin: 10px 0 2px; font-size: 12px; line-height: 16px; font-weight: 600; opacity: .65; }
/* What the sort looks at: a three-way pill, greyed out while the sort is off. */
#rhp-panel .rhp-seg { display: flex; margin: 4px 0 4px 24px; padding: 2px; border-radius: 999px;
    background: rgba(128,128,128,.22); }
#rhp-panel .rhp-seg button { all: unset; box-sizing: border-box; flex: 1; text-align: center; cursor: pointer;
    padding: 2px 10px; border-radius: 999px; font-size: 11px; line-height: 16px; white-space: nowrap; }
#rhp-panel .rhp-seg button:hover { background: rgba(128,128,128,.25); }
#rhp-panel .rhp-seg button[aria-checked="true"] { background: #e23d00; color: #fff; font-weight: 600; }
#rhp-panel .rhp-seg button:focus-visible { outline: 2px solid #e23d00; outline-offset: 1px; }
#rhp-panel .rhp-seg.rhp-off { opacity: .45; }
#rhp-panel .rhp-seg.rhp-off button { cursor: default; pointer-events: none; }
#rhp-panel .rhp-seg.rhp-off button[aria-checked="true"] { background: rgba(128,128,128,.55); }`;

    let control = null;

    function buildControl() {
        const style = document.createElement('style');
        style.textContent = UI_CSS;
        (document.head || document.documentElement).appendChild(style);

        const el = document.createElement('div');
        el.id = 'rhp-control';
        el.innerHTML = `
<button type="button" aria-haspopup="true" aria-expanded="false" title="Heat Pills options">
    <span class="rhp-dot"></span>Heat</button>
<div id="rhp-panel" hidden>
    <label><input type="checkbox" data-k="sort">Sort by heat</label>
    <div class="rhp-seg" role="radiogroup" aria-label="Sort by">
        <button type="button" role="radio" data-by="votes">Votes</button>
        <button type="button" role="radio" data-by="comments">Comments</button>
        <button type="button" role="radio" data-by="both">Both</button>
    </div>
    <div class="rhp-head">Adjust for</div>
    <label><input type="checkbox" data-k="fresh">Freshness</label>
    <label><input type="checkbox" data-k="size">Subreddit size</label>
</div>`;
        const button = el.querySelector('button');
        const panel = el.querySelector('#rhp-panel');
        // Below the button (above it if there's no room), kept inside the window.
        const place = () => {
            if (panel.hidden) return;
            const b = button.getBoundingClientRect();
            const w = panel.offsetWidth, h = panel.offsetHeight;
            const left = Math.max(8, Math.min(b.left, window.innerWidth - w - 8));
            let top = b.bottom + 6;
            if (top + h > window.innerHeight - 8 && b.top - 6 - h >= 8) top = b.top - 6 - h;
            panel.style.left = left + 'px';
            panel.style.top = Math.max(8, top) + 'px';
        };
        const toggle = open => {
            panel.hidden = !open;
            button.setAttribute('aria-expanded', String(open));
            place();
        };
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, { passive: true, capture: true });
        button.addEventListener('click', () => toggle(panel.hidden));
        document.addEventListener('click', e => { if (!el.contains(e.target)) toggle(false); }, true);
        document.addEventListener('keydown', e => { if (e.key === 'Escape') toggle(false); });
        panel.addEventListener('click', e => {
            const by = e.target.closest?.('[data-by]')?.getAttribute('data-by');
            if (!by || !S.sort) return;
            S.votes = by !== 'comments';
            S.comments = by !== 'votes';
            saveSettings();
            syncControl();
            schedule();
        });
        panel.addEventListener('change', e => {
            const k = e.target.getAttribute('data-k');
            if (!k) return;
            S[k] = e.target.checked;
            saveSettings();
            syncControl();
            schedule();
        });
        return el;
    }

    function syncControl() {
        if (!control) return;
        for (const input of control.querySelectorAll('input')) input.checked = !!S[input.getAttribute('data-k')];
        // Votes / comments only steer the sort, so the pill follows its switch.
        const by = S.votes && S.comments ? 'both' : S.comments ? 'comments' : 'votes';
        const seg = control.querySelector('.rhp-seg');
        seg.classList.toggle('rhp-off', !S.sort);
        for (const b of seg.querySelectorAll('button')) {
            b.setAttribute('aria-checked', String(b.getAttribute('data-by') === by));
            b.setAttribute('aria-disabled', String(!S.sort));
        }
        control.classList.toggle('rhp-on', S.sort);
        control.classList.toggle('rhp-dark', isDark());
        matchNativeText();
    }

    // Copy the typography of Reddit's own sort label ("Hot") onto the button,
    // and its font family onto the menu, so they read as part of the row.
    function matchNativeText() {
        const button = control.querySelector('button');
        const dd = sortDropdowns()[0];
        if (!dd || control.classList.contains('rhp-floating')) {
            button.removeAttribute('style');
            return;
        }
        const ref = dd.querySelector('[slot="selected-item"]') ||
            dd.shadowRoot?.querySelector('button, [role="button"]') || dd;
        const cs = getComputedStyle(ref);
        const want = {
            fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
            lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, color: cs.color,
        };
        for (const [k, v] of Object.entries(want)) if (v && button.style[k] !== v) button.style[k] = v;
        const panel = control.querySelector('#rhp-panel');
        if (panel.style.fontFamily !== cs.fontFamily) panel.style.fontFamily = cs.fontFamily;
    }

    // Keeps the menu beside Reddit's sort / view menus; Reddit re-renders that
    // row on navigation, so this runs on every pass.
    function ensureControl() {
        if (!document.body) return;
        if (!control) control = buildControl();
        const anchor = sortDropdowns().pop();
        if (anchor) {
            if (anchor.nextElementSibling !== control) anchor.after(control);
            control.classList.remove('rhp-floating');
        } else {
            const feedPage = document.querySelectorAll('shreddit-post').length >= MIN_POSTS;
            if (!feedPage) { control.remove(); return; }
            if (control.parentElement !== document.body) document.body.appendChild(control);
            control.classList.add('rhp-floating');
        }
        syncControl();
    }

    // --- the pass ------------------------------------------------------------

    function update() {
        const posts = Array.from(document.querySelectorAll('shreddit-post'));
        const dark = isDark();
        let missing = false;

        // Per-post divisor: subreddit size x age. A post missing either one
        // gets the median of the known ones, so it ranks as "typical".
        const weight = new Map(posts.map(p => [p, 1]));
        if (S.size && SUB_WEIGHT > 0) {
            const counts = posts.map(subscribersOf);
            const typical = typicalOf(counts, SUB_MIN);
            posts.forEach((p, k) => weight.set(p, weight.get(p) *
                Math.pow(Math.max(counts[k] ?? typical, SUB_MIN), SUB_WEIGHT)));
        }
        if (S.fresh && AGE_WEIGHT > 0) {
            const ages = posts.map(ageHoursOf);
            const typical = typicalOf(ages, 0);
            posts.forEach((p, k) => weight.set(p, weight.get(p) *
                Math.pow((ages[k] ?? typical) + AGE_OFFSET_H, AGE_WEIGHT)));
        }

        ensureControl();
        applyOrder(posts, weight);

        for (const [kind, ramp] of Object.entries(RAMPS)) {
            const rows = [];
            for (const post of posts) {
                if (post.shadowRoot) watch(post.shadowRoot);
                const pill = findPill(post, kind);
                if (!pill) { missing = true; continue; }   // not rendered yet
                const raw = readValue(post, pill, ramp);
                rows.push({ pill, value: raw === null ? null : raw / (weight.get(post) || 1) });
            }

            const values = rows.map(r => r.value).filter(v => v !== null).sort((a, b) => a - b);
            const rankable = values.length >= MIN_POSTS;

            for (const { pill, value } of rows) {
                let col = null;
                if (rankable && value !== null) {
                    // Share of the other posts this one beats; ties share a rank.
                    let below = 0;
                    while (below < values.length && values[below] < value) below++;
                    const pct = below / (values.length - 1);
                    if (FLOOR === 0 || pct > FLOOR) {
                        const heat = Math.pow((pct - FLOOR) / (1 - FLOOR), CURVE);
                        col = colours(ramp, Math.min(1, heat), dark);
                    }
                }
                paint(pill, kind, col);
            }
        }

        // A post that has no shadow root at all yet can't be watched, so keep
        // looking, slowly, until every post has its pills.
        if (missing) setTimeout(schedule, 1500);
    }

    let timer = 0;
    function schedule() {
        if (timer) return;
        timer = setTimeout(() => {
            timer = 0;
            update();
        }, 200);
    }

    function isPostNode(node) {
        return node.nodeType === 1 &&
            (node.localName === 'shreddit-post' || !!node.querySelector?.('shreddit-post'));
    }

    new MutationObserver(mutations => {
        for (const m of mutations) {
            const relevant = m.type === 'attributes' ||
                Array.from(m.addedNodes).some(isPostNode) ||
                Array.from(m.removedNodes).some(isPostNode);
            if (relevant) {
                schedule();
                return;
            }
        }
    }).observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        // score / comment-count change on voting and live updates.
        attributeFilter: ['score', 'comment-count'],
    });

    new MutationObserver(schedule).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-rmc-status'],
    });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', schedule);

    schedule();
})();
