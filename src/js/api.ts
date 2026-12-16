/// <reference types="vite/client" />

// =================================================================
//          EL MENSAJERO (API, Base de Datos y Caché)
// =================================================================
// Pide los datos a Supabase, pero usa memoria (Caché LRU) para 
// recordar lo que ya ha descargado y no pedirlo dos veces.
// =================================================================

import { CONFIG, IGNORED_ACTORS_SET } from "./constants.js";
import { LRUCache } from "lru-cache";
import { createAbortableRequest, normalizeText, parseYearRangeRaw } from "./utils.js";

import {
  ERROR_CODES,
  createAppError,
  isAbortError,
  normalizeMovieQuery,
  normalizeMoviesResponse,
  toAppError,
  toSlug,
} from "./contracts.js";
import { ActiveFilters, ApiResponse, PersonDetails, MappedMovie } from "./types.js";
import { OFFICIAL_GENRES, GENRE_SYNONYMS, GENRE_SLUG_MAP, COUNTRY_SLUG_MAP } from "../shared/slugs.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabase } from "./supabaseClient.js";
import {
  queryCache,
  createCanonicalCacheKey,
  shapeRawMovieRow,
  shapeAndMapRawMovieRow,
} from "./apiCache.js";

// PERF-05: Carga diferida de myListApi.ts (y su árbol localStore/syncManager) fuera del bundle crítico inicial
let myListApiPromise: Promise<typeof import("./myListApi.js")> | null = null;
function loadMyListApi(): Promise<typeof import("./myListApi.js")> {
  if (!myListApiPromise) {
    myListApiPromise = import("./myListApi.js");
  }
  return myListApiPromise;
}

export function invalidateMyListQueryCache(): void {
  if (myListApiPromise) {
    void myListApiPromise.then((m) => m.invalidateMyListQueryCache());
  }
}

export async function getLocalMyListResponse(
  ...args: Parameters<typeof import("./myListApi.js")["getLocalMyListResponse"]>
): ReturnType<typeof import("./myListApi.js")["getLocalMyListResponse"]> {
  const mod = await loadMyListApi();
  return mod.getLocalMyListResponse(...args);
}

export async function revalidateMyListInBackground(
  ...args: Parameters<typeof import("./myListApi.js")["revalidateMyListInBackground"]>
): Promise<void> {
  const mod = await loadMyListApi();
  await mod.revalidateMyListInBackground(...args);
}

export function scheduleMyListBackgroundRevalidation(
  ...args: Parameters<typeof import("./myListApi.js")["scheduleMyListBackgroundRevalidation"]>
): void {
  void loadMyListApi().then((m) => m.scheduleMyListBackgroundRevalidation(...args));
}

// Re-exportamos API cohesiva para preservar compatibilidad total con módulos y tests existentes
export {
  getSupabase,
  queryCache,
  createCanonicalCacheKey,
  shapeRawMovieRow,
};

// --- SISTEMA DE CACHÉ ---

// TTL corto (5 min): optimiza la escritura repetitiva sin consumir mucha memoria.
const suggestionsCache = new LRUCache<string, string[]>({
  max: 100,
  ttl: 1000 * 60 * 5,
});

// --- 3. PREPARAR DATOS Y LLAVES ---

export const parseYearRange = (y: string | null | undefined): { start: number | null; end: number | null } => {
  if (!y) return { start: null, end: null };
  const [min, max] = parseYearRangeRaw(y);
  return {
    start: min <= CONFIG.YEAR_MIN ? null : min,
    end: max >= CONFIG.YEAR_MAX ? null : max
  };
};

