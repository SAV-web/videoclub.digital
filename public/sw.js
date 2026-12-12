// =================================================================
//              SERVICE WORKER OPTIMIZADO (v2.3)
// =================================================================

const VERSION = "dev"; // Generado automáticamente en build time por swVersionPlugin en vite.config.js
const CACHE_STATIC = `videoclub-static-${VERSION}`;
const CACHE_DYNAMIC = `videoclub-dynamic-${VERSION}`;

// --- 1. ACTIVOS CRÍTICOS (Instalación) ---
const CRITICAL_ASSETS = [
  "/",
  "/manifest.webmanifest",
  "/flags.svg",
  "/sprite.svg",
  "/assets/fonts/Inter-Variable-v41.woff2"
];

// --- 2. HELPERS DE ESTRATEGIAS ---

/**
 * Limita el tamaño de la caché para evitar exceder la cuota del navegador (FIFO).
 */
const limitCacheSize = async (cacheName, maxItems) => {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length > maxItems) {
    const itemsToDelete = keys.slice(0, keys.length - maxItems);
    await Promise.all(itemsToDelete.map(key => cache.delete(key)));
  }
};

/**
 * Helper para guardar en caché asíncronamente sin bloquear la respuesta
 */
const cacheResponse = async (cacheName, request, response) => {
  if (!response || response.status !== 200 || (response.type !== 'basic' && response.type !== 'cors')) {
    return;
  }
  const cache = await caches.open(cacheName);
  await cache.put(request, response.clone());
};

/**
 * ESTRATEGIA: Network First para el App Shell de la SPA (Prioridad Red, fallback a "/")
 * - Online: entrega siempre el HTML fresco de Cloudflare (SPA o VIP SSR si coincide 1 segmento).
 * - Solo actualiza la clave canónica "/" en CACHE_STATIC cuando la navegación es exactamente "/",
 *   evitando duplicar copias de index.html por cada Pretty URL y garantizando que una ruta VIP SSR
 *   nunca sobrescriba el App Shell de la SPA.
 * - Offline: cualquier Pretty URL SPA (/drama/, /director/nolan/, etc.) cae limpiamente al shell "/".
 */
async function networkFirstSpaShell(request, pathname) {
  try {
    const networkResponse = await fetch(request);
    if (
      pathname === "/" &&
      networkResponse.ok &&
      networkResponse.headers.get("Content-Type")?.includes("text/html")
    ) {
      cacheResponse(CACHE_STATIC, "/", networkResponse.clone());
    }
    return networkResponse;
  } catch (error) {
    const cachedShell = await caches.match("/");
    if (cachedShell) return cachedShell;
    throw error;
  }
}

/**
 * ESTRATEGIA: Stale While Revalidate (Caché rápido, actualiza en segundo plano)
 * Ideal para assets estáticos (CSS, JS, Fuentes, SVG).
 */
async function staleWhileRevalidate(request, cacheName = CACHE_DYNAMIC) {
  const cache = await caches.open(cacheName);
  const cachedResponse = await cache.match(request);

  const networkFetch = fetch(request)
    .then((response) => {
      if (response && response.status === 200 && (response.type === "basic" || response.type === "cors")) {
        cache.put(request, response.clone()).then(() => {
          if (request.destination === "image") {
            limitCacheSize(cacheName, 200);
          }
        });
      }
      return response;
    })
    .catch((err) => {
      if (cachedResponse) return cachedResponse;
      throw err;
    });

  return cachedResponse || networkFetch;
}

/**
 * ESTRATEGIA: Cache First (Prioridad Caché, fallback Red)
 * Ideal para imágenes estáticas inmutables (Pósters y fotos VIP).
 */
async function cacheFirst(request, cacheName = CACHE_DYNAMIC) {
  const cache = await caches.open(cacheName);
  const cachedResponse = await cache.match(request);
  if (cachedResponse) return cachedResponse;

  const networkResponse = await fetch(request);
  if (networkResponse && networkResponse.status === 200 && (networkResponse.type === "basic" || networkResponse.type === "cors")) {
    cache.put(request, networkResponse.clone()).then(() => limitCacheSize(cacheName, 200));
  }
  return networkResponse;
}

// --- CICLO DE VIDA ---

self.addEventListener("install", (event) => {
  console.log(`[SW ${VERSION}] Instalando...`);
  
  event.waitUntil(
    caches.open(CACHE_STATIC).then((cache) => {
      return cache.addAll(CRITICAL_ASSETS);
    })
  );
});

