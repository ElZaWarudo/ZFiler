const ROUTE = "/completar-pdf/v1";
const PAIR_ROUTE = ROUTE + "/pair";
const ID = "completar-pdf@local.invalid";
const PREF = "completarPDF.pairingToken";
const STAGING = "completar-pdf-zotero";
const MENU_FTL = "completar-pdf.ftl";
const PAIRING_TIMEOUT = 120000;
const DOI_PATTERN = /^10\.\d{4,9}\/[^\s]{1,250}$/;
const FILE_PATTERN = /^article-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.pdf$/;
let menu;
let writing = false;
let pairing = false;

function token() {
    return Zotero.Prefs.get(PREF);
}

async function acceptsToken(authorization) {
    const stored = token();
    const secret = /^Bearer ([a-f0-9]{48})$/.exec(authorization)?.[1];
    if (!stored || !secret) return false;
    if (!stored.startsWith("sha256:")) return secret === stored;

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return token() === "sha256:" + hex;
}

function revokePairing() {
    if (!Services.prompt.confirm(Zotero.getMainWindow(), "ZFiler", "¿Revocar el vínculo de ZFiler con Zen?")) return;
    Zotero.Prefs.clear(PREF);
}

function collectionID(folder) {
    return folder.libraryID + ":" + folder.key;
}

function collectionName(folder) {
    const parent = folder.parentID && Zotero.Collections.get(folder.parentID);
    return parent ? collectionName(parent) + " / " + folder.name : folder.name;
}

function collections() {
    return Zotero.Libraries.getAll()
        .filter(library => library.editable && library.filesEditable)
        .flatMap(library => Zotero.Collections.getByLibrary(library.libraryID, true)
            .map(folder => ({ folder, label: library.name + " / " + collectionName(folder) })));
}

function selectCollection(id) {
    const match = collections().find(entry => collectionID(entry.folder) === id);
    if (!match) throw new Error("Selecciona una colección de Zotero que permita añadir adjuntos.");
    return match.folder;
}

function doiOf(item) {
    const doi = String(item.getField("DOI") || "").trim().toLowerCase()
        .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "");
    return DOI_PATTERN.test(doi) ? doi : null;
}

function sourceOf(item) {
    const value = item.getField("url");
    if (!value) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password) return null;
        url.hash = "";
        return url.href;
    } catch {
        return null;
    }
}

async function hasPDF(item) {
    for (const attachment of await Zotero.Items.getAsync(item.getAttachments())) {
        if (!attachment.deleted && attachment.isPDFAttachment() && await attachment.fileExists()) return true;
    }
    return false;
}

async function pendingPDFs(folder) {
    const items = await Zotero.Items.getAsync(folder.getChildItems(true));
    const groups = new Map();
    for (const item of items) {
        if (!item.isRegularItem() || item.deleted) continue;
        const identity = doiOf(item) || sourceOf(item);
        if (!identity) continue;
        if (!groups.has(identity)) groups.set(identity, []);
        groups.get(identity).push(item);
    }

    let complete = 0;
    const pending = [];
    for (const candidates of groups.values()) {
        let pdf = false;
        for (const item of candidates) {
            if (await hasPDF(item)) {
                pdf = true;
                break;
            }
        }
        if (pdf) {
            complete++;
            continue;
        }
        candidates.sort((a, b) => a.dateAdded.localeCompare(b.dateAdded) || a.id - b.id);
        const item = candidates[0];
        pending.push({ doi: doiOf(item), url: sourceOf(item), key: item.key, title: item.getDisplayTitle() });
    }

    return { collection: folder.name, complete, pending };
}

async function checkDownloadedPDF(file, manual) {
    if (typeof file !== "string" || file.length > 4096 || !PathUtils.isAbsolute(file)
        || PathUtils.normalize(file) !== file) {
        throw new Error("La ruta de la descarga no es válida.");
    }

    const parent = PathUtils.parent(file);
    if (manual) {
        const { Downloads } = ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
        const downloads = PathUtils.normalize(await Downloads.getSystemDownloadsDirectory());
        if (parent !== downloads || !/\.pdf$/i.test(PathUtils.filename(file))) return false;
    } else if (PathUtils.filename(parent) !== STAGING || !FILE_PATTERN.test(PathUtils.filename(file))) {
        throw new Error("La descarga no está en la carpeta temporal del complemento.");
    }

    const info = manual ? await IOUtils.stat(file).catch(() => null) : await IOUtils.stat(file);
    if (!info) return false;
    const directory = await IOUtils.stat(parent);
    if (info.type !== "regular" || directory.type !== "directory") throw new Error("La descarga temporal no es un archivo válido.");
    if (manual && (Date.now() - info.lastModified > 86400000 || !Number.isFinite(info.lastModified))) return false;
    if (Zotero.File.pathToFile(file).isSymlink() || Zotero.File.pathToFile(parent).isSymlink()) {
        throw new Error("La descarga temporal es un enlace a otro archivo.");
    }

    const header = await IOUtils.read(file, { maxBytes: 5 });
    if (String.fromCharCode(...header) !== "%PDF-") return false;
    return true;
}

