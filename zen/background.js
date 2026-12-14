const ENDPOINT = "http://127.0.0.1:23119/completar-pdf/v1";
const PUBLISHER_ACCESS = { origins: ["https://*/*"] };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let status = { running: false, message: "", failures: [] };
let stopRequested = false;
let pairingInProgress = false;
let pendingRun;
let assistance;
let assistanceCount = 0;
let downloadTrail;
const excludedPublishers = new Set();
const exceptionsReady = browser.storage.local.get("publisherExceptions").then(({ publisherExceptions = [] }) => {
    for (const host of publisherExceptions) excludedPublishers.add(host);
});

class ArticleError extends Error {}
class InteractionRequired extends ArticleError {}
class ExcludedPublisher extends ArticleError {}

async function request(path, headers, body, timeout) {
    let response;
    try {
        response = await fetch(ENDPOINT + path, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Zotero-Allowed-Request": "1",
                ...headers,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeout),
            redirect: "error",
        });
    } catch (error) {
        if (error.name === "TimeoutError" && path === "/pair") {
            throw new Error("La solicitud de vinculación caducó. Pulsa Vincular de nuevo.");
        }
        throw new Error("Zen no pudo conectar con Zotero. Comprueba que Zotero esté abierto.");
    }
    if (response.status === 404 && path === "/pair") {
        throw new Error("Instala o actualiza ZFiler en Zotero para vincular sin código.");
    }
    if (response.status === 404) throw new Error("Instala o activa el complemento ZFiler en Zotero.");
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
        const error = new Error(data?.error || "Zotero no pudo atender la solicitud.");
        error.status = response.status;
        throw error;
    }
    return data;
}

function api(token, action, params = {}) {
    return request("", { "Authorization": "Bearer " + token }, { action, ...params },
        action === "queue" ? 60000 : 25000);
}

async function pair() {
    if (pairingInProgress || status.running || pendingRun) return;
    pairingInProgress = true;
    update("Confirma el vínculo en Zotero.", false);
    try {
        let { pendingPairingToken } = await browser.storage.local.get("pendingPairingToken");
        const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
        if (!pendingPairingToken) {
            pendingPairingToken = hex(crypto.getRandomValues(new Uint8Array(24)));
            // Reuse the same key if Zotero approves but the response is interrupted.
            await browser.storage.local.set({ pendingPairingToken });
        }
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pendingPairingToken));
        const { version } = await request("/pair", {}, { fingerprint: hex(new Uint8Array(digest)) }, 125000);
        if (version !== 2) throw new Error("Actualiza también el complemento ZFiler en Zotero.");
        await browser.storage.local.set({ token: pendingPairingToken });
        await browser.storage.local.remove("pendingPairingToken");
        update("Zen vinculado con Zotero.", false);
    } catch (error) {
        update(error.message, false);
    } finally {
        pairingInProgress = false;
    }
}

async function getCollections(token) {
    try {
        const { version } = await api(token, "ping");
        if (version !== 2) throw new Error("Actualiza también el complemento ZFiler en Zotero.");
        return await api(token, "collections");
    } catch (error) {
        if (error.status === 401 && (await browser.storage.local.get("token")).token === token) {
            await browser.storage.local.remove("token");
        }
        throw error;
    }
}

function update(message, running, failures = []) {
    status = { message, running, failures: [...failures] };
    browser.browserAction.setBadgeText({ text: assistance || pendingRun ? "!" : running ? "…" : "" }).catch(() => {});
}

async function inspectTab(tab) {
    try {
        const [injection] = await browser.scripting.executeScript({
            target: { tabId: tab.id }, func: inspectPublisherPage,
        });
        return injection?.result;
    } catch {
        // The built-in PDF viewer is one example of a page that cannot be inspected.
        return undefined;
    }
}

