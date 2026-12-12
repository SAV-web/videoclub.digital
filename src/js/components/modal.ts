/// <reference types="vite/client" />

// =================================================================
//          COMPONENTE: Quick View (Modal & Bottom Sheet)
// =================================================================
//  FICHERO: src/js/components/modal.ts
//  RESPONSABILIDAD: Orquestación del modal, ciclo de vida y API pública.
// =================================================================

import "../../css/components/modal.css";
import {
  openAccessibleModal,
  closeAccessibleModal,
  areInteractionsLocked,
  pushModalHistoryState,
  popModalHistoryState,
} from "../ui.js";
import { unflipAllCards, adjustQuickViewNoteHeight } from "./card/index.js";
import { mapMoviePayload } from "../utils.js";
import { CSS_CLASSES } from "../constants.js";
import type { Movie, MappedMovie, MovieCardElement } from "../types.js";

import { populateModalContent, type ExtendedMovie, type MovieContentElement } from "./modal/renderer.js";
import { navigateToSibling, updateNavButtons, prefetchAdjacentModalImages } from "./modal/navigation.js";
import { bindModalEvents, type ModalEventListeners } from "./modal/events.js";

export type { ExtendedMovie };

interface ModalDom {
  overlay: HTMLElement | null;
  modal: HTMLElement | null;
  content: MovieContentElement | null;
  template: DocumentFragment | undefined;
  prevBtn: HTMLButtonElement | null;
  nextBtn: HTMLButtonElement | null;
}

// --- Referencias DOM (Caché con Lazy Getter para máxima eficiencia) ---
let cachedModalDom: ModalDom | null = null;
const getDom = (): ModalDom => {
  if (cachedModalDom?.modal && cachedModalDom?.content) return cachedModalDom;
  const templateEl = document.getElementById("quick-view-template") as HTMLTemplateElement | null;
  return (cachedModalDom = {
    overlay: document.getElementById("quick-view-overlay"),
    modal: document.getElementById("quick-view-modal"),
    content: document.getElementById("quick-view-content") as MovieContentElement | null,
    template: templateEl?.content,
    prevBtn: document.getElementById("modal-prev-btn") as HTMLButtonElement | null,
    nextBtn: document.getElementById("modal-next-btn") as HTMLButtonElement | null,
  });
};

/**
 * Resetea las transformaciones CSS aplicadas por gestos táctiles.
 */
const resetModalTransform = (): void => {
  const { modal } = getDom();
  if (!modal) return;
  const previousTransform = modal.style.transform;
  modal.style.transform = "";
  modal.style.translate = "";
  modal.style.scale = "";
  modal.style.opacity = "";

  if (
    previousTransform &&
    modal.classList.contains("is-visible") &&
    !isClosingModalInProgress &&
    !prefersReducedMotion() &&
    typeof modal.animate === "function"
  ) {
    const isPortraitSheet = typeof window !== "undefined" && window.innerWidth <= 768 && !(window.innerWidth > window.innerHeight && window.innerHeight <= 600);
    if (isPortraitSheet) {
      const snapAnim = modal.animate(
        [{ transform: previousTransform }, { transform: "translate(-50%, 0px)" }],
        { duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)" }
      );
      activeModalAnimation = snapAnim;
      snapAnim.finished.catch(() => {}).finally(() => {
        if (activeModalAnimation === snapAnim) activeModalAnimation = null;
      });
    }
  }
};

// Estado para la transición Hero FLIP (Card -> Modal) mediante Web Animations API
let activeHeroCard: HTMLElement | null = null;
let activeModalAnimation: Animation | null = null;
const MODAL_OPEN_FLIP_MS = 230;
const MODAL_CLOSE_FLIP_MS = 180;

let modalLifecycleGen = 0;
let modalAnimationFrames: Array<number> = [];
let isOutsideClickRegistered = false;
let outsideClickTimer: ReturnType<typeof setTimeout> | null = null;

const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const cancelPendingModalAnimation = (modalEl?: HTMLElement | null): void => {
  if (activeModalAnimation) {
    try {
      activeModalAnimation.cancel();
    } catch { }
    activeModalAnimation = null;
  }
  const targetModal = modalEl || cachedModalDom?.modal || (typeof document !== "undefined" ? document.getElementById("quick-view-modal") : null);
  if (targetModal && typeof targetModal.getAnimations === "function") {
    targetModal.getAnimations().forEach((anim) => {
      try {
        anim.cancel();
      } catch { }
    });
  }
};

