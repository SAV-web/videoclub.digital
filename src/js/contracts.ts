// =================================================================
//                 CONTRATOS DE DATOS DE LA APLICACIÓN
// =================================================================
// Este módulo define las formas válidas de estado, filtros, respuestas
// de API y errores. Es una frontera ligera: normaliza entradas externas
// y evita que datos inválidos se propaguen por la UI.
// =================================================================

import { CONFIG, DEFAULTS, TEXT_FILTER_KEYS, SEARCH_INPUT_MAX_LENGTHS } from "./constants.js";
import { ActiveFilters, Movie, UserMovieEntry } from "./types.js";
import {
  toSlug,
  OFFICIAL_GENRES,
  GENRE_SLUG_MAP,
  genreToSlug,
  slugToGenre,
  COUNTRY_SLUG_MAP,
  countryToSlug,
  slugToCountry,
  STUDIO_SLUGS,
  SELECTION_SLUGS,
  slugToPersonQuery,
} from "../shared/slugs.js";

// Re-exportamos para que los módulos SPA que ya importan de contracts no se rompan
export {
  toSlug,
  OFFICIAL_GENRES,
  GENRE_SLUG_MAP,
  genreToSlug,
  slugToGenre,
  COUNTRY_SLUG_MAP,
  countryToSlug,
  slugToCountry,
  STUDIO_SLUGS,
  SELECTION_SLUGS,
  slugToPersonQuery,
};

const SORT_VALUES = new Set<string>([
  "relevance,asc",
  "year,desc",
  "year,asc",
  "fa_rating,desc",
  "imdb_rating,desc",
  "fa_votes,desc",
  "imdb_votes,desc",
]);
const MEDIA_TYPES = new Set<string>(["all", "movies", "series"]);
const MY_LIST_MODES = new Set<string | null>([null, "rated", "watchlist", "mixed"]);

export const ERROR_CODES = {
  ABORTED: "ABORTED",
  AUTH_REQUIRED: "AUTH_REQUIRED",
  CONFIGURATION: "CONFIGURATION",
  DATABASE: "DATABASE",
  NETWORK: "NETWORK",
  VALIDATION: "VALIDATION",
  UNKNOWN: "UNKNOWN",
} as const;

/**
 * Convierte una cadena de filtro de año en una tupla [minYear, maxYear].
 * Soporta rangos cerrados ("1980-2020"), abiertos ("2011-", "-1970"), años individuales ("1995") o null.
 */
export function parseYearRangeRaw(yearStr?: string | null): [number, number] {
  if (!yearStr || !yearStr.trim()) return [CONFIG.YEAR_MIN, CONFIG.YEAR_MAX];
  const trimmed = yearStr.trim();

  if (!trimmed.includes("-")) {
    const singleYear = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(singleYear)) return [CONFIG.YEAR_MIN, CONFIG.YEAR_MAX];
    return [singleYear, singleYear];
  }

  const parts = trimmed.split("-");
  const rawStart = parts[0].trim();
  const rawEnd = parts.slice(1).join("-").trim();

  const startNum = rawStart ? Number.parseInt(rawStart, 10) : NaN;
  const endNum = rawEnd ? Number.parseInt(rawEnd, 10) : NaN;

  const min = Number.isFinite(startNum) ? startNum : CONFIG.YEAR_MIN;
  const max = Number.isFinite(endNum) ? endNum : CONFIG.YEAR_MAX;

  return [min, max];
}

export const FILTER_KEYS: ReadonlyArray<string> = [
  "searchTerm",
  "genre",
  "year",
  "country",
  "director",
  "actor",
  "actor2",
  "selection",
  "studio",
  "sort",
  "mediaType",
  "excludedGenres",
  "excludedCountries",
  "myList",
];

const LIST_FILTER_KEYS = new Set<string>(["excludedGenres", "excludedCountries"]);

export type ErrorCode = typeof ERROR_CODES[keyof typeof ERROR_CODES];