async function attachPDF(folder, { doi, url, key, file }, manual) {
    if (!/^[A-Z0-9]{8}$/.test(key || "") || (doi ? !DOI_PATTERN.test(doi) : !url)) {
        throw new Error("DOI o clave de Zotero no válidos.");
    }

    const item = await Zotero.Items.getByLibraryAndKeyAsync(folder.libraryID, key);
    if (!item || item.deleted || !item.isRegularItem()
        || (doi ? doiOf(item) !== doi : doiOf(item) !== null || sourceOf(item) !== url)
        || !item.getCollections().includes(folder.id)) {
        throw new Error("La referencia original cambió o salió de la colección. Vuelve a consultar el lote.");
    }

    if (await hasPDF(item)) return { state: "existing" };
    if (!await checkDownloadedPDF(file, manual)) return { state: "not-pdf" };

    const attachment = await Zotero.Attachments.importFromFile({
        file,
        parentItemID: item.id,
        title: "PDF",
        fileBaseName: Zotero.Attachments.getFileBaseNameFromItem(item),
        contentType: "application/pdf",
    });
    if (!await attachment.fileExists()) throw new Error("Zotero no pudo confirmar el adjunto en disco.");
    return { state: "attached" };
}

const response = (code, payload) => [code, "application/json", JSON.stringify(payload)];

class PairingEndpoint {
    supportedMethods = ["POST"];
    supportedDataTypes = ["application/json"];

    init({ headers, data }) {
        if (headers["zotero-allowed-request"] !== "1" ||
            (headers.origin && !/^moz-extension:\/\/[a-f0-9-]+$/i.test(headers.origin))) {
            return response(403, { error: "Solicitud de vinculación no autorizada." });
        }
        if (typeof data?.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(data.fingerprint)) {
            return response(400, { error: "Solicitud de vinculación inválida." });
        }

        const fingerprint = "sha256:" + data.fingerprint;
        if (token() === fingerprint) return response(200, { version: 2 });
        if (pairing || writing) return response(409, { error: "ZFiler está ocupado. Intenta vincular de nuevo al terminar." });

        const window = Zotero.getMainWindow();
        if (!window) return response(503, { error: "Abre la ventana principal de Zotero e inténtalo de nuevo." });
        pairing = true;
        const expires = Date.now() + PAIRING_TIMEOUT;
        try {
            window.focus();
            const replacing = token() ? "\n\nEsta autorización reemplazará el vínculo anterior." : "";
            const approved = Services.prompt.confirm(window, "Vincular ZFiler con Zen",
                "¿Pulsaste Vincular en ZFiler en Zen? Si es así, autoriza el acceso a tus colecciones y el guardado de PDF." +
                replacing);
            if (!approved) return response(403, { error: "Vinculación cancelada en Zotero." });
            if (Date.now() >= expires) return response(400, { error: "La solicitud caducó. Pulsa Vincular de nuevo." });
            if (writing) return response(409, { error: "ZFiler está guardando un PDF. Intenta vincular de nuevo al terminar." });
            Zotero.Prefs.set(PREF, fingerprint);
            return response(200, { version: 2 });
        } finally {
            pairing = false;
        }
    }
}

class PDFEndpoint {
    supportedMethods = ["POST"];
    supportedDataTypes = ["application/json"];

    async init({ headers, data }) {
        if (!await acceptsToken(headers.authorization)) {
            return response(401, { error: "Abre ZFiler en Zen y pulsa Vincular." });
        }

        try {
            if (data?.action === "ping") return response(200, { version: 2, manualDownloads: true });
            if (data?.action === "collections") {
                return response(200, {
                    collections: collections().map(({ folder, label }) => ({ id: collectionID(folder), label })),
                });
            }
            const folder = selectCollection(data?.collection);
            if (data?.action === "queue") return response(200, await pendingPDFs(folder));
            const manual = data?.action === "attach-manual";
            if (data?.action !== "attach" && !manual) return response(400, { error: "Operación desconocida." });
            if (writing) return response(409, { error: "Zotero está guardando otro PDF. Vuelve a ejecutar el lote." });

            writing = true;
            try {
                return response(200, await attachPDF(folder, data, manual));
            } finally {
                writing = false;
            }
        } catch (error) {
            Zotero.logError(error);
            return response(400, { error: error.message || "Zotero no pudo procesar la petición." });
        }
    }
}

async function startup() {
    await Zotero.initializationPromise;
    for (const window of Zotero.getMainWindows()) {
        onMainWindowLoad({ window });
    }
    menu = Zotero.MenuManager.registerMenu({
        pluginID: ID,
        menuID: "completar-pdf",
        target: "main/menubar/tools",
        menus: [
            { menuType: "menuitem", l10nID: "completar-pdf-revoke", onCommand: revokePairing },
        ],
    });
    Zotero.Server.Endpoints[ROUTE] = PDFEndpoint;
    Zotero.Server.Endpoints[PAIR_ROUTE] = PairingEndpoint;
}

function onMainWindowLoad({ window }) {
    window.MozXULElement.insertFTLIfNeeded(MENU_FTL);
}

function shutdown(_data, reason) {
    if (reason === APP_SHUTDOWN) return;
    if (Zotero.Server.Endpoints[ROUTE] === PDFEndpoint) delete Zotero.Server.Endpoints[ROUTE];
    if (Zotero.Server.Endpoints[PAIR_ROUTE] === PairingEndpoint) delete Zotero.Server.Endpoints[PAIR_ROUTE];
    if (menu) Zotero.MenuManager.unregisterMenu(menu);
    for (const window of Zotero.getMainWindows()) {
        window.document.querySelector(`link[rel="localization"][href="${MENU_FTL}"]`)?.remove();
    }
}
