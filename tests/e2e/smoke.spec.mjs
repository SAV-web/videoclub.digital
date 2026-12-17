import http from "node:http";
import { test, expect } from "@playwright/test";
import worker from "../../cloudflare/worker.js";

const TINY_WEBP_DATA_URI =
  "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";

function makeFixtureMovie(index) {
  const id = 1000 + index;
  const year = 2000 + (index % 25);
  return {
    id,
    title: index === 1 ? "Gladiator" : `Película de Prueba ${index}`,
    original_title: index === 1 ? "Gladiator" : `Test Movie ${index}`,
    slug: index === 1 ? "gladiator-2000" : `pelicula-de-prueba-${index}-${year}`,
    year,
    year_end: null,
    duration: 155,
    minutes: 155,
    type: null,
    episodes: null,
    synopsis:
      "Un general romano traicionado lucha por sobrevivir en la arena y restaurar su honor.",
    imdb_rating: 8.5,
    imdb_votes: 1650000,
    fa_rating: 8.1,
    fa_votes: 145000,
    avg_rating: 8.3,
    imdb_id: "tt0172495",
    fa_id: 392075,
    tmdb_id: 98,
    jw_url: null,
    wiki_url: null,
    studio: index === 1 ? "universal" : "a24",
    thumbhash_st: TINY_WEBP_DATA_URI,
    country: "EEUU",
    country_name: "EEUU",
    country_code: "US",
    directors: index === 1 ? "Ridley Scott" : "Christopher Nolan",
    actors: "Russell Crowe, Joaquin Phoenix",
    genres: "Acción, Drama",
    selections: "1001movies"
  };
}

const FIXTURE_MOVIES_PAGE_1 = Array.from({ length: 12 }, (_, i) => makeFixtureMovie(i + 1));
const FIXTURE_MOVIES_PAGE_2 = Array.from({ length: 12 }, (_, i) => makeFixtureMovie(i + 13));

const FIXTURE_FEATURED_PEOPLE = [
  {
    id: 2307,
    name: "Peter Farrelly",
    slug: "peter-farrelly",
    type: "D",
    vip: 116,
    birthday: "1956-12-17",
    deathday: null,
    thumbhash_st: TINY_WEBP_DATA_URI,
    is_birthday: true
  },
  {
    id: 3083,
    name: "Billy Wilder",
    slug: "billy-wilder",
    type: "D",
    vip: 28,
    birthday: "1906-06-22",
    deathday: "2002-03-27",
    thumbhash_st: TINY_WEBP_DATA_URI,
    is_birthday: false
  },
  {
    id: 113,
    name: "Guillermo del Toro",
    slug: "guillermo-del-toro",
    type: "D",
    vip: 155,
    birthday: "1964-10-09",
    deathday: null,
    thumbhash_st: TINY_WEBP_DATA_URI,
    is_birthday: false
  }
];

async function mockSpaNetwork(page) {
  const fulfillMoviesRpc = async (route) => {
    let payload = {};
    try {
      payload = route.request().postDataJSON() || {};
    } catch {
      payload = {};
    }
    const offset = Number(payload.page_offset ?? payload.offset_val ?? payload.p_offset ?? 0);
    const items = offset > 0 ? FIXTURE_MOVIES_PAGE_2 : FIXTURE_MOVIES_PAGE_1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ total: 120, items })
    });
  };

  await page.route("**/rest/v1/rpc/search_movies_offset*", fulfillMoviesRpc);
  await page.route("**/api/rpc/search_movies_offset*", fulfillMoviesRpc);

  await page.route("**/api/rpc/get_featured_people*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(FIXTURE_FEATURED_PEOPLE)
    });
  });

  await page.route("**/rest/v1/rpc/get_featured_people*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(FIXTURE_FEATURED_PEOPLE)
    });
  });

  await page.route("**/rest/v1/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/rpc/search_movies_offset") || url.includes("/rpc/get_featured_people")) {
      return route.fallback();
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([])
    });
  });

  await page.route("**/api/rest/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([])
    });
  });

  await page.route("**/*.webp*", async (route) => {
    const base64 = TINY_WEBP_DATA_URI.split(",")[1];
    await route.fulfill({
      status: 200,
      contentType: "image/webp",
      body: Buffer.from(base64, "base64")
    });
  });
}

