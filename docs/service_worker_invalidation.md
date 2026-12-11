# Estrategia de Invalidación del Service Worker

Este documento define cómo se invalidan las cachés controladas por `public/sw.js` y qué pasos deben seguirse en cada despliegue. La regla principal es simple: el navegador solo elimina cachés antiguas cuando cambia `VERSION` en el Service Worker.

## 1. Caches Actuales

`public/sw.js` define dos namespaces versionados:

```js
const VERSION = "vYYYYMMDDHHMM"; // Inyectado automáticamente en cada `npm run build` vía plugin Vite
const CACHE_STATIC = `videoclub-static-${VERSION}`;
const CACHE_DYNAMIC = `videoclub-dynamic-${VERSION}`;
```

Cada cambio de `VERSION` crea cachés nuevas y elimina todas las cachés cuyo nombre no coincida con las dos actuales durante el evento `activate`.

## 2. Política por Tipo de Recurso

| Recurso | Estrategia | Cache / Destino | Invalidación |
| --- | --- | --- | --- |
| Navegación HTML SPA | `Network First` | `CACHE_STATIC` | Se actualiza desde red siempre que haya conexión. Fallback a caché offline. Las rutas SEO perimetrales (`/titulo/*`, `/genero/*`, `/pais/*`, `/estudio/*`, `/seleccion/*`, `/actor/*`, `/director/*` y slugs VIP) realizan un bypass directo hacia la red nativa para que Cloudflare Worker sirva su HTML SSR sin colisión con la SPA. |
| Raíz `/`, manifiesto PWA y fuente Inter | Precarga en `install` (`CRITICAL_ASSETS`) | `CACHE_STATIC` | Precarga determinista de `["/", "/manifest.webmanifest", "/assets/fonts/Inter-Variable-v41.woff2"]`. Requiere subida de `VERSION` (automatizado en el build). Los sprites e iconos SVG viajan inlined en el DOM de `index.html`. |
| JS/CSS/fuentes locales/iconos | `Stale While Revalidate` | `CACHE_DYNAMIC` | Vite genera filenames con hash; el HTML nuevo referencia assets nuevos. |
| Pósters y fotos VIP (`/posters/*`, `/vips/*`) | `Cache First` | `CACHE_DYNAMIC` | Proxyeados en edge por Cloudflare Worker con `immutable` (1 año). En cliente persisten hasta cambio de `VERSION` o expulsión FIFO (200 items). |
| Supabase RPC / Búsquedas | Memoria LRU Cliente + Edge Cache | `src/js/api.ts` / `apiCache.ts` (`lru-cache`) + Worker `/api/*` | Excluidas de SW (bypass explícito para `/api/*`). Caché en memoria cliente multiescala (`queryCache` 30 min / 300 páginas, `suggestionsCache` 5 min / 100 items, `personCache` 1 h / 50 items) con deduplicación de peticiones en vuelo (`inFlightRequests`) y respaldo perimetral de 6 h en Cloudflare. |
| App Shell SPA (`/`, Pretty URLs) | Network First sobre clave canónica `"/"` | `public/sw.js` (`networkFirstSpaShell`) | Online sirve HTML fresco; solo `"/"` actualiza la clave `"/"` en `CACHE_STATIC` (evitando duplicados y evitando que VIP SSR sobrescriba el shell). Offline cualquier Pretty URL SPA cae limpiamente a `caches.match("/")`. |
| Sprites externos (`/flags.svg`) | Precache + Stale-While-Revalidate | `public/sw.js` (`CRITICAL_ASSETS`) | Externalizado fuera de `index.html` (-23 KB) y precacheado en instalación para render offline inmediato. |
| Supabase Auth & Assets Externos | Red Directa (Navegador nativo) | Bypass de SW | Aislamiento por origen estricto (`url.origin === self.location.origin`). Las peticiones hacia `*.supabase.co` se cargan de forma nativa sin interceptación cruzada. |
| Auth / REST directo | Sin caché | Directo a red | Nunca se interceptan para evitar fugas o datos privados obsoletos. |
| Service Worker Script (`sw.js`) | Automática vía Vite | `public/sw.js` -> `dist/sw.js` | `vite.config.js` incluye un plugin (`injectSwVersion`) que reemplaza la constante `VERSION` con una marca temporal (`vYYYYMMDDHHMM`) en cada compilación. |

## 3. Cuándo y Cómo se Incrementa `VERSION`

La inyección de versión está **automatizada en el pipeline de Vite** (`vite.config.js`):

- Cada vez que ejecutas `npm run build`, el plugin `injectSwVersion` sustituye `const VERSION = "dev"` en `dist/sw.js` por una firma única basada en la fecha y hora UTC (`vYYYYMMDDHHMM`).
- Esto garantiza que en cada nuevo despliegue en producción los clientes invaliden de forma limpia y transparente las cachés anteriores de assets estáticos y App Shell.

Si deseas realizar un cambio manual durante desarrollo local sin compilación completa:
1. Puedes actualizar manualmente la cadena `VERSION` en `dist/sw.js`.

## 4. Límites y Gestión de Memoria