export class AppError extends Error {
  override readonly name = "AppError";
  readonly code: ErrorCode;
  readonly cause: unknown;

  constructor(code: ErrorCode, message: string, cause: unknown = null) {
    super(message);
    this.code = code;
    this.cause = cause;
  }
}

export const createAppError = (code: ErrorCode, message: string, cause: unknown = null): AppError => 
  new AppError(code, message, cause);

export function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  if (signal && !signal.aborted) {
    // Si el llamador proveyó un AbortSignal explícito y este NO está abortado,
    // la aplicación no canceló la operación. Cualquier error de red o socket
    // no debe ser interpretado como una cancelación voluntaria.
    return false;
  }
  const err = error as Record<string, unknown> | null | undefined;
  if (!err) return false;
  return err.name === "AbortError" ||
    err.code === ERROR_CODES.ABORTED ||
    (typeof err.message === "string" && (
      err.message.toLowerCase().includes("abort") ||
      err.message.toLowerCase().includes("cancel")
    )) ||
    (typeof (err.details) === "string" && (
      (err.details as string).toLowerCase().includes("abort") ||
      (err.details as string).toLowerCase().includes("cancel")
    )) ||
    (err.cause ? isAbortError(err.cause) : false);
}

export function toAppError(
  error: unknown, 
  fallbackCode: ErrorCode = ERROR_CODES.UNKNOWN, 
  fallbackMessage: string = "Ha ocurrido un error inesperado."
): AppError {
  if (error instanceof AppError) return error;
  if (isAbortError(error)) return createAppError(ERROR_CODES.ABORTED, "Petición cancelada.", error);
  const err = error as Record<string, unknown> | null | undefined;
  if (typeof err?.message === "string" && err.message.includes("Failed to fetch")) {
    return createAppError(ERROR_CODES.NETWORK, "Error de conexión. Revisa tu internet.", error);
  }
  const errMsg = typeof err?.message === "string" ? err.message : fallbackMessage;
  return createAppError(fallbackCode, errMsg, error);
}

export function normalizePageNumber(value: unknown, fallback: number = 1): number {
  const page = Number.parseInt(String(value), 10);
  return Number.isFinite(page) && page > 0 ? page : fallback;
}

export function normalizeTotalMovies(value: unknown): number {
  const total = Number.parseInt(String(value), 10);
  if (!Number.isFinite(total)) return 0;
  return Math.max(-1, total);
}

export function normalizePageSize(value: unknown, fallback: number = CONFIG.ITEMS_PER_PAGE): number {
  const pageSize = Number.parseInt(String(value), 10);
  return Number.isFinite(pageSize) && pageSize > 0 ? pageSize : fallback;
}

export function normalizeOffset(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const offset = Number.parseInt(String(value), 10);
  return Number.isFinite(offset) && offset >= 0 ? offset : null;
}

export const SORT_SLUG_MAP: Record<string, string> = {
  recientes: "year,desc",
  antiguas: "year,asc",
  "nota-fa": "fa_rating,desc",
  "nota-imdb": "imdb_rating,desc",
  "votos-fa": "fa_votes,desc",
  "votos-imdb": "imdb_votes,desc",
};

export const REVERSE_SORT_SLUG_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(SORT_SLUG_MAP).map(([slug, val]) => [val, slug])
);

export function normalizeSort(value: unknown): string {
  const strValue = String(value ?? "").trim().toLowerCase();
  if (SORT_SLUG_MAP[strValue]) return SORT_SLUG_MAP[strValue];
  if (SORT_VALUES.has(strValue)) return strValue;
  return DEFAULTS.SORT;
}

export function normalizeMediaType(value: unknown): "all" | "movies" | "series" {
  const strValue = String(value ?? "");
  return MEDIA_TYPES.has(strValue) ? (strValue as "all" | "movies" | "series") : (DEFAULTS.MEDIA_TYPE as "all" | "movies" | "series");
}

