/// <reference types="vite/client" />

// =================================================================
//          EL MENSAJERO (API, Base de Datos y Caché)
// =================================================================
// Pide los datos a Supabase, pero usa memoria (Caché LRU) para 
// recordar lo que ya ha descargado y no pedirlo dos veces.
// =================================================================

import { CONFIG, IGNORED_ACTORS_SET, TEXT_FILTER_KEYS } from "./constants.js";
import { LRUCache } from "lru-cache";
import { assignMappedMovieFields, createAbortableRequest, normalizeText, parseYearRangeRaw } from "./utils.js";

import { getUserDataForMovie, updateUserDataForMovie, getAllUserMovieData, setUserMovieData, appEvents } from "./state.js";
import {
  ERROR_CODES,
  createAppError,
  isAbortError,
  normalizeMovieQuery,
  normalizeMoviesResponse,
  toAppError,
  toSlug,
} from "./contracts.js";
import { Movie, ActiveFilters, ApiResponse, PersonDetails, MappedMovie } from "./types.js";
import { OFFICIAL_GENRES, GENRE_SYNONYMS, GENRE_SLUG_MAP, COUNTRY_SLUG_MAP } from "../shared/slugs.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabase } from "./supabaseClient.js";
import { getCurrentSession, hasStoredAuthSessionOrHash } from "./authSession.js";
import { saveCachedMovies, getCachedMoviesByIds, getCachedMoviesCount, getAllLocalEntries, mergeRemoteEntries } from "./localStore.js";
import { scheduleSync } from "./syncManager.js";

// Re-exportamos getSupabase para preservar compatibilidad con tests y módulos externos
export { getSupabase };

// --- SISTEMA DE CACHÉ ---

// TTL de 30 minutos: el catálogo es estable y no requiere refresco inmediato.
export const queryCache = new LRUCache<string, ApiResponse>({
  max: 300, // Guardar hasta 300 páginas de resultados
  ttl: 1000 * 60 * 30,
  updateAgeOnGet: true,
});

const MY_LIST_REVALIDATE_COOLDOWN_MS = 30_000;
const lastMyListRevalidationAt = new Map<string, number>();

/**
 * Invalida únicamente las entradas de queryCache asociadas a Mi Lista (MODO A)
 * cuando cambian los datos del usuario (puntuación, watchlist, importación o revalidación).
 */
export function invalidateMyListQueryCache(): void {
  lastMyListRevalidationAt.clear();
  for (const key of queryCache.keys()) {
    if (key.includes('"myList":')) {
      queryCache.delete(key);
    }
  }
}

appEvents.on("userMovieDataChanged", invalidateMyListQueryCache);
appEvents.on("userDataUpdated", invalidateMyListQueryCache);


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

// Crea una firma única para recordar una búsqueda exacta (Ej: "accion-pagina-2")
export const createCanonicalCacheKey = (filters: ActiveFilters & { explicitOffset?: number | null }, page: number, pageSize: number): string => {
  const norm: Record<string, unknown> = {};

  Object.keys(filters).sort().forEach(k => {
    const v = filters[k as keyof ActiveFilters];

    // Ignorar valores nulos, vacíos o arrays sin longitud
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) return;

    if (Array.isArray(v)) {
      // Clonar profundamente el array de strings/numbers convirtiéndolos a texto plano para evitar mutación externa
      const clonedArray = v.map(x => (x !== null && x !== undefined) ? String(x) : "");

      if (TEXT_FILTER_KEYS.has(k)) {
        norm[k] = clonedArray.map(x => x.trim().toLowerCase()).sort();
      } else {
        norm[k] = clonedArray.sort();
      }
    } else if (typeof v === "object") {
      // Clonado JSON profundo preventivo por si el filtro se expande con sub-estructuras
      norm[k] = JSON.parse(JSON.stringify(v));
    } else {
      // Tratamiento seguro de tipos primitivos
      norm[k] = TEXT_FILTER_KEYS.has(k) ? String(v).trim().toLowerCase() : v;
    }
  });

  return JSON.stringify({ filters: norm, page, pageSize });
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

import type { SupabaseMovieRow } from "./types.js";

type RawMovieRow = Partial<SupabaseMovieRow> & Record<string, unknown>;

/**
 * Normaliza una fila cruda de la tabla movies o un join de Supabase al tipo unificado Movie.
 * Efecto secundario: Si mRaw contiene la propiedad user_movie_entries, sincroniza
 * automáticamente el estado global de valoraciones del usuario (userMovieData).
 */
