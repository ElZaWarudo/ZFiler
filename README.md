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

1. Install the Zotero XPI from **Tools → Plugins** in Zotero.
2. Install the signed browser XPI in Zen or Firefox. For development, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `zen/manifest.json` or the browser ZIP.
3. Open ZFiler in the browser and click **Vincular**. Approve the request in Zotero. ZFiler remembers the link the next time you open it.

Pairing without a code requires **0.2.2 or newer in both apps**. Existing links keep working after the upgrade. In Zotero, **Tools → ZFiler — Revocar vínculo con Zen** removes the authorization.

## Complete a collection

1. Open ZFiler from the browser profile and container where you have institutional access.
2. Choose a Zotero collection. ZFiler remembers the selection for the next run.
3. Click **Probar uno** and allow access to HTTPS publisher tabs when prompted. Check that the PDF appears on the existing reference.
4. Click **Completar PDF** for the rest of the collection. ZFiler reports blocked or unrecognized downloads and continues with the remaining references.

ZFiler skips references that already have a local PDF and attaches files to existing references. If several references in the selected collection share a DOI and none has a local PDF, the oldest reference receives the attachment.

## Compatibility

ZFiler looks for PDF metadata, links and embedded viewers on article pages, with a fallback for IEEE Xplore. Some publishers require a separate sign-in step or a custom download flow. Those articles remain pending. If your institutional session expires, sign in again in the same container and rerun the batch.

Other Firefox-based desktop browsers may work if they support the WebExtension APIs, browser containers and extension installation rules that ZFiler uses.

## Build from source

- [`zen/`](zen/) contains the browser extension, which locates and downloads PDFs in your browser session.
- [`zotero/`](zotero/) contains the Zotero plugin, which authorizes the browser connection and attaches PDFs to existing references.

Run from the repository root with Python 3:

```sh
python3 -m zipfile -c zfiler-zen.zip zen/* LICENSE
python3 -m zipfile -c zfiler-zotero.xpi zotero/* LICENSE
```

The browser ZIP can be loaded temporarily for development. Permanent installation requires signing through Mozilla.

## License

[MIT](LICENSE)
