// =================================================================
//             EL DIRECTOR DE ORQUESTA (main.ts)
// =================================================================
// FICHERO: src/js/main.ts
// RESPONSABILIDAD: Punto de entrada SPA, orquestación de eventos globales,
// integración del sistema de autenticación y carga bajo demanda.
// =================================================================
import "../css/main.css";
import { CONFIG, CSS_CLASSES, SELECTORS, DEFAULTS, ICONS, SEARCH_INPUT_MAX_LENGTHS } from "./constants.js";
import {
  debounce,
  triggerPopAnimation,
  triggerHapticFeedback,
  LocalStore,
  runWhenIdle,
  getAdjustedTotalPages
} from "./utils.js";

import { fetchMovieById, getCachedPersonDetails, fetchPersonDetails } from "./api.js";
import { prepareVipPersonCombine } from "./vipPerson.js";
import { signOutCurrentUser, onAuthStateChange, hasStoredAuthSessionOrHash } from "./authSession.js";

import { getAppBasePath } from "./contracts.js";
import {
  hasLocalEntriesHint,
  markHasLocalEntriesHint,
  clearLocalEntriesHint,
  scheduleSyncIfActive,
} from "./localSyncBridge.js";
import {
  dom,
  updateTypeFilterUI,
  clearAllSidebarAutocomplete,
  showToast,
  clearToast,
  initThemeToggle,
  updateMobileStatusBar,
  notifyRemovedPersonIncompatibleFilters,
  updateAppBadge,
  clearAppBadge,
  updateSortUI,
  isMobileHistoryContext,
  pushModalHistoryState,
  consumePendingModalHistoryBack,
  prefetchNextPage,
  prefetchTargetPage
} from "./ui.js";


import {
  getActiveFilters,
  getCurrentPage,
  getTotalMovies,
  setFilter,
  combinePersonFilter,
  setSearchTerm,
  setSort,
  setMediaType,
  resetFiltersState,
  setUserMovieData,
  clearUserMovieData,
  stateToPrettyUrl,
  appEvents
} from "./state.js";
import {
  saveCurrentScrollPosition,
  getSavedScrollPosition,
  readUrlAndSetState,
  normalizeUrl
} from "./router.js";
export { saveCurrentScrollPosition };
import { loadAndRenderMovies, type RenderOptions } from "./renderEngine.js";
export { loadAndRenderMovies, type RenderOptions };
import { initScrollWatcher, disposeScrollWatcher } from "./scrollWatcher.js";
export { initScrollWatcher, disposeScrollWatcher };
import type { MovieCardElement } from "./types.js";
import type { User } from "@supabase/supabase-js";
import {
  initCardInteractions,
  updateCardUI,
  disposeCardEvents,
  unflipAllCards,
  initRevertActionListeners
} from "./components/card/index.js";
import {
  initLandingShowcase,
  ensureFeaturedPeopleLoaded,
  cleanupLandingShowcase
} from "./components/landingShowcase.js";


// Interfaces para carga dinámica de módulos
interface SidebarModule {
  initSidebar(): void;
  closeMobileDrawer(): void;
  openMobileDrawer(): void;
  collapseAllSections(): void;
  toggleDesktopSidebar(): void;
  toggleRotationMode(forceState?: boolean | null): void;
  handleRandomMovieRecommendation(): void | Promise<void>;
}

// Módulos que cargamos más tarde para que la web arranque al instante
let sidebarModule: SidebarModule | null = null;

// Carga la barra lateral (filtros) bajo demanda
async function loadSidebar(): Promise<SidebarModule | null> {
  const loadGen = mainLifecycleGen;
  if (sidebarModule) {
    sidebarModule.initSidebar();
    return sidebarModule;
  }
  try {
    const mod = await import("./components/sidebar/index.js") as unknown as SidebarModule;
    if (loadGen !== mainLifecycleGen) return null;
    sidebarModule = mod;
    sidebarModule.initSidebar(); // Inicializar listeners al cargar
    return sidebarModule;
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error loading sidebar", e);
    return null;
  }
}



// --- 2. MANEJADORES DE UI (Clícs, Teclado) ---

async function handleMediaTypeToggle(event: Event): Promise<void> {
  clearToast();
  const btn = event.currentTarget as HTMLElement;
  triggerPopAnimation(btn);
  appEvents.emit("uiActionTriggered");
  const currentType = getActiveFilters().mediaType as "all" | "movies" | "series";
  const cycle = { all: "movies", movies: "series", series: "all" } as const;
  const nextType = cycle[currentType];
  setMediaType(nextType);
  updateTypeFilterUI(nextType);
  updateMobileStatusBar();
  await loadAndRenderMovies(1, { allowViewCache: true });
}

async function handleSearchInput(): Promise<void> {
  clearToast();
  if (!dom.searchInput) return;
  const searchTerm = dom.searchInput.value.trim().slice(0, SEARCH_INPUT_MAX_LENGTHS.searchTerm);
  const currentSearchTerm = getActiveFilters().searchTerm;

  if (searchTerm === currentSearchTerm) return;

  if (searchTerm.length === 0 && currentSearchTerm && currentSearchTerm.length > 0) {
    history.back();
    return;
  }

  if (searchTerm.length >= 3) {
    const isContinuingSearch = !!currentSearchTerm;

    const filtersCleared = setSearchTerm(searchTerm);
    if (filtersCleared) {
      showToast("Filtros limpiados para la búsqueda", "info");
    }

    appEvents.emit("updateSidebarUI");
    await loadAndRenderMovies(1, { replaceHistory: isContinuingSearch });
  }
}