export function shapeRawMovieRow(mRaw: unknown): Movie {
  const m = (mRaw || {}) as RawMovieRow;

  if (m.id && m.user_movie_entries) {
    const rawEntry = Array.isArray(m.user_movie_entries) ? m.user_movie_entries[0] : m.user_movie_entries;
    if (rawEntry && typeof rawEntry === "object") {
      const existing = getUserDataForMovie(m.id);
      if (!existing) {
        updateUserDataForMovie(m.id, { rating: rawEntry.rating, onWatchlist: rawEntry.on_watchlist, note: rawEntry.note || null });
      }
    }
  }

  const isSeries = m.type && String(m.type).toLowerCase().startsWith("s");
  const fallbackSlug = m.title ? `${toSlug(String(m.title))}${m.year ? `-${m.year}` : ""}` : "";
  const slug = (typeof m.slug === "string" && m.slug.length > 0) ? m.slug : fallbackSlug;

  // Destructuring evita `delete` posterior sobre el objeto retornado y preserva la hidden class en V8
  const { countries: rawCountries, user_movie_entries: _rawEntries, ...rest } = m;

  return {
    ...rest,
    slug,
    genres: (m.genres || m.genres_list || null),
    directors: (m.directors || m.directors_list || null),
    actors: (m.actors || m.actors_list || null),
    genres_list: (m.genres_list || m.genres || null),
    directors_list: (m.directors_list || m.directors || null),
    actors_list: (m.actors_list || m.actors || null),
    original_title: m.original_title || m.title || null,
    year_end: isSeries ? m.year_end : null,
    episodes: isSeries ? m.episodes : null,
    country: rawCountries?.name || m.country || null,
    country_code: rawCountries?.code || m.country_code || null,
    last_synced_at: typeof m.last_synced_at === "number"
      ? m.last_synced_at
      : (m.last_synced_at ? Math.floor(new Date(m.last_synced_at).getTime() / 1000) : 0)
  } as unknown as Movie;
}

/**
 * Normaliza y mapea una fila cruda a MappedMovie en una sola asignación de objeto (sin doble clonado).
 */
function shapeAndMapRawMovieRow(mRaw: unknown): MappedMovie {
  const shaped = shapeRawMovieRow(mRaw);
  return assignMappedMovieFields(shaped as unknown as Record<string, unknown>, shaped);
}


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
      const response = await fetch("/api/rpc/search_movies_offset", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CONFIG.SUPABASE_ANON_KEY,
        },
        body: JSON.stringify(rpcParams),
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

/**
 * Construye la respuesta de Mi Lista directamente desde IndexedDB y memoria (Local-First),
 * permitiendo render instantáneo (0 ms) en modo offline, degradación de red o precarga.
 */
