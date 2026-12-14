// Run with node tests/batch.cjs. The Zotero endpoint and browser tabs are in memory.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const doi = "10.1111/1750-3841.14370";
const host = "ift.onlinelibrary.wiley.com";
const article = "https://" + host + "/doi/" + doi;
const origin = { windowId: 7, cookieStoreId: "firefox-container-4" };
const tabs = new Map(), created = [], navigated = [], sent = [], lookups = [];
let clock = 100000, handler, onRedirect, next = 10, pending, page, attempts = 0, downloads = [];
const noop = { addListener() {} };
const context = {
    URL, URLSearchParams, AbortSignal, crypto: { randomUUID },
    Date: class extends Date { static now() { return clock; } },
    clearTimeout() {}, setTimeout(fn, delay) {
        if (delay === 2000) return;
        clock += delay;
        queueMicrotask(fn);
    },
    fetch: async (url, opts) => {
        if (url.startsWith("https://doi.org/api/handles/")) {
            lookups.push(url);
            if (url.includes("/unavailable?")) throw new Error("offline");
            assert.equal(opts.credentials, "omit");
            return Response.json({ values: [{ type: "URL", data: { value: article } }] });
        }
        const body = JSON.parse(opts.body);
        if (body.action.startsWith("attach")) sent.push(body);
        return Response.json({ pending, collection: "Test", complete: 0, manualDownloads: true, state: "attached" });
    },
    browser: {
        browserAction: { setBadgeText: async () => {} },
        notifications: { onClicked: noop, create: async id => id, clear: async () => {} },
        storage: { local: { get: async () => ({ publisherExceptions: [host] }), set: async () => {} } },
        permissions: { contains: async () => true },
        runtime: { id: "fixture", getURL: name => "moz-extension://fixture/" + name, onMessage: { addListener(fn) { handler = fn; } } },
        webNavigation: { onCreatedNavigationTarget: noop },
        webRequest: { onHeadersReceived: noop, onBeforeRedirect: { addListener(fn) { onRedirect = fn; } } },
        tabs: {
            onRemoved: noop, query: async () => [...tabs.values()],
            get: async id => tabs.get(id),
            create: async props => {
                created.push(props.url);
                const tab = { ...props, id: ++next, status: "complete" };
                tabs.set(tab.id, tab);
                return tab;
            },
            update: async (id, props) => {
                if (props.url) navigated.push(id);
                return Object.assign(tabs.get(id), props);
            },
            remove: async id => tabs.delete(id),
        },
        windows: { update: async () => {} },
        scripting: { executeScript: async () => [{ result: page }] },
        downloads: {
            download: async ({ url }) => {
                attempts++;
                onRedirect({ tabId: -1, url, redirectUrl: "https://example.org/article?session=" + attempts });
                return attempts;
            },
            search: async q => q.id ? [{ state: "complete", mime: "text/html" }] : downloads,
            removeFile: async () => {}, erase: async () => {},
        },
    },
};
vm.runInNewContext(["discovery", "background"].map(name =>
    fs.readFileSync(__dirname + "/../zen/" + name + ".js", "utf8")).join("\n"), context);
const send = (type, options = {}) => handler({ type, ...options }, { id: "fixture" });
const start = () => send("start", { token: "fixture", tab: origin, collection: "A", openPanel: true, test: true });
async function settle() {
    await new Promise(resolve => setImmediate(resolve));
    return send("status");
}
(async () => {
    context.document = {
        title: "Just a moment...", querySelector: () => null, querySelectorAll: () => [],
    };
    assert.match(context.inspectPublisherPage().interaction, /verificación/);
    pending = [{ title: "Known", url: article, doi }, { title: "DOI only", doi },
        { title: "Eligible", key: "C", url: "https://example.org/article" }];
    page = { candidates: ["https://example.org/download?sig=1"], declaredDOIs: [] };
    await start();
    const waiting = await settle();
    assert.deepEqual(created, ["moz-extension://fixture/popup.html", pending[2].url]);
    assert.equal(lookups.length, 1);
    assert.ok(waiting.manualDownload);
    for (let i = 0; i < 3; i++) await send("assistance-continue");
    assert.equal(attempts, 1);
    assert.deepEqual(navigated, []);
    downloads = [{ ...origin, id: 82, state: "complete", exists: true, filename: "/Downloads/paper.pdf", url: "blob:resource://pdf.js/id" }];
    await send("assistance-continue");
    assert.equal((await settle()).viewerDownloadLabel, "paper.pdf");
    assert.equal(sent.length, 0);
    await assert.rejects(send("assistance-use-download", { downloadId: 81 }), /cambió/);
    const saved = downloads;
    downloads = [];
    await assert.rejects(send("assistance-use-download", { downloadId: 82 }), /disponible/);
    assert.equal(sent.length, 0);
    downloads = saved;
    await send("assistance-use-download", { downloadId: 82 });
    assert.equal((await settle()).running, false);
    assert.deepEqual(sent.map(x => [x.key, x.file]), [["C", "/Downloads/paper.pdf"]]);
    assert.ok(tabs.has(11));
    console.log("OK: exclusions before DOI tabs, first eligible test, rotating redirect, explicit manual confirmation.");
    pending = [{ title: "Unknown", doi: "10.1111/unavailable" }];
    await start();
    const unresolved = await settle();
    assert.equal(unresolved.running, false);
    assert.match(unresolved.failures[0].error, /sin abrirlo/);
    assert.equal(created.length, 2);
    console.log("OK: lookup failure leaves the DOI pending without opening a publisher.");
    await send("remove-publisher-exception", { host });
    downloads = [];
    tabs.set(2, { ...origin, id: 2, cookieStoreId: "firefox-default", status: "complete", url: article });
    tabs.set(3, { ...origin, id: 3, status: "complete", url: article });
    pending = [{ title: "Wiley", doi }];
    page = { candidates: [article.replace("/doi/", "/doi/epdf/")], declaredDOIs: [doi] };
    await start();
    assert.ok((await settle()).manualDownload);
    assert.equal(tabs.get(3).active, true);
    assert.equal(tabs.get(2).active, undefined);
    assert.deepEqual(navigated, []);
    assert.equal(created.length, 2);
    await send("stop");
    assert.equal((await settle()).running, false);
    assert.equal(tabs.get(3).url, article);
    assert.ok(tabs.has(11));
    console.log("OK: reuse panel and same-container Wiley tab without replacing or closing it.");
})().catch(err => { console.error(err); process.exitCode = 1; });
