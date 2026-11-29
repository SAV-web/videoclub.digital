// =================================================================
//          SINCRONIZADOR DE FONDO (BACKGROUND SYNC MANAGER)
// =================================================================
// Orquesta la sincronización bidireccional entre el almacenamiento
// local (IndexedDB) y Supabase en segundo plano sin bloquear jamás la UI.
// =================================================================

import { getSupabase } from "./supabaseClient.js";
import { getCurrentSession, hasStoredAuthSessionOrHash } from "./authSession.js";
import {
  getPendingSyncEntries,
  markEntriesAsSynced,
  mergeRemoteEntries
} from "./localStore.js";
import { setUserMovieData } from "./state.js";


let syncTimeout: ReturnType<typeof setTimeout> | null = null;
let isSyncing = false;

export interface SyncFailure {
  movieId: number;
  message: string;
  code?: string;
}

let lastSyncFailures: SyncFailure[] = [];

export function getLastSyncFailures(): SyncFailure[] {
  return [...lastSyncFailures];
}

/**
 * Solicita el registro de Background Sync en el Service Worker si está disponible.
 */
async function requestBackgroundSync(): Promise<void> {
  if ("serviceWorker" in navigator && "SyncManager" in window) {
    try {
      const registration = await navigator.serviceWorker.ready;
      // @ts-expect-error - SyncManager está disponible en navegadores compatibles con Background Sync API
      await registration.sync.register("sync-user-entries");
    } catch {
      // Si el navegador no lo soporta o está en modo incógnito estricto, no bloqueamos
    }
  }
}

/**
 * Programa una sincronización con debounce para evitar llamadas masivas
 * si el usuario pulsa varias valoraciones consecutivas.
 */
export function scheduleSync(debounceMs = 300): void {
  if (syncTimeout) {
    clearTimeout(syncTimeout);
  }

  requestBackgroundSync();

  syncTimeout = setTimeout(() => {
    syncWithServer().catch(err => {
      if (import.meta.env.DEV) {
        console.warn("[SyncManager] Sincronización en segundo plano pospuesta:", err);
      }
    });
  }, debounceMs);
}

/**
 * Sube las entradas locales marcadas como 'dirty' o 'deleted' a Supabase.
 * Si no hay conexión o no hay sesión, se pospone silenciosamente.
 */
export async function syncWithServer(): Promise<void> {
  if (isSyncing || typeof navigator !== "undefined" && !navigator.onLine) {
    return;
  }

  isSyncing = true;
  lastSyncFailures = [];
  const syncTimestamp = Date.now();

  try {
    // Si no hay rastro de sesión activa en el almacenamiento, posponer sin descargar Supabase
    if (!hasStoredAuthSessionOrHash()) {
      return;
    }

    const supabase = await getSupabase();
    const session = await getCurrentSession();

    // Si el usuario es invitado (anónimo), los datos quedan seguros en IndexedDB hasta que inicie sesión
    if (!session?.user) {
      return;
    }

    const pending = await getPendingSyncEntries();
    if (pending.length === 0) {
      return;
    }

    const userId = session.user.id;
    const toDeleteIds: number[] = [];
    const toUpsert: Array<{
      user_id: string;
      movie_id: number;
      rating: number | null;
      on_watchlist: boolean;
      note?: string | null;
      updated_at: string;
    }> = [];
    const toUpsertIds: number[] = [];

    for (const entry of pending) {
      if (entry.syncStatus === "deleted") {
        toDeleteIds.push(entry.movieId);
      } else if (entry.syncStatus === "dirty") {
        toUpsert.push({
          user_id: userId,
          movie_id: entry.movieId,
          rating: entry.rating,
          on_watchlist: entry.onWatchlist,
          note: entry.note || null,
          updated_at: new Date(entry.updatedAt).toISOString()
        });
        toUpsertIds.push(entry.movieId);
      }
    }

    const successfullySyncedIds: number[] = [];

    // 1. Ejecutar eliminaciones en lote si las hay (en bloques de 500 para evitar desbordamiento)
    if (toDeleteIds.length > 0) {
      const CHUNK_SIZE = 500;
      for (let i = 0; i < toDeleteIds.length; i += CHUNK_SIZE) {
        const chunkIds = toDeleteIds.slice(i, i + CHUNK_SIZE);
        const { error: delError } = await supabase
          .from("user_movie_entries")
          .delete()
          .eq("user_id", userId)
          .in("movie_id", chunkIds);

        if (delError) {
          console.error("[SyncManager] Error al eliminar en Supabase:", delError.message || delError);
        } else {
          successfullySyncedIds.push(...chunkIds);
        }
      }
    }

    // 2. Ejecutar inserciones / actualizaciones en lote si las hay (en bloques de 500)
    if (toUpsert.length > 0) {
      const CHUNK_SIZE = 500;
      for (let i = 0; i < toUpsert.length; i += CHUNK_SIZE) {
        const chunk = toUpsert.slice(i, i + CHUNK_SIZE);
        const chunkIds = toUpsertIds.slice(i, i + CHUNK_SIZE);
        const { error: upsertError } = await supabase
          .from("user_movie_entries")
          .upsert(chunk, { onConflict: "user_id, movie_id" });

        if (upsertError) {
          console.error("[SyncManager] Error al hacer upsert en lote:", upsertError.message || upsertError);
          // Resiliencia: si el lote falla (por ejemplo por una clave foránea o restricción en una sola fila),
          // intentamos sincronizar individualmente para rescatar todas las filas válidas del lote
          const orphanIdsToPurge: number[] = [];
          for (let j = 0; j < chunk.length; j++) {
            const singleRow = chunk[j];
            const singleId = chunkIds[j];
            const { error: singleErr } = await supabase
              .from("user_movie_entries")
              .upsert(singleRow, { onConflict: "user_id, movie_id" });

            if (!singleErr) {
              successfullySyncedIds.push(singleId);
            } else {
              const errMsg = singleErr.message || String(singleErr);
              const errCode = (singleErr as { code?: string }).code;
              lastSyncFailures.push({ movieId: singleId, message: errMsg, code: errCode });
              console.warn(`[SyncManager] Fila con movie_id=${singleId} rechazada por Supabase:`, errMsg);

              // Si el error es una clave foránea (movie_id no existe en el catálogo de Supabase),
              // se purga de la cola dirty para que no bloquee permanentemente el contador
              if (errCode === "23503" || errMsg.toLowerCase().includes("foreign key")) {
                orphanIdsToPurge.push(singleId);
              }
            }
          }
          if (orphanIdsToPurge.length > 0) {
            console.warn(`[SyncManager] Purgando ${orphanIdsToPurge.length} películas huérfanas que no existen en el catálogo.`);
            await markEntriesAsSynced(orphanIdsToPurge, syncTimestamp);
          }
        } else {
          successfullySyncedIds.push(...chunkIds);
        }
      }
    }

    // 3. Confirmar sincronización en IndexedDB solo para los registros que el servidor aceptó con éxito
    if (successfullySyncedIds.length > 0) {
      await markEntriesAsSynced(successfullySyncedIds, syncTimestamp);
    }
  } catch (error) {
    if (import.meta.env.DEV) {
      console.warn("[SyncManager] Error durante la sincronización de red:", error);
    }
  } finally {
    isSyncing = false;
  }
}

