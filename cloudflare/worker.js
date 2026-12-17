/**
 * =================================================================
 *   CLOUDFLARE WORKER: VIDEOCLUB.DIGITAL EDGE OPTIMIZER & SEO SSR
 * =================================================================
 * 
 * Responsabilidades Clave:
 * 1. Renderer SEO en Edge bajo demanda (/titulo/:slug/) con Edge Cache explícito (TTL 7 días).
 * 2. Normalización canónica (301 de /titulo/:slug a /titulo/:slug/) para evitar duplicación.
 * 3. Endpoint de invalidación selectiva perimetral (POST /internal/purge).
 * 4. Cache-Control inmutable (1 año) para assets con hash (/assets/*) y /seo-card.css.
 * 5. Proxy y Edge Cache perpetuo para pósters (/posters/*) y fotos VIP (/vips/*).
 * 6. Negociación de contenido Markdown (Accept: text/markdown) para Agentes de IA en la raíz.
 * 7. Inyección de cabeceras HTTP Link rel="alternate" para agentes.
 * 8. Servicio de Static Assets y SPA nativo en Cloudflare Edge con revalidación segura.
 */

import { renderMovieHtml } from "./seo/render-movie.js";
import { renderMovieMarkdown, renderPersonMarkdown, renderTaxonomyMarkdown } from "./seo/render-markdown.js";
import { MOVIE_PROJECTION, SHARED_CONFIG } from "./seo/seo-types.js";
import {
  SEO_CARD_CSS,
  SEO_CARD_CSS_FILENAME,
  SEO_MODAL_CSS,
  SEO_MODAL_CSS_FILENAME,
} from "./seo/seo-card-css.js";
import { resolveTaxonomy } from "./seo/taxonomy-types.js";
import { renderTaxonomyHtml } from "./seo/render-taxonomy.js";
import { renderPersonHtml } from "./seo/render-person.js";
import { VIP_SLUGS } from "./seo/vip-manifest.js";

/**
 * Resuelve la configuración de ejecución exclusivamente desde el ENVIRONMENT (env) de Cloudflare:
 *   ENVIRONMENT (wrangler.toml / Cloudflare Dashboard)
 *      ↓
 *   SUPABASE_URL
 *   SUPABASE_ANON_KEY
 *   SUPABASE_STORAGE_URL (deducida automáticamente de SUPABASE_URL si no se define)
 *   PURGE_SECRET (estrictamente fail-closed, sin fallback por diseño de seguridad)
 */
function resolveEnvironment(env) {
  const supabaseUrl = env?.SUPABASE_URL || "";
  const supabaseAnonKey = env?.SUPABASE_ANON_KEY || "";
  const storageUrl = env?.SUPABASE_STORAGE_URL || (supabaseUrl ? `${supabaseUrl}/storage/v1/object/public` : "");
  const purgeSecret = env?.PURGE_SECRET;

  return { supabaseUrl, supabaseAnonKey, storageUrl, purgeSecret };
}

/**
 * Formateador de fecha determinista en zona horaria 'Europe/Madrid' (formato ISO YYYY-MM-DD).
 * Instanciado a nivel de módulo en V8 para evitar re-asignación en cada petición HTTP.
 */
const MADRID_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

const CATALOG_RPC_PARAM_ALLOWLIST = new Set([
  "search_term",
  "genre_name",
  "p_year_start",
  "p_year_end",
  "country_name",
  "p_country_codes",
  "director_name",
  "actor_name",
  "actor_name_2",
  "media_type",
  "p_selection_code",
  "p_studio_code",
  "excluded_genres",
  "excluded_countries",
  "sort_field",
  "sort_direction",
  "page_limit",
  "page_offset",
  "get_count",
]);

const MAX_CATALOG_RPC_BODY_BYTES = 4096;
const MAX_PURGE_SLUGS_PER_REQUEST = 200;

/**
 * Comparación en tiempo constante (SHA-256 + XOR de 32 bytes) compatible con Workers y Node.js
 * para validar secretos sin filtrar longitud ni prefijos por canal temporal.
 */
async function timingSafeEqualSecret(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !expected) return false;
  const enc = new TextEncoder();
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const a = new Uint8Array(aBuf);
  const b = new Uint8Array(bBuf);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Filtra y serializa canónicamente los parámetros de RPC admitidos ordenando sus claves
 * alfabéticamente para evitar envenenamiento de clave de caché con parámetros basura.
 */