// Traduce lo que pide el usuario al idioma que entiende el servidor SQL
export function stateToRpcParams(
  activeFilters: ActiveFilters,
  currentPage: number,
  pageSize: number,
  requestCount: boolean,
  explicitOffset: number | null
): Record<string, unknown> {
  const { start: yearStart, end: yearEnd } = parseYearRange(activeFilters.year);
  const [sortField = "relevance", sortDirection = "asc"] = (activeFilters.sort || "relevance,asc").split(",");
  const offset = explicitOffset !== null ? explicitOffset : (currentPage - 1) * pageSize;

  return {
    search_term: activeFilters.searchTerm || null,
    genre_name: activeFilters.genre ? activeFilters.genre.trim() || null : null,
    p_year_start: yearStart,
    p_year_end: yearEnd,
    country_name: activeFilters.country || null,
    p_country_codes: null,
    director_name: activeFilters.director || null,
    actor_name: activeFilters.actor || null,
    ...(activeFilters.actor2 ? { actor_name_2: activeFilters.actor2 } : {}),
    media_type: activeFilters.mediaType || "all",
    p_selection_code: activeFilters.selection || null,
    p_studio_code: activeFilters.studio || null,
    excluded_genres: activeFilters.excludedGenres && activeFilters.excludedGenres.length > 0 ? activeFilters.excludedGenres : null,
    excluded_countries: activeFilters.excludedCountries && activeFilters.excludedCountries.length > 0 ? activeFilters.excludedCountries : null,
    sort_field: sortField,
    sort_direction: sortDirection,
    page_limit: (pageSize && pageSize > 0) ? pageSize : 42,
    page_offset: offset,
    get_count: requestCount
  };
}

// Evita que pidamos exactamente los mismos datos a la BD dos veces al mismo tiempo
const inFlightRequests = new Map<string, Promise<ApiResponse>>();


/**
 * Determina si estamos en navegador real (no en entorno de tests Node con mocks de Supabase)
 * para enrutar lecturas públicas a través de los proxies Edge cacheados (/api/*)
 * sin descargar el SDK pesado de @supabase/supabase-js (Lazy Auth).
 */
function canUseEdgeApi(): boolean {
  const globalProc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } })?.process;
  const isBrowser = typeof window !== "undefined" && typeof window.fetch === "function";
  const isTest = Boolean(globalProc?.env?.NODE_ENV === "test") || Boolean((globalThis as unknown as Record<string, unknown>)?._isTestEnv);
  return isBrowser && !isTest;
}

async function fetchEdgeRestJson<T>(
  table: "people" | "studios" | "selections" | "movies",
  params: URLSearchParams,
  signal?: AbortSignal | null
): Promise<{ ok: true; data: T } | { ok: false }> {
  const response = await fetch(`/api/rest/${table}?${params.toString()}`, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "apikey": CONFIG.SUPABASE_ANON_KEY,
    },
    signal: signal ?? undefined,
  });
  if (!response.ok) return { ok: false };
  const data = (await response.json()) as T;
  return { ok: true, data };
}

interface InitialCatalogPrefetch {
  body: string;
  promise: Promise<unknown>;
}

/**
 * Consume una sola vez la petición inicial paralelizada desde index.html (PERF-02)
 * solo si el cuerpo JSON canónico coincide al 100% con los parámetros actuales.
 */
async function consumeInitialCatalogPrefetch(
  serializedBody: string,
  signal?: AbortSignal | null
): Promise<unknown | null> {
  if (typeof window === "undefined") return null;
  const win = window as Window & { __vcInitialCatalog?: InitialCatalogPrefetch };
  const prefetched = win.__vcInitialCatalog;
  if (!prefetched) return null;

  // One-shot: liberar referencia global de inmediato para evitar retención de memoria
  delete win.__vcInitialCatalog;
  if (prefetched.body !== serializedBody) return null;

  const data = await prefetched.promise;
  if (signal?.aborted) {
    throw { name: "AbortError" };
  }
  return data ?? null;
}

/**
 * Invoca el motor de búsqueda del catálogo público utilizando el endpoint perimetral
 * optimizado con Edge Caching (/api/rpc/search_movies_offset) cuando se ejecuta en el navegador.
 * Dispone de fallback resiliente transparente hacia Supabase SDK directo en caso de error o tests.
 */
