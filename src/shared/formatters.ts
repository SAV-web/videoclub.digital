// =================================================================
//          FORMATEADORES COMPARTIDOS (src/shared/formatters.ts)
// =================================================================
// Funciones puras de formateo y cálculo compartidas entre SPA y Astro.
// =================================================================

import { POSTER_BASE_URL } from "./constants.js";

/**
 * Obtiene la URL completa del póster WebP optimizado a partir del slug o entidad de película.
 */
export function getPosterUrl(slugOrMovie: string | { slug?: string | null } | null | undefined): string {
  if (!slugOrMovie) return "";
  const rawSlug = typeof slugOrMovie === "object" ? slugOrMovie.slug : slugOrMovie;
  if (!rawSlug) return "";
  return `${POSTER_BASE_URL}${rawSlug}.avif`;
}

/**
 * Convierte un texto separado por comas ("Drama, Suspense") o array en un array de strings limpios.
 */
export function parseList(value: string[] | string | null | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean);
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Formatea la presentación del número de votos unificado para reverso, modal y SEO:
 * - Menos de 100 votos: poner 100
 * - De 100 a 999: redondear al 50 (ej: 361 -> 350)
 * - De 1000 a 9999: redondear al 100 con punto de millar (ej: 1240 -> 1.200)
 * - De 10000 a 99999: redondear al 500 con punto de millar (ej: 12340 -> 12.500)
 * - De 100000 a 999999: redondear al 1000, truncar 000 y presentar con "k" (ej: 261400 -> 261 k)
 * - Desde 1000000: redondear al 1000, truncar al 10000 y presentar con "M" (ej: 1726000 -> 1,73 M)
 */
export function formatVotesUnified(votes: number | string | null | undefined): string {
  if (votes === null || votes === undefined || votes === '') return '';
  const numVotes = typeof votes === 'number' ? votes : parseInt(String(votes).replace(/\D/g, ''), 10);
  if (!numVotes || isNaN(numVotes) || numVotes <= 0) return '';

  // Desde 1.000.000: redondear al 1000, truncar al 10000 (2 decimales) y presentar con "M"
  if (numVotes >= 1000000) {
    const roundedThousand = Math.round(numVotes / 1000) * 1000;
    const millions = Math.round(roundedThousand / 10000) / 100;
    const formatted = String(millions).replace('.', ',');
    return `${formatted} M`;
  }

  // De 100.000 a 999.999: redondear al 1000, truncar 000 y presentar con "k"
  if (numVotes >= 100000) {
    const k = Math.round(numVotes / 1000);
    if (k >= 1000) return '1 M';
    return `${k} k`;
  }

  // De 10.000 a 99.999: redondear al 500 con punto de millares
  if (numVotes >= 10000) {
    const rounded = Math.round(numVotes / 500) * 500;
    if (rounded >= 100000) return `${rounded / 1000} k`;
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }

  // De 1.000 a 9.999: redondear al 100 con punto de millares
  if (numVotes >= 1000) {
    const rounded = Math.round(numVotes / 100) * 100;
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }

  // De 100 a 999: redondear al 50
  if (numVotes >= 100) {
    const rounded = Math.round(numVotes / 50) * 50;
    return String(rounded);
  }

  // Menos de 100 votos: poner 100
  return '100';
}


/**
 * Reemplaza guiones dentro de palabras ("Sci-Fi", "Gordon-Levitt", "Day-Lewis")
 * por guiones no divisibles (U+2011) para evitar que salten de línea por la mitad.
 */
export function preserveHyphenatedWords(text: string | null | undefined): string {
  if (!text) return "";
  const sanitized = text.replace(/\s+([,.:;!?])/g, "$1");
  return sanitized.replace(/([a-zA-ZáéíóúÁÉÍÓÚñÑ0-9])-(?=[a-zA-ZáéíóúÁÉÍÓÚñÑ0-9])/g, "$1\u2011");
}

/**
 * Determina si el registro corresponde a una Serie de TV.
 */
