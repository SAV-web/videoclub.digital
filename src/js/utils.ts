/// <reference types="vite/client" />



// =================================================================
//                 CAJA DE HERRAMIENTAS (Utils)
// =================================================================
// Funciones puras y rápidas que se usan por toda la web.
// =================================================================

import { CONFIG, STUDIO_DATA } from "./constants.js";
import { ERROR_CODES, isAbortError, parseYearRangeRaw, buildFilterUrl, toSlug } from "./contracts.js";
export { parseYearRangeRaw, buildFilterUrl, toSlug };
import { Movie, MappedMovie } from "./types.js";

// --- IMPORTACIÓN Y RE-EXPORTACIÓN DE LA FUENTE ÚNICA DE FORMATEADORES (SSOT) ---
import {
  getPosterUrl,
  parseList,
  formatVotesUnified,
  preserveHyphenatedWords,
  isSeriesType,
  formatRuntime,
  formatModalDuration,
  formatYear,
  formatYearRangeLabel,
  getTitleLengthClass,
  normalizeText,
  calculateUserStars,
  calculateAverageStars,
  calculateWeightedAverageRating,
  computePersonAgeInfo,
  sanitizeExternalUrl,
} from "../shared/formatters.js";
import type { PersonAgeInfo } from "../shared/formatters.js";

export {
  getPosterUrl,
  parseList,
  formatVotesUnified,
  preserveHyphenatedWords,
  isSeriesType,
  formatRuntime,
  formatModalDuration,
  formatYear,
  formatYearRangeLabel,
  getTitleLengthClass,
  normalizeText,
  calculateUserStars,
  calculateAverageStars,
  calculateWeightedAverageRating,
  computePersonAgeInfo,
  sanitizeExternalUrl,
};
export type { PersonAgeInfo };

// Aliases de retrocompatibilidad
export const isMovieSeries = isSeriesType;
export const formatYearRange = formatYear;

// =================================================================
//          1. PREPARAR DATOS DE PELÍCULAS
// =================================================================

function splitCsvList(raw: string): string[] {
  if (!raw) return [];
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) result.push(trimmed);
  }
  return result;
}

/**
 * Asigna sobre un objeto existente las propiedades de presentación UI (MappedMovie)
 * evitando segundo clonado cuando el objeto recién construido parte de shapeRawMovieRow.
 */
export function assignMappedMovieFields(
  target: Record<string, unknown>,
  movie: Movie
): MappedMovie {
  const isSeries = isSeriesType(movie.type);
  const origTitle = movie.original_title?.trim();
  const title = movie.title || "";

  const genresStr = movie.genres || movie.genres_list || "";
  const directorsStr = movie.directors || movie.directors_list || "";
  const actorsStr = movie.actors || movie.actors_list || "";
  const studiosStr = movie.studios_list || "";

  const slug = (typeof movie.slug === "string" && movie.slug.length > 0)
    ? movie.slug
    : (title ? `${toSlug(title)}${movie.year ? `-${movie.year}` : ""}` : "");

  target.slug = slug;
  target.genres = genresStr;
  target.directors = directorsStr;
  target.actors = actorsStr;
  target.isSeries = isSeries;
  target.displayYear = formatYear(movie.year, movie.year_end, isSeries, "N/A", movie.type);
  target.posterUrl = getPosterUrl(slug);
  target.displayOriginalTitle = origTitle || title;
  target.hasOriginalTitle = Boolean(origTitle || title);
  target.displayEpisodes = isSeries && movie.episodes ? `${movie.episodes} x` : "";
  target.parsedActors = splitCsvList(actorsStr);
  target.parsedDirectors = splitCsvList(directorsStr);
  target.studioList = splitCsvList(studiosStr);

  return target as unknown as MappedMovie;
}

// Coge los datos brutos de la base de datos y los pone bonitos para usarlos en la web
export function mapMoviePayload(movie: Movie): MappedMovie {
  return assignMappedMovieFields({ ...movie }, movie);
}


// Protege contra símbolos raros en el buscador (Previene ataques ReDoS)
const escapeRegExp = (s: string): string => 
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Ilumina en negrita lo que has buscado, ignorando si pusiste acentos
export const highlightAccentInsensitive = (
  text: string | null | undefined, 
  searchTerm: string | null | undefined
): DocumentFragment | Text => {
  if (!text) return document.createTextNode("");
  if (!searchTerm) return document.createTextNode(text);

  const normalizedText = normalizeText(text);
  const normalizedSearch = normalizeText(searchTerm);
  const fragment = document.createDocumentFragment();
  const regex = new RegExp(escapeRegExp(normalizedSearch), "gi");
  
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(normalizedText)) !== null) {
    const matchIndex = match.index;
    if (matchIndex > lastIndex) {
      fragment.appendChild(document.createTextNode(text.substring(lastIndex, matchIndex)));
    }
    const strong = document.createElement("strong");
    strong.textContent = text.substring(matchIndex, matchIndex + searchTerm.length);
    fragment.appendChild(strong);
    lastIndex = matchIndex + searchTerm.length;
  }

  if (lastIndex === 0) return document.createTextNode(text);
  if (lastIndex < text.length) {
    fragment.appendChild(document.createTextNode(text.substring(lastIndex)));
  }

  return fragment;
};

