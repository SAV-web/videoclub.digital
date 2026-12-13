-- =================================================================
-- PROTOCOLO DE INGESTA Y MANTENIMIENTO POST-CSV (database/etl/ingest.sql)
-- =================================================================
-- Ejecuta este script en el SQL Editor de Supabase justo
-- después de importar los archivos CSV en 'movies_staging' y 'people_staging'.
-- Nota: Si el lote completo excede el timeout HTTP del SQL Editor web
-- ("Unable to reach the server"), ejecútalo en 3 bloques: (1) ETL,
-- (2) REFRESH + ANALYZE, (3) run_data_tests().
-- =================================================================

-- 1. Ingesta Transaccional Diferencial (ETL)
-- Procesa atómicamente el catálogo y actualiza personas VIPs
SELECT public.process_staging_data();

-- 1b. Limpieza de tablas temporales de staging (recupera ~16 MB de almacenamiento tras ingesta exitosa)
TRUNCATE TABLE public.movies_staging, public.people_staging;

-- 2. Refresco Concurrente de Vistas Materializadas
-- Actualiza los índices de autocompletado en milisegundos sin bloquear consultas de usuarios
REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_actor_suggestions;
REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_director_suggestions;

-- 3. Mantenimiento de Estadísticas del Optimizador (Query Planner)
-- Garantiza que PostgreSQL escoja los índices GIN/B-Tree más eficientes
ANALYZE public.movies;
ANALYZE public.people;
ANALYZE public.genres;
ANALYZE public.countries;
ANALYZE public.movie_genres;
ANALYZE public.movie_directors;
ANALYZE public.movie_actors;
ANALYZE public.movie_selections;
ANALYZE public.movie_studios;
ANALYZE public.mv_actor_suggestions;
ANALYZE public.mv_director_suggestions;

-- 4. Certificación Declarativa de Calidad de Datos (DataOps Tests)
-- Ejecuta la suite de aserciones dbt-style y devuelve el reporte PASS/FAIL del catálogo
SELECT * FROM public.run_data_tests();
