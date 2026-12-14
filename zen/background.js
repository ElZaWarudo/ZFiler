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
class ManualDownloadRequired extends ArticleError {}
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
    let text = running ? "…" : "";
    if (assistance || pendingRun) text = "!";
    if (assistance && assistance.mode !== "access") text = "PDF";
    browser.browserAction.setBadgeText({ text }).catch(() => {});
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

function isPDFViewer(tab, url, page) {
    if (page?.interaction) return false;
    return Boolean(page?.pdfDocument || downloadTrail?.observedPDFs.has(url) ||
        (!page && (/\.pdf$/i.test(new URL(url).pathname) || /\.pdf$/i.test(tab.title || ""))));
}

const VIEWER_WAIT = "El PDF está abierto en Zen. Pulsa Descargar en el visor y guárdalo en Descargas.";
const MANUAL_WAIT = "Descarga el PDF manualmente en la pestaña del artículo y guárdalo en Descargas.";

async function findCandidates(tabId, paper, viewer = false, knownPDFs) {
    const deadline = Date.now() + (viewer ? 12000 : 30000);
    let currentURL;
    let since;
    while (!stopRequested && Date.now() < deadline) {
        const tab = await browser.tabs.get(tabId);
        if (downloadTrail.viewerTabId !== undefined) throw new InteractionRequired(VIEWER_WAIT);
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
        if (viewer && downloadTrail.pages.has(route(url))) throw new ManualDownloadRequired(MANUAL_WAIT);
        const wiley = wileyPublication(url);
        const declared = page?.declaredDOIs || [];
        if (paper.doi && ((declared.length && !declared.includes(paper.doi)) || (wiley && wiley.doi !== paper.doi))) {
            throw new ArticleError("El DOI de la página no coincide con la referencia de Zotero.");
        }
        if (knownPDFs && !(paper.doi && (declared.includes(paper.doi) || wiley?.doi === paper.doi)) &&
            url !== publicHTTPS(paper.url) && url !== downloadTrail.borrowedURL && !knownPDFs.has(url)) {
            throw new InteractionRequired("Comprueba que la pestaña muestre el artículo correcto y pulsa Continuar.");
        }

        const candidates = new Set((page?.candidates || []).map(candidate => publicHTTPS(candidate)).filter(Boolean));
        const legacyIEEE = ieeePDF(url);
        if (legacyIEEE && !viewer) candidates.add(legacyIEEE);
        const pdfViewer = isPDFViewer(tab, url, page);
        if (pdfViewer) candidates.add(url);
        if (downloadTrail?.tabs.has(tabId) && (declared.includes(paper.doi) ||
            (paper.doi && wiley?.doi === paper.doi) || url === publicHTTPS(paper.url) ||
            downloadTrail.links.has(url))) {
            for (const candidate of candidates) downloadTrail.links.add(candidate);
        }
        if (pdfViewer) throw new InteractionRequired(VIEWER_WAIT);
        if (candidates.size) return { tab, url, candidates: [...candidates].slice(0, 5) };
        if (Date.now() - since >= 4500) break;
        await sleep(400);
    }
    if (stopRequested) throw new Error("Lote detenido.");
    if (currentURL === undefined) throw new InteractionRequired("La página tardó demasiado en cargar.");
    throw new ManualDownloadRequired(MANUAL_WAIT);
}

