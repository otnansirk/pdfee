// The font families for text: the CSS fonts used on screen and what is used when saving.
// - Helvetica/Times/Courier: the PDF standard-14 fonts (nothing embedded). Liberation fonts
//   (default on Ubuntu) are metric-compatible with them, so what you see matches the saved PDF.
// - Open Sans/Crimson Text/Kalam: bundled in public/fonts (see README.txt there), shown with
//   @font-face (style.css) and embedded as a subset when saving. `files` lists the styles they
//   have: a missing style (Kalam italic) is simply not offered.
import { StandardFonts } from "pdf-lib";

export const FONTS = {
  Helvetica: {
    label: "Helvetica",
    css: "'Liberation Sans', Helvetica, Arial, 'DocsFallback', sans-serif",
    // distance from the top of a 1.2 line box to the baseline, in em
    baseline: 0.9465,
    std: {
      "": StandardFonts.Helvetica,
      b: StandardFonts.HelveticaBold,
      i: StandardFonts.HelveticaOblique,
      bi: StandardFonts.HelveticaBoldOblique,
    },
  },
  Times: {
    label: "Times",
    css: "'Liberation Serif', 'Times New Roman', Times, 'DocsFallback', serif",
    baseline: 0.9375,
    std: {
      "": StandardFonts.TimesRoman,
      b: StandardFonts.TimesRomanBold,
      i: StandardFonts.TimesRomanItalic,
      bi: StandardFonts.TimesRomanBoldItalic,
    },
  },
  Courier: {
    label: "Courier",
    css: "'Liberation Mono', 'Courier New', Courier, 'DocsFallback', monospace",
    baseline: 0.8665,
    std: {
      "": StandardFonts.Courier,
      b: StandardFonts.CourierBold,
      i: StandardFonts.CourierOblique,
      bi: StandardFonts.CourierBoldOblique,
    },
  },
  OpenSans: {
    label: "Open Sans",
    css: "'PDFee Open Sans', 'DocsFallback', sans-serif",
    baseline: 0.9879,
    files: { "": "OpenSans-Regular.ttf", b: "OpenSans-Bold.ttf", i: "OpenSans-Italic.ttf", bi: "OpenSans-BoldItalic.ttf" },
  },
  Crimson: {
    label: "Crimson Text",
    css: "'PDFee Crimson Text', 'DocsFallback', serif",
    baseline: 0.8993,
    files: { "": "CrimsonText-Regular.ttf", b: "CrimsonText-Bold.ttf", i: "CrimsonText-Italic.ttf", bi: "CrimsonText-BoldItalic.ttf" },
  },
  Kalam: {
    label: "Kalam",
    css: "'PDFee Kalam', 'DocsFallback', cursive",
    baseline: 0.866,
    files: { "": "Kalam-Regular.ttf", b: "Kalam-Bold.ttf" },
  },
};

/** A text's font family (an unknown name, e.g. from a newer draft, falls back to Helvetica). */
export const fontOf = (t) => FONTS[t.font] || FONTS.Helvetica;

/** Whether a family has italic (Kalam doesn't). */
export const hasItalic = (font) => !FONTS[font]?.files || !!FONTS[font].files.i;

export const LINE_HEIGHT = 1.2;

/** "", "b", "i" or "bi": the style a text is shown and saved in (only styles its family has). */
export function styleKey(t) {
  return (t.bold ? "b" : "") + (t.italic && hasItalic(t.font) ? "i" : "");
}

/** Guess one of our families from a pdf.js font name / family. */
export function guessFont(fontName = "", family = "") {
  const s = `${fontName} ${family}`.toLowerCase();
  const font = /mono|courier|consol/.test(s)
    ? "Courier"
    : /times|serif|roman|georgia|garamond|cambria|minion/.test(s) && !/sans/.test(s)
      ? "Times"
      : "Helvetica";
  return {
    font,
    bold: /bold|black|heavy|semibold|demi/.test(s),
    italic: /italic|oblique/.test(s),
  };
}
