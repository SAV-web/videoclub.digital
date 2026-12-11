// =================================================================
//        TARJETAS EDITORIALES VIP, DUALES Y DE COLECCIÓN
//           (src/js/components/card/vipCards.ts)
// =================================================================
// Construcción de tarjetas de persona VIP, collage dual (director/actor)
// y tarjetas de portada para selecciones y estudios cinematográficos.
// =================================================================

import { CONFIG, CSS_CLASSES, SELECTORS, STUDIO_DATA, FILTER_CONFIG } from "../../constants.js";
import {
  createElement,
  renderCountryFlag,
  computePersonAgeInfo,
  applyLengthBasedClass,
  toSlug,
} from "../../utils.js";
import { getActiveFilters } from "../../state.js";
import { preserveHyphenatedWords } from "../../../shared/formatters.js";
import type { PersonDetails, MovieCardElement } from "../../types.js";
import { CARD_TITLE_THRESHOLDS, applyLqipImage } from "./cardElement.js";

let personTemplate: HTMLTemplateElement | null = null;
let collectionTemplate: HTMLTemplateElement | null = null;

function getPersonTemplate(): HTMLTemplateElement | null {
  if (!personTemplate && typeof document !== "undefined") {
    personTemplate = document.querySelector(SELECTORS.PERSON_CARD_TEMPLATE) as HTMLTemplateElement | null;
  }
  return personTemplate;
}

function getCollectionTemplate(): HTMLTemplateElement | null {
  if (!collectionTemplate && typeof document !== "undefined") {
    collectionTemplate = document.querySelector("#collection-card-template") as HTMLTemplateElement | null;
  }
  return collectionTemplate;
}

export interface PopulatePersonOptions {
  name?: string | null;
  place_of_birth?: string | null;
  birthday?: string | null;
  deathday?: string | null;
  titulo_bio?: string | null;
  biography?: string | null;
  countries?: { name: string; code: string } | null;
  country_code?: string | null;
  country?: string | null;
  hasBothRoles?: boolean;
  currentRole?: "director" | "actor";
}

/**
 * Puebla los campos de datos comunes de una persona (título, lugar/fecha nacimiento, bandera, bio y botón dual).
 */
export function populatePersonFields(root: HTMLElement, person: PopulatePersonOptions): void {
  const titleEl = root.querySelector<HTMLElement>('[data-template="title"]');
  if (titleEl && person.name) {
    titleEl.textContent = person.name;
    applyLengthBasedClass(titleEl, person.name, CARD_TITLE_THRESHOLDS);
  }

  const birthplaceEl = root.querySelector('[data-template="birthplace"]');
  if (birthplaceEl) birthplaceEl.textContent = person.place_of_birth || "";

  const ageInfo = computePersonAgeInfo(person.birthday, person.deathday);

  const ageEl = root.querySelector('[data-template="age"]');
  if (ageEl) ageEl.textContent = ageInfo.ageStr;

  const datesEl = root.querySelector('[data-template="dates"]');
  if (datesEl) datesEl.textContent = ageInfo.datesStr;

  if (person.name) {
    let wallName = person.name;
    if (wallName.length > 14) {
      const parts = wallName.split(" ");
      if (parts.length >= 2) {
        wallName = `${parts[0][0]}. ${parts.slice(1).join(" ")}`;
      }
    }
    const wallNameEl = root.querySelector('[data-template="wall-name"]');
    if (wallNameEl) wallNameEl.textContent = wallName;
  }

  const countryCode = person.countries?.code || person.country_code || undefined;
  const countryName = person.countries?.name || person.country || undefined;
  renderCountryFlag(
    root.querySelector(SELECTORS.COUNTRY_CONTAINER),
    root.querySelector(SELECTORS.COUNTRY_FLAG),
    countryCode,
    countryName,
    false
  );

  const headlineEl = root.querySelector('[data-template="bio-headline"]');
  if (headlineEl) {
    headlineEl.textContent = preserveHyphenatedWords(person.titulo_bio) || "";
  }

  const biographyEl = root.querySelector('[data-template="biography"]');
  if (biographyEl) {
    biographyEl.textContent = preserveHyphenatedWords(person.biography) || "Biografía no disponible en el catálogo.";
  }

  // Botón de alternancia de rol (Director <-> Actor)
  const roleToggleBtn = root.querySelector<HTMLButtonElement>('[data-template="role-toggle-btn"]');
  const roleLetterEl = root.querySelector<HTMLElement>('[data-template="role-badge-letter"]');

  if (roleToggleBtn && roleLetterEl) {
    if (person.hasBothRoles && person.name) {
      const isDirector = person.currentRole === "director";
      const targetRole = isDirector ? "actor" : "director";
      const currentLetter = isDirector ? "D" : "A";
      const tooltipText = isDirector
        ? `Ver películas de ${person.name} como Actor`
        : `Ver películas de ${person.name} como Director`;

      roleLetterEl.textContent = currentLetter;
      roleToggleBtn.title = tooltipText;
      roleToggleBtn.setAttribute("aria-label", tooltipText);
      roleToggleBtn.style.display = "flex";
      roleToggleBtn.dataset.targetRole = targetRole;
      roleToggleBtn.dataset.personName = person.name;
    } else {
      roleToggleBtn.style.display = "none";
    }
  }
}

