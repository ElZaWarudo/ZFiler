# ZFiler

![ZFiler logo, a puffin carrying a page](assets/zfiler-logo.svg)

ZFiler fills in missing article PDFs in a Zotero collection you choose. It opens each article and downloads the PDF through the browser profile and container you already use for institutional access. Zotero attaches the file to the existing reference.

## Requirements

- Zen Browser or desktop Firefox with access to the publisher through your institution.
- Zotero 10 desktop and a collection where you can add attachments.
- Existing Zotero references with a DOI or an HTTPS article URL.

## Install

1. Download `zfiler-zen.zip` and `zfiler-zotero.xpi` from the [latest release](https://github.com/ElZaWarudo/ZFiler/releases/latest). If you are upgrading, update both add-ons.
2. In Zotero, open **Tools → Plugins** and drop the XPI into the Plugins window.
3. In the browser, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select the ZIP. Reload the extension after restarting the browser.
4. In Zotero, choose **Tools → ZFiler — Copiar código para Zen**. From a tab in the browser container that has your institutional session, open ZFiler, paste the code, and choose **Vincular**.

## Run a batch

1. Choose a Zotero collection in ZFiler. The first run requires a selection. ZFiler remembers your choice for later batches.
2. Choose **Probar uno** and allow access to HTTPS pages when prompted. ZFiler uses this permission to find PDF links on the publisher tabs it opens for the batch.
3. Check that the PDF is attached in Zotero, then choose **Completar PDF**. ZFiler reports blocked or unrecognized downloads and continues with the remaining references.
4. If your institutional session expires, sign in again in the same container and rerun the batch. Zotero checks whether the reference already has a local PDF before attaching another file.

ZFiler leaves existing duplicate references in place and does not create new ones. If several references in the selected collection share a DOI and none has a local PDF, the oldest reference receives the attachment.

## Publisher and browser compatibility

ZFiler looks for PDF metadata, PDF links and embedded viewers on article pages. It also retains the IEEE Xplore download route as a fallback. Some publishers require a separate sign-in step or a custom download flow. Those articles remain pending.

The extension uses Firefox WebExtension APIs. Other Firefox-based desktop browsers may work if they support the same APIs, container behavior, and extension installation rules.

## Source and packaging

- [`zen/`](zen/) contains the browser extension. You can load `zen/manifest.json` directly during development.
- [`zotero/`](zotero/) contains the Zotero plugin and manages the local pairing code. Zen performs the downloads. Zotero validates the reference and the downloaded file before saving the attachment.

From the repository root, build both release archives with Python 3:

```sh
python3 -m zipfile -c zfiler-zen.zip zen/*
python3 -m zipfile -c zfiler-zotero.xpi zotero/*
```
