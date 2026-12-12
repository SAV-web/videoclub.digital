import assert from "node:assert/strict";
import { test, describe, before, after, beforeEach } from "node:test";
import { startViteSsrServer } from "./helpers/vite-ssr.mjs";
import { createMockDomElement, setupGlobalDom } from "./helpers/mock-dom.mjs";

let domTeardown;
let viteEnv;
let apiModule;
let renderEngineModule;
let stateModule;
let constantsModule;
let contractsModule;
let utilsModule;

// Contenedores simulados para renderEngine y UI
let gridContainer;
let paginationContainer;
let headerPrevBtn;
let headerNextBtn;

before(async () => {
  gridContainer = createMockDomElement("main", { id: "grid-container" });
  paginationContainer = createMockDomElement("nav", { id: "pagination-container" });
  headerPrevBtn = createMockDomElement("button", { id: "header-prev-btn" });
  headerNextBtn = createMockDomElement("button", { id: "header-next-btn" });

  const cardTemplate = createMockDomElement("template", { id: "movie-card-template" });
  const cardNode = createMockDomElement("div", { className: "movie-card" });
  cardTemplate.content.appendChild(cardNode);

  const personCardTemplate = createMockDomElement("template", { id: "person-card-template" });
  const personCardNode = createMockDomElement("div", { className: "person-card" });
  personCardTemplate.content.appendChild(personCardNode);

  const domSetup = setupGlobalDom({
    elementMap: {
      "grid-container": gridContainer,
      "#grid-container": gridContainer,
      "pagination-container": paginationContainer,
      "#pagination-container": paginationContainer,
      "header-prev-btn": headerPrevBtn,
      "#header-prev-btn": headerPrevBtn,
      "header-next-btn": headerNextBtn,
      "#header-next-btn": headerNextBtn,
      "movie-card-template": cardTemplate,
      "#movie-card-template": cardTemplate,
      "person-card-template": personCardTemplate,
      "#person-card-template": personCardTemplate,
    },
    fallbackCreate: true,
  });
  domTeardown = domSetup.teardown;

  // Insertar en document.body para satisfacer document.body.contains(container)
  globalThis.document.body.appendChild(gridContainer);
  globalThis.document.body.appendChild(paginationContainer);

  // Mock de scrollTo para window
  globalThis.window.scrollTo = () => {};

  viteEnv = await startViteSsrServer([
    "/src/js/constants.ts",
    "/src/js/contracts.ts",
    "/src/js/utils.ts",
    "/src/js/state.ts",
    "/src/js/api.ts",
    "/src/js/renderEngine.ts",
  ]);

  [
    constantsModule,
    contractsModule,
    utilsModule,
    stateModule,
    apiModule,
    renderEngineModule,
  ] = viteEnv.modules;
});

after(async () => {
  utilsModule?.createAbortableRequest("movie-grid-load")?.abort();
  await new Promise((r) => setTimeout(r, 20));
  await viteEnv?.close();
  // No llamamos domTeardown para evitar null pointers con timers residuales de Node
});

beforeEach(() => {
  utilsModule?.createAbortableRequest("movie-grid-load")?.abort();
  stateModule.resetFiltersState();
  stateModule.setCurrentPage(1);
  stateModule.setTotalMovies(0);
  apiModule.queryCache.clear();
  gridContainer.textContent = "";
  gridContainer.className = "grid-container";
  gridContainer.removeAttribute("aria-busy");
  paginationContainer.textContent = "";
  headerPrevBtn.disabled = true;
  headerNextBtn.disabled = true;
});

function createRpcPromise(data) {
  const p = Promise.resolve(data);
  p.abortSignal = () => p;
  return p;
}

