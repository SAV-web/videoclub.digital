// =================================================================
//                  MÓDULO DE UI (Optimizado y Tipado)
// =================================================================
// FICHERO: src/js/ui.ts
// RESPONSABILIDAD: Gestión de componentes UI globales en TypeScript.
// =================================================================

import { CONFIG, CSS_CLASSES, SELECTORS, ICONS, DEFAULTS, FILTER_CONFIG, STUDIO_DATA, REGIONAL_GROUPS } from "./constants.js";
import { fetchMovies } from "./api.js";
import { triggerPopAnimation, createElement, getAdjustedTotalPages, getPosterUrl, runWhenIdle, parseYearRangeRaw, formatYearRangeLabel } from "./utils.js";
import { getOrderedActivePeople } from "./contracts.js";
import { getActiveFilters, getTotalMovies, hasActiveMeaningfulFilters, appEvents, getWatchlistCount, getCurrentPage } from "./state.js";
import type { ActiveFilters, MappedMovie } from "./types.js";

// Re-exportar módulos cohesivos extraídos (Toasts y Accesibilidad/Historial de Modales)
export { clearToast, showToast, notifyRemovedPersonIncompatibleFilters } from "./toast.js";
export type { ToastAction } from "./toast.js";
export {
  openAccessibleModal,
  closeAccessibleModal,
  isMobileHistoryContext,
  pushModalHistoryState,
  consumePendingModalHistoryBack,
  popModalHistoryState,
  bindBottomSheetSwipeToDismiss,
} from "./modalA11yAndHistory.js";

// --- Referencias DOM (Lazy Getter con Caché) ---
const domCache: Record<string, HTMLElement> = {};

interface DomElements {
  gridContainer: HTMLElement | null;
  paginationContainer: HTMLElement | null;
  searchForm: HTMLFormElement | null;
  searchInput: HTMLInputElement | null;
  sortDropdownTrigger: HTMLButtonElement | null;
  sortDropdownMenu: HTMLElement | null;
  themeToggleButton: HTMLButtonElement | null;
  sidebarOverlay: HTMLElement | null;
  sidebar: HTMLElement | null;
  typeFilterToggle: HTMLButtonElement | null;
  headerPrevBtn: HTMLButtonElement | null;
  headerNextBtn: HTMLButtonElement | null;
  mainHeader: HTMLElement | null;
  authModal: HTMLElement | null;
  authOverlay: HTMLElement | null;
  legalModal: HTMLElement | null;
  legalOverlay: HTMLElement | null;
  loginButton: HTMLButtonElement | null;
  toastContainer: HTMLElement | null;
  mobileSidebarToggle: HTMLButtonElement | null;
  mobileStatusBar: HTMLElement | null;
  landingHero: HTMLElement | null;
}

/**
 * Mapa de selectores para el Proxy del DOM.
 * Almacena strings en lugar de funciones para ahorrar memoria (sin closures).
 */
const domSelectors: Record<keyof DomElements, string> = {
  gridContainer: SELECTORS.GRID_CONTAINER,
  paginationContainer: SELECTORS.PAGINATION_CONTAINER,
  searchForm: SELECTORS.SEARCH_FORM,
  searchInput: SELECTORS.SEARCH_INPUT,
  sortDropdownTrigger: SELECTORS.SORT_DROPDOWN_TRIGGER,
  sortDropdownMenu: SELECTORS.SORT_DROPDOWN_MENU,
  themeToggleButton: SELECTORS.THEME_TOGGLE,
  sidebarOverlay: SELECTORS.SIDEBAR_OVERLAY,
  sidebar: "#sidebar",
  typeFilterToggle: SELECTORS.TYPE_FILTER_TOGGLE,
  headerPrevBtn: SELECTORS.HEADER_PREV_BTN,
  headerNextBtn: SELECTORS.HEADER_NEXT_BTN,
  mainHeader: ".main-header",
  authModal: "#auth-modal",
  authOverlay: "#auth-overlay",
  legalModal: "#legal-modal",
  legalOverlay: "#legal-overlay",
  loginButton: "#login-button",
  toastContainer: SELECTORS.TOAST_CONTAINER,
  mobileSidebarToggle: "#mobile-sidebar-toggle",
  mobileStatusBar: "#mobile-status-bar",
  landingHero: "#landing-hero",
};