// Pone la primera letra en mayúscula
export const capitalizeWords = (str: string | null | undefined): string => 
  str ? str.replace(/\b\w/g, l => l.toUpperCase()) : "";

// =================================================================
//          3. CONTROL DE TRÁFICO (Red y Clics)
// =================================================================

interface DebouncedFunction<T extends (...args: never[]) => void> {
  (...args: Parameters<T>): void;
  cancel(): void;
}

// El "Anti-Ametralladora": Espera a que termines de escribir para buscar
export const debounce = <T extends (...args: never[]) => void>(
  func: T, 
  delay: number
): DebouncedFunction<T> => {
  let timeout: number | undefined;
  
  const debounced = function (this: unknown, ...args: Parameters<T>) {
    window.clearTimeout(timeout);
    timeout = window.setTimeout(() => func.apply(this, args), delay);
  };
  
  debounced.cancel = () => window.clearTimeout(timeout);
  return debounced;
};

// Traduce errores raros en algo que un humano pueda entender
export const getFriendlyErrorMessage = (e: unknown): string | null => {
  if (isAbortError(e)) return null;
  const err = e as Record<string, unknown> | null | undefined;
  return err?.code === ERROR_CODES.AUTH_REQUIRED ? String(err.message) :
    err?.code === ERROR_CODES.CONFIGURATION ? String(err.message) :
    err?.code === ERROR_CODES.DATABASE ? String(err.message) :
    err?.code === ERROR_CODES.VALIDATION ? String(err.message) :
    err?.code === ERROR_CODES.NETWORK ? String(err.message) :
    (typeof err?.message === "string" && err.message.includes("Failed to fetch")) ? "Error de conexión. Revisa tu internet." : 
    "Ha ocurrido un error inesperado. Inténtalo más tarde.";
};

const requestControllers = new Map<string, AbortController>();
// Si pides cargar una página, pero luego pinchas en otra antes de que cargue, cancela la anterior
export function createAbortableRequest(key: string): AbortController {
  requestControllers.get(key)?.abort();
  const controller = new AbortController();
  requestControllers.set(key, controller);
  return controller;
}

// =================================================================
//          4. MANIPULACIÓN VISUAL (DOM, Táctil y CSS)
// =================================================================

// Pinta la banderita del país y permite hacer clic para filtrar por país (si isInteractive es true)
export function renderCountryFlag(
  container: HTMLElement | null, 
  flagSpan: HTMLElement | null, 
  countryCode: string | null | undefined, 
  countryName: string = "",
  isInteractive: boolean = true
): void {
  if (!container || !flagSpan) return;
  if (countryCode) {
    container.style.display = "inline-flex"; 
    flagSpan.className = "country-flag-icon";
    flagSpan.textContent = "";

    if (countryName) {
      container.title = countryName;
      if (isInteractive) {
        container.setAttribute("data-country-name", countryName);
        container.setAttribute("aria-label", `Ver títulos de ${countryName}`);
        if (container instanceof HTMLAnchorElement) {
          container.href = buildFilterUrl("country", countryName);
        }
      } else {
        delete container.dataset.countryName;
        container.setAttribute("aria-label", countryName);
        if (container instanceof HTMLAnchorElement) {
          container.removeAttribute("href");
        }
      }
    } else {
      delete container.dataset.countryName;
      container.removeAttribute("title");
      container.removeAttribute("aria-label");
      if (container instanceof HTMLAnchorElement) {
        container.removeAttribute("href");
      }
    }
    
    // Creamos SVG seguro contra inyección de código (XSS) apuntando al sprite externo cacheado (/flags.svg)
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", "16"); svg.setAttribute("height", "16");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `/flags.svg#flag-${countryCode.toLowerCase()}`);
    svg.appendChild(use);
    flagSpan.appendChild(svg);
  } else {
    container.style.display = "none";
  }
}

interface CreateElementOptions {
  dataset?: Record<string, string>;
  attributes?: Record<string, string>;
  style?: string;
  [key: string]: unknown;
}

// Crea HTML rapidísimo usando Object.assign
export function createElement(tag: string, { dataset, attributes, style, ...props }: CreateElementOptions = {}): HTMLElement {
  const el = Object.assign(document.createElement(tag), props);
  if (style) el.style.cssText = style;
  if (dataset) Object.assign(el.dataset, dataset);
  if (attributes) Object.entries(attributes).forEach(([k, v]) => el.setAttribute(k, v));
  return el;
}