describe("RenderEngine & API: Matriz VIP / Personas y Paginación", () => {
  test("persona VIP + página 1: determina hasVip=true, pide firstPageLimit en paralelo y offset 0", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    // Mock de supabase.from('people') retornando persona VIP (vip = 1)
    supabase.from = (table) => {
      if (table === "people") {
        const queryObj = {
          select: () => queryObj,
          in: () => queryObj,
          or: () => queryObj,
          ilike: () => queryObj,
          limit: () =>
            Promise.resolve({
              data: [
                {
                  id: 101,
                  name: "Quentin Tarantino",
                  name_norm: "quentin tarantino",
                  slug: "quentin-tarantino",
                  type: "D",
                  vip: 1,
                  birthday: "1963-03-27",
                  thumbhash_st: "data:image/png;base64,dummy",
                },
              ],
              error: null,
            }),
        };
        return queryObj;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    // Mock de supabase.rpc interceptando search_movies_offset
    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: 44 }, (_, i) => ({
            id: i + 1,
            title: `Pelicula ${i + 1}`,
            slug: `pelicula-${i + 1}`,
            year: 2000 + i,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("director", "Quentin Tarantino");

    await renderEngineModule.loadAndRenderMovies(1);

    // Debe haberse llamado a search_movies_offset en paralelo con cuota completa firstPageLimit y offset 0
    assert.equal(rpcCalls.length >= 1, true, "Debe llamar al catálogo");
    const firstCall = rpcCalls[0];
    const expectedLimit = constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT;
    assert.equal(firstCall.params.page_limit, expectedLimit, `En pág 1 en paralelo el page_limit inicial debe ser ${expectedLimit}`);
    assert.equal(firstCall.params.page_offset, 0, "En pág 1 el offset debe ser 0");
    assert.equal(firstCall.params.get_count, true, "Con filtros activos get_count es true en llamada unificada");
  });

  test("persona NO VIP + página 1: determina hasVip=false, pide firstPageLimit completo (42) y offset 0", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    // Mock de supabase.from('people') retornando persona NO VIP (vip = 0, sin birthday)
    supabase.from = (table) => {
      if (table === "people") {
        const queryObj = {
          select: () => queryObj,
          in: () => queryObj,
          or: () => queryObj,
          ilike: () => queryObj,
          limit: () =>
            Promise.resolve({
              data: [
                {
                  id: 202,
                  name: "Director Novel",
                  name_norm: "director novel",
                  slug: "director-novel",
                  type: "D",
                  vip: 0,
                  birthday: null,
                  thumbhash_st: null,
                },
              ],
              error: null,
            }),
        };
        return queryObj;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: 42 }, (_, i) => ({
            id: i + 100,
            title: `Pelicula Indie ${i + 1}`,
            slug: `pelicula-indie-${i + 1}`,
            year: 2010 + i,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("director", "Director Novel");

    await renderEngineModule.loadAndRenderMovies(1);

    assert.equal(rpcCalls.length >= 1, true, "Debe llamar al catálogo");
    const firstCall = rpcCalls[0];
    const expectedNoVipLimit = constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT;
    assert.equal(firstCall.params.page_limit, expectedNoVipLimit, `En pág 1 para NO VIP el page_limit debe ser ${expectedNoVipLimit} completo`);
    assert.equal(firstCall.params.page_offset, 0, "En pág 1 el offset debe ser 0");
    assert.equal(firstCall.params.get_count, true, "Con filtros activos get_count es true en llamada unificada");
  });

  test("persona VIP + página 2: calcula offset con decremento -1 ((page - 1) * basePageSize - 1)", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    supabase.from = (table) => {
      if (table === "people") {
        const queryObj = {
          select: () => queryObj,
          in: () => queryObj,
          or: () => queryObj,
          ilike: () => queryObj,
          limit: () =>
            Promise.resolve({
              data: [
                {
                  id: 101,
                  name: "Christopher Nolan",
                  name_norm: "christopher nolan",
                  slug: "christopher-nolan",
                  type: "D",
                  vip: 1,
                  birthday: "1970-07-30",
                },
              ],
              error: null,
            }),
        };
        return queryObj;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: 44 }, (_, i) => ({
            id: i + 200,
            title: `Nolan P2 ${i}`,
            slug: `nolan-p2-${i}`,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("director", "Christopher Nolan");

    await renderEngineModule.loadAndRenderMovies(2);

    assert.equal(rpcCalls.length >= 1, true, "Debe llamar al catálogo");
    const firstCall = rpcCalls[0];
    // Con basePageSize = 42: (2 - 1) * 42 - 1 = 41
    assert.equal(firstCall.params.page_offset, 41, "En pág 2 VIP el offset debe tener el -1 (41)");
    assert.equal(firstCall.params.page_limit, 44, "fetchLimit en página 2 incluye margen +2 (42 + 2 = 44)");
  });

  test("persona NO VIP + página 2: calcula offset sin decremento ((page - 1) * basePageSize) evitando duplicados", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    supabase.from = (table) => {
      if (table === "people") {
        const queryObj = {
          select: () => queryObj,
          in: () => queryObj,
          or: () => queryObj,
          ilike: () => queryObj,
          limit: () =>
            Promise.resolve({
              data: [
                {
                  id: 303,
                  name: "Actor Secundario",
                  name_norm: "actor secundario",
                  slug: "actor-secundario",
                  type: "A",
                  vip: 0,
                  birthday: null,
                },
              ],
              error: null,
            }),
        };
        return queryObj;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: 44 }, (_, i) => ({
            id: i + 300,
            title: `Secundario P2 ${i}`,
            slug: `secundario-p2-${i}`,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("actor", "Actor Secundario");

    await renderEngineModule.loadAndRenderMovies(2);

    assert.equal(rpcCalls.length >= 1, true, "Debe llamar al catálogo");
    const firstCall = rpcCalls[0];
    // Con basePageSize = 42: (2 - 1) * 42 = 42 (sin el -1)
    assert.equal(firstCall.params.page_offset, 42, "En pág 2 NO VIP el offset debe ser exactamente 42 sin restar 1");
    assert.equal(firstCall.params.page_limit, 44, "fetchLimit en página 2 incluye margen +2 (42 + 2 = 44)");
  });
});

describe("RenderEngine & API: Conteo Unificado en Página 1 (PERF-01) y Fallback Defensivo", () => {
  test("portada limpia página 1 → petición unificada directa con get_count=true y sin llamada secundaria", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: 1250,
          items: Array.from({ length: constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT }, (_, i) => ({
            id: i + 500,
            title: `Rápida ${i}`,
            slug: `rapida-${i}`,
          })),
        },
        error: null,
      });
    };

    stateModule.resetFiltersState();

    await renderEngineModule.loadAndRenderMovies(1);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(rpcCalls.length, 1, "Debe ejecutar exactamente 1 única llamada RPC en portada limpia");
    assert.equal(rpcCalls[0].params.get_count, true, "Debe solicitar get_count=true en la primera petición");
    assert.equal(stateModule.getTotalMovies(), 1250, "El total debe quedar resuelto de inmediato");
    assert.equal(gridContainer.children.length > 0, true, "El grid debe contener tarjetas pintadas");
    assert.equal(gridContainer.classList.contains("is-fetching"), false, "is-fetching NO debe estar activo en el grid");
    assert.equal(gridContainer.getAttribute("aria-busy"), "false", "aria-busy debe ser 'false'");
    assert.equal(globalThis.document.body.classList.contains("is-fetching"), false, "body no debe tener is-fetching");
    assert.equal(paginationContainer.children.length > 0, true, "La paginación debe renderizarse de inmediato");
  });

  test("fallback defensivo si una respuesta devuelve total=-1 → petición secundaria ligera (limit=1) actualiza totales sin reconstruir el grid", async () => {
    const supabase = await apiModule.getSupabase();
    let countResolve;
    let rpcCalls = [];

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      if (rpcCalls.length === 1) {
        return createRpcPromise({
          data: {
            total: -1,
            items: Array.from({ length: constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT }, (_, i) => ({
              id: i + 600,
              title: `Catálogo ${i}`,
              slug: `catalogo-${i}`,
            })),
          },
          error: null,
        });
      } else {
        const p = new Promise((resolve) => {
          countResolve = () =>
            resolve({
              data: {
                total: 840,
                items: [],
              },
              error: null,
            });
        });
        p.abortSignal = () => p;
        return p;
      }
    };

    stateModule.resetFiltersState();

    await renderEngineModule.loadAndRenderMovies(1);

    const firstCardBefore = gridContainer.children[0];
    const initialCardsCount = gridContainer.children.length;

    assert.equal(stateModule.getTotalMovies(), -1, "El total inicial es provisional (-1)");
    assert.equal(rpcCalls.length, 2, "Debe disparar el fallback defensivo de conteo");
    assert.equal(rpcCalls[1].params.page_limit, 1, "El fallback de conteo debe pedir page_limit=1 para no duplicar 71.9 KB");

    countResolve();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(stateModule.getTotalMovies(), 840, "El total debe actualizarse a 840");
    assert.equal(gridContainer.children.length, initialCardsCount, "El número de tarjetas debe permanecer intacto");
    assert.equal(gridContainer.children[0], firstCardBefore, "La referencia al elemento card debe ser idéntica (cero re-render)");
    assert.equal(paginationContainer.children.length > 0, true, "La paginación debe haberse renderizado tras el count");
  });

  test("paginación sin filtros en página >= 2 con total conocido → solicita get_count=false y reutiliza total sin llamada secundaria", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: constantsModule.CONFIG.ITEMS_PER_PAGE }, (_, i) => ({
            id: i + 900,
            title: `Página 2 #${i}`,
            slug: `pagina-2-${i}`,
          })),
        },
        error: null,
      });
    };

    stateModule.resetFiltersState();
    stateModule.setTotalMovies(1250);

    await renderEngineModule.loadAndRenderMovies(2);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(rpcCalls.length, 1, "No debe hacer segunda llamada RPC al paginar con total conocido");
    assert.equal(rpcCalls[0].params.get_count, false, "Página >= 2 sin filtros y con total conocido debe usar get_count=false");
    assert.equal(stateModule.getTotalMovies(), 1250, "Debe conservar el total conocido");
  });

  test("con filtros activos → petición unificada directa con get_count=true y sin llamada secundaria", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCalls = [];

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: 840,
          items: Array.from({ length: constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT }, (_, i) => ({
            id: i + 650,
            title: `Película Filtrada ${i}`,
            slug: `pelicula-filtrada-${i}`,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("genre", "drama");

    await renderEngineModule.loadAndRenderMovies(1);

    // Esperar una vuelta del event loop por si hubiese llamadas secundarias residuales
    await new Promise((r) => setTimeout(r, 30));

    // Debe haberse realizado exactamente 1 sola llamada RPC
    assert.equal(rpcCalls.length, 1, "Debe haber una única llamada RPC unificada");
    assert.equal(rpcCalls[0].params.get_count, true, "La llamada debe solicitar get_count=true directamente");
    assert.equal(stateModule.getTotalMovies(), 840, "El total debe resolverse de inmediato en el estado");
    assert.equal(gridContainer.children.length > 0, true, "El grid debe contener las fichas");
  });
});