// Limpia todo (Botón Play o Atrás completo)
function handleFiltersReset(data?: { keepSort?: boolean; newFilter?: { type: string; value: unknown }; replaceHistory?: boolean }): void {
  clearToast();
  const { keepSort, newFilter, replaceHistory = false } = data || {};
  const currentFilters = getActiveFilters();
  if (newFilter && (newFilter.type === 'director' || newFilter.type === 'actor')) {
    notifyRemovedPersonIncompatibleFilters(currentFilters);
  }
  const storedSort = typeof localStorage !== "undefined" ? localStorage.getItem("preferred_sort") : null;
  const currentSort = keepSort ? currentFilters.sort : (storedSort || DEFAULTS.SORT);

  resetFiltersState();
  setSort(currentSort);

  if (newFilter) setFilter(newFilter.type, newFilter.value);

  if (dom.searchInput) dom.searchInput.value = "";
  updateSortUI(currentSort);
  updateTypeFilterUI(DEFAULTS.MEDIA_TYPE);
  updateMobileStatusBar();
  appEvents.emit("updateSidebarUI");

  loadAndRenderMovies(1, { forceSkeleton: false, replaceHistory, allowViewCache: true });
}

// Aplica un filtro específico preservando las categorías activas (Años, Selección, Estudio, País)
// pero respetando la exclusividad de Director/Actor (las personas son incompatibles con cualquier otra categoría)
async function handleFilterApply(data: { type: string; value: unknown; combine?: boolean }): Promise<void> {
  clearToast();
  const { type, value, combine = false } = data;
  if (!type || value === undefined) return;

  const currentFilters = getActiveFilters();

  if (combine && (type === "director" || type === "actor") && typeof value === "string" && value.trim()) {
    const resolvedName = await prepareVipPersonCombine(
      currentFilters,
      type,
      value,
      getCachedPersonDetails,
      fetchPersonDetails
    );
    if (!resolvedName || !combinePersonFilter(type, resolvedName)) return;

    updateMobileStatusBar();
    appEvents.emit("updateSidebarUI");
    loadAndRenderMovies(1, { forceSkeleton: false, allowViewCache: true });
    return;
  }

  if (currentFilters.searchTerm) {
    setSearchTerm("");
    if (dom.searchInput) dom.searchInput.value = "";
  }

  if (currentFilters.myList) {
    setFilter('myList', null);
  }

  // Regla de Exclusividad: Si hay un actor o director activo y se pulsa una categoría (género, etc.), se desactiva la persona
  if (type !== 'actor' && type !== 'actor2' && type !== 'director') {
    if (currentFilters.actor) setFilter('actor', null);
    if (currentFilters.actor2) setFilter('actor2', null);
    if (currentFilters.director) setFilter('director', null);
  } else if (value) {
    // Si se activa una persona (sin combinar), se limpian las categorías incompatibles y el resto de personas, preservando el orden
    notifyRemovedPersonIncompatibleFilters(currentFilters);
    const currentSort = currentFilters.sort;
    resetFiltersState();
    setSort(currentSort);
    updateTypeFilterUI(DEFAULTS.MEDIA_TYPE);
  }

  setFilter(type, value);

  updateMobileStatusBar();
  appEvents.emit("updateSidebarUI");
  loadAndRenderMovies(1, { forceSkeleton: false, allowViewCache: true });
}

/**
 * Registra atajos de teclado globales para usuarios de escritorio (Power-User Hotkeys).
 * - "b" o "Ctrl+K" / "Cmd+K": Enfocar buscador
 * - "m": Alternar Modo Muro (Wall Mode)
 * - "s" o "[": Plegar / Desplegar Sidebar
 * - "r": Sorpréndeme (Recomendación aleatoria global)
 * Ignora eventos si hay modales abiertas o si el foco reside en campos editables.
 */
export function initGlobalHotkeys(): () => void {
  const onKeyDown = async (e: KeyboardEvent) => {
    // 1. Si hay alguna modal activa, no interferir con su ciclo de vida
    if (document.body.classList.contains(CSS_CLASSES.MODAL_OPEN)) {
      return;
    }

    // 2. Si se pulsa Escape con el menú lateral móvil desplegado, cerrarlo
    if (e.key === "Escape" && document.body.classList.contains(CSS_CLASSES.SIDEBAR_OPEN)) {
      if (sidebarModule) sidebarModule.closeMobileDrawer();
      return;
    }

    // 3. Si el foco reside en un elemento editable, permitir entrada ordinaria
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }

    // 3. Atajo de Búsqueda: tecla "b" sin modificadores o combinación "Ctrl+K" / "Cmd+K"
    const isSearchHotKey =
      (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "b") ||
      ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k");

    if (isSearchHotKey) {
      e.preventDefault();
      const searchInput = dom.searchInput;
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
      return;
    }

    // 4. Bloquear cualquier combinación con modificadores para atajos de carácter simple
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const key = e.key.toLowerCase();

    // 5. Tecla "m": Alternar Modo Muro (Wall Mode)
    if (key === "m") {
      e.preventDefault();
      const mod = await loadSidebar();
      mod?.toggleRotationMode();
      return;
    }

    // 6. Tecla "s" o "[": Plegar / Desplegar Sidebar
    if (key === "s" || key === "[") {
      e.preventDefault();
      const mod = await loadSidebar();
      if (!mod) return;
      const isMobile = window.innerWidth <= 768 || window.innerHeight <= 500;
      if (isMobile) {
        document.body.classList.contains(CSS_CLASSES.SIDEBAR_OPEN)
          ? mod.closeMobileDrawer()
          : mod.openMobileDrawer();
      } else {
        mod.toggleDesktopSidebar();
      }
      return;
    }

    // 7. Tecla "r": Sorpréndeme (Recomendación aleatoria global)
    if (key === "r") {
      e.preventDefault();
      const mod = await loadSidebar();
      mod?.handleRandomMovieRecommendation();
      return;
    }
  };

  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
}

