/**
 * Test helpers: a stand-in for Picnic's servers at the fetch level, and a
 * running Picnic Desk around picnic-web's real routes.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Desk, type DeskOptions } from "../src/server/app";
import { SERVED_ROUTES } from "../src/server/desk-picnic-routes";

export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/picnic/${name}`, import.meta.url), "utf8"));

/** `body` is a text body; `raw` is whatever was sent, such as the FormData of a picture upload. */
export type Seen = { method: string; url: URL; headers: Headers; body: string | null; raw: unknown };
type Answer = Response | ((seen: Seen) => Response | Promise<Response>);

export const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers as Record<string, string>) },
  });

/**
 * Answers requests to Picnic (storefront-prod.<cc>.picnicinternational.com,
 * and pages-prod.<cc>.picnicinternational.com for page scripts) from
 * registered routes; anything else is a test failure, so nothing leaves
 * the machine. Every request is kept in `seen`.
 */
export class FakePicnic {
  readonly seen: Seen[] = [];
  readonly #routes: { method: string; pattern: RegExp; answer: Answer }[] = [];
  readonly #original = globalThis.fetch;

  on(method: string, pattern: RegExp | string, answer: Answer): this {
    const regex = typeof pattern === "string" ? new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) : pattern;
    this.#routes.unshift({ method, pattern: regex, answer });
    return this;
  }

  install(): this {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!/^(storefront|pages)-prod\.(nl|de|fr)\.picnicinternational\.com$/.test(url.hostname)) {
        throw new Error(`test tried to reach ${url.href}`);
      }
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? init.body : null;
      const seen: Seen = { method, url, headers: new Headers(init?.headers), body, raw: init?.body ?? null };
      this.seen.push(seen);
      // Path relative to the API base, e.g. "/cart" or "/pages/search-page-results?search_term=x".
      const path = url.pathname.replace(/^\/api\/\d+/, "") + url.search;
      const route = this.#routes.find((r) => r.method === method && r.pattern.test(path));
      if (!route) return json({ error: { message: `no fake for ${method} ${path}` } }, { status: 599, statusText: "Unfaked" });
      const answer = Promise.resolve(typeof route.answer === "function" ? route.answer(seen) : route.answer.clone());
      return abortable(answer, init?.signal ?? undefined);
    }) as typeof fetch;
    return this;
  }

  restore(): void {
    globalThis.fetch = this.#original;
  }

  last(pathPart: string): Seen | undefined {
    return [...this.seen].reverse().find((s) => (s.url.pathname + s.url.search).includes(pathPart));
  }
}

/**
 * Picnic's bootstrap answer, cut down to what the desk reads: where the app's
 * scripts are. picnic-web checks a token with this call when signing in.
 */
export const BOOTSTRAP = { in_app_feature_config: { client_component_cdn_base_url: "https://pages-prod.nl.picnicinternational.com/store/" } };

/**
 * Picnic's search as the current app sees it (picnic-api's
 * catalog.getSearchResults): the RSC search page, the app's script on
 * pages-prod that names the page's server action, and the action, which
 * answers with these product tiles.
 */
export function fakeAppSearch(picnic: FakePicnic, term: string, tiles: Record<string, unknown>[]): void {
  const rsc = (text: string) => new Response(text, { headers: { "content-type": "text/x-component" } });
  picnic.on(
    "GET",
    new RegExp(`^/pages/search-page-results\\?search_term=${encodeURIComponent(term)}$`),
    rsc(
      [
        '1:I["./pages/search/search-page-params/search-page-params-provider.tsx",["params.1"],"P"]',
        '2:I["./pages/search/search-page-content/results/index.tsx",["client-components.container.1","results.1"],"Results"]',
        `0:["$","$L1",null,{"params":{"searchId":"id-1","searchSessionId":"session-1","searchTerm":${JSON.stringify(term)}},"children":["$","$L2",null,{}]}]`,
      ].join("\n")
    )
  );
  picnic.on("GET", "/bootstrap", json(BOOTSTRAP));
  picnic.on(
    "GET",
    "/store/results.1.script.bundle",
    new Response('callServer("act_fetchSearchResults_0f1e2d")', { headers: { "content-type": "application/octet-stream" } })
  );
  const results = {
    searchQuery: term,
    storeResults: { SUPERMARKET: { sections: [{ id: "results", shouldShowHeader: true, headerName: "Filterkoffie", items: tiles }] } },
  };
  picnic.on("POST", "/pages/action/act_fetchSearchResults_0f1e2d", () => rsc(`0:["$","$L3",null,${JSON.stringify(results)}]`));
}

/**
 * Picnic's search as some accounts get it (seen in Germany): the search page
 * is a Fusion page with the results in it, the shape picnic-api 5.3.1 reads
 * (`searchState` with the sections, then a block of tiles per section).
 */
