import type { Session, AuthChangeEvent } from "@supabase/supabase-js";
import { getSupabase } from "./supabaseClient.js";

/**
 * Obtiene la sesión actual de autenticación en Supabase.
 */
export async function getCurrentSession(): Promise<Session | null> {
  const supabase = await getSupabase();
  const { data: { session } } = await supabase.auth.getSession();
  return session;
}

/**
 * Cierra la sesión activa del usuario actual en Supabase.
 */
export async function signOutCurrentUser() {
  const supabase = await getSupabase();
  return await supabase.auth.signOut();
}

/**
 * Suscribe un callback a los cambios de estado de autenticación en Supabase.
 */
export async function onAuthStateChange(
  callback: (event: AuthChangeEvent, session: Session | null) => void
) {
  const supabase = await getSupabase();
  return supabase.auth.onAuthStateChange(callback);
}

/**
 * Actualiza la contraseña del usuario actualmente autenticado en Supabase.
 */
export async function updatePassword(newPassword: string) {
  const supabase = await getSupabase();
  return await supabase.auth.updateUser({ password: newPassword });
}

/**
 * Comprueba de forma síncrona en 0 ms si el navegador tiene indicios de sesión activa
 * (token en localStorage/sessionStorage) o si la URL contiene parámetros de retorno OAuth/Magic Link.
 * Permite evitar la descarga y ejecución de @supabase/supabase-js para visitantes anónimos.
 */
export function hasStoredAuthSessionOrHash(): boolean {
  try {
    if (typeof window !== "undefined" && window.location) {
      const hash = window.location.hash || "";
      if (
        hash.includes("access_token=") ||
        hash.includes("refresh_token=") ||
        hash.includes("error=") ||
        hash.includes("error_code=") ||
        hash.includes("type=recovery")
      ) {
        return true;
      }
      const search = window.location.search || "";
      if (search.includes("code=") || search.includes("error=")) {
        return true;
      }
    }

    const checkStorage = (storage: Storage): boolean => {
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && (k.includes("auth-token") || k.startsWith("sb-"))) {
          const val = storage.getItem(k);
          if (val && val !== "null" && val !== "undefined") {
            return true;
          }
        }
      }
      return false;
    };

    if (typeof localStorage !== "undefined" && checkStorage(localStorage)) return true;
    if (typeof sessionStorage !== "undefined" && checkStorage(sessionStorage)) return true;
  } catch {
    // Modo incógnito estricto o almacenamiento bloqueado: no fallar
    return false;
  }
  return false;
}