// Exportamos un Proxy para mantener compatibilidad con el código existente (dom.algo)
export const dom = new Proxy({} as DomElements, {
  get: (target, prop) => {
    // Seguridad: Ignorar símbolos internos de JS o propiedades que no existan en nuestro mapa
    if (typeof prop !== "string" || !domSelectors[prop as keyof DomElements]) {
      return Reflect.get(target, prop);
    }

    if (typeof document === "undefined") return null;

    const key = prop as keyof DomElements;

    // 1. Auto-Invalidación: Reutiliza caché solo si el nodo sigue conectado; si no, reconsulta.
    if (domCache[key] && domCache[key].isConnected) {
      return domCache[key] as DomElements[keyof DomElements];
    }

    // 2. Búsqueda (Lazy) y "Fast-Path" para IDs
    const selector = domSelectors[key];
    const isSimpleId = selector.startsWith("#") && !selector.includes(" ") && !selector.includes(".");

    const el = isSimpleId
      ? document.getElementById(selector.slice(1))
      : document.querySelector(selector);

    if (el) {
      domCache[key] = el as HTMLElement;
    } else {
      delete domCache[key];
    }

    return el as DomElements[keyof DomElements];
  }
});

// Helper para obtener el tamaño de página actual según el modo
function getCurrentPageSize(): number {
  const isWallMode = document.body.classList.contains(CSS_CLASSES.ROTATION_DISABLED);
  return isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;
}

// =================================================================
//          1. BADGING API (Insignia en el icono de la PWA)
// =================================================================

/**
 * Actualiza la insignia (badge) en el icono de la PWA según el total de películas en Watchlist.
 * Funciona en navegadores Chromium (escritorio y Android) y Safari/iOS 16.4+ (PWA instalada).
 */
export async function updateAppBadge(): Promise<void> {
  if (typeof navigator === "undefined" || !("setAppBadge" in navigator)) return;

  try {
    const count = getWatchlistCount();
    if (count > 0 && typeof navigator.setAppBadge === "function") {
      await navigator.setAppBadge(count);
    } else if (typeof navigator.clearAppBadge === "function") {
      await navigator.clearAppBadge();
    }
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn("[Badging API] Error al actualizar insignia:", err);
    }
  }
}

/**
 * Limpia la insignia del icono de la PWA (ej. al cerrar sesión).
 */
export async function clearAppBadge(): Promise<void> {
  if (typeof navigator === "undefined" || !("clearAppBadge" in navigator)) return;

  try {
    if (typeof navigator.clearAppBadge === "function") {
      await navigator.clearAppBadge();
    }
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn("[Badging API] Error al limpiar insignia:", err);
    }
  }
}

// =================================================================
//          2. GESTIÓN DE PAGINACIÓN (UI)
// =================================================================

export function renderPagination(
  paginationContainer: HTMLElement | null,
  totalMovies: number,
  currentPage: number
): void {
  if (!paginationContainer) return;

  paginationContainer.textContent = "";
  const pageSize = getCurrentPageSize();
  const totalPages = getAdjustedTotalPages(totalMovies, pageSize);
  if (totalPages <= 1) return;

  const fragment = document.createDocumentFragment();

  // Helper local para botones
  const addButton = (page: number, content: string | number, label: string, isArrow = false): void => {
    const btn = createElement("button", {
      className: `btn btn--pagination${isArrow ? " pagination-arrow" : ""}`,
      dataset: { page: String(page) },
      textContent: String(content),
      attributes: { "aria-label": label, type: "button" }
    });
    fragment.appendChild(btn);
  };

  // Helper local para separador
  const addSeparator = (): void => {
    fragment.appendChild(createElement("span", {
      textContent: "...", className: "pagination-separator", attributes: { "aria-hidden": "true" }
    }));
  };

  // Flecha Anterior
  if (currentPage > 1) {
    addButton(currentPage - 1, "‹", "Página anterior", true);
  }

  // Lógica de elipsis (1 ... 4 5 6 ... 10)
  const range = new Set([1, totalPages, currentPage, currentPage - 1, currentPage + 1]);
  const pages = Array.from(range).filter(p => p > 0 && p <= totalPages).sort((a, b) => a - b);

  let lastPage = 0;
  for (const page of pages) {
    if (lastPage > 0 && page - lastPage > 1) addSeparator();

    if (page === currentPage) {
      fragment.appendChild(createElement("span", {
        className: "pagination-current",
        textContent: String(page),
        attributes: { "aria-current": "page", "aria-label": `Página actual ${page}` },
      }));
    } else {
      addButton(page, page, `Ir a página ${page}`);
    }
    lastPage = page;
  }

  // Flecha Siguiente
  if (currentPage < totalPages) {
    addButton(currentPage + 1, "›", "Página siguiente", true);
  }

  paginationContainer.appendChild(fragment);
}

