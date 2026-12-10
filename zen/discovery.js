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
function inspectPublisherPage(viewer) {
    const values = (selector, attribute) => Array.from(
        document.querySelectorAll(selector), el => el.getAttribute(attribute),
    ).filter(Boolean);

    const identifiers = values('meta[name="citation_doi" i], meta[name="dc.identifier" i], meta[name="prism.doi" i]', "content");
    const declaredDOIs = identifiers.map(identifier => identifier.trim()
        .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase())
        .filter(doi => /^10\.\d{4,9}\/\S+$/.test(doi));

    const metadata = values('meta[name="citation_pdf_url" i], meta[name="eprints.document_url" i]', "content");
    metadata.push(...values('link[type="application/pdf" i][href]', "href"));

    const links = viewer ? [] : [...document.querySelectorAll("a[href]")].flatMap(anchor => {
        const reference = anchor.getAttribute("href");
        const label = [anchor.getAttribute("aria-label"), anchor.getAttribute("title"), anchor.textContent]
            .filter(Boolean).map(value => value.trim().replace(/\s+/g, " "));
        if (/supplement|supporting information|appendix|erratum/i.test(label.join(" ") + " " + reference)) return [];
        const exact = /^(?:(?:download|view|read|open|get|access|descargar|ver|abrir|télécharger|afficher|baixar|laden)\s+(?:the\s+|article\s+|full.text\s+)?)?pdf(?:\s*\([^)]*\))?$/i;
        const typed = anchor.getAttribute("type")?.toLowerCase() === "application/pdf";
        return typed || label.some(value => exact.test(value)) ? [reference] : [];
    });

    const frames = values('iframe[src*=".pdf" i], iframe[src*="/pdf" i], embed[type="application/pdf" i][src]', "src");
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
    };
}