export function isSeriesType(type: string | null | undefined): boolean {
  return Boolean(type && String(type).trim().toLowerCase().startsWith("s"));
}

/**
 * Determina si el registro corresponde a una Miniserie (SSOT entre SPA y Edge SSR/Markdown).
 */
export function isMiniseriesType(
  type: string | null | undefined,
  yearEnd?: string | number | null
): boolean {
  const typeUpper = String(type || "").toUpperCase().trim();
  return (
    typeUpper === "SM" ||
    typeUpper === "SAM" ||
    typeUpper === "SDM" ||
    String(yearEnd ?? "").trim().toUpperCase() === "M"
  );
}

/**
 * Formatea la duración en minutos a un texto legible ("1 h 45 m", "45′", etc.).
 */
export function formatRuntime(minutes: string | number | null | undefined, isSeries: boolean = false): string {
  const num = typeof minutes === "number" ? minutes : parseInt(String(minutes || 0), 10);
  if (!num || isNaN(num) || num <= 0) {
    return isSeries ? "Serie TV" : "Película";
  }
  if (isSeries) {
    return `${num}′`;
  }
  const hrs = Math.floor(num / 60);
  const mins = num % 60;
  if (hrs === 0) return `${mins} m`;
  if (mins === 0) return `${hrs} h`;
  return `${hrs} h ${mins} m`;
}

/**
 * Formatea el bloque de episodios y duración para la modal:
 * - Series: "10 ep. x 30 min.", "10 ep." o "30 min."
 * - Películas: "1 h. 45 min.", "2 h.", "45 min." o "Película"
 */
export function formatModalDuration(
  minutes: string | number | null | undefined,
  episodes: string | number | null | undefined,
  isSeries: boolean = false
): { episodesText: string; durationText: string } {
  const numMinutes = typeof minutes === "number" ? minutes : parseInt(String(minutes || 0), 10);
  const numEpisodes = typeof episodes === "number" ? episodes : parseInt(String(episodes || 0), 10);

  if (isSeries) {
    const hasEpisodes = !isNaN(numEpisodes) && numEpisodes > 0;
    const hasMinutes = !isNaN(numMinutes) && numMinutes > 0;

    if (hasEpisodes && hasMinutes) {
      return {
        episodesText: `${numEpisodes} ep. x`,
        durationText: `${numMinutes} min.`
      };
    }
    if (hasEpisodes) {
      return {
        episodesText: `${numEpisodes} ep.`,
        durationText: ""
      };
    }
    if (hasMinutes) {
      return {
        episodesText: "",
        durationText: `${numMinutes} min.`
      };
    }
    return {
      episodesText: "",
      durationText: "Serie TV"
    };
  }

  // Películas
  if (!numMinutes || isNaN(numMinutes) || numMinutes <= 0) {
    return {
      episodesText: "",
      durationText: "Película"
    };
  }

  const hrs = Math.floor(numMinutes / 60);
  const mins = numMinutes % 60;

  let durationText = "";
  if (hrs === 0) {
    durationText = `${mins} min.`;
  } else if (mins === 0) {
    durationText = `${hrs} h.`;
  } else {
    durationText = `${hrs} h. ${mins} min.`;
  }

  return {
    episodesText: "",
    durationText
  };
}


/**
 * Formatea el año o rango de años de emisión de una película o serie.
 * Soporta códigos de tipo:
 * - 'S', 'SA', 'SD': serie terminada ('2011-19')
 * - 'S-': serie en emisión / no finalizada ('2022-')
 * - 'SM', 'SAM', 'SDM': miniseries ('2019 (M)' o '2019-20 (M)')
 */