// --- 4. PREPARATIVOS AL ARRANCAR (Cableado) ---

function setupHeaderListeners(): void {
  const debouncedSearch = debounce(handleSearchInput, CONFIG.SEARCH_DEBOUNCE_DELAY);

  if (dom.searchInput) {
    const onSearchFocus = () => dom.mainHeader?.classList.add("is-search-focused");
    const onSearchBlur = () => dom.mainHeader?.classList.remove("is-search-focused");
    const onSearchKeydown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (getActiveFilters().searchTerm) {
          history.back();
        } else {
          dom.searchInput?.blur();
        }
      }
    };

    dom.searchInput.addEventListener("input", debouncedSearch);
    dom.searchInput.addEventListener("focus", onSearchFocus);
    dom.searchInput.addEventListener("blur", onSearchBlur);
    dom.searchInput.addEventListener("keydown", onSearchKeydown);

    mainUnsubscribers.push(() => {
      dom.searchInput?.removeEventListener("input", debouncedSearch);
      dom.searchInput?.removeEventListener("focus", onSearchFocus);
      dom.searchInput?.removeEventListener("blur", onSearchBlur);
      dom.searchInput?.removeEventListener("keydown", onSearchKeydown);
    });
  }

  if (dom.searchForm) {
    const onSearchSubmit = (e: Event) => { e.preventDefault(); handleSearchInput(); };
    dom.searchForm.addEventListener("submit", onSearchSubmit);
    mainUnsubscribers.push(() => dom.searchForm?.removeEventListener("submit", onSearchSubmit));
  }

  const sortTrigger = dom.sortDropdownTrigger;
  const sortMenu = dom.sortDropdownMenu;

  if (sortTrigger && sortMenu) {
    const toggleSortMenu = (open?: boolean) => {
      const isExpanded = sortTrigger.getAttribute("aria-expanded") === "true";
      const nextState = open ?? !isExpanded;
      sortTrigger.setAttribute("aria-expanded", String(nextState));
      sortMenu.hidden = !nextState;
      if (nextState) {
        triggerHapticFeedback("light");
        unflipAllCards();
      }
    };

    const closeSortMenu = () => {
      if (sortTrigger.getAttribute("aria-expanded") === "true") {
        sortTrigger.setAttribute("aria-expanded", "false");
        sortMenu.hidden = true;
      }
    };

    const onTriggerClick = (e: MouseEvent) => {
      e.stopPropagation();
      toggleSortMenu();
    };

    const onOptionClick = async (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".sort-option-btn");
      if (!btn) return;
      const sortVal = btn.dataset.sort;
      if (!sortVal) return;

      closeSortMenu();
      triggerPopAnimation(btn);

      setSort(sortVal);
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("preferred_sort", sortVal);
        }
      } catch (e) {}
      updateSortUI(sortVal);
      updateMobileStatusBar();
      await loadAndRenderMovies(1, { allowViewCache: true });
    };

    const onDocumentClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!sortTrigger.contains(target) && !sortMenu.contains(target)) {
        closeSortMenu();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeSortMenu();
      }
    };

    sortTrigger.addEventListener("click", onTriggerClick);
    sortMenu.addEventListener("click", onOptionClick);
    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", onKeyDown);

    mainUnsubscribers.push(() => {
      sortTrigger.removeEventListener("click", onTriggerClick);
      sortMenu.removeEventListener("click", onOptionClick);
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onKeyDown);
    });
  }

  if (dom.typeFilterToggle) {
    dom.typeFilterToggle.addEventListener("click", handleMediaTypeToggle);
    mainUnsubscribers.push(() => dom.typeFilterToggle?.removeEventListener("click", handleMediaTypeToggle));
  }

  if (dom.mobileSidebarToggle) {
    const onToggleClick = async () => {
      const mod = await loadSidebar();
      if (!mod) return;
      triggerHapticFeedback("light");
      const isOpen = document.body.classList.contains("sidebar-is-open");
      isOpen ? mod.closeMobileDrawer() : mod.openMobileDrawer();
    };
    dom.mobileSidebarToggle.addEventListener("click", onToggleClick);
    mainUnsubscribers.push(() => dom.mobileSidebarToggle?.removeEventListener("click", onToggleClick));
  }

  const rewindButton = document.getElementById("rewind-button");
  if (rewindButton) {
    if (
      document.documentElement.classList.contains(CSS_CLASSES.SIDEBAR_COLLAPSED) ||
      document.body.classList.contains(CSS_CLASSES.SIDEBAR_COLLAPSED)
    ) {
      rewindButton.innerHTML = ICONS.FORWARD;
      rewindButton.setAttribute("title", "Abrir menú");
      rewindButton.setAttribute("aria-label", "Abrir menú");
      rewindButton.setAttribute("aria-expanded", "false");
    }

    const onRewindClick = async () => {
      if (!sidebarModule) {
        const mod = await loadSidebar();
        if (!mod) return;
        const isMobile = window.innerWidth <= 768 || window.innerHeight <= 500;
        if (isMobile) {
          const isOpen = document.body.classList.contains(CSS_CLASSES.SIDEBAR_OPEN);
          isOpen ? mod.closeMobileDrawer() : mod.openMobileDrawer();
        } else {
          mod.toggleDesktopSidebar();
        }
      }
    };
    rewindButton.addEventListener("click", onRewindClick);
    mainUnsubscribers.push(() => rewindButton.removeEventListener("click", onRewindClick));
  }

  const navigatePage = async (direction: number) => {
    const currentPage = getCurrentPage();
    const totalMovies = getTotalMovies();
    const isWallMode = document.body.classList.contains(CSS_CLASSES.ROTATION_DISABLED);
    const pageSize = isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;
    const totalPages = totalMovies >= 0 ? getAdjustedTotalPages(totalMovies, pageSize) : Infinity;
    const newPage = currentPage + direction;
    if (newPage > 0 && newPage <= totalPages) {
      appEvents.emit("uiActionTriggered");
      await loadAndRenderMovies(newPage, { allowViewCache: true });
    }
  };

  if (dom.headerPrevBtn) {
    const onPrevClick = (e: MouseEvent) => {
      triggerPopAnimation(e.currentTarget as HTMLElement);
      navigatePage(-1);
    };
    dom.headerPrevBtn.addEventListener("click", onPrevClick);
    mainUnsubscribers.push(() => dom.headerPrevBtn?.removeEventListener("click", onPrevClick));
  }

  if (dom.headerNextBtn) {
    const onNextClick = (e: MouseEvent) => {
      triggerPopAnimation(e.currentTarget as HTMLElement);
      navigatePage(1);
    };
    const onNextIntent = () => {
      if (!dom.headerNextBtn?.disabled) {
        prefetchNextPage(getCurrentPage(), getTotalMovies(), getActiveFilters(), true);
      }
    };
    dom.headerNextBtn.addEventListener("click", onNextClick);
    dom.headerNextBtn.addEventListener("pointerenter", onNextIntent);
    dom.headerNextBtn.addEventListener("focusin", onNextIntent);
    mainUnsubscribers.push(() => {
      dom.headerNextBtn?.removeEventListener("click", onNextClick);
      dom.headerNextBtn?.removeEventListener("pointerenter", onNextIntent);
      dom.headerNextBtn?.removeEventListener("focusin", onNextIntent);
    });
  }

  const clearSearchBtn = dom.searchForm?.querySelector(".search-icon--clear");
  if (clearSearchBtn) {
    const onClearPointerDown = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();

      if (dom.searchInput && dom.searchInput.value) {
        dom.searchInput.value = "";
        dom.searchInput.focus();
        handleSearchInput();
      } else {
        dom.searchInput?.blur();
      }
    };
    clearSearchBtn.addEventListener("pointerdown", onClearPointerDown);
    mainUnsubscribers.push(() => clearSearchBtn.removeEventListener("pointerdown", onClearPointerDown));
  }

  const updateSearchPlaceholder = () => {
    if (dom.searchInput) {
      dom.searchInput.placeholder = window.innerWidth <= 768 ? "" : "Título";
    }
  };
  const debouncedResize = debounce(updateSearchPlaceholder, 250);
  window.addEventListener("resize", debouncedResize);
  mainUnsubscribers.push(() => window.removeEventListener("resize", debouncedResize));
  updateSearchPlaceholder();
}

