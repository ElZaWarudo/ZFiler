const ENDPOINT = "http://127.0.0.1:23119/completar-pdf/v1";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let status = { running: false, message: "", failures: [] };
let stopRequested = false;

class ArticleError extends Error {}

async function api(token, action, params = {}) {
    let response;
    try {
        response = await fetch(ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + token,
                "Zotero-Allowed-Request": "1",
            },
            body: JSON.stringify({ action, ...params }),
            signal: AbortSignal.timeout(action === "queue" ? 60000 : 25000),
        });
    } catch {
        throw new Error("Zen no pudo conectar con Zotero. Comprueba que Zotero esté abierto.");
    }
    if (response.status === 404) throw new Error("Instala o activa el complemento ZFiler en Zotero.");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
}

function update(message, running, failures = []) {
    status = { message, running, failures: [...failures] };
    browser.browserAction.setBadgeText({ text: running ? "…" : "" }).catch(() => {});
}

async function inspectTab(tab, viewer) {
    try {
        const [injection] = await browser.scripting.executeScript({
            target: { tabId: tab.id }, func: inspectPublisherPage, args: [viewer],
        });
        return injection?.result;
    } catch {
        // The built-in PDF viewer is one example of a page that cannot be inspected.
        return undefined;
    }
}

async function findCandidates(tabId, paper, viewer = false) {
    const deadline = Date.now() + (viewer ? 12000 : 30000);
    let currentURL;
    let since;
    while (!stopRequested && Date.now() < deadline) {
        const tab = await browser.tabs.get(tabId);
        const url = publicHTTPS(tab.url);
        if (tab.status !== "complete" || !url || new URL(url).hostname === "doi.org") {
            currentURL = undefined;
            await sleep(400);
            continue;
        }
        if (currentURL !== url) {
            currentURL = url;
            since = Date.now();
        }
        if (Date.now() - since < 800) {
            await sleep(400);
            continue;
        }

        const page = await inspectTab(tab, viewer);
        if (paper.doi && page?.declaredDOIs.length && !page.declaredDOIs.includes(paper.doi)) {
            throw new ArticleError("El DOI de la página no coincide con la referencia de Zotero.");
        }

        const candidates = new Set((page?.candidates || []).map(candidate => publicHTTPS(candidate)).filter(Boolean));
        const legacyIEEE = ieeePDF(url);
        if (legacyIEEE && !viewer) candidates.add(legacyIEEE);
        if (page?.pdfDocument || (!page && Date.now() - since >= 2000)) candidates.add(url);
        if (candidates.size) return { tab, url, candidates: [...candidates].slice(0, 5) };
        if (Date.now() - since >= 4500) break;
        await sleep(400);
    }
    if (stopRequested) throw new Error("Lote detenido.");
    throw new ArticleError("No se encontró un enlace al PDF. Comprueba el acceso desde la página del artículo.");
}

async function downloadAndAttach(tab, token, paper, collection, candidate, referer) {
    const options = {
        url: candidate,
        filename: `completar-pdf-zotero/article-${crypto.randomUUID()}.pdf`,
        saveAs: false,
        conflictAction: "uniquify",
        headers: [{ name: "Referer", value: referer }],
    };

    if (tab.incognito) options.incognito = true;
    else if (tab.cookieStoreId) options.cookieStoreId = tab.cookieStoreId;

    let id;
    let canRemove = true;
    try {
        try {
            id = await browser.downloads.download(options);
        } catch (error) {
            if (/^(NETWORK_|SERVER_)/.test(error.message)) throw new ArticleError(error.message);
            throw error;
        }

        const deadline = Date.now() + 65000;
        while (!stopRequested && Date.now() < deadline) {
            const [download] = await browser.downloads.search({ id });
            if (download?.state === "interrupted") {
                const message = "Descarga interrumpida" + (download.error ? ` (${download.error}).` : ".");
                if (/^(FILE_|USER_)/.test(download.error || "")) throw new Error(message);
                throw new ArticleError(message);
            }
            if (download?.state === "complete") {
                if (download.mime?.toLowerCase().startsWith("text/")) {
                    const error = new ArticleError("La editorial devolvió una página HTML.");
                    error.viewer = true;
                    throw error;
                }
                // A failed RPC may still be copying the file in Zotero.
                canRemove = false;
                const result = await api(token, "attach", {
                    collection, key: paper.key, doi: paper.doi, url: paper.url, file: download.filename,
                });
                canRemove = true;
                if (result.state === "not-pdf") {
                    const error = new ArticleError("La descarga de la editorial no era un PDF.");
                    error.viewer = true;
                    throw error;
                }
                return result.state;
            }
            await sleep(450);
        }
        if (stopRequested) throw new Error("Lote detenido.");
        throw new ArticleError("La editorial tardó demasiado en entregar el PDF.");
    } finally {
        if (id !== undefined) {
            const [download] = await browser.downloads.search({ id }).catch(() => []);
            if (download?.state === "complete" && canRemove) {
                await browser.downloads.removeFile(id).catch(() => {});
            } else if (download?.state === "in_progress") {
                await browser.downloads.cancel(id).catch(() => {});
            }
        }
    }
}

