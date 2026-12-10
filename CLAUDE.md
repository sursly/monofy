# Monospacer — project brief

A browser-based tool that turns proportional OFL fonts into monospaced ones. Everything runs client-side in a single HTML page, hosted on GitHub Pages.

## Why this exists

No browser tool for this turned up. What exists:
- **monospacifier.py** (cpitclaudel, GPL, Python + FontForge): matches each glyph's width to a reference monospace font and squeezes wide glyphs horizontally. It's built mainly to add Unicode coverage to programming fonts.
- **Proportional-to-Mono-Font** (frrobert2): a hobby FontForge script using the same approach.
- **FontCreator AutoMetrics** (paid, Windows): forces all advance widths to one value. It changes only the spacing, never the shapes.

None of them is a visual, design-oriented tool with a width control or serif options.

## Constraints

- **Few dependencies.** One `index.html` (inline CSS/JS is fine, or split into a few files). No build step, no npm, no framework.
- Libraries load from a CDN (cdnjs / jsdelivr):
  - `opentype.js` to read and write fonts (v1)
  - `JSZip` to export the zip (v1)
  - `paper.js` for boolean path ops (later, serifs only)
- Static OTF/TTF files only in v1.
- Fonts must be under the OFL (see licensing).

## v1 scope

1. **Upload:** one or more static OTF/TTF files (the weights of one family), plus OFL.txt.
2. **License check:**
   - Read name IDs 0 (copyright), 1/16 (family), 13 (license description), 14 (license URL).
   - If ID 13/14 indicate the SIL OFL, continue. OFL.txt is optional in that case but used if provided.
   - If the metadata is missing, require OFL.txt. If the metadata names a different license, block the file.
   - Parse the copyright line of OFL.txt for `Reserved Font Name "X"`.
3. **Width control:** a slider for the cell width as a % of unitsPerEm (around 40–80%, default near the font's average width). Every glyph's advanceWidth gets set to the cell width, and each glyph is centered horizontally (shift its outline by `(cell - glyphWidth) / 2`, adjust LSB). Composite glyphs need care.
4. **Preview:** editable sample text drawn to canvas (or loaded via FontFace from the generated buffer), side by side with the original. Include a grid overlay that shows the cells.
5. **Export:**
   - Always rename the family (default "[Original] Mono"), and require a new name if an RFN is present.
   - Update name IDs 1, 4, 6, 16 (and 3).
   - Keep the original copyright in ID 0 and append a line along the lines of "Monospaced derivative".
   - Keep IDs 13/14 as OFL.
   - Set `post.isFixedPitch = 1` and `OS/2 panose.bProportion = 9` (monospaced), and update `OS/2 xAvgCharWidth`.
   - Use the same cell width for every weight so the family stays aligned.
   - Zip all fonts together with OFL.txt.

## Known problems (expected; fix in later versions)

- **Narrow glyphs** (i, l, I, j, r, f, t, 1, punctuation) float in wide cells. Fix: optional serifs.
- **Wide glyphs** (m, w, M, W, @) overflow the cell. Squeezing them horizontally thins their vertical stems, which looks broken next to "n". v1 can squeeze them anyway behind a toggle, but this is the main quality problem.
- Kerning (GPOS kern / kern table) should be removed in the output. Leave other GPOS/GSUB features alone if opentype.js can round-trip them; otherwise accept the loss and note it.

## Later versions

- **Serifs on I/i/j/l/r** (and maybe 1, f, t): find the stem's position and thickness (auto-detect with manual override), then draw rectangles for the serifs and union them with paper.js. Controls: serif length, thickness, which glyphs, and which side (top/bottom/left/right).
- **Variable-font width trick:** if the source has a `wdth` axis (Roboto Flex, Open Sans, Noto Sans...), instance each glyph at the wdth value that lands closest to the target cell before centering. Stroke weight stays consistent because the designer already drew the condensed forms. This is likely the strongest differentiator.
- Per-glyph overrides (nudge, scale, swap to an alternate).

## OFL notes

- Modification and redistribution are allowed. The derivative must stay OFL and ship with the license and the original copyright notices.
- If a Reserved Font Name is declared, the derivative can't use that name.
- The fonts can't be sold on their own. This tool never redistributes anything itself; the output goes only to the user's own machine.
- A required OFL.txt upload doesn't prove anything (it can be copied from another font). The real check is the font's own name table. The upload exists to get the RFN and to bundle the license in the output.

## Repo

- MIT license for the tool's code.
- Work on branches and open PRs into `main`. The owner's GitHub skills are basic, so explain git steps briefly when they matter.
- GitHub Pages serves from `main` (root).