export function normalizeMyList(value: unknown): null | "rated" | "watchlist" | "mixed" {
  const normalized = value === true || value === "true" ? "mixed" : value;
  const strValue = normalized === null || normalized === undefined ? null : String(normalized);
  return MY_LIST_MODES.has(strValue) ? (strValue as null | "rated" | "watchlist" | "mixed") : null;
}

export function normalizeYearRange(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const str = String(value).trim();
  if (!str) return null;

  const [rawStart, rawEnd] = parseYearRangeRaw(str);
  const minYear = CONFIG.YEAR_MIN;
  const maxYear = CONFIG.YEAR_MAX;
  const start = Math.min(Math.max(rawStart, minYear), maxYear);
  const end = Math.min(Math.max(rawEnd, minYear), maxYear);
  const orderedStart = Math.min(start, end);
  const orderedEnd = Math.max(start, end);

  // Si cubre todo el rango disponible (ej: 1900 a YEAR_MAX), se considera sin filtro activo
  if (orderedStart <= minYear && orderedEnd >= maxYear) {
    return null;
  }

  // Un solo año exacto: "1995"
  if (orderedStart === orderedEnd) {
    return String(orderedStart);
  }

  // Rango abierto hacia el futuro: desde un año hasta el máximo actual (ej: "2011-")
  if (orderedStart > minYear && orderedEnd >= maxYear) {
    return `${orderedStart}-`;
  }

  // Rango abierto hacia el pasado: desde el origen hasta un año tope (ej: "-1970")
  if (orderedStart <= minYear && orderedEnd < maxYear) {
    return `-${orderedEnd}`;
  }

  // Rango cerrado intermedio (ej: "1990-2005")
  return `${orderedStart}-${orderedEnd}`;
}

export function normalizeTextValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : (value !== null && value !== undefined ? String(value).trim() : "");
}

export function normalizeNullableText(value: unknown): string | null {
  const text = normalizeTextValue(value);
  return text.length > 0 ? text : null;
}

function normalizeBoundedText(value: unknown, maxLength?: number): string {
  const text = normalizeTextValue(value);
  return maxLength && text.length > maxLength ? text.slice(0, maxLength).trimEnd() : text;
}

function normalizeBoundedNullableText(value: unknown, maxLength?: number): string | null {
  const text = normalizeBoundedText(value, maxLength);
  return text.length > 0 ? text : null;
}

// Los mapas canónicos de slugs (GENRE_SLUG_MAP, COUNTRY_SLUG_MAP, STUDIO_SLUGS, SELECTION_SLUGS)
// y sus funciones asociadas se gestionan de forma centralizada en ../shared/slugs.js y se re-exportan arriba.

export function buildPrettyPath(filters: {
  genre?: string | null;
  country?: string | null;
  studio?: string | null;
  selection?: string | null;
  director?: string | null;
  actor?: string | null;
  primaryPersonRole?: "director" | "actor" | null;
  excludedGenres?: string[];
  excludedCountries?: string[];
}): string {
  // 1. Prioridad: Entidades VIP de Persona (excluyentes de catálogo)
  const preferActorFirst = filters.primaryPersonRole === "actor" && Boolean(filters.actor);
  if (!preferActorFirst && filters.director) {
    const dirSlug = toSlug(filters.director);
    return dirSlug ? `/director/${dirSlug}/` : "/";
  }

  if (filters.actor) {
    const actSlug = toSlug(filters.actor);
    return actSlug ? `/actor/${actSlug}/` : "/";
  }

  if (filters.director) {
    const dirSlug = toSlug(filters.director);
    return dirSlug ? `/director/${dirSlug}/` : "/";
  }

  // 2. Jerarquía de Catálogo
  const segments: string[] = [];

  const hasExcludedGenres = Array.isArray(filters.excludedGenres) && filters.excludedGenres.length > 0;
  const genreSlug = !hasExcludedGenres ? genreToSlug(filters.genre) : null;
  if (genreSlug) segments.push(genreSlug);

  const hasExcludedCountries = Array.isArray(filters.excludedCountries) && filters.excludedCountries.length > 0;
  const countrySlug = !hasExcludedCountries ? countryToSlug(filters.country) : null;
  if (countrySlug) segments.push(countrySlug);

  if (filters.selection) {
    const selCode = filters.selection.toLowerCase().trim();
    if (SELECTION_SLUGS.has(selCode)) segments.push(selCode);
  } else if (filters.studio) {
    const stuCode = filters.studio.toLowerCase().trim();
    if (STUDIO_SLUGS.has(stuCode)) segments.push(stuCode);
  }

  if (hasExcludedGenres) {
    filters.excludedGenres!.forEach(g => {
      const slug = genreToSlug(g);
      if (slug) segments.push(`no-${slug}`);
    });
  }

  if (hasExcludedCountries) {
    filters.excludedCountries!.forEach(c => {
      const slug = countryToSlug(c);
      if (slug) segments.push(`no-${slug}`);
    });
  }

  if (segments.length === 0) return "/";
  return `/${segments.join("/")}/`;
}

