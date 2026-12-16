-- =================================================================
-- SCRIPT MAESTRO DE CONFIGURACIÓN Y MIGRACIÓN - VIDEOCLUB.DIGITAL
-- =================================================================
-- Script idempotente y determinista para Supabase / PostgreSQL.
-- Estructura de ejecución secuencial (Reconstrucción desde cero + Idempotencia):
-- 1. Habilitación de Extensiones y Espacio de Búsqueda
-- 2. Funciones Auxiliares Inmutables y Casts Seguros
-- 3. Esquema Base Idempotente (14 Tablas) y Nota SSOT de RPCs Externas:
--    -> database/functions/search_movies_offset.sql
--    -> database/functions/get_person_collaborators.sql
--    -> database/functions/get_featured_people.sql
--    -> database/tests/data_tests.sql
-- 4. Tablas de Usuario y Triggers (user_movie_entries)
-- 5. Rendimiento: Índices, Vistas Materializadas y Funciones RPC de Sugerencias
-- 6. Configuración de Seguridad (Row Level Security & Permisos DCL PG17)
-- 7. Ingesta Transaccional Diferencial ETL (process_staging_data)
-- 8. Poblado de Sinónimos de Géneros (Búsqueda y Autocompletado)
-- 9. Observabilidad y Telemetría (pg_stat_statements con security_invoker)
-- =================================================================

-- =================================================================
-- PASO 1: HABILITACIÓN DE EXTENSIONES Y ESPACIO DE BÚSQUEDA
-- =================================================================
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;

CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA extensions; -- Búsqueda insensible a diacríticos/acentos
CREATE EXTENSION IF NOT EXISTS pg_trgm  SCHEMA extensions; -- Búsqueda por trigramas y similitud de texto
CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA extensions; -- Telemetría y diagnóstico de consultas lentas

-- Garantiza que las clases de operadores de extensiones se resuelvan en cualquier entorno
SET search_path = pg_catalog, public, extensions;

-- =================================================================
-- PASO 2: FUNCIONES AUXILIARES INMUTABLES Y CASTS SEGUROS
-- =================================================================

-- 2.1. Función "wrapper" inmutable para `unaccent`, necesaria para índices funcionales y columnas generadas
CREATE OR REPLACE FUNCTION public.unaccent_immutable(text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public, extensions, pg_temp AS
$$ SELECT extensions.unaccent('extensions.unaccent', $1); $$;

-- 2.2. Conversión segura de texto a INTEGER (devuelve NULL ante error)
CREATE OR REPLACE FUNCTION public.to_integer_safe(v_input TEXT)
RETURNS INTEGER LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public, extensions, pg_temp AS $$ 
BEGIN 
    RETURN regexp_replace(v_input, '[^0-9-]', '', 'g')::INTEGER; 
EXCEPTION WHEN OTHERS THEN 
    RETURN NULL; 
END; $$;

-- 2.3. Conversión segura de texto a REAL (soporta coma decimal y devuelve NULL ante error)
CREATE OR REPLACE FUNCTION public.to_real_safe(v_input TEXT)
RETURNS REAL LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public, extensions, pg_temp AS $$ 
BEGIN 
    RETURN replace(v_input, ',', '.')::REAL; 
EXCEPTION WHEN OTHERS THEN 
    RETURN NULL; 
END; $$;

-- 2.4. Conversión segura de texto a DATE (soporta números seriales de Excel y formatos estándar DD/MM/YYYY y YYYY-MM-DD)
CREATE OR REPLACE FUNCTION public.to_date_safe(v_input TEXT)
RETURNS DATE LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public, extensions, pg_temp AS $$
DECLARE
    v_clean text := TRIM(v_input);
BEGIN
    IF v_clean IS NULL OR v_clean = '' OR v_clean = '.' THEN
        RETURN NULL;
    END IF;
    IF v_clean ~ '^[0-9]{1,6}$' THEN
        RETURN DATE '1899-12-30' + v_clean::INTEGER;
    END IF;
    IF v_clean ~ '^[0-9]{1,2}[/-][0-9]{1,2}[/-][0-9]{4}$' THEN
        RETURN TO_DATE(v_clean, 'DD/MM/YYYY');
    END IF;
    IF v_clean ~ '^[0-9]{4}[/-][0-9]{1,2}[/-][0-9]{1,2}$' THEN
        RETURN TO_DATE(v_clean, 'YYYY-MM-DD');
    END IF;
    RETURN v_clean::DATE;
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END; $$;

-- =================================================================
-- PASO 3: ESQUEMA BASE IDEMPOTENTE (RECONSTRUCCIÓN DESDE CERO) Y SSOT DE RPCS
-- =================================================================
-- NOTA ARQUITECTÓNICA (Single Source of Truth):
-- Las RPCs extensas y tests se mantienen sin duplicar en sus archivos propios:
--   1. database/functions/search_movies_offset.sql
--   2. database/functions/get_person_collaborators.sql
--   3. database/functions/get_featured_people.sql
--   4. database/tests/data_tests.sql
-- En instancias nuevas, ejecuta este script maestro y después esos 4 archivos.
-- =================================================================

CREATE TABLE IF NOT EXISTS public.countries (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    code TEXT NOT NULL UNIQUE,
    name_norm TEXT GENERATED ALWAYS AS (public.unaccent_immutable(lower(name))) STORED,
    region TEXT
);

CREATE TABLE IF NOT EXISTS public.genres (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    synonyms TEXT[] DEFAULT '{}'::text[],
    name_norm TEXT GENERATED ALWAYS AS (replace(public.unaccent_immutable(lower(name)), 'sci-fi'::text, 'scifi'::text)) STORED,
    genre_tsquery tsquery
);

CREATE TABLE IF NOT EXISTS public.selections (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    code TEXT NOT NULL UNIQUE,
    letter TEXT UNIQUE,
    thumbhash_st TEXT
);

CREATE TABLE IF NOT EXISTS public.studios (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    code TEXT NOT NULL UNIQUE,
    letter TEXT UNIQUE,
    thumbhash_st TEXT
);

CREATE TABLE IF NOT EXISTS public.people (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    name_norm TEXT GENERATED ALWAYS AS (public.unaccent_immutable(lower(name))) STORED,
    slug TEXT GENERATED ALWAYS AS (TRIM(BOTH '-' FROM regexp_replace(lower(public.unaccent_immutable(name)), '[^a-z0-9]+', '-', 'g'))) STORED,
    type TEXT NOT NULL CHECK (type IN ('A', 'D', 'AD', 'DA')),
    vip SMALLINT NOT NULL DEFAULT 0,
    birthday DATE,
    deathday DATE,
    place_of_birth TEXT,
    country_id SMALLINT REFERENCES public.countries(id),
    titulo_bio TEXT,
    biography TEXT,
    thumbhash_st TEXT,
    components TEXT,
    CONSTRAINT people_dates_order_check CHECK (birthday IS NULL OR deathday IS NULL OR deathday >= birthday)
);

CREATE TABLE IF NOT EXISTS public.movies (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    title TEXT NOT NULL,
    year SMALLINT,
    year_end SMALLINT,
    type TEXT,
    fa_rating REAL,
    fa_votes INTEGER,
    imdb_rating REAL,
    imdb_votes INTEGER,
    original_title TEXT,
    minutes SMALLINT,
    synopsis TEXT,
    fa_id TEXT,
    imdb_id TEXT,
    thumbhash_st TEXT,
    country_id SMALLINT REFERENCES public.countries(id),
    last_synced_at TIMESTAMPTZ,
    episodes INTEGER,
    wikipedia TEXT,
    genres_list TEXT,
    directors_list TEXT,
    actors_list TEXT,
    relevance INTEGER NOT NULL,
    selections_list TEXT,
    studios_list TEXT,
    justwatch TEXT,
    title_norm TEXT GENERATED ALWAYS AS (public.unaccent_immutable(lower(title))) STORED,
    slug TEXT NOT NULL,
    genres_tsv tsvector GENERATED ALWAYS AS (to_tsvector('spanish', replace(public.unaccent_immutable(lower(genres_list)), 'sci-fi', 'scifi'))) STORED,
    directors_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', public.unaccent_immutable(directors_list))) STORED,
    actors_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', public.unaccent_immutable(actors_list))) STORED,
    selections_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', public.unaccent_immutable(selections_list))) STORED,
    studios_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', public.unaccent_immutable(studios_list))) STORED,
    avg_rating REAL GENERATED ALWAYS AS (
        CASE
            WHEN fa_rating IS NOT NULL AND fa_rating > 0 AND imdb_rating IS NOT NULL AND imdb_rating > 0
            THEN ((fa_rating + 0.5 + imdb_rating - 0.3) / 2.0)
            ELSE NULL
        END
    ) STORED,
    CONSTRAINT movies_year_range_check CHECK (year IS NULL OR (year >= 1888 AND year <= 2100)),
    CONSTRAINT movies_year_end_gte_year_check CHECK (year_end IS NULL OR year IS NULL OR year_end >= year),
    CONSTRAINT movies_ratings_bounds_check CHECK (
        (fa_rating IS NULL OR (fa_rating >= 0 AND fa_rating <= 10))
        AND (imdb_rating IS NULL OR (imdb_rating >= 0 AND imdb_rating <= 10))
    )
);

CREATE TABLE IF NOT EXISTS public.movie_genres (
    movie_id BIGINT NOT NULL REFERENCES public.movies(id) ON DELETE CASCADE,
    genre_id BIGINT NOT NULL REFERENCES public.genres(id) ON DELETE CASCADE,
    PRIMARY KEY (movie_id, genre_id)
);

CREATE TABLE IF NOT EXISTS public.movie_directors (
    movie_id BIGINT NOT NULL REFERENCES public.movies(id) ON DELETE CASCADE,
    director_id BIGINT NOT NULL REFERENCES public.people(id) ON DELETE CASCADE,
    ordinality SMALLINT,
    PRIMARY KEY (movie_id, director_id)
);

CREATE TABLE IF NOT EXISTS public.movie_actors (
    movie_id BIGINT NOT NULL REFERENCES public.movies(id) ON DELETE CASCADE,
    actor_id BIGINT NOT NULL REFERENCES public.people(id) ON DELETE CASCADE,
    ordinality SMALLINT,
    PRIMARY KEY (movie_id, actor_id)
);

CREATE TABLE IF NOT EXISTS public.movie_selections (
    movie_id BIGINT NOT NULL REFERENCES public.movies(id) ON DELETE CASCADE,
    selection_id BIGINT NOT NULL REFERENCES public.selections(id) ON DELETE CASCADE,
    PRIMARY KEY (movie_id, selection_id)
);

CREATE TABLE IF NOT EXISTS public.movie_studios (
    movie_id BIGINT NOT NULL REFERENCES public.movies(id) ON DELETE CASCADE,
    studio_id BIGINT NOT NULL REFERENCES public.studios(id) ON DELETE CASCADE,
    PRIMARY KEY (movie_id, studio_id)
);

CREATE TABLE IF NOT EXISTS public.movies_staging (
    id BIGINT NOT NULL PRIMARY KEY,
    slug TEXT,
    title TEXT,
    relevance TEXT,
    year TEXT,
    year_end TEXT,
    type TEXT,
    fa_rating TEXT,
    fa_votes TEXT,
    imdb_rating TEXT,
    imdb_votes TEXT,
    original_title TEXT,
    country TEXT,
    minutes TEXT,
    synopsis TEXT,
    fa_id TEXT,
    imdb_id TEXT,
    episodes TEXT,
    wikipedia TEXT,
    justwatch TEXT,
    genre TEXT,
    directors TEXT,
    actors TEXT,
    collection TEXT,
    studio TEXT,
    show BOOLEAN
);

CREATE TABLE IF NOT EXISTS public.people_staging (
    name TEXT NOT NULL PRIMARY KEY,
    type TEXT NOT NULL,
    slug TEXT,
    birthday TEXT,
    deathday TEXT,
    place_of_birth TEXT,
    country_id TEXT,
    titulo_bio TEXT,
    biography TEXT,
    components TEXT,
    vip TEXT
);

-- Convergencia idempotente de tipos y constraints en instancias existentes (DB-01, DB-03, DB-09)
ALTER TABLE public.movies_staging ALTER COLUMN id TYPE BIGINT;
ALTER TABLE public.movies ALTER COLUMN relevance SET NOT NULL;

-- =================================================================
-- PASO 4: TABLAS DE USUARIO Y TRIGGERS (USER_MOVIE_ENTRIES)
-- =================================================================

-- 4.1. Creación de la tabla consolidada 'user_movie_entries'
CREATE TABLE IF NOT EXISTS public.user_movie_entries (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    movie_id BIGINT NOT NULL REFERENCES public.movies(id) ON DELETE CASCADE,
    
    on_watchlist BOOLEAN NOT NULL DEFAULT false,
    rating SMALLINT CHECK (rating >= 1 AND rating <= 10),
    note TEXT CHECK (char_length(note) <= 280),
    
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT user_movie_entry_unique UNIQUE (user_id, movie_id),
    CONSTRAINT check_user_entry_has_action CHECK (rating IS NOT NULL OR on_watchlist = true OR (note IS NOT NULL AND trim(note) <> '')),
    CONSTRAINT check_user_entry_exclusive CHECK (NOT (rating IS NOT NULL AND on_watchlist = true))
);

-- 4.2. Índices para optimizar consultas de usuario, uniones relacionales (JOIN) y ordenación
CREATE INDEX IF NOT EXISTS user_movie_entries_movie_id_idx ON public.user_movie_entries(movie_id);
DROP INDEX IF EXISTS public.user_movie_entries_user_watchlist_idx;
CREATE INDEX IF NOT EXISTS user_movie_entries_user_rated_idx ON public.user_movie_entries (user_id, movie_id, rating) WHERE rating IS NOT NULL;

-- 4.3. Función y trigger para actualización automática de 'updated_at'
CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = pg_catalog, public, extensions, pg_temp AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_user_movie_entries_update ON public.user_movie_entries;
CREATE TRIGGER on_user_movie_entries_update
BEFORE UPDATE ON public.user_movie_entries
FOR EACH ROW EXECUTE PROCEDURE public.handle_updated_at();

-- =================================================================
-- PASO 5: RENDIMIENTO (ÍNDICES, VISTAS MATERIALIZADAS Y SUGERENCIAS)
-- =================================================================

-- 5.1. Índices en Tablas Principales y Tablas de Unión N:M
ALTER TABLE public.movies ALTER COLUMN id SET GENERATED BY DEFAULT;

-- Claves foráneas con borrado en cascada para integridad referencial en bajas de catálogo
ALTER TABLE public.movie_genres DROP CONSTRAINT IF EXISTS movie_genres_movie_id_fkey;
ALTER TABLE public.movie_genres ADD CONSTRAINT movie_genres_movie_id_fkey FOREIGN KEY (movie_id) REFERENCES public.movies(id) ON DELETE CASCADE;

ALTER TABLE public.movie_directors DROP CONSTRAINT IF EXISTS movie_directors_movie_id_fkey;
ALTER TABLE public.movie_directors ADD CONSTRAINT movie_directors_movie_id_fkey FOREIGN KEY (movie_id) REFERENCES public.movies(id) ON DELETE CASCADE;

ALTER TABLE public.movie_actors DROP CONSTRAINT IF EXISTS movie_actors_movie_id_fkey;
ALTER TABLE public.movie_actors ADD CONSTRAINT movie_actors_movie_id_fkey FOREIGN KEY (movie_id) REFERENCES public.movies(id) ON DELETE CASCADE;
-- Conversión idempotente de movies.slug para respetar el slug precargado desde staging (sin expresión autogenerada)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'movies'
          AND a.attname = 'slug'
          AND a.attgenerated <> ''
    ) THEN
        ALTER TABLE public.movies ALTER COLUMN slug DROP EXPRESSION;
    END IF;