async function downloadAndAttach(tab, token, paper, collection, candidate, referer) {
    if (downloadTrail.viewerTabId !== undefined) throw new InteractionRequired(VIEWER_WAIT);
    // A background download can redirect back to the article with tabId -1.
    const redirect = { url: candidate, returned: false };
    downloadTrail.redirect = redirect;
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
            if (downloadTrail.viewerTabId !== undefined && download?.state !== "complete") {
                throw new InteractionRequired(VIEWER_WAIT);
            }
            if (download?.state === "interrupted") {
                const message = "Descarga interrumpida" + (download.error ? ` (${download.error}).` : ".");
                if (/^(FILE_|USER_)/.test(download.error || "")) throw new Error(message);
                throw new ArticleError(message);
            }
            if (download?.state === "complete") {
                if (redirect.returned && !download.mime?.toLowerCase().startsWith("application/pdf")) {
                    throw new InteractionRequired(MANUAL_WAIT);
                }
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
        downloadTrail.redirect = undefined;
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
    if (!url || excludedPublishers.has(new URL(url).hostname)) return;
    const observed = downloadTrail?.observedPDFs.has(url);
    if (tab.status !== "complete" && !observed) return;
    const page = observed ? undefined : await inspectTab(tab);
    const knownDOIs = page?.declaredDOIs || [];
    const wiley = wileyPublication(url);
    if (paper.doi && ((knownDOIs.length && !knownDOIs.includes(paper.doi)) || (wiley && wiley.doi !== paper.doi))) return;
    const wileyViewer = Boolean(paper.doi && wiley?.doi === paper.doi &&
        ["epdf", "pdf", "pdfdirect"].includes(wiley.format) && !page?.interaction);
    const pdfViewer = isPDFViewer(tab, url, page);
    const articleMatches = knownDOIs.includes(paper.doi) || (paper.doi && wiley?.doi === paper.doi) || publicHTTPS(paper.url) === url;
    const candidates = new Set();
    const linkedViewer = knownPDFs.has(url);
    if ((articleMatches || linkedViewer) && !page?.interaction) {
        for (const candidate of page?.candidates || []) {
            const pdfURL = publicHTTPS(candidate);
            if (pdfURL && !isExcluded(pdfURL)) candidates.add(pdfURL);
        }
        const ieee = ieeePDF(url);
        if (ieee) candidates.add(ieee);
        if (pdfViewer || (!page && wileyViewer && wiley.format !== "epdf")) {
            candidates.add(url);
        }
    }
    for (const candidate of candidates) knownPDFs.add(candidate);
    return { url, page, candidates, pdfViewer, wileyViewer, verifiedPage: articleMatches || linkedViewer };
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
        !download.byExtensionId && !isExcluded(publicHTTPS(download.url)) && !isExcluded(publicHTTPS(download.referrer)) &&
        (!download.danger || download.danger === "safe") &&
        /\.pdf$/i.test(download.filename || "") &&
        (!download.mime || !download.mime.toLowerCase().startsWith("text/")) &&
        (download.state === "in_progress" || (download.state === "complete" && download.exists)));
}

function findManualDownload(downloads, paper, { url, pdfViewer, candidates, wileyViewer }) {
    const matches = downloads.filter(download => {
        const source = publicHTTPS(download.url);
        if (source && excludedPublishers.has(new URL(source).hostname)) return false;
        const referrer = publicHTTPS(download.referrer);
        const viewerMatch = url === source && pdfViewer && referrer && referrer === publicHTTPS(paper.url);
        const viewerBlob = download.url?.startsWith("blob:") && url === referrer && candidates.has(referrer);
        const wiley = wileyPublication(source);
        const wileyMatch = wileyViewer && wiley?.doi === paper.doi && ["pdf", "pdfdirect"].includes(wiley.format);
        const wileyBlob = wileyViewer && referrer === url && download.url?.startsWith("blob:" + new URL(url).origin + "/");
        const verifiedRedirect = downloadTrail?.links.has(source);
        return candidates.has(source) || verifiedRedirect || viewerMatch || viewerBlob || wileyMatch || wileyBlob;
    });
    if (new Set(matches.map(download => publicHTTPS(download.url) || download.url)).size === 1) return matches[0];
}

function viewerDownload(downloads, { url, pdfViewer, candidates, wileyViewer, verifiedPage }) {
    const viewer = pdfViewer || wileyViewer || candidates.has(url);
    const origin = new URL(url).origin;
    const matches = downloads.filter(download => {
        const source = publicHTTPS(download.url);
        if (download.state !== "complete" || (source && excludedPublishers.has(new URL(source).hostname))) return false;
        return (pdfViewer && source === url) || downloadTrail?.observedPDFs.has(source) ||
            (verifiedPage && url === publicHTTPS(download.referrer)) ||
            (viewer && (download.url?.startsWith("blob:resource://pdf.js/") || download.url?.startsWith("blob:" + origin + "/")));
    });
    if (matches.length === 1) return matches[0];
}