self.addEventListener("activate", (event) => {
  console.log(`[SW ${VERSION}] Activando y limpiando...`);
  event.waitUntil(
    caches.keys().then((keyList) => {
      return Promise.all(
        keyList.map((key) => {
          if (key !== CACHE_STATIC && key !== CACHE_DYNAMIC) {
            console.log(`[SW] Borrando caché antigua: ${key}`);
            return caches.delete(key);
          }
        })
      );
    })
  );
  return self.clients.claim();
});

// --- INTERCEPTACIÓN DE RED ---

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // 1. Ignorar métodos no-GET, esquemas no-http y peticiones cross-origin (aislamiento estricto por origen)
  // NOTA DE ARQUITECTURA:
  // - Aislamiento de Origen Cruzado (Cross-World Mismatch): El Service Worker restringe
  //   sus estrategias estrictamente a `url.origin === self.location.origin`.
  // - Peticiones a dominios externos (Supabase Auth/REST/Storage, fuentes remotas, CDNs o extensiones)
  //   hacen bypass inmediato hacia la red nativa sin ser interceptadas ni almacenadas en caché.
  if (request.method !== 'GET' || !url.protocol.startsWith('http') || url.origin !== self.location.origin) return;

  // 1b. Bypass inmediato para endpoints dinámicos/API, internos y metadatos de rastreo
  // Evita congelar respuestas de /api/rest/* (Etapa 3) o /api/rpc/* bajo caché permanente del SW.
  const lowerPath = url.pathname.toLowerCase();
  if (
    lowerPath.startsWith("/api/") ||
    lowerPath.startsWith("/internal/") ||
    lowerPath === "/sitemap.xml" ||
    lowerPath === "/sitemap-index.xml" ||
    lowerPath === "/robots.txt" ||
    lowerPath === "/llms.txt" ||
    lowerPath === "/llms-full.txt"
  ) {
    return;
  }

  // 2. ESTRATEGIA: Navegación (HTML)
  if (request.mode === 'navigate') {
    // Las rutas SEO SSR prefijadas del Edge nunca deben ser interceptadas ni cacheadas por el SW.
    // Las rutas SPA de 1 segmento (/drama/, /espana/, /a24/, etc.) pasan por networkFirstSpaShell
    // para soportar fallback offline a "/" sin sobrescribir jamás la clave canónica "/".
    const isPrefixedSeoRoute =
      lowerPath.startsWith("/titulo/") ||
      lowerPath.startsWith("/genero/") ||
      lowerPath.startsWith("/pais/") ||
      lowerPath.startsWith("/estudio/") ||
      lowerPath.startsWith("/seleccion/");

    if (isPrefixedSeoRoute) {
      return;
    }

    event.respondWith(networkFirstSpaShell(request, lowerPath));
    return;
  }

  // 3. ESTRATEGIA: Imágenes de Catálogo (Posters y VIPs)
  if (lowerPath.startsWith("/posters/") || lowerPath.startsWith("/vips/")) {
    event.respondWith(cacheFirst(request, CACHE_DYNAMIC));
    return;
  }

  // 4. ESTRATEGIA: Assets Estáticos (JS, CSS, Fuentes, Iconos y Sprites SVG externos)
  if (
    request.destination === "script" ||
    request.destination === "style" ||
    request.destination === "image" ||
    request.destination === "font" ||
    lowerPath.endsWith(".svg") ||
    lowerPath === "/manifest.webmanifest"
  ) {
    event.respondWith(staleWhileRevalidate(request, CACHE_DYNAMIC));
    return;
  }

  // 5. Resto de peticiones same-origin: pasar directo a red sin contaminar caché dinámica
  return;
});

// --- 7. BACKGROUND SYNC (Sincronización en segundo plano) ---

self.addEventListener("sync", (event) => {
  if (event.tag === "sync-user-entries" || event.tag === "sync-ratings") {
    event.waitUntil(
      self.clients.matchAll({ type: "window" }).then((clients) => {
        clients.forEach((client) => client.postMessage({ type: "SYNC_PENDING_ENTRIES" }));
      })
    );
  }
});

// --- 8. MENSAJES (Activación bajo demanda) ---

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    console.log(`[SW ${VERSION}] skipWaiting recibido del cliente.`);
    self.skipWaiting();
  }
});