async function executeCatalogRpc(
  rpcParams: Record<string, unknown>,
  signal?: AbortSignal | null,
  passedSupabase?: SupabaseClient | null
): Promise<{ data: unknown; error: unknown }> {
  if (canUseEdgeApi()) {
    try {
      const serializedBody = JSON.stringify(rpcParams);
      const prefetchedData = await consumeInitialCatalogPrefetch(serializedBody, signal);
      if (prefetchedData) {
        return { data: prefetchedData, error: null };
      }

      const response = await fetch("/api/rpc/search_movies_offset", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CONFIG.SUPABASE_ANON_KEY,
        },
        body: serializedBody,
        signal: signal ?? undefined,
      });

      if (response.ok) {
        const data: unknown = await response.json();
        return { data, error: null };
      }
    } catch (e: unknown) {
      if (signal?.aborted || isAbortError(e, signal) || (e instanceof Error && e.name === "AbortError")) {
        throw { name: "AbortError" };
      }
    }
  }

  const supabase = passedSupabase || await getSupabase();
  let query = supabase.rpc("search_movies_offset", rpcParams);
  if (signal) query = query.abortSignal(signal);
  return await query;
}

// Trae las películas principales para pintar el muro
export function fetchMovies(
  activeFilters: Partial<ActiveFilters>,
  currentPage: number,
  pageSize: number = CONFIG.ITEMS_PER_PAGE,
  signal?: AbortSignal | null,
  requestCount: boolean = true,
  explicitOffset: number | null = null
): Promise<ApiResponse> {
  const request = normalizeMovieQuery({ activeFilters, currentPage, pageSize, requestCount, explicitOffset });
  const normFilters = request.activeFilters;
  const normPage = request.currentPage;
  const normPageSize = request.pageSize;
  const normRequestCount = request.requestCount;
  const normExplicitOffset = request.explicitOffset;

  // Excluir requestCount de la firma de caché para evitar duplicación de slots en la caché LRU
  const queryKey = createCanonicalCacheKey({ ...normFilters, explicitOffset: normExplicitOffset }, normPage, normPageSize);

  const cached = queryCache.get(queryKey);
  // Servimos de la caché solo si no se requiere conteo (requestCount=false) o si ya tenemos el conteo exacto válido
  if (cached && (!normRequestCount || cached.total >= 0)) {
    if (normFilters.myList) {
      scheduleMyListBackgroundRevalidation(normFilters, normPage, normPageSize, normRequestCount, cached, normExplicitOffset);
    }
    return Promise.resolve(cached);
  }

  const inFlightPromise = inFlightRequests.get(queryKey);
  if (inFlightPromise) {
    return inFlightPromise.then(res => {
      // Si la petición previa en vuelo fue cancelada por otro contexto pero el llamador actual
      // sigue activo (su signal NO está abortado), lanzamos una petición limpia e independiente.
      if (res.aborted && signal && !signal.aborted) {
        return fetchMovies(activeFilters, currentPage, pageSize, signal, requestCount, explicitOffset);
      }
      // Si la petición previa en vuelo se resolvió sin conteo (total < 0) pero el llamador actual
      // requiere explícitamente el conteo real, lanzamos la consulta con conteo:
      if (normRequestCount && res.total < 0 && !res.aborted && (!signal || !signal.aborted)) {
        return fetchMovies(activeFilters, currentPage, pageSize, signal, true, explicitOffset);
      }
      return res;
    });
  }

  if (signal?.aborted) {
    return Promise.resolve({ aborted: true, items: [], total: -1 });
  }

  let settled = false;
  let promise!: Promise<ApiResponse>;
  promise = (async () => {

    try {
      // MODO A: MI LISTA (Películas privadas del usuario — delega en carga diferida a myListApi.ts)
      if (normFilters.myList) {
        const { fetchMyListMovies } = await loadMyListApi();
        return await fetchMyListMovies(
          normFilters,
          normPage,
          normPageSize,
          normRequestCount,
          normExplicitOffset,
          queryKey,
          signal
        );
      }

      // MODO B: CATÁLOGO PÚBLICO (Motor potente con reintento resiliente para cold-starts)
      const rpcParams = stateToRpcParams(normFilters, normPage, normPageSize, normRequestCount, normExplicitOffset);
      let data: unknown = null;
      let error: unknown = null;
      const MAX_RETRIES = 2;

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        if (signal?.aborted) throw { name: "AbortError" };

        const response = await executeCatalogRpc(rpcParams, signal);
        data = response.data;
        error = response.error;

        if (!error) break;

        // Si fue cancelado por el usuario o por cambio de navegación, salir sin reintentar
        if (isAbortError(error, signal)) {
          throw { name: "AbortError" };
        }

        // Si no es el último intento, esperar antes de reintentar (300ms, 600ms en prod, 5ms en test)
        if (attempt < MAX_RETRIES) {
          const isTestEnv = Boolean((globalThis as unknown as Record<string, unknown>)?._isTestEnv);
          const delay = isTestEnv ? 5 : (attempt + 1) * 300;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }

      if (error) {
        if (isAbortError(error, signal)) throw { name: "AbortError" };
        throw createAppError(ERROR_CODES.DATABASE, "No se pudo conectar con el catálogo. Inténtalo de nuevo.", error);
      }

      const rpcData = data as { items?: unknown[]; total?: number } | null | undefined;
      const result = normalizeMoviesResponse({ total: rpcData?.total ?? -1, items: rpcData?.items }, shapeAndMapRawMovieRow);

      if (!signal?.aborted) {
        // Si ya hay un total real guardado en la caché y la consulta actual devolvió total=-1, preservamos el conteo previo
        const existing = queryCache.get(queryKey);
        if (existing && existing.total >= 0 && result.total < 0) {
          result.total = existing.total;
        }
        queryCache.set(queryKey, result);
      }
      return result;

    } catch (error: unknown) {
      if (isAbortError(error, signal)) return { aborted: true, items: [], total: -1 };
      throw toAppError(error, ERROR_CODES.UNKNOWN);
    } finally {
      settled = true;
      if (inFlightRequests.get(queryKey) === promise) inFlightRequests.delete(queryKey);
    }
  })();

  if (!settled) {
    inFlightRequests.set(queryKey, promise);
  }
  return promise;
}