export function formatYear(
  year: number | string | null | undefined,
  yearEnd: number | string | null | undefined,
  isSeries: boolean = false,
  fallback: string = "",
  type?: string | null
): string {
  if (!year) return fallback;
  const text = String(year);
  const typeUpper = (type || "").toUpperCase().trim();
  const isMini = typeUpper === "SM" || typeUpper === "SAM" || typeUpper === "SDM" || String(yearEnd).trim().toUpperCase() === "M";
  const isOngoing = (typeUpper.startsWith("S") && typeUpper.endsWith("-")) || String(yearEnd).trim().toLowerCase() === "current" || String(yearEnd).trim().toLowerCase() === "present" || String(yearEnd).trim().toLowerCase() === "actualidad" || String(yearEnd).trim() === "-";

  if (isSeries) {
    if (isOngoing) {
      return `${text}-`;
    }
    if (yearEnd && String(yearEnd).trim() !== "M" && String(yearEnd).trim() !== "") {
      const normEnd = String(yearEnd).trim();
      const startNum = Number.parseInt(text, 10);
      let endNum = Number.parseInt(normEnd, 10);
      if (normEnd.length <= 2 && Number.isFinite(endNum)) {
        endNum = endNum < 50 ? 2000 + endNum : 1900 + endNum;
      }
      const isCenturyChange = Number.isFinite(startNum) && Number.isFinite(endNum) && startNum < 2000 && endNum >= 2000;
      const endSuffix = normEnd.length === 4 ? normEnd.slice(-2) : normEnd;
      const formatted = isCenturyChange ? `${text}-'${endSuffix}` : `${text}-${endSuffix}`;
      return isMini ? `${formatted}\u00A0(M)` : formatted;
    }
    if (isMini) {
      return `${text}\u00A0(M)`;
    }
  }
  return text;
}

/**
 * Formatea un rango de años de filtro para la interfaz de usuario:
 * - "2005-" -> "desde 2005"
 * - "-2005" -> "hasta 2005"
 * - "1990-2005" -> "1990-2005"
 * - "2005" -> "2005"
 */
export function formatYearRangeLabel(year: string | null | undefined): string {
  if (!year) return "";
  const trimmed = year.trim();
  if (trimmed.startsWith("-")) {
    const end = trimmed.slice(1);
    return end ? `hasta ${end}` : "";
  }
  if (trimmed.endsWith("-")) {
    const start = trimmed.slice(0, -1);
    return start ? `desde ${start}` : "";
  }
  return trimmed;
}

/**
 * Devuelve la clase CSS correspondiente según la longitud del título (para Modal y fichas SSG).
 */
export function getTitleLengthClass(title: string | null | undefined): string {
  if (!title) return "";
  const len = title.length;
  if (len > 70) return "title-xxxl-long";
  if (len > 50) return "title-xxl-long";
  if (len > 35) return "title-xl-long";
  if (len > 25) return "title-long";
  if (len > 15) return "title-medium";
  return "";
}

const DIACRITICS_REGEX = /[\u0300-\u036f]/g;

/**
 * Normaliza cadenas de texto eliminando acentos, caracteres especiales internacionales
 * y convirtiendo a minúsculas para búsquedas y comparaciones consistentes.
 */
export function normalizeText(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[øØ]/g, "o")
    .replace(/[æÆ]/g, "ae")
    .replace(/[œŒ]/g, "oe")
    .replace(/[ß]/g, "ss")
    .replace(/[ðÐ]/g, "d")
    .replace(/[þÞ]/g, "th")
    .replace(/[łŁ]/g, "l")
    .replace(/[đĐ]/g, "d")
    .replace(/[ħĦ]/g, "h")
    .replace(/[ŋŊ]/g, "n")
    .replace(/[ıI]/g, "i")
    .normalize("NFD")
    .replace(DIACRITICS_REGEX, "")
    .trim()
    .replace(/\s+/g, " ");
}

export const MIN_STAR_THRESHOLD = 5.5;
export const LEVEL_TO_RATING_MAP = [5, 7, 9] as const;

/**
 * Convierte la nota numérica de usuario (1-10) al número discreto de estrellas visuales (0-3).
 */
export function calculateUserStars(rating: number | null | undefined): number {
  if (!rating) return 0;
  if (rating >= 9) return 3;
  if (rating >= 7) return 2;
  if (rating >= 5) return 1;
  return 0;
}

/**
 * Convierte una nota media continua (0-10) en un valor de llenado de 3 estrellas (0.0 a 3.0).
 */
