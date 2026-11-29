#!/usr/bin/env node

/**
 * =================================================================
 *   GENERADOR DEL MANIFIESTO VIP (scripts/generate-vip-manifest.mjs)
 * =================================================================
 * Consulta exclusivamente a Supabase todas las personas con 'vip = 1'
 * y genera el artefacto en memoria 'cloudflare/seo/vip-manifest.js',
 * permitiendo al Cloudflare Worker descartar slugs en O(1) sin
 * realizar ninguna consulta de red hacia la base de datos.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSupabaseAnonScriptClient, queryWithRetry } from "./helpers/supabase-script.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "../");
const targetFile = path.resolve(projectRoot, "src/shared/vip-manifest.js");
const workerReexportFile = path.resolve(projectRoot, "cloudflare/seo/vip-manifest.js");

// Patrón canónico estricto de slug URL-safe:
// Alfanumérico minúscula ASCII separado por guiones simples, sin guiones en extremos ni duplicados
const VALID_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const PAGE_SIZE = 1000;

async function generateVipManifest() {
  console.log("Iniciando generación de manifiesto de personas VIP (vip = 1)...");
  const supabase = createSupabaseAnonScriptClient();

  const slugs = new Set();
  let from = 0;

  while (true) {
    const to = from + PAGE_SIZE - 1;
    const { data } = await queryWithRetry(
      () =>
        supabase
          .from("people")
          .select("slug")
          .neq("vip", 0)
          .not("slug", "is", null)
          .range(from, to),
      `consulta personas VIP en rango [${from}-${to}]`,
      { label: "vip-manifest" }
    );

    if (!data || data.length === 0) {
      break;
    }

    for (const row of data) {
      if (row.slug && typeof row.slug === "string") {
        const normalized = row.slug.trim().toLowerCase();
        if (VALID_SLUG_REGEX.test(normalized)) {
          slugs.add(normalized);
        } else {
          console.warn(`[WARN] Slug VIP descartado por formato no canónico: "${row.slug}" (normalizado: "${normalized}")`);
        }
      }
    }

    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  const sortedSlugs = Array.from(slugs).sort();
  console.log(`Se recuperaron ${sortedSlugs.length} slugs de personas VIP válidas.`);

  const fileContent = `// =================================================================
//        MANIFIESTO DERIVADO DE PERSONAS VIP (ÍNDICE EN MEMORIA)
//                   (src/shared/vip-manifest.js)
// =================================================================
// Generado automáticamente mediante: node scripts/generate-vip-manifest.mjs
// Fecha de generación: ${new Date().toISOString()}
// Total entidades VIP: ${sortedSlugs.length}
//
// PRINCIPIO ARQUITECTÓNICO (FILOSOFÍA "VIP = FUENTE EDITORIAL"):
// 1. VIP_SLUGS es exclusivamente un índice de pertenencia en memoria para
//    descarte en O(1). Lo comparten el Edge Worker (descarte de rutas VIP)
//    y la SPA (elegibilidad de cruces VIP bajo demanda).
// 2. NUNCA incrustar datos editoriales (biografías, filmografía, metadatos)
//    en este manifiesto para evitar inflar el bundle y desincronizar la BD.
// 3. Supabase (public.people con vip <> 0) es la Fuente Única de Verdad (SSOT)
//    editorial.
// =================================================================

export const VIP_SLUGS = new Set([
${sortedSlugs.map(slug => `  ${JSON.stringify(slug)},`).join("\n")}
]);
`;

  const workerReexportContent = `// =================================================================
//        RE-EXPORTACIÓN DEL MANIFIESTO VIP PARA EDGE WORKER
//                (cloudflare/seo/vip-manifest.js)
// =================================================================
// La Fuente Única de Verdad (SSOT) compartida con la SPA reside en:
// -> src/shared/vip-manifest.js (actualizada por scripts/generate-vip-manifest.mjs)
// =================================================================

export { VIP_SLUGS } from "../../src/shared/vip-manifest.js";
`;

  fs.writeFileSync(targetFile, fileContent, "utf-8");
  fs.writeFileSync(workerReexportFile, workerReexportContent, "utf-8");
  console.log(`Manifiesto generado exitosamente en: ${targetFile}`);
}

generateVipManifest().catch((err) => {
  console.error("Error inesperado generando manifiesto VIP:", err.message || err);
  if (fs.existsSync(targetFile) && fs.statSync(targetFile).size > 500) {
    console.warn(`\n⚠️  [VIP MANIFEST FALLBACK] No se pudo regenerar el manifiesto VIP desde Supabase tras reintentos.`);
    console.warn(`⚠️  Conservando manifiesto existente en ${targetFile}.`);
    console.warn(`⚠️  El build continuará sin abortar el despliegue de producción.\n`);
    process.exit(0);
  }
  process.exit(1);
});
