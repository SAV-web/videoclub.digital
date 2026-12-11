# 🛡️ Contratos de Calidad de Datos y Disciplina de Testing (DataOps)

> **Filosofía**: En lugar de comprobaciones puntuales o alertas informativas (`RAISE NOTICE`) que no detienen la base de datos, este framework adopta la disciplina declarativa estandarizada por **dbt** (*Data Build Tool*), implementada de forma **nativa en PostgreSQL sin añadir librerías externas**.

---

## 1. El Principio de Aserción dbt

Cada prueba de datos sigue una regla matemática binaria:
$$\text{Test}(\text{Query}) = \begin{cases} \mathbf{PASS} & \text{si } \text{COUNT}(*) = 0 \\ \mathbf{FAIL} & \text{si } \text{COUNT}(*) > 0 \end{cases}$$

La consulta de cada test está diseñada para **aislar únicamente los registros que violan la regla**. Si la consulta no devuelve ninguna fila, el test se supera; si devuelve una o más filas, el test falla y devuelve el recuento exacto junto con la consulta SQL de depuración para aislar las filas infractoras.

---

## 2. Modos de Ejecución de `public.run_data_tests()`

La función [`database/tests/data_tests.sql`](../database/tests/data_tests.sql) admite un parámetro booleano de control de fallos:

### Modo Auditoría / Diagnóstico (`p_fail_fast = false`, Por Defecto)
Ejecuta la suite completa, no aborta transacciones y genera un informe tabular con el estado de salud del catálogo:

```sql
SELECT * FROM public.run_data_tests();
```

*Salida de ejemplo*:
| test_name | category | severity | status | failed_records | sample_query |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `movies_title_slug_not_null` | `not_null` | `ERROR` | **PASS** | `0` | `SELECT id, title...` |
| `movies_slug_unique` | `unique` | `ERROR` | **PASS** | `0` | `SELECT slug, count(*)...` |
| `movie_directors_orphans` | `relationships` | `ERROR` | **PASS** | `0` | `SELECT md.* FROM...` |
| `movies_ratings_in_bounds` | `accepted_values` | `ERROR` | **PASS** | `0` | `SELECT id, title...` |

### Modo Fail-Fast / Pipeline Transaccional (`p_fail_fast = true`)
Diseñado para integrarse al final del pipeline de ingestión ETL (`process_staging_data()`). Si cualquier aserción con severidad `ERROR` detecta aunque sea un único registro inválido, lanza un `RAISE EXCEPTION`:
$$\implies \quad \text{PostgreSQL ejecuta un \textbf{ROLLBACK} atómico inmediato.}$$
Ninguna corrupción de datos procedente de un CSV o proceso externo contamina las tablas públicas del catálogo.

```sql
-- Ejecución en modo estricto:
SELECT public.run_data_tests(p_fail_fast => true);
```

---

## 3. Matriz de Pruebas Declarativas

### A. Categoría: `not_null`
Garantiza la presencia de datos en columnas estructurales indispensables para el catálogo y la navegación.

| Test | Tabla | Columnas Evaluadas | Severidad | Razón de Negocio |
| :--- | :--- | :--- | :--- | :--- |
| `movies_title_slug_not_null` | `public.movies` | `title`, `slug` | `ERROR` | Toda película requiere título legible y slug para URLs públicas. |
| `movies_relevance_not_null` | `public.movies` | `relevance` | `ERROR` | Vital para el orden natural de catálogo y el *Daily Showcase*. |
| `people_name_slug_not_null` | `public.people` | `name`, `slug` | `ERROR` | Realizadores e intérpretes sin slug rompen las rutas canónicas `/director/{slug}/` y `/actor/{slug}/`. |

---

### B. Categoría: `unique`
Garantiza la ausencia de duplicados que provoquen ambigüedad en búsquedas o colisiones en enrutamiento.

| Test | Tabla | Columnas Evaluadas | Severidad | Razón de Negocio |
| :--- | :--- | :--- | :--- | :--- |
| `movies_slug_unique` | `public.movies` | `slug` | `ERROR` | El motor de Edge SSR en Cloudflare Workers y la SPA requieren relación 1:1 estricta. |
| `movies_fa_id_unique` | `public.movies` | `fa_id` | `ERROR` | Evita registros duplicados procedentes de sincronizaciones sucesivas. |
| `people_slug_unique` | `public.people` | `slug` | `ERROR` | Garantiza unicidad en páginas canónicas de realizadores e intérpretes. |

---

### C. Categoría: `relationships` (Integridad Referencial)
Verifica que las claves foráneas y las tablas de relación N:M no contengan registros huérfanos.