describe("RenderEngine & API: Concurrencia, In-Flight y AbortSignal", () => {
  test("count en vuelo + segunda petición: solicitud con count=true asciende respuesta sin quedarse en -1", async () => {
    const supabase = await apiModule.getSupabase();
    let rpcCallCount = 0;

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      rpcCallCount++;
      if (params.get_count === false) {
        // Simula respuesta con delay de petición sin count
        const p = new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              data: {
                total: -1,
                items: [{ id: 701, title: "Test InFlight", slug: "test-inflight" }],
              },
              error: null,
            });
          }, 30);
        });
        p.abortSignal = () => p;
        return p;
      } else {
        // Respuesta con count
        return createRpcPromise({
          data: {
            total: 350,
            items: [{ id: 701, title: "Test InFlight", slug: "test-inflight" }],
          },
          error: null,
        });
      }
    };

    const filters = { genre: "comedia" };

    // Petición 1: se lanza con requestCount = false
    const promiseNoCount = apiModule.fetchMovies(filters, 1, 42, null, false, 0);

    // Petición 2: se lanza para la misma clave con requestCount = true mientras P1 está en vuelo
    const promiseWithCount = apiModule.fetchMovies(filters, 1, 42, null, true, 0);

    const [res1, res2] = await Promise.all([promiseNoCount, promiseWithCount]);

    assert.equal(res1.total, -1, "Petición 1 devuelve total = -1");
    assert.equal(res2.total, 350, "Petición 2 debe detectar total < 0 y ascender a consulta real con count (350)");
  });

  test("navegación mientras count está pendiente: descarta el resultado del count abortado y no muta el nuevo estado", async () => {
    const supabase = await apiModule.getSupabase();
    let countResolve;
    let callIdx = 0;

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = () => {
      callIdx++;
      if (callIdx === 1) {
        return createRpcPromise({
          data: {
            total: -1,
            items: Array.from({ length: constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT }, (_, i) => ({
              id: 800 + i,
              title: `Peli Inicial ${i}`,
              slug: `peli-inicial-${i}`,
            })),
          },
          error: null,
        });
      } else {
        const p = new Promise((resolve) => {
          countResolve = () =>
            resolve({
              data: {
                total: 9999, // Conteo obsoleto de la vista previa
                items: [],
              },
              error: null,
            });
        });
        p.abortSignal = () => p;
        return p;
      }
    };

    stateModule.resetFiltersState();

    // Primera carga en portada limpia (camino crítico se resuelve con get_count=false, conteo queda pendiente en diferido)
    await renderEngineModule.loadAndRenderMovies(1);

    // Usuario navega rápidamente a otro filtro, cambiando el estado y abortando la petición previa
    stateModule.setFilter("genre", "animacion");
    stateModule.setTotalMovies(42); // Estado legítimo de la nueva navegación

    // El controlador de abortable request para "movie-grid-load" genera nueva señal y aborta la anterior
    const abortCtrl = utilsModule.createAbortableRequest("movie-grid-load");
    abortCtrl.abort();

    // Ahora se resuelve el conteo que había quedado colgado de la primera petición
    countResolve();
    await new Promise((r) => setTimeout(r, 50));

    // El estado del total NO debe haberse sobreescrito por el conteo obsoleto (9999)
    assert.notEqual(stateModule.getTotalMovies(), 9999, "El conteo abortado NO debe sobreescribir el total");
    assert.equal(stateModule.getTotalMovies(), 42, "El total del estado legítimo debe preservarse");
  });
});