export function calculateAverageStars(averageRating: number | null | undefined): number {
  if (averageRating === null || averageRating === undefined || averageRating <= MIN_STAR_THRESHOLD) return 0;
  if (averageRating >= 9) return 3;
  return ((averageRating - MIN_STAR_THRESHOLD) / 3.5) * 3;
}

/**
 * Calcula el promedio ponderado entre FilmAffinity e IMDb.
 * Fórmula de negocio: ((FA + 0.5) + (IMDb - 0.3)) / 2.0
 */
export function calculateWeightedAverageRating(
  faRating: number | null | undefined,
  imdbRating: number | null | undefined
): number | null {
  if (
    faRating !== null &&
    faRating !== undefined &&
    faRating > 0 &&
    imdbRating !== null &&
    imdbRating !== undefined &&
    imdbRating > 0
  ) {
    const avg = (faRating + 0.5 + (imdbRating - 0.3)) / 2.0;
    return Math.round(avg * 10) / 10;
  }
  return null;
}

export interface PersonAgeInfo {
  bYear: string;
  dYear: string;
  datesStr: string;
  ageStr: string;
}

/**
 * Calcula la información cronológica y edad de personas (vivas o fallecidas).
 */
export function computePersonAgeInfo(
  birthday: string | null | undefined,
  deathday: string | null | undefined
): PersonAgeInfo {
  if (!birthday) {
    return { bYear: "", dYear: "", datesStr: "", ageStr: "" };
  }

  const birthDate = new Date(birthday);
  if (isNaN(birthDate.getTime())) {
    return { bYear: "", dYear: "", datesStr: "", ageStr: "" };
  }

  const bYear = String(birthDate.getUTCFullYear());
  let dYear = "";
  let age = 0;
  let isDeceased = false;

  if (deathday) {
    const deathDate = new Date(deathday);
    if (!isNaN(deathDate.getTime())) {
      dYear = String(deathDate.getUTCFullYear());
      isDeceased = true;
      let diff = deathDate.getUTCFullYear() - birthDate.getUTCFullYear();
      const m = deathDate.getUTCMonth() - birthDate.getUTCMonth();
      if (m < 0 || (m === 0 && deathDate.getUTCDate() < birthDate.getUTCDate())) {
        diff--;
      }
      age = diff;
    }
  }

  if (!isDeceased) {
    const now = new Date();
    let diff = now.getUTCFullYear() - birthDate.getUTCFullYear();
    const m = now.getUTCMonth() - birthDate.getUTCMonth();
    if (m < 0 || (m === 0 && now.getUTCDate() < birthDate.getUTCDate())) {
      diff--;
    }
    age = diff;
  }

  let datesStr = `${bYear}-`;
  if (isDeceased) {
    const startNum = Number.parseInt(bYear, 10);
    const endNum = Number.parseInt(dYear, 10);
    const endSuffix = dYear.length === 4 ? dYear.slice(-2) : dYear;
    const isCenturyChange = Number.isFinite(startNum) && Number.isFinite(endNum) && Math.floor(startNum / 100) !== Math.floor(endNum / 100);
    datesStr = isCenturyChange ? `${bYear}-'${endSuffix}` : `${bYear}-${endSuffix}`;
  }
  const ageStr = isDeceased ? `✝ (${age})` : `(${age})`;

  return { bYear, dYear, datesStr, ageStr };
}

/**
 * Sanitiza una URL externa asegurando que utilice exclusivamente el protocolo seguro HTTPS (https://).
 * Bloquea esquemas no seguros como HTTP (inseguro/cleartext), `javascript:`, `data:`, `vbscript:`, etc.,
 * previniendo vulnerabilidades de DOM XSS, Stored XSS y degradación de transporte en la UI o SSR.
 * 
 * Si la URL no es válida o no utiliza https://, devuelve `null`.
 */
export function sanitizeExternalUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch (_) {
    // Si no es una URL absoluta válida con protocolo, se descarta por seguridad
  }

  return null;
}

