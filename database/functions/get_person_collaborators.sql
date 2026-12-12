-- =========================================================================
-- FUNCIÓN RPC: public.get_person_collaborators (PERF-09)
-- =========================================================================
-- Devuelve únicamente los nombres únicos de directores y actores que
-- comparten al menos una película con el director/actor indicado (~2-8 KB)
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
    v_role text := lower(trim(COALESCE(p_role, '')));
    v_name text := trim(COALESCE(p_name, ''));
    v_tsquery tsquery;
    v_names text[];
    v_result json;
BEGIN
    IF v_role NOT IN ('director', 'actor') OR length(v_name) = 0 OR length(v_name) > 100 THEN
        RETURN json_build_object('directors', '[]'::json, 'actors', '[]'::json);
    END IF;

    IF v_role = 'director' THEN
        SELECT string_agg(websearch_to_tsquery('simple', '"' || public.unaccent_immutable(d_name) || '"')::text, ' | ')::tsquery,
               array_agg(lower(public.unaccent_immutable(trim(d_name))))
        INTO v_tsquery, v_names
        FROM (
            SELECT d.name AS d_name
            FROM public.people d
            WHERE d.type IN ('D', 'DA', 'AD')
              AND (
                   d.slug = public.unaccent_immutable(lower(regexp_replace(regexp_replace(v_name, '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '')))
                OR d.name_norm = public.unaccent_immutable(lower(v_name))
                OR regexp_replace(d.name_norm, '[^a-z0-9]', '', 'g') = regexp_replace(public.unaccent_immutable(lower(v_name)), '[^a-z0-9]', '', 'g')
              )
            UNION
            SELECT d.name AS d_name
            FROM public.people d
            WHERE d.type IN ('D', 'DA', 'AD')
              AND d.components IS NOT NULL
              AND EXISTS (
                  SELECT 1
                  FROM unnest(string_to_array(d.components, ',')) comp(name)
                  WHERE public.unaccent_immutable(lower(trim(comp.name))) = public.unaccent_immutable(lower(v_name))
                     OR regexp_replace(public.unaccent_immutable(lower(trim(comp.name))), '[^a-z0-9]', '', 'g') = regexp_replace(public.unaccent_immutable(lower(v_name)), '[^a-z0-9]', '', 'g')
              )
            UNION
            SELECT v_name
        ) alias_dirs;

        WITH matched AS (
            SELECT m.directors_list, m.actors_list
            FROM public.movies m
            WHERE m.directors_tsv @@ v_tsquery
              AND EXISTS (
                  SELECT 1 FROM unnest(string_to_array(m.directors_list, ',')) d_elem
                  WHERE lower(public.unaccent_immutable(trim(d_elem))) = ANY(v_names)
              )
        )
        SELECT json_build_object(
            'directors', COALESCE((
                SELECT json_agg(DISTINCT trim(x))
                FROM matched, unnest(string_to_array(COALESCE(directors_list, ''), ',')) x
                WHERE trim(x) <> ''
            ), '[]'::json),
            'actors', COALESCE((
                SELECT json_agg(DISTINCT trim(x))
                FROM matched, unnest(string_to_array(COALESCE(actors_list, ''), ',')) x
                WHERE trim(x) <> ''
            ), '[]'::json)
        )
        INTO v_result;
    ELSE
        SELECT string_agg(websearch_to_tsquery('simple', '"' || public.unaccent_immutable(a_name) || '"')::text, ' | ')::tsquery,
               array_agg(lower(public.unaccent_immutable(trim(a_name))))
        INTO v_tsquery, v_names
        FROM (
            SELECT a.name AS a_name
            FROM public.people a
            WHERE a.type IN ('A', 'AD', 'DA')
              AND (
                   a.slug = public.unaccent_immutable(lower(regexp_replace(regexp_replace(v_name, '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '')))
                OR a.name_norm = public.unaccent_immutable(lower(v_name))
                OR regexp_replace(a.name_norm, '[^a-z0-9]', '', 'g') = regexp_replace(public.unaccent_immutable(lower(v_name)), '[^a-z0-9]', '', 'g')
              )
            UNION
            SELECT v_name
        ) alias_acts;

        WITH matched AS (
            SELECT m.directors_list, m.actors_list
            FROM public.movies m
            WHERE m.actors_tsv @@ v_tsquery
              AND EXISTS (
                  SELECT 1 FROM unnest(string_to_array(m.actors_list, ',')) a_elem
                  WHERE lower(public.unaccent_immutable(trim(a_elem))) = ANY(v_names)
              )
        )
        SELECT json_build_object(
            'directors', COALESCE((
                SELECT json_agg(DISTINCT trim(x))
                FROM matched, unnest(string_to_array(COALESCE(directors_list, ''), ',')) x
                WHERE trim(x) <> ''
            ), '[]'::json),
            'actors', COALESCE((
                SELECT json_agg(DISTINCT trim(x))
                FROM matched, unnest(string_to_array(COALESCE(actors_list, ''), ',')) x
                WHERE trim(x) <> ''
            ), '[]'::json)
        )
        INTO v_result;
    END IF;

    RETURN COALESCE(v_result, json_build_object('directors', '[]'::json, 'actors', '[]'::json));
END;
$function$;

REVOKE ALL ON FUNCTION public.get_person_collaborators(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_person_collaborators(text, text) TO anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';