async function attachManualDownload(tabId, token, paper, collection, since, knownPDFs, confirmedId) {
    const tab = await browser.tabs.get(tabId);
    const evidence = await articleEvidence(tab, paper, knownPDFs);
    if (!evidence || stopRequested) return;
    if (!evidence.verifiedPage && !evidence.candidates.size && !evidence.pdfViewer && !evidence.wileyViewer &&
        !downloadTrail?.links.size && !downloadTrail?.observedPDFs.size) return;
    const downloads = await recentManualDownloads(tab, since);
    let download = confirmedId === undefined ? findManualDownload(downloads, paper, evidence) : viewerDownload(downloads, evidence);
    if (confirmedId !== undefined && download?.id !== confirmedId) {
        throw new InteractionRequired("Ya no se puede comprobar la descarga seleccionada.");
    }
    if (!download || stopRequested) return;

    const deadline = Date.now() + 65000;
    while (!stopRequested && download?.state === "in_progress" && Date.now() < deadline) {
        await sleep(450);
        [download] = await browser.downloads.search({ id: download.id });
    }
    if (stopRequested) return;
    if (download?.state !== "complete" || !download.exists || (download.danger && download.danger !== "safe")) {
        throw new InteractionRequired("La descarga manual aún no está lista. Espera a que termine y vuelve a pulsar Continuar.");
    }

    return attachDownloadedFile(token, paper, collection, download.filename);
}

async function attachDownloadedFile(token, paper, collection, file) {
    const { manualDownloads } = await api(token, "ping");
    if (!manualDownloads) throw new InteractionRequired("Actualiza ZFiler en Zotero para reutilizar la descarga de Zen.");
    if (stopRequested) return;
    const result = await api(token, "attach-manual", {
        collection, key: paper.key, doi: paper.doi, url: paper.url, file,
    });
    if (result.state === "not-pdf") {
        throw new InteractionRequired("Zotero solo puede reutilizar un PDF válido guardado en las últimas 24 horas directamente en Descargas.");
    }
    return result.state;
}

// Compare routes only to bound retries. Attachment identity still uses full URLs.
function route(url) {
    const { origin, pathname } = new URL(url);
    return origin + pathname.replace(/\/+$/, "");
}

async function processPaper(tabId, token, paper, collection, knownPDFs) {
    const trail = downloadTrail;
    let page = await findCandidates(tabId, paper, false, knownPDFs);
    let lastError;
    while (!stopRequested) {
        const current = route(page.url);
        if (trail.pages.has(current)) throw new ManualDownloadRequired(MANUAL_WAIT);
        trail.pages.add(current);
        let viewer;
        for (const candidate of page.candidates) {
            if (stopRequested) throw new Error("Lote detenido.");
            const key = route(candidate);
            if (trail.attempted.has(key) || candidate === page.url || isExcluded(candidate)) continue;
            trail.attempted.add(key);
            try {
                return await downloadAndAttach(page.tab, token, paper, collection, candidate, page.url);
            } catch (error) {
                if (!(error instanceof ArticleError) || error instanceof InteractionRequired) throw error;
                lastError = error;
                if (error.viewer) {
                    if (trail.pages.has(key)) throw new ManualDownloadRequired(MANUAL_WAIT);
                    viewer = candidate;
                    break;
                }
            }
        }
        // Only a tab created for this paper may visit one intermediate HTML viewer.
        if (!viewer || trail.openedViewer || tabId !== trail.ownedTabId) break;
        if (trail.viewerTabId !== undefined) throw new InteractionRequired(VIEWER_WAIT);
        const tab = await browser.tabs.get(tabId);
        if (stopRequested || publicHTTPS(tab.url) !== page.url || tab.status !== "complete") break;
        trail.openedViewer = true;
        await browser.tabs.update(tabId, { url: viewer });
        page = await findCandidates(tabId, paper, true);
    }
    throw lastError || new ManualDownloadRequired(MANUAL_WAIT);
}