const SORT_LABEL_MAP: Record<string, string> = {
  "relevance,asc": "Orden",
  "year,desc": "Recientes",
  "year,asc": "Antiguas",
  "fa_rating,desc": "FA Nota",
  "fa_votes,desc": "FA Votos",
  "imdb_rating,desc": "IMDb Nota",
  "imdb_votes,desc": "IMDb Votos"
};

export function updateSortUI(currentSort: string): void {
  const { sortDropdownTrigger, sortDropdownMenu } = dom;

  const label = SORT_LABEL_MAP[currentSort] || "Orden";

  if (sortDropdownTrigger) {
    const labelEl = sortDropdownTrigger.querySelector(".sort-current-label");
    if (labelEl) labelEl.textContent = label;
    sortDropdownTrigger.setAttribute("aria-label", `Criterio de ordenación: ${label}`);
    const isSortActive = currentSort !== DEFAULTS.SORT;
    sortDropdownTrigger.classList.toggle("has-active-sort", isSortActive);

    const sortControl = sortDropdownTrigger.closest(".sort-control");
    const SORT_CLASSES = ["sort--year", "sort--rating", "sort--votes"] as const;
    sortDropdownTrigger.classList.remove(...SORT_CLASSES);
    if (sortControl) {
      sortControl.classList.toggle("has-active-sort", isSortActive);
      sortControl.classList.remove(...SORT_CLASSES);
    }

    if (isSortActive) {
      let sortCategory = "";
      if (currentSort.startsWith("year")) {
        sortCategory = "sort--year";
      } else if (currentSort.includes("rating")) {
        sortCategory = "sort--rating";
      } else if (currentSort.includes("votes")) {
        sortCategory = "sort--votes";
      }

      if (sortCategory) {
        sortDropdownTrigger.classList.add(sortCategory);
        if (sortControl) {
          sortControl.classList.add(sortCategory);
        }
      }
    }
  }

  if (sortDropdownMenu) {
    const buttons = sortDropdownMenu.querySelectorAll<HTMLButtonElement>(".sort-option-btn");
    buttons.forEach((btn) => {
      const isActive = btn.dataset.sort === currentSort;
      btn.classList.toggle("is-active", isActive);
      btn.setAttribute("aria-selected", String(isActive));
    });
  }
}

export function updateHeaderPaginationState(currentPage: number, totalMovies: number): void {
  const { headerPrevBtn, headerNextBtn } = dom;
  if (!headerPrevBtn || !headerNextBtn) return;

  const pageSize = getCurrentPageSize();
  const totalPages = getAdjustedTotalPages(totalMovies, pageSize);
  headerPrevBtn.disabled = currentPage <= 1;
  headerNextBtn.disabled = currentPage >= totalPages || totalPages === 0;
}

let lastPrefetchedPostersKey = "";
const PAGE_PREFETCH_POSTER_LIMIT = 4;

function prefetchPagePosters(items: MappedMovie[], targetKey: string): void {
  if (typeof document === "undefined" || !document.head || items.length === 0) return;
  const nav = typeof navigator !== "undefined"
    ? (navigator as Navigator & { connection?: { saveData?: boolean } })
    : null;
  if (nav?.connection?.saveData) return;
  if (lastPrefetchedPostersKey === targetKey) return;
  lastPrefetchedPostersKey = targetKey;

  document.head.querySelectorAll?.('link[data-page-prefetch="true"]').forEach((el) => el.remove());

  const count = Math.min(PAGE_PREFETCH_POSTER_LIMIT, items.length);
  for (let i = 0; i < count; i++) {
    const item = items[i];
    const url = item.posterUrl || (item.slug ? getPosterUrl(item.slug) : "");
    if (!url || url.startsWith("data:")) continue;
    if (typeof document.querySelector === "function" && document.querySelector(`link[rel="prefetch"][href="${url}"]`)) continue;
    const link = document.createElement("link");
    link.rel = "prefetch";
    link.as = "image";
    link.href = url;
    link.setAttribute("data-page-prefetch", "true");
    document.head.appendChild(link);
  }
}

