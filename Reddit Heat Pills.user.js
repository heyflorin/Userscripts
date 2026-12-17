// ==UserScript==
// @name         Reddit Heat Pills
// @namespace    https://github.com/heyflorin/Userscripts
// @version      0.2.0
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

    // --- the pass ------------------------------------------------------------

    function update() {
        const posts = Array.from(document.querySelectorAll('shreddit-post'));
        const dark = isDark();
        let missing = false;

        // Per-post divisor for subreddit size. Posts whose subreddit size isn't
        // known use the median of the known ones, so they rank as "typical".
        const weight = new Map();
        if (SUB_WEIGHT > 0) {
            const counts = new Map(posts.map(p => [p, subscribersOf(p)]));
            const known = Array.from(counts.values()).filter(c => c !== null).sort((a, b) => a - b);
            const typical = known.length ? known[known.length >> 1] : SUB_MIN;
            for (const [p, c] of counts) {
                weight.set(p, Math.pow(Math.max(c === null ? typical : c, SUB_MIN), SUB_WEIGHT));
            }
        }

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
        attributeFilter: ['class'],
    });
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', schedule);

    schedule();
})();
