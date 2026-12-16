/// <reference types="vite/client" />

// =================================================================
//          VIGILANTE DE SCROLL (scrollWatcher.ts)
// =================================================================
// FICHERO: src/js/scrollWatcher.ts
// RESPONSABILIDAD: Monitorización optimizada de scroll mediante rAF,
// control de visibilidad del header móvil (hide/show on scroll),
// prefetch predictivo de páginas y guardado desacoplado de posición.
// =================================================================

import { CSS_CLASSES } from "./constants.js";
import { saveCurrentScrollPosition } from "./router.js";
import { dom, prefetchNextPage } from "./ui.js";
import { getCurrentPage, getTotalMovies, getActiveFilters } from "./state.js";

let isTicking = false;
let lastScrollY = 0;
let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;
let scrollInteractionTimer: ReturnType<typeof setTimeout> | null = null;
let isScrollingActive = false;
let scrollRafId: number | null = null;
let scrollLifecycleGen = 0;
let isScrollWatcherActive = false;
let cachedDocHeight = 0;
let cachedInnerWidth = 0;
let cachedInnerHeight = 0;
let docResizeObserver: ResizeObserver | null = null;

function refreshViewportMetrics(): void {
  if (typeof window === "undefined") return;
  cachedInnerWidth = window.innerWidth;
  cachedInnerHeight = window.innerHeight;
  if (typeof document !== "undefined" && document.documentElement) {
    cachedDocHeight = document.documentElement.scrollHeight;
  }
}

/**
 * Manejador principal de scroll pasivo y desacoplado del hilo principal.
 */
function handleGlobalScroll(): void {
  if (!isScrollingActive && typeof document !== "undefined" && document.body) {
    document.body.classList.add("is-scrolling");
    isScrollingActive = true;
  }
  if (scrollInteractionTimer) {
    clearTimeout(scrollInteractionTimer);
  }
  const scrollGen = scrollLifecycleGen;
  scrollInteractionTimer = setTimeout(() => {
    scrollInteractionTimer = null;
    if (scrollGen !== scrollLifecycleGen) return;
    isScrollingActive = false;
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.remove("is-scrolling");
    }
  }, 120);

  if (scrollIdleTimer) {
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }
  const currentGen = scrollLifecycleGen;
  scrollIdleTimer = setTimeout(() => {
    if (currentGen !== scrollLifecycleGen) return;
    saveCurrentScrollPosition();

    // Prefetch Predictivo: Si el usuario se detiene (mira) cerca del final (>70%)
    const viewportHeight = cachedInnerHeight || window.innerHeight;
    const docHeight = cachedDocHeight || document.documentElement.scrollHeight;
    const scrollPos = window.scrollY + viewportHeight;

    if (docHeight > 0 && scrollPos / docHeight > 0.7) {
      prefetchNextPage(getCurrentPage(), getTotalMovies(), getActiveFilters());
    }
  }, 200);

  if (!isTicking) {
    isTicking = true;
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null;
      isTicking = false;
      if (currentGen !== scrollLifecycleGen) return;
      const currentScrollY = Math.max(0, window.scrollY);
      const viewportWidth = cachedInnerWidth || window.innerWidth;
      const viewportHeight = cachedInnerHeight || window.innerHeight;
      const docHeight = cachedDocHeight || document.documentElement.scrollHeight;
      const vHeight = window.visualViewport ? window.visualViewport.height : viewportHeight;

      const isMobileLayout = viewportWidth <= 768 || viewportHeight <= 500;
      const isSearchActive = document.activeElement === dom.searchInput;
      const isKeyboardOpen = vHeight < (viewportHeight * 0.9);
      const isAtBottom = (viewportHeight + currentScrollY) >= (docHeight - 50);
      const isSearchFocused = dom.mainHeader?.classList.contains("is-search-focused");

      dom.mainHeader?.classList.toggle(CSS_CLASSES.IS_SCROLLED, currentScrollY > 20);

      if (dom.landingHero && !dom.landingHero.hidden) {
        if (currentScrollY > 240) {
          dom.landingHero.classList.add(CSS_CLASSES.HERO_SCROLLED_AWAY);
        } else if (currentScrollY < 180) {
          dom.landingHero.classList.remove(CSS_CLASSES.HERO_SCROLLED_AWAY);
        }
      }

      if (isMobileLayout && dom.mainHeader) {
        if (isSearchActive || isSearchFocused || isKeyboardOpen) {
          dom.mainHeader.classList.remove("is-hidden-mobile");
          lastScrollY = currentScrollY; // Reset ancla
        } else {
          const scrollDifference = Math.abs(currentScrollY - lastScrollY);

          if (isAtBottom) {
            dom.mainHeader.classList.remove("is-hidden-mobile");
            lastScrollY = currentScrollY;
          } else if (scrollDifference > 12) {
            const isScrollingDown = currentScrollY > lastScrollY;
            dom.mainHeader.classList.toggle("is-hidden-mobile", isScrollingDown && currentScrollY > 60);
            lastScrollY = currentScrollY;
          }
        }
      } else {
        lastScrollY = currentScrollY; // En desktop, mantener sincronizado
      }
    });
  }
}

/**
 * Inicializa los escuchadores de scroll y el estado ancla.
 * Devuelve una función de desmontaje para limpiar el observador.
 */
export function initScrollWatcher(): () => void {
  if (typeof window === "undefined") return () => {};

  lastScrollY = Math.max(0, window.scrollY);
  refreshViewportMetrics();

  if (!isScrollWatcherActive) {
    window.addEventListener("scroll", handleGlobalScroll, { passive: true });
    window.addEventListener("resize", refreshViewportMetrics, { passive: true });
    if (typeof ResizeObserver === "function" && typeof document !== "undefined" && document.documentElement) {
      docResizeObserver = new ResizeObserver(refreshViewportMetrics);
      docResizeObserver.observe(document.documentElement);
    }
    isScrollWatcherActive = true;
  }

  return () => disposeScrollWatcher();
}

/**
 * Desmonta escuchadores de scroll y cancela animaciones/temporizadores pendientes.
 */
export function disposeScrollWatcher(): void {
  scrollLifecycleGen++;

  if (typeof window !== "undefined" && isScrollWatcherActive) {
    window.removeEventListener("scroll", handleGlobalScroll);
    window.removeEventListener("resize", refreshViewportMetrics);
    isScrollWatcherActive = false;
  }

  if (docResizeObserver) {
    docResizeObserver.disconnect();
    docResizeObserver = null;
  }

  if (scrollIdleTimer) {
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }

  if (scrollInteractionTimer) {
    clearTimeout(scrollInteractionTimer);
    scrollInteractionTimer = null;
  }
  isScrollingActive = false;
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.remove("is-scrolling");
  }

  if (scrollRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(scrollRafId);
    scrollRafId = null;
  }

  isTicking = false;
}
