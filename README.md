<div align="center">
  <img src="assets/zfiler-logo.svg" alt="ZFiler logo, a puffin carrying a page" width="360">

  <h1>ZFiler</h1>

  <p><strong>Attach missing article PDFs to your existing Zotero references.</strong></p>
  <p>Use your institution’s access in Zen or Firefox and choose which Zotero collection to complete.</p>

  <p>
    <a href="https://github.com/ElZaWarudo/ZFiler/releases"><img src="https://img.shields.io/github/v/release/ElZaWarudo/ZFiler" alt="Latest release"></a>
    <a href="#requirements"><img src="https://img.shields.io/badge/browser-Zen%20%2F%20Firefox-5037C1" alt="Zen and Firefox"></a>
    <a href="#requirements"><img src="https://img.shields.io/badge/Zotero-10-CC2936" alt="Zotero 10"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2A7C46" alt="MIT license"></a>
  </p>

  <p><a href="https://github.com/ElZaWarudo/ZFiler/releases">Downloads</a></p>
  <p><a href="#install">Install</a> · <a href="#complete-a-collection">Complete a collection</a> · <a href="#compatibility">Compatibility</a> · <a href="#build-from-source">Build from source</a></p>
</div>

## Requirements

- Zen or desktop Firefox with access to the publisher through your institution.
- Zotero 10 desktop and a collection where you can add attachments.
- Existing Zotero references with a DOI or an HTTPS article URL.

## Install

1. Download the Zotero XPI from [GitHub Releases](https://github.com/ElZaWarudo/ZFiler/releases/latest) and install it from **Tools → Plugins** in Zotero.
2. For permanent installation in Zen or Firefox, use the signed browser XPI when it is available. To try the browser ZIP from the release, open `about:debugging#/runtime/this-firefox` and choose **Load Temporary Add-on**.
3. Open ZFiler in the browser and click **Vincular**. Approve the request in Zotero. ZFiler remembers the link the next time you open it.

Pairing without a code requires **0.2.2 or newer in both apps**. Existing links keep working after the upgrade. In Zotero, **Tools → ZFiler — Revocar vínculo con Zen** removes the authorization.

## Complete a collection

1. Open ZFiler from the browser profile and container where you have institutional access.
2. Choose a Zotero collection. ZFiler remembers the selection for the next run.
3. Click **Probar uno** and allow access to HTTPS publisher tabs when prompted. Check that the PDF appears on the existing reference.
4. Click **Completar PDF** for the rest of the collection.

Starting a batch opens a **ZFiler** tab in the background. It stays open when you switch tabs or finish the batch. **Abrir en pestaña** brings it back. ZFiler reuses a matching article tab in the same window and browser container without navigating it away or closing it.

If ZFiler pauses, use the notification or the **!** badge to return to the article tab. Finish signing in or complete the publisher's verification in Zen. ZFiler resumes when it can identify the article and its PDF. Use **Continuar** to check again.

If a publisher's download button opens a viewer or a new tab, follow it from the article tab ZFiler opened. You can download the PDF yourself and save it in the system Downloads folder. ZFiler follows PDF links and redirects associated with the current article and checks for a matching download. If it finds a possible match without a verified link, it shows the filename for you to confirm. Reusing downloads requires the Zotero plugin version 0.2.3 or later.

When the built-in PDF viewer opens, ZFiler shows a **PDF** badge and asks you to use the viewer's download button. Click the notification or **Ir al PDF** to return to the viewer. If a link sends you back to the same article, ZFiler stops retrying and waits for a manual download. **Comprobar descarga** checks the saved file without reopening the publisher page.

If the publisher changed the download URL, click **Comprobar descarga** to see the latest eligible PDF saved since this article started. Check the filename before choosing **Adjuntar**. ZFiler requires your confirmation for an unverified download.

If ZFiler cannot find a recently saved PDF, open the file in Zen or Firefox. While viewing that PDF, open ZFiler, click **Comprobar descarga** or **Continuar**, and confirm **Adjuntar** if it is the paper currently paused. Save the file directly in the system Downloads folder and use it within 24 hours.

Choose **Omitir artículo** to move on, or **Excluir** to leave articles from the displayed domain pending in future batches. To restore a domain, remove it from **Excepciones de editoriales**. **Probar uno** skips excluded articles.

ZFiler checks the exact domain stored in Zotero first. When exclusions are enabled and a DOI needs resolving, ZFiler asks doi.org for its destination without sending browser cookies or opening the article. If the lookup fails, the reference stays pending. A publisher may still redirect to another domain after opening.

ZFiler skips references that already have a local PDF and attaches files to existing references. If several references in the selected collection share a DOI and none has a local PDF, the oldest reference receives the attachment.

## Compatibility

ZFiler looks for PDF metadata, links and embedded viewers on article pages, with a fallback for IEEE Xplore. If your institutional session expires, sign in again in the same browser container before resuming.

Other Firefox-based desktop browsers may work if they support the WebExtension APIs, browser containers and extension installation rules that ZFiler uses.

## Build from source

- [`zen/`](zen/) contains the browser extension, which locates and downloads PDFs in your browser session.
- [`zotero/`](zotero/) contains the Zotero plugin, which authorizes the browser connection and attaches PDFs to existing references.

Run from the repository root with Python 3:

```sh
python3 -m zipfile -c zfiler-zen.zip zen/* LICENSE
python3 -m zipfile -c zfiler-zotero.xpi zotero/* LICENSE
```

Run `node tests/batch.cjs` with Node.js 20 or later to exercise the batch workflow using simulated browser and Zotero APIs.

The browser ZIP can be loaded temporarily for development. Permanent installation requires signing through Mozilla.

## License

[MIT](LICENSE)
