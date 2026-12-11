# Monofy

Make a monospaced version of a proportional font released under the [SIL Open Font License](https://openfontlicense.org), right in the browser. Nothing is uploaded anywhere: the fonts are read, changed and zipped on your own computer.

## Using it

1. Drop the static `.otf` / `.ttf` files of one family (all the weights you want) onto the page, plus the family's `OFL.txt` if you have it.
2. Pick a cell width with the slider, and choose which narrow letters get serif bars. It starts at the font's average width, or wider if that would squeeze `n` in any of the weights you loaded: condensed fonts often have an `n` wider than their average glyph, and squeezing the most common letters makes text dark and crowded. The slider's range follows the fonts you load (from about 0.6× to 1.6× their average width), so condensed fonts can go narrow and wide fonts can go wide. The preview shows the original above the monospaced result, with a grid of cells. Squeezed glyphs are tinted amber and glyphs that overflow their cell are tinted red.
3. Enter a name for the new family and download the zip. It holds one `.otf` per style, `OFL.txt`, and a `FONTLOG.txt` that lists what was changed.

## License checks

- The tool reads the font's own license fields (name IDs 13 and 14). If they name the SIL OFL, the font is accepted.
- If those fields are empty, you need to add `OFL.txt`.
- If they name a different license, the file is blocked.
- Variable fonts are blocked for now (use static instances).
- Reserved Font Names are read from `OFL.txt` and from the font's copyright notice. The new family name can't contain them.

The derivative keeps the original copyright notice, stays under the OFL, and ships with the license text. If you don't upload `OFL.txt`, one is generated from the fonts' copyright notices and the standard OFL 1.1 text.

## What changes in the font

- Every glyph gets the same advance width (the same width for every style, so the family stays aligned) and is centered in its cell, either by its original advance width or by its outline.
- Glyphs wider than the cell can be squeezed horizontally (on by default). Squeezing thins strokes by different amounts depending on direction: vertical stems lose the most, diagonals less, horizontal bars nothing. "Restore stroke weight" (default 75%) measures each stroke of the original outline and moves it sideways to give back that share of what it lost, so thick and thin strokes keep their contrast. White space next to a stroke never shrinks below half its squeezed width. 100% matches the original stroke widths, but letters with many strokes (m, M, W) then look darker than their neighbors. Italics are squeezed upright and slanted back, so squeezed letters keep the font's italic angle. The angle is measured from the stems of l, n and H, because the declared angle in the font is often rounded.
- Narrow letters can get flat serif bars (on by default): flags at the top left of `i`, `j`, `l`, `r`, bars at the bottom of `i`, `l`, `1`, a short bar under `r`, and bars at the top and bottom of `I`. Accented forms (`í`, `ĵ`, `ŕ`, `Í` …) get the same bars. Everything is measured from the font: the stem's position in each glyph, bar thickness from the crossbars of `t` (lowercase) and `H` (capitals), and the stem's own top and bottom. Positions that already have a serif are left alone, so serif fonts mostly stay as they are. Bars are merged into the outline with paper.js, so there are no overlapping contours. In italics, bars are drawn on an upright copy and slanted back with the glyph.
- Zero-width combining marks stay zero-width.
- Kerning and other GPOS positioning are removed. Ligature features (`liga`, `dlig`, `clig`, `hlig`) are removed by default. Other substitution features (small caps, figure styles, stylistic sets) are kept when opentype.js can write them back.
- `post.isFixedPitch` is set, the OS/2 PANOSE proportion is set to monospaced, and `xAvgCharWidth` matches the cell.
- Name IDs 1, 3, 4, 6, 16 (and 18, 21 if present) are renamed. Name ID 0 keeps the original copyright with a "Monospaced derivative" line added.
- The output always has CFF outlines (`.otf`), even from a `.ttf` source. TrueType hinting is not kept.

## Known limitations

- Serif bars are flat rectangles with square corners. Fonts with rounded or tapered stroke ends may want rounded bars or brackets, which aren't drawn yet. `f`, `t` and punctuation still float in wide cells.
- Wide glyphs (m, w, M, W, @) either overflow or get squeezed. Restoring stroke weight evens out their color, but their counters stay narrow.
- GPOS mark positioning is lost, so stacked accents fall back to their default positions.

## Development

There is no build step. The page is `index.html` with three scripts:

- `core.js`: font logic (license checks, glyph fitting, name rewriting, export). It doesn't touch the DOM, so it also runs in Node.
- `app.js`: the UI.
- `ofl-text.js`: the OFL 1.1 license text, used when no `OFL.txt` is uploaded.

[opentype.js](https://github.com/opentypejs/opentype.js), [JSZip](https://stuk.github.io/jszip/) and [paper.js](http://paperjs.org) (for merging serif bars into outlines) load from jsDelivr.

To run it locally, serve the folder over HTTP (opening the file directly also works):

```bash
python3 -m http.server 8765
```

Then open http://localhost:8765.

## Hosting

GitHub Pages serves the `main` branch from the repository root: Settings → Pages → Source: "Deploy from a branch", Branch: `main`, folder `/ (root)`.

## License

The tool's code is MIT-licensed (see `LICENSE`). Fonts you make with it are under the OFL, like their sources.