function applyPersonPortraitImage(img: HTMLImageElement, person: PersonDetails): void {
  const personSlug = person.slug || toSlug(person.name);
  const isVip = Boolean(person.vip && person.vip !== 0);
  const photoUrl = isVip
    ? `${CONFIG.PROFILE_BASE_URL}${personSlug}.webp`
    : `${CONFIG.PROFILE_BASE_URL}collection_default.webp`;

  img.alt = `Foto de ${person.name}`;
  img.loading = "eager";
  img.decoding = "async";
  img.setAttribute("fetchpriority", "high");

  applyLqipImage(img, person.thumbhash_st, photoUrl);
}

export function createPersonCardElement(person: PersonDetails): DocumentFragment {
  const template = getPersonTemplate();
  if (!template) return document.createDocumentFragment();
  const clone = template.content.cloneNode(true) as DocumentFragment;
  const card = clone.querySelector(".person-card") as MovieCardElement | null;
  if (!card) return clone;

  const hasBio = Boolean(person.biography && person.biography.trim());
  if (!hasBio) {
    card.classList.add("no-bio");
  }

  card.dataset.movieId = `person-${person.id}`;
  card.movieData = { ...person, isPerson: true };
  card.style.setProperty("--card-index", "0");

  const img = card.querySelector("img");
  if (img) {
    applyPersonPortraitImage(img, person);
  }

  populatePersonFields(card, person);

  return clone;
}

/**
 * Construye la primera ficha VIP combinada (sin texto en el pie) con collage
 * diagonal escalonado de ambos retratos.
 */
