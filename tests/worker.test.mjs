import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startViteSsrServer } from "./helpers/vite-ssr.mjs";
let VIP_SLUGS;
let SEO_CARD_CSS_FILENAME;
let SEO_MODAL_CSS_FILENAME;

const SUPABASE_STORAGE_URL = "https://wibygecgfczcvaqewleq.supabase.co/storage/v1/object/public";

const defaultEnv = {
  SUPABASE_URL: "https://wibygecgfczcvaqewleq.supabase.co",
  SUPABASE_ANON_KEY: "test-anon-key-abc",
};

let viteEnv;
let worker;
let seoTypesModule;

describe("cloudflare/worker.js (Edge Optimizer & Proxy Smoke Tests)", () => {
  let originalFetch;
  let originalCaches;
  let cacheStore;
  let fetchCalls;
  let defaultCtx;

  before(async () => {
    viteEnv = await startViteSsrServer([
      "/cloudflare/worker.js",
      "/cloudflare/seo/seo-types.js",
      "/cloudflare/seo/vip-manifest.js",
      "/cloudflare/seo/seo-card-css.js"
    ]);
    const workerModule = viteEnv.modules[0];
    const rawWorker = workerModule.default || workerModule;
    seoTypesModule = viteEnv.modules[1];
    VIP_SLUGS = viteEnv.modules[2].VIP_SLUGS;
    SEO_CARD_CSS_FILENAME = viteEnv.modules[3].SEO_CARD_CSS_FILENAME;
    SEO_MODAL_CSS_FILENAME = viteEnv.modules[3].SEO_MODAL_CSS_FILENAME;

    const originalWorkerFetch = rawWorker.fetch.bind(rawWorker);
    worker = {
      ...rawWorker,
      fetch: (request, env = {}, ctx) => {
        const mergedEnv = { ...defaultEnv, ...env };
        return originalWorkerFetch(request, mergedEnv, ctx);
      }
    };

    originalFetch = globalThis.fetch;
    originalCaches = globalThis.caches;
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
    await viteEnv?.close();
  });

  beforeEach(() => {
    cacheStore = new Map();
    fetchCalls = [];

    // Mock de Cloudflare Cache API (caches.default)
    globalThis.caches = {
      default: {
        match: async (request) => {
          const url = typeof request === "string" ? request : request.url;
          const cached = cacheStore.get(url);
          return cached ? cached.clone() : undefined;
        },
        put: async (request, response) => {
          const url = typeof request === "string" ? request : request.url;
          cacheStore.set(url, response.clone());
        },
        delete: async (request) => {
          const url = typeof request === "string" ? request : request.url;
          return cacheStore.delete(url);
        },
      },
    };

    // Mock del ExecutionContext de Cloudflare Workers
    defaultCtx = {
      waitUntil: (promise) => Promise.resolve(promise),
      passThroughOnException: () => {},
    };

    // Mock global de fetch para simular Supabase y GitHub Pages Origin
    globalThis.fetch = async (input, init = {}) => {
      const urlStr = typeof input === "string" ? input : input.url;
      fetchCalls.push({ url: urlStr, init });

      // 1. Simulación de Supabase REST API: Consulta de películas por slug
      if (urlStr.includes("/rest/v1/movies")) {
        if (urlStr.includes("slug=eq.server-error")) {
          return new Response("Internal Server Error", { status: 500 });
        }
        if (urlStr.includes("slug=eq.network-error")) {
          throw new Error("Connection reset by peer");
        }
        if (urlStr.includes("slug=eq.not-found")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (urlStr.includes("slug=eq.chernobyl-2019")) {
          const sampleSeries = {
            id: 200,
            title: "Chernobyl",
            original_title: "Chernobyl",
            slug: "chernobyl-2019",
            year: 2019,
            type: "SM",
            episodes: 5,
            minutes: 330,
            genres_list: "Drama, Historia",
            directors_list: "Johan Renck",
            actors_list: "Jared Harris, Stellan Skarsgård",
            studios_list: "hbo",
            synopsis: "En abril de 1986, la Central Nuclear de Chernóbil sufrió una gran explosión.",
            fa_rating: 8.4,
            fa_votes: 95000,
            imdb_rating: 9.3,
            imdb_votes: 850000,
            avg_rating: 8.9,
            countries: { name: "Estados Unidos", code: "US" }
          };
          return new Response(JSON.stringify([sampleSeries]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        const sampleMovie = {
          id: 10,
          title: "Cadena perpetua & Andy",
          original_title: "The Shawshank Redemption",
          slug: "cadena-perpetua-1994",
          year: 1994,
          type: "movie",
          genres_list: "Drama, Crimen",
          directors_list: "Frank Darabont",
          actors_list: "Tim Robbins, Morgan Freeman",
          studios_list: "warner",
          synopsis: "Andy Dufresne en la prisión de Shawshank <script>alert(1)</script>.",
          minutes: 142,
          fa_id: "https://www.filmaffinity.com/es/film161026.html",
          fa_rating: 8.6,
          fa_votes: 168000,
          imdb_id: "https://www.imdb.com/title/tt0111161/",
          imdb_rating: 9.3,
          imdb_votes: 2800000,
          avg_rating: 9.0,
          thumbhash_st: "data:image/webp;base64,samplethumbhashmovie",
          countries: { name: "Estados Unidos", code: "US" },
        };
        return new Response(JSON.stringify([sampleMovie]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // 1.B Simulación de Supabase RPC: search_movies_offset para taxonomías
      if (urlStr.includes("/rest/v1/rpc/search_movies_offset")) {
        let params = {};
        try { params = typeof init.body === "string" ? JSON.parse(init.body) : (init.body || {}); } catch (_) {}
        if (params.country_name === "EmptyCountry" || params.genre_name === "EmptyGenre") {
          return new Response(JSON.stringify({ total: 0, items: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (params.director_name === "Clint Eastwood") {
          return new Response(JSON.stringify({
            total: 1,
            items: [{
              id: 991,
              title: "Sin perdón",
              original_title: "Unforgiven",
              slug: "sin-perdon-1992",
              year: 1992,
              type: null,
              fa_rating: 8.2,
              fa_votes: 120000,
              directors: "Clint Eastwood"
            }]
          }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (params.actor_name === "Clint Eastwood") {
          return new Response(JSON.stringify({
            total: 1,
            items: [{
              id: 992,
              title: "El bueno, el feo y el malo",
              original_title: "Il buono, il brutto, il cattivo",
              slug: "el-bueno-el-feo-y-el-malo-1966",
              year: 1966,
              type: null,
              fa_rating: 8.3,
              fa_votes: 140000,
              directors: "Sergio Leone"
            }]
          }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        const sampleTaxonomyMovies = [
          {
            id: 1,
            title: "Matrix",
            original_title: "The Matrix",
            slug: "matrix-1999",
            year: 1999,
            type: null,
            fa_rating: 7.9,
            fa_votes: 199000,
            directors: "Hermanas Wachowski",
            actors: "Keanu Reeves, Laurence Fishburne, Carrie-Anne Moss",
            genres: "Ciencia ficción, Acción",
            synopsis: "Un hacker informático descubre la verdadera naturaleza de su realidad y su papel en la guerra contra sus controladores.",
            thumbhash_st: "data:image/webp;base64,samplethumbhashtaxonomy"
          },
          {
            id: 2,
            title: "Origen",
            original_title: "Inception",
            slug: "origen-2010",
            year: 2010,
            type: null,
            fa_rating: 8.0,
            fa_votes: 160000,
            directors: "Christopher Nolan",
            actors: "Leonardo DiCaprio, Joseph Gordon-Levitt, Elliot Page",
            genres: "Ciencia ficción, Thriller",
            synopsis: "Un ladrón que roba secretos corporativos a través del uso de la tecnología de compartir sueños recibe la tarea inversa de plantar una idea en la mente de un CEO."
          }
        ];
        return new Response(JSON.stringify({ total: 2, items: sampleTaxonomyMovies }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      // 1.C Simulación de Supabase REST API: Personas VIP ('people')
      if (urlStr.includes("/rest/v1/people")) {
        if (urlStr.includes("slug=eq.not-found")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (urlStr.includes("slug=eq.christopher-nolan")) {
          const sampleDirector = {
            id: 4134,
            name: "Christopher Nolan",
            slug: "christopher-nolan",
            type: "D",
            vip: 1,
            birthday: "1970-07-30",
            deathday: null,
            place_of_birth: "Londres, UK",
            biography: "Apasionado del medio audiovisual desde la infancia a través del formato súper-8.",
            titulo_bio: "Cineasta británico maestro de puestas en escena conceptuales",
            thumbhash_st: "data:image/webp;base64,sample",
            countries: { id: 826, code: "GB", name: "UK" }
          };
          return new Response(JSON.stringify([sampleDirector]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (urlStr.includes("slug=eq.harrison-ford")) {
          const sampleActor = {
            id: 506,
            name: "Harrison Ford",
            slug: "harrison-ford",
            type: "A",
            vip: 1,
            birthday: "1942-07-13",
            deathday: null,
            place_of_birth: "Chicago, EEUU",
            biography: "Cursó estudios de filosofía y letras antes de trasladarse a California.",
            titulo_bio: "Héroe arquetípico del cine de aventuras",
            thumbhash_st: "data:image/webp;base64,sample",
            countries: { id: 840, code: "US", name: "EEUU" }
          };
          return new Response(JSON.stringify([sampleActor]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (urlStr.includes("slug=eq.clint-eastwood")) {
          const sampleClint = {
            id: 142,
            name: "Clint Eastwood",
            slug: "clint-eastwood",
            type: "DA",
            vip: 1,
            birthday: "1930-05-31",
            deathday: null,
            place_of_birth: "San Francisco, California, EEUU",
            biography: "Icono indiscutible del cine estadounidense, legendario como actor y aclamado como director.",
            titulo_bio: "Cineasta clásico moderno y leyenda de Hollywood",
            thumbhash_st: "data:image/webp;base64,sample",
            countries: { id: 840, code: "US", name: "EEUU" }
          };
          return new Response(JSON.stringify([sampleClint]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
      }

      // 1.D Simulación de Supabase REST API: Directores VIP (retrocompatibilidad)
      if (urlStr.includes("/rest/v1/directors")) {
        if (urlStr.includes("slug=eq.not-found") || urlStr.includes("slug=eq.harrison-ford")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (urlStr.includes("slug=eq.thin-director")) {
          return new Response(JSON.stringify([{
            id: 9999,
            name: "Thin Director",
            slug: "thin-director",
            biography: null
          }]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        const sampleDirector = {
          id: 4134,
          name: "Christopher Nolan",
          slug: "christopher-nolan",
          birthday: "1970-07-30",
          deathday: null,
          place_of_birth: "Londres, UK",
          biography: "Apasionado del medio audiovisual desde la infancia a través del formato súper-8.",
          titulo_bio: "Cineasta británico maestro de puestas en escena conceptuales",
          thumbhash_st: "data:image/webp;base64,sample",
          countries: { id: 826, code: "GB", name: "UK" }
        };
        return new Response(JSON.stringify([sampleDirector]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      // 1.E Simulación de Supabase REST API: Actores VIP (retrocompatibilidad)
      if (urlStr.includes("/rest/v1/actors")) {
        if (urlStr.includes("slug=eq.not-found") || urlStr.includes("slug=eq.christopher-nolan")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        const sampleActor = {
          id: 506,
          name: "Harrison Ford",
          slug: "harrison-ford",
          birthday: "1942-07-13",
          deathday: null,
          place_of_birth: "Chicago, EEUU",
          biography: "Cursó estudios de filosofía y letras antes de trasladarse a California.",
          titulo_bio: "Héroe arquetípico del cine de aventuras",
          thumbhash_st: "data:image/webp;base64,sample",
          countries: { id: 840, code: "US", name: "EEUU" }
        };
        return new Response(JSON.stringify([sampleActor]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      // 1.F Simulación de RPCs públicas de sugerencias (/rest/v1/rpc/get_*_suggestions)
      if (urlStr.includes("/rest/v1/rpc/get_actor_suggestions") || urlStr.includes("/rest/v1/rpc/get_director_suggestions")) {
        return new Response(JSON.stringify([{ suggestion: "Christopher Nolan" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      // 1.G Simulación de Supabase REST API: studios / selections
      if (urlStr.includes("/rest/v1/studios") || urlStr.includes("/rest/v1/selections")) {
        return new Response(JSON.stringify([{ code: "a24", thumbhash_st: "data:image/webp;base64,sample" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      // 2. Simulación de Supabase Storage: Pósters
      if (urlStr.startsWith(`${SUPABASE_STORAGE_URL}/posters/`)) {
        if (urlStr.includes("not-found")) {
          return new Response("Not Found", { status: 404, statusText: "Not Found" });
        }
        return new Response("fake-image-binary-poster", {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }

      // 3. Simulación de Supabase Storage: Fotos VIP
      if (urlStr.startsWith(`${SUPABASE_STORAGE_URL}/vips/`)) {
        return new Response("fake-image-binary-vip", {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }

      // 4. Simulación de Origin: llms.txt
      if (urlStr.endsWith("/llms.txt")) {
        return new Response("# videoclub.digital LLMS Guide", {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      // 5. Simulación de Origin: Assets versionados con hash y seo-card.css
      if (urlStr.includes("/assets/") || urlStr.endsWith("/seo-card.css")) {
        return new Response("/* compiled css or bundle */", {
          status: 200,
          headers: { "Content-Type": "text/css" },
        });
      }

      // 6. Simulación de Origin: HTML de SPA / Fallback
      return new Response("<!DOCTYPE html><html><head><title>Videoclub</title></head><body></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    };
  });

  test("Proxy de pósters (/posters/*) reescribe hacia Supabase Storage e inyecta cabecera inmutable", async () => {
    const request = new Request("https://videoclub.digital/posters/matrix-1999.avif");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");

    assert.equal(fetchCalls.length, 1);
    assert.equal(
      fetchCalls[0].url,
      `${SUPABASE_STORAGE_URL}/posters/matrix-1999.avif`
    );
    assert.equal(fetchCalls[0].init?.cf?.cacheTtl, 31536000);
    assert.equal(fetchCalls[0].init?.cf?.cacheEverything, true);

    const cachedResponse = await worker.fetch(request, {}, defaultCtx);
    assert.equal(cachedResponse.status, 200);
    assert.equal(fetchCalls.length, 1, "La segunda petición debe resolverse desde caches.default");
  });

  test("Proxy de fotos VIP (/vips/*) reescribe hacia el bucket vips de Supabase", async () => {
    const request = new Request("https://videoclub.digital/vips/christopher-nolan.webp");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.equal(
      fetchCalls[0].url,
      `${SUPABASE_STORAGE_URL}/vips/christopher-nolan.webp`
    );
  });

  test("Error 404 en Supabase Storage no almacena cabeceras erróneas de caché inmutable", async () => {
    const request = new Request("https://videoclub.digital/posters/not-found.avif");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 404);
    assert.notEqual(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  });

  test("Negociación Markdown en la raíz entrega /llms.txt con cabeceras para LLMs", async () => {
    const request = new Request("https://videoclub.digital/", {
      headers: { Accept: "text/markdown, text/html" },
    });
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=3600");
    assert.equal(response.headers.get("Vary"), "Accept");
    assert.ok(response.headers.get("x-markdown-tokens"), "Debe tener x-markdown-tokens");

    const text = await response.text();
    assert.match(text, /# videoclub\.digital LLMS Guide/);
  });

  test("Negociación Markdown NO secuestra rutas SPA ni páginas internas", async () => {
    const request = new Request("https://videoclub.digital/drama/", {
      headers: { Accept: "text/markdown, text/html" },
    });
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.notEqual(response.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.ok(response.headers.get("Content-Type")?.includes("text/html"));
  });

  test("Assets con hash (/assets/*) y CSS SEO con hash reciben directiva Cache-Control inmutable (1 año) y nosniff", async () => {
    const reqAsset = new Request("https://videoclub.digital/assets/index-BwCqPT0a.css");
    const resAsset = await worker.fetch(reqAsset, {}, defaultCtx);
    assert.equal(resAsset.status, 200);
    assert.equal(resAsset.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.equal(resAsset.headers.get("X-Content-Type-Options"), "nosniff");

    const reqHashedCss = new Request(`https://videoclub.digital/${SEO_CARD_CSS_FILENAME}`);
    const resHashedCss = await worker.fetch(reqHashedCss, {}, defaultCtx);
    assert.equal(resHashedCss.status, 200);
    assert.equal(resHashedCss.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    assert.equal(resHashedCss.headers.get("X-Content-Type-Options"), "nosniff");

    // Fallback de transición para nombres antiguos sin hash: responde 200 OK sin inmutabilidad de 1 año
    const reqLegacyCss = new Request("https://videoclub.digital/seo-card-v7.css");
    const resLegacyCss = await worker.fetch(reqLegacyCss, {}, defaultCtx);
    assert.equal(resLegacyCss.status, 200);
    assert.equal(resLegacyCss.headers.get("Cache-Control"), "public, max-age=3600, must-revalidate");
    assert.equal(resLegacyCss.headers.get("X-Content-Type-Options"), "nosniff");
  });

  test("Páginas HTML inyectan cabecera Link rel='alternate' y must-revalidate", async () => {
    const request = new Request("https://videoclub.digital/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=0, must-revalidate");
    assert.equal(response.headers.get("Link"), '</llms.txt>; rel="alternate"; type="text/markdown"');
  });

  test("Static Assets: env.ASSETS procesa peticiones estáticas cuando el binding está presente", async () => {
    let assetsFetchCalled = false;
    const mockEnv = {
      ASSETS: {
        fetch: async (req) => {
          assetsFetchCalled = true;
          return new Response("console.log('asset');", {
            status: 200,
            headers: { "Content-Type": "application/javascript" },
          });
        }
      }
    };
    const reqAsset = new Request("https://videoclub.digital/assets/index-mock.js");
    const resAsset = await worker.fetch(reqAsset, mockEnv, defaultCtx);
    assert.equal(assetsFetchCalled, true);
    assert.equal(resAsset.status, 200);
    assert.equal(resAsset.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  });

  // =================================================================
  //              PRUEBAS DE LA FASE 1B (EDGE SSR & CACHÉ)
  // =================================================================

  test("Normalización de Trailing Slash: /titulo/:slug redirige con 301 a /titulo/:slug/", async () => {
    const request = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 301);
    assert.equal(
      response.headers.get("Location"),
      "https://videoclub.digital/titulo/cadena-perpetua-1994/"
    );
  });

  test("Edge SSR: Cache MISS genera HTML seguro con Schema.org, metadatos y guarda en Edge Cache", async () => {
    const request = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.equal(
      response.headers.get("Cache-Control"),
      "public, s-maxage=604800, stale-while-revalidate=86400"
    );

    const html = await response.text();

    // Verificación de seguridad (escapado contra inyecciones)
    assert.ok(html.includes("Cadena perpetua &amp; Andy"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!html.includes("<script>alert(1)</script>"));

    // Verificación de Schema.org JSON-LD
    assert.match(html, /"@type":"Movie"/);
    assert.match(html, /"@type":"BreadcrumbList"/);
    assert.ok(html.includes('"item":"https://videoclub.digital/genero/drama/"'), "El nivel 2 del breadcrumb debe enlazar al género canónico real /genero/drama/");
    assert.ok(!html.includes('/genero/drama/peliculas/'), "NO debe contener rutas hijas inexistentes 404");
    assert.ok(!html.includes('"item":"https://videoclub.digital/peliculas/"'), "NO debe enlazar a /peliculas/ (inexistente en el Worker)");
    assert.match(html, /Frank Darabont/);

    // Verificación de Speculation Rules y CSS
    assert.ok(html.includes("<script type=\"speculationrules\">"));
    assert.ok(html.includes("seo-card"));

    // Segunda petición (Cache HIT): debe responder desde caches.default sin invocar a Supabase
    const initialFetchCalls = fetchCalls.length;
    const cachedResponse = await worker.fetch(request, {}, defaultCtx);
    assert.equal(cachedResponse.status, 200);
    assert.equal(fetchCalls.length, initialFetchCalls, "No debe invocar fetch en Cache HIT");
  });

  test("Edge SSR: Título inexistente en Supabase devuelve 404 explícito", async () => {
    const request = new Request("https://videoclub.digital/titulo/not-found/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 404);
    assert.ok(response.headers.get("Cache-Control").includes("max-age=300"));
    const html = await response.text();
    assert.ok(html.includes("Título no encontrado"));
    assert.ok(fetchCalls.some(c => c.url.includes("slug=eq.not-found")));
  });

  test("Edge SSR: Error 5xx de Supabase devuelve 502 con no-store", async () => {
    const request = new Request("https://videoclub.digital/titulo/server-error/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 502);
    assert.ok(response.headers.get("Cache-Control").includes("no-store"));
  });

  test("Edge SSR: Fallo de red o excepción devuelve 500 con no-store", async () => {
    const request = new Request("https://videoclub.digital/titulo/network-error/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 500);
    assert.ok(response.headers.get("Cache-Control").includes("no-store"));
  });

  test("Case-Insensitive SEO: /titulo/Chernobyl-2019 redirige con 301 a /titulo/chernobyl-2019/", async () => {
    const request = new Request("https://videoclub.digital/titulo/Chernobyl-2019");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 301);
    assert.equal(
      response.headers.get("Location"),
      "https://videoclub.digital/titulo/chernobyl-2019/"
    );
  });

  test("Case-Insensitive SEO: /titulo/Chernobyl-2019/ con barra final pero mayúsculas redirige con 301 a minúsculas", async () => {
    const request = new Request("https://videoclub.digital/titulo/Chernobyl-2019/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 301);
    assert.equal(
      response.headers.get("Location"),
      "https://videoclub.digital/titulo/chernobyl-2019/"
    );
  });

  test("Series SEO: los episodios se representan con formato modal SPA ('5 ep. x') en /titulo/chernobyl-2019/", async () => {
    const request = new Request("https://videoclub.digital/titulo/chernobyl-2019/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    const html = await response.text();

    assert.ok(html.includes('5 <span class="meta-unit">ep.</span> <span class="meta-unit">x</span>'), "Los episodios deben contener el formato modal con clases .meta-unit");
    assert.ok(html.includes('330 <span class="meta-unit">min.</span>'), "La duración debe contener el formato modal con clases .meta-unit");
  });

  test("Ficha SEO de título: fondo estático (.seo-backdrop), overlay sin desenfoque y sin cabecera flotante redundante", async () => {
    const request = new Request("https://videoclub.digital/titulo/chernobyl-2019/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    const html = await response.text();

    // Verificación de fondo estático del videoclub y ausencia de cabecera flotante redundante
    assert.ok(html.includes('class="seo-backdrop"'), "Debe incluir contenedor de fondo .seo-backdrop");
    assert.ok(!html.includes('class="brand-logo-mark"'), "NO debe incluir el logo flotante redundante V•");
    assert.ok(!html.includes('class="main-header movie-seo-header"'), "NO debe incluir cabecera flotante movie-seo-header");
    assert.ok(!html.includes('class="btn-header-cta"'), "NO debe incluir el botón de rayo CTA");
    assert.ok(!html.includes('id="theme-toggle"'), "NO debe incluir el botón de modo claro/oscuro");

    // El cartel, título y título original deben enlazar al modal de la SPA (?movie=200)
    assert.ok(html.includes('class="poster-media-link"'), "El cartel debe enlazar al modal SPA");
    assert.ok(html.includes('class="movie-title-link"'), "El título debe enlazar al modal SPA");
    assert.ok(html.includes('class="back-original-title-link"'), "El título original debe enlazar al modal SPA");
    assert.ok(html.includes('movie=200'), "Debe enlazar al modal interactivo con movie=200");

    // Overlay sin desenfoque
    assert.ok(html.includes('backdrop-filter: none'), "El overlay no debe aplicar desenfoque al fondo");

    // Estructura modal bicolumna alineada con el contrato de la SPA
    assert.ok(html.includes('class="quick-view-inner"'), "Debe incluir quick-view-inner");
    assert.ok(html.includes('class="quick-view-media"'), "Debe incluir quick-view-media");
    assert.ok(html.includes('class="quick-view-details"'), "Debe incluir quick-view-details");
    assert.ok(!html.includes('flip-card-inner'), "NO debe incluir flip-card-inner en modal de título");
    assert.ok(!html.includes('flip-card-front'), "NO debe incluir flip-card-front en modal de título");
    assert.ok(!html.includes('flip-card-back'), "NO debe incluir flip-card-back en modal de título");
  });

  test("Ficha SEO de título: bandera enlaza a /pais/:slug/ y estrellas/watchlist enlazan a la modal con filtro de director", async () => {
    const request = new Request("https://videoclub.digital/titulo/chernobyl-2019/");
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    const html = await response.text();

    // 1. Enlace al país de la bandera conduce a la SPA con Pretty URL limpia
    assert.ok(
      html.includes('href="/estados-unidos/" class="country-info"'),
      "La bandera debe conducir al SPA con Pretty URL /estados-unidos/"
    );

    // 1b. Los géneros en la trasera SEO de título enlazan canónicamente a /genero/:slug/
    assert.ok(
      html.includes('href="/genero/drama/"'),
      "El género Drama debe enlazar canónicamente a /genero/drama/"
    );
    assert.ok(
      html.includes('href="/genero/historico/"'),
      "El género Historia debe enlazar canónicamente a /genero/historico/"
    );
    assert.ok(
      html.includes('data-template="genre"'),
      "Debe contener el contenedor de géneros"
    );

    // 2. Estrellas enlazan a la modal con filtro del primer director en Pretty URL limpia
    assert.ok(
      html.includes('href="/director/johan-renck/?movie=200" class="star-rating-container'),
      "Las estrellas deben enlazar a la modal con el catálogo filtrado por el primer director"
    );

    // 3. Watchlist enlaza a la modal con filtro del primer director en Pretty URL limpia
    assert.ok(
      html.includes('href="/director/johan-renck/?movie=200" class="card-action-btn'),
      "El botón de watchlist debe enlazar a la modal con el catálogo filtrado por el primer director"
    );

    // 4. WCAG y carga del bundle dividido seo-modal sin <style> inline duplicado
    assert.ok(html.includes('aria-labelledby="quick-view-title"'), "El diálogo modal debe declarar aria-labelledby");
    assert.ok(html.includes('id="quick-view-title"'), "El título H1 del modal debe tener id='quick-view-title'");
    assert.ok(html.includes(SEO_MODAL_CSS_FILENAME), "La ficha de título debe enlazar seo-modal-<hash>.css");
    assert.ok(html.includes("modal.classList.toggle('hide-arrows')"), "La ficha SEO móvil debe ampliar/restaurar el cartel al pulsar");
    assert.ok(html.includes("window.location.href = spaHomeUrl"), "La ficha SEO móvil debe conducir a la SPA al deslizar hacia abajo");
    assert.ok(!html.includes("?_p="), "La ficha SEO no debe emitir enlaces legacy con ?_p=");
    assert.ok(!html.includes("<style>"), "La ficha SEO no debe inyectar bloque <style> inline duplicado");
  });

  test("Case-Insensitive SEO en personas VIP y taxonomías: /Christopher-Nolan y /genero/Sci-Fi redirigen con 301", async () => {
    const personReq = new Request("https://videoclub.digital/Christopher-Nolan");
    const personRes = await worker.fetch(personReq, {}, defaultCtx);
    assert.equal(personRes.status, 301);
    assert.equal(personRes.headers.get("Location"), "https://videoclub.digital/christopher-nolan/");

    const personSlashReq = new Request("https://videoclub.digital/Christopher-Nolan/");
    const personSlashRes = await worker.fetch(personSlashReq, {}, defaultCtx);
    assert.equal(personSlashRes.status, 301);
    assert.equal(personSlashRes.headers.get("Location"), "https://videoclub.digital/christopher-nolan/");

    const taxReq = new Request("https://videoclub.digital/genero/Sci-Fi");
    const taxRes = await worker.fetch(taxReq, {}, defaultCtx);
    assert.equal(taxRes.status, 301);
    assert.equal(taxRes.headers.get("Location"), "https://videoclub.digital/genero/sci-fi/");
  });

  test("Purga Selectiva: POST /internal/purge valida autorización e invalida claves en caché", async () => {
    const edgeUrl = "https://videoclub.digital/titulo/cadena-perpetua-1994/";
    const getReq = new Request(edgeUrl);
    await worker.fetch(getReq, {}, defaultCtx);

    // Intento con secreto no configurado en env: 500 Server misconfigured
    const misconfiguredReq = new Request("https://videoclub.digital/internal/purge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer any-secret",
      },
      body: JSON.stringify({ slugs: ["cadena-perpetua-1994"] }),
    });
    const misconfiguredRes = await worker.fetch(misconfiguredReq, {}, defaultCtx);
    assert.equal(misconfiguredRes.status, 500);
    const misconfiguredBody = await misconfiguredRes.json();
    assert.equal(misconfiguredBody.error, "Server misconfigured: PURGE_SECRET not configured");

    const validEnv = { PURGE_SECRET: "my-custom-test-secret" };

    // Intento no autorizado (sin cabecera): 401
    const unauthReq = new Request("https://videoclub.digital/internal/purge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slugs: ["cadena-perpetua-1994"] }),
    });
    const unauthRes = await worker.fetch(unauthReq, validEnv, defaultCtx);
    assert.equal(unauthRes.status, 401);

    // Intento con secreto erróneo: 401
    const wrongAuthReq = new Request("https://videoclub.digital/internal/purge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-secret",
      },
      body: JSON.stringify({ slugs: ["cadena-perpetua-1994"] }),
    });
    const wrongAuthRes = await worker.fetch(wrongAuthReq, validEnv, defaultCtx);
    assert.equal(wrongAuthRes.status, 401);

    // Intento autorizado: 200 y purga
    const authReq = new Request("https://videoclub.digital/internal/purge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer my-custom-test-secret",
      },
      body: JSON.stringify({ slugs: ["cadena-perpetua-1994"] }),
    });
    const authRes = await worker.fetch(authReq, validEnv, defaultCtx);
    assert.equal(authRes.status, 200);
    const result = await authRes.json();
    assert.equal(result.success, true);
    assert.equal(result.purged, 1);

    // Tras la purga, la siguiente llamada debe ser un nuevo MISS que consulte Supabase
    const beforeCount = fetchCalls.length;
    await worker.fetch(getReq, {}, defaultCtx);
    assert.ok(fetchCalls.length > beforeCount, "Debe consultar de nuevo a Supabase tras la purga");
  });

  test("Sitemap Index: /sitemap-index.xml entrega XML estructurado apuntando a /sitemap.xml", async () => {
    const req = new Request("https://videoclub.digital/sitemap-index.xml");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("Content-Type").includes("application/xml"));
    const text = await res.text();
    assert.ok(text.includes("<sitemapindex"));
    assert.ok(text.includes("https://videoclub.digital/sitemap.xml"));
  });

  test("Taxonomías: /genero/sci-fi redirige con 301 a /genero/sci-fi/", async () => {
    const req = new Request("https://videoclub.digital/genero/sci-fi");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("Location"), "https://videoclub.digital/genero/sci-fi/");
  });

  test("Taxonomías: /genero/sci-fi/ entrega 200 OK con CollectionPage, ItemList y Cache-Control", async () => {
    const req = new Request("https://videoclub.digital/genero/sci-fi/");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("Content-Type").includes("text/html"));
    assert.ok(res.headers.get("Cache-Control").includes("s-maxage=604800"));
    const html = await res.text();
    assert.ok(html.includes("Películas y Series de Ciencia Ficción"));
    assert.ok(html.includes('"@type":"CollectionPage"'));
    assert.ok(html.includes('"@type":"ItemList"'));
    assert.ok(html.includes("movie-card"), "Debe usar la clase oficial .movie-card");
    assert.ok(html.includes("grid-container"), "Debe usar el grid oficial .grid-container");
    assert.ok(html.includes("filter-pill"), "Debe incluir el filtro activo .filter-pill");
    assert.ok(html.includes('href="/sci-fi/"'), "El nombre de la sección debe enlazar a la SPA con Pretty URL limpia");
    assert.ok(!html.includes("?_p="), "El muro de taxonomía no debe emitir enlaces legacy con ?_p=");
    assert.ok(!html.includes(SEO_MODAL_CSS_FILENAME), "El muro de taxonomía NO debe cargar seo-modal-<hash>.css");
    assert.equal((html.match(/loading="eager"/g) || []).length, 1, "El muro de taxonomía debe cargar exactamente 1 imagen LCP eager");
    assert.ok(!html.includes("Total:"), "NO debe contener el contador Total:");
    assert.ok(!html.includes("btn-open-spa"), "NO debe contener el botón Explorar");
    assert.ok(html.includes("Aviso legal"), "El footer debe contener los avisos legales");
    assert.ok(html.includes("actors-expand-btn"), "Debe incluir el botón + de reparto");
    assert.ok(html.includes("actors-scrollable-content"), "Debe incluir el overlay deslizable de reparto");
    assert.ok(html.includes(SEO_CARD_CSS_FILENAME), `Debe enlazar con el CSS SEO versionado (${SEO_CARD_CSS_FILENAME})`);
    assert.ok(html.includes('class="star-rating-container has-average-rating is-interactive"'), "Las estrellas deben ser un elemento interactivo");
    assert.ok(html.includes('?movie='), "Las estrellas o watchlist deben enlazar al modal de la película (?movie=)");
    assert.ok(html.includes('data-year-value='), "El año debe contener data-year-value");
    assert.ok(!html.includes("collection-hero"), "NO debe contener el bloque hero invasivo");
    assert.ok(html.includes("back-original-title-link"), "Debe tener enlace en el título original del reverso");
    assert.ok(!html.includes("card-ficha-btn"), "NO debe contener el botón Ficha completa");
    assert.ok(!html.includes("Ficha completa →"), "NO debe contener el texto Ficha completa");
    assert.ok(html.includes('class="brand-logo-full"'), "El logotipo debe incluir el SVG completo brand-logo-full");
    assert.ok(html.includes('>videoclub</text>'), "El logotipo debe tener videoclub en línea 1");
    assert.ok(html.includes('>digital</text>'), "El logotipo debe tener digital en línea 2");
    assert.ok(!html.includes('class="poster-media-link"'), "En taxonomía el cartel NO debe tener enlace de modal para permitir acceder a la trasera al pulsar");
    assert.ok(html.includes('class="movie-card-title-link"'), "El título debe enlazar a la modal");
    assert.ok(html.includes('theme=([^;]*)'), "Debe incluir la lectura de cookie en el script anti-flicker");
  });

  test("Taxonomías: Países, Estudios y Selecciones (/pais/espana/, /pais/latam/, /seleccion/criterion/, /estudio/a24/) responden 200 OK", async () => {
    const routes = ["/pais/espana/", "/pais/latam/", "/seleccion/criterion/", "/estudio/a24/"];
    for (const r of routes) {
      const req = new Request(`https://videoclub.digital${r}`);
      const res = await worker.fetch(req, {}, defaultCtx);
      assert.equal(res.status, 200, `Ruta ${r} debe responder 200`);
      const html = await res.text();
      assert.ok(html.includes('"@type":"CollectionPage"'));
      assert.ok(html.includes("movie-card"));

      if (r === "/seleccion/criterion/") {
        assert.ok(html.includes("filter-pill is-active is-static"), "Selecciones deben tener píldora no clickable");
        assert.ok(!html.includes('href="/criterion/"'), "Selecciones NO deben tener enlace a la SPA");
      } else if (r === "/pais/espana/") {
        assert.ok(html.includes('href="/espana/"'), "Países deben tener enlace a la SPA con Pretty URL limpia");
      }
    }
  });

  test("Taxonomías: Purga de /genero/sci-fi/ invalida la caché", async () => {
    const purgeReq = new Request("https://videoclub.digital/internal/purge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-purge-secret",
      },
      body: JSON.stringify({ slugs: ["sci-fi"] }),
    });
    const purgeRes = await worker.fetch(purgeReq, { PURGE_SECRET: "test-purge-secret" }, defaultCtx);
    assert.equal(purgeRes.status, 200);
    const body = await purgeRes.json();
    assert.equal(body.success, true);
  });

  test("Taxonomías: Categoría no reconocida o vacía devuelve 404 explícito", async () => {
    // 1. Categoría no reconocida en diccionario
    const reqInvalid = new Request("https://videoclub.digital/genero/categoria-inventada/");
    const resInvalid = await worker.fetch(reqInvalid, {}, defaultCtx);
    assert.equal(resInvalid.status, 404);

    // 2. Categoría reconocida pero sin resultados (items: [])
    const reqEmpty = new Request("https://videoclub.digital/pais/emptycountry/");
    const resEmpty = await worker.fetch(reqEmpty, {}, defaultCtx);
    assert.equal(resEmpty.status, 404);
  });

  test("Estilos: CSS SEO versionado con hash se sirve desde Edge Memory con componentes oficiales de la SPA", async () => {
    const req = new Request(`https://videoclub.digital/${SEO_CARD_CSS_FILENAME}`);
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/css; charset=utf-8");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.ok(res.headers.get("Cache-Control").includes("immutable"));
    const css = await res.text();
    assert.ok(css.includes(".movie-card"), "Debe contener estilos de tarjeta oficial .movie-card");
    assert.ok(css.includes(".grid-container"), "Debe contener estilos de rejilla .grid-container");
    assert.ok(css.includes(".filter-pill"), "Debe contener estilos de píldora de filtro .filter-pill");
    assert.ok(css.includes(".brand-text"), "Debe contener estilos de relleno del logotipo .brand-text");
    assert.ok(css.includes(".brand-dot"), "Debe contener estilos del punto dorado .brand-dot");
    assert.ok(css.includes(".person-card"), "Debe contener estilos de ficha VIP .person-card");
    assert.ok(css.includes(".bio-headline"), "Debe contener estilos de titular biográfico .bio-headline");
    assert.ok(css.includes("25!important"), "Debe contener z-index elevado para botones expand");
    assert.ok(css.includes("margin-left:auto"), "Debe contener alineación derecha para año y bandera");
  });

  test("Rutas SEO SSR: métodos no-GET/HEAD devuelven 405 y HEAD reutiliza clave GET limpia sin body", async () => {
    const postReq = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994/", { method: "POST" });
    const postRes = await worker.fetch(postReq, {}, defaultCtx);
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("Allow"), "GET, HEAD");
    assert.equal(postRes.headers.get("Cache-Control"), "no-store");

    const postImgReq = new Request("https://videoclub.digital/posters/el-padrino.webp", { method: "POST" });
    const postImgRes = await worker.fetch(postImgReq, {}, defaultCtx);
    assert.equal(postImgRes.status, 405);

    // Calentar caché con GET y verificar que HEAD devuelve 200 con body vacío desde caché sin consultar Supabase de nuevo
    const getReq = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994/", {
      headers: { Accept: "text/html,application/xhtml+xml" }
    });
    const getRes = await worker.fetch(getReq, {}, defaultCtx);
    assert.equal(getRes.status, 200);
    const fetchesAfterGet = fetchCalls.length;

    const headReq = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994/", {
      method: "HEAD",
      headers: { Accept: "*/*" }
    });
    const headRes = await worker.fetch(headReq, {}, defaultCtx);
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");
    assert.equal(fetchCalls.length, fetchesAfterGet, "HEAD debe resolver desde caché compartida sin nuevo fetch a Supabase");
  });

  test("Personas VIP en Raíz: /christopher-nolan/ responde 200 OK con Schema Person, foto y filmografía", async () => {
    const req = new Request("https://videoclub.digital/christopher-nolan/");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.ok(res.headers.get("Cache-Control").includes("s-maxage=604800"));
    assert.equal(res.headers.get("Link"), '</llms.txt>; rel="alternate"; type="text/markdown"');

    const html = await res.text();
    assert.ok(html.includes("Christopher Nolan"));
    assert.ok(html.includes('"@type":"Person"'));
    assert.ok(html.includes('"@type":"CollectionPage"'));
    assert.ok(html.includes('"@type":"ItemList"'));
    assert.ok(html.includes("person-card"), "Debe incluir la ficha VIP .person-card");
    assert.ok(html.includes("/vips/christopher-nolan.webp"), "Debe enlazar a la foto VIP de la persona");
    assert.ok(html.includes("Londres, UK"), "Debe mostrar el lugar de nacimiento");
    assert.ok(html.includes("Cineasta británico maestro de puestas en escena conceptuales"), "Debe mostrar el titular biográfico");
    assert.ok(html.includes("Apasionado del medio audiovisual"), "Debe mostrar la biografía");
    assert.ok(html.includes("filter-pill is-active"), "Debe incluir la píldora de filtro con el nombre");
    assert.ok(html.includes('href="/director/christopher-nolan/"'), "La píldora debe enlazar al filtro en la SPA con Pretty URL limpia");
    assert.ok(!html.includes("?_p="), "La página VIP no debe emitir enlaces legacy con ?_p=");
    assert.ok(!html.includes(SEO_MODAL_CSS_FILENAME), "La página VIP NO debe cargar seo-modal-<hash>.css");
    assert.equal((html.match(/loading="eager"/g) || []).length, 1, "La página VIP debe cargar exactamente 1 imagen LCP eager");
    assert.ok(html.includes('<link rel="canonical" href="https://videoclub.digital/christopher-nolan/" />'));
  });

  test("Personas VIP en Raíz: /harrison-ford/ responde 200 OK con Schema Person y filmografía", async () => {
    const req = new Request("https://videoclub.digital/harrison-ford/");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/html; charset=utf-8");

    const html = await res.text();
    assert.ok(html.includes("Harrison Ford"));
    assert.ok(html.includes('"@type":"Person"'));
    assert.ok(html.includes('"@type":"CollectionPage"'));
    assert.ok(html.includes("person-card"));
    assert.ok(html.includes("/vips/harrison-ford.webp"));
    assert.ok(html.includes("Chicago, EEUU"));
    assert.ok(html.includes("Héroe arquetípico del cine de aventuras"));
    assert.ok(html.includes('href="/actor/harrison-ford/"'), "La píldora debe enlazar al filtro en la SPA con Pretty URL limpia");
    assert.ok(html.includes('<link rel="canonical" href="https://videoclub.digital/harrison-ford/" />'));
    assert.ok(!html.includes('class="person-role-toggle-btn"'), "Personas con un único rol no deben mostrar botón de alternancia D/A");
  });

  test("Personas VIP con rol dual (Actor y Director): /clint-eastwood/ URL inmutable, círculo único D/A (como SPA) y ambas filmografías", async () => {
    VIP_SLUGS.add("clint-eastwood");
    const req = new Request("https://videoclub.digital/clint-eastwood/");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/html; charset=utf-8");

    const html = await res.text();
    // 1. Entidad y SEO Canónico Único
    assert.ok(html.includes("Clint Eastwood"));
    assert.ok(html.includes('"@type":"Person"'));
    assert.ok(html.includes('<link rel="canonical" href="https://videoclub.digital/clint-eastwood/" />'));
    assert.ok(!html.includes("?rol=actor"), "Nunca debe generar URLs con ?rol=actor");
    assert.ok(!html.includes("?rol=director"), "Nunca debe generar URLs con ?rol=director");

    // 2. Control de alternancia único tipo SPA (el círculo D y A no coinciden simultáneamente)
    assert.ok(html.includes('class="person-role-toggle-btn"'), "Debe contener el botón circular único como en la SPA");
    assert.ok(html.includes('<span class="role-badge-letter">D</span>'), "Debe mostrar la letra del rol activo inicial (D)");
    assert.ok(!html.includes('<span class="role-badge-letter">A</span>'), "El círculo D y A no deben coincidir simultáneamente");
    assert.ok(html.includes('title="Ver películas de Clint Eastwood como Actor"'), "El tooltip debe invitar a ver la filmografía opuesta");
    assert.ok(html.includes('data-current-role="director"'), "Debe registrar el rol actual");
    assert.ok(html.includes('data-target-role="actor"'), "Debe registrar el rol destino");

    // 3. Filmografías separadas coexistiendo en la misma página
    assert.ok(html.includes('id="filmography-director"'), "Debe incluir el contenedor de filmografía como director");
    assert.ok(html.includes('id="filmography-actor"'), "Debe incluir el contenedor de filmografía como actor");
    assert.ok(html.includes("Sin perdón"), "Debe contener la película como director");
    assert.ok(html.includes("El bueno, el feo y el malo"), "Debe contener la película como actor");

    // 4. Estados de visibilidad iniciales
    assert.ok(html.includes('id="filmography-director" class="filmography-role-group" style="display: contents;"'), "Director visible inicialmente con display: contents");
    assert.ok(html.includes('id="filmography-actor" class="filmography-role-group" style="display: none;"'), "Actor oculto inicialmente con display: none");
  });

  test("Normalización 301 en Raíz: /:vip-slug sin barra final redirige con 301 a /:vip-slug/", async () => {
    const dirReq = new Request("https://videoclub.digital/christopher-nolan");
    const dirRes = await worker.fetch(dirReq, {}, defaultCtx);
    assert.equal(dirRes.status, 301);
    assert.equal(dirRes.headers.get("Location"), "https://videoclub.digital/christopher-nolan/");

    const actReq = new Request("https://videoclub.digital/harrison-ford");
    const actRes = await worker.fetch(actReq, {}, defaultCtx);
    assert.equal(actRes.status, 301);
    assert.equal(actRes.headers.get("Location"), "https://videoclub.digital/harrison-ford/");
  });

  test("Aislamiento SPA: /actor/* y /director/* son rutas reservadas que entregan la SPA sin redirigir al SEO", async () => {
    const actReq = new Request("https://videoclub.digital/actor/harrison-ford/");
    const actRes = await worker.fetch(actReq, {}, defaultCtx);
    assert.equal(actRes.status, 200);
    const actHtml = await actRes.text();
    assert.ok(actHtml.includes("<title>Videoclub</title>"), "Debe entregar la SPA para /actor/*");

    const dirReq = new Request("https://videoclub.digital/director/christopher-nolan/");
    const dirRes = await worker.fetch(dirReq, {}, defaultCtx);
    assert.equal(dirRes.status, 200);
    const dirHtml = await dirRes.text();
    assert.ok(dirHtml.includes("<title>Videoclub</title>"), "Debe entregar la SPA para /director/*");
  });

  test("Descarte Instantáneo O(1): Slug no VIP delega al origen SPA sin consultar a Supabase", async () => {
    const nonVipSlug = "slug-no-vip-inventado";
    const initialCallsCount = fetchCalls.length;

    const req = new Request(`https://videoclub.digital/${nonVipSlug}/`);
    const res = await worker.fetch(req, {}, defaultCtx);

    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("<title>Videoclub</title>"), "Debe delegar al origen SPA");

    // Verificar que NINGUNA llamada a fetch haya ido a Supabase (/rest/v1/people)
    const newCalls = fetchCalls.slice(initialCallsCount);
    const calledSupabasePeople = newCalls.some(c => c.url.includes("/rest/v1/people"));
    assert.equal(calledSupabasePeople, false, "El descarte O(1) no debe contactar la base de datos para slugs no VIP");
  });

  test("Personas VIP: Slug en manifiesto pero no encontrado en Supabase devuelve 404", async () => {
    VIP_SLUGS.add("not-found");
    const req = new Request("https://videoclub.digital/not-found/");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 404);
    VIP_SLUGS.delete("not-found");
  });

  test("Purga selectiva: /internal/purge invalida claves de personas y taxonomías", async () => {
    const purgeReq = new Request("https://videoclub.digital/internal/purge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-purge-secret",
      },
      body: JSON.stringify({ slugs: ["christopher-nolan", "sci-fi"] }),
    });
    const purgeRes = await worker.fetch(purgeReq, { PURGE_SECRET: "test-purge-secret" }, defaultCtx);
    assert.equal(purgeRes.status, 200);
    const body = await purgeRes.json();
    assert.equal(body.success, true);
    assert.equal(body.totalRequested, 2);
  });

  test("Manifiesto VIP: todos los slugs cumplen el formato canónico en minúsculas y regex URL-safe", () => {
    assert.ok(VIP_SLUGS.size > 0, "El manifiesto VIP no debe estar vacío");
    const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    for (const slug of VIP_SLUGS) {
      assert.equal(typeof slug, "string", "Cada elemento debe ser string");
      assert.equal(slug, slug.toLowerCase(), `El slug '${slug}' debe estar estrictamente en minúsculas`);
      assert.equal(slug, slug.trim(), `El slug '${slug}' no debe tener espacios en extremos`);
      assert.ok(SLUG_REGEX.test(slug), `El slug '${slug}' debe cumplir el patrón canónico alfanumérico con guiones`);
    }
  });

  test("Páginas SEO: botones circulares + / − y lógica de repliegue al pulsar fuera de enlaces en trasera ampliada", async () => {
    const req = new Request("https://videoclub.digital/genero/sci-fi/");
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    const html = await res.text();

    // 1. Botones circulares en el HTML
    assert.ok(html.includes('class="actors-expand-btn"'), "Debe contener el botón circular + de reparto");
    assert.ok(html.includes('class="expand-content-btn"'), "Debe contener el botón circular + de sinopsis");

    // 2. Lógica de contracción con − y repliegue al pulsar fuera del área de enlaces
    assert.ok(html.includes('expandedBack.classList.remove("is-expanded", "show-actors")'), "El script del cliente debe colapsar la trasera al pulsar fuera");
    assert.ok(html.includes('var isInteractive = e.target.closest("a[href], button, [role=\'button\'], [data-action]")'), "Debe discriminar clics en enlaces de los clics en fondo neutro");

    // 3. Estilos en la hoja CSS minificada de Edge
    const cssReq = new Request(`https://videoclub.digital/${SEO_CARD_CSS_FILENAME}`);
    const cssRes = await worker.fetch(cssReq, {}, defaultCtx);
    const css = await cssRes.text();
    assert.ok(css.includes(".expand-content-btn"), "El CSS debe estilizar el botón circular de expansión");
    assert.ok(css.includes(".actors-expand-btn"), "El CSS debe estilizar el botón circular de reparto");
  });

  test("Rutas SEO: Si se escribe con query string, elimina el texto y redirige (301) a la ruta SEO sin query string (no a la landpage)", async () => {
    const testCases = [
      // Películas
      {
        input: "https://videoclub.digital/titulo/cadena-perpetua-1994/?sort=rating",
        expected: "https://videoclub.digital/titulo/cadena-perpetua-1994/"
      },
      {
        input: "https://videoclub.digital/titulo/Cadena-Perpetua-1994?sort=fa_votes&p=2",
        expected: "https://videoclub.digital/titulo/cadena-perpetua-1994/"
      },
      // Géneros
      {
        input: "https://videoclub.digital/genero/sci-fi/?foo=bar&page=1",
        expected: "https://videoclub.digital/genero/sci-fi/"
      },
      {
        input: "https://videoclub.digital/genero/Sci-Fi?sort=recientes",
        expected: "https://videoclub.digital/genero/sci-fi/"
      },
      // Países
      {
        input: "https://videoclub.digital/pais/espana/?utm_source=test",
        expected: "https://videoclub.digital/pais/espana/"
      },
      // Estudios
      {
        input: "https://videoclub.digital/estudio/a24/?page=2",
        expected: "https://videoclub.digital/estudio/a24/"
      },
      // Selecciones
      {
        input: "https://videoclub.digital/seleccion/criterion/?filtro=1",
        expected: "https://videoclub.digital/seleccion/criterion/"
      },
      // Personas VIP en la raíz
      {
        input: "https://videoclub.digital/clint-eastwood/?rol=actor",
        expected: "https://videoclub.digital/clint-eastwood/"
      },
      {
        input: "https://videoclub.digital/Clint-Eastwood?rol=director&sort=year",
        expected: "https://videoclub.digital/clint-eastwood/"
      },
      {
        input: "https://videoclub.digital/christopher-nolan/?page=2",
        expected: "https://videoclub.digital/christopher-nolan/"
      }
    ];

    for (const tc of testCases) {
      const req = new Request(tc.input);
      const res = await worker.fetch(req, {}, defaultCtx);
      assert.equal(res.status, 301, `Ruta ${tc.input} debe responder 301`);
      assert.equal(res.headers.get("Location"), tc.expected, `Ruta ${tc.input} debe redirigir a ${tc.expected}`);
    }
  });

  test("Jerarquía de Configuración: ENVIRONMENT inyecta SUPABASE_URL, SUPABASE_ANON_KEY y deduce SUPABASE_STORAGE_URL", async () => {
    const customEnv = {
      SUPABASE_URL: "https://custom-project.supabase.co",
      SUPABASE_ANON_KEY: "custom-anon-key-123"
    };

    const req = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994/");
    await worker.fetch(req, customEnv, defaultCtx);

    const called = fetchCalls.find(c => c.url.includes("custom-project.supabase.co"));
    assert.ok(called, "Debe haber llamado a la URL de Supabase especificada en el ENVIRONMENT");
    assert.equal(called.init.headers.apikey, "custom-anon-key-123", "Debe usar la apikey inyectada por ENVIRONMENT");
    assert.equal(called.init.headers.Authorization, "Bearer custom-anon-key-123", "Debe usar el Bearer inyectado por ENVIRONMENT");

    // Verificar deducción de storageUrl cuando no se especifica
    const posterReq = new Request("https://videoclub.digital/posters/sample.avif");
    await worker.fetch(posterReq, customEnv, defaultCtx);
    const posterCall = fetchCalls.find(c => c.url.includes("custom-project.supabase.co/storage/v1/object/public/posters/sample.avif"));
    assert.ok(posterCall, "Debe deducir automáticamente SUPABASE_STORAGE_URL a partir de SUPABASE_URL");
  });

  test("Seguridad Fail-Closed: Entorno sin credenciales SUPABASE_URL / SUPABASE_ANON_KEY devuelve 500 controlado", async () => {
    const emptyEnv = {
      SUPABASE_URL: "",
      SUPABASE_ANON_KEY: ""
    };

    const req = new Request("https://videoclub.digital/titulo/titulo-nuevo-fail-closed/");
    const res = await worker.fetch(req, emptyEnv, defaultCtx);
    assert.equal(res.status, 500, "Debe responder 500 si el entorno no tiene credenciales");
    const text = await res.text();
    assert.ok(text.includes("Faltan credenciales de Supabase") || text.includes("Error"), "Debe devolver respuesta de error controlada");
  });

  test("Carga de imágenes ThumbHash (LQIP) en páginas SEO: MOVIE_PROJECTION, películas, VIPs y taxonomías", async () => {
    // 1. Verificar que MOVIE_PROJECTION incluye 'thumbhash_st'
    const { MOVIE_PROJECTION } = seoTypesModule;
    assert.ok(MOVIE_PROJECTION.includes("thumbhash_st"), "MOVIE_PROJECTION debe incluir 'thumbhash_st'");

    // 2. Ficha de película (/titulo/:slug/)
    const movieReq = new Request("https://videoclub.digital/titulo/cadena-perpetua-1994/");
    const movieRes = await worker.fetch(movieReq, {}, defaultCtx);
    assert.equal(movieRes.status, 200);
    const movieHtml = await movieRes.text();
    assert.ok(movieHtml.includes("lazy-lqip"), "Póster de película debe incluir clase 'lazy-lqip'");
    assert.ok(movieHtml.includes("background-image: url('data:image/webp;base64,samplethumbhashmovie')"), "Póster de película debe portar thumbhash_st inline");
    assert.ok(movieHtml.includes("onload=\"this.classList.add('loaded')\""), "Póster debe incluir evento onload para transición fluida");

    // 3. Ficha de persona VIP (/:vip-slug/)
    const personReq = new Request("https://videoclub.digital/christopher-nolan/");
    const personRes = await worker.fetch(personReq, {}, defaultCtx);
    assert.equal(personRes.status, 200);
    const personHtml = await personRes.text();
    assert.ok(personHtml.includes("person-card"), "Debe renderizar la tarjeta person-card");
    assert.ok(personHtml.includes("lazy-lqip"), "Foto de persona VIP debe portar clase 'lazy-lqip'");
    assert.ok(personHtml.includes("background-image: url('data:image/webp;base64,sample')"), "Foto VIP debe portar su thumbhash_st inline");

    // 4. Muro de Taxonomía (/genero/:slug/)
    const taxReq = new Request("https://videoclub.digital/genero/sci-fi/");
    const taxRes = await worker.fetch(taxReq, {}, defaultCtx);
    assert.equal(taxRes.status, 200);
    const taxHtml = await taxRes.text();
    assert.ok(taxHtml.includes("lazy-lqip"), "Tarjetas de película en taxonomías deben incluir clase 'lazy-lqip'");
    assert.ok(taxHtml.includes("background-image: url('data:image/webp;base64,samplethumbhashtaxonomy')"), "Tarjetas deben portar su thumbhash_st inline");
  });

  test("Seguridad Simétrica: Cabeceras HTTP de endurecimiento (Clickjacking, CSP, HSTS, Sniffing) en SPA, SSR y Errores", async () => {
    const urlsToTest = [
      { url: "https://videoclub.digital/", type: "SPA Root" },
      { url: "https://videoclub.digital/drama/", type: "SPA Subroute" },
      { url: "https://videoclub.digital/titulo/chernobyl-2019/", type: "Edge SSR Título" },
      { url: "https://videoclub.digital/genero/sci-fi/", type: "Edge SSR Taxonomía" },
      { url: "https://videoclub.digital/christopher-nolan/", type: "Edge SSR Persona VIP" },
      { url: "https://videoclub.digital/titulo/not-found/", type: "Error Response 404" },
    ];

    for (const { url, type } of urlsToTest) {
      const req = new Request(url);
      const res = await worker.fetch(req, {}, defaultCtx);

      // 1. Anti-Clickjacking estricto
      assert.equal(res.headers.get("X-Frame-Options"), "DENY", `${type} debe portar X-Frame-Options: DENY`);
      assert.ok(res.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'"), `${type} debe portar frame-ancestors 'none' en CSP`);

      // 2. Content Security Policy homogénea
      const csp = res.headers.get("Content-Security-Policy");
      assert.ok(csp, `${type} debe portar Content-Security-Policy`);
      assert.ok(csp.includes("default-src 'self'"), `${type} debe incluir default-src 'self'`);
      assert.ok(csp.includes("object-src 'none'"), `${type} debe incluir object-src 'none'`);
      assert.ok(csp.includes("base-uri 'self'"), `${type} debe incluir base-uri 'self'`);
      assert.ok(csp.includes("https://*.supabase.co"), `${type} debe incluir *.supabase.co`);

      // 3. MIME sniffing y transporte seguro
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", `${type} debe portar nosniff`);
      assert.equal(res.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin", `${type} debe portar Referrer-Policy`);
      assert.ok(res.headers.get("Permissions-Policy")?.includes("camera=()"), `${type} debe restringir Permissions-Policy`);
      assert.ok(res.headers.get("Strict-Transport-Security")?.includes("max-age=31536000"), `${type} debe portar HSTS`);
      assert.equal(res.headers.get("X-XSS-Protection"), "0", `${type} debe portar X-XSS-Protection: 0`);
    }

    // 4. Assets estáticos portan nosniff
    const assetRes = await worker.fetch(new Request("https://videoclub.digital/assets/test.css"), {}, defaultCtx);
    assert.equal(assetRes.headers.get("X-Content-Type-Options"), "nosniff", "Assets estáticos deben portar nosniff");
  });

  // =================================================================
  //       PRUEBAS DE LA MEJORA 2: EDGE CACHING PARA EL CATÁLOGO RPC
  // =================================================================

  test("Edge Caching RPC: Preflight OPTIONS en /api/rpc/search_movies_offset responde 204 con CORS", async () => {
    const request = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "OPTIONS"
    });
    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.ok(response.headers.get("Access-Control-Allow-Methods")?.includes("POST"));
    assert.ok(response.headers.get("Access-Control-Allow-Headers")?.includes("Content-Type"));
  });

  test("Edge Caching RPC: Cache MISS consulta a Supabase, inyecta Cache-Control y almacena en Edge Cache", async () => {
    const initialFetchCalls = fetchCalls.length;
    const body = { page_limit: 42, page_offset: 0, sort_field: "relevance" };
    const request = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": "test-anon-key-abc"
      },
      body: JSON.stringify(body)
    });

    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Edge-Cache"), "MISS");
    assert.equal(
      response.headers.get("Cache-Control"),
      "public, max-age=300, s-maxage=21600, stale-while-revalidate=86400"
    );
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(fetchCalls.length, initialFetchCalls + 1, "Debe invocar Supabase en Cache MISS");

    const data = await response.json();
    assert.ok(data.items);
  });

  test("Edge Caching RPC: Cache HIT posterior responde desde la caché perimetral sin invocar a Supabase", async () => {
    // 1. Primera petición (genera el MISS y puebla la caché)
    const body = { page_limit: 42, page_offset: 0, genre_name: "Acción" };
    const req1 = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const res1 = await worker.fetch(req1, {}, defaultCtx);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("X-Edge-Cache"), "MISS");
    await res1.json();

    const fetchCountAfterMiss = fetchCalls.length;

    // 2. Segunda petición con exactamente los mismos parámetros pero claves en distinto orden (debe canonizarse al mismo HIT)
    const disorderedBody = { genre_name: "Acción", page_offset: 0, page_limit: 42 };
    const req2 = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(disorderedBody)
    });
    const res2 = await worker.fetch(req2, {}, defaultCtx);

    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("X-Edge-Cache"), "HIT", "Debe marcar HIT perimetral");
    assert.equal(
      fetchCalls.length,
      fetchCountAfterMiss,
      "No debe generar peticiones a Supabase en Cache HIT"
    );
  });

  test("Edge Caching RPC: Petición con JWT de usuario autenticado hace bypass directo sin almacenar en caché", async () => {
    const userJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.user-token";
    const body = { page_limit: 42, page_offset: 0 };
    const request = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${userJwt}`
      },
      body: JSON.stringify(body)
    });

    const response = await worker.fetch(request, {}, defaultCtx);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store, private");
    assert.equal(response.headers.get("X-Edge-Cache"), null, "Petición autenticada no debe portar X-Edge-Cache");
  });

  test("Edge Caching RPC: Clave de caché particionada con fecha de Madrid rota limpiamente", async () => {
    const body = { page_limit: 42, page_offset: 0, sort_field: "relevance" };
    const req = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);

    const storedUrls = Array.from(cacheStore.keys());
    const rpcCacheUrl = storedUrls.find((u) => u.includes("/_edge_cache/rpc/search_movies_offset"));
    assert.ok(rpcCacheUrl, "Debe existir una clave de caché perimetral para search_movies_offset");
    assert.match(rpcCacheUrl, /[?&]d=\d{4}-\d{2}-\d{2}/, "La clave de caché debe incluir el parámetro d=YYYY-MM-DD");
  });

  test("Negociación Markdown en /titulo/:slug/ entrega ficha Markdown y aísla la caché frente a HTML", async () => {
    // 1. Petición de un agente de IA con Accept: text/markdown
    const mdReq = new Request("https://videoclub.digital/titulo/chernobyl-2019/", {
      headers: { Accept: "text/markdown, text/plain" }
    });
    const mdRes = await worker.fetch(mdReq, {}, defaultCtx);

    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.equal(mdRes.headers.get("Vary"), "Accept");
    assert.ok(mdRes.headers.get("Link")?.includes('rel="canonical"'));
    assert.ok(mdRes.headers.get("x-markdown-tokens"), "Debe tener x-markdown-tokens");

    const mdText = await mdRes.text();
    assert.match(mdText, /# Chernobyl \(2019 - Miniserie\)/);
    assert.match(mdText, /Johan Renck/);
    assert.match(mdText, /Central Nuclear de Chernóbil/);
    assert.ok(mdText.length < 2000, "El payload de Markdown debe ser ligero (<2 KB)");

    // 2. Petición posterior de un navegador humano con Accept: text/html
    // Debe entregar HTML completo y NO el markdown cacheado (cero envenenamiento de caché)
    const htmlReq = new Request("https://videoclub.digital/titulo/chernobyl-2019/", {
      headers: { Accept: "text/html,application/xhtml+xml" }
    });
    const htmlRes = await worker.fetch(htmlReq, {}, defaultCtx);

    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get("Content-Type")?.includes("text/html"));
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /<!DOCTYPE html>/i);
  });

  test("Negociación Markdown en /:vip-slug/ entrega ficha Markdown de persona VIP con filmografía", async () => {
    const mdReq = new Request("https://videoclub.digital/christopher-nolan/", {
      headers: { Accept: "text/markdown" }
    });
    const mdRes = await worker.fetch(mdReq, {}, defaultCtx);

    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.equal(mdRes.headers.get("Vary"), "Accept");
    assert.ok(mdRes.headers.get("Link")?.includes('rel="canonical"'));
    assert.ok(mdRes.headers.get("x-markdown-tokens"), "Debe tener x-markdown-tokens");

    const mdText = await mdRes.text();
    assert.match(mdText, /# Christopher Nolan/);
    assert.match(mdText, /Director/);
    assert.match(mdText, /Fechas:\*\* 1970-/);
    assert.match(mdText, /Lugar de nacimiento:\*\* Londres, UK/);
    assert.match(mdText, /Apasionado del medio audiovisual/);
    assert.match(mdText, /Filmografía Destacada como Director/);
    assert.match(mdText, /Origen \(2010\)/);
    assert.ok(mdText.length < 3000, "El perfil de persona VIP en Markdown debe ser ligero (<3 KB)");
  });

  test("Negociación Markdown en rutas de taxonomía (/genero/:slug/) entrega listado estructurado y aísla la caché frente a HTML", async () => {
    // 1. Petición de un agente de IA con Accept: text/markdown en /genero/sci-fi/
    const mdReq = new Request("https://videoclub.digital/genero/sci-fi/", {
      headers: { Accept: "text/markdown" }
    });
    const mdRes = await worker.fetch(mdReq, {}, defaultCtx);

    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.equal(mdRes.headers.get("Vary"), "Accept");
    assert.ok(mdRes.headers.get("Link")?.includes('rel="canonical"'));
    assert.ok(mdRes.headers.get("x-markdown-tokens"), "Debe tener x-markdown-tokens");
    assert.ok(mdRes.headers.get("Strict-Transport-Security"), "Debe tener cabecera HSTS");
    assert.equal(mdRes.headers.get("X-Content-Type-Options"), "nosniff");

    const mdText = await mdRes.text();
    // H1 y metadatos de categoría
    assert.match(mdText, /# Películas y Series de Ciencia Ficción/);
    assert.match(mdText, /Categoría:\*\* Género/);
    assert.match(mdText, /URL canónica:\*\* https:\/\/videoclub\.digital\/genero\/sci-fi\//);

    // H2 y títulos con enlaces canónicos y metadatos
    assert.match(mdText, /## Títulos Destacados/);
    assert.match(mdText, /\[Matrix\]\(https:\/\/videoclub\.digital\/titulo\/matrix-1999\/\)/);
    assert.match(mdText, /Dirección:\*\* Hermanas Wachowski/);
    assert.match(mdText, /FilmAffinity: 7\.9/);

    // 2. Petición subsiguiente de un navegador con Accept: text/html (verificar aislamiento de caché perimetral)
    const htmlReq = new Request("https://videoclub.digital/genero/sci-fi/", {
      headers: { Accept: "text/html,application/xhtml+xml" }
    });
    const htmlRes = await worker.fetch(htmlReq, {}, defaultCtx);

    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get("Content-Type")?.includes("text/html"));
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /<!DOCTYPE html>/i);
  });

  test("Negociación Markdown con Accept: text/plain en taxonomías (/seleccion/:slug/ y /pais/:slug/)", async () => {
    // 1. Selección editorial con Accept: text/plain
    const selReq = new Request("https://videoclub.digital/seleccion/criterion/", {
      headers: { Accept: "text/plain" }
    });
    const selRes = await worker.fetch(selReq, {}, defaultCtx);

    assert.equal(selRes.status, 200);
    assert.equal(selRes.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.equal(selRes.headers.get("Vary"), "Accept");
    assert.ok(selRes.headers.get("Link")?.includes('rel="canonical"'));
    const selText = await selRes.text();
    assert.match(selText, /# The Criterion Collection/);
    assert.match(selText, /Categoría:\*\* Colección/);

    // 2. País con Accept: text/markdown, text/plain
    const countryReq = new Request("https://videoclub.digital/pais/espana/", {
      headers: { Accept: "text/markdown, text/plain" }
    });
    const countryRes = await worker.fetch(countryReq, {}, defaultCtx);

    assert.equal(countryRes.status, 200);
    assert.equal(countryRes.headers.get("Content-Type"), "text/markdown; charset=utf-8");
    assert.equal(countryRes.headers.get("Vary"), "Accept");
    const countryText = await countryRes.text();
    assert.match(countryText, /# Cine de España/);
    assert.match(countryText, /Categoría:\*\* País/);
  });

  test("Proxy Público /api/rpc/get_director_suggestions: cachea MISS -> HIT y descarta entradas cortas o >80 chars sin ir a Supabase", async () => {
    const beforeCalls = fetchCalls.length;
    const shortRes = await worker.fetch(
      new Request("https://videoclub.digital/api/rpc/get_director_suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ search_term: "a" })
      }),
      {},
      defaultCtx
    );
    assert.equal(shortRes.status, 200);
    assert.deepEqual(await shortRes.json(), []);
    assert.equal(fetchCalls.length, beforeCalls, "Términos <2 chars deben cortocircuitarse en el Edge sin consultar Supabase");

    const req1 = new Request("https://videoclub.digital/api/rpc/get_director_suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ search_term: "Nolan" })
    });
    const res1 = await worker.fetch(req1, {}, defaultCtx);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("X-Edge-Cache"), "MISS");
    assert.equal(res1.headers.get("X-Content-Type-Options"), "nosniff");
    assert.deepEqual(await res1.json(), [{ suggestion: "Christopher Nolan" }]);
    const afterMissCalls = fetchCalls.length;

    const req2 = new Request("https://videoclub.digital/api/rpc/get_director_suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ search_term: " nolan " })
    });
    const res2 = await worker.fetch(req2, {}, defaultCtx);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("X-Edge-Cache"), "HIT");
    assert.equal(fetchCalls.length, afterMissCalls, "Cache HIT debe evitar nueva consulta a Supabase");

    const getRes = await worker.fetch(new Request("https://videoclub.digital/api/rpc/get_director_suggestions"), {}, defaultCtx);
    assert.equal(getRes.status, 405);
  });

  test("Proxy Público /api/rest/:table: permite allowlist (GET cacheado MISS->HIT) y bloquea tablas privadas (403) y escrituras (405)", async () => {
    const forbiddenRes = await worker.fetch(new Request("https://videoclub.digital/api/rest/user_movie_entries?select=*"), {}, defaultCtx);
    assert.equal(forbiddenRes.status, 403);

    const writeRes = await worker.fetch(new Request("https://videoclub.digital/api/rest/studios", { method: "POST" }), {}, defaultCtx);
    assert.equal(writeRes.status, 405);

    const req1 = new Request("https://videoclub.digital/api/rest/studios?limit=1&code=eq.a24&select=code,thumbhash_st");
    const res1 = await worker.fetch(req1, {}, defaultCtx);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("X-Edge-Cache"), "MISS");
    assert.deepEqual(await res1.json(), [{ code: "a24", thumbhash_st: "data:image/webp;base64,sample" }]);
    const afterMissCalls = fetchCalls.length;

    // Mismos parámetros en distinto orden deben golpear exactamente la misma clave canónica
    const req2 = new Request("https://videoclub.digital/api/rest/studios?select=code,thumbhash_st&code=eq.a24&limit=1");
    const res2 = await worker.fetch(req2, {}, defaultCtx);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("X-Edge-Cache"), "HIT");
    assert.equal(fetchCalls.length, afterMissCalls, "Parámetros equivalentes en distinto orden deben reutilizar caché");
  });

  test("Etapa 4: seo-modal-<hash>.css se sirve inmutable y con nosniff desde Edge Memory", async () => {
    const req = new Request(`https://videoclub.digital/${SEO_MODAL_CSS_FILENAME}`);
    const res = await worker.fetch(req, {}, defaultCtx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/css; charset=utf-8");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.ok(res.headers.get("Cache-Control").includes("immutable"));
    const css = await res.text();
    assert.ok(css.includes(".quick-view-modal"), "seo-modal CSS debe incluir estilos de vista rápida");
  });

  test("Etapa 4: Endurecimiento /api/rpc/search_movies_offset (límite 413 y allowlist anti-poisoning) y /internal/purge (límite 200 slugs)", async () => {
    // 1. Payload > 4096 bytes devuelve 413
    const hugeRes = await worker.fetch(
      new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ search_term: "a".repeat(5000) }),
      }),
      {},
      defaultCtx
    );
    assert.equal(hugeRes.status, 413);

    // 2. Parámetros basura fuera de allowlist no fragmentan la clave de caché
    const reqClean = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ genre_name: "Drama", page_limit: 42, page_offset: 0 }),
    });
    const resClean = await worker.fetch(reqClean, {}, defaultCtx);
    assert.equal(resClean.status, 200);
    assert.equal(resClean.headers.get("X-Edge-Cache"), "MISS");
    const fetchesAfterClean = fetchCalls.length;

    const reqNoisy = new Request("https://videoclub.digital/api/rpc/search_movies_offset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ genre_name: "Drama", page_limit: 42, page_offset: 0, evil_buster: "rand-12345" }),
    });
    const resNoisy = await worker.fetch(reqNoisy, {}, defaultCtx);
    assert.equal(resNoisy.status, 200);
    assert.equal(resNoisy.headers.get("X-Edge-Cache"), "HIT", "Parámetros basura deben descartarse para evitar cache-busting");
    assert.equal(fetchCalls.length, fetchesAfterClean);

    // 3. /internal/purge rechaza lotes > 200 slugs con 400 Bad Request
    const tooManySlugs = Array.from({ length: 201 }, (_, i) => `slug-${i}`);
    const purgeOverRes = await worker.fetch(
      new Request("https://videoclub.digital/internal/purge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer test-secret",
        },
        body: JSON.stringify({ slugs: tooManySlugs }),
      }),
      { PURGE_SECRET: "test-secret" },
      defaultCtx
    );
    assert.equal(purgeOverRes.status, 400);
  });

  test("Etapa 4: VIP dual-role carga 1 sola imagen LCP eager, pide get_count:false y filtra IGNORED_ACTORS en SSR", async () => {
    VIP_SLUGS.add("clint-eastwood");
    const callsBefore = fetchCalls.length;
    const res = await worker.fetch(new Request("https://videoclub.digital/clint-eastwood/"), {}, defaultCtx);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.equal((html.match(/loading="eager"/g) || []).length, 1, "Incluso un VIP con doble filmografía debe emitir solo 1 imagen eager");
    assert.ok(!html.includes("?_p="), "La página VIP dual-role no debe incluir enlaces ?_p=");
    assert.ok(html.includes('content="#eceff2"'), "theme-color claro debe coincidir con #eceff2 de la SPA");

    const rpcCalls = fetchCalls
      .slice(callsBefore)
      .filter((c) => String(c.url).includes("/rpc/search_movies_offset"));
    assert.ok(rpcCalls.length >= 2, "VIP dual-role debe consultar ambas filmografías");
    for (const c of rpcCalls) {
      const payload = JSON.parse(c.init.body);
      assert.equal(payload.get_count, false, "fetchPersonFilmography debe invocar get_count: false");
    }

    // Verificar IGNORED_ACTORS_SET en render-movie y render-markdown
    const { renderMovieHtml } = await viteEnv.server.ssrLoadModule("/cloudflare/seo/render-movie.js");
    const { renderMovieMarkdown } = await viteEnv.server.ssrLoadModule("/cloudflare/seo/render-markdown.js");
    const animMovie = {
      id: 999,
      title: "Toy Story",
      slug: "toy-story-1995",
      year: 1995,
      type: "SM",
      directors_list: "John Lasseter",
      actors_list: "Animación, (A), Tom Hanks, Documental",
      genres_list: "Animación",
      countries: { code: "US", name: "EEUU" },
    };
    const movieHtml = renderMovieHtml(animMovie);
    assert.ok(movieHtml.includes("Tom Hanks"));
    assert.ok(movieHtml.includes("Animación"), "Debe mostrar 'Animación' como texto plano en Reparto (paridad SPA)");
    assert.ok(movieHtml.includes("Documental"), "Debe mostrar 'Documental' como texto plano en Reparto (paridad SPA)");
    assert.ok(!movieHtml.includes('href="/actor/animacion/"'), "No debe renderizar 'Animación' como enlace de actor");
    assert.ok(!movieHtml.includes('href="/actor/documental/"'), "No debe renderizar 'Documental' como enlace de actor");
    assert.ok(!movieHtml.includes('href="/actor/a/"'), "No debe renderizar '(A)' como enlace de actor");
    assert.ok(
      movieHtml.includes('<span data-template="year"><a href="/?year=1995" class="year-link">1995</a>\u00A0(M)</span>'),
      "El bloque data-template='year' no debe incluir saltos ni indentación internos (rompe white-space: pre)"
    );

    const movieMd = renderMovieMarkdown(animMovie);
    assert.ok(movieMd.includes("Miniserie"), "Debe detectar miniserie mediante isMiniseriesType SSOT");
    assert.ok(movieMd.includes("Tom Hanks"));
    assert.ok(!movieMd.includes("(A)"), "Markdown no debe incluir tokens ignorados en reparto");
  });

  test("PERF-04: /api/rest/vip-slugs agrega slugs en array plano, cachea MISS -> HIT y rechaza POST (405)", async () => {
    const prevFetch = globalThis.fetch;
    let peopleCalls = 0;
    globalThis.fetch = async (input, init) => {
      const u = typeof input === "string" ? input : input.url;
      if (u.includes("/rest/v1/people?select=slug&vip=neq.0&slug=not.is.null")) {
        peopleCalls++;
        return new Response(
          JSON.stringify([
            { slug: "Christopher-Nolan" },
            { slug: "clint-eastwood" },
            { slug: "clint-eastwood" },
            { slug: null },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return prevFetch(input, init);
    };

    try {
      const req1 = new Request("https://videoclub.digital/api/rest/vip-slugs", { method: "GET" });
      const res1 = await worker.fetch(req1, {}, defaultCtx);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("X-Edge-Cache"), "MISS");
      assert.equal(res1.headers.get("Cache-Control"), "public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400");
      const data1 = await res1.json();
      assert.deepEqual(data1, ["christopher-nolan", "clint-eastwood"]);
      assert.equal(peopleCalls, 1);

      const req2 = new Request("https://videoclub.digital/api/rest/vip-slugs", { method: "GET" });
      const res2 = await worker.fetch(req2, {}, defaultCtx);
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("X-Edge-Cache"), "HIT");
      assert.equal(peopleCalls, 1, "HIT no debe volver a consultar Supabase");

      const reqPost = new Request("https://videoclub.digital/api/rest/vip-slugs", { method: "POST" });
      const resPost = await worker.fetch(reqPost, {}, defaultCtx);
      assert.equal(resPost.status, 405);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("PERF-09: /api/rpc/get_person_collaborators cachea MISS -> HIT, descarta roles inválidos y aplica tope 413", async () => {
    const prevFetch = globalThis.fetch;
    let rpcCalls = 0;
    globalThis.fetch = async (input, init) => {
      const u = typeof input === "string" ? input : input.url;
      if (u.includes("/rest/v1/rpc/get_person_collaborators")) {
        rpcCalls++;
        return new Response(
          JSON.stringify({ directors: ["Quentin Tarantino"], actors: ["Samuel L. Jackson", "John Travolta"] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return prevFetch(input, init);
    };

    try {
      const req1 = new Request("https://videoclub.digital/api/rpc/get_person_collaborators", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ p_role: "actor", p_name: "Samuel L. Jackson" }),
      });
      const res1 = await worker.fetch(req1, {}, defaultCtx);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("X-Edge-Cache"), "MISS");
      assert.deepEqual(await res1.json(), {
        directors: ["Quentin Tarantino"],
        actors: ["Samuel L. Jackson", "John Travolta"],
      });
      assert.equal(rpcCalls, 1);

      const req2 = new Request("https://videoclub.digital/api/rpc/get_person_collaborators", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ p_role: "actor", p_name: "samuel l. jackson" }),
      });
      const res2 = await worker.fetch(req2, {}, defaultCtx);
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("X-Edge-Cache"), "HIT");
      assert.equal(rpcCalls, 1, "HIT no debe volver a consultar Supabase");

      const reqInvalid = new Request("https://videoclub.digital/api/rpc/get_person_collaborators", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ p_role: "producer", p_name: "Test" }),
      });
      const resInvalid = await worker.fetch(reqInvalid, {}, defaultCtx);
      assert.equal(resInvalid.status, 200);
      assert.deepEqual(await resInvalid.json(), { directors: [], actors: [] });
      assert.equal(rpcCalls, 1, "Rol inválido no debe llegar a Supabase");

      const reqLarge = new Request("https://videoclub.digital/api/rpc/get_person_collaborators", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(600),
      });
      const resLarge = await worker.fetch(reqLarge, {}, defaultCtx);
      assert.equal(resLarge.status, 413);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("seo-types.js: todos los exports están definidos (sin imports rotos en Vite SSR)", () => {
    assert.ok(seoTypesModule && typeof seoTypesModule === "object");
    const exportsList = Object.entries(seoTypesModule);
    assert.ok(exportsList.length > 0, "seo-types.js debe tener exports");
    for (const [key, value] of exportsList) {
      assert.notEqual(
        value,
        undefined,
        `Export '${key}' en seo-types.js no debe ser undefined (posible import roto o mal referenciado)`
      );
    }
  });

  test("esbuild: el Cloudflare Worker se empaqueta sin errores (paridad estricta con Wrangler)", async () => {
    const esbuild = await import("esbuild");
    const result = await esbuild.build({
      entryPoints: ["cloudflare/worker.js"],
      bundle: true,
      format: "esm",
      platform: "neutral",
      write: false,
      logLevel: "silent",
    });
    assert.equal(result.errors.length, 0, "esbuild no debe registrar ningún error de empaquetado");
  });
});


