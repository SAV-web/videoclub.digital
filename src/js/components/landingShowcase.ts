// =================================================================
//         ESCAPARATE INICIAL DE EXPLORACIÓN (#landing-hero)
//            (src/js/components/landingShowcase.ts)
// =================================================================
// Gestiona las dos tiras editoriales de descubrimiento sobre el grid
// en la portada (/ página 1 sin filtros):
//   1. Ciclos y Colecciones curados (rutas canónicas combinadas).
//   2. Directores y Figuras destacadas (efemérides del día + rotación VIP).
// Ambas comparten el mismo motor de carrusel circular infinito sin cortes
// en escritorio y scroll táctil nativo en móvil.
// =================================================================

import { CONFIG } from "../constants.js";
import { fetchFeaturedPeople, type FeaturedPerson } from "../api.js";
import { applyLqipImage } from "./card/cardElement.js";
import { getAppBasePath, toSlug } from "../contracts.js";

export interface CuratedCycle {
  id: string;
  title: string;
  meta: string;
  href: string;
  iconPath: string;
}

/**
 * 31 ciclos curados verificados contra el catálogo real y las reglas de `src/shared/slugs.ts`.
 * Cada día se seleccionan 12 de forma aleatoria y determinista (semilla por fecha Europe/Madrid).
 * Iconografía minimalista monocroma (24x24, stroke="currentColor").
 */