let isMainEventsInitialized = false;
let isMainInitialized = false;
let mainLifecycleGen = 0;
let mainUnsubscribers: Array<() => void> = [];

export function disposeMainEvents(): void {
  mainLifecycleGen++;
  mainUnsubscribers.forEach(unsub => unsub());
  mainUnsubscribers = [];
  disposeScrollWatcher();
  sidebarModule = null;
  isMainEventsInitialized = false;
  isMainInitialized = false;
}

export async function disposeApp(): Promise<void> {
  disposeMainEvents();

  try {
    const { disposeModalEvents } = await import("./components/modal.js");
    disposeModalEvents();
  } catch (e) { }

  try {
    disposeCardEvents();
  } catch (e) { }

  try {
    const { disposeSidebarEvents } = await import("./components/sidebar/index.js");
    disposeSidebarEvents();
  } catch (e) { }

  sidebarModule = null;
}




function setupGlobalListeners(): void {
  if (isMainEventsInitialized) return;
  isMainEventsInitialized = true;

  // Protección integral de imágenes (evita menú contextual, descarga y arrastre)
  const handleContextMenu = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "IMG" || target.closest(".poster-container") || target.classList.contains("poster-overlay-guard")) {
      e.preventDefault();
    }
  };

  const handleDragStart = (e: DragEvent) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "IMG" || target.closest(".poster-container") || target.classList.contains("poster-overlay-guard")) {
      e.preventDefault();
    }
  };

  const handleDocClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (!target.closest(SELECTORS.SIDEBAR_FILTER_FORM)) clearAllSidebarAutocomplete();
    if (!target.closest(".sidebar") && sidebarModule) sidebarModule.collapseAllSections();
  };

  document.addEventListener("contextmenu", handleContextMenu);
  document.addEventListener("dragstart", handleDragStart);
  document.addEventListener("click", handleDocClick);

  mainUnsubscribers.push(() => {
    document.removeEventListener("contextmenu", handleContextMenu);
    document.removeEventListener("dragstart", handleDragStart);
    document.removeEventListener("click", handleDocClick);
  });

  if (dom.gridContainer) {
    const handleGridClick = function (e: Event) {
      const target = e.target as HTMLElement;
      if (target.closest("#clear-filters-from-empty")) {
        appEvents.emit("filtersReset");
      }
    };

    dom.gridContainer.addEventListener("click", handleGridClick);
    mainUnsubscribers.push(() => dom.gridContainer?.removeEventListener("click", handleGridClick));
  }

  // Interacciones Card (Hover, Tap)
  if (dom.gridContainer) {
    initCardInteractions(dom.gridContainer);
  }

  if (dom.paginationContainer) {
    const handlePaginationClick = async (e: Event) => {
      const target = e.target as HTMLElement;
      const button = target.closest(".btn[data-page]") as HTMLElement | null;
      if (button && button.dataset.page) {
        appEvents.emit("uiActionTriggered");
        triggerPopAnimation(button);
        const page = parseInt(button.dataset.page, 10);
        await loadAndRenderMovies(page, { allowViewCache: true });
      }
    };

    const onPaginationIntent = (e: Event) => {
      const target = e.target as HTMLElement | null;
      const button = target?.closest<HTMLElement>(".btn[data-page]");
      if (button?.dataset.page) {
        const targetPage = parseInt(button.dataset.page, 10);
        if (targetPage > 0 && targetPage !== getCurrentPage()) {
          prefetchTargetPage(targetPage, getTotalMovies(), getActiveFilters());
        }
      }
    };

    dom.paginationContainer.addEventListener("click", handlePaginationClick);
    dom.paginationContainer.addEventListener("pointerover", onPaginationIntent);
    dom.paginationContainer.addEventListener("focusin", onPaginationIntent);
    mainUnsubscribers.push(() => {
      dom.paginationContainer?.removeEventListener("click", handlePaginationClick);
      dom.paginationContainer?.removeEventListener("pointerover", onPaginationIntent);
      dom.paginationContainer?.removeEventListener("focusin", onPaginationIntent);
    });
  }

  const cleanupScroll = initScrollWatcher();
  mainUnsubscribers.push(cleanupScroll);

  // Atajos de Teclado Globales de Escritorio (Power-User Hotkeys: B, M, S, R, Ctrl+K, Escape)
  const disposeHotkeys = initGlobalHotkeys();
  mainUnsubscribers.push(disposeHotkeys);

  // Escuchadores de invalidación del botón Rehacer / Revertir
  const cleanupRevertListeners = initRevertActionListeners();
  mainUnsubscribers.push(cleanupRevertListeners);

  const handleDataRefresh = () => {
    updateAppBadge();
  };

  // Eventos Personalizados de la App
  mainUnsubscribers.push(
    appEvents.on("card:requestUpdate", (data: { cardElement: HTMLElement }) => {
      if (data && data.cardElement) {
        updateCardUI(data.cardElement);
      }
    }),

    appEvents.on("userMovieDataChanged", () => {
      updateAppBadge();
    }),

    appEvents.on("userDataUpdated", () => {
      handleDataRefresh();
    }),

    appEvents.on("myList:revalidated", () => {
      const currentFilters = getActiveFilters();
      if (currentFilters.myList) {
        loadAndRenderMovies(getCurrentPage(), { forceSkeleton: false });
      }
    }),

    appEvents.on("uiActionTriggered", clearToast),
    appEvents.on("filtersReset", handleFiltersReset),
    appEvents.on("filter:apply", handleFilterApply),

    appEvents.on("page:requestChange", async (data: { direction: number; target: 'first' | 'last' }) => {
      const { direction, target } = data;
      const currentPage = getCurrentPage();
      const totalMovies = getTotalMovies();
      const isWallMode = document.body.classList.contains(CSS_CLASSES.ROTATION_DISABLED);
      const pageSize = isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;
      const totalPages = totalMovies >= 0 ? getAdjustedTotalPages(totalMovies, pageSize) : Infinity;
      const newPage = currentPage + direction;

      if (newPage > 0 && newPage <= totalPages) {
        appEvents.emit("uiActionTriggered");

        // Al cambiar de página desde el modal, actualizar la entrada base de historial a la nueva página
        // para que al cerrar el modal (por overlay, ESC, gesto o botón Atrás) se permanezca en la página visible.
        const basePrefix = getAppBasePath();
        const { pathname, search } = stateToPrettyUrl(getActiveFilters(), newPage);
        const cleanPath = search ? `${pathname}?${search}` : pathname;
        const newUrl = `${basePrefix}${cleanPath}`;

        if (typeof window !== "undefined" && window.history) {
          if (isMobileHistoryContext()) {
            if (window.history.state?.modalOpen) {
              window.history.replaceState({ path: newUrl, scrollY: 0, modalOpen: true }, "", newUrl);
            } else {
              window.history.replaceState({ path: newUrl, scrollY: 0 }, "", newUrl);
              window.history.pushState({ path: newUrl, scrollY: 0, modalOpen: true }, "", newUrl);
            }
          } else {
            window.history.replaceState({ path: newUrl, scrollY: 0 }, "", newUrl);
          }
        }

        await loadAndRenderMovies(newPage, { replaceHistory: true, allowViewCache: true });

        const grid = document.getElementById("grid-container");
        if (grid) {
          const cards = Array.from(grid.querySelectorAll<MovieCardElement>(".movie-card[data-movie-id]"));
          if (cards.length > 0) {
            const targetCard = target === "first" ? cards[0] : cards[cards.length - 1];
            const { openModal } = await import("./components/modal.js");
            openModal(targetCard, cards);
          }
        }
      }
    })
  );
}