async function focusAssistance(request) {
    const tab = await browser.tabs.get(request.viewerTabId ?? request.tabId);
    if (assistance !== request) return;
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
}

async function openLocalPDF(tabId) {
    if (!Number.isInteger(tabId)) return;
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab?.active || Boolean(tab.incognito) !== Boolean(downloadTrail?.incognito) ||
        tab.cookieStoreId !== downloadTrail?.cookieStoreId) return;
    try {
        const url = new URL(tab.url);
        if (url.protocol !== "file:" || url.host || /%2f|%5c/i.test(url.pathname)) return;
        const pathname = decodeURIComponent(url.pathname);
        if (!/\.pdf$/i.test(pathname) || /[\0\\]/.test(pathname)) return;
        const path = /^\/[a-z]:\//i.test(pathname) ? pathname.slice(1).replaceAll("/", "\\") : pathname;
        return { tabId, path, name: pathname.split("/").pop() };
    } catch {
        return undefined;
    }
}

async function continueAssistance(request, activeTabId) {
    const localPDF = await openLocalPDF(activeTabId);
    if (assistance !== request) return status;
    request.localPDF = localPDF;
    request.recent = undefined;
    if (localPDF) {
        clearTimeout(request.check);
        showAssistance(request, "confirm");
        return status;
    }
    await request.refresh();
    if (assistance === request && !request.unverified) {
        const downloads = await recentManualDownloads(downloadTrail, request.since).catch(() => []);
        if (assistance !== request || request.localPDF || request.unverified) return status;
        const latest = downloads.find(item => item.state === "complete");
        if (latest) {
            clearTimeout(request.check);
            request.recent = latest;
            showAssistance(request, "confirm");
            return status;
        }
        if (request.mode === "access") finishAssistance("continue");
        else update(`Lote en espera · ${request.progress} · Aún no encuentro la descarga. Abre el archivo guardado en Zen y pulsa Comprobar descarga desde esa pestaña.`, true, status.failures);
    }
    return status;
}

async function confirmAssistanceDownload(request, activeTabId, downloadId) {
    const chosen = request.recent || request.unverified;
    if (downloadId !== undefined && downloadId !== chosen?.id) {
        throw new InteractionRequired("La descarga cambió. Comprueba el nombre del archivo otra vez.");
    }
    if (request.recent) {
        const downloads = await recentManualDownloads(downloadTrail, request.since);
        if (assistance !== request || request.recent !== chosen) return status;
        if (!downloads.some(item => item.id === chosen.id && item.filename === chosen.filename && item.state === "complete")) {
            throw new InteractionRequired("La descarga ya no está disponible. Pulsa Comprobar descarga.");
        }
        finishAssistance("use-local-pdf");
        return status;
    }
    if (!request.localPDF) {
        if (request.unverified) finishAssistance("use-download", request.unverifiedTabId);
        return status;
    }
    const selected = request.localPDF;
    const current = await openLocalPDF(activeTabId);
    if (assistance === request && request.localPDF === selected) {
        if (selected.tabId !== current?.tabId || selected.path !== current.path) {
            throw new InteractionRequired("Vuelve a abrir el PDF correcto y pulsa Continuar.");
        }
        finishAssistance("use-local-pdf");
    }
    return status;
}

function clearAlert(request) {
    // The user can resume while the previous notification is still being created.
    void request.notification?.then(id => id && browser.notifications.clear(id)).catch(() => {});
}

