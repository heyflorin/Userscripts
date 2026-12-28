// ==UserScript==
// @name         Reddit Heat Pills
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.4.49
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

    // One copy per page. The extension can inject the script a second time
    // into a page that already runs it (seen on iPad: two Heat buttons in the
    // sort row, each copy adding its own). A new copy asks whether one is
    // already at work - a live copy answers at once by marking <html> - and
    // if so does nothing. A copy that has died cannot answer, so its
    // successor takes over and clears away what it left (see ensureControl).
    {
        const root = document.documentElement;
        if (root) {
            root.removeAttribute('data-rhp-alive');
            document.dispatchEvent(new Event('rhp:ping'));
            if (root.hasAttribute('data-rhp-alive')) return;
        }
        document.addEventListener('rhp:ping', () => document.documentElement.setAttribute('data-rhp-alive', ''));
    }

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
        if (unscored) retry(300);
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
    // gains a "Re-rank n new stories" row at the bottom.
    let rerankOffered = false;
    function syncRerank() {
        noteFeed();
        if (!control) return;
        // Offered once the reader is well down the page, and then kept for
        // as long as there are new stories to re-rank: scrolling back up
        // without re-ranking does not take it away again.
        const pending = S.sort && newCount > 0 && batchSeq > Math.max(mergeBase, feedBase + 1);
        const on = pending && (rerankOffered || window.scrollY > window.innerHeight * 1.5);
        rerankOffered = on;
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
        // The outermost one that has a box of its own: on a wrapper with
        // display: contents neither sticky nor a stacking level does anything,
        // and what is inside it sticks within the wrapper's parent.
        let e = bar, best = bar;
        while (e.parentElement && !e.parentElement.contains(feed)) {
            e = e.parentElement;
            if (getComputedStyle(e).display !== 'contents') best = e;
        }
        return e.parentElement ? best : null;
    }
    function clearCssSticky() {
        if (stickEl) for (const k of ['position', 'top', 'z-index']) stickEl.style.removeProperty(k);
        if (stickMode === 'css') decorate(false);
        unraise();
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
        return String(Number.isFinite(hz) && hz > 1 ? hz - 1 : Math.max(1, cardZ + 1));
    }
    // Reddit's sort menus open inside the row, so they can never be drawn
    // above anything the row itself is below. The row's block therefore has to
    // sit above the post cards, which come later on the page and win a tie.
    // In 'css' mode the sticky block has a level; in 'fixed' mode the row only
    // had one while pinned, and back at the top of the page an open sort menu
    // disappeared behind the first card.
    let raisedEl = null, raisedPos = false;
    function unraise() {
        if (!raisedEl) return;
        raisedEl.style.removeProperty('z-index');
        if (raisedPos) raisedEl.style.removeProperty('position');
        raisedEl = null;
        raisedPos = false;
    }
    function raiseRow() {
        const el = stickAncestor();
        if (el !== raisedEl) {
            if (stuck && (el === bar || raisedEl === bar)) return;   // setStuck looks after its style
            unraise();
            if (!el) return;
            raisedEl = el;
            if (getComputedStyle(el).position === 'static') { el.style.position = 'relative'; raisedPos = true; }
        }
        if (!el || (stuck && el === bar)) return;
        const z = headerZ();
        if (el.style.zIndex !== z) el.style.zIndex = z;
    }
    // The highest level the first cards take, if they have one: looked up when
    // a menu is about to open, not on every pass.
    let cardZ = 0;
    function readCardZ() {
        const level = (el, depth) => {
            const cs = getComputedStyle(el);
            const z = parseInt(cs.zIndex, 10);
            if (Number.isFinite(z) && cs.position !== 'static') return z;
            let top = 0;
            if (depth > 0) for (const k of el.children) top = Math.max(top, level(k, depth - 1));
            return top;
        };
        const feed = document.querySelector('shreddit-feed');
        const block = stickAncestor();
        if (!feed || !block) return;
        let top = 0;
        for (const post of Array.from(feed.querySelectorAll('shreddit-post')).slice(0, 6)) top = Math.max(top, level(post, 2));
        // A level on something around the cards replaces the cards' own.
        for (let n = feed.querySelector('shreddit-post')?.parentElement; n && n !== block.parentElement; n = n.parentElement) {
            const cs = getComputedStyle(n), z = parseInt(cs.zIndex, 10);
            if (Number.isFinite(z) && cs.position !== 'static') top = z;
        }
        if (top === cardZ) return;
        cardZ = Math.max(0, top);
        measureSticky();
    }
    for (const type of ['pointerdown', 'keydown']) {
        document.addEventListener(type, (e) => {
            if (bar && bar.isConnected && !bouncing() && e.target instanceof Node && bar.contains(e.target)) readCardZ();
        }, true);
    }
    // An open menu of Reddit's above the posts is shown in the browser's top
    // layer (Popover API, like the Heat menu), where neither the posts nor the
    // sidebar can cover or clip it, whatever row it is in: on News the levels
    // above did not help. It stays where Reddit put it, except that it is moved
    // right if it would reach under the sidebar. It is kept unseen for the
    // frame or two this takes, so it does not jump or slide.
    let topMenu = null, menuTurn = 0;
    const up = (n) => n.assignedSlot || n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
    const canTop = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
    function menuStyle(el, props) {          // returns how to undo it
        const was = Object.keys(props).map(k => [k, el.style.getPropertyValue(k), el.style.getPropertyPriority(k)]);
        for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important');
        return () => { for (const [k, v, pr] of was) { if (v) el.style.setProperty(k, v, pr); else el.style.removeProperty(k); } };
    }
    // Reddit places its open menu anew whenever the page scrolls, and a plain
    // style.left = ... replaces even an !important value. Changes to the style
    // are answered before the next paint, so the menu never shows elsewhere.
    function holdStyle(el, props) {
        const was = {}, want = {};
        const read = (k) => [el.style.getPropertyValue(k), el.style.getPropertyPriority(k)];
        const put = (k, v) => { el.style.setProperty(k, v, 'important'); want[k] = read(k); };
        for (const k of Object.keys(props)) was[k] = read(k);
        for (const [k, v] of Object.entries(props)) put(k, v);
        const again = () => {
            for (const k of Object.keys(want)) {
                const [v, pr] = read(k);
                if (v === want[k][0] && pr === want[k][1]) continue;
                was[k] = [v, pr];            // what Reddit wants now: given back at the end
                el.style.setProperty(k, want[k][0], 'important');
            }
        };
        const watch = new MutationObserver(again);
        watch.observe(el, { attributes: true, attributeFilter: ['style'] });
        return {
            set(k, v) { again(); put(k, v); },
            undo() {
                again();
                watch.disconnect();
                for (const [k, [v, pr]] of Object.entries(was)) { if (v) el.style.setProperty(k, v, pr); else el.style.removeProperty(k); }
            },
        };
    }
    function openMenuIn(root) {
        const button = root.getBoundingClientRect();
        let found = null;
        const look = (n, depth) => {
            if (found || depth > 14) return;
            const cs = getComputedStyle(n);
            if (cs.display === 'none') return;
            const q = n.getBoundingClientRect();
            if ((cs.position === 'absolute' || cs.position === 'fixed') && cs.visibility === 'visible' &&
                q.width > 80 && q.height > 50 && q.bottom > button.bottom + 30) { found = n; return; }
            for (const k of (n.shadowRoot ? n.shadowRoot.children : [])) look(k, depth + 1);
            for (const k of n.children) look(k, depth + 1);
        };
        look(root, 0);
        return found;
    }
    function menuEdge(menu) {                // nothing left of this can be seen
        const side = document.querySelector('#left-sidebar-container');
        const r = side && side.getBoundingClientRect();
        let edge = r && r.width > 0 && r.right < window.innerWidth / 2 ? r.right : 0;
        for (let n = up(menu); n && n !== document.body; n = up(n)) {
            if (getComputedStyle(n).overflowX !== 'visible') edge = Math.max(edge, n.getBoundingClientRect().left);
        }
        return edge;
    }
    function dropTopMenu() {
        if (!topMenu) return;
        const { menu, style, had } = topMenu;
        topMenu = null;
        try { if (menu.matches(':popover-open')) menu.hidePopover(); } catch (e) { /* already closed */ }
        if (had === null) menu.removeAttribute('popover'); else menu.setAttribute('popover', had);
        style.undo();
    }
    function followTopMenu() {               // keeps to its button; let go once Reddit closes it
        if (!topMenu) return;
        const { menu, root, style, dx, dy, left, top } = topMenu;
        const q = menu.getBoundingClientRect(), cs = getComputedStyle(menu);
        if (!menu.isConnected || !root.isConnected || q.width < 2 || cs.display === 'none' || cs.visibility !== 'visible') { dropTopMenu(); return; }
        const b = root.getBoundingClientRect();
        const x = Math.round(b.left + dx), y = Math.round(b.top + dy);
        if (x !== left) { topMenu.left = x; style.set('left', x + 'px'); }
        if (y !== top) { topMenu.top = y; style.set('top', y + 'px'); }
        requestAnimationFrame(followTopMenu);
    }
    function raiseMenu(root, menu) {
        const q = menu.getBoundingClientRect(), cs = getComputedStyle(menu);
        const left = Math.round(Math.max(q.left, menuEdge(menu) + 8)), top = Math.round(q.top);
        const keep = {};                     // a popover gets its own look unless told otherwise
        for (const k of ['padding', 'border', 'background-color', 'color', 'overflow-x', 'overflow-y']) keep[k] = cs.getPropertyValue(k);
        const style = holdStyle(menu, { ...keep, position: 'fixed', left: left + 'px', top: top + 'px', right: 'auto', bottom: 'auto',
            'box-sizing': 'border-box', width: q.width + 'px', height: q.height + 'px', 'max-width': 'none', 'max-height': 'none', margin: '0',
            transform: 'none', translate: 'none', transition: 'none', animation: 'none' });
        const had = menu.getAttribute('popover');
        const b = root.getBoundingClientRect();
        topMenu = { menu, root, style, had, left, top, dx: left - b.left, dy: top - b.top };
        try { menu.setAttribute('popover', 'manual'); menu.showPopover(); }
        catch (e) { dropTopMenu(); return; }
        requestAnimationFrame(followTopMenu);
    }
    document.addEventListener('click', (e) => {
        if (!canTop || onPostPage()) return;
        const path = e.composedPath().filter(n => n.nodeType === 1);
        if (path.some(n => n === control || n.localName === 'shreddit-post' || n.localName === 'header' || n.id === 'left-sidebar-container')) return;
        const root = path.filter(n => /dropdown|-menu$|layout/.test(n.localName)).pop() ||
            path.find(n => n.hasAttribute('aria-haspopup'))?.parentElement;
        const feed = document.querySelector('shreddit-feed');
        if (!root || root.contains(feed) || root.getBoundingClientRect().height > 120) return;
        if (topMenu && topMenu.root === root) return;     // this click closes it
        const turn = ++menuTurn;
        let frames = 0, last = '', still = 0, unseen = null, seen = null;
        const wait = () => {
            const show = () => { if (unseen) unseen(); unseen = null; };
            if (turn !== menuTurn || !root.isConnected || ++frames > 60 || bouncing() || zoomedIn()) { show(); return; }
            const menu = openMenuIn(root);
            if (menu !== seen) { show(); seen = menu; last = ''; }
            if (menu) {
                if (!unseen) unseen = menuStyle(menu, { opacity: '0', transition: 'none', animation: 'none' });
                // Placed once it has stopped moving (at most a few frames).
                const q = menu.getBoundingClientRect(), at = [q.left, q.top, q.width, q.height].map(Math.round).join();
                still = at === last ? still + 1 : 0;
                last = at;
                if (still >= 1 || frames > 12) { show(); dropTopMenu(); raiseMenu(root, menu); return; }
            }
            requestAnimationFrame(wait);
        };
        wait();
        queueMicrotask(() => { if (!seen && turn === menuTurn) { const m = openMenuIn(root); if (m) { seen = m; unseen = menuStyle(m, { opacity: '0', transition: 'none', animation: 'none' }); } } });
    }, true);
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
    // iOS rubber-bands the whole page when you scroll past the top (a fling
    // back up, pull-to-refresh): scrollY goes negative and Safari animates it
    // back. If the page's layout changes while that is in flight, Safari can
    // drop the animation and leave the page resting below the top - a blank
    // band above Reddit's header that only a reload cleared. Arriving at the
    // top is exactly when this script used to write layout (the row un-sticks,
    // its margins are re-measured), so nothing here touches the page while it
    // is over-scrolled; the work is done once the bounce has finished.
    const bouncing = () => {
        const v = window.visualViewport;
        return window.scrollY < 0 || (!!v && v.pageTop < 0);
    };
    let bounceTimer = 0;
    function afterBounce() {
        if (bounceTimer) return;
        bounceTimer = setTimeout(() => {
            bounceTimer = 0;
            if (bouncing()) { afterBounce(); return; }
            measureSticky();
            syncSticky();
            schedule();
        }, 150);
    }
    function measureSticky() {
        if (bouncing()) { afterBounce(); return; }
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
        raiseRow();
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
    let lineEl;   // the element that draws Reddit's line under the row (null = none found)
    // How an element draws a horizontal line, if it does: its bottom border,
    // (for what comes after the row) its top border, or being a thin filled
    // strip such as an <hr>. Returns { y, w, color } in viewport pixels.
    const seen = (c) => c && c !== 'transparent' && !/,\s*0\)$/.test(c);
    function lineOf(n, after) {
        const cs = getComputedStyle(n);
        if (cs.display === 'none') return null;
        const r = n.getBoundingClientRect();
        if (r.width < 40) return null;
        const bb = parseFloat(cs.borderBottomWidth), bt = parseFloat(cs.borderTopWidth);
        if (after) {
            if (bt > 0 && cs.borderTopStyle !== 'none' && seen(cs.borderTopColor)) return { y: r.top, w: bt, color: cs.borderTopColor, r };
            if (r.height > 0 && r.height <= 3 && seen(cs.backgroundColor)) return { y: r.top, w: r.height, color: cs.backgroundColor, r };
            if (r.height <= 3 && bb > 0 && cs.borderBottomStyle !== 'none' && seen(cs.borderBottomColor)) return { y: r.bottom - bb, w: bb, color: cs.borderBottomColor, r };
            return null;
        }
        if (bb > 0 && cs.borderBottomStyle !== 'none' && seen(cs.borderBottomColor)) return { y: r.bottom - bb, w: bb, color: cs.borderBottomColor, r };
        return null;
    }
    let lineAfter = false, lineTried = 0;
    function findLineEl() {
        const tries = [bar];
        for (let n = bar.parentElement, i = 0; n && n !== document.body && i < 8; n = n.parentElement, i++) tries.push(n);
        for (const k of bar.children) if (k !== control) tries.push(k);
        lineAfter = false;
        // Only a line that sits at the row's bottom edge, not some border
        // further away on a bigger container.
        const edge = bar.getBoundingClientRect().bottom;
        for (const n of tries) { const l = lineOf(n, false); if (l && Math.abs(l.y + l.w - edge) < 28) return n; }
        // Not on the row or around it: something right after it (a rule, or
        // the top border of what follows), within a few pixels of the row.
        const bottom = bar.getBoundingClientRect().bottom;
        for (let n = bar, i = 0; n && n !== document.body && i < 4; n = n.parentElement, i++) {
            for (let sib = n.nextElementSibling, j = 0; sib && j < 2; sib = sib.nextElementSibling, j++) {
                const l = lineOf(sib, true);
                if (l && Math.abs(l.y - bottom) < 28) { lineAfter = true; return sib; }
            }
        }
        return null;
    }
    // The right edge of the page, in the same coordinates as
    // getBoundingClientRect(). Measured from the root element, NOT assumed to
    // be at clientWidth: when the page is pinch-zoomed and panned sideways
    // (iPad, iPhone) the rects shift, and "clientWidth - rect.right" then grows
    // with the pan. The line reaching for that edge made the page wider, which
    // allowed more panning, which made it wider still.
    function pageRight() {
        const de = document.documentElement;
        return de.getBoundingClientRect().left + de.clientWidth;
    }
    function zoomedIn() {
        const vv = window.visualViewport;
        // (Page Zoom on iPadOS also reports a scale above 1, but still shows
        // the page's full width: only a pinch zoom shows part of it.)
        if (!vv || !(vv.scale > 1.01)) return false;
        const layoutW = document.documentElement.clientWidth;
        return !layoutW || vv.width < layoutW * 0.98;
    }
    function drawLine(again) {
        if (!bar || !bar.isConnected) return;
        const st = bar.style;
        if (!stuck && getComputedStyle(bar).position === 'static') st.position = 'relative';
        const r = bar.getBoundingClientRect();
        if (r.width <= 0) return;
        const W = pageRight();
        // Left: out to the outermost ancestor that starts a little left of the
        // row (the content column's padding), never further.
        let left = r.left;
        for (let n = (stickHolder || bar).parentElement; n && n !== document.body; n = n.parentElement) {
            const x = n.getBoundingClientRect().left;
            if (x < r.left - 48) break;
            if (x < left) left = x;
        }
        // (Looked for again now and then while none is found: it can render late.)
        if (lineEl === undefined || (lineEl && !lineEl.isConnected) || (lineEl === null && performance.now() - lineTried > 1000)) {
            lineTried = performance.now();
            lineEl = findLineEl();
        }
        let color = 'rgba(128,128,128,.25)', w = 1, top = r.height - 1, ls, rs;
        const total = W - left;
        const pinned = stickShown || stuck;
        const l = lineEl ? lineOf(lineEl, lineAfter) : null;
        // Reddit's line belongs to a container around the row, which leaves a
        // gap under the row that differs from feed to feed (and shows posts
        // through it while the row is stuck). Pull the line up to the row.
        // Not while the row is held under the header and the line has scrolled
        // on without it: the gap then says nothing, and closing it moved the
        // posts by a few pixels.
        const apart = stickMode === 'css' && !(stickEl && stickEl.contains(lineEl)) &&
            (pinned || window.scrollY + stickHeader > stickTop);
        if (l && !stuck && !apart && lineEl !== bar && !bar.contains(lineEl)) {
            const gap = l.y - r.bottom;
            if (Math.abs(gap) >= 0.5 && Math.abs(gap) < 28) {
                const cur = parseFloat(st.getPropertyValue('margin-bottom')) || 0;
                const m = Math.max(-28, Math.min(0, Math.round((cur - gap) * 100) / 100));
                if (Math.abs(m - cur) >= 0.25) {
                    st.setProperty('margin-bottom', m + 'px', 'important');
                    if (!again) return drawLine(true);
                }
            }
        }
        if (l) {
            color = l.color;
            w = l.w;
            // Does Reddit's line travel with the row while it is pinned?
            const rides = bar.contains(lineEl) || (stickMode === 'css' && stickEl && stickEl.contains(lineEl));
            if (pinned && !rides && (stuck || lineAfter)) {
                // It stayed behind with the page: draw the whole line.
                top = r.height - w; ls = total; rs = 0;
            } else {
                // Borders are painted on whole device pixels: land on the same
                // ones, or the continuation sits a fraction of a pixel off.
                const dpr = window.devicePixelRatio || 1;
                top = Math.round((l.y + w) * dpr) / dpr - w - r.top;
                ls = Math.max(0, l.r.left - left);
                rs = Math.max(0, W - l.r.right);
            }
        } else {
            // No line of Reddit's to continue: draw our own, only while stuck.
            ls = pinned ? total : 0; rs = 0;
        }
        // Pinned at a fractional zoom (115%, 125%...): the row then rests
        // between device pixels and Reddit's hairline is smeared over two of
        // them, so it looks fainter than at the top of the page. There the
        // whole line is drawn here instead, on whole device pixels and at
        // least as thick as Reddit's, and the backdrop covers Reddit's own.
        let cover = 0;
        const vvp = window.visualViewport;
        const eff = (window.devicePixelRatio || 1) * (vvp && vvp.scale > 1.01 && !zoomedIn() ? vvp.scale : 1);
        if (pinned && Math.abs(eff - Math.round(eff)) > 0.01) {
            if (l) cover = Math.max(0, Math.ceil(l.y + l.w - r.bottom));
            w = Math.ceil(w * eff - 0.01) / eff;
            top = Math.round((r.top + top) * eff) / eff - r.top;
            ls = total; rs = 0;
        }
        const vars = {
            '--rhp-l': Math.max(0, Math.round(r.left - left)) + 'px',
            '--rhp-r': Math.max(0, Math.round(W - r.right)) + 'px',
            '--rhp-lc': color, '--rhp-lw': (Math.round(w * 1000) / 1000) + 'px', '--rhp-lt': (Math.round(top * 1000) / 1000) + 'px',
            '--rhp-ls': Math.round(ls) + 'px', '--rhp-rs': Math.round(rs) + 'px',
            // Down to the TOP of Reddit's line, never over it: the backdrop is
            // opaque and would paint the line out.
            '--rhp-b': (cover || Math.max(0, Math.min(28, Math.floor((top - r.height) * 100) / 100))) + 'px',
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
            stickHolder = document.createElement('rhp-hold');   // not a <div>: see buildControl
            stickHolder.setAttribute('aria-hidden', 'true');
            stickHolder.style.cssText = 'display: block; flex: 0 0 auto; box-sizing: border-box; visibility: hidden; pointer-events: none;' +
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
        if (bouncing()) { afterBounce(); return; }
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
        // Pinned by script, the row always lands a little late, which shows as
        // a jump. A row that rests right under the header therefore stays
        // pinned, also at the top of the page: then there is nothing to see.
        const near = Number.isFinite(stickTop) && stickTop - stickHeader <= 40;
        setStuck(near || (Number.isFinite(stickTop) && window.scrollY + stickHeader > stickTop + 1));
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
[data-rhp-line]::before { z-index: -1; top: 0; bottom: calc(-1 * var(--rhp-b, 0px)); left: 0; right: 0; background: var(--rhp-bg, transparent); }
[data-rhp-stuck]::before { top: -12px; left: calc(-1 * var(--rhp-l, 0px)); right: calc(-1 * var(--rhp-r, 0px)); }
[data-rhp-line]::after { left: calc(-1 * var(--rhp-l, 0px)); right: calc(-1 * var(--rhp-r, 0px)); }
[data-rhp-line]::after { top: var(--rhp-lt, auto); height: var(--rhp-lw, 1px);
    background: linear-gradient(var(--rhp-lc), var(--rhp-lc)) left / var(--rhp-ls, 0px) 100% no-repeat,
                linear-gradient(var(--rhp-lc), var(--rhp-lc)) right / var(--rhp-rs, 0px) 100% no-repeat; }
[data-rhp-bar] { display: flex !important; justify-content: flex-start !important; align-items: center !important;
    text-align: left !important; }
/* One row box on every feed: Reddit's own rows differ by a few pixels in
   height, padding and margins from feed to feed. */
[data-rhp-bar] { height: 40px !important; min-height: 40px !important; box-sizing: border-box !important;
    padding-top: 0 !important; padding-bottom: 0 !important; margin-top: 0 !important; margin-bottom: 0; }
[data-rhp-bar] > *, [data-rhp-bar-in] { margin-top: 0 !important; margin-bottom: 0 !important; }
[data-rhp-bar-in] { padding-top: 0 !important; padding-bottom: 0 !important; }
[data-rhp-bar="stretch"] { width: 100% !important; box-sizing: border-box !important; }
[data-rhp-bar-in] { margin-left: 0 !important; margin-right: 0 !important; justify-content: flex-start !important; }
[data-rhp-bar] > #rhp-control { margin-left: auto !important; order: 9999; }
/* The sort menus come first in the row, whatever Reddit puts before them
   (custom feeds have a box there that would push them in from the left). */
[data-rhp-bar] > [data-rhp-bar-first] { order: -1 !important; margin-left: 0 !important; margin-right: 16px !important; }
/* In normal flow with no stacking level of its own, so it scrolls UNDER
   Reddit's sticky header like the sort menus beside it. The panel is fixed
   and placed by script, so it needs no positioned parent. */
#rhp-control { display: inline-flex !important; visibility: visible !important; vertical-align: middle; margin-left: 8px;
    font-weight: 600; font-size: 12px; line-height: 16px; }
#rhp-ownbar { box-sizing: border-box; min-height: 40px; padding: 4px 16px; }
/* One text size for everything in the row: the size of Reddit's sort menus
   (--rhp-fs, measured by script). Reddit's own menus and their pop-ups are
   left alone: they are what the size is taken from. */
#rhp-control > button { font-size: var(--rhp-fs, 12px); }
[data-rhp-bar] :not(#rhp-control, #rhp-control *, svg, svg *, shreddit-sort-dropdown, shreddit-sort-dropdown *,
    faceplate-dropdown-menu, faceplate-dropdown-menu *, [role="menu"], [role="menu"] *) {
    font-size: var(--rhp-fs, 12px) !important; }
#rhp-control.rhp-floating { position: fixed; right: 16px; bottom: 16px; z-index: 1000; }
#rhp-control > button { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
    height: 32px; padding: 0 10px; border-radius: 999px; font: inherit;
    color: var(--color-secondary-weak, #8ba2ad); }
#rhp-control > button:hover, #rhp-control > button[aria-expanded="true"] {
    background: var(--color-secondary-background-hover, rgba(128,128,128,.2)); }
#rhp-control.rhp-floating > button { background: #e23d00; color: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
/* Three states that must not be mistaken for each other: sort off = hollow
   ring, sort on = orange, new stories to re-rank = solid grey with a halo. */
#rhp-control .rhp-dot { width: 8px; height: 8px; border-radius: 50%; box-sizing: border-box;
    background: transparent; border: 1.5px solid #8ba2ad; }
#rhp-control.rhp-on .rhp-dot, #rhp-control.rhp-rerank .rhp-dot, #rhp-control.rhp-floating .rhp-dot { border: 0; }
#rhp-control.rhp-on .rhp-dot { background: #e23d00; box-shadow: 0 0 0 3px rgba(226,61,0,.25); }
#rhp-control.rhp-floating .rhp-dot { background: #fff; }
/* Something to re-rank: solid grey dot (wins over the orange "sort on" dot). */
#rhp-control.rhp-rerank .rhp-dot { background: #b8c2c8; box-shadow: 0 0 0 3px rgba(184,194,200,.3); }
#rhp-panel .rhp-rr { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%;
    cursor: pointer; padding: 6px 10px; margin: 10px 0 0; border-radius: 999px; white-space: nowrap;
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
#rhp-panel[popover] { margin: 0; right: auto; bottom: auto; height: auto; }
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

    let control = null, uiStyle = null;

    function buildControl() {
        uiStyle = document.createElement('style');
        uiStyle.textContent = UI_CSS;
        uiStyle.setAttribute('data-rhp-ui', '');
        (document.head || document.documentElement).appendChild(uiStyle);

        // Our elements are deliberately not <div>s. Page-styling extensions
        // (and Reddit itself) style these rows with rules such as "row > div"
        // and "div:nth-of-type(1)"; a <div> of ours can be hidden by such a
        // rule, or shift which of Reddit's elements the rule lands on.
        const el = document.createElement('rhp-heat');
        el.id = 'rhp-control';
        el.innerHTML = `
<button type="button" aria-haspopup="true" aria-expanded="false" title="Heat Pills options">
    <span class="rhp-dot"></span><span class="rhp-label">Heat</span></button>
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
    <button type="button" class="rhp-rr" hidden title="Rank all loaded posts by heat and go to the top"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14V3M3 8l5-5 5 5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span></span></button>
</div>`;
        const button = el.querySelector('button');
        const panel = el.querySelector('#rhp-panel');
        // Below the button (above it if there's no room), kept inside the window.
        // The open menu goes in the browser's top layer (Popover API), above
        // everything on the page. As an ordinary fixed box it belonged to the
        // sort row's own stacking level, and post cards that come later on the
        // page (Multi Column's positioned cards) painted over it.
        const canPop = typeof panel.showPopover === 'function';
        if (canPop) panel.setAttribute('popover', 'manual');
        const isPopped = () => { try { return panel.matches(':popover-open'); } catch (e) { return false; } };
        const pop = () => {
            if (!canPop || !panel.isConnected) return;
            try {
                if (!panel.hidden && !isPopped()) panel.showPopover();
                else if (panel.hidden && isPopped()) panel.hidePopover();
            } catch (e) { /* stays an ordinary fixed box */ }
        };
        const place = () => {
            if (panel.hidden) return;
            pop();   // (re-shown if the control was moved while open)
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
            pop();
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
            // (Only written when different: a write of the same value still
            // counts as a change to the page.)
            const checked = String(b.getAttribute('data-by') === by), disabled = String(!S.sort);
            if (b.getAttribute('aria-checked') !== checked) b.setAttribute('aria-checked', checked);
            if (b.getAttribute('aria-disabled') !== disabled) b.setAttribute('aria-disabled', disabled);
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
    const BAR = 'data-rhp-bar', BAR_IN = 'data-rhp-bar-in', BAR_FIRST = 'data-rhp-bar-first';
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
            for (const k of ['--rhp-l', '--rhp-r', '--rhp-lc', '--rhp-lw', '--rhp-lt', '--rhp-ls', '--rhp-rs', '--rhp-bg', '--rhp-b', '--rhp-fs', 'margin-bottom', 'margin-top']) el.style.removeProperty(k);
        }
        stickBg = '';
        unsizeText();
        for (const el of document.querySelectorAll('[' + BAR + '], [' + BAR_IN + '], [' + BAR_FIRST + ']')) {
            el.removeAttribute(BAR);
            el.removeAttribute(BAR_IN);
            if (el.hasAttribute(BAR_FIRST)) el.style.removeProperty('margin-left');
            el.removeAttribute(BAR_FIRST);
        }
        bar = null;
    }
    // The text size of Reddit's sort menus ("Best", "Hot"...), remembered so
    // that feeds whose row has no such text (Home) use the same size.
    const FS_KEY = 'rhp-row-font';
    let rowFont = '';
    try { rowFont = localStorage.getItem(FS_KEY) || ''; } catch (e) { /* default */ }
    function textSize(root, depth) {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let t = w.nextNode(); t; t = w.nextNode()) {
            const el = t.parentElement;
            if (!el || t.nodeValue.trim().length < 2 || /^(style|script|title|desc)$/i.test(el.localName)) continue;
            if (!el.getClientRects().length) continue;
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs >= 9 && fs <= 24) return fs;
        }
        if (depth > 3) return 0;
        for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) { const fs = textSize(el.shadowRoot, depth + 1); if (fs) return fs; }
        }
        return 0;
    }
    function syncRowFont(dds) {
        if (!bar) return;
        let fs = 0;
        for (const dd of dds || []) {
            fs = textSize(dd, 0) || (dd.shadowRoot ? textSize(dd.shadowRoot, 0) : 0);
            if (fs) break;
        }
        // Reddit's sort menus are not the same size on every feed either
        // (larger on Home): the smallest one seen is the size for all.
        if (fs) fs = Math.max(11, Math.min(fs, parseFloat(rowFont) || 12));
        if (fs) {
            const v = fs + 'px';
            if (v !== rowFont) { rowFont = v; try { localStorage.setItem(FS_KEY, v); } catch (e) { /* not kept */ } }
        }
        if (rowFont) { if (bar.style.getPropertyValue('--rhp-fs') !== rowFont) bar.style.setProperty('--rhp-fs', rowFont); }
        sizeText(bar, 0, parseFloat(rowFont) || 12, bar.getBoundingClientRect());
    }
    // The stylesheet rule cannot reach text that a component sizes inside its
    // own shadow tree (the "For You / Following" tabs on Home), so every
    // element of the row that holds text is also sized directly.
    // Only text that is IN the row: a menu's pop-up list hangs below it and
    // keeps its own size.
    const SKIP_FS = '#rhp-control, svg, style, script';
    let sized = [];
    function sizeText(root, depth, px, box) {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let t = w.nextNode(); t; t = w.nextNode()) {
            const el = t.parentElement;
            if (!el || !t.nodeValue.trim() || el.closest(SKIP_FS)) continue;
            const q = el.getBoundingClientRect();
            const mid = (q.top + q.bottom) / 2;
            if (q.height <= 0 || mid < box.top - 2 || mid > box.bottom + 2) continue;
            if (Math.abs(parseFloat(getComputedStyle(el).fontSize) - px) < 0.1) continue;
            if (!sized.includes(el)) sized.push(el);
            el.style.setProperty('font-size', px + 'px', 'important');
        }
        if (depth > 4) return;
        for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot && !el.closest(SKIP_FS)) sizeText(el.shadowRoot, depth + 1, px, box);
        }
    }
    function unsizeText() {
        for (const el of sized) el.style.removeProperty('font-size');
        sized = [];
    }
    // Same space above the row on every feed where it sits right under the
    // header (Home, Popular, News...): Reddit's containers leave a different
    // few pixels there from feed to feed. Rows further down the page (under a
    // community or custom-feed banner) are left where they are.
    const ROW_GAP = 8;
    function alignRow() {
        if (!bar || !bar.isConnected || bar === ownBar || stuck || stickShown || window.scrollY > 1 || bouncing()) return;
        const r = bar.getBoundingClientRect();
        if (r.width <= 0) return;
        const off = r.top - (headerBottom() + ROW_GAP);
        if (Math.abs(off) < 0.5 || Math.abs(off) > 40) return;
        const cur = parseFloat(bar.style.getPropertyValue('margin-top')) || 0;
        const m = Math.max(-40, Math.min(40, Math.round((cur - off) * 100) / 100));
        if (Math.abs(m - cur) >= 0.25) bar.style.setProperty('margin-top', m + 'px', 'important');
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
        for (const c of el.children) if (c.contains(first)) { c.setAttribute(BAR_FIRST, ''); break; }
        bar = el;
        barKey = last.parentElement;
        return bar;
    }

    // Keep the first sort menu at least MENU_INSET from the left edge of the
    // content column. On community pages it starts right at that edge, and its
    // pop-up list, which reaches a little further left than its button, was
    // cut off by the sidebar.
    const MENU_INSET = 16;
    function insetMenus(first) {
        const slot = bar && bar.querySelector('[' + BAR_FIRST + ']');
        if (!slot || !first.isConnected) return;
        const x = bar.getBoundingClientRect().left;
        let edge = x;      // the column's edge, found the same way as in drawLine
        for (let n = (stickHolder || bar).parentElement; n && n !== document.body; n = n.parentElement) {
            const l = n.getBoundingClientRect().left;
            if (l < x - 48) break;
            if (l < edge) edge = l;
        }
        const cur = parseFloat(slot.style.getPropertyValue('margin-left')) || 0;
        const gap = first.getBoundingClientRect().left - cur - edge;      // with no margin of ours
        const m = Math.max(0, Math.min(MENU_INSET, Math.round(MENU_INSET - gap)));
        if (Math.abs(m - cur) < 1) return;
        if (m) slot.style.setProperty('margin-left', m + 'px', 'important');
        else slot.style.removeProperty('margin-left');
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
        const target = Math.min(rr.right - leftGap, pageRight() - EDGE_MIN);
        const m = Math.max(0, Math.min(300, Math.round(natural - target)));
        if (Math.abs(m - cur) >= 1) control.style.marginRight = m ? m + 'px' : '';
        heatRight = natural - m;
    }

    // Can the Heat button actually be seen where it was put?
    let ownPath = null, unseen = 0;
    // Returns '' when it can, else what is wrong.
    function controlHidden() {
        if (!control.isConnected) return 'detached';
        const r = control.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return 'no size ' + Math.round(r.width) + 'x' + Math.round(r.height);
        if (zoomedIn()) return '';   // positions mean little while pinch-zoomed
        const W = pageRight(), X0 = W - document.documentElement.clientWidth;
        if (r.left >= W - 4 || r.right <= X0 + 4) return 'off side x=' + Math.round(r.left) + ' W=' + W;   // off the side of the window
        if (getComputedStyle(control).visibility !== 'visible') return 'visibility';
        for (let n = control.parentElement; n && n !== document.body; n = n.parentElement) {
            const cs = getComputedStyle(n);
            if (parseFloat(cs.opacity) < 0.05) return 'opacity in ' + n.localName;
            if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {  // clipped away by a container
                const q = n.getBoundingClientRect();
                if (r.right <= q.left + 1 || r.left >= q.right - 1 || r.bottom <= q.top + 1 || r.top >= q.bottom - 1) return 'clipped by ' + n.localName;
            }
        }
        // Something else drawn over it (only knowable while it is on screen,
        // below Reddit's header).
        const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
        if (cy > stickHeader + 2 && cy < window.innerHeight - 2 && document.elementFromPoint) {
            const top = document.elementFromPoint(cx, cy);
            if (top && !control.contains(top) && !top.contains(control) && !(bar && bar.contains(top))) {
                return 'covered by ' + top.localName + (top.id ? '#' + top.id : '') +
                    (typeof top.className === 'string' && top.className ? '.' + top.className.trim().split(/\s+/).slice(0, 3).join('.') : '');
            }
        }
        return '';
    }
    function ensureControl() {
        if (!document.body) return;
        if (!control) control = buildControl();
        // A Heat button that is not ours: left by an earlier copy of the script.
        for (const other of document.querySelectorAll('#rhp-control, #rhp-ownbar')) {
            if (other !== control && other !== ownBar) other.remove();
        }
        // Reddit can swap out the page's <head> when moving between feeds.
        if (uiStyle && !uiStyle.isConnected) (document.head || document.documentElement).appendChild(uiStyle);
        // On custom feeds one of Reddit's rules hides plain <div>s in the sort
        // row, and wins over a stylesheet rule of ours even with !important.
        // An inline !important declaration outranks it.
        if (control.style.getPropertyPriority('display') !== 'important') control.style.setProperty('display', 'inline-flex', 'important');
        // Not on a single post's page: the sort menu there is for comments.
        if (onPostPage()) {
            if (ownBar) { if (bar === ownBar) resetBar(); ownBar.remove(); ownBar = null; }
            setStuck(false); clearCssSticky(); control.remove(); return;
        }
        const dds = sortDropdowns().filter(d => d.getClientRects().length > 0);   // shown ones only
        const anchor = dds[dds.length - 1];
        const path = location.pathname;
        const enough = document.querySelectorAll('shreddit-post').length >= MIN_POSTS;
        let own = !anchor || ownPath === path;
        if (!own) {
            if (ownBar) { if (bar === ownBar) resetBar(); ownBar.remove(); ownBar = null; }
            const row = findBar(dds);
            if (row) {
                if (control.parentElement !== row || row.lastElementChild !== control) row.appendChild(control);
                syncRowFont(dds);
                alignRow();
                insetMenus(dds[0]);
                insetControl(dds[0]);
                measureSticky();
                syncSticky();
            } else if (anchor.nextElementSibling !== control) anchor.after(control);
            control.classList.remove('rhp-floating');
            // Reddit's row took the button somewhere it cannot be seen (a
            // hidden, clipped or covered part of the page): on this feed, use
            // a row of our own instead. Judged over a few passes, so a menu
            // that is briefly open over the button does not count.
            const why = enough ? controlHidden() : '';
            if (why) { if (++unseen >= 3) { ownPath = path; own = true; } else setTimeout(schedule, 400); }
            else unseen = 0;
        }
        if (own) {
            const feed = document.querySelector('shreddit-feed') ||
                document.querySelector('shreddit-post')?.closest('article')?.parentElement;
            if (feed && enough && feed !== document.body) {
                // No usable sort row of Reddit's (some custom feeds): the Heat
                // menu gets a row of its own above the posts.
                if (!ownBar) { ownBar = document.createElement('rhp-bar'); ownBar.id = 'rhp-ownbar'; }
                if (ownBar.nextElementSibling !== feed) feed.before(ownBar);
                if (bar !== ownBar) { resetBar(); ownBar.setAttribute(BAR, ''); bar = ownBar; barKey = ownBar; }
                syncRowFont();
                if (control.parentElement !== ownBar) ownBar.appendChild(control);
                control.style.marginRight = '';
                control.classList.remove('rhp-floating');
                measureSticky();
                syncSticky();
            } else if (!anchor) {
                if (!enough) { control.remove(); return; }
                if (control.parentElement !== document.body) document.body.appendChild(control);
                control.classList.add('rhp-floating');
            }
        }
        syncControl();
    }

    // --- the pass ------------------------------------------------------------

    function update() {
        if (bouncing()) { afterBounce(); return; }   // no page writes mid-bounce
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
        if (missing) retry(1500);
    }

    // schedule(): something on the page changed. retry(): nothing changed, the
    // script just wants another look (a post without its pills yet, a
    // subreddit size still being fetched). Retries back off - 1.5s, 3s, 6s...
    // up to 30s - until the page really changes again: a post that never
    // gets its pills used to keep a full pass running every 1.5s for as long
    // as the tab stayed open, and nothing runs while the tab is hidden.
    let timer = 0, backoff = 1;
    function arm() {
        if (timer) return;
        timer = setTimeout(() => {
            timer = 0;
            if (document.hidden) return;      // picked up again on visibilitychange
            update();
        }, 200);
    }
    function schedule() {
        backoff = 1;
        arm();
    }
    function retry(ms) {
        const wait = Math.min(ms * backoff, 30000);
        backoff = Math.min(backoff * 2, 64);
        setTimeout(arm, wait);
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });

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