async function processPaper(tabId, token, paper, collection, source) {
    let lastError;
    const visited = new Set();
    const entries = new Set([source, publicHTTPS(paper.url)].filter(Boolean));
    for (const entry of entries) {
        if (entry !== source) await browser.tabs.update(tabId, { url: entry });
        try {
            const page = await findCandidates(tabId, paper);
            const viewers = [];
            for (const candidate of page.candidates) {
                if (visited.has(candidate)) continue;
                visited.add(candidate);
                try {
                    return await downloadAndAttach(page.tab, token, paper, collection, candidate, page.url);
                } catch (error) {
                    if (!(error instanceof ArticleError)) throw error;
                    lastError = error;
                    if (error.viewer && candidate !== page.url) viewers.push(candidate);
                }
            }

            // Some download links lead to an HTML viewer that embeds the PDF.
            for (const viewer of viewers.slice(0, 2)) {
                if (stopRequested) throw new Error("Lote detenido.");
                await browser.tabs.update(tabId, { url: viewer });
                try {
                    const embedded = await findCandidates(tabId, paper, true);
                    for (const url of embedded.candidates) {
                        if (visited.has(url)) continue;
                        visited.add(url);
                        try {
                            return await downloadAndAttach(embedded.tab, token, paper, collection, url, embedded.url);
                        } catch (error) {
                            if (!(error instanceof ArticleError)) throw error;
                            lastError = error;
                        }
                    }
                } catch (error) {
                    if (!(error instanceof ArticleError)) throw error;
                    lastError = error;
                }
            }
        } catch (error) {
            if (!(error instanceof ArticleError)) throw error;
            lastError = error;
        }
    }
    throw lastError || new ArticleError("La editorial no entregó un PDF para esta referencia.");
}

async function run(token, origin, test, collection) {
    let added = 0;
    let failed = [];
    let already = 0;
    try {
        const { complete, pending, collection: name } = await api(token, "queue", { collection });
        if (stopRequested) throw new Error("Lote detenido.");
        if (!pending.length) return update(`${name} no tiene PDF pendientes entre las referencias con enlace. ${complete} ya guardados.`, false);
        const queue = test ? pending.slice(0, 1) : pending;
        for (const [index, paper] of queue.entries()) {
            if (stopRequested) break;
            update(`${index + 1} de ${queue.length} · ${paper.title}`, true, failed);
            let tab;
            let preserve = false;
            const url = paper.doi ? doiURL(paper.doi) : publicHTTPS(paper.url);
            try {
                if (!url) throw new ArticleError("Esta referencia no tiene un enlace HTTPS válido.");
                const props = { url, active: false, windowId: origin.windowId };
                if (origin.cookieStoreId) props.cookieStoreId = origin.cookieStoreId;
                tab = await browser.tabs.create(props);
                const state = await processPaper(tab.id, token, paper, collection, url);
                if (state === "attached") added++;
                if (state === "existing") already++;
            } catch (error) {
                if (stopRequested) break;
                failed.push({ title: paper.title, url, error: error.message });
                if (test) {
                    preserve = true;
                    if (tab) await browser.tabs.update(tab.id, { active: true }).catch(() => {});
                }
                if (!(error instanceof ArticleError)) throw error;
            } finally {
                if (tab && !preserve) await browser.tabs.remove(tab.id).catch(() => {});
            }
        }

        const result = `${added} adjuntados · ${complete + already} ya guardados · ${failed.length} pendientes de los intentados`;
        update(stopRequested ? "Lote detenido. " + result : result, false, failed);
    } catch (error) {
        update(error.message, false, failed);
    }
}

browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id) return;
    if (message.type === "status") return Promise.resolve(status);
    if (message.type === "stop") stopRequested = true;
    if (message.type === "pair" && !status.running) {
        return api(message.token, "ping").then(async ({ version }) => {
            if (version !== 2) throw new Error("Actualiza también el complemento ZFiler en Zotero.");
            await browser.storage.local.set({ token: message.token });
            update("Zen vinculado con Zotero.", false);
            return status;
        });
    }
    if (message.type === "collections") {
        return api(message.token, "ping").then(({ version }) => {
            if (version !== 2) throw new Error("Actualiza también el complemento ZFiler en Zotero.");
            return api(message.token, "collections");
        });
    }
    if (message.type === "start" && !status.running && Number.isInteger(message.tab?.windowId)
        && message.collection) {
        stopRequested = false;
        update("Consultando la colección en Zotero…", true);
        void run(message.token, message.tab, message.test, message.collection);
    }
    return Promise.resolve(status);
});
