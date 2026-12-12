import { LRUCache } from "lru-cache";
import { toSlug } from "../shared/slugs.js";
import { IGNORED_ACTORS_SET } from "./constants.js";
import { canCombinePersonFilter, getOrderedActivePeople } from "./contracts.js";
import { appEvents } from "./state.js";
import { runWhenIdle } from "./utils.js";
import type { ActiveFilters, MappedMovie, PersonDetails } from "./types.js";

let vipSlugsCache: Set<string> | null = null;
let vipSlugsPromise: Promise<Set<string>> | null = null;
let liveSyncStarted = false;

interface CollaboratorEntry {
  directorSlugs: Set<string>;
  actorSlugs: Set<string>;
  complete: boolean;
  fetching: Promise<void> | null;
}

const collaboratorsCache = new LRUCache<string, CollaboratorEntry>({
  max: 30,
  ttl: 1000 * 60 * 30,
});

function getActivePersonKey(role: "director" | "actor", personName: string): string | null {
  const slug = toSlug(personName);
  return slug ? `${role}:${slug}` : null;
}

function addMovieCollaborators(entry: CollaboratorEntry, movies: MappedMovie[]): boolean {
  let changed = false;

  for (const movie of movies) {
    if (Array.isArray(movie.parsedDirectors)) {
      for (const dirName of movie.parsedDirectors) {
        const slug = toSlug(dirName);
        if (slug && !entry.directorSlugs.has(slug)) {
          entry.directorSlugs.add(slug);
          changed = true;
        }
      }
    }

    if (Array.isArray(movie.parsedActors)) {
      for (const actorName of movie.parsedActors) {
        if (IGNORED_ACTORS_SET.has(actorName.toLowerCase())) continue;
        const slug = toSlug(actorName);
        if (slug && !entry.actorSlugs.has(slug)) {
          entry.actorSlugs.add(slug);
          changed = true;
        }
      }
    }
  }

  return changed;
}

/**
 * Registra en caché los directores y actores que comparten película con el VIP activo
 * a partir de las películas ya cargadas en la página actual.
 */
export function seedPersonCollaborators(
  role: "director" | "actor",
  personName: string,
  movies: MappedMovie[],
  totalMovies: number,
  page = 1,
  allowComplete = true
): void {
  const key = getActivePersonKey(role, personName);
  if (!key) return;

  let entry = collaboratorsCache.get(key);
  if (!entry) {
    entry = {
      directorSlugs: new Set<string>(),
      actorSlugs: new Set<string>(),
      complete: false,
      fetching: null,
    };
    collaboratorsCache.set(key, entry);
  }

  const changed = addMovieCollaborators(entry, movies);
  const becameComplete = allowComplete && !entry.complete && page === 1 && totalMovies >= 0 && movies.length >= totalMovies;
  if (becameComplete) {
    entry.complete = true;
  }

  if (changed || becameComplete) {
    appEvents.emit("collaborators:loaded");
  }
}

/**
 * Completa en segundo plano el mapa de colaboradores cuando la filmografía de un VIP
 * supera el tamaño de la primera página (p. ej. > 43 títulos).
 */
export function ensureFullCollaborators(
  role: "director" | "actor",
  personName: string,
  totalMovies: number,
  fetchOffsetRange: (offset: number, limit: number) => Promise<{ items: MappedMovie[]; total: number }>,
  startOffset = 0
): Promise<void> {
  const key = getActivePersonKey(role, personName);
  if (!key) return Promise.resolve();

  const globalRec = globalThis as unknown as Record<string, unknown>;
  if (globalRec?._isTestEnv) return Promise.resolve();

  let entry = collaboratorsCache.get(key);
  if (!entry) {
    entry = {
      directorSlugs: new Set<string>(),
      actorSlugs: new Set<string>(),
      complete: false,
      fetching: null,
    };
    collaboratorsCache.set(key, entry);
  }

  if (entry.complete) return Promise.resolve();
  if (entry.fetching) return entry.fetching;

  entry.fetching = (async () => {
    let changed = false;

    try {
      // PERF-09: Camino rápido vía RPC ligera cacheada en Cloudflare Edge (~2-15 KB frente a 160-250 KB)
      if (
        typeof window !== "undefined" &&
        typeof window.fetch === "function" &&
        !/^(localhost|127\.0\.0\.1)$/.test(window.location.hostname)
      ) {
        try {
          const rpcRes = await window.fetch("/api/rpc/get_person_collaborators", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ p_role: role, p_name: personName }),
          });
          if (rpcRes.ok) {
            const payload = (await rpcRes.json()) as { directors?: unknown; actors?: unknown } | null;
            if (payload && Array.isArray(payload.directors) && Array.isArray(payload.actors)) {
              for (const dirName of payload.directors) {
                if (typeof dirName !== "string") continue;
                const slug = toSlug(dirName);
                if (slug && !entry.directorSlugs.has(slug)) {
                  entry.directorSlugs.add(slug);
                  changed = true;
                }
              }
              for (const actorName of payload.actors) {
                if (typeof actorName !== "string") continue;
                if (IGNORED_ACTORS_SET.has(actorName.toLowerCase())) continue;
                const slug = toSlug(actorName);
                if (slug && !entry.actorSlugs.has(slug)) {
                  entry.actorSlugs.add(slug);
                  changed = true;
                }
              }
              entry.complete = true;
              if (changed) {
                appEvents.emit("collaborators:loaded");
              }
              return;
            }
          }
        } catch {
          // Fallback transparente al paginado convencional si el proxy Edge no responde
        }
      }

      const PAGE_LIMIT = 100;
      const MAX_FETCH_OFFSET = 500;
      let offset = Math.max(0, startOffset);
      let knownTotal = totalMovies;

      while (offset < MAX_FETCH_OFFSET) {
        const res = await fetchOffsetRange(offset, PAGE_LIMIT);
        if (!res || res.total < -1 || !Array.isArray(res.items)) break;
        if (res.total >= 0) knownTotal = res.total;

        if (addMovieCollaborators(entry, res.items)) {
          changed = true;
        }

        offset += res.items.length;
        if (res.items.length < PAGE_LIMIT || (knownTotal >= 0 && offset >= knownTotal)) {
          break;
        }
      }

      entry.complete = true;
      if (changed) {
        appEvents.emit("collaborators:loaded");
      }
    } catch {
      // Preserva los colaboradores ya conocidos de la página 1 si falla la red
    } finally {
      entry.fetching = null;
    }
  })();

  return entry.fetching;
}