test.describe("videoclub.digital — E2E Smoke Suite (5 tests)", () => {
  test("1. Portada y Nuevo Escaparate Inicial: ciclos diarios, efemérides y tarjetas", async ({
    page
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await mockSpaNetwork(page);
    await page.goto("/");

    const hero = page.locator("#landing-hero");
    await expect(hero).toBeVisible();

    const cyclePills = page.locator("#showcase-cycles-track a.showcase-cycle-pill");
    await expect(cyclePills.first()).toBeVisible();
    expect(await cyclePills.count()).toBeGreaterThanOrEqual(3);

    const peopleItems = page.locator("#showcase-people-track a.showcase-person-item");
    await expect(peopleItems).toHaveCount(3);
    await expect(page.locator("#showcase-people-track .showcase-person-badge")).toHaveCount(1);

    const cards = page.locator(".movie-card");
    await expect(cards).toHaveCount(12);
    await expect(cards.first().locator("a.movie-card-title-link")).toHaveAttribute(
      "href",
      "/titulo/gladiator-2000/"
    );

    expect(pageErrors).toEqual([]);
  });

  test("2. Ficha modal (Quick View): abre desde tarjeta, muestra datos y cierra con Escape", async ({
    page
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await mockSpaNetwork(page);
    await page.goto("/");

    const firstCard = page.locator(".movie-card").first();
    await expect(firstCard).toBeVisible();

    // Doble clic en escritorio abre la modal Quick View
    await firstCard.locator(".poster-container").dblclick();

    const modal = page.locator("#quick-view-modal");
    await expect(modal).toBeVisible();
    await expect(page.locator("#quick-view-content")).toContainText("Gladiator");
    await expect(page.locator("#quick-view-content")).toContainText("Ridley Scott");

    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();

    expect(pageErrors).toEqual([]);
  });

  test("3. Sidebar Estudios: carga /sprite.svg real (box no nulo) y aplica filtro de estudio", async ({
    page
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await mockSpaNetwork(page);

    const spriteResponsePromise = page.waitForResponse(
      (res) => res.url().includes("/sprite.svg") && res.status() === 200
    );

    await page.goto("/");

    // Esperar a que el módulo diferido del sidebar pueble los estudios y desplegar el sidebar en escritorio
    const studioButtons = page.locator("#studios-list-container .filter-link--studio");
    await expect(studioButtons.first()).toBeAttached();

    const sidebar = page.locator("#sidebar");
    await sidebar.hover();

    const studiosHeader = page.locator('section[data-section="studio"] .section-header');
    await expect(studiosHeader).toBeVisible();
    await studiosHeader.click();

    await expect(studioButtons.first()).toBeVisible();
    expect(await studioButtons.count()).toBeGreaterThanOrEqual(10);

    // Garantiza que todos los <use> de estudios apuntan al sprite externo /sprite.svg#...
    const hrefs = await studioButtons
      .locator("svg use")
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("href") || ""));
    expect(hrefs.length).toBeGreaterThanOrEqual(10);
    for (const href of hrefs) {
      expect(href).toMatch(/^\/sprite\.svg#icon-/);
    }

    const firstSvgBox = await studioButtons.first().locator("svg").boundingBox();
    expect(firstSvgBox).not.toBeNull();
    expect(firstSvgBox.width).toBeGreaterThan(8);
    expect(firstSvgBox.height).toBeGreaterThan(8);

    await spriteResponsePromise;

    await page.locator('#studios-list-container .filter-link--studio[data-filter-value="a24"]').click();
    await expect(page).toHaveURL(/\/a24\/$/);
    await expect(page.locator("#landing-hero")).toBeHidden();

    expect(pageErrors).toEqual([]);
  });

  test("4. Navegación desde ciclo curado y paginación a página 2", async ({ page }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await mockSpaNetwork(page);
    await page.goto("/");

    const firstCycle = page.locator("#showcase-cycles-track a.showcase-cycle-pill").first();
    await expect(firstCycle).toBeVisible();
    const expectedHref = await firstCycle.getAttribute("data-showcase-href");
    expect(expectedHref).toBeTruthy();

    await firstCycle.click();
    await expect(page.locator("#landing-hero")).toBeHidden();
    expect(page.url()).toContain(expectedHref);

    const nextBtn = page.locator("#header-next-btn");
    await expect(nextBtn).toBeEnabled();
    await nextBtn.click();

    await expect(page).toHaveURL(/[?&]p=2\b/);
    await expect(page.locator(".movie-card").first()).toContainText("Película de Prueba 13");

    expect(pageErrors).toEqual([]);
  });

  test("5. Página SEO/SSR (/titulo/gladiator-2000/) servida por cloudflare/worker.js", async ({
    page
  }) => {
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const prevFetch = globalThis.fetch;
    const prevCaches = globalThis.caches;

    // Mock mínimo de Cache API y Supabase para ejecutar el Worker SSR real en proceso
    const memCache = new Map();
    globalThis.caches = {
      default: {
        async match(req) {
          const key = typeof req === "string" ? req : req.url;
          const hit = memCache.get(key);
          return hit ? hit.clone() : undefined;
        },
        async put(req, res) {
          const key = typeof req === "string" ? req : req.url;
          memCache.set(key, res.clone());
        },
        async delete(req) {
          const key = typeof req === "string" ? req : req.url;
          return memCache.delete(key);
        }
      }
    };

    const ssrMovie = {
      id: 1001,
      title: "Gladiator",
      original_title: "Gladiator",
      slug: "gladiator-2000",
      year: 2000,
      year_end: null,
      minutes: 155,
      type: null,
      episodes: null,
      synopsis:
        "Un general romano traicionado lucha por sobrevivir en la arena y restaurar su honor.",
      imdb_rating: 8.5,
      imdb_votes: 1650000,
      fa_rating: 8.1,
      fa_votes: 145000,
      avg_rating: 8.3,
      imdb_id: "tt0172495",
      fa_id: 392075,
      jw_url: null,
      wiki_url: null,
      studios_list: "universal",
      directors_list: "Ridley Scott",
      actors_list: "Russell Crowe, Joaquin Phoenix",
      genres_list: "Acción, Drama",
      thumbhash_st: TINY_WEBP_DATA_URI,
      countries: { name: "EEUU", code: "US" }
    };

    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/rest/v1/movies")) {
        return new Response(JSON.stringify([ssrMovie]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response("[]", {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };

    const env = {
      SUPABASE_URL: "https://mock.supabase.co",
      SUPABASE_ANON_KEY: "mock-anon-key"
    };
    const ctx = { waitUntil() {} };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = `http://127.0.0.1${req.url || "/"}`;
        const workerRes = await worker.fetch(new Request(reqUrl, { method: req.method }), env, ctx);
        const bodyBuf = Buffer.from(await workerRes.arrayBuffer());
        const outHeaders = {};
        workerRes.headers.forEach((v, k) => {
          // Evitar bloqueo por HSTS/CSP estricto en http://127.0.0.1
          if (k.toLowerCase() !== "strict-transport-security") outHeaders[k] = v;
        });
        res.writeHead(workerRes.status, outHeaders);
        res.end(bodyBuf);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(String(err));
      }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      await page.route("**/*.webp*", async (route) => {
        const base64 = TINY_WEBP_DATA_URI.split(",")[1];
        await route.fulfill({
          status: 200,
          contentType: "image/webp",
          body: Buffer.from(base64, "base64")
        });
      });

      const response = await page.goto(`http://127.0.0.1:${port}/titulo/gladiator-2000/`);
      expect(response?.status()).toBe(200);

      await expect(page).toHaveTitle(/Gladiator/i);
      await expect(page.locator("h1")).toContainText("Gladiator");
      await expect(page.locator("body")).toContainText("Ridley Scott");

      const jsonLdText = await page.locator('script[type="application/ld+json"]').first().textContent();
      const jsonLd = JSON.parse(jsonLdText || "{}");
      expect(jsonLd["@type"]).toBe("Movie");
      expect(jsonLd.name).toBe("Gladiator");

      expect(pageErrors).toEqual([]);
    } finally {
      server.close();
      globalThis.fetch = prevFetch;
      globalThis.caches = prevCaches;
    }
  });
});
