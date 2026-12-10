const pairing = document.querySelector("#pairing");
const controls = document.querySelector("#controls");
const code = document.querySelector("#code");
const summary = document.querySelector("#status");
const failures = document.querySelector("#failures");
const start = document.querySelector("#start");
const test = document.querySelector("#test");
const stop = document.querySelector("#stop");
const forget = document.querySelector("#forget");
const activeTab = browser.tabs.query({ currentWindow: true, active: true }).then(([tab]) => tab);
let lastStatus = "";
let token;
let errorMessage = "";

async function refresh() {
    const state = await browser.runtime.sendMessage({ type: "status" });
    pairing.hidden = Boolean(token);
    controls.hidden = !token;
    start.disabled = test.disabled = forget.disabled = state.running;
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
        link.href = "https://doi.org/" + failure.doi.split("/").map(encodeURIComponent).join("/");
        link.textContent = failure.title;
        link.target = "_blank";
        link.rel = "noopener";
        const detail = document.createElement("small");
        detail.textContent = failure.error;
        node.append(link, detail);
        return node;
    }));
}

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
        } catch (error) {
            errorMessage = error.message;
        }
    }
    await refresh();
});

async function launch(one) {
    errorMessage = "";
    await browser.runtime.sendMessage({ type: "start", tab: await activeTab, token, test: one });
    await refresh();
}

start.onclick = () => launch(false);
test.onclick = () => launch(true);
stop.onclick = async () => {
    await browser.runtime.sendMessage({ type: "stop" });
    await refresh();
};
forget.onclick = async () => {
    await browser.storage.local.remove("token");
    token = undefined;
    errorMessage = "";
    await refresh();
    code.focus();
};

async function init() {
    ({ token } = await browser.storage.local.get("token"));
    await refresh();
    if (!token) code.focus();
    setInterval(refresh, 550);
}
void init();
