// Mapping between our 3 font families, the CSS fonts used on screen and the
// PDF standard-14 fonts used when saving. Liberation fonts (default on Ubuntu)
// are metric-compatible with Helvetica/Times/Courier, so what you see matches the saved PDF.
import { StandardFonts } from "pdf-lib";

export const FONTS = {
  Helvetica: {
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
    css: "'Liberation Mono', 'Courier New', Courier, 'DocsFallback', monospace",
    baseline: 0.8665,
    std: {
      "": StandardFonts.Courier,
      b: StandardFonts.CourierBold,
      i: StandardFonts.CourierOblique,
      bi: StandardFonts.CourierBoldOblique,
    },
  },
};

export const LINE_HEIGHT = 1.2;

export function styleKey(t) {
  return (t.bold ? "b" : "") + (t.italic ? "i" : "");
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