function sanitizeCatalogRpcParams(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const sanitized = {};
  for (const key of Object.keys(obj).sort()) {
    if (!CATALOG_RPC_PARAM_ALLOWLIST.has(key)) continue;
    const val = obj[key];
    if (val !== null && val !== undefined) {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

function canonicalizeRpcParams(obj) {
  return JSON.stringify(sanitizeCatalogRpcParams(obj));
}

/**
 * Inyecta un conjunto simétrico y estricto de cabeceras HTTP de seguridad
 * en todas las respuestas HTML navegables (tanto SPA como SSR en el Edge).
 * 
 * Mitiga:
 * - Clickjacking (X-Frame-Options: DENY + CSP frame-ancestors 'none')
 * - Inyección y XSS (Content-Security-Policy con dominios controlados, object-src 'none', base-uri 'self')
 * - MIME Confusion (X-Content-Type-Options: nosniff)
 * - Fuga de privacidad en enlaces (Referrer-Policy: strict-origin-when-cross-origin)
 * - Abuso de APIs de dispositivos (Permissions-Policy restrictiva)
 * - Ataques Man-in-the-Middle (Strict-Transport-Security HSTS)
 */
export function applySecurityHeaders(headers) {
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  headers.set("X-XSS-Protection", "0");

  const cspDirectives = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.supabase.co https://videoclub.digital",
    "font-src 'self' data: https://*.supabase.co",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://cloudflareinsights.com",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'"
  ];
  headers.set("Content-Security-Policy", cspDirectives.join("; "));

  return headers;
}

export function createCachedHtmlResponse(html, canonicalKey, cache, ctx) {
  const responseHeaders = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, s-maxage=604800, stale-while-revalidate=86400",
    "Vary": "Accept",
    "Link": '</llms.txt>; rel="alternate"; type="text/markdown"'
  });
  applySecurityHeaders(responseHeaders);
  const response = new Response(html, {
    status: 200,
    headers: responseHeaders
  });
  ctx?.waitUntil?.(cache.put(canonicalKey, response.clone()));
  return response;
}

export function createCachedMarkdownResponse(markdown, canonicalUrl, canonicalKey, cache, ctx) {
  const responseHeaders = new Headers({
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "public, s-maxage=604800, stale-while-revalidate=86400",
    "Vary": "Accept",
    "Link": `<${canonicalUrl}>; rel="canonical"`,
    "x-markdown-tokens": String(Math.ceil(markdown.length / 4))
  });
  applySecurityHeaders(responseHeaders);
  const response = new Response(markdown, {
    status: 200,
    headers: responseHeaders
  });
  ctx?.waitUntil?.(cache.put(canonicalKey, response.clone()));
  return response;
}

const RESERVED_PREFIXES = [
  "/api/",
  "/assets/",
  "/posters/",
  "/vips/",
  "/internal/",
  "/genero/",
  "/pais/",
  "/estudio/",
  "/seleccion/",
  "/titulo/",
  "/actor/",
  "/director/"
];

const RESERVED_EXACT = new Set([
  "/",
  "",
  "/sitemap.xml",
  "/sitemap-index.xml",
  "/llms.txt",
  "/favicon.ico",
  "/favicon.svg",
  "/robots.txt"
]);

const isMarkdownAcceptHeader = (acceptHeader) =>
  acceptHeader.includes("text/markdown") ||
  (acceptHeader.includes("text/plain") && !acceptHeader.includes("text/html"));