export const CURATED_CYCLES: ReadonlyArray<CuratedCycle> = [
  // --- 12 ciclos base ---
  {
    id: "scifi-80s",
    title: "Sci-Fi de los 80",
    meta: "1980–1989",
    href: "/sci-fi/?year=1980-1989",
    iconPath: "M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8Z"
  },
  {
    id: "noir-classic",
    title: "Cine Negro clásico",
    meta: "Hasta 1959",
    href: "/noir/?year=-1959",
    iconPath: "M3 15h18M5 15l2.5-7h9L19 15M8 19a3 3 0 0 0 8 0"
  },
  {
    id: "thriller-kr",
    title: "Thriller coreano",
    meta: "Corea del Sur",
    href: "/thriller/corea-del-sur/",
    iconPath: "M13 2L4 14h7l-1 8 10-12h-7l0-8Z"
  },
  {
    id: "anime-jp",
    title: "Animación japonesa",
    meta: "Japón",
    href: "/animacion/japon/",
    iconPath: "M12 3a9 9 0 1 0 9 9M12 7a5 5 0 1 0 5 5M18 3l3 3-3 3"
  },
  {
    id: "terror-70-80",
    title: "Terror 70s & 80s",
    meta: "1970–1989",
    href: "/terror/?year=1970-1989",
    iconPath: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"
  },
  {
    id: "thriller-90s",
    title: "Thriller de los 90",
    meta: "1990–1999",
    href: "/thriller/?year=1990-1999",
    iconPath: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"
  },
  {
    id: "western-classic",
    title: "Western clásico",
    meta: "Hasta 1975",
    href: "/western/?year=-1975",
    iconPath: "M12 2l2.9 6.26L22 9.27l-5 4.87L18.18 21 12 17.77 5.82 21 7 14.14l-5-4.87 7.1-1.01Z"
  },
  {
    id: "nordic-drama",
    title: "Drama nórdico",
    meta: "Nordic",
    href: "/drama/nordic/",
    iconPath: "M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93L4.93 19.07"
  },
  {
    id: "studio-a24",
    title: "Estudio A24",
    meta: "Selección",
    href: "/a24/",
    iconPath: "M4 6h16v12H4zM8 6v12M16 6v12M4 10h4M16 10h4M4 14h4M16 14h4"
  },
  {
    id: "criterion",
    title: "Colección Criterion",
    meta: "Edición",
    href: "/criterion/",
    iconPath: "M17.5 7.5A7 7 0 1 0 17.5 16.5"
  },
  {
    id: "toptv-series",
    title: "Top Series TV",
    meta: "Series",
    href: "/toptv/?type=series",
    iconPath: "M3 7h18v11H3zM8 21h8M9 3l3 4 3-4"
  },
  {
    id: "recent-releases",
    title: "Estrenos recientes",
    meta: "2024+",
    href: "/?year=2024-&sort=recientes",
    iconPath: "M12 6v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"
  },
  // --- 12 ciclos editoriales ampliados ---
  {
    id: "cine-espanol-xxi",
    title: "Cine español XXI",
    meta: "2000+",
    href: "/espana/?year=2000-",
    iconPath: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18ZM3 12h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18"
  },
  {
    id: "comedia-80-90",
    title: "Comedia 80s–90s",
    meta: "1980–1999",
    href: "/comedia/?year=1980-1999",
    iconPath: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18ZM8.5 10h.01M15.5 10h.01M8 14.5a4.5 4.5 0 0 0 8 0"
  },
  {
    id: "accion-80-90",
    title: "Acción 80s & 90s",
    meta: "1980–1999",
    href: "/accion/?year=1980-1999",
    iconPath: "M12 2c2 4 6 5.5 6 10.5a6 6 0 1 1-12 0C6 9 8.5 6.5 9.5 4.5c.3 1.7 1.3 2.5 2.5 2.5"
  },
  {
    id: "crimen-70s",
    title: "Crimen de los 70",
    meta: "1970–1979",
    href: "/crimen/?year=1970-1979",
    iconPath: "M12 3l7 4v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V7l7-4ZM12 8v4m0 4h.01"
  },
  {
    id: "cine-frances-clasico",
    title: "Cine francés clásico",
    meta: "1950–1979",
    href: "/francia/?year=1950-1979",
    iconPath: "M12 3v18M8 21h8M9 14h6M10 9h4M7 21l5-18l5 18"
  },
  {
    id: "cine-italiano-clasico",
    title: "Cine italiano clásico",
    meta: "1945–1979",
    href: "/italia/?year=1945-1979",
    iconPath: "M4 20h16M6 20V9M10 20V9M14 20V9M18 20V9M4 9l8-5l8 5"
  },
  {
    id: "cine-latam",
    title: "Cine latinoamericano",
    meta: "Latam",
    href: "/latam/",
    iconPath: "M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8Z"
  },
  {
    id: "belico-xx",
    title: "Bélico del siglo XX",
    meta: "Hasta 1999",
    href: "/belico/?year=-1999",
    iconPath: "M12 3l8 3v6c0 5-3.4 8.2-8 9.5C7.4 20.2 4 17 4 12V6l8-3ZM9 12l2 2l4-4"
  },
  {
    id: "fantasia-80-90",
    title: "Fantasía 80s & 90s",
    meta: "1980–1999",
    href: "/fantasia/?year=1980-1999",
    iconPath: "M15 4l5 5l-11 11H4v-5L15 4ZM13 6l5 5M4 4l1.5 1.5M9 3v2M3 9h2"
  },
  {
    id: "documentales",
    title: "Documentales",
    meta: "No ficción",
    href: "/documental/",
    iconPath: "M4 7h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1ZM17 10l4-2v8l-4-2"
  },
  {
    id: "series-hbo",
    title: "Series HBO",
    meta: "Selección",
    href: "/hbo/",
    iconPath: "M4 7h16v10H4zM9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0ZM8 21h8"
  },
  {
    id: "movies-1001",
    title: "1001 Películas",
    meta: "Imprescindibles",
    href: "/1001movies/",
    iconPath: "M6 4h12v16l-6-4l-6 4V4Z"
  },
  // --- 6 ciclos adicionales de series + Dibujos Disney ---
  {
    id: "series-crimen",
    title: "Series de Crimen",
    meta: "Series",
    href: "/crimen/?type=series",
    iconPath: "M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13ZM15.5 15.5L20 20"
  },
  {
    id: "series-comedia",
    title: "Series de Comedia",
    meta: "Series",
    href: "/comedia/?type=series",
    iconPath: "M4 6h16v10H8l-4 4V6ZM9 11h.01M15 11h.01M9.5 13.5a3.5 3.5 0 0 0 5 0"
  },
  {
    id: "series-scifi",
    title: "Series Sci-Fi",
    meta: "Series",
    href: "/sci-fi/?type=series",
    iconPath: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16ZM2.5 12c3.5-2.5 15.5-2.5 19 0M12 2.5c2.5 3.5 2.5 15.5 0 19"
  },
  {
    id: "series-uk",
    title: "Series británicas",
    meta: "UK",
    href: "/uk/?type=series",
    iconPath: "M4 18h16l-2-9l-4 3l-2-6l-2 6l-4-3l-2 9Z"
  },
  {
    id: "series-espana",
    title: "Series españolas",
    meta: "España",
    href: "/espana/?type=series",
    iconPath: "M4 7h16v11H4zM9 3l3 4l3-4M8 12h8M8 15h5"
  },
  {
    id: "series-nordic",
    title: "Series nórdicas",
    meta: "Nordic",
    href: "/nordic/?type=series",
    iconPath: "M12 3v18M4.5 7.5l15 9M19.5 7.5l-15 9M9 4.5l3 3l3-3M9 19.5l3-3l3 3"
  },
  {
    id: "dibujos-disney",
    title: "Dibujos Disney",
    meta: "Animación",
    href: "/animacion/disney/",
    iconPath: "M12 3l2.2 4.6L19 9l-3.6 3.5.9 5L12 15l-4.3 2.5.9-5L5 9l4.8-1.4L12 3ZM5 20h14"
  }
];