END $$;
ALTER TABLE public.movies ALTER COLUMN slug SET NOT NULL;

CREATE INDEX IF NOT EXISTS movies_title_norm_trgm_idx ON public.movies USING gin (title_norm extensions.gin_trgm_ops);

-- Reemplaza el índice simple previo por un índice UNIQUE para bloquear colisiones SEO al instante
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_index i ON i.indexrelid = c.oid
        WHERE n.nspname = 'public'
          AND c.relname = 'movies_slug_idx'
          AND NOT i.indisunique
    ) THEN
        DROP INDEX public.movies_slug_idx;
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS movies_slug_idx ON public.movies(slug);
DROP INDEX IF EXISTS public.movies_relevance_idx;
CREATE INDEX IF NOT EXISTS idx_movies_relevance_id ON public.movies(relevance ASC, id ASC);

-- Índices de ordenación alineados con ORDER BY de search_movies_offset (recreación idempotente si difieren)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'movies' AND indexname = 'movies_year_idx'
          AND indexdef NOT ILIKE '%year DESC, relevance, id%'
    ) THEN
        DROP INDEX public.movies_year_idx;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'movies' AND indexname = 'movies_imdb_votes_idx'
          AND indexdef NOT ILIKE '%imdb_votes DESC NULLS LAST, relevance, id%'
    ) THEN
        DROP INDEX public.movies_imdb_votes_idx;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'movies' AND indexname = 'movies_avg_rating_idx'
          AND indexdef NOT ILIKE '%avg_rating DESC NULLS LAST, relevance, id%'
    ) THEN
        DROP INDEX public.movies_avg_rating_idx;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'movies' AND indexname = 'movies_fa_votes_idx'
          AND indexdef NOT ILIKE '%fa_votes DESC NULLS LAST, relevance, id%'
    ) THEN
        DROP INDEX public.movies_fa_votes_idx;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS movies_year_idx ON public.movies(year DESC, relevance ASC, id ASC);
