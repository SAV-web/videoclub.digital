import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, test } from "node:test";
import { startViteSsrServer } from "./helpers/vite-ssr.mjs";
import { createMockDomElement } from "./helpers/mock-dom.mjs";

let viteEnv;
let apiModule;
let seoModule;
let ratingModule;
let stateModule;
let utilsModule;
let authModule;

before(async () => {
  viteEnv = await startViteSsrServer([
    "/src/js/api.ts",
    "/src/js/seo.ts",
    "/src/js/components/rating.ts",
    "/src/js/state.ts",
    "/src/js/utils.ts",
    "/src/js/auth.ts",
  ]);
  [apiModule, seoModule, ratingModule, stateModule, utilsModule, authModule] = viteEnv.modules;
});

after(async () => {
  await viteEnv?.close();
});

describe("api.ts (Normalización de Caché y Parámetros RPC)", () => {
  test("shapeRawMovieRow normaliza filas relacionales de Supabase y sincroniza estado de usuario", () => {
    stateModule.clearUserMovieData();

    const rawRow = {
      id: 99,
      title: "Pulp Fiction",
      original_title: "pulp fiction",
      type: "M",
      year_end: "2000",
      episodes: 10,
      countries: { name: "Estados Unidos", code: "US" },
      user_movie_entries: [{ rating: 9, on_watchlist: true }],
    };

    const shaped = apiModule.shapeRawMovieRow(rawRow);

    assert.strictEqual(shaped.id, 99);
    assert.strictEqual(shaped.original_title, "pulp fiction");
    assert.strictEqual(shaped.year_end, null);
    assert.strictEqual(shaped.episodes, null);
    assert.strictEqual(shaped.country, "Estados Unidos");
    assert.strictEqual(shaped.country_code, "US");
    assert.strictEqual(typeof shaped.last_synced_at, "number");
    assert.strictEqual("countries" in shaped, false);
    assert.strictEqual("user_movie_entries" in shaped, false);

    const userData = stateModule.getUserDataForMovie(99);
    assert.deepEqual(userData, { rating: 9, onWatchlist: true, note: null });
  });

  test("shapeRawMovieRow normaliza rigurosamente last_synced_at (ISO, null, number) y series", () => {
    // 1. last_synced_at como ISO string
    const isoRow = { id: 101, title: "Breaking Bad", type: "S", year_end: "2013", episodes: 62, last_synced_at: "2026-08-18T10:00:00.000Z" };
    const shapedIso = apiModule.shapeRawMovieRow(isoRow);
    assert.strictEqual(shapedIso.id, 101);
    assert.strictEqual(shapedIso.year_end, "2013");
    assert.strictEqual(shapedIso.episodes, 62);
    assert.strictEqual(typeof shapedIso.last_synced_at, "number");
    assert.strictEqual(shapedIso.last_synced_at, Math.floor(new Date("2026-08-18T10:00:00.000Z").getTime() / 1000));

    // 2. last_synced_at como null / undefined -> devuelve 0 numérico seguro
    const nullRow = { id: 102, title: "Sin Fecha", last_synced_at: null };
    const shapedNull = apiModule.shapeRawMovieRow(nullRow);
    assert.strictEqual(typeof shapedNull.last_synced_at, "number");
    assert.strictEqual(shapedNull.last_synced_at, 0);

    // 3. last_synced_at ya numérico
    const numRow = { id: 103, title: "Con Timestamp", last_synced_at: 1723975200 };
    const shapedNum = apiModule.shapeRawMovieRow(numRow);
    assert.strictEqual(shapedNum.last_synced_at, 1723975200);
  });



  test("createCanonicalCacheKey normaliza claves desordenadas y elimina campos nulos", () => {
    const key1 = apiModule.createCanonicalCacheKey({ actor: "Tom Hanks", year: "2010-2020", genre: null }, 1, 42);
    const key2 = apiModule.createCanonicalCacheKey({ year: "2010-2020", actor: "tom hanks" }, 1, 42);
    
    assert.strictEqual(key1, key2);
  });

  test("parseYearRange desboundea 1900 e incluye años previos", () => {
    const rangeMin = apiModule.parseYearRange("1900-2026");
    assert.strictEqual(rangeMin.start, null);
    assert.strictEqual(rangeMin.end, null);

    const rangeCustom = apiModule.parseYearRange("1950-1980");
    assert.strictEqual(rangeCustom.start, 1950);
    assert.strictEqual(rangeCustom.end, 1980);
  });

  test("stateToRpcParams traduce estado de cliente a contrato PostgreSQL", () => {
    const rpcParams = apiModule.stateToRpcParams(
      { actor: "Quentin Tarantino", mediaType: "movies", sort: "year,desc" },
      2,
      42,
      true,
      null
    );

    assert.strictEqual(rpcParams.actor_name, "Quentin Tarantino");
    assert.strictEqual(rpcParams.actor_name_2, undefined);
    assert.strictEqual(rpcParams.media_type, "movies");
    assert.strictEqual(rpcParams.sort_field, "year");
    assert.strictEqual(rpcParams.sort_direction, "desc");
    assert.strictEqual(rpcParams.page_limit, 42);
    assert.strictEqual(rpcParams.page_offset, 42);

    const dualRpcParams = apiModule.stateToRpcParams(
      { actor: "Al Pacino", actor2: "Robert De Niro" },
      1,
      42,
      true,
      null
    );
    assert.strictEqual(dualRpcParams.actor_name, "Al Pacino");
    assert.strictEqual(dualRpcParams.actor_name_2, "Robert De Niro");
  });

  test("filtro de precisión de directores discrimina de forma exacta y no confunde 'Daniels' con 'Lee Daniels' o 'Greg Daniels'", () => {
    const rawMovies = [
      utilsModule.mapMoviePayload(apiModule.shapeRawMovieRow({ id: 1, title: "Todo a la vez en todas partes", directors_list: "Dan Kwan, Daniel Scheinert, Daniels" })),
      utilsModule.mapMoviePayload(apiModule.shapeRawMovieRow({ id: 2, title: "Swiss Army Man", directors_list: "Dan Kwan, Daniel Scheinert, Daniels" })),
      utilsModule.mapMoviePayload(apiModule.shapeRawMovieRow({ id: 3, title: "Precious", directors_list: "Lee Daniels" })),
      utilsModule.mapMoviePayload(apiModule.shapeRawMovieRow({ id: 4, title: "The Office", directors_list: "Greg Daniels, Ricky Gervais, Stephen Merchant" })),
      utilsModule.mapMoviePayload(apiModule.shapeRawMovieRow({ id: 5, title: "Taxi", directors_list: "James L. Brooks, Stan Daniels" }))
    ];

    const targetDirClean = "daniels";
    const filtered = rawMovies.filter(m =>
      m.parsedDirectors && m.parsedDirectors.some(d => {
        const cleanD = d.toLowerCase().replace(/[^a-z0-9]/g, "");
        return cleanD === targetDirClean;
      })
    );

    assert.strictEqual(filtered.length, 2, "Solo deben coincidir las 2 películas de Daniels");
    assert.strictEqual(filtered[0].id, 1);
    assert.strictEqual(filtered[1].id, 2);
    assert.ok(filtered.every(m => !m.directors_list.includes("Lee Daniels") && !m.directors_list.includes("Greg Daniels")));
  });
});