export function fakeFusionSearch(picnic: FakePicnic, term: string, section: string, tiles: Record<string, unknown>[]): void {
  const prefix = "client-side-filtering-section-";
  picnic.on(
    "GET",
    new RegExp(`^/pages/search-page-results\\?search_term=${encodeURIComponent(term)}$`),
    json({
      layout: {
        type: "STATE_BOUNDARY",
        id: "searchState",
        state: {
          analyticsTemplate: { data: { query: term, initial_sorting_strategies: ["RELEVANCE"] } },
          sections: [{ index: 1, name: section }],
          selectedEntityType: "SELLING_UNIT",
          selectedSorting: "RELEVANCE",
          sellingUnitIdsByFacetIds: {},
        },
        child: {
          type: "BLOCK",
          id: "structured-selling-unit-search-result-visual-sections",
          children: [
            {
              type: "BLOCK",
              id: `${prefix}header-wrapper-${section}`,
              isHidden: false,
              children: [{ type: "PML", pml: { component: { type: "RICH_TEXT", textType: "HEADER3", markdown: `#(#333333)${section}#(#333333)` } } }],
            },
            { type: "BLOCK", id: `${prefix}wrapper-${section}`, children: tiles },
          ],
        },
      },
    })
  );
}

/** A product tile of a Fusion page: the selling unit and the info column that opens the product. */
export const fusionSearchTile = (id: string, name: string, cents: number, size: string) => ({
  type: "PML",
  id: `selling-unit-${id}-tile`,
  analytics: { contexts: [{ schema: "iglu:tech.picnic.snowplow.analytics/product/jsonschema/1-0-0", data: { product_id: id } }] },
  content: {
    type: "SELLING_UNIT_TILE",
    sellingUnit: { id, name, image_id: `img-${id}`, display_price: cents, unit_quantity: size, max_count: 50, decorators: [], price_ranges: [{ price: cents, from_quantity: 1 }] },
  },
  pml: {
    component: {
      type: "TOUCHABLE",
      onPress: { actionType: "OPEN", target: `app.picnic://store/page;id=product-details-page-root,id=${id}` },
      child: {
        type: "STACK",
        children: [
          { type: "RICH_TEXT", children: [{ type: "RICH_TEXT", markdown: `#(#333333)${name}#(#333333)` }] },
          { type: "STACK", children: [{ type: "RICH_TEXT", markdown: (cents / 100).toFixed(2) }] },
          { type: "STACK", children: [{ type: "RICH_TEXT", markdown: size }] },
        ],
      },
    },
  },
});

/** A product tile as Picnic's search action sends it. */
export const searchTile = (id: string, name: string, cents: number, size: string) => ({
  type: "sellable",
  id,
  title: { title: name },
  subtitle: { text: "Picnic" },
  images: { primaryImage: { imageId: `img-${id}` } },
  price: { priceValue: cents / 100 },
  suffixes: [{ type: "TEXT", text: size }],
  labels: {},
  unavailability: null,
});

export type Running = {
  base: string;
  desk: Desk;
  dataDir: string;
  close: () => Promise<void>;
  get: (path: string, headers?: Record<string, string>) => Promise<{ status: number; body: any; headers: Headers }>;
  post: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any; headers: Headers }>;
};

/** Picnic Desk on a free port, with picnic-web's routes and a fresh data folder. */
export async function runDesk(options: Partial<DeskOptions> = {}): Promise<Running> {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-test-"));
  const desk = new Desk({
    dataDir,
    publicDir: new URL("../src/ui", import.meta.url).pathname,
    country: "NL",
    language: "en",
    ingressOnly: false,
    version: "test",
    routes: SERVED_ROUTES,
    watchPayments: false,
    ...options,
  });
  const server: Server = createServer(desk.handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The test's own requests must reach the server even while Picnic is faked.
  const realFetch = FAKE_SAFE_FETCH;
  const read = async (response: Response) => {
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep the text
    }
    return { status: response.status, body, headers: response.headers };
  };
  return {
    base,
    desk,
    dataDir,
    get: async (path, headers = {}) => read(await realFetch(`${base}${path}`, { headers })),
    post: async (path, body, method = "POST") =>
      read(
        await realFetch(`${base}${path}`, {
          method,
          headers: {
            "x-desk-base": base,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        })
      ),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // keep-alive connections would hold close() open
      });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Like real fetch: an aborted signal (the app's time limit) ends the wait for
 * an answer, and ends reading a body that is still coming.
 */
async function abortable(answer: Promise<Response>, signal: AbortSignal | undefined): Promise<Response> {
  if (!signal) return answer;
  signal.throwIfAborted();
  const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const response = await Promise.race([answer, aborted]);
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** fetch as it was before any fake was installed. */
export const FAKE_SAFE_FETCH: typeof fetch = globalThis.fetch.bind(globalThis);

/** Sign the running desk in with a token, the way the login page's token form does. */
export async function signIn(running: Running, picnic: FakePicnic, token = "token-1") {
  picnic.on("GET", "/bootstrap", json(BOOTSTRAP));
  const result = await running.post("/api/auth/login", { token, countryCode: "NL" });
  if (result.status !== 200 || result.body?.success !== true) throw new Error(`sign-in failed: ${JSON.stringify(result.body)}`);
}