CREATE INDEX IF NOT EXISTS movies_avg_rating_idx ON public.movies(avg_rating DESC NULLS LAST, relevance ASC, id ASC);
CREATE INDEX IF NOT EXISTS movies_fa_rating_idx ON public.movies(fa_rating DESC NULLS LAST, relevance ASC, id ASC);
CREATE INDEX IF NOT EXISTS movies_imdb_rating_idx ON public.movies(imdb_rating DESC NULLS LAST, relevance ASC, id ASC);
CREATE INDEX IF NOT EXISTS movies_fa_votes_idx ON public.movies(fa_votes DESC NULLS LAST, relevance ASC, id ASC);
CREATE INDEX IF NOT EXISTS movies_imdb_votes_idx ON public.movies(imdb_votes DESC NULLS LAST, relevance ASC, id ASC);
DROP INDEX IF EXISTS public.movies_country_covering_idx;
CREATE INDEX IF NOT EXISTS movies_country_relevance_id_idx ON public.movies(country_id, relevance ASC, id ASC);

CREATE INDEX IF NOT EXISTS movie_genres_genre_id_idx ON public.movie_genres(genre_id);
CREATE INDEX IF NOT EXISTS movie_directors_director_id_idx ON public.movie_directors(director_id);
CREATE INDEX IF NOT EXISTS movie_actors_actor_id_idx ON public.movie_actors(actor_id);
CREATE INDEX IF NOT EXISTS movie_selections_selection_id_idx ON public.movie_selections(selection_id);
CREATE INDEX IF NOT EXISTS movie_studios_studio_id_idx ON public.movie_studios(studio_id);

-- 5.0. Índices para la tabla canónica 'public.people'
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_index i ON i.indexrelid = c.oid
        WHERE n.nspname = 'public'
          AND c.relname = 'idx_people_slug'
          AND NOT i.indisunique
    ) THEN
        DROP INDEX public.idx_people_slug;
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_people_slug ON public.people(slug);
CREATE INDEX IF NOT EXISTS idx_people_name_norm ON public.people(name_norm);
CREATE INDEX IF NOT EXISTS idx_people_name_alnum ON public.people (regexp_replace(name_norm, '[^a-z0-9]', '', 'g'));
CREATE INDEX IF NOT EXISTS idx_people_name_norm_trgm ON public.people USING gin(name_norm extensions.gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_people_components_trgm ON public.people USING gin(public.unaccent_immutable(lower(components)) extensions.gin_trgm_ops) WHERE components IS NOT NULL;
DROP INDEX IF EXISTS public.idx_people_type;
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'people' AND indexname = 'idx_people_vip'
          AND indexdef NOT ILIKE '%WHERE (vip <> 0)%'
    ) THEN
        DROP INDEX public.idx_people_vip;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_people_vip ON public.people(vip) WHERE vip <> 0;
CREATE INDEX IF NOT EXISTS idx_people_country_id ON public.people(country_id) WHERE country_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS movies_genres_tsv_idx ON public.movies USING GIN(genres_tsv);
CREATE INDEX IF NOT EXISTS movies_directors_tsv_idx ON public.movies USING GIN(directors_tsv);
CREATE INDEX IF NOT EXISTS movies_actors_tsv_idx ON public.movies USING GIN(actors_tsv);
CREATE INDEX IF NOT EXISTS movies_selections_tsv_idx ON public.movies USING GIN(selections_tsv);
CREATE INDEX IF NOT EXISTS movies_studios_tsv_idx ON public.movies USING GIN(studios_tsv);

CREATE INDEX IF NOT EXISTS movies_country_id_year_desc_idx ON public.movies(country_id, year DESC);
DROP INDEX IF EXISTS public.movies_country_relevance_idx;
DROP INDEX IF EXISTS public.movies_country_fa_votes_idx;
DROP INDEX IF EXISTS public.movies_country_imdb_votes_idx;
DROP INDEX IF EXISTS public.movies_country_type_year_idx;

-- 5.1b. Columna de Grupo Regional en Países e Índices B-Tree / GIN Trigram
ALTER TABLE public.countries ADD COLUMN IF NOT EXISTS region text;
DROP INDEX IF EXISTS public.idx_countries_region;
CREATE INDEX IF NOT EXISTS idx_countries_name_norm_trgm ON public.countries USING gin (name_norm extensions.gin_trgm_ops);

-- Poblado inicial determinista de regiones (Single Source of Truth)
UPDATE public.countries SET region = 'nordic' WHERE upper(code) IN ('DK', 'FI', 'IS', 'NO', 'SE') AND region IS DISTINCT FROM 'nordic';
UPDATE public.countries SET region = 'latam' WHERE upper(code) IN ('AR', 'MX', 'BR', 'CL', 'CO', 'PE', 'UY', 'VE', 'CU', 'PY', 'BO', 'EC', 'CR', 'GT', 'DO', 'PA', 'PR') AND region IS DISTINCT FROM 'latam';

ANALYZE public.countries;
ANALYZE public.movies;

-- 5.2. Vistas Materializadas para Sugerencias y Autocompletado (Auto-Convergencia Segura)

-- 1. Sugerencias de Actores sobre 'public.people'
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'mv_actor_suggestions'
    ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'mv_actor_suggestions' AND column_name = 'movie_count'
    ) THEN
        RAISE NOTICE 'Definición obsoleta detectada en mv_actor_suggestions. Recreando...';
        DROP MATERIALIZED VIEW public.mv_actor_suggestions RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'mv_actor_suggestions'
    ) THEN
        CREATE MATERIALIZED VIEW public.mv_actor_suggestions AS
        SELECT p.id, p.name, p.name_norm, COUNT(ma.movie_id) AS movie_count
        FROM public.people p 
        INNER JOIN public.movie_actors ma ON p.id = ma.actor_id
        WHERE p.type IN ('A', 'AD', 'DA')
        GROUP BY p.id, p.name, p.name_norm;

        CREATE UNIQUE INDEX mv_actor_suggestions_id_idx ON public.mv_actor_suggestions(id);
        CREATE INDEX mv_actor_suggestions_name_norm_trgm_idx ON public.mv_actor_suggestions USING gin(name_norm extensions.gin_trgm_ops);
        CREATE INDEX mv_actor_suggestions_dots_idx ON public.mv_actor_suggestions(name_norm) INCLUDE (name, movie_count) WHERE name_norm LIKE '%.%';
    END IF;
END $$;

DROP INDEX IF EXISTS public.mv_actor_suggestions_count_idx;
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'mv_actor_suggestions' AND indexname = 'mv_actor_suggestions_dots_idx'
          AND indexdef NOT ILIKE '%INCLUDE%'
    ) THEN
        DROP INDEX public.mv_actor_suggestions_dots_idx;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS mv_actor_suggestions_dots_idx ON public.mv_actor_suggestions(name_norm) INCLUDE (name, movie_count) WHERE name_norm LIKE '%.%';

-- 2. Sugerencias de Directores sobre 'public.people'
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'mv_director_suggestions'
    ) AND (
        NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'mv_director_suggestions' AND column_name = 'components_norm'
        ) OR NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'mv_director_suggestions' AND column_name = 'components'
        )
    ) THEN
        RAISE NOTICE 'Definición obsoleta detectada en mv_director_suggestions. Recreando...';
        DROP MATERIALIZED VIEW public.mv_director_suggestions RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'mv_director_suggestions'
    ) THEN
        CREATE MATERIALIZED VIEW public.mv_director_suggestions AS
        SELECT 
            p.id, 
            p.name, 
            p.name_norm, 
            p.components,
            public.unaccent_immutable(lower(COALESCE(p.components, ''))) AS components_norm,
            COUNT(md.movie_id) AS movie_count
        FROM public.people p 
        INNER JOIN public.movie_directors md ON p.id = md.director_id
        WHERE p.type IN ('D', 'DA', 'AD')
        GROUP BY p.id, p.name, p.name_norm, p.components;

        CREATE UNIQUE INDEX mv_director_suggestions_id_idx ON public.mv_director_suggestions(id);
        CREATE INDEX mv_director_suggestions_name_norm_trgm_idx ON public.mv_director_suggestions USING gin(name_norm extensions.gin_trgm_ops);
        CREATE INDEX mv_director_suggestions_comp_norm_trgm_idx ON public.mv_director_suggestions USING gin(components_norm extensions.gin_trgm_ops) WHERE components_norm <> '';
        CREATE INDEX mv_director_suggestions_dots_idx ON public.mv_director_suggestions(name_norm) INCLUDE (name, movie_count) WHERE name_norm LIKE '%.%';
    END IF;
END $$;

DROP INDEX IF EXISTS public.mv_director_suggestions_count_idx;
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'mv_director_suggestions' AND indexname = 'mv_director_suggestions_dots_idx'
          AND indexdef NOT ILIKE '%INCLUDE%'
    ) THEN
        DROP INDEX public.mv_director_suggestions_dots_idx;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS mv_director_suggestions_dots_idx ON public.mv_director_suggestions(name_norm) INCLUDE (name, movie_count) WHERE name_norm LIKE '%.%';
ANALYZE public.mv_actor_suggestions;
ANALYZE public.mv_director_suggestions;

-- 5.3. Revocación incondicional de acceso público directo a las vistas materializadas
-- (El acceso se realiza exclusivamente a través de las funciones RPC SECURITY DEFINER)
DO $$
DECLARE
    mv_name TEXT;
    matviews TEXT[] := ARRAY['mv_actor_suggestions', 'mv_director_suggestions'];
BEGIN
    FOREACH mv_name IN ARRAY matviews LOOP
        IF EXISTS (SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = mv_name) THEN
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated, PUBLIC;', mv_name);
        END IF;
    END LOOP;
