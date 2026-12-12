// =================================================================
//       PUENTE LAZY DE PERSISTENCIA LOCAL Y SINCRONIZACIÓN
//              (src/js/localSyncBridge.ts)
// =================================================================
// Mantiene el bundle crítico inicial ligero para visitantes anónimos,
// cargando localStore.ts y syncManager.ts bajo demanda solo cuando
// existe sesión/datos locales o el usuario interactúa con su colección.
// =================================================================

import { CSS_CLASSES } from "./constants.js";
import type { MappedMovie, Movie, UserMovieEntry } from "./types.js";

export const LOCAL_ENTRIES_HINT_KEY = "vc_has_local_entries";

export function hasLocalEntriesHint(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(LOCAL_ENTRIES_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function markHasLocalEntriesHint(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCAL_ENTRIES_HINT_KEY, "1");
    }
  } catch {
    // Modo privado o cuota llena
  }
}

export function clearLocalEntriesHint(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LOCAL_ENTRIES_HINT_KEY);
    }
  } catch {
    // Modo privado
  }
}

export async function saveLocalEntryWithMovieLazy(
  movieId: number,
  state: Partial<UserMovieEntry>,
  movie: MappedMovie | Movie | null
): Promise<void> {
  markHasLocalEntriesHint();
  const { saveLocalEntryWithMovie } = await import("./localStore.js");
  await saveLocalEntryWithMovie(movieId, state, movie);
}

export function scheduleSyncLazy(delayMs = 200): void {
  void import("./syncManager.js").then(({ scheduleSync }) => scheduleSync(delayMs));
}

export function scheduleSyncIfActive(delayMs = 300): void {
  const isLoggedIn = typeof document !== "undefined" && document.body?.classList?.contains(CSS_CLASSES.USER_LOGGED_IN);
  if (!isLoggedIn && !hasLocalEntriesHint()) return;
  scheduleSyncLazy(delayMs);
}