function createSupabaseHeaders(supabaseAnonKey, includeJsonBody = false) {
  const headers = {
    apikey: supabaseAnonKey,
    Authorization: `Bearer ${supabaseAnonKey}`,
    Accept: "application/json",
  };
  if (includeJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function handleInternalPurge(request, url, purgeSecret) {
  if (!purgeSecret) {
    return new Response(JSON.stringify({ error: "Server misconfigured: PURGE_SECRET not configured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
  const providedAuth = request.headers.get("Authorization") || "";
  const isAuthorized = await timingSafeEqualSecret(providedAuth, `Bearer ${purgeSecret}`);
  if (!isAuthorized) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const body = await request.json().catch(() => ({}));
  const rawSlugs = Array.isArray(body.slugs) ? body.slugs : [];
  if (rawSlugs.length > MAX_PURGE_SLUGS_PER_REQUEST) {
    return new Response(
      JSON.stringify({ error: `Too many slugs (max ${MAX_PURGE_SLUGS_PER_REQUEST} per request)` }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  const slugs = rawSlugs.filter((s) => typeof s === "string" && s.trim().length > 0).map((s) => s.trim());
  const cache = caches.default;
  let purgedCount = 0;

  for (const slug of slugs) {
    const cachePaths = [
      `/titulo/${slug}/`,
      `/titulo/${slug}`,
      `/_edge_cache/md/titulo/${slug}`,
      `/${slug}/`,
      `/${slug}`,
      `/_edge_cache/md/vip/${slug}`,
      `/genero/${slug}/`,
      `/_edge_cache/md/taxonomy/genero/${slug}`,
      `/pais/${slug}/`,
      `/_edge_cache/md/taxonomy/pais/${slug}`,
      `/estudio/${slug}/`,
      `/_edge_cache/md/taxonomy/estudio/${slug}`,
      `/seleccion/${slug}/`,
      `/_edge_cache/md/taxonomy/seleccion/${slug}`,
    ];
    const results = await Promise.all(
      cachePaths.map((p) => cache.delete(new URL(p, url.origin).toString()))
    );
    if (results.some(Boolean)) purgedCount++;
  }

  return new Response(JSON.stringify({ success: true, purged: purgedCount, totalRequested: slugs.length }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

async function handleRpcCatalogProxy(request, url, { supabaseUrl, supabaseAnonKey }, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, apikey, Authorization, x-client-info",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    return new Response(JSON.stringify({ error: "Missing Supabase configuration in worker environment" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }

  const rpcEndpoint = `${supabaseUrl}/rest/v1/rpc/search_movies_offset`;
  const authHeader = request.headers.get("Authorization");
  const isUserAuth = Boolean(authHeader && authHeader !== `Bearer ${supabaseAnonKey}`);

  // Peticiones autenticadas de usuario (JWT privado): bypass directo sin cachear
  if (isUserAuth) {
    const upstream = await fetch(rpcEndpoint, {
      method: "POST",
      headers: request.headers,
      body: request.body
    });
    const passHeaders = new Headers(upstream.headers);
    passHeaders.set("Access-Control-Allow-Origin", "*");
    passHeaders.set("Cache-Control", "no-store, private");
    return new Response(upstream.body, { status: upstream.status, headers: passHeaders });
  }

  // Catálogo público anónimo: Edge Cache perimetral (TTL 6h + SWR 24h)
  const bodyText = await request.text();
  if (bodyText.length > MAX_CATALOG_RPC_BODY_BYTES) {
    return new Response(JSON.stringify({ error: "Payload too large" }), {
      status: 413,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
    });
  }

  let parsedParams = {};
  try {
    parsedParams = bodyText ? JSON.parse(bodyText) : {};
  } catch (_) {}

  const rpcParams = sanitizeCatalogRpcParams(parsedParams);

  const cache = caches.default;
  const cacheKeyUrl = new URL("/_edge_cache/rpc/search_movies_offset", url.origin);
  cacheKeyUrl.searchParams.set("d", MADRID_DATE_FORMATTER.format(new Date()));
  cacheKeyUrl.searchParams.set("q", canonicalizeRpcParams(rpcParams));
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Edge-Cache", "HIT");
    hitHeaders.set("Access-Control-Allow-Origin", "*");
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers: hitHeaders
    });
  }

  const upstream = await fetch(rpcEndpoint, {
    method: "POST",
    headers: createSupabaseHeaders(supabaseAnonKey, true),
    body: JSON.stringify(rpcParams)
  });

  if (upstream.ok) {
    const upstreamBody = await upstream.text();
    const responseToClient = new Response(upstreamBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=21600, stale-while-revalidate=86400",
        "X-Edge-Cache": "MISS",
        "Access-Control-Allow-Origin": "*"
      }
    });
    ctx?.waitUntil?.(cache.put(cacheKey, responseToClient.clone()));
    return responseToClient;
  }

  const errHeaders = new Headers(upstream.headers);
  errHeaders.set("Access-Control-Allow-Origin", "*");
  errHeaders.set("Cache-Control", "no-store, no-cache");
  return new Response(upstream.body, { status: upstream.status, headers: errHeaders });
}

const PUBLIC_SUGGESTION_RPCS = new Set([
  "get_actor_suggestions",
  "get_director_suggestions",
]);

const PUBLIC_REST_TABLES = new Set([
  "people",
  "studios",
  "selections",
  "movies",
]);

async function handlePublicSuggestionRpcProxy(request, url, rpcName, { supabaseUrl, supabaseAnonKey }, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, apikey",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Allow": "POST, OPTIONS", "Access-Control-Allow-Origin": "*" }
    });
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    return new Response(JSON.stringify({ error: "Missing Supabase configuration in worker environment" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }

  const bodyText = await request.text();
  if (bodyText.length > 512) {
    return new Response("[]", {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
    });
  }

  let parsed = {};
  try {
    parsed = bodyText ? JSON.parse(bodyText) : {};
  } catch (_) {}

  const rawTerm = typeof parsed?.search_term === "string" ? parsed.search_term.trim() : "";
  if (rawTerm.length < 2 || rawTerm.length > 80) {
    return new Response("[]", {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" }
    });
  }

  const normalizedTerm = rawTerm.toLowerCase();
  const cache = caches.default;
  const cacheKeyUrl = new URL(`/_edge_cache/rpc/${rpcName}`, url.origin);
  cacheKeyUrl.searchParams.set("q", normalizedTerm);
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Edge-Cache", "HIT");
    hitHeaders.set("Access-Control-Allow-Origin", "*");
    return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: hitHeaders });
  }

  const upstream = await fetch(`${supabaseUrl}/rest/v1/rpc/${rpcName}`, {
    method: "POST",
    headers: createSupabaseHeaders(supabaseAnonKey, true),
    body: JSON.stringify({ search_term: rawTerm })
  });

  if (upstream.ok) {
    const upstreamBody = await upstream.text();
    const responseToClient = new Response(upstreamBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=21600, stale-while-revalidate=86400",
        "X-Edge-Cache": "MISS",
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*"
      }
    });
    ctx?.waitUntil?.(cache.put(cacheKey, responseToClient.clone()));
    return responseToClient;
  }

  const errHeaders = new Headers(upstream.headers);
  errHeaders.set("Access-Control-Allow-Origin", "*");
  errHeaders.set("Cache-Control", "no-store, no-cache");
  return new Response(upstream.body, { status: upstream.status, headers: errHeaders });
}

async function handlePersonCollaboratorsProxy(request, url, { supabaseUrl, supabaseAnonKey }, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Allow": "POST, OPTIONS", "Access-Control-Allow-Origin": "*" }
    });
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    return new Response(JSON.stringify({ error: "Missing Supabase configuration in worker environment" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }

  const bodyText = await request.text();
  if (bodyText.length > 512) {
    return new Response(JSON.stringify({ error: "Payload too large" }), {
      status: 413,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
    });
  }

  let parsed = {};
  try {
    parsed = bodyText ? JSON.parse(bodyText) : {};
  } catch (_) {}

  const pRole = typeof parsed?.p_role === "string" ? parsed.p_role.trim().toLowerCase() : "";
  const pName = typeof parsed?.p_name === "string" ? parsed.p_name.trim() : "";
  if ((pRole !== "director" && pRole !== "actor") || pName.length === 0 || pName.length > 100) {
    return new Response(JSON.stringify({ directors: [], actors: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" }
    });
  }

  const cache = caches.default;
  const cacheKeyUrl = new URL("/_edge_cache/rpc/get_person_collaborators", url.origin);
  cacheKeyUrl.searchParams.set("r", pRole);
  cacheKeyUrl.searchParams.set("n", pName.toLowerCase());
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Edge-Cache", "HIT");
    hitHeaders.set("Access-Control-Allow-Origin", "*");
    return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: hitHeaders });
  }

  const upstream = await fetch(`${supabaseUrl}/rest/v1/rpc/get_person_collaborators`, {
    method: "POST",
    headers: createSupabaseHeaders(supabaseAnonKey, true),
    body: JSON.stringify({ p_role: pRole, p_name: pName })
  });

  if (upstream.ok) {
    const upstreamBody = await upstream.text();
    const responseToClient = new Response(upstreamBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=21600, stale-while-revalidate=86400",
        "X-Edge-Cache": "MISS",
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*"
      }
    });
    ctx?.waitUntil?.(cache.put(cacheKey, responseToClient.clone()));
    return responseToClient;
  }

  const errHeaders = new Headers(upstream.headers);
  errHeaders.set("Access-Control-Allow-Origin", "*");
  errHeaders.set("Cache-Control", "no-store, no-cache");
  return new Response(upstream.body, { status: upstream.status, headers: errHeaders });
}

