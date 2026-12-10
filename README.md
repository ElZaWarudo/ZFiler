# Completar PDF

Fill in missing IEEE Xplore PDFs in your Zotero `phd` collection. The Zen extension downloads papers through the browser profile and container you already use for institutional access. The Zotero plugin attaches each file to the existing reference by DOI and Zotero item key.

## Requirements

- Zen Browser with access to IEEE Xplore through your institution.
- Zotero 10 desktop with a single editable `phd` collection in **My Library**.
- IEEE references with DOIs already in that collection.

## Install

1. Download both files from the [latest release](https://github.com/ElZaWarudo/completar-pdf/releases/latest).
2. In Zotero, open **Tools → Plugins** and drop `completar-pdf-zotero.xpi` into the Plugins window.
3. In Zen, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `completar-pdf-zen.zip`. Reload the extension after restarting Zen. This release uses an unsigned development build.
4. In Zotero, choose **Tools → Completar PDF — Copiar código para Zen**. From a tab in the Zen container that has your institutional session, open the extension, paste the code, and choose **Vincular**.

## Run a batch

1. Choose **Probar uno** to check one article. Open the corresponding Zotero reference to confirm that its PDF is attached.
2. Choose **Completar PDF** to process the remaining IEEE references. Individual publisher download failures appear in the results while the batch continues.
3. If your institutional session expires, sign in again in the same container and rerun the batch. Zotero checks whether the reference already has a local PDF before attaching another file.

The plugin processes existing IEEE references in `phd`. It leaves existing duplicate references in place and does not create new references. If several references in the collection share a DOI and none has a local PDF, the oldest reference receives the attachment.

## How it works

The Zen extension requests the pending DOIs over Zotero's local HTTP server on `127.0.0.1:23119`. Zen performs the downloads using the originating container. Zotero checks the destination item and the PDF header, then copies the file into its attachment storage. The extension removes its temporary download after Zotero confirms the attachment. Zotero can revoke the pairing code from its Tools menu.

## Source and packaging

- [`zen/`](zen/) contains the browser extension. You can load `zen/manifest.json` directly as a temporary add-on during development.
- [`zotero/`](zotero/) contains the Zotero plugin. An XPI is a ZIP archive with the manifest, bootstrap script, and locale files at its root.

From the repository root, build both release archives with Python 3:

```sh
python3 -m zipfile -c completar-pdf-zen.zip zen/*
python3 -m zipfile -c completar-pdf-zotero.xpi zotero/*
```