| Test | Tablas Involucradas | Condición de Fallo | Severidad |
| :--- | :--- | :--- | :--- |
| `movies_country_id_fk_countries` | `movies` $\to$ `countries` | `m.country_id IS NOT NULL AND c.id IS NULL` | `ERROR` |
| `movie_directors_orphans` | `movie_directors` $\leftrightarrow$ `movies`, `people` | Registros donde `movie_id` o `director_id` no existen. | `ERROR` |
| `movie_actors_orphans` | `movie_actors` $\leftrightarrow$ `movies`, `people` | Registros donde `movie_id` o `actor_id` no existen. | `ERROR` |
| `movie_genres_orphans` | `movie_genres` $\leftrightarrow$ `movies`, `genres` | Registros donde `movie_id` o `genre_id` no existen. | `ERROR` |

---

### D. Categoría: `accepted_values` y Reglas de Negocio
Audita la coherencia lógica de las métricas numéricas y temporales cinematográficas.

| Test | Tabla | Regla de Validación | Severidad |
| :--- | :--- | :--- | :--- |
| `movies_year_range_valid` | `movies` | `year BETWEEN 1888 AND 2100` | `ERROR` |
| `series_year_end_gte_year` | `movies` | `year_end IS NULL OR year_end >= year` | `ERROR` |
| `movies_ratings_in_bounds` | `movies` | Calificaciones en rango `[0.0, 10.0]` | `ERROR` |
| `movies_minutes_positive` | `movies` | `minutes > 0` | `WARN` |
| `people_dates_order_valid` | `public.people` | `deathday IS NULL OR deathday >= birthday` | `WARN` |
| `countries_region_valid` | `countries` | `region IS NULL OR region IN ('nordic', 'latam')` | `WARN` |

> [!NOTE]
> **Rango temporal de datos frente a interfaz:** El límite inferior `1888` en `movies_year_range_valid` valida la integridad física de las obras pioneras del cine (*Roundhay Garden Scene*, 1888). En el cliente interactivo, `CONFIG.YEAR_MIN = 1900` restringe los controles visuales (slider y selector de la barra lateral) a la era del cine con distribución industrializada estándar.

---

## 4. Integración en el Flujo de Trabajo

### Paso 1: Instalación de la Suite
Copia y ejecuta una sola vez el contenido de [`database/tests/data_tests.sql`](../database/tests/data_tests.sql) en el SQL Editor de Supabase.

### Paso 2: Protocolo Post-Ingesta
En [`database/etl/ingest.sql`](../database/etl/ingest.sql), tras procesar el staging y refrescar las vistas materializadas, se ejecuta la suite completa para certificar el estado del catálogo:

```sql
-- 4. Certificación de Calidad de Datos (DataOps Tests)
SELECT * FROM public.run_data_tests();
```

> [!TIP]
> **Ejecución por bloques en Supabase Studio:** Si la ingesta actualiza miles de filas y supera el *timeout* HTTP del *proxy* del SQL Editor web (`"Unable to reach the server"`), ejecuta el script en tres pasos independientes: (1) `SELECT public.process_staging_data();`, (2) `REFRESH MATERIALIZED VIEW CONCURRENTLY ...` + sentencias `ANALYZE`, y (3) `SELECT * FROM public.run_data_tests();`.

### Paso 3: Integración Continua en GitHub Actions (DataOps Runner)
Para auditar de forma continua la integridad del catálogo sin penalizar ni acoplar el ciclo rápido de despliegues del frontend/Worker a llamadas pesadas de BD, el script [`scripts/run-data-tests.mjs`](../scripts/run-data-tests.mjs) invoca `run_data_tests()` de forma desatendida mediante Supabase RPC (con `SUPABASE_SERVICE_ROLE_KEY`):

1. **Auditoría Programada Diaria ([`.github/workflows/data-audit.yml`](../.github/workflows/data-audit.yml))**:
   Se dispara cada madrugada a las 03:00 UTC en modo `--strict` (y puede lanzarse manualmente vía `workflow_dispatch`), generando alertas en el repositorio si se detecta cualquier anomalía o registro huérfano.
2. **Certificación Post-Ingesta Manual ([`database/etl/ingest.sql`](../database/etl/ingest.sql))**:
   Se ejecuta inmediatamente tras cada carga ETL de nuevos títulos o biografías VIP.

*(Nota: [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) valida `npm run check`, `npm run test` y `npm run build` sin bloquearse por consultas de auditoría de datos).*

```bash
# Ejecución local o manual:
node scripts/run-data-tests.mjs --strict
```