const DAILY_CYCLES_COUNT = 12;

function getMadridDateKey(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function hashSeedFnv1a(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Selecciona `count` ciclos de forma aleatoria y determinista para el día indicado
 * (por defecto la fecha actual en `Europe/Madrid`), manteniendo el mismo orden
 * estable durante toda la jornada sin llamadas a servidor.
 */
export function getDailyCuratedCycles(
  dateKey: string = getMadridDateKey(),
  count: number = DAILY_CYCLES_COUNT
): CuratedCycle[] {
  const pool = [...CURATED_CYCLES];
  const rand = createMulberry32(hashSeedFnv1a(`vc-cycles:${dateKey}`));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.max(1, Math.min(count, pool.length)));
}

interface CircularCarouselController {
  setItems(nextItems: HTMLElement[]): void;
  destroy(): void;
}

let peopleLoaded = false;
let peopleLoading = false;
let peopleCarousel: CircularCarouselController | null = null;
let cleanupCallbacks: Array<() => void> = [];

function createSvgIcon(pathD: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("showcase-cycle-icon");

  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

function createCyclePillElement(cycle: CuratedCycle, basePrefix: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.className = "showcase-cycle-pill";
  link.href = `${basePrefix}${cycle.href}`;
  link.dataset.showcaseHref = cycle.href;
  link.title = cycle.meta ? `${cycle.title} · ${cycle.meta}` : cycle.title;

  const icon = createSvgIcon(cycle.iconPath);

  const titleEl = document.createElement("span");
  titleEl.className = "showcase-cycle-title";
  titleEl.textContent = cycle.title;

  link.append(icon, titleEl);
  return link;
}

function getPersonDefaultHref(person: FeaturedPerson): string {
  const basePrefix = getAppBasePath();
  const slug = person.slug || toSlug(person.name);
  const roleSegment = person.type === "D" || person.type === "DA" ? "director" : "actor";
  return `${basePrefix}/${roleSegment}/${slug}/`;
}

function getPersonShortLabel(person: FeaturedPerson): string {
  if (!person.is_birthday || !person.birthday) {
    return person.type === "D" || person.type === "DA" ? "Director" : "Intérprete";
  }
  const birthYear = Number.parseInt(person.birthday.slice(0, 4), 10);
  if (!Number.isFinite(birthYear)) return "Efeméride";
  if (person.deathday) {
    return `Nació un día como hoy (${birthYear})`;
  }
  const currentYear = new Date().getFullYear();
  const age = currentYear - birthYear;
  return age > 0 && age < 130 ? `Hoy cumple ${age} años` : "Cumpleaños hoy";
}

function createPersonItemElement(person: FeaturedPerson): HTMLAnchorElement {
  const href = getPersonDefaultHref(person);
  const labelDetail = getPersonShortLabel(person);

  const link = document.createElement("a");
  link.className = person.is_birthday
    ? "showcase-person-item is-birthday"
    : "showcase-person-item";
  link.href = href;
  link.dataset.showcaseHref = href.replace(getAppBasePath(), "") || href;
  link.title = `${person.name} · ${labelDetail}`;
  link.setAttribute("aria-label", `${person.name}, ${labelDetail}`);

  const avatarWrap = document.createElement("span");
  avatarWrap.className = "showcase-person-avatar-wrap";

  const img = document.createElement("img");
  img.className = "showcase-person-avatar";
  img.width = 52;
  img.height = 52;
  img.alt = person.name;
  img.loading = "lazy";
  img.decoding = "async";
  img.setAttribute("fetchpriority", "low");

  const photoUrl = `${CONFIG.PROFILE_BASE_URL}${person.slug}.webp`;
  applyLqipImage(img, person.thumbhash_st, photoUrl);
  avatarWrap.appendChild(img);

  if (person.is_birthday) {
    const badge = document.createElement("span");
    badge.className = "showcase-person-badge";
    badge.setAttribute("aria-hidden", "true");
    avatarWrap.appendChild(badge);
  }

  const nameEl = document.createElement("span");
  nameEl.className = "showcase-person-name";
  nameEl.textContent = person.name;

  link.append(avatarWrap, nameEl);
  return link;
}

/**
 * Motor compartido de carrusel circular infinito para las tiras del escaparate:
 * - En escritorio (`hover: hover`, `pointer: fine`, `>= 769px`): flechas a izquierda
 *   y derecha fuera del track (cero solapamiento), elementos completos centrados entre
 *   ambas flechas (cero cortes) y desplazamiento circular infinito. Si todos los ítems
 *   caben a la vez, oculta las flechas y los mantiene centrados.
 * - En móvil / táctil: renderiza todos los ítems en scroll horizontal táctil nativo.
 */
function createCircularStripCarousel(
  row: HTMLElement,
  track: HTMLElement,
  initialItems: HTMLElement[],
  fallbackItemWidth: number
): CircularCarouselController {
  const prevBtn = row.querySelector<HTMLButtonElement>(".showcase-nav-btn--prev");
  const nextBtn = row.querySelector<HTMLButtonElement>(".showcase-nav-btn--next");

  const desktopMq =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(hover: hover) and (pointer: fine) and (min-width: 769px)")
      : null;

  let items: HTMLElement[] = initialItems;
  let itemWidths: number[] = [];
  let startIndex = 0;
  let visibleCount = initialItems.length;
  let measured = false;

  const getTrackGap = (): number => {
    const style = window.getComputedStyle(track);
    const parsed = Number.parseFloat(style.columnGap || style.gap || "10");
    return Number.isFinite(parsed) ? parsed : 10;
  };

  const measureItemWidths = (): void => {
    const total = items.length;
    if (total === 0) {
      itemWidths = [];
      measured = true;
      return;
    }
    const prevMode = row.classList.contains("is-carousel-mode");
    row.classList.remove("is-carousel-mode");
    track.replaceChildren(...items);
    itemWidths = new Array(total);
    for (let i = 0; i < total; i++) {
      const rect = items[i].getBoundingClientRect();
      itemWidths[i] = Math.ceil(rect.width) || fallbackItemWidth;
    }
    measured = itemWidths.every((w) => w > 0);
    if (prevMode) row.classList.add("is-carousel-mode");
  };

  const countFittingForward = (fromIdx: number, availableWidth: number, gap: number): number => {
    const total = items.length;
    let used = 0;
    let count = 0;
    while (count < total) {
      const idx = (fromIdx + count) % total;
      const w = itemWidths[idx];
      const nextUsed = count === 0 ? w : used + gap + w;
      if (nextUsed > availableWidth && count > 0) break;
      used = nextUsed;
      count++;
    }
    return Math.max(1, count);
  };

  const findPreviousStartIndex = (currentStart: number, availableWidth: number, gap: number): number => {
    const total = items.length;
    let used = 0;
    let count = 0;
    while (count < total) {
      const idx = (currentStart - 1 - count + total * 2) % total;
      const w = itemWidths[idx];
      const nextUsed = count === 0 ? w : used + gap + w;
      if (nextUsed > availableWidth && count > 0) break;
      used = nextUsed;
      count++;
    }
    return (currentStart - Math.max(1, count) + total * 2) % total;
  };

  const animateTrack = (direction: -1 | 0 | 1): void => {
    track.classList.remove("is-sliding-next", "is-sliding-prev");
    if (direction === 0) return;
    void track.offsetWidth;
    track.classList.add(direction > 0 ? "is-sliding-next" : "is-sliding-prev");
  };

  const render = (direction: -1 | 0 | 1 = 0): void => {
    const total = items.length;
    if (total === 0) return;

    const isDesktop = Boolean(desktopMq?.matches);

    if (!isDesktop) {
      row.classList.remove("is-carousel-mode", "is-justified");
      track.classList.remove("is-sliding-next", "is-sliding-prev");
      if (prevBtn) prevBtn.hidden = true;
      if (nextBtn) nextBtn.hidden = true;
      track.replaceChildren(...items);
      return;
    }

    // Mostrar ambas flechas antes de medir clientWidth para reservar su espacio exacto
    if (prevBtn) prevBtn.hidden = false;
    if (nextBtn) nextBtn.hidden = false;
    row.classList.add("is-carousel-mode");

    if (!measured) {
      measureItemWidths();
      row.classList.add("is-carousel-mode");
    }

    const gap = getTrackGap();
    const availableWidth = Math.max(0, track.clientWidth - 2);
    if (availableWidth <= 0) {
      row.classList.remove("is-justified");
      track.replaceChildren(...items);
      return;
    }

    const allWidth = itemWidths.reduce((sum, w, idx) => sum + w + (idx > 0 ? gap : 0), 0);
    if (allWidth <= availableWidth) {
      if (prevBtn) prevBtn.hidden = true;
      if (nextBtn) nextBtn.hidden = true;
      row.classList.remove("is-justified");
      visibleCount = total;
      track.replaceChildren(...items);
      return;
    }

    startIndex = ((startIndex % total) + total) % total;
    visibleCount = countFittingForward(startIndex, availableWidth, gap);
    row.classList.toggle("is-justified", visibleCount > 1);

    const frag = document.createDocumentFragment();
    for (let i = 0; i < visibleCount; i++) {
      frag.appendChild(items[(startIndex + i) % total]);
    }
    track.replaceChildren(frag);
    animateTrack(direction);
  };

  const onNext = () => {
    const total = items.length;
    if (total <= 1) return;
    startIndex = (startIndex + visibleCount) % total;
    render(1);
  };

  const onPrev = () => {
    const total = items.length;
    if (total <= 1) return;
    const gap = getTrackGap();
    const availableWidth = Math.max(0, track.clientWidth - 2);
    startIndex = findPreviousStartIndex(startIndex, availableWidth, gap);
    render(-1);
  };

  prevBtn?.addEventListener("click", onPrev);
  nextBtn?.addEventListener("click", onNext);

  let resizeRaf: number | null = null;
  const scheduleRelayout = () => {
    if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      measured = false;
      render(0);
    });
  };

  const ro =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => scheduleRelayout())
      : null;
  ro?.observe(row);

  const onMqChange = () => scheduleRelayout();
  desktopMq?.addEventListener("change", onMqChange);

  render(0);
  requestAnimationFrame(() => {
    measured = false;
    render(0);
  });

  return {
    setItems(nextItems: HTMLElement[]) {
      items = nextItems;
      startIndex = 0;
      measured = false;
      render(0);
      requestAnimationFrame(() => {
        measured = false;
        render(0);
      });
    },
    destroy() {
      prevBtn?.removeEventListener("click", onPrev);
      nextBtn?.removeEventListener("click", onNext);
      desktopMq?.removeEventListener("change", onMqChange);
      ro?.disconnect();
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
    }
  };
}