const NOT_FOUND = Symbol("person-not-found");
// Memoria para los VIPs (Actores/Directores). Máximo 50 a la vez para no ahogar el móvil.
const personCache = new LRUCache<string, PersonDetails | typeof NOT_FOUND>({
  max: 50,
  ttl: 1000 * 60 * 60,
});

// Saca la foto y la fecha de nacimiento de un VIP cuando le clicas
export function getCachedPersonDetails(type: 'director' | 'actor', name: string): PersonDetails | null {
  if (!name) return null;
  const key = `${type}:${name}`;
  if (personCache.has(key)) {
    const cached = personCache.get(key);
    return cached === NOT_FOUND ? null : (cached ?? null);
  }
  return null;
}

export async function fetchPersonDetails(type: 'director' | 'actor', name: string): Promise<PersonDetails | null> {
  if (!name) return null;
  const key = `${type}:${name}`;
  if (personCache.has(key)) {
    const cached = personCache.get(key);
    return cached === NOT_FOUND ? null : (cached ?? null);
  }

  const roleTypes = type === 'director' ? ['D', 'DA', 'AD'] : ['A', 'AD', 'DA'];
  const nameNorm = normalizeText(name);
  const words = nameNorm.replace(/\./g, ' ').replace(/\b([a-z])([a-z])\b/gi, '$1 $2').split(/[\s-]+/).filter(w => w.length > 0);
  const wildcardPattern = words.length > 0 ? `%${words.join('%')}%` : `%${nameNorm}%`;

  try {
    const safeNameNorm = `"${nameNorm.replace(/"/g, '""')}"`;
    const safeNameLike = `"%${name.replace(/"/g, '""')}%"`;
    const selectFields = 'id, name, slug, type, vip, thumbhash_st, birthday, deathday, place_of_birth, biography, titulo_bio, countries(name, code), components';
    const orExpr = type === 'director'
      ? `name_norm.eq.${safeNameNorm},components.ilike.${safeNameLike}`
      : `name_norm.eq.${safeNameNorm}`;

    let rowData: Record<string, unknown> | null = null;
    let queryError: unknown = null;
    let resolvedViaEdge = false;

    if (canUseEdgeApi()) {
      try {
        const primaryParams = new URLSearchParams({
          select: selectFields,
          type: `in.(${roleTypes.join(",")})`,
          or: `(${orExpr})`,
          limit: "1",
        });
        let edgeRes = await fetchEdgeRestJson<unknown[]>("people", primaryParams);
        if (edgeRes.ok && Array.isArray(edgeRes.data) && edgeRes.data.length === 0) {
          const fallbackParams = new URLSearchParams({
            select: selectFields,
            type: `in.(${roleTypes.join(",")})`,
            name_norm: `ilike.${wildcardPattern}`,
            limit: "1",
          });
          edgeRes = await fetchEdgeRestJson<unknown[]>("people", fallbackParams);
        }
        if (edgeRes.ok) {
          resolvedViaEdge = true;
          rowData = (Array.isArray(edgeRes.data) ? edgeRes.data[0] : edgeRes.data) as Record<string, unknown> | null;
        }
      } catch {
        // Fallback resiliente a Supabase SDK
      }
    }

    if (!resolvedViaEdge) {
      const supabase = await getSupabase();
      // 1. Intento de coincidencia exacta prioritario (name_norm o components para colectivos) filtrado por tipo de rol
      let primaryRes = await supabase
        .from('people')
        .select(selectFields)
        .in('type', roleTypes)
        .or(orExpr)
        .limit(1);

      // 2. Si no hay coincidencia exacta (ej. slug parcial o variantes), fallback con todas las palabras
      if (!primaryRes.data || (Array.isArray(primaryRes.data) && primaryRes.data.length === 0)) {
        primaryRes = await supabase
          .from('people')
          .select(selectFields)
          .in('type', roleTypes)
          .ilike('name_norm', wildcardPattern)
          .limit(1);
      }

      queryError = primaryRes.error;
      const rawData = primaryRes.data as unknown;
      rowData = (Array.isArray(rawData) ? rawData[0] : rawData) as Record<string, unknown> | null;
    }

    if (queryError || !rowData) {
      if (queryError && import.meta.env.DEV) {
        console.warn(`[API] Error al cargar detalles de la persona (${type}: ${name}):`, queryError);
      }
      personCache.set(key, NOT_FOUND);
      return null;
    }

    const hasBothRoles = rowData.type === 'AD' || rowData.type === 'DA';
    const rawCountries = rowData.countries || null;
    const countries = (Array.isArray(rawCountries) ? rawCountries[0] || null : rawCountries) as { name: string; code: string } | null;

    const personData: PersonDetails = {
      ...(rowData as unknown as PersonDetails),
      slug: (rowData.slug || null) as string | null,
      thumbhash_st: (rowData.thumbhash_st || null) as string | null,
      birthday: (rowData.birthday || null) as string | null,
      deathday: (rowData.deathday || null) as string | null,
      place_of_birth: (rowData.place_of_birth || null) as string | null,
      biography: (rowData.biography || null) as string | null,
      titulo_bio: (rowData.titulo_bio || null) as string | null,
      countries,
      hasBothRoles,
      currentRole: type
    };

    personCache.set(key, personData);
    if (personData.name) {
      personCache.set(`${type}:${personData.name}`, personData);
    }
    if (personData.slug) {
      personCache.set(`${type}:${personData.slug}`, personData);
    }
    return personData;
  } catch (e) {
    if (import.meta.env.DEV) {
      console.error(`[API] Excepción capturada en fetchPersonDetails (${type}: ${name}):`, e);
    }
    personCache.set(key, NOT_FOUND);
    return null;
  }
}

