function publicHTTPS(value, base) {
    try {
        const url = new URL(value, base);
        const host = url.hostname;
        if (url.protocol !== "https:" || url.username || url.password || !host.includes(".")
            || /^(?:\d+\.){3}\d+$/.test(host) || /\.(?:localhost|local|internal|test|invalid)$/.test(host)) return null;
        url.hash = "";
        return url.href;
    } catch {
        return null;
    }
}

function doiURL(doi) {
    return "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/");
}

function wileyPublication(value) {
    const url = publicHTTPS(value);
    if (!url) return;
    const { hostname, pathname } = new URL(url);
    if (hostname !== "onlinelibrary.wiley.com" && !hostname.endsWith(".onlinelibrary.wiley.com")) return;
    let path;
    try {
        path = decodeURIComponent(pathname).toLowerCase();
    } catch {
        return;
    }
    const leading = /^\/doi\/(epdf|pdf|pdfdirect|abs|full)\/(10\.\d{4,9}\/.+?)\/?$/.exec(path);
    const trailing = /^\/doi\/(10\.\d{4,9}\/.+?)\/(epdf|pdf|pdfdirect)\/?$/.exec(path);
    const [, format, doi] = leading || (trailing && [null, trailing[2], trailing[1]]) || [];
    if (doi) return { doi, format };
    const article = /^\/doi\/(10\.\d{4,9}\/.+?)\/?$/.exec(path);
    if (article) return { doi: article[1], format: "article" };
}

function ieeePDF(pageURL) {
    const page = new URL(pageURL);
    const ieee = /(^|\.)ieeexplore\.ieee\.org$|(^|\.)ieeexplore[.-]ieee[.-]org[.-]/i;
    const number = ieee.test(page.hostname) && page.pathname.match(/^\/document\/(\d+)(?:\/|$)/)?.[1];
    if (!number) return null;
    const pdf = new URL("/stampPDF/getPDF.jsp", page.origin);
    pdf.search = new URLSearchParams({ tp: "", arnumber: number, ref: "" });
    return pdf.href;
}

// This function runs inside the active publisher document. Keep it self-contained.
function inspectPublisherPage() {
    const challenge = document.querySelector("#challenge-form, #cf-challenge-running, #challenge-running, #challenge-stage") ||
        /^(just a moment|un momento|checking your browser)[. …]*$/i.test(document.title?.trim());
    const login = [...document.querySelectorAll('input[type="password"]')]
        .some(input => input.getClientRects().length && input.form && input.form.getClientRects().length);
    const values = (selector, attribute) => Array.from(
        document.querySelectorAll(selector), el => el.getAttribute(attribute),
    ).filter(Boolean);

    const identifiers = values('meta[name="citation_doi" i], meta[name="dc.identifier" i], meta[name="prism.doi" i]', "content");
    const declaredDOIs = identifiers.map(identifier => identifier.trim()
        .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase())
        .filter(doi => /^10\.\d{4,9}\/\S+$/.test(doi));

    const metadata = values('meta[name="citation_pdf_url" i], meta[name="eprints.document_url" i]', "content");
    metadata.push(...values('link[type="application/pdf" i][href]', "href"));

    const links = [...document.querySelectorAll('a[href], button[data-href], [role="button"][data-href]')].flatMap(anchor => {
        const reference = anchor.getAttribute("href") || anchor.getAttribute("data-href");
        const label = [anchor.getAttribute("aria-label"), anchor.getAttribute("title"), anchor.textContent]
            .filter(Boolean).map(value => value.trim().replace(/\s+/g, " "));
        if (/supplement|supporting information|appendix|erratum/i.test(label.join(" ") + " " + reference)) return [];
        const exact = /^(?:(?:download|view|read|open|get|access|descargar|ver|abrir|télécharger|afficher|baixar|laden)\s+(?:the\s+|article\s+|full.text\s+)?)?pdf(?:\s*\([^)]*\))?$/i;
        const typed = anchor.getAttribute("type")?.toLowerCase() === "application/pdf";
        const pdfPath = /\.pdf(?:[?#]|$)/i.test(reference || "");
        const download = anchor.hasAttribute("download") && /\.pdf$/i.test(anchor.getAttribute("download") || "");
        const downloadAction = label.some(value => /^(?:download|descargar)(?: (?:article|art[ií]culo|full text|texto completo))?$/i.test(value)) &&
            (anchor.hasAttribute("download") || /\/(?:pdf|download|descargar)(?:[/?#]|$)/i.test(reference || ""));
        return reference && (typed || pdfPath || download || downloadAction || label.some(value => exact.test(value))) ? [reference] : [];
    });

    const frames = values('iframe[src*=".pdf" i], iframe[src*="/pdf" i], iframe[src*="/epdf" i], embed[type="application/pdf" i][src]', "src");
    frames.push(...values('object[type="application/pdf" i][data]', "data"));
    const resolve = value => {
        try {
            return new URL(value, document.baseURI).href;
        } catch {
            return null;
        }
    };
    return {
        candidates: [...metadata, ...frames, ...links].map(resolve).filter(Boolean),
        declaredDOIs,
        pdfDocument: document.contentType === "application/pdf",
        interaction: challenge ? "Completa la verificación en la editorial." :
            login && !metadata.length && !frames.length && !links.length ? "Inicia sesión con tu acceso institucional." : null,
    };
}
