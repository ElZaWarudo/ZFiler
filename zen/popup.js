const pairing = document.querySelector("#pairing");
const controls = document.querySelector("#controls");
const pair = document.querySelector("#pair");
const summary = document.querySelector("#status");
const failures = document.querySelector("#failures");
const start = document.querySelector("#start");
const test = document.querySelector("#test");
const stop = document.querySelector("#stop");
const forget = document.querySelector("#forget");
const collection = document.querySelector("#collection");
const reload = document.querySelector("#reload");
const assistance = document.querySelector("#assistance");
const excludePublisher = document.querySelector("#exclude-publisher");
const useDownload = document.querySelector("#use-download");
const exceptions = document.querySelector("#exceptions");
const exceptionList = document.querySelector("#exception-list");
const openPanel = document.querySelector("#open-panel");
let lastRender;
let downloadId;
let lastStatus = "";
let token;
let errorMessage = "";
let loading = false;
let launching = false;
let lastExceptions;

function renderExceptions(hosts, busy) {
    const key = JSON.stringify([hosts, busy]);
    if (key === lastExceptions) return;
    lastExceptions = key;
    exceptions.hidden = !hosts.length;
    exceptionList.replaceChildren(...hosts.map(host => {
        const row = document.createElement("li");
        const button = document.createElement("button");
        button.textContent = "Quitar";
        button.setAttribute("aria-label", "Quitar " + host + " de excepciones");
        button.disabled = busy;
        button.onclick = () => sendAction("remove-publisher-exception", { host });
        row.append(host + " ", button);
        return row;
    }));
}

async function refresh() {
    const state = await browser.runtime.sendMessage({ type: "status" });
    const renderKey = JSON.stringify([state, Boolean(token), errorMessage, launching, loading, collection.value]);
    if (renderKey === lastRender) return;
    lastRender = renderKey;
    document.title = state.awaitingInteraction ? "ZFiler · En espera" : state.running ? "ZFiler · En curso" : "ZFiler";
    downloadId = state.downloadId;
    pairing.hidden = Boolean(token);
    controls.hidden = !token;
    pair.disabled = state.pairingInProgress;
    const busy = state.running || state.waitingForAccess || launching || loading;
    start.disabled = test.disabled = busy || !collection.value;
    collection.disabled = reload.disabled = forget.disabled = busy;
    stop.hidden = !state.running;
    assistance.hidden = !state.awaitingInteraction;
    excludePublisher.hidden = !state.pausedPublisher;
    excludePublisher.textContent = state.pausedPublisher ? "Excluir " + state.pausedPublisher : "";
    useDownload.hidden = !state.viewerDownloadLabel;
    useDownload.textContent = state.viewerDownloadLabel ? "Adjuntar " + state.viewerDownloadLabel : "";
    renderExceptions(state.publisherExceptions, busy);

    const hint = document.querySelector("#assistance .hint");
    hint.classList.toggle("manual", state.manualDownload);
    document.querySelector("#show-article").textContent = state.waitingForViewerDownload ? "Ir al PDF" : "Ir al artículo";
    document.querySelector("#resume").textContent = state.manualDownload ? "Comprobar descarga" : "Continuar";
    if (state.viewerDownloadLabel) hint.textContent = "Comprueba el archivo antes de adjuntarlo a la referencia en espera.";
    else if (state.waitingForViewerDownload) hint.textContent = "Pulsa Descargar en el visor de Zen. Guarda el PDF en Descargas y ZFiler lo comprobará automáticamente.";
    else if (state.manualDownload) hint.textContent = "Guarda el PDF en Descargas y pulsa Comprobar descarga. Si se muestra un nombre, confirma que sea el artículo correcto.";
    else hint.textContent = "Resuelve el acceso y pulsa Continuar. Si ya guardaste el PDF en Descargas, ábrelo en Zen y pulsa Continuar desde el visor.";
    const message = errorMessage || (state.confirmLocalPDF
        ? "Confirma que el PDF abierto corresponde al artículo en espera. " + state.message : state.message);
    if (summary.textContent !== message) summary.textContent = message;
    const failureKey = JSON.stringify(state.failures);
    if (lastStatus === failureKey) return;
    lastStatus = failureKey;
    failures.hidden = !state.failures.length;
    failures.replaceChildren(...state.failures.map(failure => {
        const node = document.createElement("li");
        const link = document.createElement("a");
        if (failure.url) {
            link.href = failure.url;
            link.target = "_blank";
            link.rel = "noopener";
        }
        link.textContent = failure.title;
        const detail = document.createElement("small");
        detail.textContent = failure.error;
        node.append(link, detail);
        return node;
    }));
}

