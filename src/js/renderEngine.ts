/// <reference types="vite/client" />

// =================================================================
//          MOTOR DE CATÁLOGO Y RENDERIZADO (renderEngine.ts)
// =================================================================
// FICHERO: src/js/renderEngine.ts
// RESPONSABILIDAD: Petición de películas y VIPs a la capa API, cálculo
// de paginación y orfandad, renderizado del grid/skeletons/estados vacíos,
// sincronización de datos de usuario y actualización de metadatos SEO.
// =================================================================

import { LRUCache } from "lru-cache";
import { CONFIG, CSS_CLASSES } from "./constants.js";
import {
  getFriendlyErrorMessage,
  preloadLcpImage,
  createAbortableRequest,
  getAdjustedTotalPages,
  runWhenIdle
} from "./utils.js";

import {
  fetchMovies,
  fetchPersonDetails,
  getCachedPersonDetails,
  fetchGroupDetails,
  scheduleMyListBackgroundRevalidation
} from "./api.js";

import { isAbortError, toSlug, getActivePeopleCount, getOrderedActivePeople } from "./contracts.js";
import { loadVipSlugs, isVipPersonInManifest, seedPersonCollaborators, ensureFullCollaborators } from "./vipPerson.js";
import { updatePageTitle, updateStructuredData, updateBreadcrumbData } from "./seo.js";
import {
  dom,
  renderPagination,
  updateHeaderPaginationState,
  updateTypeFilterUI,
  updateTotalResultsUI,
  updateLandingHeroVisibility,
  showToast
} from "./ui.js";

import {
  renderMovieGrid,
  renderSkeletons,
  renderNoResults,
  renderErrorState,
  runFlipOnboarding,
  captureGridNodes,
  restoreGridNodes,
  updateCardUI
} from "./components/card/index.js";

import {
  getActiveFilters,
  getCurrentPage,
  setCurrentPage,
  getTotalMovies,
  setTotalMovies,
  setFilter,
  hasActiveMeaningfulFilters,
  stateToPrettyUrl,
  appEvents
} from "./state.js";

import { updateUrl } from "./router.js";
import type { ActiveFilters, MappedMovie, VipData, PersonDetails, MovieCardElement } from "./types.js";

export interface RenderOptions {
  replaceHistory?: boolean;
  forceSkeleton?: boolean;
  isYearFilter?: boolean;
  restoreScrollY?: number | null;
  allowViewCache?: boolean;
}

interface RenderedViewMeta {
  viewKey: string;
  isWallMode: boolean;
  isMyList: boolean;
  page: number;
  fetchLimit: number;
  fetchOffset: number;
  movies: MappedMovie[];
  rawMovies: MappedMovie[];
  totalMovies: number;
  vipData: VipData | null;
  hasVip: boolean;
  userDataVersion: number;
  isCleanHome: boolean;
}

interface GridViewSnapshot extends RenderedViewMeta {
  fragment: DocumentFragment;
}

const gridViewCache = new LRUCache<string, GridViewSnapshot>({
  max: 8,
  ttl: 1000 * 60 * 15,
});

let lastRenderedViewMeta: RenderedViewMeta | null = null;
let userDataVersion = 0;

function invalidateMyListGridViewCache(): void {
  userDataVersion++;
  for (const [key, snapshot] of gridViewCache.entries()) {
    if (snapshot.isMyList) {
      gridViewCache.delete(key);
    }
  }
  if (lastRenderedViewMeta?.isMyList) {
    lastRenderedViewMeta = null;
  }
}

appEvents.on("userMovieDataChanged", invalidateMyListGridViewCache);
appEvents.on("userDataUpdated", invalidateMyListGridViewCache);

function buildViewKey(filters: ActiveFilters, page: number, isWallMode: boolean): string {
  const { pathname, search } = stateToPrettyUrl(filters, page);
  const urlPart = search ? `${pathname}?${search}` : pathname;
  return `${urlPart}|wall:${isWallMode ? 1 : 0}`;
}

function captureOutgoingViewSnapshot(incomingViewKey: string): void {
  if (!lastRenderedViewMeta || lastRenderedViewMeta.viewKey === incomingViewKey) return;
  const container = dom.gridContainer;
  if (!container || !container.querySelector(".movie-card, .person-card, .collection-card")) {
    lastRenderedViewMeta = null;
    return;
  }

  const fragment = captureGridNodes(container);
  if (fragment) {
    gridViewCache.set(lastRenderedViewMeta.viewKey, {
      ...lastRenderedViewMeta,
      fragment,
    });
  }
  lastRenderedViewMeta = null;
}

