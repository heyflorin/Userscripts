// ==UserScript==
// @name         Reddit Heat Pills
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.4.20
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
//     instead. Posts are ranked ON ARRIVAL: those that load together are
//     ranked once among themselves, hottest first, below everything already
//     there, and never move again - so nothing you have scrolled past turns
//     up a second time further down. With the Reddit Multi Column script
//     (0.3.41+) the order is handed to its grid; without it, CSS `order` is
//     used.
//   - "Re-rank": the row with the sort menus and the Heat button stays
//     pinned under Reddit's header while you scroll. Once more posts have
//     loaded and you have scrolled well down, the Heat button turns into
//     "Re-rank n new stories": it ranks everything loaded so far as a whole
//     and jumps to the top, without reloading anything.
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
        let stamp = post.getAttribute('created-timestamp') || post.getAttribute('created');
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
    const HEAT = 'data-rhp-heat';     // per-card score, read by Reddit Multi Column
    const SORTING = 'data-rhp-sort';  // on <html> while the sort is on; its value changes with the settings
    const BATCH = 'data-rhp-batch';   // per-card: which arrival batch it belongs to
    const MERGE = 'data-rhp-merge';   // on <html>: changes when "Re-rank" is pressed (read by Multi Column)
    const ARRIVAL_GAP_MS = 1500, ARRIVAL_MAX_MS = 3000;   // what counts as arriving together
    let batchSeq = 0, mergeBase = 0, lastArrival = -Infinity, batchOpened = -Infinity;
    const SCORE_WAIT_MS = 1200;       // how long a new page waits for subreddit sizes before it is scored
    let sortEpoch = 1;
    const pageSeen = new WeakMap();

    // Settings changed: every card may be re-scored and re-ordered.
    function resetScores() {
        sortEpoch++;
        for (const el of document.querySelectorAll('[' + HEAT + ']')) el.removeAttribute(HEAT);
    }

    // A single post's page (its comments): the Heat menu does not belong there.
    const onPostPage = () => /\/comments\//.test(location.pathname);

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
        const flag = active ? String(sortEpoch) : null;
        let changed = document.documentElement.getAttribute(SORTING) !== flag;
        if (flag === null) document.documentElement.removeAttribute(SORTING);
        else if (changed) document.documentElement.setAttribute(SORTING, flag);
        let unscored = false;
        if (!active && !changed && !document.querySelector('[' + ORDER + ']')) return;   // never used: touch nothing

        // Group cards by their container. Within one, cards are ranked per
        // ARRIVAL BATCH: posts that turn up together are ranked once among
        // themselves, below everything already there, so a post you have
        // scrolled past never moves and never turns up again further down.
        const pages = new Map();
        noteFeed();
        for (const post of posts) {
            const card = post.closest('article') || post;
            const page = card.parentElement;
            if (!page) continue;
            if (active && !card.hasAttribute(BATCH)) {
                const t = performance.now();
                if (t - lastArrival > ARRIVAL_GAP_MS || t - batchOpened > ARRIVAL_MAX_MS) { batchSeq++; batchOpened = t; }
                lastArrival = t;
                card.setAttribute(BATCH, batchSeq);
                if (batchSeq > Math.max(mergeBase, feedBase + 1)) newCount++;
            }
            if (!pages.has(page)) pages.set(page, []);
            pages.get(page).push({ card, post, key: sortKey(post, weight.get(post) || 1) });
        }

        const gridded = (document.documentElement.getAttribute('data-rmc-status') || '').startsWith('engaged');
        for (const [page, cards] of pages) {
            // A card is scored once and keeps that score, so nothing that
            // loads later can move it. A new page is scored as soon as its
            // subreddit sizes are in (or after a short wait), all at once.
            const fresh = active ? cards.filter(c => !c.card.hasAttribute(HEAT)) : [];
            if (fresh.length) {
                if (!pageSeen.has(page)) pageSeen.set(page, performance.now());
                const sized = !(S.size && SUB_WEIGHT > 0) || cards.every(c => {
                    const name = subredditOf(c.post);
                    return !name || subs.has(name);
                });
                if (sized || performance.now() - pageSeen.get(page) > SCORE_WAIT_MS) {
                    for (const c of fresh) c.card.setAttribute(HEAT, c.key.toPrecision(6));
                    changed = true;
                } else {
                    unscored = true;
                }
            }

            // Inactive: hand back Reddit's own order rather than leaving ours.
            const ranked = active
                ? cards.map((c, i) => ({
                    ...c, i,
                    b: Math.max(Number(c.card.getAttribute(BATCH)) || 0, mergeBase),
                    k: c.card.hasAttribute(HEAT) ? Number(c.card.getAttribute(HEAT)) : c.key,
                })).sort((a, b) => (a.b - b.b) || (b.k - a.k) || (a.i - b.i))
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
        if (unscored) setTimeout(schedule, 300);
        syncRerank();
    }

    // --- Re-rank ---------------------------------------------------------------
    // Once posts have arrived in a later batch and you have scrolled well into
    // the feed, the Heat button itself turns into "Re-rank n new stories".
    // Pressing it ranks everything loaded so far as a whole and jumps to the
    // top; nothing is reloaded, so the posts gathered while scrolling are kept.
    let feedPath = location.pathname + location.search, feedBase = 0, rerankTimer = 0;
    let newCount = 0;   // cards that arrived after the batch a re-rank would start from
    window.addEventListener('scroll', () => {
        if (!rerankTimer) rerankTimer = setTimeout(() => { rerankTimer = 0; syncRerank(); }, 250);
    }, { passive: true });
    // Another feed: its first batch is not something to re-rank. Called before
    // new cards are given a batch, so that first batch counts as the base.
    function noteFeed() {
        const path = location.pathname + location.search;
        if (path !== feedPath) { feedPath = path; feedBase = batchSeq; lastArrival = -Infinity; newCount = 0; }
    }
    // Once there is something to re-rank (later posts loaded, and you are well
    // down the page) the Heat button's dot turns solid grey, and the menu
    // gains a "Re-rank n new stories" row at the top.
    function syncRerank() {
        noteFeed();
        if (!control) return;
        const on = S.sort && newCount > 0 && batchSeq > Math.max(mergeBase, feedBase + 1) &&
            window.scrollY > window.innerHeight * 1.5;
        const row = control.querySelector('.rhp-rr');
        const text = 'Re-rank ' + newCount + (newCount === 1 ? ' new story' : ' new stories');
        const label = row.querySelector('span');
        if (on && label.textContent !== text) label.textContent = text;
        if (control.classList.contains('rhp-rerank') === on) return;
        control.classList.toggle('rhp-rerank', on);
        row.hidden = !on;
        control.querySelector('button').title = on ? 'Heat Pills options – new stories to re-rank' : 'Heat Pills options';
    }
    function doRerank() {
        mergeBase = ++batchSeq;          // every card so far is one batch now
        lastArrival = -Infinity;         // and whatever loads next starts a new one
        newCount = 0;
        document.documentElement.setAttribute(MERGE, mergeBase);
        window.scrollTo(0, 0);
        document.dispatchEvent(new CustomEvent('rhp:order'));
        syncRerank();
        schedule();
    }

    // --- sticky sort row ---------------------------------------------------------
    // The row with Reddit's sort menus and the Heat button stays in view under
    // Reddit's header while you scroll.
    //
    // Preferred: CSS position: sticky, which the browser moves itself, in step
    // with the scroll (a scripted pin always lags a fast scroll and then jumps).
    // Sticky only holds while the element's parent is on screen, so it is put
    // on the row's ancestor that sits beside the feed (stickEl), with a top
    // offset that leaves exactly the row showing under the header.
    // Whether that really sticks depends on Reddit's markup, so it is checked
    // once you scroll; if the row scrolled away after all, the fallback pins
    // it with position: fixed and a same-sized placeholder.
    let stickMode = 'css', stickEl = null, stickDelta = null, stickChecks = 0, stickShown = false, stickBg = '';
    let triedClip = false;
    let stuck = false, stickHolder = null, stickTop = Infinity, stickHeader = 0, stickRaf = 0;
    const COVER = 12;   // background painted this far above the row, under the header: no see-through gap
    function stickAncestor() {
        const feed = document.querySelector('shreddit-feed');
        if (!feed || !bar || bar.contains(feed)) return null;
        let e = bar;
        while (e.parentElement && !e.parentElement.contains(feed)) e = e.parentElement;
        return e.parentElement ? e : null;
    }
    function clearCssSticky() {
        if (stickEl) for (const k of ['position', 'top', 'z-index']) stickEl.style.removeProperty(k);
        if (stickMode === 'css') decorate(false);
        unclip();
        triedClip = false;
        stickEl = null;
        stickDelta = null;
        stickShown = false;
    }
    // Reddit's top bar: the fixed / sticky element across the top of the
    // window. Not simply the first <header> in the page (on some layouts that
    // is something else, further down). Its height is read as laid out, not as
    // drawn, so a header that slides away while scrolling does not move the row.
    let headerEl = null;
    function pageHeader() {
        if (headerEl && headerEl.isConnected) return headerEl;
        headerEl = null;
        const pinned = (el) => {
            for (let n = el; n && n !== document.body && n.nodeType === 1; n = n.parentElement) {
                const pos = getComputedStyle(n).position;
                if (pos !== 'fixed' && pos !== 'sticky') continue;
                const r = n.getBoundingClientRect();
                if (r.width >= window.innerWidth * 0.5 && r.top < 8 &&
                    n.offsetHeight >= 24 && n.offsetHeight < window.innerHeight * 0.35) return n;
            }
            return null;
        };
        const tries = Array.from(document.querySelectorAll('reddit-header-large, reddit-header-small, shreddit-header, header'));
        if (document.elementsFromPoint) tries.push(...document.elementsFromPoint(window.innerWidth / 2, 4));
        for (const el of tries) {
            if (bar && (bar.contains(el) || el.contains(bar))) continue;
            const h = pinned(el);
            if (h && !(bar && h.contains(bar))) { headerEl = h; break; }
        }
        return headerEl;
    }
    function headerBottom() {
        const h = pageHeader();
        if (!h) return 0;
        return Math.max(0, Math.round((parseFloat(getComputedStyle(h).top) || 0) + h.offsetHeight));
    }
    function headerZ() {
        const header = pageHeader();
        const hz = header ? parseInt(getComputedStyle(header).zIndex, 10) : NaN;
        return String(Number.isFinite(hz) && hz > 1 ? hz - 1 : 1);
    }
    // CSS sticky does not work inside an ancestor with overflow: hidden. Such
    // ancestors are switched to overflow: clip, which clips the same way but
    // does not capture sticky. Only tried once sticky was seen not to hold.
    let clipped = [];
    function unclip() {
        for (const [n, v, pr] of clipped) { if (v) n.style.setProperty('overflow', v, pr); else n.style.removeProperty('overflow'); }
        clipped = [];
    }
    function clipAncestors() {
        const css = window.CSS;   // (CSS is this script's own style text)
        if (!stickEl || !(css && css.supports && css.supports('overflow', 'clip'))) return false;
        let any = false;
        for (let n = stickEl.parentElement; n && n !== document.documentElement; n = n.parentElement) {
            const cs = getComputedStyle(n);
            const x = cs.overflowX, y = cs.overflowY;
            if (x !== 'hidden' && y !== 'hidden') continue;
            if ((x !== 'hidden' && x !== 'visible' && x !== 'clip') || (y !== 'hidden' && y !== 'visible' && y !== 'clip')) continue;
            if (n.scrollTop || n.scrollLeft) continue;
            clipped.push([n, n.style.getPropertyValue('overflow'), n.style.getPropertyPriority('overflow')]);
            n.style.setProperty('overflow', 'clip', 'important');
            any = true;
        }
        return any;
    }
    function measureSticky() {
        if (!bar || !bar.isConnected) { stickTop = Infinity; return; }
        stickHeader = headerBottom();
        if (!stickBg) stickBg = pageBackground(bar);
        if (stickMode === 'css') {
            const feed = document.querySelector('shreddit-feed');
            const el = stickAncestor();
            if (!feed || !el) { clearCssSticky(); stickTop = Infinity; return; }
            if (el !== stickEl) { clearCssSticky(); stickEl = el; stickChecks = 0; }
            const br = bar.getBoundingClientRect();
            if (br.width <= 0) { stickTop = Infinity; return; }
            const fr = feed.getBoundingClientRect();
            // Where the row rests, relative to the feed: only trusted while the
            // row is plainly not stuck (or before sticky was ever applied).
            if (stickDelta === null || br.top > stickHeader + 2) stickDelta = fr.top - br.top;
            stickTop = fr.top + window.scrollY - stickDelta;
            const top = (stickHeader - Math.round(br.top - el.getBoundingClientRect().top)) + 'px';
            const st = el.style;
            if (st.position !== 'sticky') st.setProperty('position', 'sticky', 'important');
            if (st.top !== top) st.top = top;
            const z = headerZ();
            if (st.zIndex !== z) st.zIndex = z;
            drawLine();
            watchStickParent();
            return;
        }
        const ref = stuck && stickHolder && stickHolder.isConnected ? stickHolder : bar;
        const r = ref.getBoundingClientRect();
        stickTop = r.width > 0 ? r.top + window.scrollY : Infinity;
        if (stuck) {   // follow the placeholder (window resized)
            bar.style.top = stickHeader + 'px';
            bar.style.left = r.left + 'px';
            bar.style.width = r.width + 'px';
        }
        drawLine();
        watchStickParent();
    }
    // Two things are drawn around the row, by pseudo-elements (see UI_CSS) so
    // they can be wider than the row itself:
    //   - ALWAYS: the row's bottom line is continued left to the edge of the
    //     content column (where the sidebar's line is) and right to the edge
    //     of the window. It copies the colour and thickness of Reddit's own
    //     line and is only drawn where Reddit's is not, so the two never
    //     overlap into a heavier line.
    //   - WHILE STUCK: a backdrop over the same span, COVER px up under the
    //     header, so posts do not show through.
    const STUCK = 'data-rhp-stuck', LINED = 'data-rhp-line';
    let lineEl;   // the element whose bottom border is Reddit's line (null = none found)
    function findLineEl() {
        const has = (n) => {
            const cs = getComputedStyle(n);
            return parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle !== 'none' &&
                !/,\s*0\)$/.test(cs.borderBottomColor) && cs.borderBottomColor !== 'transparent';
        };
        const tries = [bar];
        for (let n = bar.parentElement, i = 0; n && n !== document.body && i < 4; n = n.parentElement, i++) tries.push(n);
        for (const k of bar.children) if (k !== control) tries.push(k);
        for (const n of tries) if (has(n)) return n;
        return null;
    }
    function drawLine() {
        if (!bar || !bar.isConnected) return;
        const st = bar.style;
        if (!stuck && getComputedStyle(bar).position === 'static') st.position = 'relative';
        const r = bar.getBoundingClientRect();
        if (r.width <= 0) return;
        const W = document.documentElement.clientWidth;
        // Left: out to the outermost ancestor that starts a little left of the
        // row (the content column's padding), never further.
        let left = r.left;
        for (let n = (stickHolder || bar).parentElement; n && n !== document.body; n = n.parentElement) {
            const x = n.getBoundingClientRect().left;
            if (x < r.left - 48) break;
            if (x < left) left = x;
        }
        if (lineEl === undefined || (lineEl && !lineEl.isConnected)) lineEl = findLineEl();
        let color = 'rgba(128,128,128,.25)', w = 1, top = r.height - 1, ls, rs;
        const total = W - left;
        if (lineEl) {
            const cs = getComputedStyle(lineEl);
            color = cs.borderBottomColor;
            w = parseFloat(cs.borderBottomWidth) || 1;
            const lr = lineEl.getBoundingClientRect();
            if (stuck && !bar.contains(lineEl)) {
                // Pinned by script, and Reddit's line stayed behind with the
                // page: draw the whole line.
                top = r.height - w; ls = total; rs = 0;
            } else {
                // Borders are painted on whole device pixels: land on the same
                // ones, or the continuation sits a fraction of a pixel off.
                const dpr = window.devicePixelRatio || 1;
                top = Math.round(lr.bottom * dpr) / dpr - w - r.top;
                ls = Math.max(0, lr.left - left);
                rs = Math.max(0, W - lr.right);
            }
        } else {
            // No line of Reddit's to continue: draw our own, only while stuck.
            ls = stickShown || stuck ? total : 0; rs = 0;
        }
        const vars = {
            '--rhp-l': Math.max(0, Math.round(r.left - left)) + 'px',
            '--rhp-r': Math.max(0, Math.round(W - r.right)) + 'px',
            '--rhp-lc': color, '--rhp-lw': w + 'px', '--rhp-lt': (Math.round(top * 1000) / 1000) + 'px',
            '--rhp-ls': Math.round(ls) + 'px', '--rhp-rs': Math.round(rs) + 'px',
        };
        if (stickBg) vars['--rhp-bg'] = stickBg;
        for (const k in vars) if (st.getPropertyValue(k) !== vars[k]) st.setProperty(k, vars[k]);
        if (!bar.hasAttribute(LINED)) bar.setAttribute(LINED, '');
    }
    function decorate(on) {
        if (!bar) return;
        if (on) {
            if (!bar.hasAttribute(STUCK)) bar.setAttribute(STUCK, '');
        } else if (bar.hasAttribute(STUCK)) bar.removeAttribute(STUCK);
        drawLine();
    }
    // The row's container changed width (sidebar opened / closed): a scripted
    // pin holds pixel sizes, so let it go and pin it again at the new size.
    // Also when the block that sticks changes height (something above the
    // row inside it appears or collapses): its offset has to be worked out again.
    let stickWatch = null, stickWatched = [];
    function watchStickParent() {
        const want = [];
        const parent = bar && (stickHolder || bar).parentElement;
        if (parent) want.push(parent);
        if (stickEl && !want.includes(stickEl)) want.push(stickEl);
        if (want.length === stickWatched.length && want.every((n, i) => n === stickWatched[i])) return;
        if (!stickWatch && typeof ResizeObserver === 'function') {
            stickWatch = new ResizeObserver(() => {
                if (stuck) { setStuck(false); measureSticky(); syncSticky(); }
                else { measureSticky(); drawLine(); }
            });
        }
        if (!stickWatch) return;
        stickWatch.disconnect();
        stickWatched = want;
        for (const n of want) stickWatch.observe(n);
    }
    function pageBackground(el) {
        for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
            const c = getComputedStyle(n).backgroundColor;
            if (c && c !== 'transparent' && !/,\s*0\)$/.test(c)) return c;
        }
        return isDark() ? '#0e1113' : '#ffffff';
    }
    function setStuck(on) {
        if (on === stuck) return;
        if (on) {
            if (!bar || !bar.isConnected || !control || control.parentElement !== bar) return;
            const r = bar.getBoundingClientRect();
            const cs = getComputedStyle(bar);
            const hz = parseInt(headerZ(), 10) + 1;
            stickHolder = document.createElement('div');
            stickHolder.setAttribute('aria-hidden', 'true');
            stickHolder.style.cssText = 'flex: 0 0 auto; box-sizing: border-box; visibility: hidden; pointer-events: none;' +
                ' width: ' + r.width + 'px; height: ' + r.height + 'px; margin: ' + cs.margin + ';';
            bar.__rhpStyle = bar.getAttribute('style');
            bar.before(stickHolder);
            const st = bar.style;
            st.setProperty('position', 'fixed', 'important');
            st.top = stickHeader + 'px';
            st.left = r.left + 'px';
            st.width = r.width + 'px';
            st.height = r.height + 'px';
            st.margin = '0';
            st.boxSizing = 'border-box';
            st.zIndex = String(Number.isFinite(hz) && hz > 1 ? hz - 1 : 1);
            stuck = true;
            decorate(true);
        } else {
            decorate(false);
            if (bar) {
                if (bar.__rhpStyle == null) bar.removeAttribute('style'); else bar.setAttribute('style', bar.__rhpStyle);
                bar.__rhpStyle = undefined;
            }
            if (stickHolder) stickHolder.remove();
            stickHolder = null;
            stuck = false;
            drawLine();
        }
    }
    function syncSticky() {
        stickRaf = 0;
        if (stickMode === 'css') {
            if (!bar || !bar.isConnected || !stickEl) return;
            const past = Number.isFinite(stickTop) ? window.scrollY + stickHeader - stickTop : -1;
            // Does it really stick? Looked at a few times, well past the point
            // where it should; if the row has scrolled away, pin it by script.
            if (past > 40 && stickChecks < 3) {
                stickChecks++;
                if (bar.getBoundingClientRect().top < stickHeader - 8) {
                    if (!triedClip) {
                        triedClip = true;
                        if (clipAncestors()) { stickChecks = 0; return; }   // look again on the next scroll
                    }
                    clearCssSticky();
                    stickMode = 'fixed';
                    measureSticky();
                    syncSticky();
                    return;
                }
            }
            // The row's backdrop, only while it is stuck (cosmetic, so being a
            // frame late does not matter).
            const show = past > 1;
            if (show !== stickShown) {
                stickShown = show;
                decorate(show);
            }
            return;
        }
        if (stuck && (!bar || !bar.isConnected || !stickHolder || !stickHolder.isConnected)) { setStuck(false); return; }
        setStuck(Number.isFinite(stickTop) && window.scrollY + stickHeader > stickTop + 1);
    }
    window.addEventListener('scroll', () => {
        if (!stickRaf) stickRaf = requestAnimationFrame(syncSticky);
    }, { passive: true });
    window.addEventListener('resize', () => { measureSticky(); syncSticky(); });

    // --- the Heat menu -----------------------------------------------------------

    const UI_CSS = `
[${FLEXED}] { display: flex !important; flex-direction: column !important; }
[data-rhp-line] { isolation: isolate; }
[data-rhp-line]::before, [data-rhp-line]::after { content: ""; position: absolute; pointer-events: none; }
/* The row is always opaque (it is the page's own colour), so it can never sit
   see-through over posts; while stuck the backdrop also reaches both edges
   and a little up under the header. */
[data-rhp-line]::before { z-index: -1; top: 0; bottom: 0; left: 0; right: 0; background: var(--rhp-bg, transparent); }
[data-rhp-stuck]::before { top: -12px; left: calc(-1 * var(--rhp-l, 0px)); right: calc(-1 * var(--rhp-r, 0px)); }
[data-rhp-line]::after { left: calc(-1 * var(--rhp-l, 0px)); right: calc(-1 * var(--rhp-r, 0px)); }
[data-rhp-line]::after { top: var(--rhp-lt, auto); height: var(--rhp-lw, 1px);
    background: linear-gradient(var(--rhp-lc), var(--rhp-lc)) left / var(--rhp-ls, 0px) 100% no-repeat,
                linear-gradient(var(--rhp-lc), var(--rhp-lc)) right / var(--rhp-rs, 0px) 100% no-repeat; }
[data-rhp-bar] { display: flex !important; justify-content: flex-start !important; align-items: center !important;
    text-align: left !important; }
[data-rhp-bar="stretch"] { width: 100% !important; box-sizing: border-box !important; }
[data-rhp-bar-in] { margin-left: 0 !important; margin-right: 0 !important; justify-content: flex-start !important; }
[data-rhp-bar] > #rhp-control { margin-left: auto !important; order: 9999; }
/* In normal flow with no stacking level of its own, so it scrolls UNDER
   Reddit's sticky header like the sort menus beside it. The panel is fixed
   and placed by script, so it needs no positioned parent. */
#rhp-control { display: inline-flex; vertical-align: middle; margin-left: 8px;
    font-weight: 600; font-size: 12px; line-height: 16px; }
#rhp-ownbar { box-sizing: border-box; min-height: 40px; padding: 4px 16px; }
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
/* Something to re-rank: solid grey dot (wins over the orange "sort on" dot). */
#rhp-control.rhp-rerank .rhp-dot { background: #b8c2c8; box-shadow: 0 0 0 3px rgba(184,194,200,.3); }
#rhp-panel .rhp-rr { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%;
    cursor: pointer; padding: 6px 10px; margin: 0 0 8px; border-radius: 999px; white-space: nowrap;
    font-weight: 600; background: rgba(128,128,128,.22); }
#rhp-panel .rhp-rr[hidden] { display: none; }
#rhp-panel .rhp-rr:hover { background: rgba(128,128,128,.35); }
#rhp-panel .rhp-rr:focus-visible { outline: 2px solid #e23d00; outline-offset: 1px; }
#rhp-panel .rhp-rr svg { width: 12px; height: 12px; color: #e23d00; flex: none; }
/* Fixed and placed by script, so it can't be clipped by the header row or
   run off the edge of the window. */
#rhp-panel { position: fixed; z-index: 1000; box-sizing: border-box; width: max-content; max-width: calc(100vw - 16px);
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
    <span class="rhp-dot"></span><span class="rhp-label">Heat</span></button>
<div id="rhp-panel" hidden>
    <button type="button" class="rhp-rr" hidden title="Rank all loaded posts by heat and go to the top"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14V3M3 8l5-5 5 5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span></span></button>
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
        button.addEventListener('click', e => {
            toggle(panel.hidden);
        });
        document.addEventListener('click', e => { if (!el.contains(e.target)) toggle(false); }, true);
        document.addEventListener('keydown', e => { if (e.key === 'Escape') toggle(false); });
        panel.addEventListener('click', e => {
            if (e.target.closest?.('.rhp-rr')) { toggle(false); doRerank(); return; }
            const by = e.target.closest?.('[data-by]')?.getAttribute('data-by');
            if (!by || !S.sort) return;
            S.votes = by !== 'comments';
            S.comments = by !== 'votes';
            resetScores();
            saveSettings();
            syncControl();
            schedule();
        });
        panel.addEventListener('change', e => {
            const k = e.target.getAttribute('data-k');
            if (!k) return;
            S[k] = e.target.checked;
            resetScores();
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
    // The row Reddit's sort / view menus sit in. Reddit aligns them to the
    // right on some feeds (Home) and to the left on others; here they are
    // always put on the left, and the Heat menu on the far right of that row,
    // so it stands apart. The row is the nearest ancestor of the menus that is
    // about as wide as the feed; narrower wrappers in between are un-pushed.
    const BAR = 'data-rhp-bar', BAR_IN = 'data-rhp-bar-in';
    let bar = null, barKey = null;
    let ownBar = null;
    // Let go of the current row: unpin it and take our marks off it.
    function resetBar() {
        setStuck(false);
        clearCssSticky();
        stickMode = 'css';
        lineEl = undefined;
        for (const el of document.querySelectorAll('[' + LINED + ']')) {
            el.removeAttribute(LINED);
            for (const k of ['--rhp-l', '--rhp-r', '--rhp-lc', '--rhp-lw', '--rhp-lt', '--rhp-ls', '--rhp-rs', '--rhp-bg']) el.style.removeProperty(k);
        }
        stickBg = '';
        for (const el of document.querySelectorAll('[' + BAR + '], [' + BAR_IN + ']')) {
            el.removeAttribute(BAR);
            el.removeAttribute(BAR_IN);
        }
        bar = null;
    }
    function findBar(dds) {
        const first = dds[0], last = dds[dds.length - 1];
        if (bar && bar.isConnected && barKey === last.parentElement && bar.contains(first)) return bar;
        resetBar();
        bar = null;
        let el = first.parentElement;
        while (el && !el.contains(last)) el = el.parentElement;
        if (!el || el === document.body) return null;
        const feed = document.querySelector('shreddit-feed') || document.querySelector('main');
        const want = feed ? feed.getBoundingClientRect().width * 0.8 : 0;
        const inner = [];
        let wide = true;
        while (el.getBoundingClientRect().width < want) {
            const up = el.parentElement;
            // Never climb to something that holds the feed itself.
            if (!up || up === document.body || (feed && up.contains(feed))) { wide = false; break; }
            inner.push(el);
            el = up;
        }
        for (const n of inner) n.setAttribute(BAR_IN, '');
        el.setAttribute(BAR, wide ? '' : 'stretch');
        bar = el;
        barKey = last.parentElement;
        return bar;
    }

    // Give the Heat menu the same distance from the right edge of the post
    // area as the first sort menu has from its left edge. heatRight (viewport
    // x of the menu's right edge) is what the Re-rank pill lines up with.
    const EDGE_MIN = 16;
    let heatRight = null;
    function insetControl(first) {
        const ref = document.querySelector('shreddit-feed') || bar;
        if (!ref || !first.isConnected) return;
        const rr = ref.getBoundingClientRect();
        if (rr.width < 50) return;
        // Only mirror a real left inset: if the sort menus are not actually at
        // the left (the row could not be re-arranged), there is none to copy.
        let leftGap = Math.max(0, first.getBoundingClientRect().left - rr.left);
        if (leftGap > 64) leftGap = 0;
        const cur = parseFloat(control.style.marginRight) || 0;
        const natural = control.getBoundingClientRect().right + cur;      // where it sits with no margin
        // ...and never closer than EDGE_MIN to the edge of the window.
        const target = Math.min(rr.right - leftGap, document.documentElement.clientWidth - EDGE_MIN);
        const m = Math.max(0, Math.min(300, Math.round(natural - target)));
        if (Math.abs(m - cur) >= 1) control.style.marginRight = m ? m + 'px' : '';
        heatRight = natural - m;
    }

    function ensureControl() {
        if (!document.body) return;
        if (!control) control = buildControl();
        // Not on a single post's page: the sort menu there is for comments.
        if (onPostPage()) {
            if (ownBar) { if (bar === ownBar) resetBar(); ownBar.remove(); ownBar = null; }
            setStuck(false); clearCssSticky(); control.remove(); return;
        }
        const dds = sortDropdowns().filter(d => d.getClientRects().length > 0);   // shown ones only
        const anchor = dds[dds.length - 1];
        const feed = anchor ? null : document.querySelector('shreddit-feed');
        if (anchor && ownBar) { if (bar === ownBar) resetBar(); ownBar.remove(); ownBar = null; }
        if (!anchor && feed && document.querySelectorAll('shreddit-post').length >= MIN_POSTS) {
            // A feed with no sort row of Reddit's (some custom feeds): the
            // Heat menu gets a row of its own above the posts.
            if (!ownBar) { ownBar = document.createElement('div'); ownBar.id = 'rhp-ownbar'; ownBar.setAttribute(BAR, ''); }
            if (ownBar.nextElementSibling !== feed) feed.before(ownBar);
            if (bar !== ownBar) { resetBar(); ownBar.setAttribute(BAR, ''); bar = ownBar; barKey = ownBar; }
            if (control.parentElement !== ownBar) ownBar.appendChild(control);
            control.style.marginRight = '';
            control.classList.remove('rhp-floating');
            measureSticky();
            syncSticky();
        } else if (anchor) {
            const row = findBar(dds);
            if (row) {
                if (control.parentElement !== row || row.lastElementChild !== control) row.appendChild(control);
                insetControl(dds[0]);
                measureSticky();
                syncSticky();
            } else if (anchor.nextElementSibling !== control) anchor.after(control);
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