/**
 * Proxy cacheado para la tira de Directores y Figuras Destacadas del escaparate inicial.
 * Resuelve la fecha canónica en Europe/Madrid y cachea el resultado por día en Cloudflare Edge.
 */
async function handleFeaturedPeopleProxy(request, url, { supabaseUrl, supabaseAnonKey }, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: {
        "Content-Type": "application/json",
        "Allow": "GET, HEAD, OPTIONS",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*"
      }
    });
  }

  const rawLimit = Number.parseInt(url.searchParams.get("limit") || "12", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 24)) : 12;

  let todayKey;
  try {
    todayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());
  } catch (_) {
    todayKey = new Date().toISOString().slice(0, 10);
  }

  const cache = caches.default;
  const cacheKeyUrl = new URL("/_edge_cache/rpc/get_featured_people", url.origin);
  cacheKeyUrl.searchParams.set("d", todayKey);
  cacheKeyUrl.searchParams.set("l", String(limit));
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Edge-Cache", "HIT");
    hitHeaders.set("Access-Control-Allow-Origin", "*");
    return new Response(request.method === "HEAD" ? null : cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers: hitHeaders
    });
  }

  const upstream = await fetch(`${supabaseUrl}/rest/v1/rpc/get_featured_people`, {
    method: "POST",
    headers: createSupabaseHeaders(supabaseAnonKey, true),
    body: JSON.stringify({ p_date: todayKey, p_limit: limit })
  });

  if (upstream.ok) {
    const upstreamBody = await upstream.text();
    const responseToCache = new Response(upstreamBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=1800, s-maxage=21600, stale-while-revalidate=43200",
        "X-Edge-Cache": "MISS",
        "X-Featured-Date": todayKey,
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*"
      }
    });
    ctx?.waitUntil?.(cache.put(cacheKey, responseToCache.clone()));
    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers: responseToCache.headers })
      : responseToCache;
  }

  const errHeaders = new Headers(upstream.headers);
  errHeaders.set("Access-Control-Allow-Origin", "*");
  errHeaders.set("Cache-Control", "no-store, no-cache");
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: errHeaders
  });
}

async function handleVipSlugsProxy(request, url, { supabaseUrl, supabaseAnonKey }, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Accept",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Allow": "GET, OPTIONS", "Access-Control-Allow-Origin": "*" }
    });
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    return new Response(JSON.stringify({ error: "Missing Supabase configuration in worker environment" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }

  const cache = caches.default;
  const cacheKey = new Request(new URL("/_edge_cache/rest/vip-slugs", url.origin).toString(), { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Edge-Cache", "HIT");
    hitHeaders.set("Access-Control-Allow-Origin", "*");
    return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: hitHeaders });
  }

  const PAGE_SIZE = 1000;
  const MAX_PAGES = 10;
  const slugs = [];
  const seen = new Set();

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const headers = createSupabaseHeaders(supabaseAnonKey);
    headers["Range"] = `${from}-${to}`;
    headers["Range-Unit"] = "items";

    const upstream = await fetch(
      `${supabaseUrl}/rest/v1/people?select=slug&vip=neq.0&slug=not.is.null`,
      { method: "GET", headers }
    );
    if (!upstream.ok) {
      return new Response(JSON.stringify({ error: "Upstream error" }), {
        status: upstream.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
      });
    }
    const rows = await upstream.json();
    if (!Array.isArray(rows) || rows.length === 0) break;

    for (const row of rows) {
      const clean = typeof row?.slug === "string" ? row.slug.trim().toLowerCase() : "";
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        slugs.push(clean);
      }
    }
    if (rows.length < PAGE_SIZE) break;
  }

  const responseToClient = new Response(JSON.stringify(slugs), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400",
      "X-Edge-Cache": "MISS",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": "*"
    }
  });
  ctx?.waitUntil?.(cache.put(cacheKey, responseToClient.clone()));
  return responseToClient;
}