export function parsePrettyPath(pathname: string): {
  genre: string | null;
  country: string | null;
  studio: string | null;
  selection: string | null;
  director: string | null;
  actor: string | null;
  excludedGenres: string[];
  excludedCountries: string[];
} {
  const result = {
    genre: null as string | null,
    country: null as string | null,
    studio: null as string | null,
    selection: null as string | null,
    director: null as string | null,
    actor: null as string | null,
    excludedGenres: [] as string[],
    excludedCountries: [] as string[]
  };

  if (!pathname || pathname === "/") return result;

  let cleanPath = pathname;
  if (cleanPath.startsWith("/videoclub.digital/")) {
    cleanPath = cleanPath.slice("/videoclub.digital".length);
  }

  const rawSegments = cleanPath.split("/").map(s => s.trim().toLowerCase()).filter(Boolean);
  if (rawSegments.length === 0) return result;

  // 1. Detección de prefijo de persona /director/{slug}/ o /actor/{slug}/
  // NOTA DE CONTRATO CRÍTICO:
  // `slugToPersonQuery` convierte todos los guiones en espacios (ej. "daniel-day-lewis" -> "daniel day lewis").
  // Esta transformación con pérdida (lossy) delega obligatoriamente al backend en PostgreSQL:
  //   1. Reconstrucción de slug (d.slug) y matching exacto por alias.
  //   2. Fallback alfanumérico estricto (`regexp_replace(..., '[^a-z0-9]', '', 'g')`) para casar
  //      nombres con guiones reales ("Daniel Day-Lewis", "Jean-Luc Godard") en Fases 3.6 y 3.7 de `search_movies_offset`.
  if (rawSegments[0] === "director" && rawSegments.length >= 2) {
    result.director = slugToPersonQuery(rawSegments.slice(1).join("-"));
    return result;
  }

  if (rawSegments[0] === "actor" && rawSegments.length >= 2) {
    result.actor = slugToPersonQuery(rawSegments.slice(1).join("-"));
    return result;
  }

  // 2. Detección de filtros de catálogo posicionales/semánticos y exclusiones
  for (const seg of rawSegments) {
    if (seg.startsWith("no-")) {
      const noSlug = seg.slice(3);
      const exGenre = slugToGenre(noSlug);
      if (exGenre) {
        result.excludedGenres.push(exGenre);
      } else if (COUNTRY_SLUG_MAP[noSlug]) {
        result.excludedCountries.push(COUNTRY_SLUG_MAP[noSlug]);
      }
    } else if (SELECTION_SLUGS.has(seg)) {
      result.selection = seg;
      result.studio = null;
    } else if (STUDIO_SLUGS.has(seg)) {
      result.studio = seg;
      result.selection = null;
    } else {
      const g = slugToGenre(seg);
      if (g) {
        result.genre = g;
      } else if (COUNTRY_SLUG_MAP[seg]) {
        result.country = COUNTRY_SLUG_MAP[seg];
      }
    }
  }

  // Regla de exclusividad estricta: genre y excludedGenres NUNCA pueden coexistir.
  // country y excludedCountries NUNCA pueden coexistir. La exclusión anula el positivo.
  if (result.excludedGenres.length > 0) {
    result.genre = null;
  }
  if (result.excludedCountries.length > 0) {
    result.country = null;
  }

  return result;
}