async function loadCollections() {
    loading = true;
    errorMessage = "";
    await refresh();
    try {
        const { collectionId } = await browser.storage.local.get("collectionId");
        const response = await browser.runtime.sendMessage({ type: "collections", token });
        const placeholder = new Option("Elige una colección", "");
        collection.replaceChildren(placeholder);
        for (const entry of response.collections.sort((a, b) => a.label.localeCompare(b.label))) {
            collection.add(new Option(entry.label, entry.id));
        }
        collection.value = response.collections.some(entry => entry.id === collectionId) ? collectionId : "";
        if (!response.collections.length) errorMessage = "Zotero no tiene colecciones que permitan añadir adjuntos.";
    } catch (error) {
        collection.value = "";
        errorMessage = error.message;
    } finally {
        loading = false;
        await refresh();
    }
}

collection.onchange = async () => {
    await browser.storage.local.set({ collectionId: collection.value });
    await refresh();
};
reload.onclick = loadCollections;

pair.onclick = async () => {
    errorMessage = "";
    pair.disabled = true;
    try {
        await browser.runtime.sendMessage({ type: "pair" });
    } catch (error) {
        errorMessage = error.message;
    }
    await refresh();
};

async function launch(one) {
    errorMessage = "";
    launching = true;
    start.disabled = test.disabled = true;
    summary.textContent = "Preparando el lote…";
    try {
        const [tab] = await browser.tabs.query({ currentWindow: true, active: true });
        await browser.runtime.sendMessage({
            type: "start", tab, token, test: one, collection: collection.value, openPanel: true,
        });
    } catch (error) {
        errorMessage = error.message;
    } finally {
        launching = false;
    }
    await refresh();
}

start.onclick = () => launch(false);
test.onclick = () => launch(true);
stop.onclick = async () => {
    await browser.runtime.sendMessage({ type: "stop" });
    await refresh();
};

async function sendAction(type, params = {}) {
    errorMessage = "";
    try {
        await browser.runtime.sendMessage({ type, ...params });
    } catch (error) {
        errorMessage = error.message;
    }
    await refresh();
}

async function sendDownloadAction(type) {
    const selected = downloadId;
    const [active] = await browser.tabs.query({ currentWindow: true, active: true });
    await sendAction(type, { activeTabId: active?.id, downloadId: selected });
}

document.querySelector("#resume").onclick = () => sendDownloadAction("assistance-continue");
useDownload.onclick = () => sendDownloadAction("assistance-use-download");
for (const [id, type] of [
    ["#show-article", "assistance-focus"],
    ["#skip", "assistance-skip"],
    ["#exclude-publisher", "assistance-exclude"],
]) {
    document.querySelector(id).onclick = () => sendAction(type);
}
forget.onclick = async () => {
    await browser.storage.local.remove(["token", "collectionId", "pendingPairingToken"]);
    collection.value = "";
    token = undefined;
    errorMessage = "";
    await refresh();
    pair.focus();
};

browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.collectionId) collection.value = changes.collectionId.newValue || "";
    if (!changes.token) return;
    token = changes.token.newValue;
    if (token) void loadCollections();
    else void refresh();
});

openPanel.onclick = async () => {
    const [tab] = await browser.tabs.query({ currentWindow: true, active: true });
    await sendAction("open-panel", { tab });
};

async function init() {
    const panel = await browser.tabs.getCurrent();
    document.body.classList.toggle("panel", Boolean(panel));
    openPanel.hidden = Boolean(panel);
    ({ token } = await browser.storage.local.get("token"));
    await refresh();
    if (token) await loadCollections();
    else pair.focus();
    setInterval(refresh, 550);
}
void init();