async function findCandidates(tabId, paper, viewer = false, knownPDFs) {
    const deadline = Date.now() + (viewer ? 12000 : 30000);
    let currentURL;
    let since;
    while (!stopRequested && Date.now() < deadline) {
        const tab = await browser.tabs.get(tabId);
        const url = publicHTTPS(tab.url);
        const host = url && new URL(url).hostname;
        if (excludedPublishers.has(host)) throw new ExcludedPublisher("Editorial omitida: " + host);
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

        const page = await inspectTab(tab);
        if (page?.interaction) throw new InteractionRequired(page.interaction);
        const wiley = wileyPublication(url);
        const declared = page?.declaredDOIs || [];
        if (paper.doi && ((declared.length && !declared.includes(paper.doi)) || (wiley && wiley.doi !== paper.doi))) {
            throw new ArticleError("El DOI de la página no coincide con la referencia de Zotero.");
        }
        if (knownPDFs && !declared.includes(paper.doi) && wiley?.doi !== paper.doi &&
            url !== publicHTTPS(paper.url) && !knownPDFs.has(url)) {
            throw new InteractionRequired("Comprueba que la pestaña muestre el artículo correcto y pulsa Continuar.");
        }

        const candidates = new Set((page?.candidates || []).map(candidate => publicHTTPS(candidate)).filter(Boolean));
        const legacyIEEE = ieeePDF(url);
        if (legacyIEEE && !viewer) candidates.add(legacyIEEE);
        if (page?.pdfDocument || (!page && Date.now() - since >= 2000)) candidates.add(url);
        if (downloadTrail?.tabs.has(tabId) && (declared.includes(paper.doi) ||
            (paper.doi && wiley?.doi === paper.doi) || url === publicHTTPS(paper.url) ||
            downloadTrail.links.has(url))) {
            for (const candidate of candidates) downloadTrail.links.add(candidate);
        }
        if (candidates.size) return { tab, url, candidates: [...candidates].slice(0, 5) };
        if (Date.now() - since >= 4500) break;
        await sleep(400);
    }
    if (stopRequested) throw new Error("Lote detenido.");
    if (currentURL === undefined) throw new InteractionRequired("La página tardó demasiado en cargar.");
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
                await browser.downloads.removeFile(id).then(() => browser.downloads.erase({ id })).catch(() => {});
            } else if (download?.state === "in_progress") {
                await browser.downloads.cancel(id).then(() => browser.downloads.erase({ id })).catch(() => {});
            } else if (download?.state === "interrupted") {
                await browser.downloads.erase({ id }).catch(() => {});
            }
        }
    }
}

async function articleEvidence(tab, paper, knownPDFs) {
    const url = publicHTTPS(tab.url);
    if (!url || tab.status !== "complete" || excludedPublishers.has(new URL(url).hostname)) return;
    const page = await inspectTab(tab);
    const knownDOIs = page?.declaredDOIs || [];
    const wiley = wileyPublication(url);
    if (paper.doi && ((knownDOIs.length && !knownDOIs.includes(paper.doi)) || (wiley && wiley.doi !== paper.doi))) return;
    const wileyViewer = Boolean(paper.doi && wiley?.doi === paper.doi &&
        ["epdf", "pdf", "pdfdirect"].includes(wiley.format) && !page?.interaction);
    const articleMatches = knownDOIs.includes(paper.doi) || (paper.doi && wiley?.doi === paper.doi) || publicHTTPS(paper.url) === url;
    const candidates = new Set();
    const linkedViewer = knownPDFs.has(url);
    if ((articleMatches || linkedViewer) && !page?.interaction) {
        for (const candidate of page?.candidates || []) {
            const pdfURL = publicHTTPS(candidate);
            if (pdfURL) candidates.add(pdfURL);
        }
        const ieee = ieeePDF(url);
        if (ieee) candidates.add(ieee);
        if (page?.pdfDocument || (!page && (new URL(url).pathname.toLowerCase().endsWith(".pdf") ||
            (wileyViewer && wiley.format !== "epdf")))) {
            candidates.add(url);
        }
    }
    if (!page?.interaction && linkedViewer && !candidates.size) candidates.add(url);
    for (const candidate of candidates) knownPDFs.add(candidate);
    return { url, page, candidates, wileyViewer, verifiedPage: articleMatches || linkedViewer };
}