function getPrimaryCombinePerson(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2" | "primaryPersonRole">
): { role: "director" | "actor"; name: string } | null {
  const first = getOrderedActivePeople(filters)[0];
  return first ? { role: first.role, name: first.name } : null;
}

/**
 * Comprueba si un director o actor objetivo comparte al menos una película con
 * el primer VIP activo (ancla del cruce en curso).
 */
export function hasCollaboratorWithActivePerson(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2">,
  targetType: "director" | "actor",
  targetName: string | null | undefined
): boolean {
  if (!targetName) return false;
  const primary = getPrimaryCombinePerson(filters);
  if (!primary) return false;

  const key = getActivePersonKey(primary.role, primary.name);
  if (!key) return false;

  const entry = collaboratorsCache.get(key);
  if (!entry) return false;

  const targetSlug = toSlug(targetName);
  if (!targetSlug) return false;
  return targetType === "director"
    ? entry.directorSlugs.has(targetSlug)
    : entry.actorSlugs.has(targetSlug);
}

const VIP_SYNC_SESSION_KEY = "vc_vip_slugs_synced";

async function syncLiveVipSlugsInBackground(): Promise<void> {
  if (liveSyncStarted) return;
  const globalRec = globalThis as unknown as Record<string, unknown>;
  const isTestEnv = Boolean(globalRec?._isTestEnv);
  if (
    isTestEnv ||
    typeof window === "undefined" ||
    typeof window.fetch !== "function" ||
    /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname)
  ) {
    return;
  }

  try {
    if (typeof sessionStorage !== "undefined" && sessionStorage.getItem(VIP_SYNC_SESSION_KEY) === "1") {
      liveSyncStarted = true;
      return;
    }
  } catch {
    // sessionStorage deshabilitado en modo privado estricto
  }

  liveSyncStarted = true;

  // PERF-04: Diferir a idle y enrutar 1 sola petición compacta por Cloudflare Edge Cache
  // (/api/rest/vip-slugs), eliminando las 3 llamadas directas sin caché a Supabase.
  runWhenIdle(() => {
    void (async () => {
      try {
        const res = await window.fetch("/api/rest/vip-slugs", {
          headers: { Accept: "application/json" },
        });
        if (!res.ok) return;

        const slugs = (await res.json()) as unknown;
        if (!Array.isArray(slugs) || slugs.length === 0) return;

        if (!vipSlugsCache) vipSlugsCache = new Set<string>();
        let addedAny = false;
        for (const item of slugs) {
          const cleanSlug = typeof item === "string" ? item.trim().toLowerCase() : "";
          if (cleanSlug && !vipSlugsCache.has(cleanSlug)) {
            vipSlugsCache.add(cleanSlug);
            addedAny = true;
          }
        }

        try {
          if (typeof sessionStorage !== "undefined") {
            sessionStorage.setItem(VIP_SYNC_SESSION_KEY, "1");
          }
        } catch {
          // Ignorar fallo de cuota/privacidad
        }

        if (addedAny) {
          appEvents.emit("vipManifest:loaded");
        }
      } catch {
        // Mantiene el manifiesto estático ya cargado si falla la red
      }
    })();
  }, 1500);
}