- **Caché Dinámica de Service Worker (`CACHE_DYNAMIC`)**: Limita imágenes y assets de Storage a unas `200` entradas mediante eliminación FIFO (`limitCacheSize`). Esta política protege dispositivos móviles con almacenamiento limitado.
- **Cachés en Memoria Cliente (`src/js/api.ts`)**: Se gestionan en la capa de datos mediante `lru-cache` diferenciando tres niveles de caducidad según la volatilidad de los datos:
  1. **`queryCache` (Páginas y Resultados del Catálogo)**: Capacidad máxima de **300 páginas**, TTL de **30 minutos** (con `updateAgeOnGet` y autopurga activa) para navegación instantánea por paginación y filtros.
  2. **`suggestionsCache` (Autocompletado de Búsqueda)**: Capacidad máxima de **100 consultas**, TTL de **5 minutos** para optimizar la escritura del usuario sin retener búsquedas pasajeras.
  3. **`personCache` (Fichas VIP de Actores / Directores)**: Capacidad máxima de **50 registros**, TTL de **1 hora** para evitar reconsultas recurrentes de biografías y filmografías.


## 5. Flujo de Activación

El Service Worker usa activación controlada bajo demanda:

- `install`: precachea `CRITICAL_ASSETS` (`/`, `/manifest.webmanifest`, `/flags.svg`, fuente Inter Variable) y queda en estado `waiting` sin interrumpir pestañas abiertas de golpe.
- `message` (`{ type: "SKIP_WAITING" }`): ejecuta `self.skipWaiting()` únicamente cuando el cliente lo solicita explícitamente (o al reabrir la sesión).
- `activate`: ejecuta `self.clients.claim()` y limpia por allowlist cualquier caché distinta de `CACHE_STATIC` y `CACHE_DYNAMIC` de la versión actual.

Implicación: un usuario puede recibir la nueva estrategia durante una sesión activa. Por eso cualquier cambio incompatible debe ir acompañado de subida de `VERSION`.

## 6. Checklist de Despliegue

Antes de desplegar:

1. Ejecuta `npm run build` (el plugin de Vite inyectará automáticamente el nuevo `VERSION` en `dist/sw.js`).
2. Comprueba en la consola la salida del build: `✓ Service Worker version injected: vYYYYMMDDHHMM in dist/sw.js`.
3. Comprueba en DevTools > Application > Service Workers que la nueva versión queda activa.
4. Comprueba en DevTools > Application > Cache Storage que solo quedan caches `videoclub-*-vYYYYMMDDHHMM` actuales tras `activate`.
5. Haz una prueba offline de navegación básica.

## 7. Riesgos Conocidos y Mitigaciones
 
 - **Pósters y Fotos VIP**: Usan `Cache First`; si se reemplaza una imagen manteniendo la misma ruta, el cliente conservará la versión antigua hasta limpieza por versión o FIFO.
 - **Aislamiento de Origen Cruzado (*Cross-World Mismatch*)**: El Service Worker restringe sus reglas de almacenamiento dinámico estrictamente a `url.origin === self.location.origin`. Esto previene que recursos externos (como la fuente Inter alojada en Supabase Storage o scripts de terceros) sean interceptados indebidamente, eliminando advertencias de discrepancia con `<link rel="preload">`.
 - **Exclusión de Peticiones no Idempotentes / Seguras**: `Auth` y `REST/RPC` directo quedan fuera de la caché del Service Worker; mantener esta excepción es obligatorio para evitar fugas, estados privados obsoletos y respetar la especificación W3C (métodos no-GET).
 
## 8. Relación con Otras Cachés y Mecanismos de Persistencia

El sistema diferencia tres niveles independientes de versionado de almacenamiento en cliente:

1. **Service Worker Cache Storage (`VERSION = "vYYYYMMDDHHMM"` en `public/sw.js` y `dist/sw.js`):**
   - Gobierna los assets estáticos del App Shell y las peticiones dinámicas de red en la Cache API del navegador.

2. **Almacén LocalStorage (`CONFIG.STORAGE_VERSION = 1` en `src/shared/constants.ts`):**
   - Gestionado por la clase envoltorio `LocalStore` en `src/js/utils.ts`.
   - Almacena preferencias simples y efímeras de interfaz (filtros seleccionados, tema claro/oscuro, contadores de onboarding).
   - No impacta ni en Cache Storage ni en IndexedDB.

3. **Almacén IndexedDB Local-First (`LOCAL_DB_VERSION = 2` en `src/js/localStore.ts`):**
   - Gestiona la base de datos transaccional `videoclub_local_db` (almacenes `user_entries` y `cached_movies`; la sincronización offline se gestiona directamente en `user_entries` mediante el índice `by_syncStatus`).
   - Posee su propio ciclo de vida e invalidación independiente.
   - **Checklist crítico:** Si se altera el esquema de los almacenes (*object stores*), índices o formato de las entidades en IndexedDB, es **obligatorio incrementar `LOCAL_DB_VERSION`** para disparar el evento `onupgradeneeded` en `indexedDB.open()`.

Si un cambio arquitectónico afecta simultáneamente a los datos locales y a los assets cacheados por el Service Worker, deben incrementarse sus respectivas versiones de forma coordinada.
