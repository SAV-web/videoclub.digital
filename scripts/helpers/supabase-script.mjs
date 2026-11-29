import { createClient } from "@supabase/supabase-js";

/**
 * Carga variables desde `.env` en entornos locales ignorando si el archivo no existe.
 */
export function loadLocalEnvFile() {
  try {
    if (typeof process.loadEnvFile === "function") {
      process.loadEnvFile();
    }
  } catch {
    // Ignorar en CI donde las variables se inyectan directamente en el entorno
  }
}

/**
 * Inicializa un cliente público (anon) de Supabase para scripts de build/SEO.
 */
export function createSupabaseAnonScriptClient() {
  loadLocalEnvFile();

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error(
      "Missing SUPABASE_URL or SUPABASE_ANON_KEY environment variable. Ensure .env exists or variables are set."
    );
  }

  return createClient(supabaseUrl, supabaseAnonKey);
}

/**
 * Ejecuta una consulta Supabase con reintentos y backoff exponencial con jitter.
 */
export async function queryWithRetry(
  queryFn,
  description,
  { label = "script", maxRetries = 4, baseDelayMs = 1500 } = {}
) {
  let attempt = 0;
  while (attempt < maxRetries) {
    try {
      const result = await queryFn();
      if (result.error) {
        throw result.error;
      }
      return result;
    } catch (err) {
      attempt++;
      if (attempt >= maxRetries) {
        throw new Error(`[${label}] Falló ${description} tras ${maxRetries} intentos: ${err.message || err}`);
      }
      const delay = Math.round(baseDelayMs * Math.pow(2, attempt - 1) + Math.random() * 500);
      console.warn(
        `[WARN] ${description} falló (${err.message || err}). Reintentando en ${delay}ms (intento ${attempt + 1}/${maxRetries})...`
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