const clearPendingModalRAFs = (): void => {
  modalAnimationFrames.forEach(raf => cancelAnimationFrame(raf));
  modalAnimationFrames = [];
};

const removeOutsideClickListener = (): void => {
  if (outsideClickTimer !== null) {
    clearTimeout(outsideClickTimer);
    outsideClickTimer = null;
  }
  document.removeEventListener("click", handleOutsideClick);
  isOutsideClickRegistered = false;
};

const ensureOutsideClickListener = (): void => {
  if (isOutsideClickRegistered || outsideClickTimer !== null) return;
  const gen = modalLifecycleGen;
  outsideClickTimer = setTimeout(() => {
    outsideClickTimer = null;
    if (gen !== modalLifecycleGen) return;
    if (!isClosingModalInProgress && isModalOpen() && !isOutsideClickRegistered) {
      isOutsideClickRegistered = true;
      document.addEventListener("click", handleOutsideClick);
    }
  }, 260);
};

const scheduleModalRAF = (fn: () => void): number => {
  const gen = modalLifecycleGen;
  const rafId = requestAnimationFrame(() => {
    modalAnimationFrames = modalAnimationFrames.filter(id => id !== rafId);
    if (gen !== modalLifecycleGen) return;
    fn();
  });
  modalAnimationFrames.push(rafId);
  return rafId;
};

/**
 * Cierra el modal si se hace clic fuera del contenido.
 */
function handleOutsideClick(event: MouseEvent): void {
  if (areInteractionsLocked()) return;
  const { modal } = getDom();
  if (!modal) return;

  const target = event.target as HTMLElement;
  // No cerramos si se hace click en una card del grid para permitir navegación directa.
  const isClickInsideCard = target.closest(".movie-card");

  if (modal.classList.contains("is-visible") && !modal.contains(target) && !isClickInsideCard) {
    closeModal();
  }
}

/**
 * Enlaza navegación de tarjetas adyacentes delegando en el submódulo de navegación.
 */
function handleNavigateToSibling(direction: number): void {
  const { content, modal } = getDom();
  navigateToSibling(direction, {
    content,
    modal,
    openModal: (card, cards) => openModal(card, cards)
  });
}

/**
 * Puebla el contenido del modal delegando en el submódulo de renderizado.
 */
function populateModal(cardElement: MovieCardElement, contextCards: HTMLElement[] | null = null): void {
  const { template, content, modal } = getDom();
  if (!template || !content || !modal) return;

  populateModalContent({
    cardElement,
    contextCards,
    template,
    content,
    modal,
    scheduleModalRAF,
    getLifecycleGen: () => modalLifecycleGen,
    updateNavButtons: (id, cards) => {
      const { prevBtn, nextBtn } = getDom();
      updateNavButtons(id, cards, { prevBtn, nextBtn });
    }
  });
}

// =================================================================
//          API PÚBLICA Y GESTIÓN DE CICLO DE VIDA
// =================================================================

let isClosingModalInProgress = false;

/**
 * Comprueba si la modal está actualmente visible y no está en proceso de cierre.
 */
export function isModalOpen(): boolean {
  const { modal } = getDom();
  return Boolean(modal && modal.classList.contains("is-visible") && !isClosingModalInProgress);
}

/**
 * Cierra el modal con animación y limpieza.
 */
