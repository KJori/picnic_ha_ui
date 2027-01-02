/**
 * Picnic Desk's server around picnic-web's real routes, with Picnic faked at
 * the fetch level: what reaches Picnic, what reaches the browser, and what
 * is kept on disk.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { fromGateway, pageBase } from "../src/server/app";
import { installFetchTimeout } from "../src/server/fetch-timeout";
import { BOOTSTRAP, FAKE_SAFE_FETCH, FakePicnic, fakeAppSearch, fakeFusionSearch, fixture, fusionSearchTile, json, runDesk, searchTile, signIn, type Running } from "./helpers";

let picnic: FakePicnic;
let desk: Running;

beforeEach(async () => {
  picnic = new FakePicnic().install();
  desk = await runDesk();
});
afterEach(async () => {
  picnic.restore();
  await desk.close();
});

describe("the door", () => {
  test("only Home Assistant's ingress gateway counts as the gateway", () => {
    assert.equal(fromGateway("172.30.32.2"), true);
    assert.equal(fromGateway("::ffff:172.30.32.2"), true);
    for (const other of ["127.0.0.1", "172.30.32.1", "172.30.32.20", "::1", undefined]) assert.equal(fromGateway(other), false);
  });

  test("with ingress only, everyone else is turned away, forwarded headers or not", async () => {
    const guarded = await runDesk({ ingressOnly: true });
    try {
      for (const path of ["/", "/api/desk/state", "/api/cart"]) {
        assert.equal((await guarded.get(path)).status, 403, path);
      }
      assert.equal((await guarded.get("/api/desk/state", { "x-forwarded-for": "172.30.32.2" })).status, 403);
    } finally {
      await guarded.close();
    }
  });

  test("the page comes with a strict content policy, and files stay inside the folder", async () => {
    const page = await desk.get("/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'.*frame-ancestors 'self'/);
    assert.match(page.headers.get("content-security-policy") ?? "", /img-src 'self' data:;/, "no pictures from outside");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    for (const path of ["/..%2Fpackage.json", "/%2e%2e/%2e%2e/etc/passwd", "/app.css%00.html", "/nope.js"]) {
      assert.equal((await desk.get(path)).status, 404, path);
    }
    assert.equal((await desk.post("/", {})).status, 405);
  });

  test("the page's files carry a tag, so an unchanged file is not sent again", async () => {
    const first = await desk.get("/app.css");
    const etag = first.headers.get("etag");
    assert.ok(etag);
    const again = await FAKE_SAFE_FETCH(`${desk.base}/app.css`, { headers: { "if-none-match": etag } });
    assert.equal(again.status, 304);
    assert.equal((await again.text()).length, 0);
    const changed = await FAKE_SAFE_FETCH(`${desk.base}/app.css`, { headers: { "if-none-match": '"something-else"' } });
    assert.equal(changed.status, 200);
    const head = await FAKE_SAFE_FETCH(`${desk.base}/app.css`, { method: "HEAD" });
    assert.equal(head.headers.get("content-length"), String(first.body.length));
  });

  test("the payment page's way back leads into the page", async () => {
    const response = await FAKE_SAFE_FETCH(`${desk.base}/checkout/return`, { redirect: "manual" });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "../#/checkout/return");
  });

  test("changes from another site are refused", async () => {
    // What a form or a plain fetch on another site can send: no custom header.
    for (const [path, body] of [
      ["/api/cart", '{"productId":"s1","action":"add","count":1}'],
      ["/api/cart/checkout/start", "{}"],
      ["/api/auth/logout", ""],
    ]) {
      const response = await FAKE_SAFE_FETCH(`${desk.base}${path}`, { method: "POST", headers: { "content-type": "text/plain" }, body });
      assert.equal(response.status, 403, path);
    }
    assert.equal(picnic.seen.length, 0, "nothing reached Picnic");
  });

  test("an oversized request body is refused", async () => {
    const response = await desk.post("/api/cart", "x".repeat(1024 * 1024 + 10));
    assert.equal(response.status, 413);
  });

  test("the page's address is passed on only when it is a plain web address", () => {
    assert.equal(pageBase("https://ha.example/api/hassio_ingress/abc/"), "https://ha.example/api/hassio_ingress/abc");
    assert.equal(pageBase("http://192.168.1.2:8123/api/hassio_ingress/abc"), "http://192.168.1.2:8123/api/hassio_ingress/abc");
    for (const bad of ["javascript:alert(1)", "https://user:pw@x/", "https://x/?a=1", "not a url", ["https://x"], undefined]) {
      assert.equal(pageBase(bad as string), undefined, String(bad));
    }
  });
});

describe("signing in", () => {
  test("a token is checked with Picnic, kept on the server only, and used from then on", async () => {
    picnic.on("GET", "/bootstrap", json(BOOTSTRAP));
    const login = await desk.post("/api/auth/login", { token: " secret-token ", countryCode: "DE" });
    assert.deepEqual(login.body, { success: true });
    assert.deepEqual(login.headers.getSetCookie(), [], "no cookie reaches the browser");
    assert.equal(picnic.last("/bootstrap")?.headers.get("x-picnic-auth"), "secret-token");
    assert.equal(picnic.last("/bootstrap")?.url.hostname, "storefront-prod.de.picnicinternational.com");

    const saved = JSON.parse(readFileSync(join(desk.dataDir, "auth.json"), "utf8"));
    assert.equal(saved.token, "secret-token");
    assert.equal(saved.country, "DE");
    assert.equal(statSync(join(desk.dataDir, "auth.json")).mode & 0o777, 0o600);

    const state = await desk.get("/api/desk/state");
    assert.equal(state.body.signedIn, true);
    assert.equal(state.body.country, "DE");
    assert.equal(JSON.stringify(state.body).includes("secret-token"), false);

    picnic.on("GET", "/cart", json(fixture("cart_de.json")));
    assert.equal((await desk.get("/api/cart")).status, 200);
    assert.equal(picnic.last("/cart")?.headers.get("x-picnic-auth"), "secret-token");
  });

  test("a token Picnic refuses is not kept", async () => {
    picnic.on("GET", "/bootstrap", json({ error: { code: "AUTH_INVALID", message: "Unauthorized" } }, { status: 401 }));
    const login = await desk.post("/api/auth/login", { token: "bad" });
    assert.deepEqual(login.body, { success: false, error: "TOKEN_INVALID" });
    assert.equal((await desk.get("/api/desk/state")).body.signedIn, false);
    assert.throws(() => statSync(join(desk.dataDir, "auth.json")));
  });

  test("with a verification code: the half-finished token never reaches the browser", async () => {
    picnic.on(
      "POST",
      "/user/login",
      json({ second_factor_authentication_required: true, user_id: "u1" }, { headers: { "x-picnic-auth": "partial-123" } })
    );
    picnic.on("POST", "/user/2fa/generate", json(null));
    const step1 = await desk.post("/api/auth/login-credentials", { email: "a@b.nl", password: "pw" });
    assert.deepEqual(step1.body, { success: false, error: "2FA_REQUIRED" });
    assert.equal(JSON.stringify(step1.body).includes("partial-123"), false);
    // The password goes to Picnic as its MD5, as the app does; it is not written anywhere.
    const sent = JSON.parse(picnic.last("/user/login")!.body!);
    assert.equal(sent.key, "a@b.nl");
    assert.equal(sent.secret, createHash("md5").update("pw").digest("hex"));
    assert.equal(JSON.parse(picnic.last("/user/2fa/generate")!.body!).channel, "SMS");
    assert.equal((await desk.get("/api/desk/state")).body.awaitingCode, true);

    // Send the code again, by e-mail this time.
    assert.deepEqual((await desk.post("/api/desk/code", { channel: "EMAIL" })).body, { sent: "EMAIL" });
    assert.equal(JSON.parse(picnic.last("/user/2fa/generate")!.body!).channel, "EMAIL");
    assert.equal(picnic.last("/user/2fa/generate")!.headers.get("x-picnic-auth"), "partial-123");
    assert.equal((await desk.post("/api/desk/code", { channel: "CARRIER PIGEON" })).status, 400);

    picnic.on("POST", "/user/2fa/verify", (seen) =>
      JSON.parse(seen.body!).otp === "654321"
        ? json({}, { headers: { "x-picnic-auth": "full-456" } })
        : json({ error: { message: "Invalid code" } }, { status: 400 })
    );
    picnic.on("GET", "/bootstrap", json(BOOTSTRAP));
    const wrong = await desk.post("/api/auth/verify-2fa", { code: "000000", partialToken: "forged" });
    assert.equal(wrong.body.success, false);
    assert.equal(picnic.last("/user/2fa/verify")!.headers.get("x-picnic-auth"), "partial-123", "the browser cannot pick the token");
    const right = await desk.post("/api/auth/verify-2fa", { code: "654321" });
    assert.deepEqual(right.body, { success: true });
    assert.equal(JSON.parse(readFileSync(join(desk.dataDir, "auth.json"), "utf8")).token, "full-456");
    assert.equal((await desk.get("/api/desk/state")).body.awaitingCode, false);
    assert.equal(readFileSync(join(desk.dataDir, "auth.json"), "utf8").includes("pw"), false);
  });

  test("resending a code without a sign-in in progress asks to start again", async () => {
    assert.equal((await desk.post("/api/desk/code", { channel: "SMS" })).status, 409);
  });

  test("signing out forgets the token and what belonged to the account", async () => {
    await signIn(desk, picnic);
    writeFileSync(join(desk.dataDir, "history.json"), JSON.stringify({ builtAt: new Date().toISOString(), deliveries: 1, items: [] }));
    const out = await desk.post("/api/auth/logout");
    assert.deepEqual(out.body, { success: true });
    assert.equal((await desk.get("/api/desk/state")).body.signedIn, false);
    assert.throws(() => statSync(join(desk.dataDir, "auth.json")));
    assert.throws(() => statSync(join(desk.dataDir, "history.json")));
    assert.equal((await desk.get("/api/cart")).status, 401);
  });

  test("what version 0.x kept is read: its session and its saved products", async () => {
    const old = await runDesk();
    try {
      writeFileSync(join(old.dataDir, "auth.json"), JSON.stringify({ token: "from-python" }));
      writeFileSync(
        join(old.dataDir, "saved.json"),
        JSON.stringify([{ id: "s1", name: "Tofu", unit: "375 g", image: "abc", price: 179, max: 99 }])
      );
      const upgraded = await runDesk({ dataDir: old.dataDir });
      try {
        assert.equal((await upgraded.get("/api/desk/state")).body.signedIn, true);
        picnic.on("GET", "/cart", json(fixture("cart_de.json")));
        await upgraded.get("/api/cart");
        assert.equal(picnic.last("/cart")?.headers.get("x-picnic-auth"), "from-python");
        assert.deepEqual((await upgraded.get("/api/desk/saved")).body.products, [
          { id: "s1", name: "Tofu", imageId: "abc", unitQuantity: "375 g", displayPrice: 179 },
        ]);
      } finally {
        await upgraded.close();
      }
    } finally {
      await old.close();
    }
  });

  test("the token survives a restart", async () => {
    await signIn(desk, picnic, "kept");
    const again = await runDesk({ dataDir: desk.dataDir });
    try {
      assert.equal((await again.get("/api/desk/state")).body.signedIn, true);
    } finally {
      await again.close(); // also removes the shared data folder; the first desk's close copes
    }
  });
});

describe("when Picnic says no", () => {
  beforeEach(async () => signIn(desk, picnic));

  test("an expired token shows as expired, and the next answer that works clears it", async () => {
    picnic.on("GET", "/cart", json({ error: { code: "AUTH_INVALID", message: "Unauthorized" } }, { status: 401 }));
    const cart = await desk.get("/api/cart");
    assert.equal(cart.status, 401);
    assert.equal(cart.body.code, "TOKEN_EXPIRED");
    const state = (await desk.get("/api/desk/state")).body;
    assert.deepEqual([state.signedIn, state.expired], [false, true]);
    picnic.on("GET", "/cart", json(fixture("cart_de.json")));
    assert.equal((await desk.get("/api/cart")).status, 200);
    assert.equal((await desk.get("/api/desk/state")).body.signedIn, true);
  });

  test("throttling by the edge (a 403 HTML page) is not mistaken for a signed-out session", async () => {
    picnic.on(
      "GET",
      "/cart",
      new Response("<html><body><h1>403 Forbidden</h1></body></html>", { status: 403, statusText: "Forbidden", headers: { "content-type": "text/html" } })
    );
    const cart = await desk.get("/api/cart");
    assert.equal(cart.status, 502);
    assert.equal((await desk.get("/api/desk/state")).body.signedIn, true);
  });

  test("a route that throws gives a 502, not a crash", async () => {
    picnic.on("GET", /^\/pages\/meals-page-root/, () => {
      throw new TypeError("boom");
    });
    const response = await desk.get("/api/cookbook");
    assert.equal(response.status, 502);
    assert.equal((await desk.get("/api/desk/state")).status, 200);
  });

  test("unknown routes and methods", async () => {
    assert.equal((await desk.get("/api/nope")).status, 404);
    assert.equal((await desk.get("/api/user/referral")).status, 404);
    assert.equal((await desk.get("/api/wallet")).status, 404);
    const put = await desk.post("/api/cart", {}, "PUT");
    assert.equal(put.status, 405);
    assert.match(put.headers.get("allow") ?? "", /GET/);
    assert.equal((await desk.get("/api/desk/nope")).status, 404);
    assert.equal((await desk.post("/api/desk/state", {})).status, 405);
  });
});

describe("picnic-web's parsers on Picnic's real answers", () => {
  beforeEach(async () => signIn(desk, picnic));

  test("product page", async () => {
    picnic.on("GET", /^\/pages\/product-details-page-root\?id=s1018620/, json(fixture("product_details_page_nl.json")));
    const product = await desk.get("/api/product/s1018620");
    assert.equal(product.status, 200, JSON.stringify(product.body));
    assert.deepEqual(
      [product.body.id, product.body.name, product.body.brand, product.body.unitQuantity, product.body.displayPrice],
      ["s1018620", "Aromatico filterkoffie", "Picnic", "500 gram", 799]
    );
    assert.ok(Array.isArray(product.body.infoSections));
  });

  // Since November 2026 Picnic serves the product page as RSC (picnic-api 5.6.0): one
  // product-details-content component whose view model holds the product.
  test("product page served as RSC", async () => {
    const description = "Romige melk van **Nederlandse** koeien.\n\nLekker bij je ontbijt";
    const viewModel = {
      id: "s1",
      headerTitle: "Halfvolle melk",
      subtitle: "Merk",
      suffixes: [{ type: "TEXT", text: "1.5 liter" }, { type: "UNIT_PRICE", text: "€1.26/l" }],
      price: { basePrice: 189, priceValue: 1.89, priceRanges: [{ fromQuantity: 1, price: 189 }] },
      labels: { topLeft: [], middleLeft: [], bottomLeft: [], topRight: [] },
      images: [{ id: "img-1" }],
      description: { main: "$9" },
      highlights: [{ title: "Romig van smaak", titleMarkdown: "**Romig** van smaak", icon: "STARS", deeplink: "" }],
      allergies: { contains: [{ name: "Melk", color: "#6E8DB6" }], mayContain: ["Noten"] },
      accordions: [{ id: "ingredients", icon: "list", title: "Ingrediënten", content: { type: "text", text: "Ingrediënten: melk." } }],
    };
    const payload = [
      '1:I["./presentational-components/page/page-hydrator.tsx",["c"],"PageHydrator"]',
      '2:I["./pages/product-details/product-details-content.tsx",["c"],"ProductDetailsContent"]',
      `0:["$","$L1",null,${JSON.stringify({ theme: { tokenRegistry: {} }, children: ["$", "$L2", null, { viewModel }] })}]`,
      `9:T${Buffer.byteLength(description).toString(16)},${description}`,
    ].join("\n");
    picnic.on("GET", /^\/pages\/product-details-page-root\?id=s1&/, new Response(payload, { headers: { "content-type": "text/x-component" } }));
    const product = await desk.get("/api/product/s1");
    assert.equal(product.status, 200, JSON.stringify(product.body));
    assert.deepEqual(
      [product.body.name, product.body.brand, product.body.unitQuantity, product.body.displayPrice, product.body.maxCount, product.body.description],
      ["Halfvolle melk", "Merk", "1.5 liter", 189, 99, description]
    );
    // The desk's product sheet knows the app's icon names ("STARS", not "starsOutlined").
    assert.deepEqual(product.body.highlights, [{ text: "**Romig** van smaak", iconKey: "STARS", linkTarget: null }]);
    assert.deepEqual(product.body.infoSections, [{ title: "Ingrediënten", content: "Ingrediënten: melk." }]);
  });

  test("basket", async () => {
    picnic.on("GET", "/cart", json(fixture("cart_de.json")));
    const cart = await desk.get("/api/cart");
    assert.equal(cart.status, 200);
    for (const key of ["items", "totalPrice", "totalCount", "depositBreakdown", "fees", "selectedSlot", "deliveryBannerText", "recipeGroups"]) {
      assert.ok(key in cart.body, key);
    }
  });

  test("adding to the basket sends Picnic the product and count", async () => {
    picnic.on("POST", "/cart/add_product", json(fixture("cart_de.json")));
    const result = await desk.post("/api/cart", { productId: "s100", action: "add", count: 3 });
    assert.equal(result.status, 200);
    const sent = JSON.parse(picnic.last("/cart/add_product")!.body!);
    assert.equal(sent.product_id, "s100");
    assert.equal(sent.count, 3);
    assert.equal((await desk.post("/api/cart", { productId: "s100", action: "steal", count: 1 })).status, 400);
    assert.equal((await desk.post("/api/cart", "not json")).status, 400);
  });

  test("orders list and one order", async () => {
    picnic.on("POST", "/deliveries/summary", json(fixture("current_deliveries_de.json")));
    picnic.on("GET", "/deliveries/d0000000000", json(fixture("delivery_de.json")));
    const list = await desk.get("/api/deliveries");
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.deliveries));
    assert.equal(list.body.deliveries[0].id, "d0000000000");
    const one = await desk.get("/api/deliveries/d0000000000");
    assert.equal(one.status, 200);
    assert.equal(one.body.id, "d0000000000");
  });

  test("orders list: window, order count and total added up per delivery", async () => {
    picnic.on("POST", "/deliveries/summary", json(fixture("current_deliveries_de.json")));
    const [delivery] = (await desk.get("/api/deliveries")).body.deliveries;
    assert.deepEqual(
      [delivery.status, delivery.windowStart, delivery.windowEnd, delivery.orderCount, delivery.totalPrice],
      ["CURRENT", "2026-07-15T14:15:00.000+02:00", "2026-07-15T16:15:00.000+02:00", 1, 4996]
    );
    assert.equal(typeof delivery.deliveryWindowText, "string");
    assert.notEqual(delivery.deliveryWindowText, "");
  });

  test("delivery slots: grouped by day, the longer of two slots at the same time is the green choice", async () => {
    const slot = (id: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
      slot_id: id,
      window_start: `2026-07-16T${start}:00.000+02:00`,
      window_end: `2026-07-16T${end}:00.000+02:00`,
      cut_off_time: "2026-07-15T23:00:00.000+02:00",
      is_available: true,
      selected: false,
      minimum_order_value: 3500,
      ...extra,
    });
    const nextDay = { ...slot("tomorrow", "11:00", "13:00"), window_start: "2026-07-17T11:00:00.000+02:00", window_end: "2026-07-17T13:00:00.000+02:00" };
    // picnic-api reads the slots from the basket, as the app does.
    picnic.on(
      "GET",
      "/cart",
      json({
        delivery_slots: [slot("short", "12:00", "13:00"), slot("long", "12:00", "14:00", { selected: true }), slot("evening", "18:00", "20:00", { minimum_order_value: undefined }), nextDay],
        selected_slot: { slot_id: "long", state: "EXPLICIT" },
      })
    );
    const picker = await desk.get("/api/cart/delivery-slots");
    assert.equal(picker.status, 200, JSON.stringify(picker.body));
    assert.equal(picker.body.dayGroups.length, 2);
    const [today, tomorrow] = picker.body.dayGroups;
    assert.deepEqual(today.greenSlots.map((s: { slotId: string }) => s.slotId), ["long"]);
    assert.deepEqual(today.regularSlots.map((s: { slotId: string }) => s.slotId), ["short", "evening"]);
    assert.deepEqual(tomorrow.regularSlots.map((s: { slotId: string }) => s.slotId), ["tomorrow"]);
    assert.equal(today.regularSlots[0].minimumOrderValue, 3500);
    assert.equal(today.regularSlots[1].minimumOrderValue, null);
    assert.ok(today.dayLabel && today.dateLabel);
    assert.deepEqual(picker.body.selectedSlot, {
      slotId: "long",
      state: "EXPLICIT",
      windowStart: "2026-07-16T12:00:00.000+02:00",
      windowEnd: "2026-07-16T14:00:00.000+02:00",
      isExplicitSelection: true,
    });
    // A slot Picnic picked by itself is not shown as the customer's choice.
    picnic.on("GET", "/cart", json({ delivery_slots: [slot("short", "12:00", "13:00")], selected_slot: { slot_id: "short", state: "IMPLICIT" } }));
    assert.equal((await desk.get("/api/cart/delivery-slots")).body.selectedSlot.isExplicitSelection, false);
  });

  test("basket footer: the points line and the 'Niets vergeten?' tiles", async () => {
    const text = (markdown: string, color?: string) => ({ type: "RICH_TEXT", markdown, ...(color && { textAttributes: { color } }) });
    const tile = (productId: string, promo: boolean) => ({
      id: `item-${productId}`,
      type: "TOUCHABLE",
      child: {
        type: "STACK",
        backgroundColor: "#F6F2EE",
        children: [{ type: "IMAGE", source: { id: `img-${productId}` } }, ...(promo ? [{ type: "ICON", iconKey: "percentage" }] : [])],
      },
    });
    picnic.on(
      "GET",
      "/pages/basket-footer-section-root",
      json({
        id: "basket-footer-section-root",
        body: {
          child: {
            type: "STACK",
            children: [
              { id: "loyalty-point-nudge-content", type: "STACK", children: [text("Spaarpunten"), text("#(#B40117)**+12**", "#B40117")] },
              { id: "horizontal-selling-unit-tiles-sub-header", type: "STACK", children: [text("Niets vergeten?"), text(">")] },
              { id: "horizontal-selling-unit-tiles", type: "STACK", children: [tile("s1001", true), tile("s1002", false), { id: "not-a-tile" }] },
            ],
          },
        },
      })
    );
    const footer = await desk.get("/api/cart/footer");
    assert.equal(footer.status, 200, JSON.stringify(footer.body));
    assert.deepEqual(footer.body.loyaltyPoints, { label: { text: "Spaarpunten", color: null }, value: { text: "+12", color: "#B40117" } });
    assert.equal(footer.body.recommendations.title, "Niets vergeten?");
    assert.equal(footer.body.recommendations.pageId, "basket-recommendations-root");
    assert.deepEqual(footer.body.recommendations.tiles, [
      { productId: "s1001", imageId: "img-s1001", backgroundColor: "#F6F2EE", hasPromo: true },
      { productId: "s1002", imageId: "img-s1002", backgroundColor: "#F6F2EE", hasPromo: false },
    ]);
    // A page without these parts gives an empty footer, not an error.
    picnic.on("GET", "/pages/basket-footer-section-root", json({ id: "basket-footer-section-root", body: {} }));
    assert.deepEqual((await desk.get("/api/cart/footer")).body, { loyaltyPoints: null, recommendations: null });
  });

  // Search the way the app does it (picnic-api's catalog.getSearchResults):
  // the RSC search page, the app's script that names its server action
  // (from pages-prod), then the action, which returns the results.
  test("search: the search page, its script and its action, as the app does it", async () => {
    fakeAppSearch(picnic, "koffie", [searchTile("s1018620", "Aromatico filterkoffie", 799, "500 gram")]);
    const result = await desk.get("/api/search?q=koffie");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.query, "koffie");
    assert.deepEqual(
      result.body.products.map((p: { id: string; name: string; displayPrice: number; unitQuantity: string }) => [p.id, p.name, p.displayPrice, p.unitQuantity]),
      [["s1018620", "Aromatico filterkoffie", 799, "500 gram"]]
    );
    assert.deepEqual(result.body.sections.map((s: { title: string }) => s.title), ["Filterkoffie"]);
    // The script is public: it goes to pages-prod without the account's key.
    const script = picnic.last("/store/results.1.script.bundle")!;
    assert.equal(script.url.hostname, "pages-prod.nl.picnicinternational.com");
    assert.equal(script.headers.get("x-picnic-auth"), null);
    const action = picnic.last("/pages/action/")!;
    assert.equal(JSON.parse(JSON.parse(action.body!).params)[0].searchId, "id-1");
  });

  // picnic-api 5.9 asks for suggestions as the app does since it dropped /suggest:
  // the search page's fetchSuggestions action, named in the page's script.
  test("search suggestions: the search page's fetchSuggestions action, as the app does it", async () => {
    const rsc = (text: string) => new Response(text, { headers: { "content-type": "text/x-component" } });
    picnic.on(
      "GET",
      "/pages/search-page-index",
      rsc(['1:I["./pages/search/search-page-content/index.tsx",["content.1"],"SearchPageContent"]', '0:["$","$L1",null,{}]'].join("\n"))
    );
    picnic.on("GET", "/bootstrap", json(BOOTSTRAP));
    picnic.on("GET", "/store/content.1.script.bundle", new Response('callServer("act_fetchSuggestions_a1b2c3")', { headers: { "content-type": "application/octet-stream" } }));
    picnic.on("POST", "/pages/action/act_fetchSuggestions_a1b2c3", () =>
      rsc(`0:${JSON.stringify([{ suggestion: "tomaat" }, { suggestion: "tomatenblokjes", origin: "HISTORY" }, { suggestion: "tomaat" }])}`)
    );
    const result = await desk.get("/api/suggestions?q=tom");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body, {
      query: "tom",
      suggestions: [
        { id: "tomaat", suggestion: "tomaat" },
        { id: "tomatenblokjes", suggestion: "tomatenblokjes" },
      ],
    });
    // Since picnic-api 5.12, as the app: Picnic answers 500 without a search id and a session id.
    const [term, ids] = JSON.parse(JSON.parse(picnic.last("/pages/action/")!.body!).params);
    assert.equal(term, "tom");
    const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    assert.match(ids.searchId, uuid);
    assert.match(ids.searchSessionId, uuid);
    assert.equal(picnic.last("/suggest"), undefined, "the dropped /suggest route is not asked");
  });

  // Some accounts get the search page as a Fusion page with the results in it
  // (picnic-api 5.3.1); the desk shows those results like the RSC ones.
  test("search on a Fusion search page gives its products and sections", async () => {
    fakeFusionSearch(picnic, "milch", "H-Milch", [fusionSearchTile("s1000001", "H-Milch 1,5%", 109, "1 Liter")]);
    const result = await desk.get("/api/search?q=milch");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(
      result.body.products.map((p: { id: string; name: string; displayPrice: number; unitQuantity: string }) => [p.id, p.name, p.displayPrice, p.unitQuantity]),
      [["s1000001", "H-Milch 1,5%", 109, "1 Liter"]]
    );
    assert.deepEqual(result.body.sections.map((s: { title: string }) => s.title), ["H-Milch"]);
    // One page, no script or action.
    assert.equal(picnic.last("/pages/action/"), undefined);
  });

  // This sample is an older Fusion search page without the search state;
  // picnic-api reads it as a page without results, and the session stays.
  test("search on an old Fusion page without search state finds nothing, still signed in", async () => {
    picnic.on("GET", /^\/pages\/search-page-results\?search_term=koffie/, json(fixture("search_page_nl.json")));
    const result = await desk.get("/api/search?q=koffie");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.products, []);
    assert.equal((await desk.get("/api/desk/state")).body.signedIn, true);
  });

  // An RSC search page without the search parameters cannot be searched: the
  // route says it could not search, and the session stays.
  test("search on a page it cannot read answers 502, still signed in", async () => {
    picnic.on(
      "GET",
      /^\/pages\/search-page-results\?search_term=thee/,
      new Response('0:["$","div",null,{"children":"nothing here"}]', { headers: { "content-type": "text/x-component" } })
    );
    const result = await desk.get("/api/search?q=thee");
    assert.equal(result.status, 502);
    assert.equal(typeof result.body.error, "string");
    assert.equal((await desk.get("/api/desk/state")).body.signedIn, true);
  });
});

describe("pictures", () => {
  test("tries the next variant when one is missing, and refuses non-pictures", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4/+IOAAVNAqRW9JQaAAAAAElFTkSuQmCC", "base64");
    const id = "a".repeat(64);
    picnic.on("GET", new RegExp(`/static/images/${id}/medium.png`), new Response("nope", { status: 404 }));
    picnic.on("GET", new RegExp(`/static/images/${id}/padded.webp`), new Response("<svg onload=alert(1)>", { status: 200 }));
    picnic.on("GET", new RegExp(`/static/images/${id}/small.png`), new Response(png, { status: 200 }));
    const picture = await FAKE_SAFE_FETCH(`${desk.base}/api/desk/image?id=${id}`);
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get("content-type"), "image/png");
    assert.equal(picture.headers.get("content-security-policy"), "default-src 'none'");
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png);
    for (const bad of ["../../etc/passwd", "a/b/cccccccccc", "short", "x".repeat(200)]) {
      assert.equal((await FAKE_SAFE_FETCH(`${desk.base}/api/desk/image?id=${encodeURIComponent(bad)}`)).status, 404, bad);
    }
    assert.equal(picnic.seen.every((s) => s.url.hostname === "storefront-prod.nl.picnicinternational.com"), true);
  });

  test("when Picnic is busy, a picture's other variants are not tried, and it is asked again soon", async () => {
    const id = "c".repeat(64);
    picnic.on("GET", new RegExp(`/static/images/${id}/`), new Response("slow down", { status: 429 }));
    const before = picnic.seen.length;
    assert.equal((await FAKE_SAFE_FETCH(`${desk.base}/api/desk/image?id=${id}`)).status, 404);
    const asked = picnic.seen.slice(before).map((s) => s.url.pathname.split("/").pop());
    assert.deepEqual(asked, ["medium.png", "medium.png"], "one variant, asked twice, then stop");
  });

  test("a picture that is too large, or cut off halfway, is refused without trouble", async () => {
    const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const big = "d".repeat(64);
    picnic.on("GET", new RegExp(`/static/images/${big}/`), () =>
      new Response(Buffer.concat([PNG_START, Buffer.alloc(9 * 1024 * 1024)]), { status: 200 })
    );
    assert.equal((await FAKE_SAFE_FETCH(`${desk.base}/api/desk/image?id=${big}`)).status, 404);
    const cut = "e".repeat(64);
    picnic.on("GET", new RegExp(`/static/images/${cut}/`), () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
          controller.error(new Error("connection reset"));
        },
      });
      return new Response(body, { status: 200 });
    });
    const response = await FAKE_SAFE_FETCH(`${desk.base}/api/desk/image?id=${cut}`);
    assert.equal(response.status, 404);
  });

  test("a picture is fetched from Picnic once and then served from the app's folder", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4/+IOAAVNAqRW9JQaAAAAAElFTkSuQmCC", "base64");
    const id = "b".repeat(64);
    picnic.on("GET", new RegExp(`/static/images/${id}/medium.png`), new Response(png, { status: 200 }));
    const before = picnic.seen.length;
    for (let i = 0; i < 3; i++) {
      const picture = await FAKE_SAFE_FETCH(`${desk.base}/api/desk/image?id=${id}`);
      assert.equal(picture.status, 200);
      assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png);
    }
    assert.equal(picnic.seen.length - before, 1, "Picnic asked once");
    assert.ok(existsSync(join(desk.dataDir, "picture-cache", "NL", "product", `${id}.png`)));
  });
});

describe("the desk's own routes", () => {
  beforeEach(async () => signIn(desk, picnic));

  test("starring products: checked, toggled, kept", async () => {
    const product = { id: "s1", name: "Tofu", imageId: "img", unitQuantity: "375 g", displayPrice: 179, extra: "dropped" };
    const on = await desk.post("/api/desk/saved", { product });
    assert.equal(on.body.saved, true);
    assert.deepEqual(on.body.products, [{ id: "s1", name: "Tofu", imageId: "img", unitQuantity: "375 g", displayPrice: 179 }]);
    const off = await desk.post("/api/desk/saved", { product });
    assert.deepEqual([off.body.saved, off.body.products], [false, []]);
    for (const bad of [{}, { product: { id: "s1" } }, { product: { ...product, displayPrice: "1" } }, { product: { ...product, name: "x".repeat(400) } }]) {
      assert.equal((await desk.post("/api/desk/saved", bad)).status, 400, JSON.stringify(bad));
    }
  });

  test("shortcuts: defaults per country, own list, back to defaults", async () => {
    const defaults = (await desk.get("/api/desk/shortcuts")).body.shortcuts;
    assert.equal(defaults[0].label, "Brood");
    const own = await desk.post("/api/desk/shortcuts", { shortcuts: [{ label: " Tofu ", query: "tofu" }] }, "PUT");
    assert.deepEqual(own.body.shortcuts, [{ label: "Tofu", query: "tofu" }]);
    assert.deepEqual((await desk.get("/api/desk/shortcuts")).body.shortcuts, [{ label: "Tofu", query: "tofu" }]);
    for (const bad of [{ shortcuts: "x" }, { shortcuts: [{ label: "", query: "x" }] }, { shortcuts: Array(30).fill({ label: "a", query: "b" }) }]) {
      assert.equal((await desk.post("/api/desk/shortcuts", bad, "PUT")).status, 400);
    }
    assert.deepEqual((await desk.post("/api/desk/shortcuts", { shortcuts: null }, "PUT")).body.shortcuts, defaults);
  });

  test("bought before: the last orders added up, most often bought first, cached", async () => {
    const delivery = (id: string, items: [string, number][]) => ({
      delivery_id: id,
      creation_time: "2026-07-14T22:36:46.115+02:00",
      slot: { window_start: "2026-07-15T14:15:00.000+02:00", window_end: "2026-07-15T16:15:00.000+02:00" },
      status: "COMPLETED",
      orders: [
        {
          id: `${id}-o`,
          items: items.map(([product, count]) => ({
            type: "ORDER_LINE",
            id: `${id}-${product}`,
            items: [{ type: "ORDER_ARTICLE", id: product, name: `Product ${product}`, image_ids: ["img"], unit_quantity: "1 st", price: 100, max_count: 50 }],
            display_price: 100 * count,
            price: 100 * count,
            decorators: [{ type: "QUANTITY", quantity: count }],
          })),
        },
      ],
    });
    picnic.on("POST", "/deliveries/summary", json([delivery("d1", []), delivery("d2", [])]));
    picnic.on("GET", "/deliveries/d1", json({ ...delivery("d1", [["s1", 1], ["s2", 2]]), type: "DELIVERY" }));
    picnic.on("GET", "/deliveries/d2", json({ ...delivery("d2", [["s2", 1]]), type: "DELIVERY" }));
    const history = await desk.get("/api/desk/history");
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.deliveries, 2);
    assert.deepEqual(
      history.body.items.map((i: { item: { productId: string }; times: number }) => [i.item.productId, i.times]),
      [["s2", 2], ["s1", 1]]
    );
    const calls = picnic.seen.length;
    await desk.get("/api/desk/history");
    assert.equal(picnic.seen.length, calls, "the second time comes from the cache");
    await desk.get("/api/desk/history?refresh=1");
    assert.ok(picnic.seen.length > calls);
  });

  test("bought before: when Picnic fails, the last list still shows; without one, the failure is passed on", async () => {
    picnic.on("POST", "/deliveries/summary", json({ error: { message: "busy" } }, { status: 503 }));
    const none = await desk.get("/api/desk/history");
    assert.ok(none.status >= 400, `failure passed on, got ${none.status}`);
    const old = { builtAt: "2026-01-01T00:00:00.000Z", deliveries: 1, items: [] };
    writeFileSync(join(desk.dataDir, "history.json"), JSON.stringify(old));
    const kept = await desk.get("/api/desk/history?refresh=1");
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body, old, "an old list beats none");
  });

  test("lists: kept, cleaned, refused when malformed or too big", async () => {
    const item = (id: string, count: number, maxCount = 99) => ({
      product: { id, name: `Product ${id}`, imageId: "img", unitQuantity: "1 st", displayPrice: 100, extra: "dropped" },
      count,
      maxCount,
    });
    const list = { id: "weekly", name: "  Weekly basics ", updatedAt: "2026-10-16T10:00:00.000Z", items: [item("s1", 2), item("s1", 1), item("s2", 5, 3)] };
    const saved = await desk.post("/api/desk/lists", { lists: [list] }, "PUT");
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.lists[0].name, "Weekly basics");
    assert.deepEqual(
      saved.body.lists[0].items.map((i: { product: { id: string }; count: number }) => [i.product.id, i.count]),
      [["s1", 3], ["s2", 3]],
      "one line per product, counts within the maximum"
    );
    assert.equal(saved.body.lists[0].items[0].product.extra, undefined, "only the known fields are kept");
    assert.deepEqual((await desk.get("/api/desk/lists")).body.lists, saved.body.lists);
    const bad = [
      { lists: "x" },
      { lists: [{ ...list, id: "Has Spaces" }] },
      { lists: [{ ...list, name: "" }] },
      { lists: [{ ...list, items: [item("s1", 0)] }] },
      { lists: [{ ...list, items: [item("s1", 100)] }] },
      { lists: [list, list] },
      { lists: Array.from({ length: 31 }, (_, i) => ({ ...list, id: `l${i}` })) },
      { lists: [{ ...list, items: Array.from({ length: 201 }, (_, i) => item(`p${i}`, 1)) }] },
    ];
    for (const body of bad) assert.equal((await desk.post("/api/desk/lists", body, "PUT")).status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual((await desk.get("/api/desk/lists")).body.lists, saved.body.lists, "nothing changed");
    assert.equal((await desk.post("/api/desk/lists", { lists: [] }, "PUT")).body.lists.length, 0);
  });

  test("picks for a pasted list: by the line's words, forgotten on request, the oldest dropped when full", async () => {
    const product = { id: "s1", name: "Havermelk", imageId: "img", unitQuantity: "1 l", displayPrice: 199 };
    const set = await desk.post("/api/desk/picks", { term: "  Havermelk  ", product }, "PUT");
    assert.equal(set.status, 200);
    assert.deepEqual((await desk.get("/api/desk/picks")).body.picks, { havermelk: product });
    await desk.post("/api/desk/picks", { term: "havermelk", product: null }, "PUT");
    assert.deepEqual((await desk.get("/api/desk/picks")).body.picks, {});
    for (const body of [{ term: "", product }, { term: "x", product: { id: "s1" } }, { product }]) {
      assert.equal((await desk.post("/api/desk/picks", body, "PUT")).status, 400, JSON.stringify(body));
    }
    for (let i = 0; i < 502; i++) await desk.post("/api/desk/picks", { term: `word ${i}`, product }, "PUT");
    const picks = (await desk.get("/api/desk/picks")).body.picks;
    assert.equal(Object.keys(picks).length, 500);
    assert.ok(!("word 0" in picks) && "word 501" in picks, "the oldest went");
  });

  test("shortcuts: a list that is too long or malformed is refused, and nothing changes", async () => {
    const before = (await desk.get("/api/desk/shortcuts")).body.shortcuts;
    const tooMany = Array.from({ length: 25 }, (_, i) => ({ label: `s${i}`, query: `q${i}` }));
    for (const bad of [tooMany, [{ label: "", query: "x" }], [{ label: "x".repeat(41), query: "x" }], "nope", [{ label: "x" }]]) {
      assert.equal((await desk.post("/api/desk/shortcuts", { shortcuts: bad }, "PUT")).status, 400, JSON.stringify(bad).slice(0, 40));
    }
    assert.equal((await desk.post("/api/desk/shortcuts", "not json", "PUT")).status, 400);
    assert.deepEqual((await desk.get("/api/desk/shortcuts")).body.shortcuts, before);
  });

  test("a recipe price is only worked out for a recipe id", async () => {
    for (const bad of ["", "abc", "../../etc", "0123456789abcdef0123456X"]) {
      assert.equal((await desk.get(`/api/desk/recipe-price?id=${encodeURIComponent(bad)}`)).status, 400, bad);
    }
  });

  test("bought before: a list still being built when signing out is not kept", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    picnic.on("POST", "/deliveries/summary", async () => {
      await held;
      return json([]);
    });
    const building = desk.get("/api/desk/history?refresh=1");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await desk.post("/api/auth/logout", {})).status, 200);
    release();
    await building;
    assert.equal(existsSync(join(desk.dataDir, "history.json")), false, "nothing of the old account written");
  });

  test("a recipe's price: worked out once, kept, and a few recipes at a time", async () => {
    let inFlight = 0;
    let most = 0;
    let pageCalls = 0;
    const id = (n: number) => `64a0000000000000000000${String(n).padStart(2, "0")}`;
    picnic.on("GET", /^\/pages\/selling-group-details-page/, async (seen) => {
      pageCalls += 1;
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      // The least of a recipe page picnic-api reads: the recipe's context.
      const recipeId = seen.url.searchParams.get("selling_group_id");
      return json({ body: { child: { recipe_id: recipeId, recipe_name: "Soep", selling_units: [] } } });
    });
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => desk.get(`/api/desk/recipe-price?id=${id(n)}`)));
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200, 200, 200], JSON.stringify(answers.map((a) => a.body)));
    assert.equal(most, 2, "two recipes at a time");
    assert.equal(picnic.seen.filter((x) => x.url.pathname.includes("product-details")).length, 0, "no product page per ingredient");
    assert.equal(answers[0].body.id, id(1));
    assert.equal(typeof answers[0].body.perServing, "number");
    const calls = pageCalls;
    // Asked again, also at the same moment: answered from what is kept.
    await Promise.all([desk.get(`/api/desk/recipe-price?id=${id(1)}`), desk.get(`/api/desk/recipe-price?id=${id(1)}`)]);
    assert.equal(pageCalls, calls);
    desk.desk.store.flush(); // written a few seconds later, or when the app stops
    const kept = JSON.parse(readFileSync(join(desk.dataDir, "recipe_prices.json"), "utf8"));
    assert.equal(Object.keys(kept).length, 6);
    assert.equal((await desk.get("/api/desk/recipe-price?id=nope")).status, 400);
  });

  test("raw pages: only page ids, sent back as a download", async () => {
    picnic.on("GET", /^\/pages\/category-tree-root/, json({ hello: "world" }));
    const raw = await desk.get("/api/desk/raw?page=category-tree-root");
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get("content-disposition") ?? "", /attachment; filename="picnic-category-tree-root.json"/);
    for (const bad of ["../user", "a b", "x".repeat(90), "page?x=<script>"]) {
      assert.equal((await desk.get(`/api/desk/raw?page=${encodeURIComponent(bad)}`)).status, 400, bad);
    }
  });
});

describe("what picnic-web 89badd9 changed", () => {
  test("the category tree is still served, by the desk itself, and no other page", async () => {
    const before = await desk.get("/api/rsc-pages?pageId=category-tree-root");
    assert.equal(before.status, 401);
    assert.equal(before.body.code, "TOKEN_EXPIRED");
    await signIn(desk, picnic);
    const payload = [
      '1:I["./presentational-components/page/page-hydrator.tsx",["c"],"PageHydrator"]',
      `0:["$","$L1",null,${JSON.stringify({ theme: { tokenRegistry: {} }, children: [] })}]`,
    ].join("\n");
    picnic.on("GET", /^\/pages\/category-tree-root/, new Response(payload, { headers: { "content-type": "text/x-component" } }));
    const tree = await desk.get("/api/rsc-pages?pageId=category-tree-root");
    assert.equal(tree.status, 200, JSON.stringify(tree.body));
    assert.equal(tree.body.pageId, "category-tree-root");
    assert.ok(Array.isArray(tree.body.nodes));
    const asked = picnic.seen.length;
    for (const pageId of ["home_page_root", "", "../user"]) {
      const other = await desk.get(`/api/rsc-pages?${new URLSearchParams({ pageId })}`);
      assert.equal(other.status, 400, pageId);
    }
    assert.equal(picnic.seen.length, asked, "other pages are not asked of Picnic");
    const landing = await desk.get("/api/search/landing");
    assert.notEqual(landing.status, 404, "picnic-web's search landing is served too");
  });

  test("a problem report's photos reach Picnic byte for byte", async () => {
    await signIn(desk, picnic);
    picnic.on("POST", "/deliveries/d1/feedback", json({ report_id: "r1" }));
    picnic.on("PUT", "/deliveries/d1/feedback/r1/article/s1/images", json(null));
    const photo = new Uint8Array(256).map((_, i) => i); // every byte value, which text would spoil
    const form = new FormData();
    form.set("issue", JSON.stringify({ articles: [{ articleId: "s1", quantity: 1, type: "LOW_QUALITY", classificationIds: ["c1"], comment: " bruin " }] }));
    form.set("resolution", "REFUND");
    form.append("photos:s1", new File([photo], "bad.jpg", { type: "image/jpeg" }));
    const response = await FAKE_SAFE_FETCH(`${desk.base}/api/deliveries/d1/issue`, { method: "POST", headers: { "x-desk-base": desk.base }, body: form });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { photosFailed: false });

    const report = picnic.seen.find((s) => s.url.pathname.endsWith("/deliveries/d1/feedback"));
    const sent = JSON.parse(report?.body ?? "null");
    assert.equal(sent.desired_resolution, "REFUND");
    assert.equal(sent.articles[0].feedback_comment, "bruin");
    const upload = picnic.seen.find((s) => s.method === "PUT");
    assert.ok(upload?.raw instanceof FormData);
    const image = upload.raw.get("images");
    assert.ok(image instanceof Blob);
    assert.deepEqual(new Uint8Array(await image.arrayBuffer()), photo);
  });

  test("a problem report that is not a form is refused", async () => {
    await signIn(desk, picnic);
    const result = await desk.post("/api/deliveries/d1/issue", { issue: {} });
    assert.equal(result.status, 400);
    assert.equal(picnic.seen.filter((s) => s.url.pathname.includes("/feedback")).length, 0);
  });
});

describe("calls to Picnic cannot hang", () => {
  const original = globalThis.fetch;
  after(() => {
    globalThis.fetch = original;
  });
  test("every call gets the desk's time limit, also one with its own signal", async () => {
    let signal: AbortSignal | undefined;
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Response("ok");
    }) as typeof fetch;
    installFetchTimeout(1000);
    await fetch("https://example.invalid/");
    assert.ok(signal instanceof AbortSignal);
    const own = new AbortController();
    await fetch("https://example.invalid/", { signal: own.signal });
    assert.ok(signal && !signal.aborted);
    own.abort();
    assert.ok(signal.aborted, "a caller's own signal still aborts the call");
    // picnic-api 5.7 passes its own 30 s signal; the desk's shorter limit must still end the call.
    const later = new AbortController();
    await fetch("https://example.invalid/", { signal: later.signal });
    const limited = signal;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.ok(limited?.aborted, "the desk's limit ends a call whose own signal has a longer limit");
    assert.equal(later.signal.aborted, false);
  });
});