async function handlePublicRestProxy(request, url, table, { supabaseUrl, supabaseAnonKey }, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Accept, apikey",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Allow": "GET, OPTIONS", "Access-Control-Allow-Origin": "*" }
    });
  }

  if (!PUBLIC_REST_TABLES.has(table)) {
    return new Response(JSON.stringify({ error: "Forbidden resource" }), {
      status: 403,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
    });
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    return new Response(JSON.stringify({ error: "Missing Supabase configuration in worker environment" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
    });
  }

  const sortedParams = new URLSearchParams(url.searchParams);
  sortedParams.sort();
  const queryStr = sortedParams.toString();

  const cache = caches.default;
  const cacheKeyUrl = new URL(`/_edge_cache/rest/${table}`, url.origin);
  if (queryStr) cacheKeyUrl.search = `?${queryStr}`;
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hitHeaders = new Headers(cached.headers);
    hitHeaders.set("X-Edge-Cache", "HIT");
    hitHeaders.set("Access-Control-Allow-Origin", "*");
    return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: hitHeaders });
  }

  const upstreamUrl = `${supabaseUrl}/rest/v1/${table}${queryStr ? `?${queryStr}` : ""}`;
  const upstream = await fetch(upstreamUrl, {
    method: "GET",
    headers: createSupabaseHeaders(supabaseAnonKey, false)
  });

  if (upstream.ok) {
    const upstreamBody = await upstream.text();
    const responseToClient = new Response(upstreamBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=21600, stale-while-revalidate=86400",
        "X-Edge-Cache": "MISS",
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*"
      }
    });
    ctx?.waitUntil?.(cache.put(cacheKey, responseToClient.clone()));
    return responseToClient;
  }

  const errHeaders = new Headers(upstream.headers);
  errHeaders.set("Access-Control-Allow-Origin", "*");
  errHeaders.set("Cache-Control", "no-store, no-cache");
  return new Response(upstream.body, { status: upstream.status, headers: errHeaders });
}

async function prepareSeoCacheLookup({
  request,
  url,
  acceptHeader,
  htmlPath,
  mdCachePath,
  supabaseUrl,
  supabaseAnonKey,
  missingConfigMessage,
}) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return {
      response: new Response("Method Not Allowed", {
        status: 405,
        headers: {
          "Allow": "GET, HEAD",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      }),
    };
  }

  const cache = caches.default;
  const isMarkdownRequest = isMarkdownAcceptHeader(acceptHeader);
  const cacheKeyUrl = new URL(isMarkdownRequest ? mdCachePath : htmlPath, url.origin);
  // Clave canónica GET limpia sin cabeceras variables del cliente para evitar fragmentación por Vary: Accept
  const canonicalKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cached = await cache.match(canonicalKey);
  if (cached) {
    if (request.method === "HEAD") {
      return {
        response: new Response(null, {
          status: cached.status,
          statusText: cached.statusText,
          headers: cached.headers,
        }),
      };
    }
    return { response: cached };
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    return { response: createErrorResponse(500, missingConfigMessage, url.origin) };
  }

  return { cache, canonicalKey, isMarkdownRequest };
}

async function handleMovieSsr(request, url, acceptHeader, { supabaseUrl, supabaseAnonKey }, ctx) {
  const slug = url.pathname.replace(/^\/titulo\//i, "").replace(/\/$/, "").trim().toLowerCase();
  if (!slug) return null;

  const cacheState = await prepareSeoCacheLookup({
    request,
    url,
    acceptHeader,
    htmlPath: `/titulo/${slug}/`,
    mdCachePath: `/_edge_cache/md/titulo/${slug}`,
    supabaseUrl,
    supabaseAnonKey,
    missingConfigMessage: "Error de configuración: Faltan credenciales de Supabase en el entorno del Worker",
  });
  if (cacheState.response) return cacheState.response;

  const { cache, canonicalKey, isMarkdownRequest } = cacheState;
  const queryUrl = `${supabaseUrl}/rest/v1/movies?slug=eq.${encodeURIComponent(slug)}&select=${MOVIE_PROJECTION}&limit=1`;

  try {
    const apiResponse = await fetch(queryUrl, { headers: createSupabaseHeaders(supabaseAnonKey) });
    if (!apiResponse.ok) {
      return createErrorResponse(apiResponse.status >= 500 ? 502 : apiResponse.status, "Error al conectar con la base de datos", url.origin);
    }

    const rows = await apiResponse.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return createErrorResponse(404, "Título no encontrado en el catálogo", url.origin);
    }

    const movie = rows[0];
    if (isMarkdownRequest) {
      const md = renderMovieMarkdown(movie, url.origin);
      return createCachedMarkdownResponse(md, `${url.origin}/titulo/${slug}/`, canonicalKey, cache, ctx);
    }

    const html = renderMovieHtml(movie, { siteOrigin: url.origin, baseUrl: "/" });
    return createCachedHtmlResponse(html, canonicalKey, cache, ctx);
  } catch (_) {
    return createErrorResponse(500, "Error interno del servidor al procesar el título", url.origin);
  }
}