// --- 5. ENCHUFAR LA AUTENTICACIÓN ---
let isAuthSystemStarted = false;

function setupAuthSystem(): void {
  if (isAuthSystemStarted) return;
  isAuthSystemStarted = true;
  mainUnsubscribers.push(() => {
    isAuthSystemStarted = false;
  });
  const userAvatarInitials = document.getElementById("user-avatar-initials");
  const logoutButton = document.getElementById("logout-button");
  const loginButton = document.getElementById("login-button");
  const userSessionGroup = document.getElementById("user-session-group");
  let lastUserId: string | null | undefined = undefined;

  async function onLogin(user: User) {
    document.body.classList.add(CSS_CLASSES.USER_LOGGED_IN);
    if (loginButton) loginButton.hidden = true;
    if (userSessionGroup) userSessionGroup.hidden = false;

    const userEmail = user.email || "";
    if (userAvatarInitials) {
      userAvatarInitials.textContent = userEmail.charAt(0).toUpperCase();
      userAvatarInitials.title = `Sesión iniciada como: ${userEmail}`;
    }


    // Sincronización Local-First (Merge on Login): fusiona catálogo remoto con el local
    markHasLocalEntriesHint();
    try {
      const { mergeOnLogin } = await import("./syncManager.js");
      await mergeOnLogin(user.id);
    } catch (err) {
      if (import.meta.env.DEV) console.error("Error al sincronizar catálogo del usuario:", err);
    }
  }

  function onLogout() {
    document.body.classList.remove(CSS_CLASSES.USER_LOGGED_IN);
    if (loginButton) loginButton.hidden = false;
    if (userSessionGroup) userSessionGroup.hidden = true;

    if (userAvatarInitials) {
      userAvatarInitials.textContent = "";
      userAvatarInitials.title = "";
    }
    clearUserMovieData();
    clearLocalEntriesHint();
    void import("./localStore.js").then(({ clearLocalStore }) => clearLocalStore()).catch(() => {});
    clearAppBadge();
    appEvents.emit("userDataUpdated");
  }

  async function handleLogout() {
    const { error } = await signOutCurrentUser();
    if (error) {
      if (import.meta.env.DEV) console.error("Logout error:", error);
      showToast("Error al cerrar sesión.", "error");
    }
  }

  const userProfileButton = document.getElementById("user-profile-button");

  if (userProfileButton) {
    const onProfileClick = async () => {
      if (document.body.classList.contains("sidebar-is-open")) {
        const sidebarMod = await loadSidebar();
        sidebarMod?.closeMobileDrawer();
      }
      const { openProfileModal } = await import("./components/profile.js");
      openProfileModal();
    };
    userProfileButton.addEventListener("click", onProfileClick);
    mainUnsubscribers.push(() => userProfileButton.removeEventListener("click", onProfileClick));
  }

  if (logoutButton) {
    logoutButton.addEventListener("click", handleLogout);
    mainUnsubscribers.push(() => logoutButton.removeEventListener("click", handleLogout));
  }

  let authSubscription: { unsubscribe: () => void } | null = null;
  const authGen = mainLifecycleGen;

  // Inicializar listeners del panel de perfil de usuario
  import("./components/profile.js").then(({ setupProfileModal }) => {
    if (authGen !== mainLifecycleGen) return;
    const cleanupProfile = setupProfileModal();
    mainUnsubscribers.push(cleanupProfile);
  }).catch(() => {});

  onAuthStateChange((event, session) => {
    if (authGen !== mainLifecycleGen) return;
    const currentUser = session?.user || null;
    const currentUserId = currentUser?.id || null;

    if (event === "PASSWORD_RECOVERY") {
      import("./auth.js").then(({ showResetPasswordView }) => {
        if (authGen !== mainLifecycleGen) return;
        showResetPasswordView();
      });
    }

    if (currentUser) {
      onLogin(currentUser);
    } else {
      onLogout();
    }

    // Limpieza preventiva del hash de redirección para todos los casos de retorno OTP/Magic Link
    const hasAuthHash = window.location.hash.includes("access_token=") ||
      window.location.hash.includes("error_code=") ||
      window.location.hash.includes("error=");

    if (hasAuthHash && !window.location.hash.includes("type=recovery")) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }

    // Si el usuario cambia realmente (login o logout manual) tras la carga inicial, refrescar grid
    if (lastUserId !== undefined && currentUserId !== lastUserId) {
      lastUserId = currentUserId;
      loadAndRenderMovies(getCurrentPage());
    } else {
      lastUserId = currentUserId;
    }
  }).then(({ data }) => {
    if (authGen !== mainLifecycleGen) return;

    if (data?.subscription) {
      authSubscription = data.subscription;
    }

    // Control preventivo de carrera: si la página cargó con el hash de recuperación,
    // forzar la vista de restablecimiento por si el evento inicial ya se disparó.
    if (window.location.hash.includes("type=recovery")) {
      import("./auth.js").then(({ showResetPasswordView }) => {
        if (authGen !== mainLifecycleGen) return;
        showResetPasswordView();
      });
    } else if (window.location.hash.includes("error_code=") || window.location.hash.includes("error=")) {
      if (window.location.hash.includes("error_code=otp_expired") || window.location.hash.includes("expired")) {
        showToast("El enlace de recuperación ha expirado. Solicita uno nuevo.", "error");
      } else {
        showToast("El enlace de autenticación no es válido o ha expirado.", "error");
      }
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  });

  mainUnsubscribers.push(() => {
    if (authSubscription) {
      authSubscription.unsubscribe();
      authSubscription = null;
    }
  });
}