describe("RenderEngine: Cuota y Renderizado Exacto de Página 1 (Regla 42 Fichas)", () => {
  test("catálogo grande en página 1: recibe 44 items pero pinta exactamente 42 fichas (sin fila residual)", async () => {
    const supabase = await apiModule.getSupabase();

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT }, (_, i) => ({
            id: 900 + i,
            title: `Película Cuota ${i + 1}`,
            slug: `pelicula-cuota-${i + 1}`,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("genre", "drama");

    await renderEngineModule.loadAndRenderMovies(1);

    const baseLimit = constantsModule.CONFIG.ITEMS_PER_PAGE; // 42
    const renderedCardsCount = gridContainer.children[0]?.children?.length ?? gridContainer.children.length;
    assert.equal(
      renderedCardsCount,
      baseLimit,
      `La Página 1 debe pintar exactamente ${baseLimit} fichas aunque la API devuelva 44 para anticipar orfandad`
    );
  });

  test("persona VIP + catálogo grande en página 1: pinta exactamente 42 fichas en total (1 VIP + 41 películas)", async () => {
    const supabase = await apiModule.getSupabase();

    supabase.from = (table) => {
      if (table === "people") {
        const queryObj = {
          select: () => queryObj,
          in: () => queryObj,
          or: () => queryObj,
          ilike: () => queryObj,
          limit: () =>
            Promise.resolve({
              data: [
                {
                  id: 999,
                  name: "Martin Scorsese",
                  name_norm: "martin scorsese",
                  slug: "martin-scorsese",
                  type: "D",
                  vip: 1,
                  birthday: "1942-11-17",
                },
              ],
              error: null,
            }),
        };
        return queryObj;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    supabase.rpc = (name, params) => {
      // Catálogo grande (100 películas): la API devuelve la cuota solicitada en paralelo (44 items)
      return createRpcPromise({
        data: {
          total: 100,
          items: Array.from({ length: constantsModule.CONFIG.DYNAMIC_PAGE_SIZE_LIMIT }, (_, i) => ({
            id: 1200 + i,
            title: `Scorsese Movie ${i + 1}`,
            slug: `scorsese-movie-${i + 1}`,
            directors: "Martin Scorsese",
            directors_list: "Martin Scorsese",
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("director", "Martin Scorsese");

    await renderEngineModule.loadAndRenderMovies(1);

    const baseLimit = constantsModule.CONFIG.ITEMS_PER_PAGE; // 42
    const renderedCardsCount = gridContainer.children[0]?.children?.length ?? gridContainer.children.length;
    assert.equal(
      renderedCardsCount,
      baseLimit,
      `Con VIP, la Página 1 debe pintar exactamente ${baseLimit} fichas en total (1 VIP + 41 películas)`
    );
  });

  test("catálogo de exactamente 43 elementos en página 1: absorbe orfandad y pinta 43 fichas", async () => {
    const supabase = await apiModule.getSupabase();

    supabase.from = () => ({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }),
    });

    supabase.rpc = (name, params) => {
      // Devuelve exactamente 43 elementos (< firstPageLimit = 44)
      return createRpcPromise({
        data: {
          total: -1,
          items: Array.from({ length: 43 }, (_, i) => ({
            id: 2000 + i,
            title: `Película Huérfana ${i + 1}`,
            slug: `pelicula-huerfana-${i + 1}`,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("genre", "comedia");

    await renderEngineModule.loadAndRenderMovies(1);

    const renderedCardsCount = gridContainer.children[0]?.children?.length ?? gridContainer.children.length;
    assert.equal(
      renderedCardsCount,
      43,
      "Si el catálogo finaliza en 43 elementos (< firstPageLimit), debe absorberlos todos en la única página"
    );
  });

  test("combinación de 2 VIPs: página 1 pinta ficha dual en slot #0 + 41 películas y página 2 aplica offset -1", async () => {
    const supabase = await apiModule.getSupabase();

    supabase.from = (table) => {
      if (table === "people") {
        let orExpr = "";
        const q = {
          select: () => q,
          in: () => q,
          or: (expr) => { orExpr = String(expr || "").toLowerCase(); return q; },
          ilike: (_col, pat) => { orExpr = String(pat || "").toLowerCase(); return q; },
          limit: () => {
            if (orExpr.includes("scorsese")) {
              return Promise.resolve({
                data: [{ id: 301, name: "Martin Scorsese", slug: "martin-scorsese", type: "D", vip: 1 }],
                error: null,
              });
            }
            if (orExpr.includes("cage")) {
              return Promise.resolve({
                data: [{ id: 302, name: "Nicolas Cage", slug: "nicolas-cage", type: "A", vip: 1 }],
                error: null,
              });
            }
            return Promise.resolve({ data: [], error: null });
          },
        };
        return q;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    const rpcCalls = [];
    supabase.rpc = (name, params) => {
      rpcCalls.push({ name, params });
      return createRpcPromise({
        data: {
          total: 60,
          items: Array.from({ length: 44 }, (_, i) => ({
            id: 3000 + i,
            title: `Peli Conjunta ${i + 1}`,
            slug: `peli-conjunta-${i + 1}`,
          })),
        },
        error: null,
      });
    };

    stateModule.setFilter("director", "Martin Scorsese");
    stateModule.setFilter("actor", "Nicolas Cage");

    await renderEngineModule.loadAndRenderMovies(1);

    const p1Cards = gridContainer.children[0]?.children || gridContainer.children;
    assert.equal(p1Cards.length, 42, "En página 1 con 2 VIPs deben pintarse 42 fichas en total (1 dual VIP + 41 películas)");
    const firstCardNode = p1Cards[0]?.classList?.contains("dual-vip-card") ? p1Cards[0] : p1Cards[0]?.children?.[0];
    assert.ok(firstCardNode?.classList?.contains("dual-vip-card"), "La primera ficha debe ser .dual-vip-card");
    assert.equal(rpcCalls[0].params.page_offset, 0);

    // Página 2 debe descontar -1 en page_offset para compensar la ficha dual de la página 1
    await renderEngineModule.loadAndRenderMovies(2);
    assert.equal(rpcCalls[1].params.page_offset, 41);
  });

  test("combinación de 1 VIP + 1 persona NO VIP: no genera ficha dual", async () => {
    const supabase = await apiModule.getSupabase();

    supabase.from = (table) => {
      if (table === "people") {
        let orExpr = "";
        const q = {
          select: () => q,
          in: () => q,
          or: (expr) => { orExpr = String(expr || "").toLowerCase(); return q; },
          ilike: (_col, pat) => { orExpr = String(pat || "").toLowerCase(); return q; },
          limit: () => {
            if (orExpr.includes("almodovar")) {
              return Promise.resolve({
                data: [{ id: 401, name: "Pedro Almodóvar", slug: "pedro-almodovar", type: "D", vip: 1 }],
                error: null,
              });
            }
            if (orExpr.includes("secundario")) {
              return Promise.resolve({
                data: [{ id: 402, name: "Actor Secundario Test", slug: "actor-secundario-test", type: "A", vip: 0 }],
                error: null,
              });
            }
            return Promise.resolve({ data: [], error: null });
          },
        };
        return q;
      }
      return { select: () => ({ range: () => Promise.resolve({ data: [], error: null }) }) };
    };

    supabase.rpc = () => createRpcPromise({
      data: {
        total: 5,
        items: Array.from({ length: 5 }, (_, i) => ({
          id: 4000 + i,
          title: `Peli Sin Dual ${i + 1}`,
          slug: `peli-sin-dual-${i + 1}`,
        })),
      },
      error: null,
    });

    stateModule.setFilter("director", "Pedro Almodóvar");
    stateModule.setFilter("actor", "Actor Secundario Test");

    await renderEngineModule.loadAndRenderMovies(1);

    const cards = gridContainer.children[0]?.children || gridContainer.children;
    assert.equal(cards.length, 5, "Sin segundo VIP no debe añadir ficha dual");
    const firstNonDualNode = cards[0]?.classList?.contains("dual-vip-card") ? cards[0] : cards[0]?.children?.[0];
    assert.equal(Boolean(firstNonDualNode?.classList?.contains("dual-vip-card")), false);
  });
});