async function recentManualDownloads(tab, since) {
    const downloads = await browser.downloads.search({
        startedAfter: new Date(since).toISOString(),
        orderBy: ["-startTime"],
        limit: 50,
    });
    return downloads.filter(download =>
        Boolean(download.incognito) === Boolean(tab.incognito) &&
        (!download.cookieStoreId || download.cookieStoreId === tab.cookieStoreId) &&
        !download.byExtensionId && (!download.danger || download.danger === "safe") &&
        /\.pdf$/i.test(download.filename || "") &&
        (!download.mime || !download.mime.toLowerCase().startsWith("text/")) &&
        (download.state === "in_progress" || (download.state === "complete" && download.exists)));
}

function findManualDownload(downloads, paper, { url, page, candidates, wileyViewer }) {
    const matches = downloads.filter(download => {
        const source = publicHTTPS(download.url);
        if (source && excludedPublishers.has(new URL(source).hostname)) return false;
        const referrer = publicHTTPS(download.referrer);
        const viewerMatch = url === source && page?.pdfDocument && referrer && referrer === publicHTTPS(paper.url);
        const viewerBlob = download.url?.startsWith("blob:") && url === referrer && candidates.has(referrer);
        const wiley = wileyPublication(source);
        const wileyMatch = wileyViewer && wiley?.doi === paper.doi && ["pdf", "pdfdirect"].includes(wiley.format);
        const wileyBlob = wileyViewer && referrer === url && download.url?.startsWith("blob:" + new URL(url).origin + "/");
        const verifiedRedirect = downloadTrail?.links.has(source);
        return candidates.has(source) || verifiedRedirect || viewerMatch || viewerBlob || wileyMatch || wileyBlob;
    });
    if (new Set(matches.map(download => publicHTTPS(download.url) || download.url)).size === 1) return matches[0];
}

function viewerDownload(downloads, { url, page, candidates, wileyViewer, verifiedPage }) {
    const viewer = page?.pdfDocument || wileyViewer || candidates.has(url);
    const origin = new URL(url).origin;
    const matches = downloads.filter(download => {
        const source = publicHTTPS(download.url);
        if (download.state !== "complete" || (source && excludedPublishers.has(new URL(source).hostname))) return false;
        return downloadTrail?.observedPDFs.has(source) || (verifiedPage && url === publicHTTPS(download.referrer)) ||
            (viewer && (download.url?.startsWith("blob:resource://pdf.js/") || download.url?.startsWith("blob:" + origin + "/")));
    });
    if (matches.length === 1) return matches[0];
}

async function attachManualDownload(tabId, token, paper, collection, since, knownPDFs, confirmedId) {
    const tab = await browser.tabs.get(tabId);
    const evidence = await articleEvidence(tab, paper, knownPDFs);
    if (!evidence || stopRequested) return;
    if (!evidence.verifiedPage && !evidence.candidates.size && !evidence.page?.pdfDocument && !evidence.wileyViewer &&
        !downloadTrail?.links.size && !downloadTrail?.observedPDFs.size) return;
    const downloads = await recentManualDownloads(tab, since);
    let download = confirmedId === undefined ? findManualDownload(downloads, paper, evidence) : viewerDownload(downloads, evidence);
    if (confirmedId !== undefined && download?.id !== confirmedId) {
        throw new InteractionRequired("Ya no se puede comprobar la descarga seleccionada.");
    }
    if (!download || stopRequested) return;

    const { manualDownloads } = await api(token, "ping");
    if (!manualDownloads) throw new InteractionRequired("Actualiza ZFiler en Zotero para reutilizar la descarga de Zen.");
    const deadline = Date.now() + 65000;
    while (!stopRequested && download?.state === "in_progress" && Date.now() < deadline) {
        await sleep(450);
        [download] = await browser.downloads.search({ id: download.id });
    }
    if (stopRequested) return;
    if (download?.state !== "complete" || !download.exists || (download.danger && download.danger !== "safe")) {
        throw new InteractionRequired("La descarga manual aún no está lista. Espera a que termine y vuelve a pulsar Continuar.");
    }

    const result = await api(token, "attach-manual", {
        collection, key: paper.key, doi: paper.doi, url: paper.url, file: download.filename,
    });
    if (result.state === "not-pdf") {
        throw new InteractionRequired("Para reutilizar el PDF, vuelve a descargarlo directamente en la carpeta Descargas del sistema.");
    }
    return result.state;
}