export function prefetchTargetPage(
  targetPage: number,
  totalMovies: number,
  activeFilters: ActiveFilters,
  warmPosters = true
): void {
  if (targetPage <= 0) return;
  const basePageSize = getCurrentPageSize();
  const hasVip = Boolean(typeof document !== "undefined" && document.querySelector('.person-card, .collection-card, .studio-card'));
  const gridTotalItems = hasVip ? totalMovies + 1 : totalMovies;
  const totalPages = getAdjustedTotalPages(gridTotalItems, basePageSize);
  if (targetPage > totalPages) return;

  const fetchLimit = basePageSize + 2;
  const fetchOffset = hasVip ? ((targetPage - 1) * basePageSize) - 1 : (targetPage - 1) * basePageSize;
  fetchMovies(activeFilters, targetPage, fetchLimit, null, false, fetchOffset)
    .then((res) => {
      if (warmPosters && res?.items?.length) {
        prefetchPagePosters(res.items, `${targetPage}:${basePageSize}:${res.items[0].id}`);
      }
    })
    .catch(() => {});
}

export function prefetchNextPage(
  currentPage: number,
  totalMovies: number,
  activeFilters: ActiveFilters,
  immediate = false
): void {
  const basePageSize = getCurrentPageSize();
  const hasVip = Boolean(typeof document !== "undefined" && document.querySelector('.person-card, .collection-card, .studio-card'));
  const gridTotalItems = hasVip ? totalMovies + 1 : totalMovies;
  const totalPages = getAdjustedTotalPages(gridTotalItems, basePageSize);
  if (currentPage >= totalPages) return;

  if (immediate) {
    prefetchTargetPage(currentPage + 1, totalMovies, activeFilters, true);
    return;
  }

  runWhenIdle(() => {
    // 1. Prefetch página siguiente (Prioridad) alineado con renderEngine.ts
    prefetchTargetPage(currentPage + 1, totalMovies, activeFilters, true);

    // 2. Prefetch página subsiguiente (Condicional)
    // Simplificación: Solo en Desktop (pointer: fine) para evitar consumo excesivo en móvil
    const isDesktop = typeof window !== "undefined" && window.matchMedia?.('(pointer: fine)').matches;

    if (isDesktop && currentPage + 1 < totalPages) {
      setTimeout(() => {
        prefetchTargetPage(currentPage + 2, totalMovies, activeFilters, false);
      }, 1500); // Delay aumentado para asegurar prioridad a la página inmediata
    }
  });
}

// =================================================================
//          3. HELPERS DE INTERFAZ GENERAL
// =================================================================

export function updateTypeFilterUI(mediaType: "movies" | "series" | "all"): void {
  const btn = dom.typeFilterToggle;
  if (!btn) return;

  const config = {
    movies: { label: "Cine", icon: ICONS.CLAPPERBOARD, class: CSS_CLASSES.TYPE_FILTER_MOVIES },
    series: { label: "TV", icon: ICONS.TV, class: CSS_CLASSES.TYPE_FILTER_SERIES },
    all: { label: "Todo", icon: ICONS.POPCORN, class: "" }
  };

  const current = config[mediaType] || config.all;

  btn.className = `type-filter-toggle ${current.class}`;
  btn.setAttribute("aria-label", `Filtrar por tipo: ${current.label}`);

  const desktopText = createElement("span", { className: "desktop-text", textContent: current.label });
  const mobileIcon = createElement("span", { className: "mobile-icon", innerHTML: current.icon });

  btn.replaceChildren(desktopText, mobileIcon);
}