/**
 * Carga diferida del manifiesto de personas VIP (`VIP_SLUGS`) bajo demanda
 * para mantener 0 bytes de sobrecarga en el bundle crítico inicial y sincroniza
 * en segundo plano posibles VIPs nuevos desde Supabase 1 vez por sesión.
 */
export function loadVipSlugs(): Promise<Set<string>> {
  if (vipSlugsCache) {
    void syncLiveVipSlugsInBackground();
    return Promise.resolve(vipSlugsCache);
  }
  if (!vipSlugsPromise) {
    vipSlugsPromise = import("../shared/vip-manifest.js")
      .then((mod) => {
        vipSlugsCache = new Set(mod.VIP_SLUGS);
        appEvents.emit("vipManifest:loaded");
        void syncLiveVipSlugsInBackground();
        return vipSlugsCache;
      })
      .catch(() => new Set<string>());
  }
  return vipSlugsPromise;
}

/**
 * Comprueba si un nombre o slug corresponde a una persona VIP registrada en el manifiesto.
 */
export function isVipPersonInManifest(nameOrSlug: string | null | undefined): boolean {
  if (!nameOrSlug || !vipSlugsCache) return false;
  const slug = toSlug(nameOrSlug);
  return slug ? vipSlugsCache.has(slug) : false;
}

/**
 * Determina si una persona concreta es VIP usando su caché en vivo de Supabase
 * (si ya se cargó) o, en su defecto, el manifiesto compartido `VIP_SLUGS`.
 */
export function isPersonVip(
  type: "director" | "actor",
  name: string | null | undefined,
  getCachedDetails?: (role: "director" | "actor", personName: string) => PersonDetails | null
): boolean {
  if (!name) return false;
  const cached = getCachedDetails?.(type, name);
  if (cached && cached.vip !== undefined && cached.vip !== null) {
    return cached.vip !== 0;
  }
  return isVipPersonInManifest(name);
}

/**
 * Comprueba si existe 1 o 2 personas activas y la persona ancla (primer VIP) es VIP,
 * habilitando tanto añadir el segundo VIP como sustituirlo cuando ya hay dos.
 */
export function isPrimaryActivePersonVip(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2" | "primaryPersonRole">,
  getCachedDetails?: (role: "director" | "actor", personName: string) => PersonDetails | null
): boolean {
  const primary = getPrimaryCombinePerson(filters);
  return primary ? isPersonVip(primary.role, primary.name, getCachedDetails) : false;
}

type CachedPersonLookup = (role: "director" | "actor", personName: string) => PersonDetails | null;
type RemotePersonLookup = (role: "director" | "actor", personName: string) => Promise<PersonDetails | null>;

/**
 * Evalúa si un candidato del menú lateral o autocompletado puede mostrar '+'
 * combinando estado VIP, reglas de cruce y coincidencia real en filmografía.
 */
export function canOfferCollaboratorCombine(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2">,
  targetType: "director" | "actor",
  targetName: string | null | undefined,
  isCurrentVip: boolean,
  getCachedDetails?: CachedPersonLookup
): boolean {
  if (!isCurrentVip || !targetName) return false;
  return (
    hasCollaboratorWithActivePerson(filters, targetType, targetName) &&
    canCombinePersonFilter(
      filters,
      targetType,
      targetName,
      isPersonVip(targetType, targetName, getCachedDetails),
      isCurrentVip
    )
  );
}

/**
 * Resuelve el nombre canónico de una persona usando caché o consulta remota
 * puntual, conservando el valor recortado si la petición falla.
 */
export async function resolvePersonDisplayName(
  type: "director" | "actor",
  rawName: string,
  getCachedDetails: CachedPersonLookup,
  fetchDetails: RemotePersonLookup
): Promise<string> {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const cached = getCachedDetails(type, trimmed);
  if (cached?.name) return cached.name;

  try {
    const details = await fetchDetails(type, trimmed);
    if (details?.name) return details.name;
  } catch {
    // Fallback resiliente al nombre original si falla la red
  }
  return trimmed;
}

/**
 * Valida los requisitos VIP y resuelve el nombre canónico antes de aplicar
 * una combinación '+' sobre el primer VIP activo.
 */
export async function prepareVipPersonCombine(
  filters: Pick<ActiveFilters, "director" | "actor" | "actor2">,
  targetType: "director" | "actor",
  rawName: string,
  getCachedDetails: CachedPersonLookup,
  fetchDetails: RemotePersonLookup
): Promise<string | null> {
  await loadVipSlugs();
  if (!isPrimaryActivePersonVip(filters, getCachedDetails)) return null;

  const resolvedName = await resolvePersonDisplayName(targetType, rawName, getCachedDetails, fetchDetails);
  if (!resolvedName || !isPersonVip(targetType, resolvedName, getCachedDetails)) return null;
  return resolvedName;
}