/**
 * Detecta y devuelve el prefijo base de la aplicación (ej: "/videoclub.digital" en GitHub Pages o "" en dominio raíz).
 */
export function getAppBasePath(): string {
  if (typeof window !== "undefined" && window.location.pathname.startsWith("/videoclub.digital")) {
    return "/videoclub.digital";
  }
  return "";
}

/**
 * Genera la URL absoluta/canónica para un enlace de filtro individual (Director, Actor, Género, Año, etc.)
 * Garantiza que al hacer clic o hover, la URL apunte al path canónico desde la raíz del dominio:
 *  - director: "/director/robert-zemeckis/"
 *  - actor:    "/actor/tom-hanks/"
 *  - genre:    "/comedia/"
 *  - year:     "/?year=1994"
 *  - country:  "/espana/"
 *  - studio:   "/warner/"
 *  - selection:"/criterion/"
 */
const PRETTY_PATH_FILTER_TYPES = new Set(["director", "actor", "genre", "country", "studio", "selection"]);

export function buildFilterUrl(type: string, value: string): string {
  const basePrefix = getAppBasePath();
  if (!value) return `${basePrefix}/`;

  if (type === "year") {
    return `${basePrefix}/?year=${encodeURIComponent(value)}`;
  }
  if (PRETTY_PATH_FILTER_TYPES.has(type)) {
    return `${basePrefix}${buildPrettyPath({ [type]: value } as Parameters<typeof buildPrettyPath>[0])}`;
  }
  return `${basePrefix}/`;
}

export function normalizeStudioCode(value: unknown): string | null {
  const text = normalizeTextValue(value).toLowerCase();
  if (!text || !STUDIO_SLUGS.has(text)) return null;
  return text;
}

export function normalizeSelectionCode(value: unknown): string | null {
  const text = normalizeTextValue(value).toLowerCase();
  if (!text || !SELECTION_SLUGS.has(text)) return null;
  return text;
}

export function normalizeStringList(value: unknown): string[] {
  const source = Array.isArray(value) 
    ? value 
    : (typeof value === "string" ? value.split(",") : (value !== null && value !== undefined ? [String(value)] : []));
  return [...new Set(source.map(normalizeTextValue).filter(Boolean))];
}

export function normalizeFilterValue(key: string, value: unknown): unknown {
  if (!FILTER_KEYS.includes(key)) return undefined;
  if (key === "sort") return normalizeSort(value);
  if (key === "mediaType") return normalizeMediaType(value);
  if (key === "myList") return normalizeMyList(value);
  if (key === "year") return normalizeYearRange(value);
  if (key === "studio") return normalizeStudioCode(value);
  if (key === "selection") return normalizeSelectionCode(value);
  if (LIST_FILTER_KEYS.has(key)) return normalizeStringList(value);
  if (key === "searchTerm") return normalizeBoundedText(value, SEARCH_INPUT_MAX_LENGTHS.searchTerm);
  if (TEXT_FILTER_KEYS.has(key)) return normalizeBoundedNullableText(value, SEARCH_INPUT_MAX_LENGTHS[key]);
  return value;
}