describe("seo.ts (Metadatos SEO y Esquemas JSON-LD)", () => {
  test("buildSeoTitle genera títulos limpios según tipo de medio y filtros", () => {
    const resMovie = seoModule.buildSeoTitle({ genre: "accion", mediaType: "movies" });
    assert.ok(resMovie.pageTitle.includes("Películas de Accion"));

    const resSeries = seoModule.buildSeoTitle({ genre: "drama", mediaType: "series" });
    assert.ok(resSeries.pageTitle.includes("Series de Drama"));

    const resSearch = seoModule.buildSeoTitle({ searchTerm: "Matrix" });
    assert.ok(resSearch.pageTitle.includes('Resultados para "Matrix"'));
  });

  test("buildItemListSchema genera JSON-LD válido para Google Rich Snippets", () => {
    const mockMovies = [
      { id: 1, title: "Inception", year: 2010 },
      { id: 2, title: "Interstellar", year: 2014 }
    ];
    const schema = seoModule.buildItemListSchema(mockMovies, 2, "https://videoclub.digital");

    assert.strictEqual(schema["@type"], "ItemList");
    assert.strictEqual(schema.numberOfItems, 2);
    assert.strictEqual(schema.itemListElement[0].item.name, "Inception");
    assert.strictEqual(schema.itemListElement[1].item.name, "Interstellar");
  });

  test("buildBreadcrumbSchema genera la estructura de migas de pan correcta y URLs canónicas", () => {
    // 1. Género Sci-Fi
    const schemaGenre = seoModule.buildBreadcrumbSchema({ genre: "Sci-Fi" });
    assert.strictEqual(schemaGenre["@type"], "BreadcrumbList");
    assert.strictEqual(schemaGenre.itemListElement.length, 3);
    assert.strictEqual(schemaGenre.itemListElement[0].name, "Inicio");
    assert.strictEqual(schemaGenre.itemListElement[0].item, "https://videoclub.digital/");
    assert.strictEqual(schemaGenre.itemListElement[1].name, "Catálogo");
    assert.strictEqual(schemaGenre.itemListElement[1].item, "https://videoclub.digital/");
    assert.strictEqual(schemaGenre.itemListElement[2].name, "Sci-Fi");
    assert.strictEqual(schemaGenre.itemListElement[2].item, "https://videoclub.digital/sci-fi/");

    // 2. Director + Películas
    const schemaDir = seoModule.buildBreadcrumbSchema({ director: "Lars von Trier", mediaType: "movies" }, "https://videoclub.digital/");
    assert.strictEqual(schemaDir.itemListElement[1].name, "Películas");
    assert.strictEqual(schemaDir.itemListElement[1].item, "https://videoclub.digital/?type=movies");
    assert.strictEqual(schemaDir.itemListElement[2].name, "Lars von Trier");
    assert.strictEqual(schemaDir.itemListElement[2].item, "https://videoclub.digital/director/lars-von-trier/?type=movies");

    // 3. Estudio Warner
    const schemaStudio = seoModule.buildBreadcrumbSchema({ studio: "warner" }, "https://videoclub.digital/");
    assert.strictEqual(schemaStudio.itemListElement[2].name, "Warner Bros.");
    assert.strictEqual(schemaStudio.itemListElement[2].item, "https://videoclub.digital/warner/");

    // 4. Doble VIP con actor como rol primario + director secundario
    const schemaActorFirst = seoModule.buildBreadcrumbSchema(
      { actor: "Al Pacino", director: "Brian De Palma", primaryPersonRole: "actor" },
      "https://videoclub.digital/"
    );
    assert.strictEqual(schemaActorFirst.itemListElement[2].name, "Al Pacino + Brian De Palma");
    assert.strictEqual(
      schemaActorFirst.itemListElement[2].item,
      "https://videoclub.digital/actor/al-pacino/?director=brian-de-palma"
    );
  });

  test("buildSeoTitle y buildSeoDescription respetan primaryPersonRole === 'actor' en cruces VIP", () => {
    const titleActFirst = seoModule.buildSeoTitle({
      actor: "al pacino",
      director: "brian de palma",
      primaryPersonRole: "actor",
      mediaType: "all",
    });
    assert.strictEqual(titleActFirst.ogTitle, "Películas y series con Al Pacino de Brian De Palma");

    const titleDirFirst = seoModule.buildSeoTitle({
      actor: "al pacino",
      director: "brian de palma",
      primaryPersonRole: "director",
      mediaType: "all",
    });
    assert.strictEqual(titleDirFirst.ogTitle, "Películas y series de Brian De Palma con Al Pacino");

    const descActFirst = seoModule.buildSeoDescription("Películas", {
      actor: "Al Pacino",
      director: "Brian De Palma",
      primaryPersonRole: "actor",
    });
    assert.ok(descActFirst.includes("con Al Pacino, dirigidas por Brian De Palma"));
  });

  test("buildSeoDescription genera meta descripción dentro del límite de 160 caracteres", () => {
    const desc = seoModule.buildSeoDescription("Películas", { genre: "Acción", year: "1990-2000" }, [{ title: "Matrix" }]);
    assert.ok(desc.length <= 160);
    assert.ok(desc.includes("Catálogo de películas"));
  });

  test("getCanonicalUrl colapsa facetas y parámetros efímeros hacia la categoría base limpia", () => {
    // 1. Taxonomía con año, orden y página 2: colapsa a la categoría limpia
    const canonicalGenre = seoModule.getCanonicalUrl({ genre: "sci-fi", year: "1999", sort: "year,desc" }, 2);
    assert.equal(canonicalGenre, "https://videoclub.digital/sci-fi/");

    // 2. Director con sort: colapsa a la ruta limpia del director
    const canonicalDirector = seoModule.getCanonicalUrl({ director: "Christopher Nolan", sort: "nota-fa" }, 1);
    assert.equal(canonicalDirector, "https://videoclub.digital/director/christopher-nolan/");

    // 3. Catálogo base con filtros secundarios: colapsa a la raíz
    const canonicalHome = seoModule.getCanonicalUrl({ sort: "year,desc", mediaType: "movies" }, 3);
    assert.equal(canonicalHome, "https://videoclub.digital/");
  });
});