async function handleTaxonomySsr(request, url, acceptHeader, { supabaseUrl, supabaseAnonKey, storageUrl }, ctx) {
  const parts = url.pathname.toLowerCase().split("/").filter(Boolean);
  if (parts.length !== 2) {
    return createErrorResponse(404, "Ruta de categoría no válida", url.origin);
  }

  const [prefix, slug] = parts;
  const taxInfo = resolveTaxonomy(slug, prefix);
  if (!taxInfo) {
    return createErrorResponse(404, "Categoría no reconocida en el catálogo", url.origin);
  }

  const cacheState = await prepareSeoCacheLookup({
    request,
    url,
    acceptHeader,
    htmlPath: taxInfo.canonicalPath,
    mdCachePath: `/_edge_cache/md/taxonomy/${prefix}/${slug}`,
    supabaseUrl,
    supabaseAnonKey,
    missingConfigMessage: "Error de configuración: Faltan credenciales de Supabase en el entorno del Worker",
  });
  if (cacheState.response) return cacheState.response;

  const { cache, canonicalKey, isMarkdownRequest } = cacheState;
  const rpcUrl = `${supabaseUrl}/rest/v1/rpc/search_movies_offset`;

  try {
    const apiResponse = await fetch(rpcUrl, {
      method: "POST",
      headers: createSupabaseHeaders(supabaseAnonKey, true),
      body: JSON.stringify(taxInfo.rpcParams)
    });

    if (!apiResponse.ok) {
      return createErrorResponse(apiResponse.status >= 500 ? 502 : apiResponse.status, "Error al consultar la categoría", url.origin);
    }

    const data = await apiResponse.json();
    const items = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    if (items.length === 0) {
      return createErrorResponse(404, "No se encontraron títulos en esta categoría", url.origin);
    }

    if (isMarkdownRequest) {
      const md = renderTaxonomyMarkdown(taxInfo, items, url.origin);
      return createCachedMarkdownResponse(md, `${url.origin}${taxInfo.canonicalPath}`, canonicalKey, cache, ctx);
    }

    const html = renderTaxonomyHtml(taxInfo, items, { siteOrigin: url.origin, storageUrl });
    return createCachedHtmlResponse(html, canonicalKey, cache, ctx);
  } catch (_) {
    return createErrorResponse(500, "Error interno del servidor al procesar la categoría", url.origin);
  }
}