END $$;

-- 5.4. Funciones RPC de Sugerencias y Autocompletado (SECURITY DEFINER con search_path = '')
DROP FUNCTION IF EXISTS public.get_genre_suggestions(text);
DROP FUNCTION IF EXISTS public.get_country_suggestions(text);

CREATE OR REPLACE FUNCTION public.get_actor_suggestions(search_term text)
RETURNS TABLE(suggestion text) LANGUAGE plpgsql STABLE PARALLEL SAFE SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
    v_raw text := pg_catalog.btrim(COALESCE(search_term, ''));
    v_nq text;
    v_words text;
    v_compact text;
    v_like_nq text;
    v_has_hyphen boolean;
    v_has_compact boolean;
    v_like_hyph text;
    v_like_dot_sp text;
    v_like_dot_cmp text;
BEGIN
    IF pg_catalog.length(v_raw) < 2 OR pg_catalog.length(v_raw) > 80 THEN
        RETURN;
    END IF;

    v_nq := public.unaccent_immutable(pg_catalog.lower(v_raw));
    v_words := pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.replace(pg_catalog.replace(v_nq, '.', ' '), '-', ' '), '\s+', ' ', 'g'));
    v_compact := pg_catalog.replace(pg_catalog.replace(v_nq, '.', ''), ' ', '');
    IF v_words = '' AND pg_catalog.length(v_compact) < 2 THEN
        RETURN;
    END IF;

    v_like_nq := '%' || v_nq || '%';
    v_has_hyphen := v_raw LIKE '%-%';
    v_has_compact := pg_catalog.length(v_compact) >= 2;
    v_like_hyph := '%' || pg_catalog.replace(v_nq, '-', ' ') || '%';
    v_like_dot_sp := '%' || pg_catalog.replace(v_nq, '.', ' ') || '%';
    v_like_dot_cmp := '%' || v_compact || '%';

    RETURN QUERY
    WITH matched AS (
        SELECT m.name, m.name_norm, m.movie_count
        FROM public.mv_actor_suggestions m
        WHERE m.name_norm LIKE v_like_nq
        UNION
        SELECT m.name, m.name_norm, m.movie_count
        FROM public.mv_actor_suggestions m
        WHERE v_has_hyphen AND m.name_norm LIKE v_like_hyph
        UNION
        SELECT m.name, m.name_norm, m.movie_count
        FROM public.mv_actor_suggestions m
        WHERE m.name_norm LIKE '%.%'
          AND (
              pg_catalog.replace(pg_catalog.replace(m.name_norm, '.', ' '), '  ', ' ') LIKE v_like_dot_sp
              OR (v_has_compact AND pg_catalog.replace(m.name_norm, '.', '') LIKE v_like_dot_cmp)
          )
    )
    SELECT matched.name
    FROM matched
    CROSS JOIN LATERAL (
        SELECT pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.replace(pg_catalog.replace(matched.name_norm, '.', ' '), '-', ' '), '\s+', ' ', 'g')) AS words
    ) cn
    ORDER BY
        CASE
            WHEN matched.name_norm = v_nq THEN 1
            WHEN v_words = '' THEN 4
            WHEN cn.words = v_words THEN 1
            WHEN (' ' || cn.words || ' ') LIKE ('% ' || v_words || ' %') THEN 2
            WHEN (' ' || cn.words) LIKE ('% ' || v_words || '%') THEN 3
            ELSE 4
        END ASC,
        matched.movie_count DESC,
        matched.name ASC
    LIMIT 10;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_director_suggestions(search_term text)
RETURNS TABLE(suggestion text) LANGUAGE plpgsql STABLE PARALLEL SAFE SECURITY DEFINER
SET search_path = '' AS $$
DECLARE
    v_raw text := pg_catalog.btrim(COALESCE(search_term, ''));
    v_nq text;
    v_words text;
    v_compact text;
    v_like_nq text;
    v_has_hyphen boolean;
    v_has_compact boolean;
    v_like_hyph text;
    v_like_dot_sp text;
    v_like_dot_cmp text;
BEGIN
    IF pg_catalog.length(v_raw) < 2 OR pg_catalog.length(v_raw) > 80 THEN
        RETURN;
    END IF;

    v_nq := public.unaccent_immutable(pg_catalog.lower(v_raw));
    v_words := pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.replace(pg_catalog.replace(v_nq, '.', ' '), '-', ' '), '\s+', ' ', 'g'));
    v_compact := pg_catalog.replace(pg_catalog.replace(v_nq, '.', ''), ' ', '');
    IF v_words = '' AND pg_catalog.length(v_compact) < 2 THEN
        RETURN;
    END IF;

    v_like_nq := '%' || v_nq || '%';
    v_has_hyphen := v_raw LIKE '%-%';
    v_has_compact := pg_catalog.length(v_compact) >= 2;
    v_like_hyph := '%' || pg_catalog.replace(v_nq, '-', ' ') || '%';
    v_like_dot_sp := '%' || pg_catalog.replace(v_nq, '.', ' ') || '%';
    v_like_dot_cmp := '%' || v_compact || '%';

    RETURN QUERY
    WITH direct_candidates AS (
        SELECT d.name, d.name_norm, d.movie_count
        FROM public.mv_director_suggestions d
        WHERE d.name_norm LIKE v_like_nq
        UNION
        SELECT d.name, d.name_norm, d.movie_count
        FROM public.mv_director_suggestions d
        WHERE v_has_hyphen AND d.name_norm LIKE v_like_hyph
        UNION
        SELECT d.name, d.name_norm, d.movie_count
        FROM public.mv_director_suggestions d
        WHERE d.name_norm LIKE '%.%'
          AND (
              pg_catalog.replace(pg_catalog.replace(d.name_norm, '.', ' '), '  ', ' ') LIKE v_like_dot_sp
              OR (v_has_compact AND pg_catalog.replace(d.name_norm, '.', '') LIKE v_like_dot_cmp)
          )
    ),
    direct_matches AS (
        SELECT
            d.name AS suggestion,
            d.movie_count,
            CASE
                WHEN d.name_norm = v_nq THEN 1
                WHEN v_words = '' THEN 4
                WHEN dn.words = v_words THEN 1
                WHEN (' ' || dn.words || ' ') LIKE ('% ' || v_words || ' %') THEN 2
                WHEN (' ' || dn.words) LIKE ('% ' || v_words || '%') THEN 3
                ELSE 4
            END AS match_rank
        FROM direct_candidates d
        CROSS JOIN LATERAL (
            SELECT pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.replace(pg_catalog.replace(d.name_norm, '.', ' '), '-', ' '), '\s+', ' ', 'g')) AS words
        ) dn
    ),
    component_candidates AS (
        SELECT d.name, d.components, d.movie_count
        FROM public.mv_director_suggestions d
        WHERE d.components_norm <> '' AND d.components_norm LIKE v_like_nq
        UNION
        SELECT d.name, d.components, d.movie_count
        FROM public.mv_director_suggestions d
        WHERE v_has_hyphen AND d.components_norm <> '' AND d.components_norm LIKE v_like_hyph
        UNION
        SELECT d.name, d.components, d.movie_count
        FROM public.mv_director_suggestions d
        WHERE d.components_norm <> ''
          AND d.components_norm LIKE '%.%'
          AND (
              pg_catalog.replace(pg_catalog.replace(d.components_norm, '.', ' '), '  ', ' ') LIKE v_like_dot_sp
              OR (v_has_compact AND pg_catalog.replace(d.components_norm, '.', '') LIKE v_like_dot_cmp)
          )
    ),
    component_matches AS (
        SELECT
            v.suggestion,
            d.movie_count,
            CASE
                WHEN cn.comp_norm = v_nq THEN 1
                WHEN v_words = '' THEN 4
                WHEN cn.words = v_words THEN 1
                WHEN (' ' || cn.words || ' ') LIKE ('% ' || v_words || ' %') THEN 2
                WHEN (' ' || cn.words) LIKE ('% ' || v_words || '%') THEN 3
                ELSE 4
            END AS match_rank
        FROM component_candidates d
        CROSS JOIN LATERAL pg_catalog.unnest(pg_catalog.string_to_array(d.components, ',')) AS comp(name)
        CROSS JOIN LATERAL (
            SELECT
                public.unaccent_immutable(pg_catalog.lower(pg_catalog.btrim(comp.name))) AS comp_norm,
                pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.replace(pg_catalog.replace(public.unaccent_immutable(pg_catalog.lower(pg_catalog.btrim(comp.name))), '.', ' '), '-', ' '), '\s+', ' ', 'g')) AS words
        ) cn
        CROSS JOIN LATERAL (VALUES (pg_catalog.btrim(comp.name)), (d.name)) AS v(suggestion)
        WHERE cn.comp_norm LIKE v_like_nq
           OR (v_has_hyphen AND cn.comp_norm LIKE v_like_hyph)
           OR (cn.comp_norm LIKE '%.%' AND pg_catalog.replace(pg_catalog.replace(cn.comp_norm, '.', ' '), '  ', ' ') LIKE v_like_dot_sp)
           OR (v_has_compact AND cn.comp_norm LIKE '%.%' AND pg_catalog.replace(cn.comp_norm, '.', '') LIKE v_like_dot_cmp)
    ),
    all_matches AS (
        SELECT * FROM direct_matches
        UNION ALL
        SELECT * FROM component_matches
    )
    SELECT all_matches.suggestion
    FROM all_matches
    GROUP BY all_matches.suggestion
    ORDER BY pg_catalog.min(all_matches.match_rank) ASC, pg_catalog.max(all_matches.movie_count) DESC, all_matches.suggestion ASC
    LIMIT 10;
