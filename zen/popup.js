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

    const message = errorMessage || state.message;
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
            type: "start", tab, token, test: one, collection: collection.value,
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

for (const [id, type] of [
    ["#resume", "assistance-continue"],
    ["#show-article", "assistance-focus"],
    ["#skip", "assistance-skip"],
    ["#exclude-publisher", "assistance-exclude"],
    ["#use-download", "assistance-use-download"],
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
    if (area !== "local" || !changes.token) return;
    token = changes.token.newValue;
    if (token) void loadCollections();
    else void refresh();
});

async function init() {
    ({ token } = await browser.storage.local.get("token"));
    await refresh();
    if (token) await loadCollections();
    else pair.focus();
    setInterval(refresh, 550);
}
void init();