function renderPeopleStrip(track: HTMLElement, people: FeaturedPerson[]): void {
  const row = track.closest<HTMLElement>(".showcase-row--people");
  if (people.length === 0) {
    if (row) row.hidden = true;
    track.setAttribute("aria-busy", "false");
    return;
  }

  if (row) row.hidden = false;
  const personElements = people.map((person) => createPersonItemElement(person));

  if (peopleCarousel) {
    peopleCarousel.setItems(personElements);
  } else {
    track.replaceChildren(...personElements);
  }

  track.setAttribute("aria-busy", "false");
}

/**
 * Carga y pinta bajo demanda la tira dinámica de directores y figuras destacadas.
 * Es idempotente: si ya se cargó (o está en curso), retorna inmediatamente.
 */
export async function ensureFeaturedPeopleLoaded(): Promise<void> {
  if (peopleLoaded || peopleLoading) return;
  const track = document.getElementById("showcase-people-track");
  if (!track) return;

  peopleLoading = true;
  try {
    const people = await fetchFeaturedPeople(12);
    renderPeopleStrip(track, people);
    peopleLoaded = true;
  } finally {
    peopleLoading = false;
  }
}

export function cleanupLandingShowcase(): void {
  cleanupCallbacks.forEach((fn) => fn());
  cleanupCallbacks = [];
  peopleCarousel = null;
}