async function fetchPersonFilmography(supabaseUrl, supabaseAnonKey, personName, roleName) {
  const rpcParams = {
    [roleName === "director" ? "director_name" : "actor_name"]: personName,
    sort_field: "fa_votes",
    sort_direction: "desc",
    page_limit: SHARED_CONFIG.ITEMS_PER_PAGE,
    get_count: false
  };
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/rpc/search_movies_offset`, {
      method: "POST",
      headers: createSupabaseHeaders(supabaseAnonKey, true),
      body: JSON.stringify(rpcParams)
    });
    if (res && res.ok) {
      const data = await res.json().catch(() => ({}));
      return Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    }
  } catch (_) {}
  return [];
}

async function handleVipPersonSsr(request, url, acceptHeader, { supabaseUrl, supabaseAnonKey, storageUrl }, ctx) {
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (segments.length !== 1) return null;

  const slug = segments[0].toLowerCase();
  if (!VIP_SLUGS.has(slug)) return null;

  const hasUppercase = /[A-Z]/.test(url.pathname);
  const missingSlash = !url.pathname.endsWith("/");
  const hasQuery = Boolean(url.search);
  if (hasUppercase || missingSlash || hasQuery) {
    return Response.redirect(new URL(`/${slug}/`, url.origin).toString(), 301);
  }

  const cacheState = await prepareSeoCacheLookup({
    request,
    url,
    acceptHeader,
    htmlPath: `/${slug}/`,
    mdCachePath: `/_edge_cache/md/vip/${slug}`,
    supabaseUrl,
    supabaseAnonKey,
    missingConfigMessage: "Error de configuración: Faltan credenciales de Supabase en el entorno del Worker",
  });
  if (cacheState.response) return cacheState.response;

  const { cache, canonicalKey, isMarkdownRequest } = cacheState;
  const selectFields = "id,name,slug,type,vip,birthday,deathday,place_of_birth,biography,titulo_bio,thumbhash_st,countries(id,code,name)";
  const personQueryUrl = `${supabaseUrl}/rest/v1/people?slug=eq.${encodeURIComponent(slug)}&vip=neq.0&select=${selectFields}&limit=1`;

  try {
    const personRes = await fetch(personQueryUrl, { headers: createSupabaseHeaders(supabaseAnonKey) });
    if (!personRes.ok) {
      return createErrorResponse(personRes.status >= 500 ? 502 : personRes.status, "Error al consultar la ficha de persona", url.origin);
    }

    const persons = await personRes.json();
    const person = Array.isArray(persons) && persons.length > 0 ? persons[0] : null;
    if (!person) {
      return createErrorResponse(404, "Persona VIP no encontrada en el catálogo", url.origin);
    }

    const defaultRole = (person.type === "D" || person.type === "DA") ? "director" : "actor";
    const hasBothRoles = person.type === "AD" || person.type === "DA";
    const filmographies = { director: [], actor: [] };

    if (hasBothRoles) {
      [filmographies.director, filmographies.actor] = await Promise.all([
        fetchPersonFilmography(supabaseUrl, supabaseAnonKey, person.name, "director"),
        fetchPersonFilmography(supabaseUrl, supabaseAnonKey, person.name, "actor")
      ]);
    } else {
      filmographies[defaultRole] = await fetchPersonFilmography(supabaseUrl, supabaseAnonKey, person.name, defaultRole);
    }

    if (isMarkdownRequest) {
      const md = renderPersonMarkdown(person, { filmographies }, url.origin);
      return createCachedMarkdownResponse(md, `${url.origin}/${slug}/`, canonicalKey, cache, ctx);
    }

    const html = renderPersonHtml(person, {
      activeRole: defaultRole,
      hasBothRoles,
      filmographies,
      siteOrigin: url.origin,
      baseUrl: "/",
      storageUrl
    });
    return createCachedHtmlResponse(html, canonicalKey, cache, ctx);
  } catch (_) {
    return createErrorResponse(500, "Error interno del servidor al procesar la persona VIP", url.origin);
  }
}

async function handleRootMarkdownNegotiation(request, url, env) {
  const assetFetcher = env?.ASSETS || { fetch: globalThis.fetch };
  try {
    const llmsRequest = new Request(new URL("/llms.txt", url.origin).toString(), request);
    const llmsResponse = await assetFetcher.fetch(llmsRequest);
    if (llmsResponse && (llmsResponse.ok || llmsResponse.status === 200)) {
      const bodyText = await llmsResponse.text();
      const headers = new Headers(llmsResponse.headers);
      headers.set("Content-Type", "text/markdown; charset=utf-8");
      headers.set("Cache-Control", "public, max-age=3600");
      headers.set("Vary", "Accept");
      headers.set("x-markdown-tokens", String(Math.ceil(bodyText.length / 4)));
      applySecurityHeaders(headers);
      return new Response(bodyText, { status: 200, headers });
    }
  } catch (_) {}
  return null;
}

async function handleStaticAsset(request, url, env) {
  const assetFetcher = env?.ASSETS || { fetch: globalThis.fetch };
  const response = await assetFetcher.fetch(request);
  const headers = new Headers(response.headers);

  if (url.pathname.startsWith("/assets/")) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
  } else if (url.pathname === "/llms.txt" || url.pathname === "/llms-full.txt") {
    headers.set("Content-Type", "text/markdown; charset=utf-8");
    headers.set("Cache-Control", "public, max-age=3600");
    headers.set("Vary", "Accept");
    try {
      const text = await response.clone().text();
      if (text) {
        headers.set("x-markdown-tokens", String(Math.ceil(text.length / 4)));
      }
    } catch (_) {}
    applySecurityHeaders(headers);
  } else if (headers.get("Content-Type")?.includes("text/html") || !url.pathname.includes(".")) {
    headers.set("Cache-Control", "public, max-age=0, must-revalidate");
    headers.set("Link", '</llms.txt>; rel="alternate"; type="text/markdown"');
    headers.set("Vary", "Accept");
    applySecurityHeaders(headers);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const acceptHeader = request.headers.get("Accept") || "";
    const envCfg = resolveEnvironment(env);
    const lowerPath = url.pathname.toLowerCase();
    const hasFileExtension = url.pathname.includes(".") && !url.pathname.endsWith("/");

    // 1. Endpoints internos y memoria Edge
    if (url.pathname === "/internal/purge" && request.method === "POST") {
      return handleInternalPurge(request, url, envCfg.purgeSecret);
    }
    if (url.pathname.startsWith("/seo-card") && url.pathname.endsWith(".css")) {
      const isCurrentHashedCss = url.pathname === `/${SEO_CARD_CSS_FILENAME}`;
      return new Response(SEO_CARD_CSS, {
        status: 200,
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": isCurrentHashedCss
            ? "public, max-age=31536000, immutable"
            : "public, max-age=3600, must-revalidate",
          "X-Content-Type-Options": "nosniff",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }
    if (url.pathname.startsWith("/seo-modal") && url.pathname.endsWith(".css")) {
      const isCurrentHashedCss = url.pathname === `/${SEO_MODAL_CSS_FILENAME}`;
      return new Response(SEO_MODAL_CSS, {
        status: 200,
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": isCurrentHashedCss
            ? "public, max-age=31536000, immutable"
            : "public, max-age=3600, must-revalidate",
          "X-Content-Type-Options": "nosniff",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }
    if (url.pathname === "/sitemap-index.xml") {
      const sitemapIndexXml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <sitemap>\n    <loc>${url.origin}/sitemap.xml</loc>\n  </sitemap>\n</sitemapindex>\n`;
      return new Response(sitemapIndexXml, {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=86400, s-maxage=604800"
        }
      });
    }

    // 2. Proxy RPC y REST público de solo lectura con Edge Cache
    if (url.pathname === "/api/rpc/search_movies_offset") {
      return handleRpcCatalogProxy(request, url, envCfg, ctx);
    }
    if (url.pathname === "/api/rpc/get_person_collaborators") {
      return handlePersonCollaboratorsProxy(request, url, envCfg, ctx);
    }
    if (url.pathname === "/api/rpc/get_featured_people") {
      return handleFeaturedPeopleProxy(request, url, envCfg, ctx);
    }
    if (url.pathname.startsWith("/api/rpc/")) {
      const rpcName = url.pathname.slice("/api/rpc/".length);
      if (PUBLIC_SUGGESTION_RPCS.has(rpcName)) {
        return handlePublicSuggestionRpcProxy(request, url, rpcName, envCfg, ctx);
      }
    }
    if (url.pathname === "/api/rest/vip-slugs") {
      return handleVipSlugsProxy(request, url, envCfg, ctx);
    }
    if (url.pathname.startsWith("/api/rest/")) {
      const table = url.pathname.slice("/api/rest/".length);
      return handlePublicRestProxy(request, url, table, envCfg, ctx);
    }

    // 3. Normalización canónica 301 para rutas SEO prefijadas
    const isTaxonomyRoute =
      !hasFileExtension &&
      (lowerPath.startsWith("/genero/") ||
        lowerPath.startsWith("/pais/") ||
        lowerPath.startsWith("/estudio/") ||
        lowerPath.startsWith("/seleccion/"));

    if (!hasFileExtension && (lowerPath.startsWith("/titulo/") || isTaxonomyRoute)) {
      if (/[A-Z]/.test(url.pathname) || !url.pathname.endsWith("/") || Boolean(url.search)) {
        const canonicalPath = lowerPath.replace(/\/+$/, "") + "/";
        return Response.redirect(new URL(canonicalPath, url.origin).toString(), 301);
      }
    }

    // 4. Renderers SEO/Markdown en Edge (/titulo/, taxonomías y VIPs raíz)
    if (!hasFileExtension && lowerPath.startsWith("/titulo/")) {
      const movieRes = await handleMovieSsr(request, url, acceptHeader, envCfg, ctx);
      if (movieRes) return movieRes;
    }
    if (isTaxonomyRoute) {
      return handleTaxonomySsr(request, url, acceptHeader, envCfg, ctx);
    }

    const isReservedPrefix = RESERVED_PREFIXES.some((p) => lowerPath.startsWith(p));
    if (!isReservedPrefix && !RESERVED_EXACT.has(lowerPath) && !hasFileExtension) {
      const vipRes = await handleVipPersonSsr(request, url, acceptHeader, envCfg, ctx);
      if (vipRes) return vipRes;
    }

    // 5. Negociación Markdown en la raíz (/)
    if ((url.pathname === "/" || url.pathname === "") && isMarkdownAcceptHeader(acceptHeader)) {
      const rootMdRes = await handleRootMarkdownNegotiation(request, url, env);
      if (rootMdRes) return rootMdRes;
    }

    // 6. Proxy Edge Cache para imágenes (/posters/* y /vips/*)
    if (url.pathname.startsWith("/posters/")) {
      return fetchAndCacheImage(`${envCfg.storageUrl}/posters/${url.pathname.replace(/^\/posters\//, "")}`, request, ctx);
    }
    if (url.pathname.startsWith("/vips/")) {
      return fetchAndCacheImage(`${envCfg.storageUrl}/vips/${url.pathname.replace(/^\/vips\//, "")}`, request, ctx);
    }

    // 7. Static Assets y SPA fallback
    return handleStaticAsset(request, url, env);
  },
};

