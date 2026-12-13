-- =========================================================================
-- FUNCIÓN RPC: public.get_person_collaborators (PERF-09 / DB-10)
-- =========================================================================
-- Devuelve únicamente los nombres únicos de directores y actores que
-- comparten al menos una película con el director/actor indicado (~2-15 KB)
-- evitando descargar páginas completas de fichas (160-250 KB) en segundo plano.
-- =========================================================================

CREATE OR REPLACE FUNCTION public.get_person_collaborators(
    p_role text,
    p_name text
)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
    v_role text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_role, '')));
    v_name text := pg_catalog.btrim(COALESCE(p_name, ''));
    v_norm text;
    v_slug text;
    v_alnum text;
    v_tsquery tsquery;
    v_names text[];
    v_result json;
BEGIN
    IF v_role NOT IN ('director', 'actor') OR pg_catalog.length(v_name) = 0 OR pg_catalog.length(v_name) > 100 THEN
        RETURN pg_catalog.json_build_object('directors', '[]'::json, 'actors', '[]'::json);
    END IF;

    v_norm := public.unaccent_immutable(pg_catalog.lower(v_name));
    v_slug := pg_catalog.btrim(pg_catalog.regexp_replace(v_norm, '[^a-z0-9]+', '-', 'g'), '-');
    v_alnum := pg_catalog.regexp_replace(v_norm, '[^a-z0-9]', '', 'g');

    IF v_role = 'director' THEN
        SELECT pg_catalog.string_agg(pg_catalog.websearch_to_tsquery('simple', '"' || public.unaccent_immutable(d_name) || '"')::text, ' | ')::tsquery,
               pg_catalog.array_agg(pg_catalog.lower(public.unaccent_immutable(pg_catalog.btrim(d_name))))
        INTO v_tsquery, v_names
        FROM (
            SELECT d.name AS d_name
            FROM public.people d
            WHERE d.type IN ('D', 'DA', 'AD')
              AND (
                   d.slug = v_slug
                OR d.name_norm = v_norm
                OR pg_catalog.regexp_replace(d.name_norm, '[^a-z0-9]', '', 'g') = v_alnum
              )
            UNION
            SELECT d.name AS d_name
            FROM public.people d
            WHERE d.type IN ('D', 'DA', 'AD')
              AND d.components IS NOT NULL
              AND EXISTS (
                  SELECT 1
                  FROM pg_catalog.unnest(pg_catalog.string_to_array(d.components, ',')) comp(name)
                  WHERE public.unaccent_immutable(pg_catalog.lower(pg_catalog.btrim(comp.name))) = v_norm
                     OR pg_catalog.regexp_replace(public.unaccent_immutable(pg_catalog.lower(pg_catalog.btrim(comp.name))), '[^a-z0-9]', '', 'g') = v_alnum
              )
            UNION
            SELECT v_name
        ) alias_dirs;

        WITH matched AS (
            SELECT m.directors_list, m.actors_list
            FROM public.movies m
            WHERE m.directors_tsv @@ v_tsquery
              AND EXISTS (
                  SELECT 1 FROM pg_catalog.unnest(pg_catalog.string_to_array(m.directors_list, ',')) d_elem
                  WHERE pg_catalog.lower(public.unaccent_immutable(pg_catalog.btrim(d_elem))) = ANY(v_names)
              )
        )
        SELECT pg_catalog.json_build_object(
            'directors', COALESCE((
                SELECT pg_catalog.json_agg(DISTINCT pg_catalog.btrim(x))
                FROM matched, pg_catalog.unnest(pg_catalog.string_to_array(COALESCE(directors_list, ''), ',')) x
                WHERE pg_catalog.btrim(x) <> ''
            ), '[]'::json),
            'actors', COALESCE((
                SELECT pg_catalog.json_agg(DISTINCT pg_catalog.btrim(x))
                FROM matched, pg_catalog.unnest(pg_catalog.string_to_array(COALESCE(actors_list, ''), ',')) x
                WHERE pg_catalog.btrim(x) <> ''
            ), '[]'::json)
        )
        INTO v_result;
    ELSE
        SELECT pg_catalog.string_agg(pg_catalog.websearch_to_tsquery('simple', '"' || public.unaccent_immutable(a_name) || '"')::text, ' | ')::tsquery,
               pg_catalog.array_agg(pg_catalog.lower(public.unaccent_immutable(pg_catalog.btrim(a_name))))
        INTO v_tsquery, v_names
        FROM (
            SELECT a.name AS a_name
            FROM public.people a
            WHERE a.type IN ('A', 'AD', 'DA')
              AND (
                   a.slug = v_slug
                OR a.name_norm = v_norm
                OR pg_catalog.regexp_replace(a.name_norm, '[^a-z0-9]', '', 'g') = v_alnum
              )
            UNION
            SELECT v_name
        ) alias_acts;

        WITH matched AS (
            SELECT m.directors_list, m.actors_list
            FROM public.movies m
            WHERE m.actors_tsv @@ v_tsquery
              AND EXISTS (
                  SELECT 1 FROM pg_catalog.unnest(pg_catalog.string_to_array(m.actors_list, ',')) a_elem
                  WHERE pg_catalog.lower(public.unaccent_immutable(pg_catalog.btrim(a_elem))) = ANY(v_names)
              )
        )
        SELECT pg_catalog.json_build_object(
            'directors', COALESCE((
                SELECT pg_catalog.json_agg(DISTINCT pg_catalog.btrim(x))
                FROM matched, pg_catalog.unnest(pg_catalog.string_to_array(COALESCE(directors_list, ''), ',')) x
                WHERE pg_catalog.btrim(x) <> ''
            ), '[]'::json),
            'actors', COALESCE((
                SELECT pg_catalog.json_agg(DISTINCT pg_catalog.btrim(x))
                FROM matched, pg_catalog.unnest(pg_catalog.string_to_array(COALESCE(actors_list, ''), ',')) x
                WHERE pg_catalog.btrim(x) <> ''
            ), '[]'::json)
        )
        INTO v_result;
    END IF;

    RETURN COALESCE(v_result, pg_catalog.json_build_object('directors', '[]'::json, 'actors', '[]'::json));
END;
$function$;

REVOKE ALL ON FUNCTION public.get_person_collaborators(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_person_collaborators(text, text) TO anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';