/**
 * Renderiza los iconos SVG de plataformas/estudios mediante APIs DOM seguras contra XSS (sin innerHTML).
 */
export function renderStudioIcons(
  container: HTMLElement | null | undefined,
  studios: string[] | string | null | undefined,
  limit?: number
): void {
  if (!container) return;
  container.textContent = "";

  if (!studios) return;

  const rawCodes = Array.isArray(studios)
    ? studios
    : studios.split(",").map(s => s.trim()).filter(Boolean);

  const validCodes = limit && limit > 0 ? rawCodes.slice(0, limit) : rawCodes;

  validCodes.forEach(code => {
    const conf = STUDIO_DATA[code as keyof typeof STUDIO_DATA];
    if (conf) {
      const span = createElement("span", {
        className: `platform-icon ${conf.class || ""}`.trim(),
        title: conf.title
      });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", String(conf.w || 24));
      svg.setAttribute("height", String(conf.h || 24));
      svg.setAttribute("fill", "currentColor");
      svg.setAttribute("viewBox", conf.vb || "0 0 24 24");

      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", `#${conf.id}`);
      svg.appendChild(use);
      span.appendChild(svg);
      container.appendChild(span);
    }
  });
}

/**
 * Configura un enlace externo (JustWatch, Wikipedia, etc.) de forma segura,
 * aplicando sanitización URL, accesibilidad (aria-label) y estado visual (.disabled).
 */
export function setupExternalLink(
  linkEl: Element | null | undefined,
  serviceName: string,
  rawUrl: string | null | undefined,
  customAriaLabel?: string | null
): void {
  if (!linkEl) return;
  const safeUrl = sanitizeExternalUrl(rawUrl);
  const anchor = linkEl as HTMLAnchorElement;
  if (safeUrl) {
    anchor.href = safeUrl;
    anchor.setAttribute("href", safeUrl);
    anchor.classList.remove("disabled");
    anchor.setAttribute("aria-label", customAriaLabel ?? `Ver en ${serviceName}`);
  } else {
    anchor.removeAttribute("href");
    anchor.classList.add("disabled");
    anchor.removeAttribute("aria-label");
  }
  anchor.hidden = false;
}

// Hace que un botón dé un pequeño "saltito" al pulsarlo
export const triggerPopAnimation = (element: HTMLElement | null): void => {
  if (!element) return;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  if (typeof element.animate === "function") {
    element.getAnimations?.().forEach((anim) => {
      if (anim.id === "vc-pop") anim.cancel();
    });
    element.animate(
      [{ transform: "scale(1)" }, { transform: "scale(1.1)" }, { transform: "scale(1)" }],
      { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)", id: "vc-pop" }
    );
    return;
  }
  element.classList.remove("pop-animation");
  element.classList.add("pop-animation");
  element.addEventListener("animationend", () => element.classList.remove("pop-animation"), { once: true });
};

// Avisa al navegador para que cargue la primera imagen antes que nada (Mejora el LCP)
export function preloadLcpImage(target: Partial<MappedMovie> | string | null | undefined): void {
  if (!target || typeof document === "undefined") return;
  const imageUrl = typeof target === "string"
    ? target
    : (target.posterUrl || (target.slug ? getPosterUrl(target.slug) : undefined));
  if (!imageUrl) return;

  const existingLink = document.querySelector<HTMLLinkElement>('link[data-lcp-preload="true"]');
  if (existingLink) {
    if (existingLink.href === imageUrl) return;
    existingLink.remove();
  } else if (document.querySelector(`link[rel="preload"][href="${imageUrl}"]`)) {
    return;
  }

  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "image";
  link.href = imageUrl;
  link.setAttribute("fetchpriority", "high");
  link.dataset.lcpPreload = "true";
  document.head.appendChild(link);
}