export async function getLocalMyListResponse(
  filters: ActiveFilters,
  page: number,
  pageSize: number,
  requestCount: boolean,
  explicitOffset: number | null = null
): Promise<ApiResponse | null> {
  try {
    let userEntries = getAllUserMovieData();

    // Si la memoria aún está vacía (arranque en frío o recarga F5), hidratar desde IndexedDB
    if (Object.keys(userEntries).length === 0) {
      const localEntries = await getAllLocalEntries();
      if (Object.keys(localEntries).length > 0) {
        setUserMovieData(localEntries);
        userEntries = localEntries;
      }
    }

    const targetIds: number[] = [];

    for (const [idStr, entry] of Object.entries(userEntries)) {
      if (!entry) continue;
      const id = Number(idStr);
      if (!Number.isFinite(id)) continue;

      if (filters.myList === "watchlist" && entry.onWatchlist) {
        targetIds.push(id);
      } else if (filters.myList === "rated" && entry.rating !== null) {
        targetIds.push(id);
      } else if (filters.myList === "mixed" && (entry.onWatchlist || entry.rating !== null)) {
        targetIds.push(id);
      }
    }

    if (targetIds.length === 0) {
      // Si el usuario está identificado pero la base local no tiene entradas para esta lista,
      // delegar a la red (Supabase) en lugar de asumir lista vacía prematuramente
      if (Object.keys(userEntries).length === 0 && hasStoredAuthSessionOrHash()) {
        return null;
      }
      return { total: 0, items: [] };
    }

    // Para listas extensas, comprobar primero en O(1) si cached_movies contiene suficientes registros
    // antes de lanzar cientos/miles de lecturas individuales en IndexedDB condenadas a fallar.
    if (targetIds.length > 50) {
      const totalCached = await getCachedMoviesCount();
      if (totalCached < targetIds.length) return null;
    }

    // Recuperar las fichas disponibles en cached_movies
    const cachedMap = await getCachedMoviesByIds(targetIds);
    if (cachedMap.size === 0) return null;
    if (cachedMap.size < targetIds.length) return null;

    // Mapear a MappedMovie
    const availableMovies: MappedMovie[] = [];
    for (const id of targetIds) {
      const rawMovie = cachedMap.get(id);
      if (rawMovie) {
        availableMovies.push(shapeAndMapRawMovieRow(rawMovie));
      }
    }

    if (availableMovies.length === 0) return null;

    // Filtrar por tipo de medio (mediaType)
    let filtered = availableMovies;
    if (filters.mediaType === "movies") {
      filtered = filtered.filter(m => !m.isSeries && (!m.type || !m.type.toLowerCase().startsWith("s")));
    } else if (filters.mediaType === "series") {
      filtered = filtered.filter(m => m.isSeries || (m.type && m.type.toLowerCase().startsWith("s")));
    }

    // Ordenar según filters.sort
    const [sortField, sortDirection] = (filters.sort || "relevance,asc").split(",");
    const isAsc = sortDirection === "asc";

    filtered.sort((a, b) => {
      const recordA = a as unknown as Record<string, unknown>;
      const recordB = b as unknown as Record<string, unknown>;
      const valA = recordA[sortField];
      const valB = recordB[sortField];

      const aHasVal = valA !== undefined && valA !== null;
      const bHasVal = valB !== undefined && valB !== null;

      if (aHasVal && !bHasVal) return -1;
      if (!aHasVal && bHasVal) return 1;

      if (aHasVal && bHasVal) {
        if (typeof valA === "number" && typeof valB === "number") {
          const diff = isAsc ? valA - valB : valB - valA;
          if (diff !== 0) return diff;
        } else {
          const cmp = String(valA ?? "").localeCompare(String(valB ?? ""), "es", { sensitivity: "base" });
          if (cmp !== 0) return isAsc ? cmp : -cmp;
        }
      }

      // Desempate canónico idéntico a PostgreSQL (ORDER BY ... ASC, id ASC)
      return a.id - b.id;
    });

    const total = requestCount ? filtered.length : -1;
    const start = explicitOffset !== null ? explicitOffset : (page - 1) * pageSize;
    const items = filtered.slice(start, start + pageSize);

    return normalizeMoviesResponse({ total, items });
  } catch {
    return null;
  }
}

const MY_LIST_SELECT_FIELDS =
  "id, title, original_title, year, year_end, type, relevance, " +
  "genres:genres_list, directors:directors_list, actors:actors_list, " +
  "minutes, slug, fa_id, fa_rating, fa_votes, " +
  "imdb_id, imdb_rating, imdb_votes, avg_rating, " +
  "synopsis, thumbhash_st, last_synced_at, " +
  "episodes, wikipedia, selections_list, studios_list, justwatch, " +
  "countries(name, code)";

interface MyListQueryOptions {
  includeUpdatedAt?: boolean;
  headOnly?: boolean;
  requestCount?: boolean;
  signal?: AbortSignal | null;
}

/**
 * Construye la consulta tipada sobre `movies` + `user_movie_entries` para Mi Lista (MODO A),
 * unificando proyección, filtros de lista/tipo de medio y ordenación canónica.
 */
function buildMyListMoviesQuery(
  supabase: SupabaseClient,
  userId: string,
  filters: ActiveFilters,
  { includeUpdatedAt = false, headOnly = false, requestCount = false, signal = null }: MyListQueryOptions = {}
) {
  const selectCols = headOnly
    ? "id, user_movie_entries!inner(user_id)"
    : `${MY_LIST_SELECT_FIELDS}, user_movie_entries!inner(user_id, rating, on_watchlist, note${includeUpdatedAt ? ", updated_at" : ""})`;

  let query = supabase
    .from("movies")
    .select(selectCols, {
      ...(requestCount || headOnly ? { count: "exact" as const } : {}),
      ...(headOnly ? { head: true } : {}),
    })
    .eq("user_movie_entries.user_id", userId);

  if (signal) query = query.abortSignal(signal);

  if (filters.myList === "rated") query = query.not("user_movie_entries.rating", "is", null);
  else if (filters.myList === "watchlist") query = query.eq("user_movie_entries.on_watchlist", true);
  else query = query.or("on_watchlist.eq.true,rating.not.is.null", { referencedTable: "user_movie_entries" });

  if (filters.mediaType === "movies") query = query.or("type.is.null,type.not.ilike.S%");
  else if (filters.mediaType === "series") query = query.ilike("type", "S%");

  if (!headOnly) {
    const [sortField, sortDirection] = (filters.sort || "relevance,asc").split(",");
    if (sortField === "relevance") query = query.order("relevance", { ascending: true }).order("id", { ascending: true });
    else query = query.order(sortField, { ascending: sortDirection === "asc", nullsFirst: false }).order("id", { ascending: true });
  }

  return query;
}