async function processPaper(tabId, token, paper, collection, source, resume, knownPDFs) {
    let lastError;
    const visited = new Set();
    const entries = resume ? [source] : new Set([source, publicHTTPS(paper.url)].filter(Boolean));
    for (const entry of entries) {
        if (entry !== source) await browser.tabs.update(tabId, { url: entry });
        try {
            const page = await findCandidates(tabId, paper, false, knownPDFs);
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
            for (let index = 0; index < Math.min(viewers.length, 3); index++) {
                const viewer = viewers[index];
                if (stopRequested) throw new Error("Lote detenido.");
                try {
                    await browser.tabs.update(tabId, { url: viewer });
                    const embedded = await findCandidates(tabId, paper, true, knownPDFs);
                    for (const url of embedded.candidates) {
                        if (visited.has(url)) continue;
                        visited.add(url);
                        try {
                            return await downloadAndAttach(embedded.tab, token, paper, collection, url, embedded.url);
                        } catch (error) {
                            if (!(error instanceof ArticleError)) throw error;
                            lastError = error;
                            if (error.viewer && url !== embedded.url) viewers.push(url);
                        }
                    }
                } catch (error) {
                    if (!(error instanceof ArticleError) || error instanceof InteractionRequired || error instanceof ExcludedPublisher) throw error;
                    lastError = error;
                }
            }
        } catch (error) {
            if (!(error instanceof ArticleError) || error instanceof InteractionRequired || error instanceof ExcludedPublisher) throw error;
            lastError = error;
        }
    }
    throw lastError || new ArticleError("La editorial no entregó un PDF para esta referencia.");
}

async function focusAssistance(request) {
    const tab = await browser.tabs.get(request.tabId);
    if (assistance !== request) return;
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
}

function finishAssistance(action, tabId = assistance?.tabId) {
    if (!assistance) return;
    const request = assistance;
    assistance = undefined;
    clearTimeout(request.check);
    // The user can resume before the notification API has finished creating the alert.
    void request.notification.then(id => id && browser.notifications.clear(id)).catch(() => {});
    request.resolve({ action, tabId, confirmedId: action === "use-download" ? request.unverified?.id : undefined });
}

async function watchArticle(request, paper, since, seen, knownPDFs) {
    try {
        const trail = downloadTrail;
        const downloads = await recentManualDownloads(trail, since);
        let nextPage;
        let unverified;
        for (const id of [...trail.tabs].reverse()) {
            const tab = await browser.tabs.get(id).catch(() => null);
            if (!tab || tab.cookieStoreId !== trail.cookieStoreId || Boolean(tab.incognito) !== Boolean(trail.incognito)) continue;
            const evidence = await articleEvidence(tab, paper, knownPDFs);
            if (assistance !== request) return;
            if (!evidence) continue;
            const download = findManualDownload(downloads, paper, evidence);
            const key = download?.state === "complete" && "download:" + download.id;
            if (key && !seen.has(key)) {
                seen.add(key);
                finishAssistance("automatic", id);
                return;
            }
            if (download) continue;
            const file = viewerDownload(downloads, evidence);
            if (file) unverified = { file, id };
            const pageKey = evidence.candidates.size &&
                JSON.stringify([evidence.url, [...evidence.candidates].sort()]);
            if (!nextPage && pageKey && !seen.has(pageKey)) nextPage = { id, pageKey };
        }
        if (assistance !== request) return;
        request.unverified = unverified?.file;
        request.unverifiedTabId = unverified?.id;
        if (!unverified && nextPage) {
            seen.add(nextPage.pageKey);
            finishAssistance("automatic", nextPage.id);
            return;
        }
    } catch {
        // A transient navigation or download-history error leaves manual controls available.
    }
    if (assistance === request) {
        request.check = setTimeout(() => void request.refresh(), 2000);
    }
}