const canVibrate = typeof navigator !== 'undefined' && "vibrate" in navigator;
// Vibra el móvil un poquito al tocar botones (si no lo tienes quitado en ajustes)
export function triggerHapticFeedback(style: 'light' | 'medium' | 'success' = "light"): void {
  if (!canVibrate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  
  try {
    switch (style) {
      case "light": navigator.vibrate(10); break;
      case "medium": navigator.vibrate(20); break;
      case "success": navigator.vibrate([10, 30, 10]); break;
    }
  } catch (e) { /* Ignorar errores en entornos restringidos */ }
}

// =================================================================
//          5. LA MEMORIA LOCAL (Segura y Versionada)
// =================================================================

export const LocalStore = {
  get: <T = unknown>(key: string): T | null => {
    try {
      const item = localStorage.getItem(key);
      if (!item) return null;
      const parsed = JSON.parse(item);
      return (parsed?.v === CONFIG.STORAGE_VERSION) ? (parsed.d as T) : null;
    } catch (e) { return null; }
  },
  set: (key: string, value: unknown): void => {
    try {
      const payload = { v: CONFIG.STORAGE_VERSION, d: value };
      localStorage.setItem(key, JSON.stringify(payload));
    } catch (e) { 
      if (import.meta.env.DEV) console.warn("Storage full or disabled", e); 
    }
  },
  remove: (key: string): void => { try { localStorage.removeItem(key); } catch (e) {} }
};

// =================================================================
//          6. RENDIMIENTO MAGISTRAL (Programador de Tareas)
// =================================================================

declare global {
  interface Window {
    scheduler?: {
      postTask<T>(task: () => T, options?: { priority?: 'user-blocking' | 'user-visible' | 'background' }): Promise<T>;
      yield?(): Promise<void>;
    };
  }
  interface Document {
    startViewTransition(updateCallback: () => void): ViewTransition;
  }
}

// Pinta las tarjetas "a trocitos" para que la pantalla nunca se congele
/**
 * Ejecuta una tarea en periodos de inactividad del navegador (idle) o usa setTimeout con el delay de fallback.
 */
export function runWhenIdle(callback: () => void, fallbackDelayMs = 500): () => void {
  const windowWithIdle = typeof window !== "undefined" ? (window as Window & { requestIdleCallback?: typeof requestIdleCallback; cancelIdleCallback?: typeof cancelIdleCallback }) : null;
  if (windowWithIdle && typeof windowWithIdle.requestIdleCallback === "function") {
    const handle = windowWithIdle.requestIdleCallback(() => callback());
    return () => {
      if (typeof windowWithIdle.cancelIdleCallback === "function") {
        windowWithIdle.cancelIdleCallback(handle);
      }
    };
  } else {
    const handle = setTimeout(callback, fallbackDelayMs);
    return () => clearTimeout(handle);
  }
}

export interface ViewTransition {
  finished: Promise<void>;
  ready: Promise<void>;
  updateCallbackDone: Promise<void>;
  skipTransition(): void;
}

export function executeViewTransition(updateDomCallback: () => void | Promise<void>): ViewTransition | { finished: Promise<void>; ready: Promise<void>; updateCallbackDone: Promise<void> } {
  if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const res = updateDomCallback();
    const resolved = res instanceof Promise ? res : Promise.resolve();
    return { finished: resolved, ready: resolved, updateCallbackDone: resolved };
  }
  
  const transition = document.startViewTransition(async () => {
    await updateDomCallback();
  });
  transition.ready.catch(() => {});
  transition.finished.catch(() => {});
  return transition;
}

// Calcula el número total de páginas reales tras absorber los elementos huérfanos de la última página (1 o 2 elementos)
export function getAdjustedTotalPages(gridTotalItems: number, baseLimit: number): number {
  if (gridTotalItems === 0) return 0;
  const normalPageCount = Math.ceil(gridTotalItems / baseLimit);
  const lastPageSlots = gridTotalItems % baseLimit || baseLimit;
  const isOrphanPage = normalPageCount > 1 && lastPageSlots <= 2;
  return isOrphanPage ? normalPageCount - 1 : normalPageCount;
}

export function applyLengthBasedClass(

  el: HTMLElement | null | undefined,
  text: string | null | undefined,
  thresholds: Array<[number, string]>,
  resetClassName = false
): void {
  if (!el) return;
  if (resetClassName) {
    el.className = "";
  }
  const str = text || "";
  const len = str.length;
  const sorted = [...thresholds].sort((a, b) => b[0] - a[0]);
  for (const [limit, className] of sorted) {
    if (len > limit) {
      el.classList.add(className);
      break;
    }
  }
}

/**
 * Extrae N elementos aleatorios sin repetición de una colección (Fisher-Yates parcial en O(k)).
 * Garantiza selección uniforme en memoria a 0 ms sin mutar el array original.
 */
export function getRandomSubarray<T>(arr: readonly T[], size: number): T[] {
  if (!arr || arr.length === 0 || size <= 0) return [];
  const copy = [...arr];
  const count = Math.min(size, copy.length);
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(Math.random() * (copy.length - i));
    const temp = copy[i];
    copy[i] = copy[j];
    copy[j] = temp;
  }
  return copy.slice(0, count);
}

/**
 * Cede el control al hilo principal (Scheduler Prioritized Task Scheduling con fallback macrotask)
 * para mantener fotogramas responsivos (< 16 ms) durante construcciones de DOM extensas.
 */
export function yieldToMain(): Promise<void> {
  const navScheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (navScheduler && typeof navScheduler.yield === "function") {
    return navScheduler.yield();
  }
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