// Helper para determinar si se debe mostrar el contador total
function shouldShowTotalCount(): boolean {
  const totalMovies = getTotalMovies();
  if (totalMovies <= 0) return false;
  if (!hasActiveMeaningfulFilters()) return false;

  const filters = getActiveFilters();

  // 1. Búsqueda o Listas: Siempre mostrar
  if ((filters.searchTerm && filters.searchTerm.trim()) || filters.myList) return true;

  // 2. Otros filtros específicos: Siempre mostrar
  const hasOtherFilters = [
    filters.genre, filters.country, filters.director, filters.actor, filters.actor2,
    filters.selection, filters.studio
  ].some(v => v) || (filters.excludedGenres && filters.excludedGenres.length > 0) || (filters.excludedCountries && filters.excludedCountries.length > 0);

  if (hasOtherFilters) return true;

  // 3. Solo filtro de año: Verificar rango
  if (filters.year) {
    const [start, end] = parseYearRangeRaw(filters.year);
    // Ocultar si el rango es de 10 años o más
    return (end - start) < 10;
  }

  return true;
}

export function updateLandingHeroVisibility(preMeasuredScrollY?: number): void {
  const hero = document.getElementById("landing-hero");
  if (!hero) return;

  const filters = getActiveFilters();
  const hasFilters = hasActiveMeaningfulFilters() || (filters.mediaType && filters.mediaType !== 'all');
  const searchInput = document.getElementById("search-input") as HTMLInputElement | null;
  const hasSearch = !!(searchInput && typeof searchInput.value === "string" && searchInput.value.trim());
  const isFirstPage = getCurrentPage() === 1;

  const shouldShow = !hasFilters && !hasSearch && isFirstPage;
  const shouldHide = !shouldShow;
  // Leer scrollY ANTES de mutar el DOM evita Forced Reflow síncrono tras invalidar el layout.
  // Si el llamador ya leyó window.scrollY antes de una mutación del grid, reutiliza ese valor.
  const currentScrollY = shouldShow
    ? Math.max(0, preMeasuredScrollY !== undefined ? preMeasuredScrollY : (typeof window !== "undefined" ? window.scrollY : 0))
    : 0;

  if (hero.hidden !== shouldHide) {
    hero.hidden = shouldHide;
  }

  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.classList.toggle("not-landing", shouldHide);
  }

  if (shouldShow) {
    if (currentScrollY > 240) {
      hero.classList.add(CSS_CLASSES.HERO_SCROLLED_AWAY);
    } else if (currentScrollY < 180) {
      hero.classList.remove(CSS_CLASSES.HERO_SCROLLED_AWAY);
    }
    appEvents.emit("landingHero:visible");
  } else {
    hero.classList.remove(CSS_CLASSES.HERO_SCROLLED_AWAY);
  }
}

/**
 * Formatea el resumen cuantitativo compartido entre cabecera de escritorio y barra móvil:
 * - <= 100 títulos: "48 títulos" / "48 películas" / "48 series" (con singular/plural).
 * - > 100 títulos y > 1 página: indicador de página actual "X de Y".
 */
function formatCountOrPageSummary(
  totalMovies: number,
  currentPage: number,
  totalPages: number,
  mediaType?: string
): string | null {
  if (totalMovies <= 0) return null;
  if (totalMovies <= 100) {
    let noun = totalMovies === 1 ? "título" : "títulos";
    if (mediaType === "series") {
      noun = totalMovies === 1 ? "serie" : "series";
    } else if (mediaType === "movies") {
      noun = totalMovies === 1 ? "película" : "películas";
    }
    return `${totalMovies.toLocaleString("es-ES")} ${noun}`;
  }
  if (totalPages > 1) {
    return `${currentPage} de ${totalPages}`;
  }
  return null;
}

export function updateTotalResultsUI(total: number, preMeasuredScrollY?: number): void {
  const containers = document.querySelectorAll<HTMLElement>(".total-results-container");
  const counts = document.querySelectorAll<HTMLElement>(".total-results-count");
  const showTotal = shouldShowTotalCount();
  const filters = getActiveFilters();
  const currentPage = getCurrentPage();
  const pageSize = getCurrentPageSize();
  const hasVip = Boolean(typeof document !== "undefined" && document.querySelector(".person-card, .collection-card, .studio-card"));
  const gridTotalItems = total > 0 && hasVip ? total + 1 : total;
  const totalPages = total > 0 ? getAdjustedTotalPages(gridTotalItems, pageSize) : 0;

  const hasFiltersOrType =
    showTotal ||
    hasActiveMeaningfulFilters() ||
    Boolean(filters.mediaType && filters.mediaType !== "all");

  // En página 1 sin filtros ni cambio de tipo, permanece oculto para no duplicar junto al #landing-hero.
  const allowHeaderSummary = hasFiltersOrType || (currentPage > 1 && totalPages > 1);
  const summaryText = allowHeaderSummary
    ? formatCountOrPageSummary(total, currentPage, totalPages, filters.mediaType)
    : null;

  if (summaryText) {
    counts.forEach(el => el.textContent = summaryText);
    containers.forEach(el => {
      el.hidden = false;
      el.setAttribute("aria-hidden", "false");
    });
  } else {
    containers.forEach(el => {
      el.hidden = true;
      el.setAttribute("aria-hidden", "true");
    });
  }

  // Actualizar barra de estado móvil y visibilidad del hero evitando re-consultas de layout tras mutar el grid
  updateMobileStatusBar(total, showTotal, preMeasuredScrollY);
}