const groupDetailsCache = new Map<string, { thumbhash_st: string | null } | null>();

/**
 * Consulta los detalles (incluyendo thumbhash_st / thumbhash) de un estudio o selección en BD.
 */
export async function fetchGroupDetails(
  type: "studio" | "selection",
  code: string
): Promise<{ thumbhash_st: string | null } | null> {
  const normCode = code.toLowerCase().trim();
  const cacheKey = `${type}:${normCode}`;
  if (groupDetailsCache.has(cacheKey)) {
    return groupDetailsCache.get(cacheKey) || null;
  }

  const table = type === "studio" ? "studios" : "selections";

  if (canUseEdgeApi()) {
    try {
      const edgeRes = await fetchEdgeRestJson<Array<{ thumbhash_st?: string | null }>>(
        table,
        new URLSearchParams({ select: "code,thumbhash_st", code: `eq.${normCode}`, limit: "1" })
      );
      if (edgeRes.ok) {
        const row = Array.isArray(edgeRes.data) ? edgeRes.data[0] : null;
        const result = { thumbhash_st: row?.thumbhash_st || null };
        groupDetailsCache.set(cacheKey, result);
        return result;
      }
    } catch {
      // Fallback resiliente a Supabase SDK
    }
  }

  const supabase = await getSupabase();
  if (!supabase) return null;

  try {
    const { data, error } = await supabase
      .from(table)
      .select("code, thumbhash_st")
      .eq("code", normCode)
      .maybeSingle();

    if (error) {
      if (import.meta.env.DEV) {
        console.warn(`[API] Error consultando ${table} (${normCode}):`, error.message);
      }
      return null;
    }

    const row = data as { thumbhash_st?: string | null } | null;
    const thumbhash_st = row ? (row.thumbhash_st || null) : null;
    const result = { thumbhash_st };
    groupDetailsCache.set(cacheKey, result);
    return result;
  } catch (e) {
    if (import.meta.env.DEV) {
      console.error(`[API] Excepción capturada en fetchGroupDetails (${type}: ${normCode}):`, e);
    }
    return null;
  }
}