/**
 * Inicializa el escaparate del `#landing-hero` (Tira 1 síncrona + Tira 2 paralela no bloqueante)
 * y enlaza la navegación SPA limpia sin recargas completas.
 */
export function initLandingShowcase(onNavigate: (href: string) => void): void {
  cleanupLandingShowcase();

  const hero = document.getElementById("landing-hero");
  const cyclesTrack = document.getElementById("showcase-cycles-track");
  if (!hero || !cyclesTrack) return;

  const basePrefix = getAppBasePath();
  const cyclesRow = cyclesTrack.closest<HTMLElement>(".showcase-row--cycles");
  if (cyclesRow) {
    const dailyCycles = getDailyCuratedCycles();
    const cycleElements = dailyCycles.map((cycle) => createCyclePillElement(cycle, basePrefix));
    const cyclesCarousel = createCircularStripCarousel(cyclesRow, cyclesTrack, cycleElements, 160);
    cleanupCallbacks.push(() => cyclesCarousel.destroy());
  }

  const peopleTrack = document.getElementById("showcase-people-track");
  const peopleRow = peopleTrack?.closest<HTMLElement>(".showcase-row--people") ?? null;
  if (peopleRow && peopleTrack) {
    const initialSkeletons = Array.from(peopleTrack.children) as HTMLElement[];
    peopleCarousel = createCircularStripCarousel(peopleRow, peopleTrack, initialSkeletons, 72);
    cleanupCallbacks.push(() => peopleCarousel?.destroy());
  }

  const onHeroClick = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    const link = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
      "a[data-showcase-href]"
    );
    if (!link) return;

    const targetHref = link.dataset.showcaseHref;
    if (!targetHref) return;

    event.preventDefault();
    onNavigate(targetHref);
  };

  hero.addEventListener("click", onHeroClick);
  cleanupCallbacks.push(() => hero.removeEventListener("click", onHeroClick));

  if (!hero.hidden && !document.documentElement.classList.contains("not-landing")) {
    void ensureFeaturedPeopleLoaded();
  }
}