/**
 * Reconciliación al Iniciar Sesión (Merge on Login):
 * Descarga las entradas remotas del usuario y las fusiona con las locales mediante LWW.
 * Si había películas guardadas en modo invitado, se subirán automáticamente.
 */
let inFlightMergePromise: Promise<void> | null = null;

export async function mergeOnLogin(userId: string): Promise<void> {
  if (inFlightMergePromise) {
    return inFlightMergePromise;
  }

  inFlightMergePromise = (async () => {
    try {
      const supabase = await getSupabase();
      const PAGE_SIZE = 1000;
      let from = 0;
      const allRows: Array<{
        movie_id: number | string;
        rating: number | null;
        on_watchlist: boolean;
        note?: string | null;
        updated_at?: string | null;
      }> = [];

      while (true) {
        const { data, error } = await supabase
          .from("user_movie_entries")
          .select("movie_id, rating, on_watchlist, note, updated_at")
          .eq("user_id", userId)
          .order("id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);

        if (error) {
          if (import.meta.env.DEV) {
            console.warn("[SyncManager] Error al descargar catálogo remoto:", error);
          }
          break;
        }

        if (!data || data.length === 0) {
          break;
        }

        allRows.push(...data);
        if (data.length < PAGE_SIZE) {
          break;
        }
        from += PAGE_SIZE;
      }

      
      const remoteEntries = allRows.map(r => ({
        movie_id: Number(r.movie_id),
        rating: r.rating !== undefined ? r.rating : null,
        on_watchlist: Boolean(r.on_watchlist),
        note: r.note ? String(r.note) : null,
        updated_at: r.updated_at
      }));

      const { mergedMap, hasLocalChangesToUpload } = await mergeRemoteEntries(remoteEntries);

      
      // Actualizar estado reactivo en memoria (setUserMovieData emite internamente appEvents.emit("userDataUpdated"))
      setUserMovieData(mergedMap);

      // Si el usuario tenía entradas en modo invitado o más recientes localmente, sincronizar de inmediato
      if (hasLocalChangesToUpload) {
        scheduleSync(100);
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        console.error("[SyncManager] Excepción en mergeOnLogin:", error);
      }
    } finally {
      inFlightMergePromise = null;
    }
  })();

  return inFlightMergePromise;
}

/**
 * Inicializa los escuchadores globales de conectividad y ciclo de vida de la página
 * para sincronizar automáticamente al recuperar la red o recibir eventos Background Sync del Service Worker.
 */
export function initSyncListeners(): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const onOnline = () => {
    scheduleSync(200);
  };

  const onSwMessage = (event: MessageEvent) => {
    if (event.data && event.data.type === "SYNC_PENDING_ENTRIES") {
      scheduleSync(100);
    }
  };

  window.addEventListener("online", onOnline);

  const hasSw = "serviceWorker" in navigator && Boolean(navigator.serviceWorker);
  if (hasSw) {
    navigator.serviceWorker.addEventListener("message", onSwMessage);
  }

  return () => {
    window.removeEventListener("online", onOnline);
    if (hasSw) {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    }
    if (syncTimeout) {
      clearTimeout(syncTimeout);
      syncTimeout = null;
    }
  };
}
