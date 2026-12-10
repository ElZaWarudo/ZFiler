const ROUTE = "/completar-pdf/v1";
const ID = "completar-pdf@local.invalid";
const PREF = "completarPDF.pairingToken";
const STAGING = "completar-pdf-zotero";
const DOI_PATTERN = /^10\.\d{4,9}\/[^\s]{1,250}$/;
const FILE_PATTERN = /^article-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.pdf$/;
let menu;
let writing = false;

function token() {
    return Zotero.Prefs.get(PREF);
}

function showPairing() {
    let code = token();
    if (!code) {
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        code = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
        Zotero.Prefs.set(PREF, code);
    }

    Zotero.Utilities.Internal.copyTextToClipboard(code);
    Zotero.alert(Zotero.getMainWindow(), "ZFiler", "Código copiado. Pégalo en el complemento de Zen.");
}

function revokePairing() {
    if (!Services.prompt.confirm(Zotero.getMainWindow(), "ZFiler", "¿Revocar el acceso del complemento de Zen?")) return;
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

async function checkDownloadedPDF(file) {
    if (typeof file !== "string" || file.length > 4096 || !PathUtils.isAbsolute(file)
        || PathUtils.normalize(file) !== file || PathUtils.filename(PathUtils.parent(file)) !== STAGING
        || !FILE_PATTERN.test(PathUtils.filename(file))) {
        throw new Error("La descarga no está en la carpeta temporal del complemento.");
    }
    const parent = PathUtils.parent(file);
    const info = await IOUtils.stat(file);
    const directory = await IOUtils.stat(parent);
    if (info.type !== "regular" || directory.type !== "directory") throw new Error("La descarga temporal no es un archivo válido.");
    if (Zotero.File.pathToFile(file).isSymlink() || Zotero.File.pathToFile(parent).isSymlink()) {
        throw new Error("La descarga temporal es un enlace a otro archivo.");
    }

    const header = await IOUtils.read(file, { maxBytes: 5 });
    if (String.fromCharCode(...header) !== "%PDF-") return false;
    return true;
}

async function attachPDF(folder, { doi, url, key, file }) {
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
    if (!await checkDownloadedPDF(file)) return { state: "not-pdf" };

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

class PDFEndpoint {
    supportedMethods = ["POST"];
    supportedDataTypes = ["application/json"];

    async init({ headers, data }) {
        const code = token();
        if (!code || headers.authorization !== "Bearer " + code) {
            return response(401, { error: "Vincula Zen con el código que copia Zotero." });
        }

        try {
            if (data?.action === "ping") return response(200, { version: 2 });
            if (data?.action === "collections") {
                return response(200, {
                    collections: collections().map(({ folder, label }) => ({ id: collectionID(folder), label })),
                });
            }
            const folder = selectCollection(data?.collection);
            if (data?.action === "queue") return response(200, await pendingPDFs(folder));
            if (data?.action !== "attach") return response(400, { error: "Operación desconocida." });
            if (writing) return response(409, { error: "Zotero está guardando otro PDF. Vuelve a ejecutar el lote." });

            writing = true;
            try {
                return response(200, await attachPDF(folder, data));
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
    Zotero.ftl.addResourceIds(["completar-pdf.ftl"]);
    menu = Zotero.MenuManager.registerMenu({
        pluginID: ID,
        menuID: "completar-pdf",
        target: "main/menubar/tools",
        menus: [
            { menuType: "menuitem", l10nID: "completar-pdf-pair", onCommand: showPairing },
            { menuType: "menuitem", l10nID: "completar-pdf-revoke", onCommand: revokePairing },
        ],
    });
    Zotero.Server.Endpoints[ROUTE] = PDFEndpoint;
}

function shutdown(_data, reason) {
    if (reason === APP_SHUTDOWN) return;
    if (Zotero.Server.Endpoints[ROUTE] === PDFEndpoint) delete Zotero.Server.Endpoints[ROUTE];
    if (menu) Zotero.MenuManager.unregisterMenu(menu);
    Zotero.ftl.removeResourceIds(["completar-pdf.ftl"]);
}
