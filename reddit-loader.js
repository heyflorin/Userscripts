// Loads all the Reddit tweaks. A Proxygen rewrite rule puts one line at the start
// of Reddit's <head>, so tweaks can be added or removed here without touching
// Proxygen again:
//   <script src="https://heyflorin.github.io/Userscripts/reddit-loader.js"></script>
(function () {
    'use strict';

    // Run before Reddit's own code, in this order (@run-at document-start).
    const EARLY = [
        'Reddit No Tooltips.user.js',
        'Reddit Multi Column.user.js',
        'Reddit Heat Pills.user.js',
        'Reddit Centered Search.user.js',
        'Reddit YouTube Embed Login.user.js',
        'Reddit Pull to Refresh.user.js',
    ];
    // Run once the page is parsed (@run-at document-end).
    const LATE = ['Reddit Hide Button.user.js'];
    const STYLE = 'Reddit.css';

    const me = document.currentScript;
    if (!me || window.top !== window || window.redditTweaksLoaded) return;
    if (/^\/(login|register|account|password|settings)(\/|$)/i.test(location.pathname)) return;
    window.redditTweaksLoaded = true;

    // A new address on every page load, so a device never uses its own saved copy.
    const stamp = Date.now();
    const url = (file) => new URL(encodeURIComponent(file) + '?t=' + stamp, me.src).href;
    const link = () => {
        const el = document.createElement('link');
        el.rel = 'stylesheet';
        el.href = url(STYLE);
        return el;
    };

    // Written into the page, not appended: that is what makes the browser run
    // these before anything further down, Reddit's own code included.
    document.write(link().outerHTML +
        EARLY.map(f => '<script src="' + url(f) + '"><\/script>').join('') +
        LATE.map(f => '<script defer src="' + url(f) + '"><\/script>').join(''));

    // The same styles again after Reddit's, so they win where both are equal.
    const watch = new MutationObserver(() => {
        if (!document.body) return;
        watch.disconnect();
        document.head.appendChild(link());
    });
    watch.observe(document.documentElement, { childList: true });
})();