describe("rating.ts (Cálculo Visual y Estados de Valoración)", () => {
  test("resolveNextRating cicla correctamente el nivel 1 (suspenso -> aprobado -> limpiar)", () => {
    assert.equal(ratingModule.resolveNextRating(null, 1), 2);
    assert.equal(ratingModule.resolveNextRating(2, 1), 5);
    assert.equal(ratingModule.resolveNextRating(5, 1), null);
  });

  test("resolveWatchlistMutationOnRate y resolveRatingMutationOnWatchlist mantienen exclusividad mutua", () => {
    assert.equal(ratingModule.resolveWatchlistMutationOnRate(8), false);
    assert.equal(ratingModule.resolveWatchlistMutationOnRate(null), undefined);
    assert.equal(ratingModule.resolveRatingMutationOnWatchlist(true), null);
    assert.equal(ratingModule.resolveRatingMutationOnWatchlist(false), undefined);
  });

  test("calculateUserStars traduce nota numérica (0-10) a niveles de 1 a 3 estrellas", () => {
    assert.strictEqual(ratingModule.calculateUserStars(2), 0); // Suspenso (2)
    assert.strictEqual(ratingModule.calculateUserStars(5), 1); // Aprobado (5)
    assert.strictEqual(ratingModule.calculateUserStars(7), 2); // Notable (7)
    assert.strictEqual(ratingModule.calculateUserStars(9), 3); // Sobresaliente (9)
    assert.strictEqual(ratingModule.calculateUserStars(null), 0);
  });

  test("getRatingPresentationState calcula el estado visual para tarjeta según sesión y promedio", () => {
    const loggedOutState = ratingModule.getRatingPresentationState(
      { id: 1, title: "Test", avg_rating: 8.5 },
      null,
      false
    );
    assert.strictEqual(loggedOutState.showUserRating, false);
    assert.strictEqual(loggedOutState.showAverageRating, true);

    const loggedInState = ratingModule.getRatingPresentationState(
      { id: 1, title: "Test", avg_rating: 8.5 },
      { rating: 9, onWatchlist: false },
      true
    );
    assert.strictEqual(loggedInState.showUserRating, true);
    assert.strictEqual(loggedInState.showAverageRating, false);

    const suspensoAverageState = ratingModule.getRatingPresentationState(
      { id: 1, title: "Test Suspenso", avg_rating: 4.8 },
      null,
      false
    );
    assert.strictEqual(suspensoAverageState.showUserRating, false);
    assert.strictEqual(suspensoAverageState.showAverageRating, false);
    assert.strictEqual(suspensoAverageState.showEmptyAverage, true);
  });

  test("setupCardRatings valida enlaces externos con sanitizeExternalUrl (acepta https:// y rechaza http:// o inseguros)", () => {
    const container = createMockDomElement("div");
    const faLink = createMockDomElement("a");
    faLink.setAttribute("data-template", "fa-link");
    const imdbLink = createMockDomElement("a");
    imdbLink.setAttribute("data-template", "imdb-link");
    container.appendChild(faLink);
    container.appendChild(imdbLink);

    container.querySelector = (sel) => {
      if (sel.includes("fa-link")) return faLink;
      if (sel.includes("imdb-link")) return imdbLink;
      return null;
    };

    // 1. URLs seguras https://
    ratingModule.setupCardRatings(container, {
      fa_id: "https://www.filmaffinity.com/es/film123.html",
      fa_rating: 8.5,
      imdb_id: "https://www.imdb.com/title/tt1234567/",
      imdb_rating: 9.0
    });
    assert.equal(faLink.href, "https://www.filmaffinity.com/es/film123.html");
    assert.equal(faLink.classList.contains("disabled"), false);
    assert.equal(imdbLink.href, "https://www.imdb.com/title/tt1234567/");
    assert.equal(imdbLink.classList.contains("disabled"), false);

    // 2. URLs inseguras http:// o malformadas (deben quedar deshabilitadas sin href ni aria-label)
    ratingModule.setupCardRatings(container, {
      fa_id: "http://insecure-filmaffinity.com/film123.html",
      fa_rating: 8.5,
      imdb_id: "javascript:alert(1)",
      imdb_rating: 9.0
    });
    assert.equal(faLink.getAttribute("href"), null);
    assert.equal(faLink.classList.contains("disabled"), true);
    assert.equal(faLink.hasAttribute("aria-label"), false);
    assert.equal(imdbLink.getAttribute("href"), null);
    assert.equal(imdbLink.classList.contains("disabled"), true);
    assert.equal(imdbLink.hasAttribute("aria-label"), false);
  });
});

