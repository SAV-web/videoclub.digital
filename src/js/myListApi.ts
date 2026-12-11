// =================================================================
//         MI LISTA PRIVADA: LOCAL-FIRST Y REVALIDACIÓN SWR
//                      (src/js/myListApi.ts)
// =================================================================
// MODO A del motor de datos: resolución 0 ms desde IndexedDB,
// consultas tipadas contra Supabase + RLS y revalidación SWR.
// =================================================================

import type { SupabaseClient } from "@supabase/supabase-js";
import { getAllUserMovieData, setUserMovieData, appEvents } from "./state.js";
import { ERROR_CODES, isAbortError, normalizeMoviesResponse, toAppError } from "./contracts.js";
import { getSupabase } from "./supabaseClient.js";
import { getCurrentSession, hasStoredAuthSessionOrHash } from "./authSession.js";
import {
  saveCachedMovies,
  getCachedMoviesByIds,
  getCachedMoviesCount,
  getAllLocalEntries,
  mergeRemoteEntries,
} from "./localStore.js";
import { scheduleSync } from "./syncManager.js";
import { queryCache, createCanonicalCacheKey, shapeAndMapRawMovieRow } from "./apiCache.js";
import type { ActiveFilters, ApiResponse, MappedMovie, SupabaseMovieRow } from "./types.js";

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
      if (Object.keys(userEntries).length === 0 && hasStoredAuthSessionOrHash()) {
        return null;
      }
      return { total: 0, items: [] };
    }

    if (targetIds.length > 50) {
      const totalCached = await getCachedMoviesCount();
      if (totalCached < targetIds.length) return null;
    }

    const cachedMap = await getCachedMoviesByIds(targetIds);
    if (cachedMap.size === 0 || cachedMap.size < targetIds.length) return null;

    const availableMovies: MappedMovie[] = [];
    for (const id of targetIds) {
      const rawMovie = cachedMap.get(id);
      if (rawMovie) {
        availableMovies.push(shapeAndMapRawMovieRow(rawMovie));
      }
    }

    if (availableMovies.length === 0) return null;

    let filtered = availableMovies;
    if (filters.mediaType === "movies") {
      filtered = filtered.filter((m) => !m.isSeries && (!m.type || !m.type.toLowerCase().startsWith("s")));
    } else if (filters.mediaType === "series") {
      filtered = filtered.filter((m) => m.isSeries || (m.type && m.type.toLowerCase().startsWith("s")));
    }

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
      const { data, error, count } = (await query.range(start, start + pageSize - 1)) as unknown as {
        data: Array<
          Partial<Omit<SupabaseMovieRow, "user_movie_entries">> & {
            user_movie_entries?:
              | { rating?: number | null; on_watchlist?: boolean; note?: string | null; updated_at?: string | null }
              | Array<{ rating?: number | null; on_watchlist?: boolean; note?: string | null; updated_at?: string | null }>;
          } & Record<string, unknown>
        > | null;
        error: unknown;
        count: number | null;
      };
      if (error || !data) return;

      const remoteItems = data.map(shapeAndMapRawMovieRow);
      if (remoteItems.length > 0) {
        saveCachedMovies(remoteItems).catch(() => {});
      }

      const localIds = currentLocalRes.items.map((m) => m.id);
      const remoteIds = remoteItems.map((m) => m.id);

      const currentEntries = getAllUserMovieData();
      const hasRatingDifferences = (data || []).some((mRaw) => {
        if (!mRaw.id || !mRaw.user_movie_entries) return false;
        const raw = Array.isArray(mRaw.user_movie_entries) ? mRaw.user_movie_entries[0] : mRaw.user_movie_entries;
        if (!raw || typeof raw !== "object") return false;
        const local = currentEntries[String(mRaw.id)];
        if (!local) return true;
        const remoteRating = raw.rating !== undefined ? raw.rating : null;
        const remoteWatchlist = Boolean(raw.on_watchlist);
        return local.rating !== remoteRating || local.onWatchlist !== remoteWatchlist;
      });

      const hasDifferences =
        localIds.length !== remoteIds.length ||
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
                updated_at: rawEntry.updated_at || null,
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
  getCurrentSession()
    .then((session) => {
      if (session?.user) {
        revalidateMyListInBackground(session.user.id, filters, page, pageSize, requestCount, currentLocalRes, explicitOffset);
      } else {
        lastMyListRevalidationAt.delete(queryKey);
      }
    })
    .catch(() => {
      lastMyListRevalidationAt.delete(queryKey);
    });
}

/**
 * Resuelve una petición completa de Mi Lista (MODO A): primero Local-First (0 ms) con SWR,
 * y si la caché local está incompleta acude a Supabase autenticado con degradación resiliente.
 */
export async function fetchMyListMovies(
  normFilters: ActiveFilters,
  normPage: number,
  normPageSize: number,
  normRequestCount: boolean,
  normExplicitOffset: number | null,
  queryKey: string,
  signal?: AbortSignal | null
): Promise<ApiResponse> {
  const isOffline = typeof navigator !== "undefined" && !navigator.onLine;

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
    const { data, error, count } = (await query.range(start, start + normPageSize - 1)) as unknown as {
      data: unknown[] | null;
      error: { code?: string; status?: number; message?: string } | null;
      count: number | null;
    };

    if (error) {
      if (isAbortError(error, signal)) throw { name: "AbortError" };

      const isRangeError =
        error.code === "PGRST103" ||
        error.status === 416 ||
        (typeof error.message === "string" && error.message.toLowerCase().includes("range not satisfiable"));

      if (isRangeError) {
        let exactTotal = typeof count === "number" && count >= 0 ? count : -1;
        if (exactTotal < 0 && normRequestCount) {
          try {
            const countRes = await buildMyListMoviesQuery(supabase, session.user.id, normFilters, {
              headOnly: true,
              requestCount: true,
            });
            if (typeof countRes.count === "number") {
              exactTotal = countRes.count;
            }
          } catch {
            // Fallback silencioso
          }
        }
        return normalizeMoviesResponse({ total: exactTotal, items: [] });
      }

      const fallbackRes = await getLocalMyListResponse(normFilters, normPage, normPageSize, normRequestCount, normExplicitOffset);
      if (fallbackRes && fallbackRes.items.length > 0) return fallbackRes;
      throw toAppError(error, ERROR_CODES.DATABASE, "No se pudo cargar tu lista.");
    }

    const items = (data || []).map(shapeAndMapRawMovieRow);

    if (items.length > 0) {
      saveCachedMovies(items).catch(() => {});
    }

    const result = normalizeMoviesResponse<MappedMovie>({ total: normRequestCount ? count || 0 : -1, items });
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