function showAssistance(request, mode) {
    if (assistance !== request || request.mode === mode) return;
    clearAlert(request);
    request.mode = mode;
    const instructions = {
        access: request.reason,
        manual: MANUAL_WAIT,
        viewer: VIEWER_WAIT,
        confirm: "Comprueba el nombre del archivo en ZFiler y pulsa Adjuntar si corresponde al artículo.",
    };
    const title = mode === "access" ? "Lote en espera" : mode === "confirm" ? "Confirma el PDF" : "Descarga el PDF";
    const detail = request.fileError || instructions[mode];
    update(`Lote en espera · ${request.progress} · ${detail}`, true, status.failures);
    request.notificationId = "zfiler-wait-" + ++assistanceCount;
    request.notification = browser.notifications.create(request.notificationId, {
        type: "basic",
        iconUrl: browser.runtime.getURL("icon.svg"),
        title: "ZFiler · " + title,
        message: mode === "access" ? "Abre la pestaña del artículo para completar el acceso." : detail,
    }).catch(() => null);
}

function finishAssistance(action, tabId = assistance?.tabId) {
    if (!assistance) return;
    const request = assistance;
    assistance = undefined;
    clearTimeout(request.check);
    clearAlert(request);
    request.resolve({
        action, tabId,
        confirmedId: action === "use-download" ? request.unverified?.id : undefined,
        confirmedFile: action === "use-local-pdf" ? (request.localPDF?.path || request.recent.filename) : undefined,
    });
}

async function watchArticle(request, paper, since, seen, knownPDFs) {
    try {
        const trail = downloadTrail;
        const downloads = await recentManualDownloads(trail, since).catch(() => []);
        let nextPage;
        let unverified;
        let viewerTabId;
        for (const id of [...trail.tabs].reverse()) {
            const tab = await browser.tabs.get(id).catch(() => null);
            if (!tab || tab.cookieStoreId !== trail.cookieStoreId || Boolean(tab.incognito) !== Boolean(trail.incognito)) continue;
            const evidence = await articleEvidence(tab, paper, knownPDFs);
            if (assistance !== request || request.localPDF || request.recent) return;
            if (!evidence) continue;
            if (evidence.pdfViewer) viewerTabId ??= id;
            const download = findManualDownload(downloads, paper, evidence);
            const key = download?.state === "complete" && "download:" + download.id;
            if (key && !seen.has(key)) {
                seen.add(key);
                finishAssistance("download-ready", id);
                return;
            }
            if (download) continue;
            const file = viewerDownload(downloads, evidence);
            if (file) unverified = { file, id };
            const pageKey = evidence.candidates.size &&
                JSON.stringify([evidence.url, [...evidence.candidates].sort()]);
            if (!nextPage && pageKey && !seen.has(pageKey)) nextPage = { id, pageKey };
        }
        if (assistance !== request || request.localPDF || request.recent) return;
        request.unverified = unverified?.file;
        request.unverifiedTabId = unverified?.id;
        trail.viewerTabId = request.viewerTabId = viewerTabId;
        if (viewerTabId !== undefined) request.manual = true;
        if (unverified) showAssistance(request, "confirm");
        else if (viewerTabId !== undefined) showAssistance(request, "viewer");
        else if (request.manual) showAssistance(request, "manual");
        else if (nextPage) {
            seen.add(nextPage.pageKey);
            finishAssistance("automatic", nextPage.id);
            return;
        } else showAssistance(request, "access");
    } catch {
        // A transient navigation or download-history error leaves manual controls available.
    }
    if (assistance === request) {
        request.check = setTimeout(() => void request.refresh(), 2000);
    }
}

