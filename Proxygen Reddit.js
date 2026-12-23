// Proxygen script: loads the Reddit tweaks from github.com/heyflorin/Userscripts.
// Rule settings: Scheme HTTPS, Method GET, Host www.reddit.com, URI empty.

const REPO = "https://cdn.jsdelivr.net/gh/heyflorin/Userscripts@main/";
const CDN = "https://cdn.jsdelivr.net";

const STYLES = ["Reddit.css"];

// Run before Reddit's own code, in this order (@run-at document-start).
const EARLY_SCRIPTS = [
    "Reddit No Tooltips.user.js",
    "Reddit Multi Column.user.js",
    "Reddit Heat Pills.user.js",
    "Reddit Centered Search.user.js",
    "Reddit YouTube Embed Login.user.js",
];

// Run once the page is parsed (@run-at document-end).
const LATE_SCRIPTS = ["Reddit Hide Button.user.js"];

const HOSTS = ["www.reddit.com", "new.reddit.com", "sh.reddit.com"];
const SKIP_PATHS = /^\/(login|register|account|password|settings)(\/|\?|$)/i;

function onRequest(context, request) {
    return request;
}

function onResponse(context, request, response) {
    try {
        return inject(context, request, response);
    } catch (e) {
        console.error("Reddit tweaks: page left unchanged:", String(e));
        return response;
    }
}

function inject(context, request, response) {
    if (!HOSTS.includes(String(context.host).toLowerCase())) return response;
    if (SKIP_PATHS.test(request.path || "")) return response;

    const type = headerKeys(response, "content-type").map(k => String(response.headers[k])).join();
    if (!type.toLowerCase().includes("text/html")) return response;

    // Whole pages only: Reddit also fetches HTML fragments while you scroll.
    const html = response.body;
    if (typeof html !== "string") return response;
    const head = /<head(?:\s[^>]*)?>/i.exec(html);
    if (!head) return response;
    const headStart = head.index + head[0].length;
    const headEnd = html.indexOf("</head>", headStart);
    if (headEnd < 0) return response;

    // A new address on every page load, so a device never uses its own saved
    // copy (jsDelivr lets it keep one for 7 days). About 83 KB, 0.1 s.
    // jsDelivr's servers keep a copy too, for up to 12 hours: after a push, open
    // https://purge.jsdelivr.net/gh/heyflorin/Userscripts@main/<file> to clear it.
    const stamp = Date.now();
    const url = file => REPO + encodeURIComponent(file) + "?t=" + stamp;

    // Loosen Reddit's security policy just enough, rather than deleting it.
    const policyKeys = headerKeys(response, "content-security-policy");
    const policies = policyKeys.map(k => String(response.headers[k])).join(";");
    const nonce = (/'nonce-([^']+)'/.exec(policies) || [])[1];
    const attr = nonce ? ' nonce="' + nonce + '"' : "";
    const script = (file, extra) => "<script" + attr + extra + ' src="' + url(file) + '"></script>';

    const early = EARLY_SCRIPTS.map(f => script(f, "")).join("") +
        LATE_SCRIPTS.map(f => script(f, " defer")).join("");
    const styles = STYLES.map(f => '<link rel="stylesheet" href="' + url(f) + '">').join("");

    // Slices, not replace(): replace() would treat "$" in the text specially.
    response.body = html.slice(0, headStart) + early +
        html.slice(headStart, headEnd) + styles + html.slice(headEnd);
    for (const k of policyKeys) response.headers[k] = loosenPolicy(String(response.headers[k]));
    return response;
}

function headerKeys(response, name) {
    return Object.keys(response.headers).filter(k => k.toLowerCase() === name);
}

function loosenPolicy(header) {
    // A comma separates two independent policies; each must allow the tweaks.
    return header.split(",").map(policy => {
        const rules = new Map();
        for (const part of policy.split(";")) {
            const [name, ...values] = part.trim().split(/\s+/);
            if (name && !rules.has(name.toLowerCase())) rules.set(name.toLowerCase(), values);
        }
        const allow = (name, fallbacks, extra, drop) => {
            const from = [name, ...fallbacks, "default-src"].find(n => rules.has(n));
            if (!from) return; // not restricted
            const kept = rules.get(from).filter(v => v !== "'none'" && !(drop && drop.test(v)));
            rules.set(name, [...new Set([...kept, ...extra])]);
        };
        allow("script-src-elem", ["script-src"], [CDN]);
        // The tweaks add <style> elements; a nonce or hash here would cancel 'unsafe-inline'.
        allow("style-src-elem", ["style-src"], [CDN, "'unsafe-inline'"], /^'(nonce|sha\d+)-/i);
        // YouTube Embed Login swaps other players for www.youtube.com ones.
        allow("frame-src", ["child-src"], ["https://www.youtube.com"]);
        // Would stop the tweaks from building their buttons with innerHTML.
        rules.delete("require-trusted-types-for");
        rules.delete("trusted-types");
        return [...rules].map(([n, v]) => [n, ...v].join(" ")).join("; ");
    }).join(", ");
}