/**
 * Genera una respuesta de error semántica (404 o 5xx) para peticiones SEO.
 * Garantiza un contrato HTTP explícito y evita que fallos de backend se silencien como 200 OK.
 */
function createErrorResponse(status, message, siteOrigin = "https://videoclub.digital") {
  const isServer = status >= 500;
  const title = status === 404 ? "Página no encontrada — VIDEOCLUB" : "Error en el servidor — VIDEOCLUB";
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <meta name="robots" content="noindex, follow">
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 1rem; box-sizing: border-box; text-align: center; }
    .card { background: #1a1f29; border: 1px solid #2d3748; padding: 2.5rem; border-radius: 12px; max-width: 440px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    h1 { font-size: 3.5rem; margin: 0 0 0.5rem; color: #e50914; font-weight: 800; line-height: 1; }
    h2 { font-size: 1.25rem; margin: 0 0 1rem; font-weight: 600; }
    p { color: #94a3b8; font-size: 0.95rem; line-height: 1.5; margin: 0 0 1.5rem; }
    a { display: inline-block; background: #e50914; color: #fff; text-decoration: none; padding: 0.65rem 1.4rem; border-radius: 6px; font-weight: 600; font-size: 0.9rem; transition: background 0.2s ease; }
    a:hover { background: #b80710; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${status}</h1>
    <h2>${status === 404 ? "Contenido no encontrado" : "Error de servicio"}</h2>
    <p>${message}</p>
    <a href="${siteOrigin}/">Volver al videoclub</a>
  </div>
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": isServer ? "no-store, no-cache, must-revalidate" : "public, max-age=300, must-revalidate"
  });
  applySecurityHeaders(headers);

  return new Response(html, {
    status,
    headers
  });
}

/**
 * Función auxiliar para servir y cachear imágenes en Cloudflare Edge (TTL: 1 año)
 */
async function fetchAndCacheImage(originUrl, request, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        "Allow": "GET, HEAD",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const cache = caches.default;
  const cacheKey = new Request(request.url, { method: "GET" });

  let response = await cache.match(cacheKey);
  if (response) {
    return response;
  }

  const originResponse = await fetch(originUrl, {
    cf: {
      cacheTtl: 31536000,
      cacheEverything: true,
    },
  });

  if (!originResponse.ok) {
    return originResponse;
  }

  const headers = new Headers(originResponse.headers);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");

  response = new Response(originResponse.body, {
    status: originResponse.status,
    statusText: originResponse.statusText,
    headers,
  });

  ctx?.waitUntil?.(cache.put(cacheKey, response.clone()));
  return response;
}