function waitForAssistance(tab, message, failures, paper, since, seen, knownPDFs) {
    return new Promise(resolve => {
        const url = publicHTTPS(tab.url);
        const host = url && new URL(url).hostname;
        const request = { tabId: tab.id, host: host === "doi.org" ? null : host, resolve };
        assistance = request;
        update("Lote en espera · " + message, true, failures);
        request.notificationId = "zfiler-wait-" + ++assistanceCount;
        request.notification = browser.notifications.create(request.notificationId, {
            type: "basic",
            iconUrl: browser.runtime.getURL("icon.svg"),
            title: "ZFiler · Lote en espera",
            message: "Un artículo requiere tu intervención. Abre la pestaña para continuar.",
        }).catch(() => null);
        request.refresh = () => {
            clearTimeout(request.check);
            return request.scan ??= watchArticle(request, paper, since, seen, knownPDFs)
                .finally(() => { request.scan = undefined; });
        };
        request.check = setTimeout(() => void request.refresh(), 2000);
        void focusAssistance(request).catch(async () => {
            // A window manager can refuse focus without closing the article.
            if (!await browser.tabs.get(tab.id).catch(() => null) && assistance === request) {
                finishAssistance("closed");
            }
        });
    });
}

async function processWithAssistance(tabId, token, paper, collection, url, progress, failures) {
    let resume = false;
    let requireIdentity = false;
    let confirmedId;
    const manualSince = Date.now();
    const seen = new Set();
    const knownPDFs = downloadTrail.links;
    while (!stopRequested) {
        try {
            if (resume) {
                const manual = await attachManualDownload(tabId, token, paper, collection, manualSince, knownPDFs, confirmedId);
                confirmedId = undefined;
                if (manual) return { state: manual };
                if (stopRequested) return { preserve: true };
                update(`${progress} · Buscando PDF…`, true, failures);
            }
            const state = await processPaper(tabId, token, paper, collection, url, resume, requireIdentity ? knownPDFs : undefined);
            return { state };
        } catch (error) {
            if (stopRequested) return { preserve: resume };
            const tab = await browser.tabs.get(tabId).catch(() => null);
            if (stopRequested) return { preserve: resume };
            if (!tab) return { preserve: true, error: "Se cerró la pestaña del artículo." };
            if (!(error instanceof ArticleError)) throw error;
            if (error instanceof ExcludedPublisher) return { error: error.message };
            const evidence = await articleEvidence(tab, paper, knownPDFs).catch(() => null);
            if (evidence?.candidates.size) seen.add(JSON.stringify([evidence.url, [...evidence.candidates].sort()]));
            if (stopRequested) return { preserve: resume };
            const decision = await waitForAssistance(tab,
                `${progress} · ${error.message}`, failures, paper, manualSince, seen, knownPDFs);
            const { action } = decision;
            if (action === "closed") return { preserve: true, error: "Se cerró la pestaña del artículo." };
            if (action === "skip") return { preserve: true, error: "Artículo omitido. " + error.message };
            if (action === "exclude") return { preserve: true, error: "Editorial marcada como excepción." };
            if (action === "stop" || stopRequested) return { preserve: true };
            resume = true;
            tabId = decision.tabId;
            requireIdentity = true;
            confirmedId = decision.confirmedId;
            update(`${progress} · Comprobando las descargas de este artículo…`, true, failures);
        }
    }
    return { preserve: resume };
}