export function initThemeToggle(): void {
  const btn = dom.themeToggleButton;
  if (!btn) return;

  const updateState = (isDark: boolean): void => {
    btn.setAttribute("aria-pressed", String(isDark));
    const label = isDark ? "Modo claro" : "Modo oscuro";
    btn.setAttribute("aria-label", label);
    btn.title = label;

    const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
    metas.forEach((meta) => {
      meta.setAttribute("content", isDark ? "#0d0d0d" : "#eceff2");
    });
  };

  // Sincronización inicial
  const isDark = document.documentElement.classList.contains(CSS_CLASSES.DARK_MODE);
  updateState(isDark);

  btn.addEventListener("click", (e: MouseEvent) => {
    triggerPopAnimation(e.currentTarget as HTMLElement);
    appEvents.emit("uiActionTriggered");

    const isNowDark = document.documentElement.classList.toggle(CSS_CLASSES.DARK_MODE);
    if (isNowDark) {
      document.documentElement.classList.remove("light-mode");
    } else {
      document.documentElement.classList.add("light-mode");
    }
    const themeStr = isNowDark ? "dark" : "light";
    try {
      localStorage.setItem("theme", themeStr);
      document.cookie = `theme=${themeStr}; path=/; max-age=31536000; SameSite=Lax`;
    } catch (err) {}
    updateState(isNowDark);
  });
}

/**
 * Limpia las sugerencias de autocompletado del sidebar.
 * @param {HTMLElement|null} exceptForm - Si se proporciona, no limpia las sugerencias de este formulario.
 */
export function clearAllSidebarAutocomplete(exceptForm: HTMLFormElement | null = null): void {
  document.querySelectorAll<HTMLElement>(SELECTORS.SIDEBAR_AUTOCOMPLETE_RESULTS).forEach((container) => {
    const parentForm = container.closest<HTMLFormElement>(SELECTORS.SIDEBAR_FILTER_FORM);
    if (exceptForm && parentForm === exceptForm) return;

    const input = parentForm?.querySelector<HTMLInputElement>(SELECTORS.SIDEBAR_FILTER_INPUT);
    if (input) input.removeAttribute("aria-expanded");
    container.remove();
    parentForm?.closest(".section-content")?.classList.remove("is-searching");
  });
}