END;
$$;

-- 5.6. Revocación de permisos por defecto a PUBLIC y concesión explícita controlada
-- Nota: `get_person_collaborators` se gestiona en su archivo SSOT: database/functions/get_person_collaborators.sql
REVOKE EXECUTE ON FUNCTION public.handle_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.to_integer_safe(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.to_real_safe(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.to_date_safe(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.unaccent_immutable(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.unaccent_immutable(text) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_actor_suggestions(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_actor_suggestions(text) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_director_suggestions(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_director_suggestions(text) TO anon, authenticated, service_role;

-- =================================================================
-- PASO 6: CONFIGURACIÓN DE SEGURIDAD (ROW LEVEL SECURITY & PERMISOS)
-- =================================================================

-- 6.1. Habilitación de RLS idempotente (evita bloqueos AccessExclusiveLock si ya está activo)
DO $$ 
DECLARE 
    t_name TEXT; 
    all_tables TEXT[] := ARRAY[
        'movies', 'people', 'genres', 'countries', 'selections', 'studios',
        'movie_actors', 'movie_directors', 'movie_genres', 'movie_selections', 'movie_studios',
        'movies_staging', 'people_staging', 'user_movie_entries'
    ];
    catalog_tables TEXT[] := ARRAY[
        'movies', 'people', 'genres', 'countries', 'selections', 'studios',
        'movie_actors', 'movie_directors', 'movie_genres', 'movie_selections', 'movie_studios'
    ];
BEGIN
    FOREACH t_name IN ARRAY all_tables LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = t_name AND c.relrowsecurity = true
        ) THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', t_name);
        END IF;
    END LOOP;

    -- 6.1.1. Limpieza de políticas permisivas duplicadas heredadas (Supabase Linter 0006)
    EXECUTE 'DROP POLICY IF EXISTS "Public can read countries" ON public.countries;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read genres" ON public.genres;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read movie_actors" ON public.movie_actors;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read movie_directors" ON public.movie_directors;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read movie_genres" ON public.movie_genres;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read movie_collections" ON public.movie_selections;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read movie_studios" ON public.movie_studios;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read movies" ON public.movies;';
    EXECUTE 'DROP POLICY IF EXISTS "Allow public read-only access to people" ON public.people;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read collections" ON public.selections;';
    EXECUTE 'DROP POLICY IF EXISTS "Public can read studios" ON public.studios;';

    FOREACH t_name IN ARRAY catalog_tables LOOP
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE public.%I FROM anon, authenticated;', t_name);
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies 
            WHERE schemaname = 'public' AND tablename = t_name AND policyname = 'Enable read access for all users'
        ) THEN
            EXECUTE format('CREATE POLICY "Enable read access for all users" ON public.%I FOR SELECT USING (true);', t_name);
        END IF;
    END LOOP;
    EXECUTE 'REVOKE MAINTAIN ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;';
END; $$;

-- 6.2. Seguridad estricta para tablas de staging (Acceso exclusivo a service_role)
DO $$
BEGIN
    -- Asegurar que name es NOT NULL y establecer como PRIMARY KEY
    ALTER TABLE public.people_staging ALTER COLUMN name SET NOT NULL;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint 
        WHERE conname = 'people_staging_pkey' AND conrelid = 'public.people_staging'::regclass
    ) THEN
        ALTER TABLE public.people_staging ADD CONSTRAINT people_staging_pkey PRIMARY KEY (name);
    END IF;
END $$;
ALTER TABLE public.people_staging ADD COLUMN IF NOT EXISTS vip text;
ALTER TABLE public.people DROP CONSTRAINT IF EXISTS people_vip_check;

REVOKE ALL ON TABLE public.movies_staging, public.people_staging FROM anon, authenticated, PUBLIC;
GRANT ALL ON TABLE public.movies_staging, public.people_staging TO service_role;

DROP POLICY IF EXISTS "Staging access restricted to service_role" ON public.movies_staging;
CREATE POLICY "Staging access restricted to service_role" ON public.movies_staging FOR ALL TO service_role USING (true);

DROP POLICY IF EXISTS "People staging access restricted to service_role" ON public.people_staging;
CREATE POLICY "People staging access restricted to service_role" ON public.people_staging FOR ALL TO service_role USING (true);

-- 6.3. Políticas RLS y DCL consolidadas para la tabla 'user_movie_entries'
-- Optimización: (select auth.uid()) se evalúa como InitPlan (1 sola vez por consulta)
REVOKE ALL ON TABLE public.user_movie_entries FROM anon;
REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE public.user_movie_entries FROM authenticated;

DROP POLICY IF EXISTS "Los usuarios pueden gestionar sus propias entradas" ON public.user_movie_entries;

CREATE POLICY "Los usuarios pueden gestionar sus propias entradas"
ON public.user_movie_entries FOR ALL
TO authenticated
USING ( (select auth.uid()) = user_id )
WITH CHECK ( (select auth.uid()) = user_id );

-- 6.4. Función RPC para Baja y Supresión Definitiva de Cuenta (RGPD Art. 17)
-- Permite al usuario autenticado eliminar su propia cuenta de forma segura y atómica.
-- La eliminación en auth.users propaga automáticamente ON DELETE CASCADE a public.user_movie_entries.
CREATE OR REPLACE FUNCTION public.delete_user_account()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_user_id uuid;
BEGIN
    v_user_id := auth.uid();
    
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Usuario no autenticado';
    END IF;

    -- Eliminar registro en auth.users (cascada automática a user_movie_entries)
    DELETE FROM auth.users WHERE id = v_user_id;
END;
$$;

-- Restricción de privilegios: Revocado de anon/public, exclusivo para usuarios autenticados
REVOKE EXECUTE ON FUNCTION public.delete_user_account() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.delete_user_account() TO authenticated;

-- =================================================================
-- PASO 7: INGESTA TRANSACCIONAL DIFERENCIAL ETL (PROCESS_STAGING_DATA)
-- =================================================================
-- Pipeline transaccional idempotente:
-- 1. Bloqueo transaccional de exclusión mutua (pg_advisory_xact_lock).
-- 2. Poblado de entidades base con filtro de admisión (show IS TRUE).
-- 3. Actualización diferencial de personas VIPs (biografías, componentes).
-- 4. Purga de películas retiradas (show IS FALSE) y dependencias N:M en cascada.
-- 5. UPSERT diferencial en catálogo movies con detección de cambios reales.
-- 6. Reconciliación N:M mediante tabla temporal y reagregación lineal O(N).
-- 7. Purga automática de personas huérfanas no VIP.

CREATE OR REPLACE FUNCTION public.process_staging_data()
RETURNS json
LANGUAGE plpgsql
SET search_path = pg_catalog, public, extensions, pg_temp
AS $function$
DECLARE
    sync_timestamp TIMESTAMP WITH TIME ZONE := NOW();
    affected_movie_ids INT[];
    people_modified_count INT := 0;
    people_purged_count INT := 0;
    movies_deleted_count INT := 0;
BEGIN
    -- 1. BLOQUEO TRANSACCIONAL DE EXCLUSIÓN MUTUA
    -- Evita que dos sincronizaciones de staging se ejecuten concurrentemente
    PERFORM pg_advisory_xact_lock(hashtext('videoclub_staging_sync'));

    -- 2. POBLAR Y ENRIQUECER CATÁLOGOS BASE DESDE STAGING
    -- Solo se extraen entidades de películas formalmente admitidas en el catálogo (show IS TRUE)
    INSERT INTO public.genres (name)
    SELECT DISTINCT TRIM(g.name) FROM public.movies_staging s, UNNEST(STRING_TO_ARRAY(s.genre, ',')) AS g(name)
    WHERE s.show IS TRUE AND s.genre IS NOT NULL AND TRIM(g.name) <> '' ON CONFLICT (name) DO NOTHING;

    -- Directores y actores desde movies_staging
    INSERT INTO public.people (name, type)
    SELECT DISTINCT TRIM(d.name), 'D' FROM public.movies_staging s, UNNEST(STRING_TO_ARRAY(s.directors, ',')) AS d(name)
    WHERE s.show IS TRUE AND s.directors IS NOT NULL AND TRIM(d.name) <> ''
    ON CONFLICT (name) DO UPDATE SET type = CASE WHEN public.people.type = 'A' THEN 'AD' ELSE public.people.type END;

    INSERT INTO public.people (name, type)
    SELECT DISTINCT TRIM(a.name), 'A' FROM public.movies_staging s, UNNEST(STRING_TO_ARRAY(s.actors, ',')) AS a(name)
    WHERE s.show IS TRUE AND s.actors IS NOT NULL AND TRIM(a.name) <> '' AND s.actors <> '(A)'
    ON CONFLICT (name) DO UPDATE SET type = CASE WHEN public.people.type = 'D' THEN 'DA' ELSE public.people.type END;

    -- Inserción / Upsert de personas desde people_staging (soporta tipos A, D, AD, DA y preserva VIP)
    INSERT INTO public.people (name, type, vip)
    SELECT DISTINCT
        TRIM(p.name),
        COALESCE(NULLIF(UPPER(TRIM(p.type)), ''), 'A'),
        COALESCE(
            CASE 
                WHEN TRIM(p.vip::text) IN ('true', 't', 'TRUE') THEN 1
                WHEN TRIM(p.vip::text) IN ('false', 'f', 'FALSE') THEN 0
                ELSE public.to_integer_safe(p.vip::text)
            END,
            0
        )
    FROM public.people_staging p
    WHERE p.name IS NOT NULL AND TRIM(p.name) <> ''
    ON CONFLICT (name) DO UPDATE SET 
        type = CASE
            WHEN EXCLUDED.type = 'D' AND public.people.type = 'A' THEN 'AD'
            WHEN EXCLUDED.type = 'A' AND public.people.type = 'D' THEN 'DA'
            WHEN EXCLUDED.type IN ('A', 'D', 'AD', 'DA') THEN EXCLUDED.type
            ELSE public.people.type
        END,
        vip = CASE 
            WHEN EXCLUDED.vip <> 0 THEN EXCLUDED.vip 
            ELSE public.people.vip 
        END;

    -- 3. ACTUALIZACIÓN DIFERENCIAL COMPLETA DE PERSONAS (people_staging lleva todas las columnas)
    WITH dedup_people AS (
        SELECT DISTINCT ON (public.unaccent_immutable(lower(trim(p.name))))
            TRIM(p.name) AS name,
            public.unaccent_immutable(lower(trim(p.name))) AS p_name_norm,
            public.to_date_safe(p.birthday) AS birthday_date,
            public.to_date_safe(p.deathday) AS deathday_date,
            NULLIF(TRIM(p.place_of_birth), '') AS place_of_birth,
            c.id AS resolved_country_id,
            NULLIF(TRIM(p.titulo_bio), '') AS titulo_bio,
            NULLIF(TRIM(p.biography), '') AS biography,
            NULLIF(TRIM(p.components), '') AS components,
            UPPER(TRIM(p.type)) AS staging_type,
            NULLIF(TRIM(p.vip::text), '') AS vip_raw
        FROM public.people_staging p
        LEFT JOIN public.countries c 
            ON (c.id = CASE WHEN TRIM(p.country_id) ~ '^[0-9]{1,5}$' THEN TRIM(p.country_id)::int END)
            OR c.code = UPPER(TRIM(p.country_id)) 
            OR c.name_norm = public.unaccent_immutable(LOWER(TRIM(p.country_id)))
        WHERE p.name IS NOT NULL AND TRIM(p.name) <> ''
        ORDER BY public.unaccent_immutable(lower(trim(p.name)))
    ),
    resolved_people AS (
        SELECT
            dp.*,
            CASE
                WHEN dp.vip_raw IN ('true', 't', 'TRUE') THEN 1
                WHEN dp.vip_raw IN ('false', 'f', 'FALSE') THEN 0
                ELSE public.to_integer_safe(dp.vip_raw)
            END AS resolved_vip
        FROM dedup_people dp
    )
    UPDATE public.people p
    SET
        birthday = src.birthday_date,
        deathday = src.deathday_date,
        place_of_birth = src.place_of_birth,
        country_id = src.resolved_country_id,
        titulo_bio = src.titulo_bio,
        biography = src.biography,
        components = src.components,
        vip = COALESCE(src.resolved_vip, p.vip),
        type = CASE
            WHEN src.staging_type = 'D' AND p.type = 'A' THEN 'AD'
            WHEN src.staging_type = 'A' AND p.type = 'D' THEN 'DA'
            WHEN src.staging_type IN ('A', 'D', 'AD', 'DA') THEN src.staging_type
            ELSE p.type
        END
    FROM resolved_people src
    WHERE p.name_norm = src.p_name_norm AND (
        p.birthday IS DISTINCT FROM src.birthday_date OR
        p.deathday IS DISTINCT FROM src.deathday_date OR
        p.place_of_birth IS DISTINCT FROM src.place_of_birth OR
        p.country_id IS DISTINCT FROM src.resolved_country_id OR
        p.titulo_bio IS DISTINCT FROM src.titulo_bio OR
        p.biography IS DISTINCT FROM src.biography OR
        p.components IS DISTINCT FROM src.components OR
        (src.resolved_vip IS NOT NULL AND p.vip IS DISTINCT FROM src.resolved_vip) OR
        p.type IS DISTINCT FROM (
            CASE
                WHEN src.staging_type = 'D' AND p.type = 'A' THEN 'AD'
                WHEN src.staging_type = 'A' AND p.type = 'D' THEN 'DA'
                WHEN src.staging_type IN ('A', 'D', 'AD', 'DA') THEN src.staging_type
                ELSE p.type
            END
        )
    );
    GET DIAGNOSTICS people_modified_count = ROW_COUNT;

    -- 3.5: PURGA DE PELÍCULAS RETIRADAS DEL CATÁLOGO (SHOW IS FALSE)
    -- Si una película en staging tiene show = false, se da de baja del catálogo activo
    -- y sus relaciones dependientes se eliminan automáticamente mediante ON DELETE CASCADE.
    DELETE FROM public.movies m
    USING public.movies_staging s
    WHERE m.id = public.to_integer_safe(s.id::TEXT)
      AND s.show IS FALSE;
    GET DIAGNOSTICS movies_deleted_count = ROW_COUNT;

    -- 4: UPSERT DIFERENCIAL DE PELÍCULAS (PUBLIC.MOVIES)
    -- Prioriza s.slug precargado en staging (normalizado) con fallback determinista title + year
    WITH upserted_movies AS (
        INSERT INTO public.movies (
            id, slug, relevance, title, year, year_end, type, fa_rating, fa_votes, imdb_rating, imdb_votes,
            original_title, country_id, minutes, synopsis, fa_id, imdb_id, last_synced_at, episodes, wikipedia, justwatch,
            genres_list, directors_list, actors_list, selections_list, studios_list
        )
        OVERRIDING SYSTEM VALUE
        SELECT
            public.to_integer_safe(s.id::TEXT),
            COALESCE(
                NULLIF(TRIM(BOTH '-' FROM regexp_replace(lower(public.unaccent_immutable(TRIM(COALESCE(s.slug, '')))), '[^a-z0-9]+', '-', 'g')), ''),
                TRIM(BOTH '-' FROM regexp_replace(lower(public.unaccent_immutable(s.title)) || '-' || COALESCE(public.to_integer_safe(s.year::TEXT)::TEXT, ''), '[^a-z0-9]+', '-', 'g'))
            ),
            COALESCE(public.to_integer_safe(s.relevance::TEXT), 99999), s.title, public.to_integer_safe(s.year::TEXT),
            public.to_integer_safe(s.year_end::TEXT), s.type, public.to_real_safe(s.fa_rating::TEXT), public.to_integer_safe(s.fa_votes::TEXT),
            public.to_real_safe(s.imdb_rating::TEXT), public.to_integer_safe(s.imdb_votes::TEXT),
            s.original_title, c.id, public.to_integer_safe(s.minutes::TEXT), s.synopsis, s.fa_id,
            s.imdb_id, sync_timestamp, public.to_integer_safe(s.episodes::TEXT), TRIM(s.wikipedia), TRIM(s.justwatch),
            s.genre, s.directors, CASE WHEN s.actors = '(A)' THEN '' ELSE s.actors END, s.collection, s.studio
        FROM public.movies_staging s
        LEFT JOIN public.countries c
            ON c.name_norm = public.unaccent_immutable(lower(trim(s.country)))
            OR c.code = upper(trim(s.country))
        WHERE public.to_integer_safe(s.id::TEXT) IS NOT NULL AND s.show IS TRUE
        ON CONFLICT (id) DO UPDATE SET
            slug = EXCLUDED.slug,
            relevance = COALESCE(EXCLUDED.relevance, movies.relevance), title = EXCLUDED.title, year = EXCLUDED.year, year_end = EXCLUDED.year_end, type = EXCLUDED.type,
            fa_rating = EXCLUDED.fa_rating, fa_votes = EXCLUDED.fa_votes, imdb_rating = EXCLUDED.imdb_rating, imdb_votes = EXCLUDED.imdb_votes,
            original_title = EXCLUDED.original_title, country_id = EXCLUDED.country_id, minutes = EXCLUDED.minutes, synopsis = EXCLUDED.synopsis,
            fa_id = EXCLUDED.fa_id, imdb_id = EXCLUDED.imdb_id, last_synced_at = sync_timestamp,
            episodes = EXCLUDED.episodes, wikipedia = EXCLUDED.wikipedia, justwatch = EXCLUDED.justwatch,
            genres_list = EXCLUDED.genres_list, directors_list = EXCLUDED.directors_list, actors_list = EXCLUDED.actors_list,
            selections_list = EXCLUDED.selections_list, studios_list = EXCLUDED.studios_list
        WHERE
            movies.slug IS DISTINCT FROM EXCLUDED.slug OR
            movies.relevance IS DISTINCT FROM EXCLUDED.relevance OR
            movies.title IS DISTINCT FROM EXCLUDED.title OR
            movies.year IS DISTINCT FROM EXCLUDED.year OR
            movies.year_end IS DISTINCT FROM EXCLUDED.year_end OR
            movies.type IS DISTINCT FROM EXCLUDED.type OR
            movies.fa_rating IS DISTINCT FROM EXCLUDED.fa_rating OR
            movies.fa_votes IS DISTINCT FROM EXCLUDED.fa_votes OR
            movies.imdb_rating IS DISTINCT FROM EXCLUDED.imdb_rating OR
            movies.imdb_votes IS DISTINCT FROM EXCLUDED.imdb_votes OR
            movies.original_title IS DISTINCT FROM EXCLUDED.original_title OR
            movies.country_id IS DISTINCT FROM EXCLUDED.country_id OR
            movies.minutes IS DISTINCT FROM EXCLUDED.minutes OR
            movies.synopsis IS DISTINCT FROM EXCLUDED.synopsis OR
            movies.fa_id IS DISTINCT FROM EXCLUDED.fa_id OR
            movies.imdb_id IS DISTINCT FROM EXCLUDED.imdb_id OR
            movies.episodes IS DISTINCT FROM EXCLUDED.episodes OR
            movies.wikipedia IS DISTINCT FROM EXCLUDED.wikipedia OR
            movies.justwatch IS DISTINCT FROM EXCLUDED.justwatch OR
            movies.genres_list IS DISTINCT FROM EXCLUDED.genres_list OR
            movies.directors_list IS DISTINCT FROM EXCLUDED.directors_list OR
            movies.actors_list IS DISTINCT FROM EXCLUDED.actors_list OR
            movies.selections_list IS DISTINCT FROM EXCLUDED.selections_list OR
            movies.studios_list IS DISTINCT FROM EXCLUDED.studios_list
        RETURNING id
    )
    SELECT array_agg(id) INTO affected_movie_ids FROM upserted_movies;

    -- 5: RECONCILIACIÓN N:M CON TABLA TEMPORAL Y PRE-AGREGACIÓN LINEAL
    IF affected_movie_ids IS NOT NULL AND array_length(affected_movie_ids, 1) > 0 THEN
        -- Asegurar reentrancia idempotente si la tabla ya existiera en la misma sesión
        DROP TABLE IF EXISTS tmp_affected_staging;

        -- Creamos tabla temporal de trabajo con las películas afectadas para evitar múltiples escaneos a staging
        CREATE TEMP TABLE tmp_affected_staging ON COMMIT DROP AS
        SELECT s.*, m.id AS movie_id
        FROM public.movies_staging s
        JOIN public.movies m ON public.to_integer_safe(s.id::TEXT) = m.id
        WHERE m.id = ANY(affected_movie_ids);

        -- Indexación y estadísticas para acelerar los cruces relacionales posteriores
        CREATE INDEX IF NOT EXISTS idx_tmp_affected_staging_movie_id ON tmp_affected_staging(movie_id);
        ANALYZE tmp_affected_staging;

        -- Inserciones desde tabla temporal
        INSERT INTO public.movie_genres (movie_id, genre_id)
        SELECT t.movie_id, g.id
        FROM tmp_affected_staging t
        CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(t.genre, ',')) AS genre_name(name)
        JOIN public.genres g ON g.name = TRIM(genre_name.name)
        ON CONFLICT (movie_id, genre_id) DO NOTHING;

        INSERT INTO public.movie_directors (movie_id, director_id, ordinality)
        SELECT DISTINCT ON (t.movie_id, d.id) t.movie_id, d.id, director_name.ordinality
        FROM tmp_affected_staging t
        CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(REPLACE(t.directors, ', ', ','), ',')) WITH ORDINALITY AS director_name(name, ordinality)
        JOIN public.people d ON d.name = TRIM(director_name.name)
        ORDER BY t.movie_id, d.id, director_name.ordinality ASC
        ON CONFLICT (movie_id, director_id) DO UPDATE SET ordinality = EXCLUDED.ordinality;

        INSERT INTO public.movie_actors (movie_id, actor_id, ordinality)
        SELECT DISTINCT ON (t.movie_id, a.id) t.movie_id, a.id, actor_name.ordinality
        FROM tmp_affected_staging t
        CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(REPLACE(t.actors, ', ', ','), ',')) WITH ORDINALITY AS actor_name(name, ordinality)
        JOIN public.people a ON a.name = TRIM(actor_name.name)
        WHERE t.actors <> '(A)'
        ORDER BY t.movie_id, a.id, actor_name.ordinality ASC
        ON CONFLICT (movie_id, actor_id) DO UPDATE SET ordinality = EXCLUDED.ordinality;

        INSERT INTO public.movie_selections (movie_id, selection_id)
        SELECT t.movie_id, c.id
        FROM tmp_affected_staging t
        CROSS JOIN LATERAL REGEXP_SPLIT_TO_TABLE(NULLIF(TRIM(t.collection), ''), '') AS sel_code(code)
        JOIN public.selections c ON c.letter = UPPER(TRIM(sel_code.code))
        ON CONFLICT (movie_id, selection_id) DO NOTHING;

        INSERT INTO public.movie_studios (movie_id, studio_id)
        SELECT t.movie_id, st.id
        FROM tmp_affected_staging t
        CROSS JOIN LATERAL REGEXP_SPLIT_TO_TABLE(NULLIF(TRIM(t.studio), ''), '') AS stu_code(code)
        JOIN public.studios st ON st.letter = UPPER(TRIM(stu_code.code))
        ON CONFLICT (movie_id, studio_id) DO NOTHING;

        -- Borrados diferenciales desde tabla temporal
        DELETE FROM public.movie_genres mg
        WHERE mg.movie_id = ANY(affected_movie_ids)
          AND NOT EXISTS (
            SELECT 1 FROM tmp_affected_staging t
            CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(t.genre, ',')) AS g_name(name)
            JOIN public.genres g ON g.name = TRIM(g_name.name)
            WHERE t.movie_id = mg.movie_id AND g.id = mg.genre_id
          );

        DELETE FROM public.movie_directors md
        WHERE md.movie_id = ANY(affected_movie_ids)
          AND NOT EXISTS (
            SELECT 1 FROM tmp_affected_staging t
            CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(REPLACE(t.directors, ', ', ','), ',')) AS d_name(name)
            JOIN public.people d ON d.name = TRIM(d_name.name)
            WHERE t.movie_id = md.movie_id AND d.id = md.director_id
          );

        DELETE FROM public.movie_actors ma
        WHERE ma.movie_id = ANY(affected_movie_ids)
          AND NOT EXISTS (
            SELECT 1 FROM tmp_affected_staging t
            CROSS JOIN LATERAL UNNEST(STRING_TO_ARRAY(REPLACE(t.actors, ', ', ','), ',')) AS a_name(name)
            JOIN public.people a ON a.name = TRIM(a_name.name)
            WHERE t.movie_id = ma.movie_id AND a.id = ma.actor_id
          );

        DELETE FROM public.movie_selections ms
        WHERE ms.movie_id = ANY(affected_movie_ids)
          AND NOT EXISTS (
            SELECT 1 FROM tmp_affected_staging t
            CROSS JOIN LATERAL REGEXP_SPLIT_TO_TABLE(NULLIF(TRIM(t.collection), ''), '') AS s_code(code)
            JOIN public.selections sel ON sel.letter = UPPER(TRIM(s_code.code))
            WHERE t.movie_id = ms.movie_id AND sel.id = ms.selection_id
          );

        DELETE FROM public.movie_studios mst
        WHERE mst.movie_id = ANY(affected_movie_ids)
          AND NOT EXISTS (
            SELECT 1 FROM tmp_affected_staging t
            CROSS JOIN LATERAL REGEXP_SPLIT_TO_TABLE(NULLIF(TRIM(t.studio), ''), '') AS stu_code(code)
            JOIN public.studios stu ON stu.letter = UPPER(TRIM(stu_code.code))
            WHERE t.movie_id = mst.movie_id AND stu.id = mst.studio_id
          );

        -- Reagregación lineal sin producto cartesiano
        WITH agg_genres AS (
            SELECT mg.movie_id, STRING_AGG(g.name, ', ' ORDER BY g.name) AS genres
            FROM public.movie_genres mg
            JOIN public.genres g ON mg.genre_id = g.id
            WHERE mg.movie_id = ANY(affected_movie_ids)
            GROUP BY mg.movie_id
        ),
        agg_directors AS (
            SELECT movie_id, STRING_AGG(director_name, ', ' ORDER BY min_ordinality) AS directors
            FROM (
                SELECT md.movie_id, d.name AS director_name, MIN(md.ordinality) AS min_ordinality
                FROM public.movie_directors md
                JOIN public.people d ON md.director_id = d.id
                WHERE md.movie_id = ANY(affected_movie_ids)
                GROUP BY md.movie_id, d.name
            ) unique_dirs
            GROUP BY movie_id
        ),
        agg_actors AS (
            SELECT movie_id, STRING_AGG(actor_name, ', ' ORDER BY min_ordinality) AS actors
            FROM (
                SELECT ma.movie_id, a.name AS actor_name, MIN(ma.ordinality) AS min_ordinality
                FROM public.movie_actors ma
                JOIN public.people a ON ma.actor_id = a.id
                WHERE ma.movie_id = ANY(affected_movie_ids)
                GROUP BY ma.movie_id, a.name
            ) unique_acts
            GROUP BY movie_id
        ),
        agg_selections AS (
            SELECT ms.movie_id, STRING_AGG(DISTINCT sel.code, ',' ORDER BY sel.code) AS selections
            FROM public.movie_selections ms
            JOIN public.selections sel ON ms.selection_id = sel.id
            WHERE ms.movie_id = ANY(affected_movie_ids)
            GROUP BY ms.movie_id
        ),
        agg_studios AS (
            SELECT mst.movie_id, STRING_AGG(DISTINCT stu.code, ',' ORDER BY stu.code) AS studios
            FROM public.movie_studios mst
            JOIN public.studios stu ON mst.studio_id = stu.id
            WHERE mst.movie_id = ANY(affected_movie_ids)
            GROUP BY mst.movie_id
        )
        UPDATE public.movies m
        SET
            genres_list = COALESCE(ag.genres, ''),
            directors_list = COALESCE(ad.directors, ''),
            actors_list = COALESCE(aa.actors, ''),
            selections_list = ags.selections,
            studios_list = astu.studios
        FROM (SELECT unnest(affected_movie_ids) AS id) aff
        LEFT JOIN agg_genres ag ON ag.movie_id = aff.id
        LEFT JOIN agg_directors ad ON ad.movie_id = aff.id
        LEFT JOIN agg_actors aa ON aa.movie_id = aff.id
        LEFT JOIN agg_selections ags ON ags.movie_id = aff.id
        LEFT JOIN agg_studios astu ON astu.movie_id = aff.id
        WHERE m.id = aff.id
          AND (
              m.genres_list IS DISTINCT FROM COALESCE(ag.genres, '') OR
              m.directors_list IS DISTINCT FROM COALESCE(ad.directors, '') OR
              m.actors_list IS DISTINCT FROM COALESCE(aa.actors, '') OR
              m.selections_list IS DISTINCT FROM ags.selections OR
              m.studios_list IS DISTINCT FROM astu.studios
          );
    END IF;

    -- 6: PURGA AUTOMÁTICA DE PERSONAS HUÉRFANAS NO VIP
    -- Elimina registros de personas (actores/directores) que hayan quedado sin películas asociadas
    -- tras correcciones o bajas en el catálogo, preservando siempre entidades VIP o editoriales.
    DELETE FROM public.people p
    WHERE p.vip = 0
      AND NOT EXISTS (SELECT 1 FROM public.movie_actors ma WHERE ma.actor_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM public.movie_directors md WHERE md.director_id = p.id);
    GET DIAGNOSTICS people_purged_count = ROW_COUNT;

    -- 7: RETORNO INFORMATIVO DE LA INGESTA DIFERENCIAL
    RETURN json_build_object(
        'movies_affected', COALESCE(array_length(affected_movie_ids, 1), 0),
        'movies_deleted', movies_deleted_count,
        'people_affected', people_modified_count,
        'people_purged', people_purged_count,
        'has_changes', (COALESCE(array_length(affected_movie_ids, 1), 0) > 0 OR movies_deleted_count > 0 OR people_modified_count > 0 OR people_purged_count > 0),
        'synced_at', sync_timestamp
    );
