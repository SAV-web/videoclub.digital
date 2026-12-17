-- =========================================================================
-- FUNCIÓN RPC: public.get_featured_people (Escaparate Inicial / Efemérides)
-- =========================================================================
-- Devuelve hasta `p_limit` (por defecto 12) figuras VIP con retrato verificado
-- (`thumbhash_st IS NOT NULL`) para la tira de directores y figuras destacadas:
--   1. Prioriza efemérides del día (cumpleaños en `p_date`, máx. 6, por `vip ASC`,
--      excluyendo duplas/colectivos con `components` informado).
--   2. Completa el resto de forma determinista por fecha usando `md5(slug:YYYY-MM-DD)`
--      sobre el pool top editorial (`vip BETWEEN 1 AND 350`).
-- =========================================================================

CREATE OR REPLACE FUNCTION public.get_featured_people(
    p_date date DEFAULT NULL,
    p_limit integer DEFAULT 12
)
RETURNS TABLE (
    id integer,
    name text,
    slug text,
    type text,
    vip smallint,
    birthday date,
    deathday date,
    thumbhash_st text,
    is_birthday boolean
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
    WITH params AS (
        SELECT
            COALESCE(p_date, (pg_catalog.now() AT TIME ZONE 'Europe/Madrid')::date) AS ref_date,
            GREATEST(1, LEAST(COALESCE(p_limit, 12), 24)) AS max_rows
    ),
    birthdays AS (
        SELECT
            p.id,
            p.name,
            p.slug,
            p.type,
            p.vip,
            p.birthday,
            p.deathday,
            p.thumbhash_st,
            true AS is_birthday,
            0 AS priority_group,
            p.vip::integer AS sort_num,
            ''::text AS sort_hash
        FROM public.people p
        CROSS JOIN params pr
        WHERE p.vip > 0
          AND p.thumbhash_st IS NOT NULL
          AND p.birthday IS NOT NULL
          AND (p.components IS NULL OR pg_catalog.btrim(p.components) = '')
          AND EXTRACT(MONTH FROM p.birthday) = EXTRACT(MONTH FROM pr.ref_date)
          AND EXTRACT(DAY FROM p.birthday) = EXTRACT(DAY FROM pr.ref_date)
        ORDER BY p.vip ASC
        LIMIT (SELECT LEAST(max_rows, 6) FROM params)
    ),
    fallback_pool AS (
        SELECT
            p.id,
            p.name,
            p.slug,
            p.type,
            p.vip,
            p.birthday,
            p.deathday,
            p.thumbhash_st,
            false AS is_birthday,
            1 AS priority_group,
            0 AS sort_num,
            pg_catalog.md5(p.slug || ':' || pg_catalog.to_char(pr.ref_date, 'YYYY-MM-DD')) AS sort_hash
        FROM public.people p
        CROSS JOIN params pr
        WHERE p.vip BETWEEN 1 AND 350
          AND p.thumbhash_st IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM birthdays b WHERE b.id = p.id)
        ORDER BY pg_catalog.md5(p.slug || ':' || pg_catalog.to_char(pr.ref_date, 'YYYY-MM-DD'))
        LIMIT (SELECT max_rows FROM params)
    )
    SELECT
        c.id,
        c.name,
        c.slug,
        c.type,
        c.vip,
        c.birthday,
        c.deathday,
        c.thumbhash_st,
        c.is_birthday
    FROM (
        SELECT * FROM birthdays
        UNION ALL
        SELECT * FROM fallback_pool
    ) c
    ORDER BY c.priority_group ASC, c.sort_num ASC, c.sort_hash ASC
    LIMIT (SELECT max_rows FROM params);
$function$;

REVOKE ALL ON FUNCTION public.get_featured_people(date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_featured_people(date, integer) TO anon, authenticated, service_role;