export function normalizeActiveFilters(filters: Partial<ActiveFilters> = {}): ActiveFilters {
  let director = normalizeBoundedNullableText(filters.director, SEARCH_INPUT_MAX_LENGTHS.director);
  let actor = normalizeBoundedNullableText(filters.actor, SEARCH_INPUT_MAX_LENGTHS.actor);
  let actor2 = normalizeBoundedNullableText(filters.actor2, SEARCH_INPUT_MAX_LENGTHS.actor2);

  if (!actor && actor2) {
    actor = actor2;
    actor2 = null;
  }
  if (director && actor && toSlug(director) === toSlug(actor)) {
    if (filters.primaryPersonRole === "actor") {
      director = null;
    } else {
      actor = null;
    }
  }
  if (director && actor && actor2) {
    actor2 = null;
  }
  if (actor && actor2 && toSlug(actor) === toSlug(actor2)) {
    actor2 = null;
  }

  const primaryPersonRole =
    director && actor
      ? (filters.primaryPersonRole === "actor" ? "actor" : "director")
      : (director ? "director" : (actor ? "actor" : null));

  return {
    searchTerm: normalizeBoundedText(filters.searchTerm, SEARCH_INPUT_MAX_LENGTHS.searchTerm),
    genre: normalizeBoundedNullableText(filters.genre, SEARCH_INPUT_MAX_LENGTHS.genre),
    year: normalizeYearRange(filters.year),
    country: normalizeBoundedNullableText(filters.country, SEARCH_INPUT_MAX_LENGTHS.country),
    director,
    actor,
    actor2,
    primaryPersonRole,
    selection: normalizeSelectionCode(filters.selection),
    studio: normalizeStudioCode(filters.studio),
    sort: normalizeSort(filters.sort),
    mediaType: normalizeMediaType(filters.mediaType),
    excludedGenres: normalizeStringList(filters.excludedGenres),
    excludedCountries: normalizeStringList(filters.excludedCountries),
    myList: normalizeMyList(filters.myList),
  };
}

/**
 * Devuelve cuántas personas activas hay actualmente en los filtros (0, 1 o 2).
 */
export interface ActivePersonEntry {
  filterKey: "director" | "actor" | "actor2";
  role: "director" | "actor";
  name: string;
}

/**
 * Devuelve las personas activas ordenadas según el rol primario elegido (1 o 2).
 */
export function getOrderedActivePeople(
  filters: Partial<Pick<ActiveFilters, "director" | "actor" | "actor2" | "primaryPersonRole">>
): ActivePersonEntry[] {
  const entries: ActivePersonEntry[] = [];
  if (filters.primaryPersonRole === "actor" && filters.actor) {
    entries.push({ filterKey: "actor", role: "actor", name: filters.actor });
    if (filters.director) entries.push({ filterKey: "director", role: "director", name: filters.director });
    if (filters.actor2) entries.push({ filterKey: "actor2", role: "actor", name: filters.actor2 });
  } else {
    if (filters.director) entries.push({ filterKey: "director", role: "director", name: filters.director });
    if (filters.actor) entries.push({ filterKey: "actor", role: "actor", name: filters.actor });
    if (filters.actor2) entries.push({ filterKey: "actor2", role: "actor", name: filters.actor2 });
  }
  return entries.length === 1 || entries.length === 2 ? entries : [];
}

export function getActivePeopleCount(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2">
): number {
  return (filters.director ? 1 : 0) + (filters.actor ? 1 : 0) + (filters.actor2 ? 1 : 0);
}

/**
 * Evalúa si se puede combinar o sustituir el segundo VIP mediante el botón '+'.
 * Reglas:
 *  - 1 o 2 personas activas actualmente y el primer VIP ancla debe ser VIP.
 *  - La persona destino también debe pertenecer a la selección VIP.
 *  - Permitido: Director + Actor o Actor + Actor (nunca 2 Directores).
 *  - Nunca permite cruzar a la misma persona consigo misma como Director y Actor.
 *  - Si ya hay 2 personas activas, pulsar '+' sustituye al segundo VIP sin repetir personas activas.
 */