// --- SUGERENCIAS (AUTOCOMPLETE) ---

// Índices en memoria para taxonomías cerradas (21 géneros y países del SSOT): 0 ms y cero red
const EXTRA_GENRE_SYNONYMS: Record<string, string[]> = {
  "Acción": ["action", "adrenalina"],
  "Animación": ["animation", "animado", "dibujos", "cgi"],
  "Aventuras": ["adventure", "epico"],
  "Bélico": ["war"],
  "Biografía": ["biography", "biopic"],
  "Noir": ["filmnoir", "negro", "neo-noir"],
  "Comedia": ["comedy", "humor", "comico"],
  "Crimen": ["crime", "policiaco", "policial", "criminal", "delito", "mafia"],
  "Deporte": ["sport", "deportes"],
  "Documental": ["documentary"],
  "Drama": ["dramatico"],
  "Familiar": ["family"],
  "Fantasía": ["fantasy", "fantastico"],
  "Histórico": ["history", "epoca"],
  "Intriga": ["mystery", "enigma", "investigacion"],
  "Música": ["music", "canciones"],
  "Romance": ["love", "amor"],
  "Sci-Fi": ["ciencia ficcion", "futurista", "distopia"],
  "Terror": ["horror", "miedo"],
  "Thriller": ["psicologico", "tension"],
  "Western": ["oeste", "vaqueros"],
};

const GENRE_SEARCH_INDEX = OFFICIAL_GENRES.map((name) => {
  const normName = normalizeText(name);
  const slug = toSlug(name);
  const synSet = new Set<string>(EXTRA_GENRE_SYNONYMS[name] || []);
  for (const [synSlug, targetSlug] of Object.entries(GENRE_SYNONYMS)) {
    if (targetSlug === slug || GENRE_SLUG_MAP[targetSlug] === name) {
      synSet.add(synSlug.replace(/-/g, " "));
      synSet.add(synSlug);
    }
  }
  return {
    name,
    normName,
    normCompact: normName.replace(/[\s-]/g, ""),
    synonyms: Array.from(synSet).map((s) => normalizeText(s)),
  };
});

const COUNTRY_SEARCH_INDEX = Object.values(COUNTRY_SLUG_MAP)
  .filter((name) => name !== "latam" && name !== "nordic")
  .map((name) => ({
    name,
    normName: normalizeText(name),
  }));

export async function fetchGenreSuggestions(term: string): Promise<string[]> {
  const q = normalizeText(term || "");
  if (q.length < 2) return [];
  const qCompact = q.replace(/[\s-]/g, "");

  return GENRE_SEARCH_INDEX
    .filter(
      (g) =>
        g.normName.includes(q) ||
        g.normCompact.includes(qCompact) ||
        g.synonyms.some((s) => s.includes(q))
    )
    .sort((a, b) => {
      const aStarts = a.normName.startsWith(q) ? 0 : 1;
      const bStarts = b.normName.startsWith(q) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.name.length - b.name.length;
    })
    .slice(0, 5)
    .map((g) => g.name);
}