async function run(token, origin, test, collection) {
    let added = 0;
    let failed = [];
    let already = 0;
    try {
        await exceptionsReady;
        const { complete, pending, collection: name } = await api(token, "queue", { collection });
        if (stopRequested) throw new Error("Lote detenido.");
        if (!pending.length) return update(`${name} no tiene PDF pendientes entre las referencias con enlace. ${complete} ya guardados.`, false);
        const queue = test ? pending.slice(0, 1) : pending;
        for (const [index, paper] of queue.entries()) {
            if (stopRequested) break;
            const progress = `${index + 1} de ${queue.length} · ${paper.title}`;
            update(`${progress} · Buscando PDF…`, true, failed);
            let tab;
            let preserve = false;
            const url = paper.doi ? doiURL(paper.doi) : publicHTTPS(paper.url);
            try {
                if (!url) throw new ArticleError("Esta referencia no tiene un enlace HTTPS válido.");
                const host = new URL(url).hostname;
                if (excludedPublishers.has(host)) throw new ExcludedPublisher("Editorial omitida: " + host);
                const props = { url, active: false, windowId: origin.windowId };
                if (origin.cookieStoreId) props.cookieStoreId = origin.cookieStoreId;
                tab = await browser.tabs.create(props);
                downloadTrail = {
                    tabs: new Set([tab.id]), links: new Set(), observedPDFs: new Set(),
                    cookieStoreId: tab.cookieStoreId, incognito: tab.incognito,
                };
                const { state, error, preserve: keepTab } = await processWithAssistance(
                    tab.id, token, paper, collection, url, progress, failed);
                preserve = Boolean(keepTab);
                if (error) failed.push({ title: paper.title, url, error });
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
                downloadTrail = undefined;
                if (tab && !preserve) await browser.tabs.remove(tab.id).catch(() => {});
            }
        }

        const result = `${added} adjuntados · ${complete + already} ya guardados · ${failed.length} pendientes de los intentados`;
        update(stopRequested ? "Lote detenido. " + result : result, false, failed);
    } catch (error) {
        update(error.message, false, failed);
    }
}

function startRun({ token, tab, test, collection }) {
    pendingRun = undefined;
    stopRequested = false;
    update("Consultando la colección en Zotero…", true);
    void run(token, tab, test, collection);
}

async function prepareRun(message) {
    if (status.running || pendingRun || pairingInProgress) return;
    if (!Number.isInteger(message.tab?.windowId) || !message.collection || !message.token) {
        update("Abre ZFiler desde una pestaña de Zen y selecciona una colección vinculada.", false);
        return;
    }

    pendingRun = message;
    try {
        if (await browser.permissions.contains(PUBLISHER_ACCESS)) {
            startRun(message);
            return;
        }

        update("Pendiente de autorización. Abre la pestaña ZFiler para continuar.", false);
        const tab = await browser.tabs.create({
            url: browser.runtime.getURL("access.html"),
            windowId: message.tab.windowId,
        });
        pendingRun.accessTabId = tab.id;
    } catch (error) {
        pendingRun = undefined;
        update("No se pudo iniciar el lote. " + error.message, false);
    }
}

async function finishAccess(message, sender) {
    const request = pendingRun;
    if (!request || request.accessTabId !== sender.tab?.id) return;

    try {
        if (message.allowed && await browser.permissions.contains(PUBLISHER_ACCESS)) {
            if (pendingRun === request) startRun(request);
        } else {
            pendingRun = undefined;
            update(message.error || "Acceso a las editoriales no autorizado. Puedes volver a iniciar el lote.", false);
        }
    } catch (error) {
        if (pendingRun === request) {
            pendingRun = undefined;
            update("No se pudo comprobar el permiso. " + error.message, false);
        }
    }

    await browser.tabs.remove(request.accessTabId).catch(() => {});
}