function waitForAssistance(tab, progress, reason, paper, since, seen, knownPDFs, manual, fileError) {
    return new Promise(resolve => {
        const url = publicHTTPS(tab.url);
        const host = url && new URL(url).hostname;
        const viewerTabId = downloadTrail.viewerTabId;
        const request = {
            tabId: tab.id, host: url && !isResolver(url) ? host : null, resolve, progress, reason, since,
            viewerTabId, manual: manual || viewerTabId !== undefined, fileError,
        };
        assistance = request;
        showAssistance(request, viewerTabId !== undefined ? "viewer" : manual ? "manual" : "access");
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

async function processWithAssistance(tabId, token, paper, collection, progress, failures) {
    let resume = false;
    let requireIdentity = downloadTrail.ownedTabId === undefined;
    let confirmedId;
    let confirmedFile;
    let downloadReady = false;
    let autoRetried = false;
    const manualSince = Date.now();
    const seen = new Set();
    const knownPDFs = downloadTrail.links;
    while (!stopRequested) {
        let checkingFile = false;
        try {
            if (resume) {
                const file = confirmedFile;
                confirmedFile = undefined;
                const id = confirmedId;
                confirmedId = undefined;
                checkingFile = Boolean(file || downloadReady || id !== undefined);
                const manual = file ? await attachDownloadedFile(token, paper, collection, file) :
                    await attachManualDownload(tabId, token, paper, collection, manualSince, knownPDFs, id);
                if (manual) return { state: manual };
                if (stopRequested) return { preserve: true };
                if (checkingFile) throw new InteractionRequired("Ya no se encuentra la descarga del artículo. Comprueba el archivo en Descargas.");
                update(`${progress} · Buscando PDF…`, true, failures);
            }
            const state = await processPaper(tabId, token, paper, collection, requireIdentity ? knownPDFs : undefined);
            return { state };
        } catch (error) {
            if (stopRequested) return { preserve: resume };
            const tab = await browser.tabs.get(tabId).catch(() => null);
            if (stopRequested) return { preserve: resume };
            if (!tab) return { preserve: true, error: "Se cerró la pestaña del artículo." };
            if (!(error instanceof ArticleError)) throw error;
            if (error instanceof ExcludedPublisher) return { excluded: true };
            const evidence = await articleEvidence(tab, paper, knownPDFs).catch(() => null);
            if (evidence?.candidates.size) seen.add(JSON.stringify([evidence.url, [...evidence.candidates].sort()]));
            if (stopRequested) return { preserve: resume };
            if (evidence?.pdfViewer) downloadTrail.viewerTabId = tab.id;
            const manual = checkingFile || autoRetried || error instanceof ManualDownloadRequired ||
                (downloadTrail.attempted.size > 0 && !evidence?.page?.interaction);
            const decision = await waitForAssistance(tab, progress, error.message, paper, manualSince,
                seen, knownPDFs, manual, checkingFile ? error.message : undefined);
            const { action } = decision;
            if (action === "closed") return { preserve: true, error: "Se cerró la pestaña del artículo." };
            if (action === "skip") return { preserve: true, error: "Artículo omitido. " + error.message };
            if (action === "exclude") return { preserve: true, excluded: true };
            if (action === "stop" || stopRequested) return { preserve: true };
            resume = true;
            autoRetried ||= action === "automatic";
            downloadReady = action === "download-ready";
            tabId = decision.tabId;
            requireIdentity = true;
            confirmedId = decision.confirmedId;
            confirmedFile = decision.confirmedFile;
            update(`${progress} · Comprobando las descargas de este artículo…`, true, failures);
        }
    }
    return { preserve: resume };
}

function isExcluded(url) {
    return url && excludedPublishers.has(new URL(url).hostname);
}

function sameContext(tab, origin) {
    return tab.windowId === origin.windowId && tab.cookieStoreId === origin.cookieStoreId &&
        Boolean(tab.incognito) === Boolean(origin.incognito);
}

async function openPanel(origin, active) {
    const url = browser.runtime.getURL("popup.html");
    const tabs = await browser.tabs.query({ windowId: origin.windowId });
    const panel = tabs.find(tab => sameContext(tab, origin) && tab.url === url);
    if (panel) {
        if (active) await browser.tabs.update(panel.id, { active: true });
        return;
    }
    await browser.tabs.create({ url, active, windowId: origin.windowId, cookieStoreId: origin.cookieStoreId });
}

async function publisherURL(doi) {
    // Resolve metadata without navigating to the publisher or sending session cookies.
    const path = doiURL(doi).slice("https://doi.org/".length);
    try {
        const result = await fetch("https://doi.org/api/handles/" + path + "?type=URL", {
            credentials: "omit", redirect: "error", signal: AbortSignal.timeout(4500),
        });
        if (result.ok) {
            const { values } = await result.json();
            const location = values?.find(entry => entry.type === "URL")?.data?.value;
            if (location) return publicHTTPS(location.replace(/^http:/i, "https:"));
        }
    } catch {
        // Leave the item pending if we cannot check its target against the exclusions.
    }
}

async function articleTarget(paper, origin) {
    const stored = publicHTTPS(paper.url);
    const url = paper.doi ? doiURL(paper.doi) : stored;
    if (!url) throw new ArticleError("Esta referencia no tiene un enlace HTTPS válido.");
    if (isExcluded(stored) || isExcluded(url)) return;
    const tabs = (await browser.tabs.query({ windowId: origin.windowId }))
        .filter(tab => sameContext(tab, origin) && !tab.discarded && publicHTTPS(tab.url));
    const existing = tabs.find(tab => paper.doi && wileyPublication(tab.url)?.doi === paper.doi) ||
        tabs.find(tab => publicHTTPS(tab.url) === stored && !isResolver(stored));
    if (existing) return isExcluded(existing.url) ? undefined : { tab: existing, url: existing.url };
    if (!excludedPublishers.size || !isResolver(url)) return { url };
    let doi = paper.doi;
    if (!doi) {
        try {
            doi = decodeURIComponent(new URL(url).pathname.slice(1));
        } catch {
            throw new ArticleError("El enlace DOI de la referencia no es válido.");
        }
    }
    const target = await publisherURL(doi);
    if (!target || isResolver(target)) {
        throw new ArticleError("No se pudo comprobar la editorial del DOI. Se dejó pendiente sin abrirlo.");
    }
    if (isExcluded(target)) return;
    return { url: target, tab: tabs.find(tab => publicHTTPS(tab.url) === target) };
}

function isResolver(url) {
    return ["doi.org", "dx.doi.org"].includes(new URL(url).hostname);
}

async function run(token, origin, test, collection, showPanel) {
    let added = 0;
    const failed = [];
    let already = 0;
    let skipped = 0;
    try {
        await exceptionsReady;
        if (showPanel) await openPanel(origin, false);
        const { complete, pending, collection: name } = await api(token, "queue", { collection });
        if (stopRequested) throw new Error("Lote detenido.");
        if (!pending.length) return update(`${name} no tiene PDF pendientes entre las referencias con enlace. ${complete} ya guardados.`, false);
        for (const [index, paper] of pending.entries()) {
            if (stopRequested) break;
            const progress = `${index + 1} de ${pending.length} · ${paper.title}`;
            update(`${progress} · Buscando PDF…`, true, failed);
            let tab;
            let owned = false;
            let preserve = false;
            const url = paper.doi ? doiURL(paper.doi) : publicHTTPS(paper.url);
            try {
                const target = await articleTarget(paper, origin);
                if (stopRequested) break;
                if (!target) {
                    skipped++;
                    continue;
                }
                tab = target.tab;
                if (!tab) {
                    tab = await browser.tabs.create({ url: target.url, active: false,
                        windowId: origin.windowId, cookieStoreId: origin.cookieStoreId });
                    owned = true;
                }
                downloadTrail = {
                    tabs: new Set([tab.id]), links: new Set(), observedPDFs: new Set(),
                    attempted: new Set(), pages: new Set(), ownedTabId: owned ? tab.id : undefined,
                    borrowedURL: owned ? undefined : publicHTTPS(target.url),
                    cookieStoreId: tab.cookieStoreId, incognito: tab.incognito,
                };
                const result = await processWithAssistance(tab.id, token, paper, collection, progress, failed);
                preserve = Boolean(result.preserve);
                if (result.excluded) skipped++;
                if (result.error) failed.push({ title: paper.title, url, error: result.error });
                if (result.state === "attached") added++;
                if (result.state === "existing") already++;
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
                if (owned && !preserve) await browser.tabs.remove(tab.id).catch(() => {});
            }
            if (test && tab) break;
        }
        const result = `${added} adjuntados · ${complete + already} ya guardados · ${skipped} excluidos · ${failed.length} pendientes`;
        update(stopRequested ? "Lote detenido. " + result : result, false, failed);
    } catch (error) {
        update(error.message, false, failed);
    }
}

function startRun({ token, tab, test, collection, openPanel }) {
    pendingRun = undefined;
    stopRequested = false;
    update("Consultando la colección en Zotero…", true);
    void run(token, tab, test, collection, openPanel);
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
    if (!downloadTrail || (tabId !== -1 && !downloadTrail.tabs.has(tabId))) return;
    const target = publicHTTPS(redirectUrl);
    const source = publicHTTPS(url);
    if (target && downloadTrail.redirect?.url === source) {
        downloadTrail.redirect.url = target;
        if (downloadTrail.pages.has(route(target))) downloadTrail.redirect.returned = true;
    }
    if (tabId === -1 || !downloadTrail.links.has(source)) return;
    if (target && downloadTrail.links.size < 64) downloadTrail.links.add(target);
}, publisherRequests);

browser.webRequest.onHeadersReceived.addListener(({ tabId, url, type, statusCode, responseHeaders }) => {
    if (!downloadTrail?.tabs.has(tabId) || statusCode < 200 || statusCode >= 300 || downloadTrail.observedPDFs.size >= 64) return;
    const target = publicHTTPS(url);
    const pdf = responseHeaders?.some(({ name, value }) =>
        name.toLowerCase() === "content-type" && /^application\/pdf\s*(?:;|$)/i.test(value || ""));
    if (!target || !pdf) return;
    downloadTrail.observedPDFs.add(target);
    if (type !== "main_frame" || excludedPublishers.has(new URL(target).hostname)) return;
    const attachment = responseHeaders.some(({ name, value }) =>
        name.toLowerCase() === "content-disposition" && /^attachment\b/i.test(value || ""));
    if (attachment) return;
    const trail = downloadTrail;
    void browser.tabs.get(tabId).then(tab => {
        if (downloadTrail !== trail || !trail.tabs.has(tabId) || tab.cookieStoreId !== trail.cookieStoreId ||
            Boolean(tab.incognito) !== Boolean(trail.incognito)) return;
        trail.viewerTabId = tabId;
        if (assistance && !assistance.localPDF && !assistance.recent && !assistance.unverified) {
            assistance.viewerTabId = tabId;
            assistance.manual = true;
            showAssistance(assistance, "viewer");
        }
    }).catch(() => {});
}, publisherRequests, ["responseHeaders"]);

browser.tabs.onRemoved.addListener(tabId => {
    downloadTrail?.tabs.delete(tabId);
    if (tabId === downloadTrail?.viewerTabId) downloadTrail.viewerTabId = undefined;
    if (tabId === assistance?.viewerTabId) assistance.viewerTabId = undefined;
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
        downloadId: (assistance?.recent || assistance?.unverified)?.id,
        viewerDownloadLabel: assistance?.localPDF?.name || (assistance?.recent || assistance?.unverified)?.filename.split(/[\\/]/).pop(),
        confirmLocalPDF: Boolean(assistance?.localPDF),
        waitingForViewerDownload: assistance?.viewerTabId !== undefined,
        manualDownload: Boolean(assistance?.manual),
    }));
    if (message.type === "stop") {
        stopRequested = true;
        finishAssistance("stop");
    }
    if (message.type === "assistance-focus" && assistance) return focusAssistance(assistance);
    if (message.type === "assistance-continue" && assistance) return continueAssistance(assistance, message.activeTabId);
    if (message.type === "assistance-use-download" && assistance) return confirmAssistanceDownload(assistance, message.activeTabId, message.downloadId);
    if (message.type === "assistance-skip") finishAssistance("skip");
    if (message.type === "assistance-exclude") return editPublisherException(true);
    if (message.type === "remove-publisher-exception") return editPublisherException(false, message.host);
    if (message.type === "pair") return pair();
    if (message.type === "collections") return getCollections(message.token);
    if (message.type === "open-panel") return openPanel(message.tab, true);
    if (message.type === "start") return prepareRun(message);
    if (message.type === "publisher-access-result") return finishAccess(message, sender);
    return Promise.resolve(status);
});
