// =================================================================
//         CACHÉ DE CONSULTAS Y NORMALIZACIÓN DE FILAS API
//                     (src/js/apiCache.ts)
// =================================================================
// Estado compartido sin ciclos entre el catálogo público (api.ts)
// y Mi Lista privada (myListApi.ts): LRU queryCache, firma canónica
// y normalización/mapeo de filas crudas de Supabase.
// =================================================================

import { LRUCache } from "lru-cache";
import { TEXT_FILTER_KEYS } from "./constants.js";
import { assignMappedMovieFields } from "./utils.js";
import { getUserDataForMovie, updateUserDataForMovie } from "./state.js";
import { toSlug } from "./contracts.js";
import type { ActiveFilters, ApiResponse, MappedMovie, Movie, SupabaseMovieRow } from "./types.js";

// TTL de 30 minutos: el catálogo es estable y no requiere refresco inmediato.
export const queryCache = new LRUCache<string, ApiResponse>({
  max: 300, // Guardar hasta 300 páginas de resultados
  ttl: 1000 * 60 * 30,
  updateAgeOnGet: true,
});

// Crea una firma única para recordar una búsqueda exacta (Ej: "accion-pagina-2")
export const createCanonicalCacheKey = (
  filters: ActiveFilters & { explicitOffset?: number | null },
  page: number,
  pageSize: number
): string => {
  const norm: Record<string, unknown> = {};

  Object.keys(filters).sort().forEach((k) => {
    const v = filters[k as keyof ActiveFilters];

    if (v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) return;

    if (Array.isArray(v)) {
      const clonedArray = v.map((x) => (x !== null && x !== undefined ? String(x) : ""));
      if (TEXT_FILTER_KEYS.has(k)) {
        norm[k] = clonedArray.map((x) => x.trim().toLowerCase()).sort();
      } else {
        norm[k] = clonedArray.sort();
      }
    } else if (typeof v === "object") {
      norm[k] = JSON.parse(JSON.stringify(v));
    } else {
      norm[k] = TEXT_FILTER_KEYS.has(k) ? String(v).trim().toLowerCase() : v;
    }
  });

  return JSON.stringify({ filters: norm, page, pageSize });
};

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
        updateUserDataForMovie(m.id, {
          rating: rawEntry.rating,
          onWatchlist: rawEntry.on_watchlist,
          note: rawEntry.note || null,
        });
      }
    }
  }

  const isSeries = m.type && String(m.type).toLowerCase().startsWith("s");
  const fallbackSlug = m.title ? `${toSlug(String(m.title))}${m.year ? `-${m.year}` : ""}` : "";
  const slug = typeof m.slug === "string" && m.slug.length > 0 ? m.slug : fallbackSlug;

  const { countries: rawCountries, user_movie_entries: _rawEntries, ...rest } = m;

  return {
    ...rest,
    slug,
    genres: m.genres || m.genres_list || null,
    directors: m.directors || m.directors_list || null,
    actors: m.actors || m.actors_list || null,
    genres_list: m.genres_list || m.genres || null,
    directors_list: m.directors_list || m.directors || null,
    actors_list: m.actors_list || m.actors || null,
    original_title: m.original_title || m.title || null,
    year_end: isSeries ? m.year_end : null,
    episodes: isSeries ? m.episodes : null,
    country: rawCountries?.name || m.country || null,
    country_code: rawCountries?.code || m.country_code || null,
    last_synced_at:
      typeof m.last_synced_at === "number"
        ? m.last_synced_at
        : m.last_synced_at
          ? Math.floor(new Date(m.last_synced_at).getTime() / 1000)
          : 0,
  } as unknown as Movie;
}

/**
 * Normaliza y mapea una fila cruda a MappedMovie en una sola asignación de objeto (sin doble clonado).
 */
export function shapeAndMapRawMovieRow(mRaw: unknown): MappedMovie {
  const shaped = shapeRawMovieRow(mRaw);
  return assignMappedMovieFields(shaped as unknown as Record<string, unknown>, shaped);
}