async function editPublisherException(exclude, host) {
    await exceptionsReady;
    const request = assistance;
    if (exclude ? !request?.host : status.running || !excludedPublishers.has(host)) return;
    const next = new Set(excludedPublishers);
    if (exclude) next.add(request.host);
    else next.delete(host);
    await browser.storage.local.set({ publisherExceptions: [...next] });
    excludedPublishers.clear();
    for (const entry of next) excludedPublishers.add(entry);
    if (exclude && assistance === request) finishAssistance("exclude");
}

browser.notifications.onClicked.addListener(id => {
    if (assistance?.notificationId === id) void focusAssistance(assistance).catch(() => {});
});

browser.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
    if (downloadTrail?.tabs.has(sourceTabId) && downloadTrail.tabs.size < 8) downloadTrail.tabs.add(tabId);
});

const publisherRequests = { urls: ["https://*/*"] };
browser.webRequest.onBeforeRedirect.addListener(({ tabId, url, redirectUrl }) => {
    if (!downloadTrail?.tabs.has(tabId) || !downloadTrail.links.has(publicHTTPS(url))) return;
    const target = publicHTTPS(redirectUrl);
    if (target && downloadTrail.links.size < 64) downloadTrail.links.add(target);
}, publisherRequests);

browser.webRequest.onHeadersReceived.addListener(({ tabId, url, statusCode, responseHeaders }) => {
    if (!downloadTrail?.tabs.has(tabId) || statusCode < 200 || statusCode >= 300 || downloadTrail.observedPDFs.size >= 64) return;
    const target = publicHTTPS(url);
    const pdf = responseHeaders?.some(({ name, value }) =>
        name.toLowerCase() === "content-type" && /^application\/pdf\s*(?:;|$)/i.test(value || ""));
    if (target && pdf) downloadTrail.observedPDFs.add(target);
}, publisherRequests, ["responseHeaders"]);

browser.tabs.onRemoved.addListener(tabId => {
    downloadTrail?.tabs.delete(tabId);
    if (tabId === assistance?.tabId) {
        const [fallback] = downloadTrail?.tabs || [];
        if (fallback !== undefined) assistance.tabId = fallback;
        else finishAssistance("closed");
    }
    if (tabId !== pendingRun?.accessTabId) return;
    pendingRun = undefined;
    update("Se cerró la pestaña de autorización. El lote no se inició.", false);
});

browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id) return;
    if (message.type === "status") return exceptionsReady.then(() => ({
        ...status, pairingInProgress, waitingForAccess: Boolean(pendingRun), awaitingInteraction: Boolean(assistance),
        pausedPublisher: assistance?.host, publisherExceptions: [...excludedPublishers].sort(),
        viewerDownloadLabel: assistance?.unverified?.filename.split(/[\\/]/).pop(),
    }));
    if (message.type === "stop") {
        stopRequested = true;
        finishAssistance("stop");
    }
    if (message.type === "assistance-focus" && assistance) return focusAssistance(assistance);
    if (message.type === "assistance-continue" && assistance) {
        const request = assistance;
        return request.refresh().then(() => {
            if (assistance === request && !request.unverified) finishAssistance("continue");
            return status;
        });
    }
    if (message.type === "assistance-use-download" && assistance?.unverified) {
        finishAssistance("use-download", assistance.unverifiedTabId);
    }
    if (message.type === "assistance-skip") finishAssistance("skip");
    if (message.type === "assistance-exclude") return editPublisherException(true);
    if (message.type === "remove-publisher-exception") return editPublisherException(false, message.host);
    if (message.type === "pair") return pair();
    if (message.type === "collections") return getCollections(message.token);
    if (message.type === "start") return prepareRun(message);
    if (message.type === "publisher-access-result") return finishAccess(message, sender);
    return Promise.resolve(status);
});