interface GridPaginationMetrics {
  gridTotalItems: number;
  totalPages: number;
  lastPageSlots: number;
  isOrphanPage: boolean;
  logicalGridTotalItems: number;
}

let isInitialSeoDone = false;

/**
 * Inyecta metadatos estructurados (JSON-LD ItemList y Breadcrumbs) de forma no bloqueante
 * única y exclusivamente en el arranque en frío (Initial Load) para rastreadores web,
 * desacoplándolo del hilo principal mediante runWhenIdle y omitiéndolo en navegaciones interactivas.
 */
function scheduleInitialSeo(movies: MappedMovie[], total: number): void {
  if (isInitialSeoDone) return;
  isInitialSeoDone = true;
  runWhenIdle(() => {
    updateStructuredData(movies, total);
    updateBreadcrumbData(getActiveFilters());
  });
}

/**
 * Calcula las métricas de paginación del grid, considerando tarjetas VIP y absorción de orfandad (<= 2 slots).
 */
function computeGridPaginationMetrics(
  totalMovies: number,
  baseLimit: number,
  hasVip: boolean
): GridPaginationMetrics {
  const gridTotalItems = hasVip ? (totalMovies >= 0 ? totalMovies + 1 : 1) : (totalMovies >= 0 ? totalMovies : 0);
  const totalPages = totalMovies >= 0 ? getAdjustedTotalPages(gridTotalItems, baseLimit) : 1;
  const lastPageSlots = gridTotalItems % baseLimit || baseLimit;
  const isOrphanPage = (Math.ceil(gridTotalItems / baseLimit) > 1) && lastPageSlots <= 2;
  const logicalGridTotalItems = isOrphanPage ? totalPages * baseLimit : gridTotalItems;

  return {
    gridTotalItems,
    totalPages,
    lastPageSlots,
    isOrphanPage,
    logicalGridTotalItems,
  };
}

/**
 * Si el nombre canónico de la persona en la base de datos difiere del filtro actual
 * pero coincide al normalizar (ignorando guiones y símbolos), actualiza el filtro,
 * el título de la página y el Sidebar al nombre canónico bien escrito.
 */
function syncPersonFilterName(
  personData: PersonDetails,
  vipType: "director" | "actor" | "actor2",
  vipName: string
): void {
  if (!personData.name || personData.name === vipName) return;
  const cleanDb = toSlug(personData.name).replace(/-/g, "");
  const cleanFilter = toSlug(vipName).replace(/-/g, "");
  const isComponentMatch = Boolean(
    personData.components &&
    toSlug(personData.components).includes(toSlug(vipName))
  );

  if (cleanDb === cleanFilter || isComponentMatch) {
    setFilter(vipType, personData.name);
    updatePageTitle();
    updateUrl({ replace: true });
    appEvents.emit("updateSidebarUI");
  }
}

/**
 * Extrae el par ordenado de personas activas (1 VIP o combinación de 2 VIPs)
 * siempre que la vista no corresponda a búsqueda libre ni Mi Lista.
 */
function resolveActiveVipPeople(filters: ActiveFilters) {
  if (filters.myList || filters.searchTerm) return [];
  return getOrderedActivePeople(filters);
}

/**
 * Sincroniza nombres canónicos, comprueba que todas las personas activas sean VIP
 * y precarga sus retratos; devuelve la lista verificada o null si falta algún VIP.
 */
function syncAndResolveAllVips(
  peopleData: Array<PersonDetails | null>,
  activeVipEntries: ReturnType<typeof resolveActiveVipPeople>
): PersonDetails[] | null {
  peopleData.forEach((personData, idx) => {
    if (personData && activeVipEntries[idx]) {
      syncPersonFilterName(personData, activeVipEntries[idx].filterKey, activeVipEntries[idx].name);
    }
  });

  const resolvedVips = peopleData.filter((p): p is PersonDetails => Boolean(p && p.vip && p.vip !== 0));
  if (activeVipEntries.length === 0 || resolvedVips.length !== activeVipEntries.length) {
    return null;
  }

  resolvedVips.forEach((personData) => {
    const personSlug = personData.slug || toSlug(personData.name);
    preloadLcpImage(`${CONFIG.PROFILE_BASE_URL}${personSlug}.webp`);
  });

  return resolvedVips;
}

/**
 * Alimenta el mapa de colaboradores del primer VIP activo (ancla del cruce); si hay
 * filtros reductores o un segundo VIP activo evita sellar la caché con resultados parciales
 * y completa en segundo plano toda la filmografía del VIP primario.
 */
