---
title: MultiWell newspaper photographs example
register: FOR AGENTS
licence: Public Domain Mark 1.0 (as stated by the providing libraries; not CC0)
---

# Old newspaper photographs, 1890–1946

Bundled seed of the second example vault. Real, public-domain historical material: 37 photographs cut from digitised European newspapers, and six of the full pages they were printed on.

Credit (shown in the vault on `About these photographs and their credits.png`):

> Photographs from Europeana Newspapers, via the biglam/europeana-newspaper-photographs dataset on Hugging Face (https://huggingface.co/datasets/biglam/europeana-newspaper-photographs). Public Domain Mark 1.0 as stated by the providing libraries.

- `<date> <newspaper> (<language>) p<page> photo.jpg`: the photograph, cropped from the Europeana page image with the dataset's bounding box. Unchanged pixels.
- `<date> <newspaper> (<language>) p<page> full page.jpg`: the page it came from, downscaled to 2000 pixels on the long edge (JPEG quality 80). Serbian (Cyrillic), Russian, German (Fraktur), Polish (Polska Zbrojna, 3 Sept 1939), Estonian and Finnish.
- `About these photographs and their credits.png`: the credit card, generated for this vault.
- `manifest-newspaper-example.json`: names, sizes, SHA-256 and, for every photograph and page, the dataset's title, date, language, providing library, page, Europeana issue and page links, rights statement, photo id and the library's own nearby OCR caption where it has one. MultiWell copies only files whose hash matches this manifest.

Provenance: fetched on 11 Dec 2026 from the Europeana IIIF image server using the rows of the `biglam/europeana-newspaper-photographs` dataset (99,086 photographs; Public Domain Mark 1.0 per row). 37 rows were chosen at random (seed 7) with detector confidence of at least 0.85, spread over languages and decades. Newspaper titles in file names are shortened and written without diacritics; the manifest keeps the dataset's titles.

Why the metadata sits in the manifest: the catalogue holds only audio, video and pictures, so text sidecars cannot be catalogued next to them. The file name carries date, newspaper, language and page; the manifest carries the rest.

Packaging: shipped as the `newspaper-example` extra resource (manifest, this README and the pictures; `desktop/archive-builder.cjs`). Nothing else belongs here.
