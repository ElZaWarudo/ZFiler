const pairing = document.querySelector("#pairing");
const controls = document.querySelector("#controls");
const code = document.querySelector("#code");
const summary = document.querySelector("#status");
const failures = document.querySelector("#failures");
const start = document.querySelector("#start");
const test = document.querySelector("#test");
const stop = document.querySelector("#stop");
const forget = document.querySelector("#forget");
const collection = document.querySelector("#collection");
const reload = document.querySelector("#reload");
const activeTab = browser.tabs.query({ currentWindow: true, active: true }).then(([tab]) => tab);
let lastStatus = "";
let token;
let errorMessage = "";
let loading = false;

async function refresh() {
    const state = await browser.runtime.sendMessage({ type: "status" });
    pairing.hidden = Boolean(token);
    controls.hidden = !token;
    start.disabled = test.disabled = state.running || loading || !collection.value;
    collection.disabled = reload.disabled = forget.disabled = state.running || loading;
    stop.hidden = !state.running;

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

pairing.addEventListener("submit", async event => {
    event.preventDefault();
    const value = code.value.trim();
    if (!/^[a-f0-9]{48}$/.test(value)) {
        errorMessage = "El código debe tener 48 caracteres.";
    } else {
        errorMessage = "";
        try {
            await browser.runtime.sendMessage({ type: "pair", token: value });
            token = value;
            code.value = "";
            await loadCollections();
        } catch (error) {
            errorMessage = error.message;
        }
    }
    await refresh();
});

async function launch(one) {
    errorMessage = "";
    try {
        const allowed = await browser.permissions.request({ origins: ["https://*/*"] });
        if (!allowed) {
            errorMessage = "Autoriza el acceso a páginas HTTPS para buscar el PDF en las editoriales.";
        } else {
            await browser.runtime.sendMessage({
                type: "start", tab: await activeTab, token, test: one, collection: collection.value,
            });
        }
    } catch (error) {
        errorMessage = error.message;
    }
    await refresh();
}

start.onclick = () => launch(false);
test.onclick = () => launch(true);
stop.onclick = async () => {
    await browser.runtime.sendMessage({ type: "stop" });
    await refresh();
};
forget.onclick = async () => {
    await browser.storage.local.remove(["token", "collectionId"]);
    collection.value = "";
    token = undefined;
    errorMessage = "";
    await refresh();
    code.focus();
};

async function init() {
    ({ token } = await browser.storage.local.get("token"));
    await refresh();
    if (token) await loadCollections();
    else code.focus();
    setInterval(refresh, 550);
}
void init();
