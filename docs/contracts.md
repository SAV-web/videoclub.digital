# Contratos del Sistema - VIDEOCLUB.DIGITAL

Este documento formaliza los **10 Contratos Normativos del Sistema**. Define las fronteras de datos, interfaces y reglas de negocio invariantes que deben respetar todas las capas de la aplicación: cliente SPA, capa perimetral Edge SSR (Cloudflare Workers) y backend relacional (PostgreSQL en Supabase).

> [!NOTE]
> La implementación ejecutable de estos contratos reside en [`src/js/contracts.ts`](../src/js/contracts.ts), [`src/js/types.ts`](../src/js/types.ts) y [`src/shared/`](../src/shared/).
> Documentación técnica complementaria: [DataOps & Calidad de Datos](./data_contracts.md) · [Seguridad Perimetral](./security.md) · [Invalidación del Service Worker](./service_worker_invalidation.md) · [Cloudflare Edge](../cloudflare/README.md) · [Archivo histórico de hitos](./archive/CHANGELOG_MILESTONES.md).

---

## 1. Contrato de Estado Global y Reactividad Canónica

El estado central de la aplicación (`AppState`) sigue esta estructura estricta:

```ts
interface AppState {
  currentPage: number;
  totalMovies: number;
  activeFilters: ActiveFilters;
  userMovieData: Record<number, UserMovieEntry>;
}
```

### Reglas Invariantes
1. **Normalización Defensiva:**
   - `currentPage` es siempre un entero positivo $\ge 1$. Si entra un valor inválido o $\le 0$, se normaliza a `1`.
   - `totalMovies` es siempre un entero $\ge -1$. El valor `-1` representa contractualmente *"total desconocido o en cómputo asíncrono"*.
   - `activeFilters` contiene siempre la totalidad de sus claves inicializadas; ningún consumidor asume filtros parciales.
2. **Inmutabilidad y Caché de Proxies (`state.ts`):**
   - `userMovieData` se indexa por `movieId` numérico.
   - Cada entrada `UserMovieEntry` se congela con `Object.freeze({ rating: number | null, onWatchlist: boolean })` mediante `normalizeUserMovieEntry`.
   - El motor reactivo (`makeReactive`) utiliza un `WeakMap` interno (`proxyCache`) para reutilizar referencias en $O(1)$, evitando la instanciación redundante de proxies durante iteraciones masivas de catálogo.
3. **Manejo Estándar de Errores (`AppError`):**
   - Todo error del sistema encapsula `{ name: "AppError", code: ERROR_CODES.*, message: string, cause?: unknown }`.
   - El código `ABORTED` identifica peticiones canceladas por concurrencia; el sistema descarta su propagación visual sin alertar al usuario.

---

## 2. Contrato Canónico de URLs y Jerarquía de Facetas

Toda URL en **videoclub.digital** responde a un estándar semántico legible (*Pretty URLs*) y predecible:

$$\text{https://videoclub.digital/}\{\text{persona}\}\text{/}\{\text{género}\}\text{/}\{\text{país}\}\text{/}\{\text{estudio o selección}\}\text{/}\{\text{no-género}\}\text{/}\{\text{no-país}\}\text{/}$$

### Reglas Invariantes
1. **Lectura Agnóstica al Orden (`parsePrettyPath`):**
   Los segmentos de ruta no exigen posiciones fijas. Cada segmento se contrasta contra los diccionarios cerrados del SSOT (`GENRE_SLUG_MAP`, `COUNTRY_SLUG_MAP`, `STUDIO_SLUGS`, `SELECTION_SLUGS`). Las rutas `/eeuu/drama/` y `/drama/eeuu/` son semánticamente equivalentes.
   - *Asimetría Deliberada de Países (78 Edge SSR vs. 98 en BD / 116 Canónicos SSOT):* El SSOT de la SPA (`src/shared/slugs.ts`) registra 114 países canónicos + 2 grupos regionales (`latam`, `nordic`) = 116 slugs reconocidos en cliente (cubriendo los **98 países** existentes en `public.countries` de Supabase y posibles altas futuras sin romper URLs). En cambio, el Edge SSR (`cloudflare/seo/taxonomy-types.js: ACTIVE_COUNTRIES_MAP`) expone exclusivamente **78 países activos** con filmografía contrastada en catálogo (más los 2 grupos regionales). Publicar URLs de países con 0 películas generaría páginas vacías (*Thin Content* / *Soft 404*), deteriorando el *Crawl Budget* y la autoridad SEO del dominio.
2. **Parámetros de Búsqueda y Alias Soportados:**
   - `year`: Rango numérico (`"1995"`, `"1990-2005"`, `"2011-"`, `"-1970"`), acotado a `[CONFIG.YEAR_MIN, CONFIG.YEAR_MAX]` (ej. 1900 a año en curso).
     - *Distinción de contrato:* `CONFIG.YEAR_MIN = 1900` acota la barra deslizadora y filtros URL para optimizar la ergonomía de navegación comercial; la prueba de integridad de datos en PostgreSQL (`movies_year_range_valid`) admite desde 1888 (*Roundhay Garden Scene*) hasta 2100 para preservar obras pioneras del cine sin truncar la base de datos.
   - `sort` (alias `orden`): Slugs amigables (`recientes`, `antiguas`, `nota-fa`, `nota-imdb`, `votos-fa`, `votos-imdb`) o crudos (`year,desc`...). Si es desconocido, cae a `relevance,asc`.
   - `search` (alias `buscar`, `q`): Cadena de texto libre normalizada con `.trim()` y acotada a `80` caracteres (`SEARCH_INPUT_MAX_LENGTHS` en `src/shared/constants.ts`, junto con `50` para `director`/`actor`, `30` para `country` y `25` para `genre`).
   - `type`: Modo de medio restringido a `'all' | 'movies' | 'series'`.
   - `p` (alias `page`): Entero finito $\ge 1$.
   - `list`: Modo de lista privada (`'rated' | 'watchlist' | 'mixed'`).
3. **Purga de Parámetros en Rutas SEO Perimetrales:**
   Cualquier acceso directo a rutas indexables (`/titulo/:slug/`, `/genero/:slug/`, `/:vip-slug/`) acompañado de query strings innecesarias ejecuta una redirección HTTP 301 en el Edge hacia la URL canónica limpia con barra final.
4. **Directivas Robots Deterministas:**
   - Vistas públicas y canónicas: `index, follow, max-image-preview:large`.
   - Vistas privadas (`?list=...`) o búsquedas libres (`?search=...`): `noindex, follow`.

---

## 3. Contrato de Filtros de Catálogo y Menú Lateral (Sidebar)

### Reglas Invariantes
1. **Exclusividad Semántica y Cruce VIP:**
   - Las personas (`director`, `actor`, `actor2`) son excluyentes con cualquier faceta de catálogo (género, país, selección, estudio, exclusiones, año y tipo de medio). Activar una persona en solitario purga las facetas incompatibles y notifica al usuario (`notifyRemovedPersonIncompatibleFilters`).
   - **Cruce de hasta 2 personas VIP (`+`):** Cuando ya hay 1 persona VIP activa, se permite combinar una segunda persona de `VIP_SLUGS` en dos modalidades estrictas: **Director + Actor** o **Actor + Actor** (nunca 2 Directores, ni la misma persona consigo misma como director y actor, ni más de 2 personas). El primer VIP elegido (`primaryPersonRole`) conserva el primer puesto tanto en la ficha doble (`.dual-vip-card`), en la barra de estado móvil (`ui.ts`), en los metadatos SEO (`seo.ts`) y en la ruta base (`/:vip-slug/`), y actúa como ancla; pulsar cualquiera de los dos retratos de la ficha doble abre la filmografía exclusiva de esa persona. Si ya hay 2 personas VIP activas, pulsar `+` en otro VIP compatible sustituye siempre al segundo VIP (añadiendo `?actor=`, `?director=` o `?actor2=` según corresponda, `noindex`), y `syncActivePersonCollaborators` carga también los colaboradores del primer VIP al entrar directamente con 2 VIPs activos. Tanto en los acordeones del menú lateral como en el autocompletado, el `+` se muestra de forma uniforme cuando existe coincidencia real (`>= 1` obra en común) con el primer VIP.
   - `selection` y `studio` son mutuamente excluyentes entre sí (ambos compiten por la cabecera VIP destacada).
2. **Piscinas Curadas Estáticas a 0 ms (Zero Network Discovery):**
   Los acordeones de sugerencias de directores y actores en el menú lateral se alimentan de listas estáticas normativas (`CURATED_DIRECTORS` y `CURATED_ACTORS`) en `src/shared/constants.ts` (100 cineastas mundiales consolidados). No se emiten consultas RPC de descubrimiento dinámico en la apertura del menú.
3. **Tolerancia Diacrítica, Iniciales sin Punto y Ranking por Palabra en Autocompletado:**
   El motor de búsqueda y autocompletado normaliza las entradas retirando acentos y permitiendo búsquedas de nombres compuestos tanto con puntos como con espacios (`"j. j. abrams"` $\equiv$ `"j j abrams"`). Las RPCs de sugerencias (`get_actor_suggestions` y `get_director_suggestions`) ordenan prioritariamente por nivel de coincidencia sobre palabras completas o prefijos de palabra (sin priorizar nombres de pila sobre apellidos) y, dentro de cada nivel, por número de obras en catálogo (`movie_count DESC`).
4. **Recomendación Aleatoria Global ("Sorpréndeme"):**
   El botón `#play-button` ("Sorpréndeme") selecciona una obra aleatoria entre el total de resultados coincidentes con los filtros activos (`appState.totalMovies`). Si el resultado está pintado en la cuadrícula actual, ejecuta un *fast-path* a 0 ms con scroll y auto-apertura del modal. Si está en una página remota, realiza una consulta RPC ligera con offset aleatorio (`getMoviesPage({ page: randomPage, pageSize: 1 })`), abriendo inmediatamente la ficha sin vibraciones ni latencias intrusivas.

---

## 4. Contrato de Daily Showcase y Barajado Determinista

La ordenación por defecto del catálogo (*"Orden"* / `relevance,asc`) implementa serendipia rotativa controlada mediante la función PL/pgSQL `search_movies_offset`.

### Reglas Invariantes
1. **Semilla Temporal Canónica:**
   $$\text{seed} = (\text{CURRENT\_TIMESTAMP AT TIME ZONE 'Europe/Madrid'})::\text{date}::\text{text}$$
   La rotación se actualiza a las 00:00:00 hora peninsular española, garantizando paridad global instantánea.
2. **Dispersión Pseudoaleatoria Uniforme:**
   $$\text{rank\_hash}(m) = \operatorname{hashtext}(m.\text{id}::\text{text} \mathbin{\Vert} \text{seed})$$
3. **Ordenación Bi-Nivel (Two-Tier SQL Order) y Umbral 378:**
   - **Tier 0 (Ventana de Excelencia - 378 títulos):** Barajado diario determinista entre las 378 mejores películas (`threshold = 378`, históricamente originado como mínimo común múltiplo de cuadrículas de 42 y 54 ítems: $9 \times 42 = 7 \times 54 = 378$).
     - *Comportamiento en Modo Muro (72 ítems/página):* Las primeras 5 páginas ($5 \times 72 = 360$) pertenecen íntegramente al Tier 0. La página 6 cruza la frontera de forma determinista y sin duplicados (18 títulos barajados del Tier 0 y 54 títulos ordenados por mérito natural del Tier 1), preservando paginación sin saltos ni omisiones.
   - **Tier 1 (Catálogo General):** Los títulos restantes a partir del umbral 378 preservan orden riguroso por mérito natural (`natural_rank ASC`).
4. **Paginación Determinista y Límites Dinámicos (`baseLimit + 2`):**
   - La navegación entre páginas consecutivas (`0..42`, `42..84`...) no requiere sesiones ni almacenamiento temporal; garantiza cero duplicados y cero omisiones.
   - **Absorción de Páginas Huérfanas y Slots VIP:** Los límites dinámicos (`DYNAMIC_PAGE_SIZE_LIMIT = 44` en modo normal y `WALL_MODE_DYNAMIC_PAGE_SIZE_LIMIT = 74` en Modo Muro, equivalentes a `baseLimit + 2`) cumplen una doble función arquitectónica:
     1. *Absorción de cola huérfana (`getAdjustedTotalPages`):* Si el remanente de películas de la última página es $\le 2$ ítems (`lastPageSlots <= 2`), estos se absorben en la penúltima página evitando páginas finales desiertas de 1 o 2 películas.
     2. *Compensación de Slot VIP #0:* En la página 1 con ficha VIP inyectada en posición `0`, el cliente solicita hasta `baseLimit + 2` para mantener la cuadrícula completa de películas sin alterar el offset secuencial de la página 2 en adelante.

---

## 5. Contrato de Respuestas de API y Conteo Desacoplado

Las respuestas del catálogo cumplen la interfaz `ApiResponse`:

```ts
interface ApiResponse {
  total: number;
  items: MappedMovie[];
  aborted?: true;
}
```

### Reglas Invariantes
1. **Desacoplamiento de Conteo (Pintar Primero → Contar Después) y Deduplicación In-Flight:**
   La carga inicial de catálogo se ejecuta con `get_count = false`. La API entrega inmediatamente las películas de la primera página con `total = -1`. La interfaz retira `.is-fetching` y `aria-busy` devolviendo el control al usuario de inmediato, mientras una segunda solicitud no bloqueante calcula y actualiza el total atómicamente (`applyResolvedTotal`). En paralelo, `fetchMovies` reutiliza `inFlightRequests` por clave canónica y protege esa cola evitando registrar promesas liquidadas síncronamente o con `AbortSignal` ya cancelado.
2. **Fast-Path de Portada Limpia (~2 ms):**
   Cuando el catálogo se consulta sin filtros ni búsquedas en orden de relevancia, la función SQL ejecuta un atajo mediante *Index-Only Scan*, devolviendo el total global (`SELECT count(*) FROM public.movies`) en ~2 ms sin escanear los ~15.000 títulos (14.500+ activos).
3. **Carga Diferida del SDK de Supabase (Lazy Auth) y Presupuesto de Bundle:**
   Visitantes anónimos interactúan con el catálogo mediante el endpoint HTTP nativo `/api/rpc/search_movies_offset`. El SDK pesado de Supabase (`@supabase/supabase-js`), las modales y lógica UI de autenticación (`auth.ts` + `templates/authModal.ts`, desacoplados del acceso mínimo a token/sesión en `authSession.ts` y del evaluador NIST en `passwordStrength.ts`) y el perfil se descargan bajo demanda. El **bundle crítico JS inicial** (suma de `<script type="module">` y `<link rel="modulepreload">` declarados en `dist/index.html`) se mantiene por debajo de **60 KB gzipped** y queda vigilado automáticamente al final de `npm run build` mediante `scripts/check-spa-budget.mjs`.

---

## 6. Contrato de Datos de Usuario y Sincronización Local-First (SWR)

Los datos de seguimiento y notas personales del usuario se rigen por la arquitectura *Local-First*:

### Reglas Invariantes
1. **Latencia Cero en Escritura:**
   Toda acción (valorar con estrellas, añadir a Watchlist, redactar micro-crítica privada de hasta 280 caracteres) muta sincrónicamente el estado en memoria (`state.userMovieData`) y la base de datos local IndexedDB (`localStore.ts`).
2. **Sincronización en Segundo Plano:**
   Las mutaciones encolan tareas de sincronización asíncrona hacia Supabase (`syncManager.ts`). Si el usuario carece de conexión, las operaciones persisten con estado `dirty` hasta su reanudación.
3. **Reconciliación Suave en Caliente (SWR Revalidation):**
   En "Mi Lista", la interfaz se pinta inmediatamente desde IndexedDB. Si la revalidación en segundo plano detecta diferencias remotas reales (películas añadidas/eliminadas o notas modificadas desde otro dispositivo), fusiona las entradas en IndexedDB mediante `mergeRemoteEntries` con `syncStatus: "synced"` (respetando LWW y evitando re-subidas redundantes de entradas "dirty"), actualiza la caché y emite `userDataUpdated` / `myList:revalidated` para refrescar suavemente el grid sin bloquear la navegación.
4. **Exclusividad Mutua entre Nota y Watchlist:**
   Puntuar una película la retira automáticamente de la Watchlist (`resolveWatchlistMutationOnRate`). Añadir una película a la Watchlist elimina su puntuación previa (`resolveRatingMutationOnWatchlist`). Las micro-críticas privadas (`note`) son independientes y coexisten con ambos estados.
5. **Retención Local Segura (MAX_CACHED_MOVIES = 3500 y Escudo de Inmunidad):**
   El almacén `cached_movies` en IndexedDB purga títulos mediante política LRU al superar las 3.500 fichas. Las obras pertenecientes a la colección activa del usuario (`user_entries` con valoración, en watchlist o con micro-crítica privada `note`) cuentan con un *Escudo de Inmunidad* permanente (*Pinning Shield*), impidiendo su desalojo de la memoria local y garantizando resolución a 0 ms y modo offline para usuarios cinéfilos con miles de títulos.
6. **Importación y Exportación Bidireccional de Colección (CSV):**
   El modal de Perfil permite tanto la exportación como la importación atómica en lote de la colección del usuario (`movie_id, rating, on_watchlist, note`). La exportación genera un CSV compatible con RFC 4180 con BOM UTF-8, enriquecimiento de títulos y campos multilínea escapados. La ingesta valida los esquemas mediante `parseCsvRows`, reconoce sinónimos de notas y valoraciones, persiste atómicamente en IndexedDB en lote (`saveLocalEntriesBatch`) con estado `dirty` preservando datos complementarios preexistentes, actualiza sincrónicamente el estado reactivo (`state.setUserMovieData`) y programa la sincronización asíncrona hacia Supabase (`scheduleSync()`), garantizando la regla de exclusividad mutua entre valoración y watchlist.

---

## 7. Contrato de Entidades VIP (Personas, Colecciones, Estudios)

### Reglas Invariantes
1. **Inyección en Posición 0:**
   Al filtrar por una entidad VIP, la ficha biográfica o corporativa se inserta en el índice `0` de la primera página, empujando la primera película a la posición `1`.
2. **Cálculo de Paginación y Offset Seguro:**
   La condición VIP de un autor se resuelve con certeza antes de solicitar el catálogo. Si la persona no es VIP, el tamaño de página y offset operan de forma estándar, impidiendo saltos o duplicaciones de películas entre la página 1 y 2.
3. **Soporte de Doble Rol (Director / Actor):**
   Si una persona cuenta con obras en ambos roles (`people.type` `'AD'` o `'DA'`), se presenta la insignia interactiva `(D)` o `(A)`. La alternancia permuta la filmografía en el cliente mediante CSS (`display: contents` / `display: none`) con URL canónica única y 0 ms de latencia.
4. **Paridad Cromática y Coherencia Corporativa (*Quiet Luxury*):**
   Las fichas VIP (`.person-card`, `.collection-card`, `.studio-card`) comparten exactamente el mismo fondo de superficie que las fichas de película (`background-color: var(--color-surface-1)`) y perfilan su contorno con el acento corporativo de la marca (`var(--color-accent)`), eliminando oros discordantes.
5. **Ficha VIP Dual (Cruce de 2 VIPs):**
   Cuando están activas 2 personas VIP compatibles y el cruce devuelve resultados en página 1, el slot `0` presenta `.dual-vip-card` (`createDualPersonCardElement`): collage diagonal escalonado de ambos retratos `4 / 5` sin texto al pie, sin giro ni modal, aplicando exactamente el mismo descuento de `1` slot en página 1 y compensación `offset - 1` a partir de la página 2. Si cualquiera de las dos personas carece de condición VIP (`vip = 0`), la ficha dual se omite.

---

## 8. Contrato de Paridad Perimetral Edge SSR ↔ SPA

El Cloudflare Worker (`cloudflare/worker.js`) y el cliente SPA comparten paridad visual y de marcado 1:1.

### Reglas Invariantes
1. **Coherencia Cromática en Arranque:**
   El HTML generado en el Edge evalúa la preferencia de color (`theme=dark/light` en cookie o `prefers-color-scheme`) e inyecta la clase `dark-mode` en `<html>` antes de entregar el documento, erradicando destellos de modo claro/oscuro (Anti-FOUC).
2. **Marcado Estructurado JSON-LD Aislado:**
   Durante la navegación SPA, no se regeneran esquemas JSON-LD masivos en cada filtro para no saturar el hilo principal. La inyección de metadatos estructurados en cliente se programa en periodos de inactividad (`requestIdleCallback`).
3. **Proxy Perimetral Inmutable de Imágenes:**
   Las rutas `/posters/*` y `/vips/*` se sirven desde el Worker con cabeceras `Cache-Control: public, max-age=31536000, immutable`, descargando el egress de Supabase Storage.
4. **Caché Perimetral de Catálogo RPC con Partición Temporal de Madrid:**
   Las respuestas de catálogo público (`/api/rpc/search_movies_offset`) se cachean en el Edge durante 6 horas (`public, max-age=0, s-maxage=21600, stale-while-revalidate=86400`). La clave de caché particiona con la fecha de Madrid (`d=YYYY-MM-DD`), garantizando rotación automática a medianoche sin desincronización en el Daily Showcase. Las solicitudes autenticadas con JWT de usuario hacen bypass directo con `no-store, private`.
5. **Negociación de Contenido Markdown para Agentes de IA (GEO - Generative Engine Optimization):**
   Las rutas de películas (`/titulo/:slug/`), personas VIP (`/:vip-slug/`) y taxonomías prefijadas (`/genero/:slug/`, `/pais/:slug/`, `/estudio/:slug/`, `/seleccion/:slug/`) soportan negociación de contenido ante la cabecera HTTP `Accept: text/markdown` (y `text/plain`). El Worker entrega una ficha o catálogo estructurado limpio de alta densidad semántica (<1-3 KB en lugar de 25-40 KB de HTML) con `Content-Type: text/markdown; charset=utf-8`, `Cache-Control: public, s-maxage=604800, stale-while-revalidate=86400`, `Vary: Accept`, enlace canónico y estimación de tokens (`x-markdown-tokens`). La clave interna de caché perimetral se particiona con el prefijo sintético `/_edge_cache/md/...`, impidiendo el envenenamiento de caché hacia navegadores ordinarios (`text/html`).

---

## 9. Contrato de Vista Rápida (Modal) y Ficha Técnica

La modal de detalle cinemático (`src/js/components/modal/`) implementa una experiencia inmersiva adaptada a tres modos de pantalla:

```
- Escritorio (> 768px): Modal flotante centrada con columna multimedia fija y ficha técnica en scroll nativo.
- Móvil Vertical (<= 768px): Bottom Sheet a pantalla completa con gesto táctil de cierre (swipe down).
- Móvil Apaisado (Landscape): Disposición horizontal con columnas desacopladas y scroll independiente.
```

### Reglas Invariantes
1. **Tipografía del Año sin Punto:**
   El año cinematográfico se formatea siempre como bloque numérico limpio de cuatro dígitos (`1994`) sin puntos de millar, conforme al estándar de catálogos cinematográficos y directrices ortográficas de la RAE.
2. **Espaciado No Colapsable en Miniseries `(M)`:**
   Cuando una obra es miniserie, el indicador `(M)` (ej. `2019 (M)`) mantiene un espacio garantizado respecto al año. Para evitar el colapso de espacios en Flexbox (`[data-template="year"]`), el renderizador inyecta obligatoriamente un espacio no divisible (`\u00A0(M)` en DOM, `&nbsp;(M)` en SSR) y la regla CSS `white-space: pre`.
3. **Rótulos de Metadatos en Versalitas:**
   Los encabezados de datos conservan tipografía editorial en versalitas (`font-variant: small-caps; letter-spacing: 0.12em;`) y punto ortográfico (`Género.`, `Reparto.`, `Sinopsis.`).
4. **Rendimiento de Scroll GPU y Cero Enmascaramiento:**
   En dispositivos móviles se desactiva `backdrop-filter` para evitar sobrecarga en GPU durante gestos táctiles, empleando fondos sólidos de alta densidad (`rgba(0, 0, 0, 0.68)`).
5. **Gestión Diferenciada de Historial en Modales (Móvil vs. Escritorio):**
   Todas las modales de la aplicación (Película/Persona, Login/Auth, Perfil y Legal) coordinan su integración con la History API mediante los *helpers* centralizados en `src/js/ui.ts` (`isMobileHistoryContext`, `pushModalHistoryState`, `popModalHistoryState`):
   - **Móvil / Táctil (`max-width: 768px` o `pointer: coarse`):** Al abrir una modal se inserta una entrada `{ modalOpen: true }` en `window.history` para que el gesto o botón físico **"Atrás"** cierre únicamente la modal sin retroceder a la página o filtro anterior.
   - **Escritorio:** No se invoca `pushState` al abrir modales, evitando entradas muertas en la pila de historial y garantizando que la flecha de **"Adelante"** del navegador no se active innecesariamente tras cerrarlas.
6. **Cruce VIP en Ficha Técnica (`+`) y Controles Táctiles en Móvil:**
   - **Escritorio:** Los enlaces de director y reparto en vista rápida muestran su botón flotante `+` al pasar el cursor y desplazan inline la coma adyacente (`left: 15px`) pegada al `+`, impidiendo tanto mover al siguiente actor como generar comas huérfanas al inicio de línea (`.modal-person-tail`).
   - **Móvil / Táctil (`hover: none` y `pointer: coarse`):** Para evitar saturación de botones junto a todo el reparto, los `+` individuales de los actores permanecen colapsados por defecto; cuando existe al menos un actor VIP combinable, se inserta un único control `+` entre `"Reparto."` y el primer actor (`.modal-cast-combine-toggle`) que alterna a `-` y despliega los `+` del reparto bajo demanda. Además, los `+` visibles en táctil (director y reparto expandido) reservan `padding-right: 21px` dentro del propio enlace (`.modal-person-item:has(.modal-person-combine-btn) > a`) y se anclan en `position: absolute` sobre `.modal-person-anchor` (`\2060` en `::before`), permitiendo partir nombres largos entre palabras sin dejar nunca un `+` huérfano al inicio de línea.
7. **Transición Hero FLIP mediante WAAPI y Aislamiento CSS (`modal.ts` / `modal.css`):**
   - `openModal` y `closeModal` (`src/js/components/modal.ts`) animan la modal mediante **Web Animations API** (`modal.animate(...)`) actuando exclusivamente sobre propiedades compuestas independientes (`translate`, `scale`, `opacity`) y respetando `prefers-reduced-motion`.
   - **Restricción estricta en `src/css/components/modal.css`:** `.quick-view-modal` reserva `transform` únicamente para el posicionamiento/centrado (`translate(-50%, -50%)` en escritorio/apaisado y `translate(-50%, 0)` en móvil vertical) y **no debe añadir propiedades `transition` CSS** sobre `transform`, `opacity` ni `visibility` que colisionen con WAAPI.
   - **Higiene de Reapertura y Cero *Forced Reflow*:** `openModal` reinicia `content.scrollTop = 0` antes de mutar clases o poblar el DOM; si se reabre durante un cierre en curso (`isClosingModalInProgress`), cancela `activeModalAnimation`, invalida RAFs/listeners mediante `modalLifecycleGen` y limpia las propiedades inline (`transform`, `translate`, `scale`, `opacity`).

---

## 10. Contrato de Rendimiento Geométrico, Modo Muro y Delegación de Eventos

### Reglas Invariantes
1. **Estabilidad Geométrica Absoluta (CLS = 0):**
   Los esqueletos de carga (`.skeleton-card`) y las tarjetas renderizadas (`.movie-card`) poseen idéntica relación de aspecto matemática:
   - Modo Exploración normal: `aspect-ratio: 500 / 950`.
   - Modo Muro 2D (`body.rotation-disabled`): `aspect-ratio: 2 / 3`.
2. **Aplanamiento 2D en Modo Muro:**
   Al desactivar la rotación manual (Modo Muro), las tarjetas eliminan sus caras traseras del árbol de renderizado (`display: none !important`), declaran `perspective: none` y `transform-style: flat`. La GPU gestiona el grid como un lienzo 2D plano, garantizando 60-120 FPS estables.
3. **Delegación Global de Eventos (Event Bubbling):**
   Las tarjetas no registran escuchadores individuales `click` ni de puntuación. `#grid-container` y `#quick-view-content` gestionan todas las interacciones de forma centralizada mediante delegación en el contenedor raíz, permitiendo reciclar nodos DOM con `replaceChildren` sin fugas de memoria.
4. **Indicador Minimalista de Orden en Subheader Móvil:**
   En vista móvil, la barra de estado bajo la cabecera sustituye el texto `"orden"` por la flecha direccional `↓` (`renderStatusBar` en `ui.ts`), optimizando el espacio horizontal sin saturar la línea de metadatos de recuento.
5. **Atajos de Teclado Globales (Power-User Hotkeys):**
   El sistema escucha en `document` un mapa ergonómico de atajos rápidos de escritorio: `b` o `Ctrl+K` / `Cmd+K` para enfocar y seleccionar el buscador (`#search-input`), `m` para alternar el Modo Muro (`toggleRotationMode`), `s` o `[` para replegar/desplegar la barra lateral (`toggleDesktopSidebar` o `openMobileDrawer`), y `r` para activar una recomendación aleatoria global (*"Sorpréndeme"*).
   - **Barrera de Modales:** Si `document.body` tiene la clase `.modal-open`, los atajos de catálogo se suspenden de inmediato para no interferir con las modales.
   - **Barrera de Entradas Editables:** Si el foco reside en `input`, `textarea`, `select` o `isContentEditable`, los atajos alfabéticos se omiten permitiendo escritura ordinaria.
   - **Protección de Modificadores de SO:** Los atajos de una sola letra (`b`, `m`, `s`, `r`) se bloquean si `ctrlKey`, `metaKey` o `altKey` están activos, impidiendo colisiones con funciones nativas del navegador como recargar página (`Ctrl+R` / `Cmd+R`).
    - **Unificación de Listener Escape:** La tecla `Escape` para cerrar el cajón lateral móvil se gestiona dentro del mismo escuchador de `initGlobalHotkeys`, evitando la proliferación de escuchadores globales `keydown` duplicados en `document`.
6. **Navegación Fluida (*In-Flight Stale Grid*) y BFCache Intra-SPA (`gridViewCache`):**
   - Al navegar con contenido ya visible (`hasExistingContent`), se conserva temporalmente el grid previo con `.is-fetching` y `aria-busy="true"` hasta sustituirlo en una única operación, reservando los esqueletos para carga en frío o latencias de red.
   - En retroceso/avance (`popstate`), `renderEngine.ts` mantiene un caché LRU de hasta 8 vistas (`gridViewCache`, TTL 15 min) con los nodos DOM reales (`captureGridNodes`/`restoreGridNodes`), evitando reconstruir tarjetas ni re-decodificar pósters ya cargados.
7. **Camino Crítico LCP, *Resource Hints* y Aislamiento DOM:**
   - Solo la primera carátula visible (VIP #0 o primera película) usa `fetchpriority="high"` y `loading="eager"`, reutilizando un único `<link data-lcp-preload="true">` en `<head>` sin acumulaciones.
   - `index.html` emplea `dns-prefetch` (no `preconnect`) para el dominio de Supabase, evitando abrir conexiones TLS ociosas en arranque cuando el catálogo inicial se sirve vía proxy Edge `/api/rpc/*`.
   - Separación estricta entre lecturas geométricas (`getBoundingClientRect`, `scrollY`, caché `preMutationScrollY` en `renderEngine.ts`) y escrituras en lote para evitar *Layout Thrashing* (*Forced Reflow*), junto con saneamiento en una sola pasada en `shapeRawMovieRow` (`api.ts`) sin clonados ni operadores `delete` redundantes.
8. **Aislamiento CSS de Tarjetas, *Lazy Flip* y Bloqueo de Hover en Scroll:**
   - `.movie-card:not(.is-quick-view)` en `src/css/components/card.css` declara `contain: layout style`, `content-visibility: auto` y `contain-intrinsic-size` (`auto 160px 304px` en exploración y `auto 105px 158px` en Modo Muro) para omitir diseño y pintado fuera de *viewport*.
   - La cara trasera de exploración reside en `<template id="movie-card-back-template">` (`index.html`) y se hidrata bajo demanda (`ensureCardBackHydrated` en `cardElement.ts`) en lugar de duplicarse en las 42 tarjetas iniciales.
   - Durante el desplazamiento activo, `src/js/scrollWatcher.ts` añade `body.is-scrolling` (retirado tras `120 ms` de reposo) para anular `transform` y `outline` de `:hover` en puntero fino (`card.css`).
9. **Prefetch Predictivo por Scroll e Intención de Navegación:**
   - `scrollWatcher.ts` guarda la posición de scroll tras `200 ms` de inactividad y lanza `prefetchNextPage` (`ui.ts`) si `scrollPos / docHeight > 0.7`; `main.ts` anticipa igualmente la página siguiente mediante `pointerenter`/`focusin` sobre `#header-next-btn` o los enlaces de paginación. En escritorio (`pointer: fine`), la página `+2` se pre-carga en segundo plano con retardo (`1500 ms`) dentro de `runWhenIdle`.