export async function fetchCountrySuggestions(term: string): Promise<string[]> {
  const q = normalizeText(term || "");
  if (q.length < 2) return [];

  const scored: Array<{ name: string; rank: number }> = [];
  for (const c of COUNTRY_SEARCH_INDEX) {
    if (c.normName.startsWith(q)) {
      scored.push({ name: c.name, rank: 1 });
    } else if (c.normName.includes(` ${q}`)) {
      scored.push({ name: c.name, rank: 2 });
    } else if (c.normName.includes(q)) {
      scored.push({ name: c.name, rank: 3 });
    }
  }

  return scored
    .sort((a, b) => (a.rank - b.rank) || (a.name.length - b.name.length) || a.name.localeCompare(b.name, "es"))
    .slice(0, 5)
    .map((c) => c.name);
}

const fetchSuggestions = async (rpcName: string, searchTerm: string): Promise<string[]> => {
  if (!searchTerm || searchTerm.length < 2) return [];

  const cacheKey = `suggest:${rpcName}:${searchTerm.toLowerCase()}`;
  if (suggestionsCache.has(cacheKey)) return suggestionsCache.get(cacheKey) || [];

  // Evitar solapamientos si el usuario escribe muy rápido
  const controller = createAbortableRequest(`suggestion-${rpcName}`);

  try {
    if (canUseEdgeApi()) {
      try {
        const response = await fetch(`/api/rpc/${rpcName}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "apikey": CONFIG.SUPABASE_ANON_KEY,
          },
          body: JSON.stringify({ search_term: searchTerm }),
          signal: controller.signal,
        });

        if (response.ok) {
          const data = (await response.json()) as Array<{ suggestion: string }>;
          const results = (Array.isArray(data) ? data : []).map(item => item.suggestion);
          suggestionsCache.set(cacheKey, results);
          return results;
        }
      } catch (edgeErr: unknown) {
        if (isAbortError(edgeErr, controller.signal)) return [];
        // Fallback resiliente a Supabase SDK
      }
    }

    const supabase = await getSupabase();

    const { data, error } = await supabase.rpc(rpcName, { search_term: searchTerm }).abortSignal(controller.signal);

    if (error) {
      if (isAbortError(error, controller.signal)) return [];
      if (import.meta.env.DEV) {
        console.warn(`[API] Error al cargar sugerencias para ${rpcName} ("${searchTerm}"):`, error);
      }
      return [];
    }

    const results = (data as Array<{ suggestion: string }> || []).map(item => item.suggestion);

    suggestionsCache.set(cacheKey, results);
    return results;
  } catch (error) {
    if (isAbortError(error, controller.signal)) return [];
    if (import.meta.env.DEV) {
      console.error(`[API] Excepción capturada en fetchSuggestions (${rpcName} para "${searchTerm}"):`, error);
    }
    return [];
  }
};

export const fetchDirectorSuggestions = (term: string) => fetchSuggestions("get_director_suggestions", term);
export const fetchActorSuggestions = async (term: string): Promise<string[]> => {
  const suggestions = await fetchSuggestions("get_actor_suggestions", term);
  // Filtrar actores ignorados (animación, etc.)
  return suggestions.filter(name => !IGNORED_ACTORS_SET.has(name.trim().toLowerCase()));
};

/**
 * Obtiene el detalle completo de una única película por su ID.
 * Útil cuando el usuario accede por enlace directo a la SPA con ?movie={id}.
 */
export async function fetchMovieById(id: number | string): Promise<MappedMovie | null> {
  const normId = Number(id);
  if (!normId || isNaN(normId)) return null;

  try {
    if (canUseEdgeApi()) {
      try {
        const edgeRes = await fetchEdgeRestJson<unknown[]>(
          "movies",
          new URLSearchParams({ select: "*,countries(name,code)", id: `eq.${normId}`, limit: "1" })
        );
        if (edgeRes.ok) {
          const row = Array.isArray(edgeRes.data) ? edgeRes.data[0] : null;
          return row ? shapeAndMapRawMovieRow(row) : null;
        }
      } catch {
        // Fallback resiliente a Supabase SDK
      }
    }

    const supabaseClient = await getSupabase();
    const { data, error } = await supabaseClient
      .from("movies")
      .select("*, countries(name, code)")
      .eq("id", normId)
      .maybeSingle();

    if (error || !data) return null;
    return shapeAndMapRawMovieRow(data);
  } catch {
    return null;
  }
}

// --- ESCAPARATE INICIAL: DIRECTORES Y FIGURAS DESTACADAS ---

export interface FeaturedPerson {
  id: number;
  name: string;
  slug: string;
  type: string;
  vip: number;
  birthday: string | null;
  deathday: string | null;
  thumbhash_st: string | null;
  is_birthday: boolean;
}

const FEATURED_PEOPLE_STORAGE_KEY = "vc_featured_people_v1";
let featuredPeopleMemoryCache: { dateKey: string; limit: number; items: FeaturedPerson[] } | null = null;
let featuredPeopleInFlight: Promise<FeaturedPerson[]> | null = null;

function getMadridDateKey(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function isValidFeaturedPerson(item: unknown): item is FeaturedPerson {
  if (!item || typeof item !== "object") return false;
  const r = item as Record<string, unknown>;
  return typeof r.id === "number" && typeof r.name === "string" && typeof r.slug === "string";
}

/**
 * Obtiene las figuras VIP destacadas del día (efemérides + rotación diaria determinista).
 * Usa caché en RAM + sessionStorage por fecha para garantizar 0 ms al regresar a la portada.
 */
export async function fetchFeaturedPeople(limit = 12): Promise<FeaturedPerson[]> {
  const safeLimit = Math.max(1, Math.min(24, Math.floor(limit) || 12));
  const dateKey = getMadridDateKey();

  if (
    featuredPeopleMemoryCache &&
    featuredPeopleMemoryCache.dateKey === dateKey &&
    featuredPeopleMemoryCache.limit === safeLimit
  ) {
    return featuredPeopleMemoryCache.items;
  }

  if (typeof sessionStorage !== "undefined") {
    try {
      const raw = sessionStorage.getItem(FEATURED_PEOPLE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { dateKey?: string; limit?: number; items?: unknown[] };
        if (
          parsed.dateKey === dateKey &&
          parsed.limit === safeLimit &&
          Array.isArray(parsed.items) &&
          parsed.items.length > 0 &&
          parsed.items.every(isValidFeaturedPerson)
        ) {
          featuredPeopleMemoryCache = { dateKey, limit: safeLimit, items: parsed.items };
          return parsed.items;
        }
      }
    } catch {
      // sessionStorage no disponible o corrupto
    }
  }

  if (featuredPeopleInFlight) {
    return featuredPeopleInFlight;
  }

  featuredPeopleInFlight = (async (): Promise<FeaturedPerson[]> => {
    try {
      let rows: unknown = null;

      if (canUseEdgeApi()) {
        try {
          const response = await fetch(`/api/rpc/get_featured_people?limit=${safeLimit}`, {
            method: "GET",
            headers: { Accept: "application/json" }
          });
          if (response.ok) {
            rows = await response.json();
          }
        } catch {
          // Fallback resiliente a Supabase SDK
        }
      }

      if (!Array.isArray(rows)) {
        const supabase = await getSupabase();
        const { data, error } = await supabase.rpc("get_featured_people", {
          p_date: dateKey,
          p_limit: safeLimit
        });
        if (error) {
          if (import.meta.env.DEV) {
            console.warn("[API] Error cargando get_featured_people:", error.message);
          }
          return [];
        }
        rows = data;
      }

      const items = (Array.isArray(rows) ? rows : []).filter(isValidFeaturedPerson);
      if (items.length > 0) {
        featuredPeopleMemoryCache = { dateKey, limit: safeLimit, items };
        if (typeof sessionStorage !== "undefined") {
          try {
            sessionStorage.setItem(
              FEATURED_PEOPLE_STORAGE_KEY,
              JSON.stringify({ dateKey, limit: safeLimit, items })
            );
          } catch {
            // Cuota o modo privado estricto
          }
        }
      }
      return items;
    } catch (err) {
      if (import.meta.env.DEV) {
        console.warn("[API] Excepción en fetchFeaturedPeople:", err);
      }
      return [];
    } finally {
      featuredPeopleInFlight = null;
    }
  })();

  return featuredPeopleInFlight;
}
