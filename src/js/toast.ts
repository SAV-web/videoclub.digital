// =================================================================
//          SISTEMA DE NOTIFICACIONES (src/js/toast.ts)
// =================================================================
// Gestión de toasts accesibles (role="alert" / "status") con debounce
// y avisos de limpieza de filtros incompatibles al cambiar de persona.
// =================================================================

import { DEFAULTS, SELECTORS } from "./constants.js";
import { createElement } from "./utils.js";
import type { ActiveFilters } from "./types.js";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

let lastToastMessage = "";
let lastToastTime = 0;
let toastFallbackTimer: ReturnType<typeof setTimeout> | null = null;

function getToastContainer(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const selector = SELECTORS.TOAST_CONTAINER;
  return selector.startsWith("#")
    ? document.getElementById(selector.slice(1))
    : document.querySelector<HTMLElement>(selector);
}

export function clearToast(): void {
  if (toastFallbackTimer) {
    clearTimeout(toastFallbackTimer);
    toastFallbackTimer = null;
  }
  const toastContainer = getToastContainer();
  if (toastContainer) {
    toastContainer.replaceChildren();
  }
  lastToastMessage = "";
  lastToastTime = 0;
}

export function showToast(
  message: string,
  type: "error" | "info" | "success" = "error",
  action?: ToastAction
): void {
  const toastContainer = getToastContainer();
  if (!toastContainer) return;

  // Evitar repetición del mismo mensaje en corto tiempo
  const now = Date.now();
  const isSameMessage = message === lastToastMessage;
  const isRecent = (now - lastToastTime) < 2000;

  if (isSameMessage && isRecent && !action) return;

  lastToastMessage = message;
  lastToastTime = now;

  if (toastFallbackTimer) clearTimeout(toastFallbackTimer);

  toastContainer.replaceChildren();

  const isError = type === "error";

  const toastElement = createElement("div", {
    className: `toast toast--${type}${action ? " toast--with-action" : ""}`,
    attributes: {
      role: isError ? "alert" : "status",
      "aria-live": isError ? "assertive" : "polite"
    }
  });

  const textSpan = createElement("span", {
    className: "toast-text",
    textContent: message
  });
  toastElement.appendChild(textSpan);

  if (action) {
    const actionBtn = createElement("button", {
      type: "button",
      className: "toast-action-btn",
      textContent: action.label
    });
    actionBtn.addEventListener("click", (e: MouseEvent) => {
      e.stopPropagation();
      action.onClick();
      toastElement.remove();
      if (toastFallbackTimer) clearTimeout(toastFallbackTimer);
    });
    toastElement.appendChild(actionBtn);
  }

  if (!action) {
    toastElement.addEventListener("animationend", (e: AnimationEvent) => {
      if (e.animationName.includes("out")) {
        toastElement.remove();
      }
    });

    toastFallbackTimer = setTimeout(() => {
      if (toastElement.isConnected) toastElement.remove();
    }, 8000);

    toastElement.addEventListener("click", () => {
      toastElement.remove();
      if (toastFallbackTimer) clearTimeout(toastFallbackTimer);
    });
  }

  toastContainer.appendChild(toastElement);
}

/**
 * Notifica al usuario de los filtros incompatibles que se han eliminado al seleccionar un director o actor.
 */
export function notifyRemovedPersonIncompatibleFilters(previousFilters: ActiveFilters): void {
  const removed: string[] = [];
  if (previousFilters.genre || (previousFilters.excludedGenres && previousFilters.excludedGenres.length > 0)) {
    removed.push("género");
  }
  if (previousFilters.country || (previousFilters.excludedCountries && previousFilters.excludedCountries.length > 0)) {
    removed.push("país");
  }
  if (previousFilters.studio) {
    removed.push("estudio");
  }
  if (previousFilters.selection) {
    removed.push("selección");
  }
  if (previousFilters.year && previousFilters.year !== "") {
    removed.push("año");
  }
  if (previousFilters.mediaType && previousFilters.mediaType !== DEFAULTS.MEDIA_TYPE) {
    removed.push("tipo");
  }

  if (removed.length === 0) return;

  let message = "";
  if (removed.length === 1) {
    message = `Eliminado filtro de ${removed[0]}.`;
  } else {
    const last = removed[removed.length - 1];
    const rest = removed.slice(0, -1).join(", ");
    message = `Eliminados filtros de ${rest} y ${last}.`;
  }

  showToast(message, "info");
}
