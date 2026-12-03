// pdf-lib + @pdf-lib/fontkit: embed a TrueType font (fixture `font.ttf`: LiberationSans-Regular from pdfjs-dist,
// copied into .tmp by fixtures.mjs `ensureFont`), with and without subsetting, and render N pages.
import { PDFDocument } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { bytesOf, serve } from "./_serve.js";

async function render(env, { pages = 10, subset = false }) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await bytesOf(env, "font.ttf"), { subset });
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([595, 842]);
    for (let l = 0; l < 40; l++) page.drawText(`Line ${p}.${l} — àéîõü ç ñ 0123456789`, { x: 40, y: 800 - l * 18, size: 9, font });
  }
  return { bytes: (await doc.save()).byteLength };
}
export default serve({ full: (env, p) => render(env, { ...p, subset: false }), subset: (env, p) => render(env, { ...p, subset: true }) });
