// =================================================================
//    ACCESIBILIDAD, HISTORIAL Y GESTOS DE MODALES
//          (src/js/modalA11yAndHistory.ts)
// =================================================================
// Focus trap WCAG 2.1 AA, restauración de foco, coordinación de
// history.pushState/back en móvil y gesto swipe-down para Bottom Sheets.
// =================================================================

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([type="hidden"]):not([disabled]), select:not([disabled]), [tabindex]:not([tabindex^="-"])';

let focusTrapListener: ((e: KeyboardEvent) => void) | null = null;
let lastFocusedElement: HTMLElement | null = null;

function isVisible(el: HTMLElement): boolean {
  if (el.checkVisibility) return el.checkVisibility();
  return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

function handleTrap(e: KeyboardEvent): void {
  if (e.key !== "Tab") return;

  const currentTarget = e.currentTarget as HTMLElement;
  const focusables = Array.from(currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisible);
  if (focusables.length === 0) {
    e.preventDefault();
    return;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];

  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

export function openAccessibleModal(
  modal: HTMLElement | null,
  overlay: HTMLElement | null,
  focusContent = true
): void {
  if (!modal) return;

  if (!modal.hasAttribute("role")) modal.setAttribute("role", "dialog");
  if (!modal.hasAttribute("aria-modal")) modal.setAttribute("aria-modal", "true");

  lastFocusedElement = document.activeElement as HTMLElement | null;
  modal.hidden = false;
  if (overlay) overlay.hidden = false;

  const applyFocus = () => {
    if (modal.hidden) return;
    modal.focus({ preventScroll: true });

    if (focusContent) {
      const isTouchOrMobile =
        window.matchMedia("(max-width: 768px)").matches ||
        window.matchMedia("(pointer: coarse)").matches;
      if (!isTouchOrMobile) {
        const firstInput = modal.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        if (firstInput) firstInput.focus({ preventScroll: true });
      }
    }
  };

  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(applyFocus);
  } else {
    applyFocus();
  }

  if (focusTrapListener) modal.removeEventListener("keydown", focusTrapListener as EventListener);
  focusTrapListener = handleTrap;
  modal.addEventListener("keydown", focusTrapListener as EventListener);
}

export function closeAccessibleModal(modal: HTMLElement | null, overlay: HTMLElement | null): void {
  if (!modal) return;

  modal.hidden = true;
  modal.style.viewTransitionName = "";
  if (overlay) overlay.hidden = true;

  if (focusTrapListener) {
    modal.removeEventListener("keydown", focusTrapListener as EventListener);
    focusTrapListener = null;
  }

  const targetToRestore = lastFocusedElement;
  lastFocusedElement = null;
  if (targetToRestore) {
    const restoreFocus = () => {
      if (!modal.hidden || !targetToRestore.isConnected) return;
      if (isVisible(targetToRestore)) {
        targetToRestore.focus({ preventScroll: true });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(restoreFocus);
    } else {
      restoreFocus();
    }
  }
}

export function isMobileHistoryContext(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return (
    window.matchMedia("(max-width: 768px)").matches ||
    window.matchMedia("(pointer: coarse)").matches
  );
}

let pendingModalHistoryBacks = 0;
let lastModalHistoryBackAt = 0;

export function pushModalHistoryState(): void {
  if (
    isMobileHistoryContext() &&
    typeof window !== "undefined" &&
    window.history &&
    !window.history.state?.modalOpen
  ) {
    window.history.pushState({ ...window.history.state, modalOpen: true }, "", window.location.href);
  }
}

export function consumePendingModalHistoryBack(): boolean {
  if (pendingModalHistoryBacks <= 0 || typeof window === "undefined") return false;
  if (Date.now() - lastModalHistoryBackAt > 1000) {
    pendingModalHistoryBacks = 0;
    return false;
  }
  if (!window.history.state?.modalOpen) {
    pendingModalHistoryBacks--;
    return true;
  }
  return false;
}

export function popModalHistoryState(
  options?: { fromPopstate?: boolean; suppressHistoryBack?: boolean; skipHistory?: boolean } | Event
): void {
  const isPopstate = Boolean(options && typeof options === "object" && "fromPopstate" in options && options.fromPopstate);
  const suppressHistoryBack = Boolean(
    options &&
      typeof options === "object" &&
      (("suppressHistoryBack" in options && options.suppressHistoryBack) ||
        ("skipHistory" in options && options.skipHistory))
  );

  if (!isPopstate && !suppressHistoryBack && typeof window !== "undefined" && window.history?.state?.modalOpen) {
    pendingModalHistoryBacks++;
    lastModalHistoryBackAt = Date.now();
    window.history.back();
  }
}

/**
 * Conecta el gesto táctil de arrastre hacia abajo (Swipe down to dismiss) en modales con formato Bottom Sheet en móvil (<= 768px).
 * Devuelve una función de limpieza para remover los event listeners.
 */
export function bindBottomSheetSwipeToDismiss(
  modalEl: HTMLElement,
  scrollContainer: HTMLElement,
  onClose: () => void
): () => void {
  let startY = 0;
  let startX = 0;
  let isDragging = false;
  let startTime = 0;
  let currentY = 0;

  const onTouchStart = (e: TouchEvent) => {
    if (window.innerWidth > 768) return;
    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
    isDragging = false;
    startTime = Date.now();
    modalEl.classList.remove("is-dragging");
  };

  const onTouchMove = (e: TouchEvent) => {
    if (window.innerWidth > 768) return;
    const clientY = e.touches[0].clientY;
    const clientX = e.touches[0].clientX;
    const deltaY = clientY - startY;
    const deltaX = clientX - startX;

    if (!isDragging) {
      if (Math.abs(deltaY) < 5 && Math.abs(deltaX) < 5) return;
      if (Math.abs(deltaY) > Math.abs(deltaX) && deltaY > 0 && scrollContainer.scrollTop <= 5) {
        isDragging = true;
        modalEl.classList.add("is-dragging");
      }
    }

    if (isDragging) {
      if (e.cancelable) e.preventDefault();
      currentY = Math.max(0, deltaY);
      modalEl.style.transform = `translate(-50%, ${currentY}px)`;
    }
  };

  const endDrag = () => {
    if (!isDragging) return;
    modalEl.classList.remove("is-dragging");
    const duration = Date.now() - startTime;
    const velocityY = currentY / (duration || 1);

    if (currentY > 100 || velocityY > 0.5) {
      onClose();
    } else {
      modalEl.style.transform = "";
    }
    isDragging = false;
    currentY = 0;
  };

  modalEl.addEventListener("touchstart", onTouchStart, { passive: true });
  modalEl.addEventListener("touchmove", onTouchMove, { passive: false });
  modalEl.addEventListener("touchend", endDrag, { passive: true });
  modalEl.addEventListener("touchcancel", endDrag, { passive: true });

  return () => {
    modalEl.removeEventListener("touchstart", onTouchStart);
    modalEl.removeEventListener("touchmove", onTouchMove);
    modalEl.removeEventListener("touchend", endDrag);
    modalEl.removeEventListener("touchcancel", endDrag);
  };
}