/**
 * Revalida Mi Lista en segundo plano contra Supabase sin bloquear el hilo principal.
 * Si detecta novedades o discrepancias respecto a la caché local, actualiza IndexedDB
 * y emite 'userDataUpdated' para refrescar el estado de la UI.
 */
export function revalidateMyListInBackground(
  userId: string,
  filters: ActiveFilters,
  page: number,
  pageSize: number,
  requestCount: boolean,
  currentLocalRes: ApiResponse,
  explicitOffset: number | null = null
): void {
  setTimeout(async () => {
    try {
      const supabase = await getSupabase();
      const query = buildMyListMoviesQuery(supabase, userId, filters, {
        includeUpdatedAt: true,
        requestCount,
      });

      const start = explicitOffset !== null ? explicitOffset : (page - 1) * pageSize;
      const { data, error, count } = await query.range(start, start + pageSize - 1) as unknown as {
        data: Array<Record<string, unknown>> | null;
        error: unknown;
        count: number | null;
      };

      if (error || !data) return;

      const remoteItems = (data || []).map(shapeAndMapRawMovieRow);
      if (remoteItems.length > 0) {
        saveCachedMovies(remoteItems).catch(() => {});
      }

      const localIds = (currentLocalRes.items || []).map(m => m.id);
      const remoteIds = remoteItems.map(m => m.id);
      const currentEntries = getAllUserMovieData();
      const hasRatingDifferences = (data || []).some(mRaw => {
        if (!mRaw.id || !mRaw.user_movie_entries) return false;
        const raw = Array.isArray(mRaw.user_movie_entries) ? mRaw.user_movie_entries[0] : mRaw.user_movie_entries;
        if (!raw || typeof raw !== "object") return false;
        const local = currentEntries[String(mRaw.id)];
        if (!local) return true;
        const remoteRating = raw.rating !== undefined ? raw.rating : null;
        const remoteWatchlist = Boolean(raw.on_watchlist);
        return local.rating !== remoteRating || local.onWatchlist !== remoteWatchlist;
      });

      const hasDifferences = localIds.length !== remoteIds.length ||
        localIds.some((id, idx) => id !== remoteIds[idx]) ||
        hasRatingDifferences ||
        (requestCount && count !== undefined && count !== currentLocalRes.total);

      if (hasDifferences) {
        const remoteEntries: Array<{
          movie_id: number;
          rating: number | null;
          on_watchlist: boolean;
          updated_at?: string | null;
        }> = [];

        for (const mRaw of data || []) {
          if (mRaw.id && mRaw.user_movie_entries) {
            const rawEntry = Array.isArray(mRaw.user_movie_entries) ? mRaw.user_movie_entries[0] : mRaw.user_movie_entries;
            if (rawEntry && typeof rawEntry === "object") {
              remoteEntries.push({
                movie_id: Number(mRaw.id),
                rating: rawEntry.rating !== undefined ? rawEntry.rating : null,
                on_watchlist: Boolean(rawEntry.on_watchlist),
                updated_at: rawEntry.updated_at || null
              });
            }
          }
        }

        if (remoteEntries.length > 0) {
          const { mergedMap, hasLocalChangesToUpload } = await mergeRemoteEntries(remoteEntries);
          setUserMovieData(mergedMap);
          if (hasLocalChangesToUpload) {
            scheduleSync(100);
          }
        }

        appEvents.emit("userDataUpdated");
        const queryKey = createCanonicalCacheKey({ ...filters, explicitOffset }, page, pageSize);
        queryCache.set(queryKey, normalizeMoviesResponse<MappedMovie>({ total: count ?? -1, items: remoteItems }));
        appEvents.emit("myList:revalidated");
      }
    } catch {
      // Silenciar errores en segundo plano sin alterar la experiencia visual
    }
  }, 50);
}

