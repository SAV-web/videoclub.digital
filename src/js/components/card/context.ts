import { CSS_CLASSES } from "../../constants.js";
import type { MovieCardElement } from "../../types.js";

// --- Registro de precarga de imágenes ---
// Array y Set exportados directamente: solo se mutan (push/shift/
// add/delete/clear), nunca se reasignan por completo, así que no 
// necesitan funciones de acceso.
export const preloadedLinkElements: HTMLLinkElement[] = [];
export const prefetchedUrls = new Set<string>();

// --- Observer de lazy loading compartido ---
// Singleton: se crea una sola vez y no se reasigna nunca (solo se
// llama a .observe()/.unobserve() sobre él).
// En móvil usamos 150px (~1 fila de margen con respaldo ThumbHash LQIP) para evitar
// descargar filas ocultas al paginar rápido sin hacer scroll; en escritorio 500px.
const lazyRootMargin =
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 768px)").matches
    ? "150px"
    : "500px";

export const lazyLoadObserver: IntersectionObserver | null =
  typeof IntersectionObserver !== "undefined"
    ? new IntersectionObserver(
        (entries, obs) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              const img = entry.target as HTMLImageElement;
              if (img.dataset.src) {
                img.src = img.dataset.src;
                img.onload = () => img.classList.add(CSS_CLASSES.LOADED);
                img.onerror = () => img.classList.add(CSS_CLASSES.LOADED);
                if (img.complete) {
                  requestAnimationFrame(() => img.classList.add(CSS_CLASSES.LOADED));
                }
              }
              obs.unobserve(img);
            }
          });
        },
        {
          rootMargin: lazyRootMargin,
        }
      )
    : null;

// --- Estado de interacción (se reasigna desde varias funciones,
//     por eso necesita accesores en vez de exportarse como `let`) ---
let currentlyFlippedCard: MovieCardElement | null = null;
export function getFlippedCard(): MovieCardElement | null {
  return currentlyFlippedCard;
}
export function setFlippedCard(card: MovieCardElement | null): void {
  currentlyFlippedCard = card;
}

let hoverTimeout: ReturnType<typeof setTimeout> | undefined;
export function getHoverTimeout(): ReturnType<typeof setTimeout> | undefined {
  return hoverTimeout;
}
export function setHoverTimeout(id: ReturnType<typeof setTimeout> | undefined): void {
  hoverTimeout = id;
}

let singleTapTimeout: ReturnType<typeof setTimeout> | undefined;
export function getSingleTapTimeout(): ReturnType<typeof setTimeout> | undefined {
  return singleTapTimeout;
}
export function setSingleTapTimeout(id: ReturnType<typeof setTimeout> | undefined): void {
  singleTapTimeout = id;
}

let currentHoveredCard: MovieCardElement | null = null;
export function getHoveredCard(): MovieCardElement | null {
  return currentHoveredCard;
}
export function setHoveredCard(card: MovieCardElement | null): void {
  currentHoveredCard = card;
}

let cardLifecycleGen = 0;
export function getCardGeneration(): number {
  return cardLifecycleGen;
}
export function bumpCardGeneration(): void {
  cardLifecycleGen++;
}

let flipOnboardingTimeout: ReturnType<typeof setTimeout> | null = null;
export function getFlipOnboardingTimeout(): ReturnType<typeof setTimeout> | null {
  return flipOnboardingTimeout;
}
export function setFlipOnboardingTimeout(id: ReturnType<typeof setTimeout> | null): void {
  flipOnboardingTimeout = id;
}

let flipBackTimeout: ReturnType<typeof setTimeout> | null = null;
export function getFlipBackTimeout(): ReturnType<typeof setTimeout> | null {
  return flipBackTimeout;
}
export function setFlipBackTimeout(id: ReturnType<typeof setTimeout> | null): void {
  flipBackTimeout = id;
}