END;
$function$;

-- 7.2. Permisos de ejecución de la ingesta (exclusivo para service_role)
REVOKE ALL ON FUNCTION public.process_staging_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_staging_data() TO service_role;

-- =================================================================
-- PASO 8: POBLADO DE SINÓNIMOS Y PRECOMPUTACIÓN DE TSQUERY (GÉNEROS)
-- =================================================================
-- 8.1. Columna de TSQuery precomputada para aceleración O(1) de búsquedas y exclusiones
ALTER TABLE public.genres ADD COLUMN IF NOT EXISTS genre_tsquery tsquery;

-- 8.2. Poblado determinista, atómico e idempotente de `genres.synonyms` para los 21 géneros oficiales.
UPDATE public.genres AS g
SET synonyms = v.synonyms
FROM (
    VALUES
        ('Acción', ARRAY['action', 'adrenalina']),
        ('Animación', ARRAY['animation', 'animado', 'dibujos', 'cgi']),
        ('Aventuras', ARRAY['adventure', 'aventura', 'epico']),
        ('Bélico', ARRAY['war', 'guerra', 'belica', 'belico']),
        ('Biografía', ARRAY['biography', 'biografico', 'biografica', 'biopic']),
        ('Noir', ARRAY['filmnoir', 'film-noir', 'negro', 'neo-noir', 'cine negro']),
        ('Comedia', ARRAY['comedy', 'humor', 'comico']),
        ('Crimen', ARRAY['crime', 'policiaco', 'policial', 'criminal', 'delito', 'mafia']),
        ('Deporte', ARRAY['sport', 'deportes']),
        ('Documental', ARRAY['documentary']),
        ('Drama', ARRAY['dramatico']),
        ('Familiar', ARRAY['family', 'infantil']),
        ('Fantasía', ARRAY['fantasy', 'fantastico']),
        ('Histórico', ARRAY['history', 'historia', 'epoca']),
        ('Intriga', ARRAY['mystery', 'misterio', 'enigma', 'investigacion']),
        ('Música', ARRAY['music', 'musical', 'canciones']),
        ('Romance', ARRAY['romance', 'love', 'romantico', 'romantica', 'amor']),
        ('Sci-Fi', ARRAY['scifi', 'sci-fi', 'ciencia-ficcion', 'ciencia ficcion', 'futurista', 'distopia']),
        ('Terror', ARRAY['horror', 'miedo']),
        ('Thriller', ARRAY['suspense', 'psicologico', 'tension']),
        ('Western', ARRAY['western', 'oeste', 'vaqueros'])
) AS v(name, synonyms)
WHERE g.name = v.name AND g.synonyms IS DISTINCT FROM v.synonyms;

