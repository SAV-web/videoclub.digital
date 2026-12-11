import fs from "node:fs";
import crypto from "node:crypto";
import { transformSync } from "esbuild";

// CSS base compartido por todas las páginas Edge SSR (sin sidebar.css ni modal.css)
const baseFiles = [
  "src/css/variables.css",
  "src/css/globals.css",
  "src/css/layout.css",
  "src/css/components/button.css",
  "src/css/components/card.css",
  "src/css/components/header.css",
  "src/css/components/rating.css",
  "src/css/utilities.css",
  "src/css/seo-edge.css",
];

// CSS específico de la modal Quick View (cargado únicamente en /titulo/:slug/)
const modalFiles = [
  "src/css/components/modal.css",
];

function bundleCss(fileList, banner) {
  let combined = `${banner}\n`;
  for (const f of fileList) {
    if (fs.existsSync(f)) {
      combined += `/* ${f} */\n${fs.readFileSync(f, "utf8")}\n`;
    }
  }
  const { code: minified } = transformSync(combined, { loader: "css", minify: true });
  const hash = crypto.createHash("sha256").update(minified).digest("hex").slice(0, 8);
  return { combinedLength: combined.length, minified, hash };
}

const baseBundle = bundleCss(baseFiles, "/* VIDEOCLUB DIGITAL - EDGE BASE CSS (v5) */");
const modalBundle = bundleCss(modalFiles, "/* VIDEOCLUB DIGITAL - EDGE MODAL CSS (v5) */");

const cssFilename = `seo-card-${baseBundle.hash}.css`;
const modalCssFilename = `seo-modal-${modalBundle.hash}.css`;

// El Worker sirve SEO_CARD_CSS y SEO_MODAL_CSS directamente desde memoria Edge; eliminamos copias estáticas obsoletas
if (fs.existsSync("public/seo-card-v7.css")) {
  fs.unlinkSync("public/seo-card-v7.css");
}

const jsContent =
  `// Generado automáticamente por scripts/build-seo-css.mjs (CSS minificado en memoria Edge)\n` +
  `export const SEO_CARD_CSS_FILENAME = ${JSON.stringify(cssFilename)};\n` +
  `export const SEO_CARD_CSS = ${JSON.stringify(baseBundle.minified)};\n` +
  `export const SEO_MODAL_CSS_FILENAME = ${JSON.stringify(modalCssFilename)};\n` +
  `export const SEO_MODAL_CSS = ${JSON.stringify(modalBundle.minified)};\n`;
fs.writeFileSync("cloudflare/seo/seo-card-css.js", jsContent);

console.log(`Successfully generated cloudflare/seo/seo-card-css.js (${cssFilename} + ${modalCssFilename})`);
console.log("Base CSS minified:", baseBundle.minified.length, "B | Modal CSS minified:", modalBundle.minified.length, "B | Total:", baseBundle.minified.length + modalBundle.minified.length, "B");
