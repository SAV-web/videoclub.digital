import fs from "node:fs";
import crypto from "node:crypto";
import { transformSync } from "esbuild";

const files = [
  "src/css/variables.css",
  "src/css/globals.css",
  "src/css/layout.css",
  "src/css/components/button.css",
  "src/css/components/card.css",
  "src/css/components/header.css",
  "src/css/components/rating.css",
  "src/css/components/sidebar.css",
  "src/css/components/modal.css",
  "src/css/utilities.css",
  "src/css/seo-edge.css",
];

let combined = "/* VIDEOCLUB DIGITAL - UNIFIED EDGE CSS (v4) */\n";
for (const f of files) {
  if (fs.existsSync(f)) {
    combined += `/* ${f} */\n${fs.readFileSync(f, "utf8")}\n`;
  }
}

const { code: minified } = transformSync(combined, { loader: "css", minify: true });
const cssHash = crypto.createHash("sha256").update(minified).digest("hex").slice(0, 8);
const cssFilename = `seo-card-${cssHash}.css`;

// El Worker sirve SEO_CARD_CSS directamente desde memoria Edge; eliminamos la copia estática duplicada en public/
if (fs.existsSync("public/seo-card-v7.css")) {
  fs.unlinkSync("public/seo-card-v7.css");
}

const jsContent =
  `// Generado automáticamente por scripts/build-seo-css.mjs (CSS minificado en memoria Edge)\n` +
  `export const SEO_CARD_CSS_FILENAME = ${JSON.stringify(cssFilename)};\n` +
  `export const SEO_CARD_CSS = ${JSON.stringify(minified)};\n`;
fs.writeFileSync("cloudflare/seo/seo-card-css.js", jsContent);

console.log(`Successfully generated cloudflare/seo/seo-card-css.js (${cssFilename})`);
console.log("Original combined size:", combined.length, "Final minified size:", minified.length);