-- 8.3. Precomputación y compilación atómica de `genre_tsquery` (OR de nombre canónico + sinónimos)
WITH expected_tsquery AS (
    SELECT
        g.id,
        (
            SELECT string_agg(plainto_tsquery('spanish', replace(public.unaccent_immutable(lower(t)), 'sci-fi', 'scifi'))::text, ' | ')::tsquery
            FROM unnest(array_append(g.synonyms, g.name)) t
            WHERE t IS NOT NULL AND trim(t) <> ''
        ) AS ts
    FROM public.genres g
)
UPDATE public.genres g
SET genre_tsquery = e.ts
FROM expected_tsquery e
WHERE g.id = e.id
  AND g.genre_tsquery IS DISTINCT FROM e.ts;

-- =================================================================
-- PASO 9: OBSERVABILIDAD Y TELEMETRÍA (pg_stat_statements)
-- =================================================================
-- Consultas prefabricadas para monitorizar el rendimiento de la base de datos
-- y auditar cuellos de botella en la RPC `search_movies_offset`.

-- 9.1. Vista de Diagnóstico: Top 10 Consultas con Mayor Tiempo Medio
-- Identifica qué combinaciones de filtros o queries tardan más por ejecución.
CREATE OR REPLACE VIEW public.view_slow_queries
WITH (security_invoker = true) AS
SELECT 
    round(mean_exec_time::numeric, 2) AS tiempo_medio_ms,
    round(total_exec_time::numeric, 2) AS tiempo_total_ms,
    calls AS veces_ejecutada,
    round((100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0))::numeric, 1) AS hit_ratio_pct,
    query
