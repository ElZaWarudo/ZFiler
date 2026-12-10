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
    if (response.status === 404) throw new Error("Instala o activa el complemento Completar PDF en Zotero.");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
}

function update(message, running, failures = []) {
    status = { message, running, failures: [...failures] };
    browser.browserAction.setBadgeText({ text: running ? "…" : "" }).catch(() => {});
}

function ieeeDocument(url) {
    if (!url) return null;
    const page = new URL(url);
    const host = /(^|\.)ieeexplore\.ieee\.org$|(^|\.)ieeexplore[.-]ieee[.-]org[.-]/i;
    return page.protocol === "https:" && host.test(page.hostname)
        ? page.pathname.match(/^\/document\/(\d+)(?:\/|$)/)?.[1]
        : null;
}

async function waitForPaper(tabId) {
    const deadline = Date.now() + 30000;
    let stable;
    let since;
    while (!stopRequested && Date.now() < deadline) {
        const tab = await browser.tabs.get(tabId);
        if (tab.status === "complete" && ieeeDocument(tab.url)) {
            if (stable !== tab.url) {
                stable = tab.url;
                since = Date.now();
            } else if (Date.now() - since >= 2000) {
                return tab;
            }
        } else {
            stable = undefined;
        }
        await sleep(400);
    }
    if (stopRequested) throw new Error("Lote detenido.");
    throw new ArticleError("El DOI no llegó a un artículo de IEEE Xplore. Comprueba el acceso de la universidad.");
}

async function downloadAndAttach(tab, token, paper) {
    const page = new URL(tab.url);
    const number = ieeeDocument(page.href);
    const url = new URL("/stampPDF/getPDF.jsp", page.origin);
    url.search = new URLSearchParams({ tp: "", arnumber: number, ref: "" });
    const options = {
        url: url.href,
        filename: `completar-pdf-zotero/ieee-${number}-${crypto.randomUUID()}.pdf`,
        saveAs: false,
        conflictAction: "uniquify",
        headers: [{ name: "Referer", value: page.href }],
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
                    throw new ArticleError("IEEE devolvió una página HTML. Comprueba el botón PDF del artículo.");
                }
                // A failed RPC may still be copying the file in Zotero.
                canRemove = false;
                const result = await api(token, "attach", { key: paper.key, doi: paper.doi, file: download.filename });
                canRemove = true;
                if (result.state === "not-pdf") throw new ArticleError("La descarga de IEEE no era un PDF.");
                return result.state;
            }
            await sleep(450);
        }
        if (stopRequested) throw new Error("Lote detenido.");
        throw new ArticleError("IEEE tardó demasiado en entregar el PDF.");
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

async function run(token, origin, test) {
    let added = 0;
    let failed = [];
    let already = 0;
    try {
        const { complete, pending } = await api(token, "queue");
        if (stopRequested) throw new Error("Lote detenido.");
        if (!pending.length) return update(`phd no tiene PDF de IEEE pendientes. ${complete} ya guardados.`, false);
        const queue = test ? pending.slice(0, 1) : pending;
        for (const [index, paper] of queue.entries()) {
            if (stopRequested) break;
            update(`${index + 1} de ${queue.length} · ${paper.title}`, true, failed);
            let tab;
            let preserve = false;
            try {
                const url = "https://doi.org/" + paper.doi.split("/").map(encodeURIComponent).join("/");
                const props = { url, active: false, windowId: origin.windowId };
                if (origin.cookieStoreId) props.cookieStoreId = origin.cookieStoreId;
                tab = await browser.tabs.create(props);
                const loaded = await waitForPaper(tab.id);
                const state = await downloadAndAttach(loaded, token, paper);
                if (state === "attached") added++;
                if (state === "existing") already++;
            } catch (error) {
                if (stopRequested) break;
                failed.push({ title: paper.title, doi: paper.doi, error: error.message });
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
        return api(message.token, "ping").then(async () => {
            await browser.storage.local.set({ token: message.token });
            update("Zen vinculado con Zotero.", false);
            return status;
        });
    }
    if (message.type === "start" && !status.running && Number.isInteger(message.tab?.windowId)) {
        stopRequested = false;
        update("Consultando phd en Zotero…", true);
        void run(message.token, message.tab, message.test);
    }
    return Promise.resolve(status);
});
