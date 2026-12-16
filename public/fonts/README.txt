Bundled fonts (all under the SIL Open Font License 1.1, see the *-OFL.txt files, except DejaVu):

- Open Sans (The Open Sans Project Authors): static Regular/Bold/Italic/Bold Italic instances of the
  variable font, width 100.
- Crimson Text (The Crimson Text Project Authors): Regular/Bold/Italic/Bold Italic.
- Kalam (Indian Type Foundry): Regular/Bold.

All three are subset to Latin (incl. Latin Extended, Vietnamese) with hinting and OpenType layout
features (kerning, ligatures) removed, so the text on screen has the same widths as in the saved PDF
(pdf-lib places glyphs without kerning). Characters outside the subset fall back to DejaVu Sans.
Source: https://github.com/google/fonts (ofl/opensans, ofl/crimsontext, ofl/kalam).