FROM extensions.pg_stat_statements
ORDER BY mean_exec_time DESC
LIMIT 10;

-- 9.2. Vista de Diagnóstico: Top 10 Consultas que más CPU Acumulan
-- Identifica las consultas con mayor impacto total en los recursos del servidor.
CREATE OR REPLACE VIEW public.view_top_cpu_queries
WITH (security_invoker = true) AS
SELECT 
    round(total_exec_time::numeric, 2) AS tiempo_total_ms,
    calls AS veces_ejecutada,
    round(mean_exec_time::numeric, 2) AS tiempo_medio_ms,
    round((100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0))::numeric, 1) AS hit_ratio_pct,
    query
FROM extensions.pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 10;

-- 9.3. Hardening y Permisos de Visualización (Principio de Menor Privilegio)
REVOKE ALL ON public.view_slow_queries FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.view_top_cpu_queries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.view_slow_queries TO service_role;
GRANT SELECT ON public.view_top_cpu_queries TO service_role;

-- GUÍA DE MANTENIMIENTO:
-- 1. Consultar lentitud de search_movies_offset:
--    SELECT * FROM public.view_slow_queries WHERE query ILIKE '%search_movies_offset%';
--
-- 2. Resetear estadísticas tras crear índices nuevos:
--    SELECT extensions.pg_stat_statements_reset();