function syncActivePersonCollaborators(
  filters: ActiveFilters,
  movies: MappedMovie[],
  totalMovies: number,
  page: number
): void {
  const activePeopleCount = getActivePeopleCount(filters);
  if (filters.myList || filters.searchTerm || activePeopleCount < 1 || activePeopleCount > 2) return;
  const primary = getOrderedActivePeople(filters)[0];
  if (!primary) return;

  const hasSecondaryPerson = activePeopleCount > 1;
  const hasNarrowingFilters = Boolean(
    filters.genre ||
    filters.year ||
    filters.country ||
    filters.selection ||
    filters.studio ||
    filters.mediaType !== "all" ||
    filters.excludedGenres.length > 0 ||
    filters.excludedCountries.length > 0
  );
  const isPartialSample = hasNarrowingFilters || hasSecondaryPerson;

  seedPersonCollaborators(primary.role, primary.name, movies, totalMovies, page, !isPartialSample);

  const needsMorePages = isPartialSample || totalMovies < 0 || totalMovies > movies.length || page > 1;
  if (needsMorePages) {
    const startOffset = !isPartialSample && page === 1 ? movies.length : 0;
    runWhenIdle(() => {
      void ensureFullCollaborators(
        primary.role,
        primary.name,
        isPartialSample ? -1 : totalMovies,
        (offset, limit) => fetchMovies({ [primary.role]: primary.name, sort: filters.sort }, 1, limit, null, isPartialSample || totalMovies < 0, offset),
        startOffset
      );
    });
  }
}

function applyRestoreScroll(restoreScrollY: number | null, currentScrollYHint?: number): void {
  if (restoreScrollY === null) {
    const y = currentScrollYHint ?? (typeof window !== "undefined" ? window.scrollY : 0);
    if (y === 0) return;
    window.scrollTo({ top: 0, behavior: "auto" });
    return;
  }
  const targetY = restoreScrollY;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      window.scrollTo({ top: targetY, behavior: "auto" });
    });
  } else {
    window.scrollTo({ top: targetY, behavior: "auto" });
  }
}

function tryRestoreFromGridCache(
  targetFilters: ActiveFilters,
  page: number,
  targetViewKey: string,
  isWallMode: boolean,
  replaceHistory: boolean,
  restoreScrollY: number | null
): boolean {
  const cachedSnapshot = gridViewCache.get(targetViewKey);
  if (!cachedSnapshot || !dom.gridContainer) return false;

  const preMutationScrollY = typeof window !== "undefined" ? window.scrollY : 0;
  gridViewCache.delete(targetViewKey);
  captureOutgoingViewSnapshot(targetViewKey);

  setCurrentPage(page);
  updateUrl({ replace: replaceHistory });
  let effectiveScrollY = preMutationScrollY;
  if (restoreScrollY === null && preMutationScrollY > 0) {
    window.scrollTo({ top: 0, behavior: "auto" });
    effectiveScrollY = 0;
  } else if (restoreScrollY !== null) {
    effectiveScrollY = restoreScrollY;
  }
  updateLandingHeroVisibility(effectiveScrollY);
  updateTypeFilterUI(targetFilters.mediaType as "movies" | "series" | "all");
  updatePageTitle(cachedSnapshot.movies);

  if (!cachedSnapshot.isMyList && cachedSnapshot.userDataVersion !== userDataVersion) {
    const cards = cachedSnapshot.fragment.querySelectorAll<MovieCardElement>(".movie-card[data-movie-id]");
    cards.forEach((card) => updateCardUI(card));
  }

  restoreGridNodes(dom.gridContainer, cachedSnapshot.fragment);

  if (cachedSnapshot.totalMovies >= 0) {
    applyResolvedTotal(cachedSnapshot.totalMovies, cachedSnapshot.movies, cachedSnapshot.hasVip, cachedSnapshot.vipData, effectiveScrollY);
  } else {
    setTotalMovies(-1);
    updateTotalResultsUI(-1, effectiveScrollY);
    scheduleInitialSeo(cachedSnapshot.movies, cachedSnapshot.movies.length);
    if (dom.paginationContainer) dom.paginationContainer.textContent = "";
    const baseLimit = isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;
    const firstPageLimit = isWallMode ? CONFIG.WALL_MODE_DYNAMIC_PAGE_SIZE_LIMIT : CONFIG.DYNAMIC_PAGE_SIZE_LIMIT;
    if (dom.headerPrevBtn) dom.headerPrevBtn.disabled = page <= 1;
    if (dom.headerNextBtn) {
      dom.headerNextBtn.disabled = cachedSnapshot.movies.length < (page === 1 && cachedSnapshot.hasVip ? firstPageLimit - 1 : baseLimit);
    }
  }

  syncActivePersonCollaborators(targetFilters, cachedSnapshot.movies, cachedSnapshot.totalMovies, page);

  if (cachedSnapshot.isCleanHome && cachedSnapshot.movies.length > 0) {
    runFlipOnboarding(dom.gridContainer);
  }

  lastRenderedViewMeta = {
    viewKey: cachedSnapshot.viewKey,
    isWallMode: cachedSnapshot.isWallMode,
    isMyList: cachedSnapshot.isMyList,
    page: cachedSnapshot.page,
    fetchLimit: cachedSnapshot.fetchLimit,
    fetchOffset: cachedSnapshot.fetchOffset,
    movies: cachedSnapshot.movies,
    rawMovies: cachedSnapshot.rawMovies,
    totalMovies: cachedSnapshot.totalMovies,
    vipData: cachedSnapshot.vipData,
    hasVip: cachedSnapshot.hasVip,
    userDataVersion,
    isCleanHome: cachedSnapshot.isCleanHome,
  };

  if (restoreScrollY !== null) {
    applyRestoreScroll(restoreScrollY);
  }
  document.body.classList.remove(CSS_CLASSES.IS_FETCHING);
  dom.gridContainer.classList.remove(CSS_CLASSES.IS_FETCHING);
  dom.gridContainer.setAttribute("aria-busy", "false");

  if (cachedSnapshot.isMyList) {
    scheduleMyListBackgroundRevalidation(
      targetFilters,
      page,
      cachedSnapshot.fetchLimit,
      true,
      { total: cachedSnapshot.totalMovies, items: cachedSnapshot.rawMovies },
      cachedSnapshot.fetchOffset
    );
  }
  return true;
}