export function closeModal(options?: { fromPopstate?: boolean; suppressHistoryBack?: boolean; skipHistory?: boolean } | Event): void {
  if (isClosingModalInProgress) return;

  const { modal, overlay } = getDom();
  if (!modal || !overlay || !modal.classList.contains("is-visible")) return;

  isClosingModalInProgress = true;
  cancelPendingModalAnimation(modal);

  const opts = (options && !(options instanceof Event)) ? options : {};
  // Si se cierra manualmente (botón, click fuera, ESC o swipe) y se había creado entrada de historial en móvil, hacer back
  popModalHistoryState(options);

  const canAnimate = !opts.fromPopstate && !opts.skipHistory && !prefersReducedMotion() && typeof modal.animate === "function";
  const isDesktop = typeof window !== "undefined" && window.innerWidth > 768;
  const hasHeroCard = Boolean(activeHeroCard && typeof document !== "undefined" && typeof document.body?.contains === "function" && document.body.contains(activeHeroCard));

  // Lectura geométrica FLIP previa a ocultar el modal (evita Forced Reflow tras mutar DOM)
  let cardRect: DOMRect | null = null;
  let modalRect: DOMRect | null = null;
  if (canAnimate && isDesktop && hasHeroCard && activeHeroCard) {
    cardRect = activeHeroCard.getBoundingClientRect();
    modalRect = modal.getBoundingClientRect();
  }

  // Liberar el fondo e overlay de inmediato para percepción instantánea al pulsar ESC / cerrar
  overlay.classList.remove("is-visible");
  document.body.classList.remove(CSS_CLASSES.MODAL_OPEN);
  removeOutsideClickListener();
  clearPendingModalRAFs();

  const finalizeClose = (): void => {
    isClosingModalInProgress = false;
    activeHeroCard = null;
    modal.style.pointerEvents = "";
    modal.style.viewTransitionName = "";
    modal.classList.remove("is-visible");
    modal.classList.remove("hide-arrows");
    modal.querySelectorAll<HTMLElement>(".quick-view-media.poster-compact").forEach(cf => {
      cf.classList.remove("poster-compact");
    });
    // Ocultar el nodo accesible ANTES de cancelar animaciones con fill: "forwards" evita flashes de 1 frame
    closeAccessibleModal(modal, overlay);
    cancelPendingModalAnimation(modal);
    resetModalTransform();
  };

  if (!canAnimate) {
    finalizeClose();
    return;
  }

  modal.style.pointerEvents = "none";
  const keyframes: Keyframe[] = (cardRect && modalRect && modalRect.width > 0 && modalRect.height > 0)
    ? (() => {
        const dx = (cardRect.left + cardRect.width / 2) - (modalRect.left + modalRect.width / 2);
        const dy = (cardRect.top + cardRect.height / 2) - (modalRect.top + modalRect.height / 2);
        const sx = Math.max(0.28, cardRect.width / modalRect.width);
        const sy = Math.max(0.28, cardRect.height / modalRect.height);
        return [
          { translate: "0px 0px", scale: "1 1", opacity: 1 },
          { translate: `${dx}px ${dy}px`, scale: `${sx} ${sy}`, opacity: 0 }
        ];
      })()
    : [
        { translate: "0px 0px", opacity: 1 },
        { translate: isDesktop ? "0px 10px" : "0px 140px", opacity: 0 }
      ];

  const closeGen = modalLifecycleGen;
  const anim = modal.animate(keyframes, {
    duration: MODAL_CLOSE_FLIP_MS,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    fill: "forwards"
  });
  activeModalAnimation = anim;
  anim.finished.catch(() => {}).finally(() => {
    if (closeGen !== modalLifecycleGen) return;
    if (isClosingModalInProgress && activeModalAnimation === anim) {
      finalizeClose();
    } else if (activeModalAnimation === anim) {
      activeModalAnimation = null;
    }
  });
}

/**
 * Abre el modal directamente a partir de un objeto de película (MappedMovie o Movie).
 * Útil para la apertura automática desde URLs ?movie={id}.
 */
export function openModalForMovie(movie: MappedMovie | Movie): void {
  if ((movie as unknown as { isPerson?: boolean })?.isPerson) {
    const person = movie as unknown as { biography?: string | null };
    if (!person.biography || !person.biography.trim()) return;
  }
  const dummyCard = document.createElement("div") as MovieCardElement;
  dummyCard.className = "movie-card";
  dummyCard.movieData = "posterUrl" in movie ? movie : mapMoviePayload(movie);
  openModal(dummyCard);
}

/**
 * Abre el modal para una tarjeta específica.
 */