export function scheduleMyListBackgroundRevalidation(
  filters: ActiveFilters,
  page: number,
  pageSize: number,
  requestCount: boolean,
  currentLocalRes: ApiResponse,
  explicitOffset: number | null = null
): void {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  const queryKey = createCanonicalCacheKey({ ...filters, explicitOffset }, page, pageSize);
  const lastAt = lastMyListRevalidationAt.get(queryKey) ?? 0;
  const now = Date.now();
  if (now - lastAt < MY_LIST_REVALIDATE_COOLDOWN_MS) return;

  lastMyListRevalidationAt.set(queryKey, now);
  getCurrentSession().then(session => {
    if (session?.user) {
      revalidateMyListInBackground(session.user.id, filters, page, pageSize, requestCount, currentLocalRes, explicitOffset);
    } else {
      lastMyListRevalidationAt.delete(queryKey);
    }
  }).catch(() => {
    lastMyListRevalidationAt.delete(queryKey);
  });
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
      // MODO A: MI LISTA (Películas privadas del usuario)
      if (normFilters.myList) {
        const isOffline = typeof navigator !== "undefined" && !navigator.onLine;

        // 1. Intento de resolución Local-First (0 ms) si tenemos los datos completos en IndexedDB
        const localRes = await getLocalMyListResponse(normFilters, normPage, normPageSize, normRequestCount, normExplicitOffset);

        if (localRes !== null) {
          if (!signal?.aborted) {
            const existing = queryCache.get(queryKey);
            if (existing && existing.total >= 0 && localRes.total < 0) {
              localRes.total = existing.total;
            }
            queryCache.set(queryKey, localRes);
          }
          scheduleMyListBackgroundRevalidation(normFilters, normPage, normPageSize, normRequestCount, localRes, normExplicitOffset);
          return localRes;
        }

        // 2. Si la caché local es insuficiente o está vacía, acudimos a la red
        if (isOffline) {


          return { total: 0, items: [] };
        }

        const session = await getCurrentSession();
        if (!session?.user) {



          return { total: 0, items: [] };
        }

        try {
          const supabase = await getSupabase();
          const query = buildMyListMoviesQuery(supabase, session.user.id, normFilters, {
            requestCount: normRequestCount,
            signal,
          });

          const start = normExplicitOffset !== null ? normExplicitOffset : (normPage - 1) * normPageSize;
          const { data, error, count } = await query.range(start, start + normPageSize - 1) as unknown as {
            data: unknown[] | null;
            error: { code?: string; status?: number; message?: string } | null;
            count: number | null;
          };

          if (error) {
            if (isAbortError(error, signal)) throw { name: "AbortError" };

            // Si PostgREST devuelve 416 (PGRST103: Requested range not satisfiable),
            // significa que el rango solicitado sobrepasa el número total de registros disponibles.
            const isRangeError = error.code === 'PGRST103' ||
              error.status === 416 ||
              (typeof error.message === 'string' && error.message.toLowerCase().includes('range not satisfiable'));

            if (isRangeError) {
              let exactTotal = typeof count === 'number' && count >= 0 ? count : -1;
              if (exactTotal < 0 && normRequestCount) {
                try {
                  const countRes = await buildMyListMoviesQuery(supabase, session.user.id, normFilters, {
                    headOnly: true,
                    requestCount: true,
                  });
                  if (typeof countRes.count === 'number') {
                    exactTotal = countRes.count;
                  }
                } catch {
                  // Fallback silencioso
                }
              }
              return normalizeMoviesResponse({ total: exactTotal, items: [] });
            }

            // Resiliencia: si Supabase devuelve error de red/timeout, recurrir a la caché local
            const fallbackRes = await getLocalMyListResponse(normFilters, normPage, normPageSize, normRequestCount, normExplicitOffset);
            if (fallbackRes && fallbackRes.items.length > 0) return fallbackRes;
            throw toAppError(error, ERROR_CODES.DATABASE, "No se pudo cargar tu lista.");
          }

          const items = (data || []).map(shapeAndMapRawMovieRow);

          if (items.length > 0) {
            saveCachedMovies(items).catch(() => {});
          }

          const result = normalizeMoviesResponse<MappedMovie>({ total: normRequestCount ? (count || 0) : -1, items });
          if (!signal?.aborted) {
            const existing = queryCache.get(queryKey);
            if (existing && existing.total >= 0 && result.total < 0) {
              result.total = existing.total;
            }
            queryCache.set(queryKey, result);
            lastMyListRevalidationAt.set(queryKey, Date.now());
          }
          return result;
        } catch (err: unknown) {
          if (isAbortError(err, signal)) throw err;
          const fallbackRes = await getLocalMyListResponse(normFilters, normPage, normPageSize, normRequestCount, normExplicitOffset);
          if (fallbackRes && fallbackRes.items.length > 0) return fallbackRes;
          throw err;
        }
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