function scheduleLoadingSkeletonIfNeeded(
  targetViewKey: string,
  forceSkeleton: boolean,
  isYearFilter: boolean
): ReturnType<typeof setTimeout> | null {
  const hasExistingContent = Boolean(
    dom.gridContainer?.querySelector(".movie-card, .person-card, .collection-card")
  );
  if (!forceSkeleton && hasExistingContent) return null;

  if (forceSkeleton) {
    captureOutgoingViewSnapshot(targetViewKey);
    renderSkeletons(dom.gridContainer, dom.paginationContainer);
    return null;
  }

  interface NetworkInfo {
    effectiveType?: "slow-2g" | "2g" | "3g" | "4g";
  }
  const nav = navigator as Navigator & {
    connection?: NetworkInfo;
    mozConnection?: NetworkInfo;
    webkitConnection?: NetworkInfo;
  };
  const effType = (nav.connection || nav.mozConnection || nav.webkitConnection)?.effectiveType;
  const skeletonDelay = isYearFilter
    ? 300
    : (effType === "slow-2g" ? 0 : effType === "2g" ? 50 : effType === "3g" ? 100 : 150);

  return setTimeout(() => {
    captureOutgoingViewSnapshot(targetViewKey);
    renderSkeletons(dom.gridContainer, dom.paginationContainer);
  }, skeletonDelay);
}

interface CatalogFetchPlan {
  confirmedHasVip: boolean;
  fetchLimit: number;
  fetchOffset: number;
  groupPromise: Promise<{ type: "collection" | "studio"; code: string; thumbhash_st: string | null }> | null;
  peoplePromise: Promise<Array<PersonDetails | null>> | null;
}