export function createDualPersonCardElement(
  people: [PersonDetails, PersonDetails],
  filterKeys?: ["director" | "actor" | "actor2", "director" | "actor" | "actor2"]
): DocumentFragment {
  const frag = document.createDocumentFragment();
  const [primary, secondary] = people;
  if (!primary || !secondary) return frag;

  const resolveTargetRole = (person: PersonDetails, idx: 0 | 1): "director" | "actor" => {
    if (filterKeys?.[idx]) return filterKeys[idx] === "director" ? "director" : "actor";
    const active = getActiveFilters();
    const pSlug = toSlug(person.slug || person.name);
    if (active.director && toSlug(active.director) === pSlug) return "director";
    if ((active.actor && toSlug(active.actor) === pSlug) || (active.actor2 && toSlug(active.actor2) === pSlug)) {
      return "actor";
    }
    return person.currentRole || (person.type === "D" ? "director" : "actor");
  };

  const createPortraitSlot = (person: PersonDetails, slotClass: string, targetRole: "director" | "actor"): HTMLElement => {
    const slot = createElement("button", {
      type: "button",
      className: `dual-vip-portrait ${slotClass}`,
      dataset: { targetRole, personName: person.name },
      attributes: {
        "aria-label": `Ver filmografía de ${person.name}`,
        title: `Ver filmografía de ${person.name}`
      }
    });
    const img = createElement("img", {
      className: "lazy-image",
      attributes: { width: "428", height: "535" }
    }) as HTMLImageElement;
    applyPersonPortraitImage(img, person);
    slot.appendChild(img);
    return slot;
  };

  const poster = createElement("div", { className: "poster-container dual-vip-poster" });
  poster.append(
    createPortraitSlot(primary, "dual-vip-portrait--primary", resolveTargetRole(primary, 0)),
    createPortraitSlot(secondary, "dual-vip-portrait--secondary", resolveTargetRole(secondary, 1)),
    createElement("div", { className: "poster-overlay-guard" })
  );

  const front = createElement("div", { className: "flip-card-front" });
  front.appendChild(poster);

  const inner = createElement("div", { className: "flip-card-inner" });
  inner.appendChild(front);

  const card = createElement("article", {
    className: `${CSS_CLASSES.MOVIE_CARD} person-card collection-card dual-vip-card no-bio`,
    dataset: { movieId: `dual-person-${primary.id}-${secondary.id}` },
    attributes: { "aria-label": `${primary.name} y ${secondary.name}` }
  }) as MovieCardElement;
  card.movieData = { ...primary, isPerson: true, biography: null };
  card.style.setProperty("--card-index", "0");
  card.appendChild(inner);

  frag.appendChild(card);
  return frag;
}

function createGroupCardElement(
  kind: "collection" | "studio",
  code: string,
  _totalMovies: number = 0,
  thumbhash_st?: string | null
): DocumentFragment {
  const template = getCollectionTemplate();
  if (!template) return document.createDocumentFragment();
  const clone = template.content.cloneNode(true) as DocumentFragment;
  const card = clone.querySelector<HTMLElement>(".collection-card");
  if (!card) return clone;

  card.style.setProperty("--card-index", "0");

  const isStudio = kind === "studio";
  if (isStudio) {
    card.classList.add("studio-card");
  }
  const img = card.querySelector("img");

  let fullName = code;
  let shortName = code;

  if (isStudio) {
    const config = STUDIO_DATA[code as keyof typeof STUDIO_DATA];
    fullName = config && config.title ? config.title : code;
    shortName = fullName;
  } else {
    const config = FILTER_CONFIG.selection as unknown as { titles?: Record<string, string>; items: Record<string, string> };
    fullName = config.titles?.[code] || config.items[code] || code;
    shortName = config.items[code] || fullName;
  }

  if (img) {
    const prefix = isStudio ? "studio" : "selection";
    const label = isStudio ? "Estudio" : "Selección";
    const fullUrl = `${CONFIG.PROFILE_BASE_URL}${prefix}_${code.toLowerCase()}.webp`;

    img.alt = `${label} ${fullName}`;
    img.loading = "eager";
    img.decoding = "async";
    img.setAttribute("fetchpriority", "high");

    applyLqipImage(img, thumbhash_st, fullUrl);
  }

  const titleEl = card.querySelector<HTMLElement>('[data-template="title"]');
  if (titleEl) {
    titleEl.textContent = fullName;
    applyLengthBasedClass(titleEl, fullName, CARD_TITLE_THRESHOLDS);
  }

  const subtitleEl = card.querySelector('[data-template="subtitle"]');
  if (subtitleEl) subtitleEl.textContent = isStudio ? "Estudio / Productora" : "Selección";

  const wallNameEl = card.querySelector('[data-template="wall-name"]');
  if (wallNameEl) wallNameEl.textContent = shortName;

  return clone;
}

export function createCollectionCardElement(
  selectionCode: string,
  _totalMovies: number = 0,
  thumbhash_st?: string | null
): DocumentFragment {
  return createGroupCardElement("collection", selectionCode, _totalMovies, thumbhash_st);
}

export function createStudioCardElement(
  studioCode: string,
  _totalMovies: number = 0,
  thumbhash_st?: string | null
): DocumentFragment {
  return createGroupCardElement("studio", studioCode, _totalMovies, thumbhash_st);
}