describe("state.ts (Contador y Gestor de Watchlist)", () => {
  test("getWatchlistCount calcula el total de películas en watchlist con precisión", () => {
    stateModule.clearUserMovieData();
    assert.equal(stateModule.getWatchlistCount(), 0);

    stateModule.updateUserDataForMovie(101, { onWatchlist: true, rating: null });
    stateModule.updateUserDataForMovie(102, { onWatchlist: false, rating: 8 });
    stateModule.updateUserDataForMovie(103, { onWatchlist: true, rating: null });

    assert.equal(stateModule.getWatchlistCount(), 2);

    stateModule.updateUserDataForMovie(101, { onWatchlist: false });
    assert.equal(stateModule.getWatchlistCount(), 1);

    stateModule.clearUserMovieData();
    assert.equal(stateModule.getWatchlistCount(), 0);
  });
});

describe("public/sw.js (Service Worker Interceptor & Origin Isolation)", () => {
  function loadSwSandbox({ fetchImpl } = {}) {
    const swCode = fs.readFileSync("public/sw.js", "utf8");
    const listeners = {};
    const stores = new Map();

    const getStore = (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return stores.get(name);
    };
    const keyOf = (req) => (typeof req === "string" ? req : req.url);

    const mockCaches = {
      open: async (name) => {
        const store = getStore(name);
        return {
          addAll: async (urls) => {
            for (const u of urls) {
              store.set(u, new Response(`cached:${u}`, { status: 200, headers: { "Content-Type": "text/html" } }));
            }
          },
          match: async (req) => {
            const val = store.get(keyOf(req));
            return val ? val.clone() : undefined;
          },
          put: async (req, res) => {
            store.set(keyOf(req), res.clone());
          },
          keys: async () => Array.from(store.keys()),
          delete: async (k) => store.delete(keyOf(k)),
        };
      },
      match: async (req) => {
        const k = keyOf(req);
        for (const store of stores.values()) {
          if (store.has(k)) return store.get(k).clone();
        }
        return undefined;
      },
      keys: async () => Array.from(stores.keys()),
      delete: async (name) => stores.delete(name),
    };

    const mockSelf = {
      location: { origin: "https://videoclub.digital" },
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      clients: { claim: () => Promise.resolve(), matchAll: async () => [] },
      skipWaiting: () => Promise.resolve(),
    };

    const mockFetch = fetchImpl || (async () => new Response("ok", { status: 200 }));
    const runner = new Function("self", "caches", "fetch", "URL", "Response", "Request", swCode);
    runner(mockSelf, mockCaches, mockFetch, URL, Response, Request);

    const dispatchFetch = (req) => {
      let responded = null;
      listeners.fetch({
        request: req,
        respondWith: (p) => {
          responded = Promise.resolve(p);
        },
      });
      return responded;
    };

    return { listeners, stores, mockCaches, dispatchFetch };
  }

  test("sw.js aplica aislamiento estricto por origen (url.origin !== self.location.origin)", () => {
    const swCode = fs.readFileSync("public/sw.js", "utf8");
    assert.match(
      swCode,
      /url\.origin !== self\.location\.origin/,
      "Debe contener la guarda de aislamiento estricto por origen",
    );
    assert.match(
      swCode,
      /request\.method !== ['"]GET['"]/,
      "Debe descartar métodos no-GET",
    );
  });

  test("sw.js hace bypass en /api/*, rutas SEO prefijadas, cross-origin y métodos no-GET", () => {
    const { dispatchFetch } = loadSwSandbox();

    assert.equal(dispatchFetch({ url: "https://videoclub.digital/api/rest/studios?limit=1", method: "GET", mode: "cors", destination: "" }), null);
    assert.equal(dispatchFetch({ url: "https://videoclub.digital/api/rpc/search_movies_offset", method: "POST", mode: "cors", destination: "" }), null);
    assert.equal(dispatchFetch({ url: "https://videoclub.digital/titulo/chernobyl-2019/", method: "GET", mode: "navigate", destination: "document" }), null);
    assert.equal(dispatchFetch({ url: "https://videoclub.digital/genero/sci-fi/", method: "GET", mode: "navigate", destination: "document" }), null);
    assert.equal(dispatchFetch({ url: "https://evil.example/script.js", method: "GET", mode: "cors", destination: "script" }), null);
  });

  test("sw.js unifica el App Shell bajo '/' sin duplicar Pretty URLs y soporta fallback offline en /drama/ y /director/nolan/", async () => {
    let online = true;
    const makeBrowserResponse = (body, init) => {
      const res = new Response(body, init);
      Object.defineProperty(res, "type", { value: "basic" });
      const origClone = res.clone.bind(res);
      res.clone = () => {
        const cloned = origClone();
        Object.defineProperty(cloned, "type", { value: "basic" });
        return cloned;
      };
      return res;
    };

    const { listeners, stores, dispatchFetch } = loadSwSandbox({
      fetchImpl: async (req) => {
        if (!online) throw new Error("Offline");
        const u = new URL(req.url);
        const body = u.pathname === "/" ? "<html>SPA_SHELL_ROOT</html>" : `<html>NET_${u.pathname}</html>`;
        return makeBrowserResponse(body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
      },
    });

    // 1. Instalar SW (precachea '/', '/flags.svg', etc.)
    let installPromise;
    listeners.install({ waitUntil: (p) => { installPromise = p; } });
    await installPromise;
    const staticStore = stores.get("videoclub-static-dev");
    assert.ok(staticStore.has("/"), "install debe precachear '/'");
    assert.ok(staticStore.has("/flags.svg"), "install debe precachear '/flags.svg'");

    // 2. Navegación a '/' online actualiza la clave canónica '/'
    const rootRes = await dispatchFetch({ url: "https://videoclub.digital/", method: "GET", mode: "navigate", destination: "document" });
    assert.equal(await rootRes.text(), "<html>SPA_SHELL_ROOT</html>");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(await staticStore.get("/").clone().text(), "<html>SPA_SHELL_ROOT</html>");

    // 3. Navegación a ruta de 1 segmento (/christopher-nolan/ o /drama/) online devuelve red SIN duplicar ni sobrescribir '/'
    const singleSegRes = await dispatchFetch({ url: "https://videoclub.digital/christopher-nolan/", method: "GET", mode: "navigate", destination: "document" });
    assert.equal(await singleSegRes.text(), "<html>NET_/christopher-nolan/</html>");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(staticStore.has("https://videoclub.digital/christopher-nolan/"), false, "No debe almacenar copias HTML por URL");
    assert.equal(await staticStore.get("/").clone().text(), "<html>SPA_SHELL_ROOT</html>", "Una ruta de 1 segmento nunca debe sobrescribir el App Shell '/'");

    // 4. Offline en Pretty URL SPA (/drama/ y /director/nolan/) hace fallback limpio al App Shell '/'
    online = false;
    const offlineSingle = await dispatchFetch({ url: "https://videoclub.digital/drama/", method: "GET", mode: "navigate", destination: "document" });
    assert.equal(await offlineSingle.text(), "<html>SPA_SHELL_ROOT</html>");

    const offlineNested = await dispatchFetch({ url: "https://videoclub.digital/director/nolan/", method: "GET", mode: "navigate", destination: "document" });
    assert.equal(await offlineNested.text(), "<html>SPA_SHELL_ROOT</html>");
  });

  test("renderCountryFlag apunta al sprite externo /flags.svg#flag-<code> sin innerHTML", () => {
    const utilsSrc = fs.readFileSync("src/js/utils.ts", "utf8");
    assert.match(utilsSrc, /\/flags\.svg#flag-\$\{countryCode\.toLowerCase\(\)\}/);
    assert.doesNotMatch(utilsSrc, /svg\.innerHTML\s*=\s*`<use href="#flag-/);
  });
});

describe("auth.ts (hasStoredAuthSessionOrHash - Detección Instantánea de Sesión)", () => {
  const originalLocation = globalThis.window?.location;
  const originalLocalStorage = globalThis.localStorage;
  const originalSessionStorage = globalThis.sessionStorage;

  function mockStorage(initial = {}) {
    const store = { ...initial };
    return {
      getItem: (k) => store[k] ?? null,
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
      get length() { return Object.keys(store).length; },
      key: (i) => Object.keys(store)[i] ?? null,
    };
  }

  test("retorna false si no hay tokens almacenados ni hash en URL (visitante anónimo)", () => {
    globalThis.localStorage = mockStorage();
    globalThis.sessionStorage = mockStorage();
    if (globalThis.window) {
      globalThis.window.location = { hash: "", search: "" };
    }

    const hasAuth = authModule.hasStoredAuthSessionOrHash();
    assert.equal(hasAuth, false);
  });

  test("retorna true si existe token sb-*-auth-token en localStorage o sessionStorage", () => {
    globalThis.localStorage = mockStorage({ "sb-wibygecgfczcvaqewleq-auth-token": JSON.stringify({ user: { id: "u1" } }) });
    globalThis.sessionStorage = mockStorage();
    if (globalThis.window) {
      globalThis.window.location = { hash: "", search: "" };
    }

    assert.equal(authModule.hasStoredAuthSessionOrHash(), true);

    // Caso sessionStorage
    globalThis.localStorage = mockStorage();
    globalThis.sessionStorage = mockStorage({ "sb-token": "valid" });
    assert.equal(authModule.hasStoredAuthSessionOrHash(), true);
  });

  test("retorna true ante parámetros de URL hash de OAuth o Magic Link (access_token, error, recovery)", () => {
    globalThis.localStorage = mockStorage();
    globalThis.sessionStorage = mockStorage();
    if (!globalThis.window) {
      globalThis.window = {};
    }

    globalThis.window.location = { hash: "#access_token=xyz&type=magiclink", search: "" };
    assert.equal(authModule.hasStoredAuthSessionOrHash(), true);

    globalThis.window.location = { hash: "#error=access_denied&error_code=otp_expired", search: "" };
    assert.equal(authModule.hasStoredAuthSessionOrHash(), true);

    globalThis.window.location = { hash: "#type=recovery", search: "" };
    assert.equal(authModule.hasStoredAuthSessionOrHash(), true);
  });

  test("restaura variables globales tras las pruebas", () => {
    globalThis.localStorage = originalLocalStorage;
    globalThis.sessionStorage = originalSessionStorage;
    if (globalThis.window) {
      globalThis.window.location = originalLocation;
    }
  });
});

describe("utils.ts (getRandomSubarray y Selección Uniforme)", () => {
  test("getRandomSubarray extrae exactamente N elementos únicos sin mutar el array original", () => {
    const original = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    const originalClone = [...original];
    const picked = utilsModule.getRandomSubarray(original, 5);

    assert.equal(picked.length, 5);
    assert.deepEqual(original, originalClone); // Invariante: no muta el array fuente
    assert.equal(new Set(picked).size, 5); // Invariante: elementos únicos sin repetición
    for (const item of picked) {
      assert.equal(original.includes(item), true);
    }
  });

  test("getRandomSubarray maneja límites con degradación segura (vacío, size 0, size > length)", () => {
    assert.deepEqual(utilsModule.getRandomSubarray([], 5), []);
    assert.deepEqual(utilsModule.getRandomSubarray(["A", "B"], 0), []);
    const small = ["A", "B"];
    const picked = utilsModule.getRandomSubarray(small, 10);
    assert.equal(picked.length, 2);
    assert.equal(picked.includes("A") && picked.includes("B"), true);
  });
});

