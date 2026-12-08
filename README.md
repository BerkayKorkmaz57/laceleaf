# Laceleaf 3.6 — PDF reader & bookmarks (Chrome extension)

A calm PDF book reader for Chrome. **[Get it on the Chrome Web Store](https://chromewebstore.google.com/detail/acapemejoaclohhjodkfglpbfgncjgdk)**

Bookmarks work like real ones (one per page, 18 colors, with notes), plus a highlighter and a few things that make long reading more comfortable.

## Install
**Chrome Web Store:** [Install Laceleaf](https://chromewebstore.google.com/detail/acapemejoaclohhjodkfglpbfgncjgdk)

**From source:**
1. Clone or download this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the folder that contains `manifest.json`.
4. Optional: under **Details**, turn on **Allow access to file URLs** to open PDFs from your computer.

## Bookmarks
- Hover a page and a faint tab appears **beside** it. Click it to bookmark the page.
- You can also press `B`, or right-click the page → **Bookmark this page** and pick one of 18 colors.
- Tabs sit outside the page edge, so they never cover the text.
- Click a tab to rename it, change its color, or **add a note**. Changes save as you type.
- A "Page 12 bookmarked · Add note · Undo" notice appears after each bookmark. `Ctrl+Z` undoes too.
- The thin strip on the right edge shows every bookmark across the whole PDF, like index tabs on a book. Click one to jump there.
- `[` and `]` jump to the previous and next bookmark. The sidebar shows each one as a card with a small page preview.

## Highlighter
- Select text, then pick a color from the small bar that appears.
- Or turn on the highlighter (`H`, or the pen button) and every selection is highlighted straight away. Your highlighter color shows under the pen icon.
- Click a highlight to remove it. Right-click it to change its color or add a note.
- With the highlighter on, the selection already shows your pen color while you drag.
- The **Highlights** tab lists them all with their notes. Click one to jump to it.
- ⋯ menu → Export highlights and notes: a Markdown file with every bookmark, highlight and note.
- ⋯ menu → Download PDF with highlights: a copy of the PDF with your highlights saved in it as real PDF highlights (notes included), readable in any PDF app.
- Print (⋯ menu or `Ctrl+P`) always uses white paper; choose with or without highlights. Highlights are also included in export/import.

## Reading comfort
1. **Background and paper** (the half-filled circle button): pick the desk color (Mist, White, Stone, Slate, Charcoal, Black) and the paper color (White, Cream, Soft grey, Night) separately. Colors fade over half a second, so switching to dark doesn't dazzle you.
2. **Book view** (`V`): two pages side by side like an open book, with the cover on its own (switch that off in ⋯). Set zoom to *Fit page* and scrolling snaps a whole spread at a time, like turning pages.
3. **Focus mode** (`F`): full screen with only the pages. Move to the top for the toolbar. A small footer shows page, time, and time left. Click either side of the pages to turn them.
4. **Speed reading** (`W`, or right-click selected text → *Speed-read from here*): words appear one at a time at a fixed point, with a red letter where your eye should rest. Space pauses, ← → jump by sentence, ↑ ↓ change speed (100–1000 words per minute), Esc returns you to the page you reached.
5. **Time left**: "12 min left in chapter · 3 h left in book" under the title, based on your own reading speed. The Library shows how long you've read each book and marks the ones you've finished.

## Also included
PDFs open at 125% (change the default in the Library; zoom you set on a PDF is remembered for it). Reopening where you left off, find (`Ctrl+F`), clickable links with Back (`Alt+←`), thumbnails, table of contents, zoom, rotate, and a library with search, export, and import. `Ctrl+S` saves the PDF itself, as in Chrome's own viewer. You can also send the current PDF to Google Scholar PDF Reader or Chrome's viewer from ⋯, and bookmark PDFs open in Scholar from the popup. `?` lists every shortcut.

Bookmarks from 2.0 are kept. Where a page had several, the first one stays.

## .lale bookmark files
⋯ menu → **Save bookmarks file (.lale)** writes a PDF's bookmarks, highlights, notes and last page to `book.lale`; **Load bookmarks file** adds them to the same PDF anywhere else (another computer, Chrome ↔ VS Code, a friend). In VS Code, turn on **Laceleaf: Save Next To Pdf** to keep `book.lale` next to each PDF automatically; a `.lale` next to a PDF is always read when it opens.

Format (`lale.js`): a 16-byte header — magic `FA DD ED`, version (1), flags (bit 0: deflate-raw), 3 reserved bytes, payload length (u32 LE), CRC-32 of the payload (u32 LE) — followed by the payload, UTF-8 JSON matched to the PDF by its fingerprint and page count.

## Privacy
Everything is stored locally in your browser. No account, no analytics, nothing is uploaded.
Access to all sites is used only to open PDFs from any site in Laceleaf.

## Development
No build step. Tests need Node 20+:
```
npm test
```

The VS Code version lives in `vscode/` and reuses the same reader. Build and package it with:
```
node vscode/build.mjs
cd vscode/build && npx @vscode/vsce package
```

## Third-party code
- [PDF.js](https://github.com/mozilla/pdf.js) (Apache-2.0), in `lib/`, see `lib/LICENSE-pdfjs`
- [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT), in `lib/`, see `lib/pdf-lib-LICENSE.md`

## License
All rights reserved. The code is public for viewing only; see `LICENSE`.

## Contact
Berkay Korkmaz · noscoutnopivotyt@gmail.com · [GitHub](https://github.com/BerkayKorkmaz57) · [LinkedIn](https://www.linkedin.com/in/berkay-korkmaz-66a2562a1)