export function init(): void {
  if (isMainInitialized) return;
  isMainInitialized = true;

  if (typeof window !== "undefined" && window.history && "scrollRestoration" in window.history) {
    window.history.scrollRestoration = "manual";
  }

  // PERF-12: Revelar el cromado en el primer rAF sin esperar 150 ms a document.fonts.ready
  // (Inter Fallback con métricas exactas + font-display: swap ya garantiza CLS = 0).
  const revealLoadingElements = () => {
    document.querySelectorAll("[data-loading]").forEach((el) => {
      el.removeAttribute("data-loading");
    });
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(revealLoadingElements);
  } else {
    revealLoadingElements();
  }


  // Restaurar estado de rotación (Modo Muro) antes de renderizar para evitar saltos visuales
  if (LocalStore.get("rotationState") === "disabled") {
    document.body.classList.add(CSS_CLASSES.ROTATION_DISABLED);
  }

  // PERF-05: Hidratación Local-First y listeners de sync solo si existe sesión o datos locales,
  // evitando abrir IndexedDB y cargar localStore/syncManager en visitantes anónimos en frío.
  const bootGen = mainLifecycleGen;
  if (hasStoredAuthSessionOrHash() || hasLocalEntriesHint()) {
    void import("./localStore.js")
      .then(({ getAllLocalEntries }) => getAllLocalEntries())
      .then((localEntries) => {
        if (bootGen !== mainLifecycleGen) return;
        if (Object.keys(localEntries).length > 0) {
          markHasLocalEntriesHint();
          setUserMovieData(localEntries);
        }
      })
      .catch(() => {});

    void import("./syncManager.js")
      .then(({ initSyncListeners }) => {
        if (bootGen !== mainLifecycleGen) return;
        const cleanupSync = initSyncListeners();
        mainUnsubscribers.push(cleanupSync);
      })
      .catch(() => {});
  }

  if ("serviceWorker" in navigator) {
    if (import.meta.env.DEV) {
      // En desarrollo local (Vite HMR), desregistrar cualquier Service Worker residual para evitar conflictos de caché
      navigator.serviceWorker.getRegistrations().then(registrations => {
        for (const reg of registrations) {
          reg.unregister();
        }
      }).catch(() => {});
    } else {
      const notifySwUpdate = (worker: ServiceWorker) => {
        showToast(
          "Nueva versión disponible",
          "info",
          {
            label: "Actualizar",
            onClick: () => {
              worker.postMessage({ type: "SKIP_WAITING" });
            }
          }
        );
      };

      const onSwLoad = () => {
        const basePrefix = getAppBasePath();
        const swPath = basePrefix ? `${basePrefix}/sw.js` : "/sw.js";
        let hadController = Boolean(navigator.serviceWorker.controller);

        navigator.serviceWorker.register(swPath).then((registration) => {
          // 1. Si ya hay un worker en espera (ej. otra pestaña instaló la actualización)
          if (registration.waiting && navigator.serviceWorker.controller) {
            notifySwUpdate(registration.waiting);
          }

          // 2. Escuchar cuando un nuevo worker termina de instalarse
          registration.addEventListener("updatefound", () => {
            const installingWorker = registration.installing;
            if (!installingWorker) return;

            installingWorker.addEventListener("statechange", () => {
              if (installingWorker.state === "installed" && navigator.serviceWorker.controller) {
                notifySwUpdate(installingWorker);
              }
            });
          });
        }).catch(err => {
          if (import.meta.env.DEV) console.error("Fallo SW:", err);
        });

        let refreshing = false;
        navigator.serviceWorker.addEventListener("controllerchange", () => {
          // Si no había controller previo (primera visita / arranque en frío),
          // el Service Worker simplemente ha tomado el control. NO recargar la página
          // para no abortar peticiones en curso.
          if (!hadController) {
            hadController = true;
            return;
          }
          if (refreshing) return;
          refreshing = true;
          window.location.reload();
        });
      };

      window.addEventListener("load", onSwLoad);
      mainUnsubscribers.push(() => window.removeEventListener("load", onSwLoad));
    }
  }

  const handlePopState = async () => {
    // Si este popstate viene de nuestro propio window.history.back() al cerrar un modal previo
    // y el usuario ya abrió otro antes de recibir el evento, no cerramos el modal recién abierto.
    if (consumePendingModalHistoryBack()) {
      if (document.body.classList.contains(CSS_CLASSES.MODAL_OPEN)) {
        pushModalHistoryState();
      }
      return;
    }

    if (document.body.classList.contains(CSS_CLASSES.MODAL_OPEN)) {
      const { isModalOpen, closeModal } = await import("./components/modal.js");
      if (isModalOpen()) {
        closeModal({ fromPopstate: true, suppressHistoryBack: true });
      }
    }

    const authModalEl = document.getElementById("auth-modal");
    if (authModalEl && !authModalEl.hidden) {
      const { isAuthModalOpen, closeAuthModal } = await import("./components/authModal.js");
      if (isAuthModalOpen()) {
        closeAuthModal({ fromPopstate: true });
      }
    }

    const legalModalEl = document.getElementById("legal-modal");
    if (legalModalEl && !legalModalEl.hidden) {
      const { isLegalModalOpen, closeLegalModal } = await import("./components/legalModal.js");
      if (isLegalModalOpen()) {
        closeLegalModal({ fromPopstate: true });
      }
    }

    const profileModalEl = document.getElementById("profile-modal");
    if (profileModalEl && !profileModalEl.hidden) {
      const { isProfileModalOpen, closeProfileModal } = await import("./components/profile.js");
      if (isProfileModalOpen()) {
        closeProfileModal(true);
      }
    }

    // Normalizar URLs canónicas y entrantes para una comparación fidedigna
    const basePrefix = getAppBasePath();
    const { pathname: canonPath, search: canonSearch } = stateToPrettyUrl(getActiveFilters(), getCurrentPage());

    const canonFullNormalized = normalizeUrl(`${basePrefix}${canonPath}`, canonSearch);
    const incomingFullNormalized = normalizeUrl(window.location.pathname, window.location.search);

    // Si los filtros, ruta y página son exactamente los mismos que ya están en pantalla, no recargar el catálogo
    if (canonFullNormalized === incomingFullNormalized) {
      return;
    }

    // Si la URL difiere, el usuario retrocedió o avanzó a otra vista: sincronizar estado y cargar películas
    const incomingFull = `${window.location.pathname}${window.location.search ? window.location.search : ""}`;
    const historyState = window.history.state as { scrollY?: number } | null;
    const targetScrollY = (typeof historyState?.scrollY === "number")
      ? historyState.scrollY
      : getSavedScrollPosition(incomingFull);

    readUrlAndSetState(); // sincroniza estado con la nueva URL e invoca canonicalizeCurrentUrl()
    appEvents.emit("updateSidebarUI");
    loadAndRenderMovies(getCurrentPage(), { replaceHistory: true, restoreScrollY: targetScrollY, allowViewCache: true });
  };


  window.addEventListener("popstate", handlePopState);
  mainUnsubscribers.push(() => window.removeEventListener("popstate", handlePopState));

  const loginBtn = document.getElementById("login-button");
  if (loginBtn) {
    const prewarmAuthModal = () => {
      void import("./components/authModal.js").then(({ setupAuthModal }) => setupAuthModal());
    };
    const onLoginBtnClick = () => {
      void import("./components/authModal.js").then(({ openAuthModal }) => openAuthModal());
    };
    loginBtn.addEventListener("pointerenter", prewarmAuthModal, { once: true });
    loginBtn.addEventListener("focus", prewarmAuthModal, { once: true });
    loginBtn.addEventListener("click", onLoginBtnClick);
    mainUnsubscribers.push(() => {
      loginBtn.removeEventListener("pointerenter", prewarmAuthModal);
      loginBtn.removeEventListener("focus", prewarmAuthModal);
      loginBtn.removeEventListener("click", onLoginBtnClick);
    });
  }

  const footerEl = document.querySelector(".site-footer");
  if (footerEl) {
    const onFooterLegalClick = (e: Event) => {
      const btn = (e.target as HTMLElement)?.closest<HTMLButtonElement>(".footer-legal-btn");
      if (!btn) return;
      const tab = btn.getAttribute("data-legal-tab") || "about";
      void import("./components/legalModal.js").then(({ openLegalModal }) => openLegalModal(tab));
    };
    footerEl.addEventListener("click", onFooterLegalClick);
    mainUnsubscribers.push(() => footerEl.removeEventListener("click", onFooterLegalClick));
  }

  if (hasStoredAuthSessionOrHash()) {
    setupAuthSystem();
  } else {
    // Para visitantes anónimos, la inicialización de Supabase Auth se posterga hasta que se solicite explícitamente
    const triggerLazyAuth = () => {
      setupAuthSystem();
    };
    if (loginBtn) {
      loginBtn.addEventListener("click", triggerLazyAuth, { once: true });
      mainUnsubscribers.push(() => loginBtn.removeEventListener("click", triggerLazyAuth));
    }
    mainUnsubscribers.push(appEvents.on("auth:requested", triggerLazyAuth));
  }

  // Si la URL contiene parámetro de modal legal, capturarlo síncronamente ANTES de que
  // readUrlAndSetState() -> canonicalizeCurrentUrl() limpie la query string.
  const initialLegalTab =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("legal") : null;
  if (initialLegalTab) {
    void import("./components/legalModal.js").then(({ setupLegalModal }) => setupLegalModal(initialLegalTab));
  }

  const idleGen = mainLifecycleGen;
  mainUnsubscribers.push(
    runWhenIdle(() => {
      if (idleGen !== mainLifecycleGen) return;
      loadSidebar();
      void import("./components/modal.js");
      if (document.body.classList.contains("user-logged-in") || hasStoredAuthSessionOrHash()) {
        void import("./components/profile.js");
      }
    }, 1000)
  );


  initThemeToggle();
  setupHeaderListeners();
  setupGlobalListeners();

  // Sincronizar datos de usuario al recuperar el foco de la pestaña
  const handleMainVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      scheduleSyncIfActive(300);
    }
  };

  document.addEventListener("visibilitychange", handleMainVisibilityChange);
  mainUnsubscribers.push(() => document.removeEventListener("visibilitychange", handleMainVisibilityChange));

  const initialUrlParams = new URLSearchParams(window.location.search);
  const targetMovieId = initialUrlParams.get("movie") || initialUrlParams.get("peli");
  const initialScrollY = typeof window.history.state?.scrollY === "number" ? window.history.state.scrollY : null;

  readUrlAndSetState();
  appEvents.emit("updateSidebarUI");

  const navigateFromShowcase = (targetHref: string): void => {
    saveCurrentScrollPosition();
    const basePrefix = getAppBasePath();
    const normalizedTarget = targetHref.startsWith("/") ? targetHref : `/${targetHref}`;
    const fullTarget = `${basePrefix}${normalizedTarget}`;
    try {
      window.history.pushState({ path: fullTarget, scrollY: 0 }, "", fullTarget);
    } catch {
      window.location.assign(fullTarget);
      return;
    }
    readUrlAndSetState();
    appEvents.emit("updateSidebarUI");
    loadAndRenderMovies(getCurrentPage(), { replaceHistory: true, forceSkeleton: true });
  };

  initLandingShowcase(navigateFromShowcase);
  mainUnsubscribers.push(cleanupLandingShowcase);
  mainUnsubscribers.push(appEvents.on("landingHero:visible", () => {
    void ensureFeaturedPeopleLoaded();
  }));

  // Iniciar la carga y renderizado del catálogo INMEDIATAMENTE
  loadAndRenderMovies(getCurrentPage(), { replaceHistory: true, forceSkeleton: true, restoreScrollY: initialScrollY })
    .then(async () => {
      if (targetMovieId) {
        const grid = dom.gridContainer || document.getElementById("grid-container");
        const cards = grid ? Array.from(grid.querySelectorAll<HTMLElement>(".movie-card[data-movie-id]")) : [];
        const card = grid?.querySelector<MovieCardElement>(`.movie-card[data-movie-id="${targetMovieId}"]`);
        const { openModal, openModalForMovie } = await import("./components/modal.js");
        if (card && card.movieData) {
          openModal(card, cards);
        } else {
          const movie = await fetchMovieById(targetMovieId);
          if (movie) {
            openModalForMovie(movie);
          }
        }
      }
    })
    .catch(err => {
      if (import.meta.env.DEV) console.error("Error en carga inicial del catálogo:", err);
    });
}


if (typeof document !== "undefined" && !import.meta.env?.SSR && !Boolean((window as unknown as Record<string, unknown>)?._isTestEnv)) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}


