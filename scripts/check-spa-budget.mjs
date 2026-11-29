#!/usr/bin/env node

/**
 * =================================================================
 *   BUDGET GUARD: PRESUPUESTO DE BUNDLE CRÍTICO INICIAL SPA
 * =================================================================
 * Mide el peso gzipped del JavaScript que descarga el navegador en la
 * carga inicial anónima (`<script type="module">` + `<link rel="modulepreload">`
 * declarados en `dist/index.html`) y falla el build si supera el límite.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const MAX_CRITICAL_JS_GZIP_KB = 60;
const MAX_CRITICAL_JS_GZIP_BYTES = MAX_CRITICAL_JS_GZIP_KB * 1024;

const distDirArg = process.argv.find((arg) => arg.startsWith("--dir="));
const distDir = path.resolve(distDirArg ? distDirArg.slice("--dir=".length) : "dist");
const indexHtmlPath = path.join(distDir, "index.html");

if (!fs.existsSync(indexHtmlPath)) {
  console.error(`Error: no se encontró ${indexHtmlPath}. Ejecuta vite build antes.`);
  process.exit(1);
}

const html = fs.readFileSync(indexHtmlPath, "utf-8");
const criticalRefs = new Set();

const scriptModuleRe = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
const preloadRe = /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;

for (const re of [scriptModuleRe, preloadRe]) {
  let match;
  while ((match = re.exec(html)) !== null) {
    criticalRefs.add(match[1].split("?")[0]);
  }
}

if (criticalRefs.size === 0) {
  console.error(`Error: no se detectaron scripts críticos JS en ${indexHtmlPath}.`);
  process.exit(1);
}

let totalRawBytes = 0;
let totalGzipBytes = 0;
const rows = [];

for (const ref of criticalRefs) {
  const relPath = ref.replace(/^\/+/, "");
  const fullPath = path.join(distDir, relPath);
  if (!fs.existsSync(fullPath)) {
    console.error(`Error: falta el asset crítico referenciado ${relPath} (${fullPath}).`);
    process.exit(1);
  }
  const contents = fs.readFileSync(fullPath);
  const gzipBytes = zlib.gzipSync(contents, { level: 9 }).length;
  totalRawBytes += contents.length;
  totalGzipBytes += gzipBytes;
  rows.push({
    file: relPath,
    rawKb: (contents.length / 1024).toFixed(2),
    gzipKb: (gzipBytes / 1024).toFixed(2),
  });
}

console.log("\n📦 Presupuesto de bundle crítico JS inicial:");
for (const row of rows) {
  console.log(`  - ${row.file}: ${row.rawKb} kB raw | ${row.gzipKb} kB gzip`);
}

const totalGzipKb = (totalGzipBytes / 1024).toFixed(2);
const totalRawKb = (totalRawBytes / 1024).toFixed(2);
console.log(
  `  Total: ${totalRawKb} kB raw | ${totalGzipKb} kB gzip (límite: ${MAX_CRITICAL_JS_GZIP_KB.toFixed(2)} kB gzip)`
);

if (totalGzipBytes > MAX_CRITICAL_JS_GZIP_BYTES) {
  console.error(
    `\n❌ Presupuesto excedido: ${totalGzipKb} kB gzip > ${MAX_CRITICAL_JS_GZIP_KB} kB gzip en ${indexHtmlPath}.`
  );
  process.exit(1);
}

console.log(`✅ Bundle crítico dentro de presupuesto (${totalGzipKb} <= ${MAX_CRITICAL_JS_GZIP_KB} kB gzip).`);