export function canCombinePersonFilter(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2" | "primaryPersonRole">,
  targetType: "director" | "actor",
  targetName: string | null | undefined,
  isTargetVip: boolean,
  isCurrentVip: boolean
): boolean {
  if (!isCurrentVip || !isTargetVip || !targetName || !targetName.trim()) return false;
  const activeCount = getActivePeopleCount(filters);
  if (activeCount < 1 || activeCount > 2) return false;
  const targetSlug = toSlug(targetName);
  if (!targetSlug) return false;

  if (targetType === "director" && filters.director && (filters.primaryPersonRole !== "actor" || !filters.actor)) {
    return false;
  }
  if (filters.director && toSlug(filters.director) === targetSlug) return false;
  if (filters.actor && toSlug(filters.actor) === targetSlug) return false;
  if (targetType === "actor" && filters.actor2 && toSlug(filters.actor2) === targetSlug) return false;
  return true;
}

export function areContractValuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    const leftList = normalizeStringList(left);
    const rightList = normalizeStringList(right);
    return leftList.length === rightList.length && leftList.every((item, index) => item === rightList[index]);
  }
  return left === right;
}

export function normalizeMovieId(value: unknown): number | null {
  const movieId = Number.parseInt(String(value), 10);
  return Number.isFinite(movieId) && movieId > 0 ? movieId : null;
}

export function normalizeUserMovieEntry(entry: unknown = {}): UserMovieEntry {
  if (!entry || typeof entry !== "object") return Object.freeze({ rating: null, onWatchlist: false, note: null });
  const e = entry as Record<string, unknown>;
  const ratingVal = e.rating === null || e.rating === undefined ? null : Number.parseInt(String(e.rating), 10);
  const rating = Number.isFinite(ratingVal) && ratingVal !== null && ratingVal >= 1 && ratingVal <= 10 ? ratingVal : null;
  const onWatchlist = e.onWatchlist === true || e.on_watchlist === true;
  const rawNote = typeof e.note === "string" ? e.note.trim() : null;
  const note = rawNote && rawNote.length > 0 ? rawNote.slice(0, 280) : null;
  return Object.freeze({ rating, onWatchlist, note });
}

export function normalizeUserMovieData(data: unknown = {}): Record<string, UserMovieEntry> {
  if (!data || typeof data !== "object") return {};
  return Object.fromEntries(
    Object.entries(data as Record<string, unknown>)
      .map(([movieId, entry]) => {
        const id = normalizeMovieId(movieId);
        return [id !== null ? String(id) : null, normalizeUserMovieEntry(entry)] as const;
      })
      .filter(([movieId]) => movieId !== null) as Array<[string, UserMovieEntry]>
  );
}

interface MovieQueryParams {
  activeFilters?: Partial<ActiveFilters>;
  currentPage?: unknown;
  pageSize?: unknown;
  requestCount?: boolean;
  explicitOffset?: unknown;
}

export function normalizeMovieQuery({ activeFilters, currentPage, pageSize, requestCount, explicitOffset }: MovieQueryParams) {
  return {
    activeFilters: normalizeActiveFilters(activeFilters),
    currentPage: normalizePageNumber(currentPage),
    pageSize: normalizePageSize(pageSize),
    requestCount: requestCount !== false,
    explicitOffset: normalizeOffset(explicitOffset),
  };
}

export function normalizeMovieRows(items: unknown): Movie[] {
  return Array.isArray(items)
    ? items.filter((item): item is Movie => 
        !!(item && typeof item === "object" && normalizeMovieId((item as Record<string, unknown>).id) !== null && typeof (item as Record<string, unknown>).title === "string")
      )
    : [];
}

export function normalizeMoviesResponse<T = Movie>(
  response: unknown, 
  mapItem: (item: Movie) => T = (item: Movie) => item as unknown as T
): { total: number; items: T[]; aborted?: boolean } {
  const resp = response as Record<string, unknown> | null | undefined;
  return {
    total: normalizeTotalMovies(resp?.total ?? -1),
    items: normalizeMovieRows(resp?.items).map(mapItem),
    ...(resp?.aborted ? { aborted: true } : {}),
  };
}