function prepareCatalogFetchPlan(
  activeFilters: ActiveFilters,
  activeVipEntries: ReturnType<typeof resolveActiveVipPeople>,
  page: number,
  basePageSize: number,
  firstPageLimit: number
): CatalogFetchPlan | Promise<CatalogFetchPlan> {
  let confirmedHasVip = false;
  let fetchLimit = page === 1 ? firstPageLimit : basePageSize + 2;
  let fetchOffset = (page - 1) * basePageSize;
  let groupPromise: CatalogFetchPlan["groupPromise"] = null;
  let peoplePromise: CatalogFetchPlan["peoplePromise"] = null;

  const hasGroupVip = !activeFilters.myList && !activeFilters.searchTerm && (!!activeFilters.selection || !!activeFilters.studio);

  if (hasGroupVip) {
    confirmedHasVip = true;
    const groupType = activeFilters.selection ? "selection" : "studio";
    const groupCode = (activeFilters.selection || activeFilters.studio) as string;
    groupPromise = fetchGroupDetails(groupType, groupCode).then((data) => ({
      type: groupType === "selection" ? "collection" as const : "studio" as const,
      code: groupCode,
      thumbhash_st: data?.thumbhash_st || null
    }));

    if (page === 1) {
      fetchLimit = firstPageLimit - 1;
      fetchOffset = 0;
    } else {
      fetchOffset = ((page - 1) * basePageSize) - 1;
    }
  } else if (activeVipEntries.length > 0) {
    if (page === 1) {
      fetchOffset = 0;
      peoplePromise = Promise.all(activeVipEntries.map((entry) => fetchPersonDetails(entry.role, entry.name)));
    } else {
      // PERF-06: Fast-path síncrono (0 ms) si todas las personas ya están en caché o confirmadas en el manifiesto VIP,
      // evitando bloquear fetchMovies tras un RTT serial innecesario en páginas >= 2.
      const cachedPeople = activeVipEntries.map((entry) => getCachedPersonDetails(entry.role, entry.name));
      if (cachedPeople.every((p) => p !== null)) {
        const resolvedHasVip = syncAndResolveAllVips(cachedPeople, activeVipEntries) !== null;
        confirmedHasVip = resolvedHasVip;
        fetchOffset = resolvedHasVip ? ((page - 1) * basePageSize) - 1 : (page - 1) * basePageSize;
      } else if (activeVipEntries.every((entry) => isVipPersonInManifest(entry.name))) {
        confirmedHasVip = true;
        fetchOffset = ((page - 1) * basePageSize) - 1;
        peoplePromise = Promise.all(activeVipEntries.map((entry) => fetchPersonDetails(entry.role, entry.name)));
      } else {
        return Promise.all(activeVipEntries.map((entry) => fetchPersonDetails(entry.role, entry.name))).then((peopleData) => {
          const resolvedHasVip = syncAndResolveAllVips(peopleData, activeVipEntries) !== null;
          return {
            confirmedHasVip: resolvedHasVip,
            fetchLimit,
            fetchOffset: resolvedHasVip ? ((page - 1) * basePageSize) - 1 : (page - 1) * basePageSize,
            groupPromise: null,
            peoplePromise: null
          };
        });
      }
    }
  }

  return { confirmedHasVip, fetchLimit, fetchOffset, groupPromise, peoplePromise };
}

async function tryHandleYearOrOutOfRangePage(params: {
  isYearFilter: boolean;
  movies: MappedMovie[];
  effectiveTotal: number;
  currentKnownTotal: number;
  page: number;
  basePageSize: number;
  firstPageLimit: number;
  confirmedHasVip: boolean;
  vipData: VipData | null;
  activeFilters: ActiveFilters;
  signal: AbortSignal;
  replaceHistory: boolean;
  restoreScrollY: number | null;
}): Promise<boolean> {
  const {
    isYearFilter, movies, effectiveTotal, currentKnownTotal, page, basePageSize,
    firstPageLimit, confirmedHasVip, vipData, activeFilters, signal, replaceHistory, restoreScrollY
  } = params;

  if (isYearFilter) {
    const metrics = computeGridPaginationMetrics(effectiveTotal, basePageSize, confirmedHasVip);
    if ((effectiveTotal >= 0 && currentKnownTotal > 0 && effectiveTotal !== currentKnownTotal) || (effectiveTotal >= 0 && page > metrics.totalPages)) {
      const p1Limit = confirmedHasVip ? firstPageLimit - 1 : firstPageLimit;
      const p1Result = await fetchMovies(activeFilters, 1, p1Limit, signal, false, 0);
      if (p1Result.aborted) return true;

      setCurrentPage(1);
      updateUrl({ replace: replaceHistory });
      await updateDomWithResults(p1Result.items || [], effectiveTotal, vipData, confirmedHasVip, p1Limit, 0);
      applyRestoreScroll(restoreScrollY);
      return true;
    }

    if (effectiveTotal >= 0 && currentKnownTotal > 0 && effectiveTotal === currentKnownTotal) {
      let slotBudget = basePageSize;
      if (page === metrics.totalPages) {
        slotBudget = metrics.isOrphanPage ? basePageSize + metrics.lastPageSlots : metrics.lastPageSlots;
      }
      const currentLimit = (page === 1 && confirmedHasVip) ? slotBudget - 1 : slotBudget;
      const moviesToRender = movies.length > currentLimit ? movies.slice(0, currentLimit) : movies;

      const currentCardIds = Array.from(dom.gridContainer?.querySelectorAll<HTMLElement>('.movie-card') || [])
        .map((el) => el.dataset.movieId || "")
        .filter(Boolean);
      const isIdenticalPage = currentCardIds.length === moviesToRender.length &&
        currentCardIds.every((id, idx) => id === String(moviesToRender[idx].id));

      if (isIdenticalPage) {
        applyResolvedTotal(effectiveTotal, movies, confirmedHasVip, vipData);
        updatePageTitle(movies);
        return true;
      }
    }
  }

  if (movies.length === 0 && page > 1 && effectiveTotal > 0) {
    const metrics = computeGridPaginationMetrics(effectiveTotal, basePageSize, confirmedHasVip);
    const targetPage = Math.min(page, Math.max(1, metrics.totalPages));
    if (targetPage !== page) {
      const targetOffset = confirmedHasVip ? ((targetPage - 1) * basePageSize) - 1 : (targetPage - 1) * basePageSize;
      const targetLimit = basePageSize + 2;
      const clampedResult = await fetchMovies(activeFilters, targetPage, targetLimit, signal, false, targetOffset);
      if (clampedResult.aborted || signal.aborted) return true;

      setCurrentPage(targetPage);
      updateUrl({ replace: true });
      await updateDomWithResults(clampedResult.items || [], effectiveTotal, vipData, confirmedHasVip, targetLimit, targetOffset);
      applyRestoreScroll(restoreScrollY);
      return true;
    }
  }

  return false;
}