export function openModal(cardElement: MovieCardElement, contextCards: HTMLElement[] | null = null): void {
  if (!cardElement) return;

  if (!isQuickViewInitialized) {
    initQuickView();
  }

  const isPerson = cardElement.classList.contains('person-card') || Boolean((cardElement.movieData as { isPerson?: boolean } | undefined)?.isPerson);
  if (isPerson) {
    const personData = cardElement.movieData as { biography?: string | null } | undefined;
    if (!personData?.biography || !personData.biography.trim()) return;
  }

  const { modal, overlay, content } = getDom();
  if (!modal || !overlay) return;

  // Resetear el scroll ANTES de mutar clases o nodos aprovecha el layout limpio sin Forced Reflow.
  if (content) content.scrollTop = 0;

  modal.classList.remove("modal-is-loading");
  cancelPendingModalAnimation(modal);
  clearPendingModalRAFs();
  const wasClosing = isClosingModalInProgress;
  isClosingModalInProgress = false;
  modal.style.pointerEvents = "";
  modal.style.transform = "";
  modal.style.translate = "";
  modal.style.scale = "";
  modal.style.opacity = "";

  // Si estaba en medio de una animación de cierre (isClosingModalInProgress), NO cuenta como abierta:
  // hay que restaurar overlay, modal-open, focus trap, historia y animación de apertura completa.
  const isAlreadyOpen = modal.classList.contains("is-visible") && !wasClosing;

  // Si la modal ya está abierta (navegación prev/next/swipe), actualizar síncronamente
  if (isAlreadyOpen) {
    unflipAllCards();
    populateModal(cardElement, contextCards);
    if (content) {
      scheduleModalRAF(() => adjustQuickViewNoteHeight(content));
    }
    ensureOutsideClickListener();
    prefetchAdjacentModalImages(cardElement, contextCards);
    return;
  }

  removeOutsideClickListener();

  // Integración con el botón "Atrás" del navegador en móvil: crear entrada en el historial
  pushModalHistoryState();

  // Apertura inicial (Transición Hero desde la tarjeta del Grid)
  // Excluir el header de la View Transition para que el overlay se oscurezca sobre él suavemente
  const hasHeroCard = Boolean(cardElement && typeof document !== "undefined" && typeof document.body?.contains === "function" && document.body.contains(cardElement));
  activeHeroCard = hasHeroCard ? cardElement : null;

  const isDesktop = typeof window !== "undefined" && window.innerWidth > 768;
  const canAnimate = !prefersReducedMotion() && typeof modal.animate === "function";
  const cardRect = (canAnimate && isDesktop && hasHeroCard) ? cardElement.getBoundingClientRect() : null;

  unflipAllCards();
  populateModal(cardElement, contextCards);

  document.body.classList.add(CSS_CLASSES.MODAL_OPEN);
  modal.classList.add("is-visible");
  overlay.classList.add("is-visible");
  openAccessibleModal(modal, overlay, false);

  if (canAnimate) {
    let keyframes: Keyframe[] | null = null;
    if (cardRect) {
      const modalRect = modal.getBoundingClientRect();
      if (modalRect.width > 0 && modalRect.height > 0) {
        const dx = (cardRect.left + cardRect.width / 2) - (modalRect.left + modalRect.width / 2);
        const dy = (cardRect.top + cardRect.height / 2) - (modalRect.top + modalRect.height / 2);
        const sx = Math.max(0.28, cardRect.width / modalRect.width);
        const sy = Math.max(0.28, cardRect.height / modalRect.height);
        keyframes = [
          { translate: `${dx}px ${dy}px`, scale: `${sx} ${sy}`, opacity: 0.35 },
          { translate: "0px 0px", scale: "1 1", opacity: 1 }
        ];
      }
    } else if (!isDesktop) {
      keyframes = [
        { translate: "0px 44px", opacity: 0 },
        { translate: "0px 0px", opacity: 1 }
      ];
    } else {
      keyframes = [
        { scale: "0.94", opacity: 0 },
        { scale: "1", opacity: 1 }
      ];
    }

    if (keyframes) {
      const anim = modal.animate(keyframes, {
        duration: MODAL_OPEN_FLIP_MS,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)"
      });
      activeModalAnimation = anim;
      anim.finished.catch(() => {}).finally(() => {
        if (activeModalAnimation === anim) activeModalAnimation = null;
      });
    }
  }

  if (content) {
    scheduleModalRAF(() => adjustQuickViewNoteHeight(content));
  }
  ensureOutsideClickListener();
  prefetchAdjacentModalImages(cardElement, contextCards);
}

let isQuickViewInitialized = false;
let modalEventListeners: ModalEventListeners | null = null;

export function disposeModalEvents(): void {
  modalLifecycleGen++;
  cancelPendingModalAnimation();
  isClosingModalInProgress = false;

  try {
    closeModal({ suppressHistoryBack: true, skipHistory: true, fromPopstate: true });
  } catch (e) { }

  const { modal } = getDom();
  if (modal) modal.style.viewTransitionName = "";
  if (activeHeroCard) activeHeroCard.style.viewTransitionName = "";
  activeHeroCard = null;

  clearPendingModalRAFs();
  removeOutsideClickListener();

  if (modalEventListeners) {
    modalEventListeners.unbind();
    modalEventListeners = null;
  }

  cachedModalDom = null;
  isQuickViewInitialized = false;
}

export function initQuickView(): void {
  if (isQuickViewInitialized) return;
  const { modal } = getDom();
  if (!modal) return;

  isQuickViewInitialized = true;

  modalEventListeners = bindModalEvents({
    getDom,
    navigateToSibling: handleNavigateToSibling,
    closeModal: (opts) => closeModal(opts),
    resetModalTransform
  });
}
