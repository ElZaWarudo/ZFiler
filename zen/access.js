const allow = document.querySelector("#allow");
const status = document.querySelector("#status");

allow.onclick = async () => {
    allow.disabled = true;
    status.textContent = "Esperando tu autorización en Zen…";
    let result;
    try {
        result = { allowed: await browser.permissions.request({ origins: ["https://*/*"] }) };
    } catch (error) {
        result = { allowed: false, error: "No se pudo solicitar acceso a las editoriales. " + error.message };
    }

    try {
        await browser.runtime.sendMessage({ type: "publisher-access-result", ...result });
        status.textContent = "La solicitud de acceso ya no está activa. Abre ZFiler e inicia el lote de nuevo.";
    } catch (error) {
        status.textContent = error.message;
    }
};