export function updateMobileStatusBar(
  totalMovies: number = getTotalMovies(),
  showTotalCount: boolean = shouldShowTotalCount(),
  preMeasuredScrollY?: number
): void {
  updateLandingHeroVisibility(preMeasuredScrollY);

  const { mobileStatusBar } = dom;
  if (!mobileStatusBar) return;

  const filters = getActiveFilters();

  const sortMap: Record<string, string> = {
    "fa_votes,desc": "votos FA",
    "fa_rating,desc": "nota FA",
    "imdb_votes,desc": "votos IMDb",
    "imdb_rating,desc": "nota IMDb",
    "year,desc": "más recientes",
    "year,asc": "más antiguas"
  };

  const currentPage = getCurrentPage();
  const pageSize = getCurrentPageSize();
  const hasVip = Boolean(typeof document !== "undefined" && document.querySelector(".person-card, .collection-card, .studio-card"));
  const gridTotalItems = totalMovies > 0 && hasVip ? totalMovies + 1 : totalMovies;
  const totalPages = totalMovies > 0 ? getAdjustedTotalPages(gridTotalItems, pageSize) : 0;

  const hasActiveFilters = showTotalCount || hasActiveMeaningfulFilters() || (filters.mediaType && filters.mediaType !== 'all') || (filters.sort && filters.sort !== DEFAULTS.SORT);

  // Si hay algún filtro activo, se debe mostrar el contador detallado o estamos paginando (> 1)
  if (hasActiveFilters || (currentPage > 1 && totalPages > 1)) {
    const segments: string[] = [];

    // Conteo de títulos (solo visible cuando no supere los 100 títulos);
    // cuando no sale el número de títulos y hay más de 1 página, indicamos "X de Y" delante.
    const countOrPageSummary = formatCountOrPageSummary(totalMovies, currentPage, totalPages, filters.mediaType);
    if (countOrPageSummary) {
      segments.push(countOrPageSummary);
    }

    const formatPersonLabel = (raw: string) => raw
      .trim()
      .split(/\s+/)
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");

    // 1. Director y/o Actores (VIP o cruce de hasta 2 personas respetando orden primario)
    getOrderedActivePeople(filters).forEach((entry) => {
      segments.push(formatPersonLabel(entry.name));
    });

    // 2. Género e inclusiones/exclusiones
    if (filters.genre) {
      segments.push(filters.genre);
    }
    if (filters.excludedGenres && filters.excludedGenres.length > 0) {
      filters.excludedGenres.forEach(g => segments.push(`(no ${g})`));
    }

    // 3. País / Región e inclusiones/exclusiones
    if (filters.country) {
      const region = Object.values(REGIONAL_GROUPS).find(r => r.value === filters.country);
      const countryLabel = region ? region.label : filters.country;
      segments.push(countryLabel);
    }
    if (filters.excludedCountries && filters.excludedCountries.length > 0) {
      filters.excludedCountries.forEach(c => segments.push(`(no ${c})`));
    }

    // 4. Selección o Estudio
    if (filters.selection) {
      const selName = FILTER_CONFIG.selection?.items[filters.selection] || filters.selection;
      segments.push(`selección ${selName}`);
    } else if (filters.studio) {
      const studioName = FILTER_CONFIG.studio?.items[filters.studio] || STUDIO_DATA[filters.studio]?.title || filters.studio;
      segments.push(`©${studioName}`);
    }

    // 5. Búsqueda por texto libre
    if (filters.searchTerm && filters.searchTerm.trim()) {
      segments.push(`"${filters.searchTerm.trim()}"`);
    }

    // 6. Mi lista
    if (filters.myList) {
      const listLabels: Record<string, string> = {
        rated: "votadas",
        watchlist: "pendientes",
        mixed: "mi lista"
      };
      if (listLabels[filters.myList]) {
        segments.push(listLabels[filters.myList]);
      }
    }

    // 7. Rango de Años
    if (filters.year && filters.year !== `${CONFIG.YEAR_MIN}-${CONFIG.YEAR_MAX}`) {
      segments.push(formatYearRangeLabel(filters.year));
    }

    // 8. Criterio de Orden (solo si no es el orden predeterminado "Orden")
    if (filters.sort && filters.sort !== DEFAULTS.SORT && sortMap[filters.sort]) {
      segments.push(`↓ ${sortMap[filters.sort]}`);
    }

    if (segments.length === 0) {
      mobileStatusBar.textContent = "";
      return;
    }

    let text = segments.join(", ");
    text = text.charAt(0).toUpperCase() + text.slice(1);
    mobileStatusBar.textContent = `${text}.`;
    return;
  }

  // Si no hay filtros aplicados (Catálogo completo inicial sin filtros)
  mobileStatusBar.textContent = "";
}

// =================================================================
//          5. GESTIÓN DE INTERACCIONES GLOBALES (UX STATE)
// =================================================================

let interactionsLocked = false;
let interactionLockTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Bloquea temporalmente las interacciones globales (clics, taps).
 * Útil durante gestos complejos (como pinch-to-zoom) para evitar clics accidentales.
 */
export function lockGlobalInteractions(duration = 800): void {
  interactionsLocked = true;
  if (interactionLockTimer) clearTimeout(interactionLockTimer);
  interactionLockTimer = setTimeout(() => {
    interactionsLocked = false;
    interactionLockTimer = null;
  }, duration);
}

export function areInteractionsLocked(): boolean {
  return interactionsLocked;
}