/**
 * Carga películas según el estado activo y las pinta en la cuadrícula principal.
 */
export async function loadAndRenderMovies(
  page = 1,
  { replaceHistory = false, forceSkeleton = false, isYearFilter = false, restoreScrollY = null, allowViewCache = false }: RenderOptions = {}
): Promise<void> {
  const signal = createAbortableRequest("movie-grid-load").signal;

  const targetFilters = getActiveFilters();
  const isWallMode = typeof document !== "undefined" && document.body?.classList
    ? document.body.classList.contains(CSS_CLASSES.ROTATION_DISABLED)
    : false;
  const targetViewKey = buildViewKey(targetFilters, page, isWallMode);

  if (
    allowViewCache &&
    !forceSkeleton &&
    !isYearFilter &&
    tryRestoreFromGridCache(targetFilters, page, targetViewKey, isWallMode, replaceHistory, restoreScrollY)
  ) {
    return;
  }

  setCurrentPage(page);
  updateUrl({ replace: replaceHistory });
  updateLandingHeroVisibility();
  updatePageTitle();

  document.body.classList.add(CSS_CLASSES.IS_FETCHING);
  dom.gridContainer?.classList.add(CSS_CLASSES.IS_FETCHING);
  dom.gridContainer?.setAttribute("aria-busy", "true");

  const skeletonTimeout = scheduleLoadingSkeletonIfNeeded(targetViewKey, forceSkeleton, isYearFilter);

  const currentKnownTotal = getTotalMovies();
  const activeFilters = getActiveFilters();
  updateHeaderPaginationState(getCurrentPage(), currentKnownTotal);
  updateTypeFilterUI(activeFilters.mediaType as "movies" | "series" | "all");

  try {
    let vipData: VipData | null = null;
    if (getActivePeopleCount(activeFilters) > 0) {
      void loadVipSlugs();
    }

    const activeVipEntries = resolveActiveVipPeople(activeFilters);
    const basePageSize = isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;
    const firstPageLimit = isWallMode ? CONFIG.WALL_MODE_DYNAMIC_PAGE_SIZE_LIMIT : CONFIG.DYNAMIC_PAGE_SIZE_LIMIT;

    const planCandidate = prepareCatalogFetchPlan(activeFilters, activeVipEntries, page, basePageSize, firstPageLimit);
    const plan = planCandidate instanceof Promise ? await planCandidate : planCandidate;
    if (signal.aborted) return;

    let { confirmedHasVip } = plan;
    const { fetchLimit, fetchOffset, groupPromise, peoplePromise } = plan;

    const hasFilters = hasActiveMeaningfulFilters() || Boolean(activeFilters.mediaType && activeFilters.mediaType !== 'all');
    // PERF-01: Solicitar el conteo en la misma RPC en página 1 o sin total conocido,
    // evitando una segunda petición idéntica (~71.9 KB JSON) y la fragmentación en Edge Cache.
    const shouldRequestCount =
      hasFilters ||
      page === 1 ||
      currentKnownTotal <= 0 ||
      (isYearFilter && page > 1);

    const catalogPromise = fetchMovies(activeFilters, page, fetchLimit, signal, shouldRequestCount, fetchOffset);
    const [groupResult, peopleData, catalogResult] = await Promise.all([groupPromise, peoplePromise, catalogPromise]);

    let unprunedPageMovies: MappedMovie[] | null = null;

    if (groupResult && page === 1) {
      vipData = { type: groupResult.type, code: groupResult.code, thumbhash_st: groupResult.thumbhash_st };
    } else if (peopleData && page === 1) {
      const resolvedVips = syncAndResolveAllVips(peopleData, activeVipEntries);
      if (resolvedVips) {
        confirmedHasVip = true;
        vipData = resolvedVips.length === 2
          ? { type: "dual-person", data: [resolvedVips[0], resolvedVips[1]], filterKeys: [activeVipEntries[0].filterKey, activeVipEntries[1].filterKey] }
          : { type: "person", data: resolvedVips[0] };

        if (catalogResult.items && catalogResult.items.length > firstPageLimit - 1) {
          unprunedPageMovies = catalogResult.items;
          catalogResult.items = catalogResult.items.slice(0, firstPageLimit - 1);
        }
        appEvents.emit("updateSidebarUI");
      } else if (activeVipEntries.length === 1 && !peopleData[0] && (!catalogResult.items || catalogResult.items.length === 0)) {
        setFilter(activeVipEntries[0].filterKey, null);
        updatePageTitle();
        appEvents.emit("updateSidebarUI");
      }
    }

    let result = catalogResult;
    if (skeletonTimeout) clearTimeout(skeletonTimeout);

    if (result.aborted) {
      if (signal.aborted) return;
      const retryResult = await fetchMovies(activeFilters, page, fetchLimit, signal, shouldRequestCount, fetchOffset);
      if (retryResult.aborted || signal.aborted) return;
      result = retryResult;
    }

    const { items: movies, total: returnedTotal } = result;
    let effectiveTotal = returnedTotal >= 0
      ? returnedTotal
      : (page === 1 && movies.length < fetchLimit ? movies.length : -1);

    if (effectiveTotal < 0 && currentKnownTotal > 0 && !isYearFilter && page > 1) {
      effectiveTotal = currentKnownTotal;
    }

    if (
      await tryHandleYearOrOutOfRangePage({
        isYearFilter,
        movies,
        effectiveTotal,
        currentKnownTotal,
        page,
        basePageSize,
        firstPageLimit,
        confirmedHasVip,
        vipData,
        activeFilters,
        signal,
        replaceHistory,
        restoreScrollY,
      })
    ) {
      return;
    }

    if (vipData && (vipData.type === "collection" || vipData.type === "studio")) {
      vipData.total = effectiveTotal;
    }

    if (restoreScrollY === null && typeof window !== "undefined" && window.scrollY > 0) {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
    const skipCascade = restoreScrollY !== null && restoreScrollY > 120;
    await updateDomWithResults(movies, effectiveTotal, vipData, confirmedHasVip, fetchLimit, fetchOffset, skipCascade);
    syncActivePersonCollaborators(getActiveFilters(), unprunedPageMovies || movies, effectiveTotal, page);
    if (restoreScrollY !== null) {
      applyRestoreScroll(restoreScrollY);
    }

    if (effectiveTotal < 0 && !signal.aborted) {
      fetchMovies(activeFilters, page, 1, signal, true, fetchOffset)
        .then((countResult) => {
          if (!signal.aborted && countResult.total >= 0) {
            applyResolvedTotal(countResult.total, movies, confirmedHasVip, vipData);
          }
        })
        .catch((countError: unknown) => {
          if (!isAbortError(countError, signal) && import.meta.env.DEV) {
            console.error("Error en camino secundario de conteo:", countError);
          }
        });
    }
  } catch (error: unknown) {
    if (isAbortError(error, signal)) return;

    const msg = getFriendlyErrorMessage(error);
    if (msg) showToast(msg, "error");
    renderErrorState(dom.gridContainer, dom.paginationContainer, msg || "Error desconocido");
    if (msg) throw new Error(msg);
  } finally {
    if (skeletonTimeout) clearTimeout(skeletonTimeout);
    if (!signal.aborted) {
      document.body.classList.remove(CSS_CLASSES.IS_FETCHING);
      dom.gridContainer?.classList.remove(CSS_CLASSES.IS_FETCHING);
      dom.gridContainer?.setAttribute("aria-busy", "false");
    }
  }
}

/**
 * Actualiza el total de películas, paginación, metadatos y tarjetas VIP
 * de forma atómica sin reconstruir el DOM de la cuadrícula (cero flicker).
 */
function applyResolvedTotal(
  exactTotal: number,
  movies: MappedMovie[],
  hasVip: boolean,
  vipData: VipData | null,
  preMeasuredScrollY?: number
): void {
  setTotalMovies(exactTotal);
  updateTotalResultsUI(exactTotal, preMeasuredScrollY);
  scheduleInitialSeo(movies, exactTotal);

  if (vipData && (vipData.type === "collection" || vipData.type === "studio")) {
    vipData.total = exactTotal;
  }
  if (lastRenderedViewMeta) {
    lastRenderedViewMeta.totalMovies = exactTotal;
  }

  const currentPage = getCurrentPage();
  const isWallMode = typeof document !== "undefined" && document.body?.classList
    ? document.body.classList.contains(CSS_CLASSES.ROTATION_DISABLED)
    : false;
  const baseLimit = isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;

  const { totalPages, logicalGridTotalItems } = computeGridPaginationMetrics(exactTotal, baseLimit, hasVip);

  if (totalPages > 1) {
    renderPagination(dom.paginationContainer, logicalGridTotalItems, currentPage);
  } else {
    if (dom.paginationContainer) dom.paginationContainer.textContent = "";
  }
  updateHeaderPaginationState(currentPage, logicalGridTotalItems);
}

/**
 * Pone las películas en pantalla, gestiona orfandad de páginas y actualiza metadatos SEO.
 */
async function updateDomWithResults(
  movies: MappedMovie[],
  totalMovies: number,
  vipData: VipData | null = null,
  hasVip = false,
  fetchLimit: number = CONFIG.ITEMS_PER_PAGE,
  fetchOffset: number = 0,
  skipCascade = false
): Promise<void> {
  const currentPage = getCurrentPage();
  const activeFilters = getActiveFilters();
  const isWallMode = document.body.classList.contains(CSS_CLASSES.ROTATION_DISABLED);
  const baseLimit = isWallMode ? CONFIG.WALL_MODE_ITEMS_PER_PAGE : CONFIG.ITEMS_PER_PAGE;
  const firstPageLimit = isWallMode ? CONFIG.WALL_MODE_DYNAMIC_PAGE_SIZE_LIMIT : CONFIG.DYNAMIC_PAGE_SIZE_LIMIT;
  const currentViewKey = buildViewKey(activeFilters, currentPage, isWallMode);
  const preMutationScrollY = typeof window !== "undefined" ? window.scrollY : 0;

  captureOutgoingViewSnapshot(currentViewKey);
  updatePageTitle(movies);

  if (movies.length === 0) {
    lastRenderedViewMeta = null;
    setTotalMovies(0);
    updateTotalResultsUI(0, preMutationScrollY);
    scheduleInitialSeo([], 0);
    renderNoResults(dom.gridContainer, dom.paginationContainer, activeFilters);
    updateHeaderPaginationState(1, 0);
    return;
  }

  // Presupuesto de slots de la página actual
  let slotBudget: number = baseLimit;
  if (totalMovies > 0) {
    const metrics = computeGridPaginationMetrics(totalMovies, baseLimit, hasVip);
    if (currentPage === metrics.totalPages) {
      slotBudget = metrics.isOrphanPage ? baseLimit + metrics.lastPageSlots : metrics.lastPageSlots;
    }
  } else if (currentPage === 1) {
    const returnedItemsCount = hasVip ? movies.length + 1 : movies.length;
    slotBudget = returnedItemsCount < firstPageLimit ? returnedItemsCount : baseLimit;
  }

  // Convertimos el presupuesto de slots en número de películas a renderizar
  const currentLimit = (currentPage === 1 && hasVip) ? slotBudget - 1 : slotBudget;
  const moviesToRender = movies.length > currentLimit ? movies.slice(0, currentLimit) : movies;

  await renderMovieGrid(dom.gridContainer, moviesToRender, vipData, skipCascade);

  const isCleanHome = currentPage === 1 &&
    !hasActiveMeaningfulFilters() &&
    (!activeFilters.mediaType || activeFilters.mediaType === "all");

  lastRenderedViewMeta = {
    viewKey: currentViewKey,
    isWallMode,
    isMyList: Boolean(activeFilters.myList),
    page: currentPage,
    fetchLimit,
    fetchOffset,
    movies: moviesToRender,
    rawMovies: movies,
    totalMovies,
    vipData,
    hasVip,
    userDataVersion,
    isCleanHome,
  };

  if (totalMovies >= 0) {
    applyResolvedTotal(totalMovies, movies, hasVip, vipData, preMutationScrollY);
  } else {
    // Si el total aún no se conoce, mantenemos estado provisional seguro sin romper la interfaz
    setTotalMovies(-1);
    updateTotalResultsUI(-1, preMutationScrollY);
    scheduleInitialSeo(movies, movies.length);
    if (dom.paginationContainer) dom.paginationContainer.textContent = "";
    if (dom.headerPrevBtn) dom.headerPrevBtn.disabled = currentPage <= 1;
    if (dom.headerNextBtn) dom.headerNextBtn.disabled = movies.length < (currentPage === 1 && hasVip ? firstPageLimit - 1 : baseLimit);
  }

  if (isCleanHome && movies.length > 0) {
    runFlipOnboarding(dom.gridContainer);
  }
}
