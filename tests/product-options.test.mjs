// Runs the real personal stdio server against a local stand-in for the AEKO Shop
// API, so no real cart is ever created. The stand-in repeats the rules and the
// exact error bodies of aeko-shop-backend/app/orders/service.py (add_line) and
// the response shape of POST /ucp/v1/catalog/product.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const CART = "00000000-0000-4000-8000-0000000000c1";
const BRAND = { id: "00000000-0000-4000-8000-0000000000b1", slug: "demo-shoes" };
const RUNNER = "00000000-0000-4000-8000-000000000001";
const LACES = "00000000-0000-4000-8000-000000000002";
const BOOT = "00000000-0000-4000-8000-000000000003";
const SANDAL = "00000000-0000-4000-8000-000000000004";
const GIFT_CARD = "00000000-0000-4000-8000-000000000005";
const SIZE_265 = "00000000-0000-4000-8000-000000000265";
const SIZE_270 = "00000000-0000-4000-8000-000000000270";
const SIZE_280 = "00000000-0000-4000-8000-000000000280";
const LACES_ONLY = "00000000-0000-4000-8000-000000000021";
const BOOT_BLACK = "00000000-0000-4000-8000-000000000031";
const BOOT_BROWN = "00000000-0000-4000-8000-000000000032";

const variant = (id, name, value, price, state = "in_stock") => ({ id, name, value, price, state });
const PRODUCTS = [
  { id: RUNNER, slug: "runner", price: 2500, variants: [
    variant(SIZE_265, "Size", "265", 2500),
    variant(SIZE_270, "Size", "270", 3500, "out_of_stock"),
    variant(SIZE_280, "Size", "280", 3500, "limited_stock"),
  ] },
  { id: LACES, slug: "laces", price: 300, variants: [variant(LACES_ONLY, "Color", "White", 300)] },
  { id: BOOT, slug: "boot", price: 9000, shopify: true, variants: [
    variant(BOOT_BLACK, "Color", "Black", 9000),
    variant(BOOT_BROWN, "Color", "Brown", 9000, "out_of_stock"),
  ] },
  { id: SANDAL, slug: "sandal", price: 1500, variants: [
    variant("00000000-0000-4000-8000-000000000041", "Size", "250", 1500, "out_of_stock"),
    variant("00000000-0000-4000-8000-000000000042", "Size", "260", 1500, "out_of_stock"),
  ] },
  { id: GIFT_CARD, slug: "gift-card", price: 1000, variants: [] },
];

const RUNNER_CHOICES = [
  { variant_id: SIZE_265, title: "265", options: [{ name: "Size", value: "265" }], price_minor: 2500, currency: "USD", availability_state: "in_stock" },
  { variant_id: SIZE_270, title: "270", options: [{ name: "Size", value: "270" }], price_minor: 3500, currency: "USD", availability_state: "out_of_stock" },
  { variant_id: SIZE_280, title: "280", options: [{ name: "Size", value: "280" }], price_minor: 3500, currency: "USD", availability_state: "limited_stock" },
];

const productRow = ({ id, slug, price }) => ({ id, brand_id: BRAND.id, slug, name: slug, price_minor: price, currency: "USD", availability_state: "in_stock" });

function ucpProduct({ slug, price, variants }) {
  return {
    ucp: { version: "2026-04-08" },
    messages: [],
    product: {
      id: `aeko://product/${BRAND.slug}/${slug}`,
      variants: variants.length
        ? variants.map((v) => ({
          id: `aeko://variant/${BRAND.slug}/${slug}/${v.id}`,
          title: v.value,
          price: { amount: v.price, currency: "USD", on_sale: false },
          availability: { available: v.state !== "out_of_stock", state: v.state },
          options: [{ name: v.name, label: v.value }],
        }))
        // The API lists one stand-in variant, without an id of its own, for a product that has none.
        : [{ id: `aeko://variant/${BRAND.slug}/${slug}`, title: slug, price: { amount: price, currency: "USD" }, options: [] }],
    },
  };
}

function addLine({ product_id, variant_id, quantity }, cartCurrency) {
  const product = PRODUCTS.find((candidate) => candidate.id === product_id);
  if (!product) return [404, { detail: "product not found" }];
  const chosen = product.variants.find((candidate) => candidate.id === variant_id);
  if (product.shopify) {
    const detail = { code: "SHOPIFY_CHECKOUT_REQUIRED", message: "Complete this purchase in the merchant's Shopify checkout." };
    if (chosen && chosen.state !== "out_of_stock") {
      detail.checkout_url = `https://api.example/api/products/${product_id}/shopify-checkout?variant_id=${variant_id}&quantity=${quantity}`;
    }
    return [409, { detail }];
  }
  if (cartCurrency !== "USD") return [400, { detail: "cart currency mismatch" }];
  if (variant_id !== undefined) {
    if (!chosen) return [400, { detail: "variant does not belong to this product" }];
    if (chosen.state === "out_of_stock") return [422, { detail: "variant is out of stock" }];
  } else if (product.variants.length > 1) {
    return [422, { detail: "product has multiple variants; variant_id is required" }];
  }
  return [200, { id: CART, items: [{ product_id, variant_id: variant_id ?? null, quantity }] }];
}

/** Starts the stand-in API and a signed-in personal server that talks to it. */
async function shop(t, { cartCurrency = "USD", ucpStatus = 200 } = {}) {
  const requests = [];
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = body ? JSON.parse(body) : undefined;
    const { pathname } = new URL(req.url, "http://api");
    requests.push({ path: pathname, body: payload });
    const reply = (status, value) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));

    if (pathname === `/agent/v1/cart/${CART}/items`) return reply(...addLine(payload, cartCurrency));
    if (pathname === "/ucp/v1/catalog/product") {
      const found = PRODUCTS.find(({ slug }) => payload.id === `aeko://product/${BRAND.slug}/${slug}`);
      return ucpStatus === 200 && found
        ? reply(200, ucpProduct(found))
        : reply(ucpStatus === 200 ? 404 : ucpStatus, { detail: "No public catalog product for identifier" });
    }
    if (pathname === "/api/products") return reply(200, { items: PRODUCTS.map((p) => ({ ...productRow(p), brand: BRAND })), next_cursor: null });
    if (pathname === `/api/brands/${BRAND.slug}`) return reply(200, { ...BRAND, products: PRODUCTS.map(productRow) });
    // A renamed product: the API redirects its old address, but UCP only knows the new one.
    if (pathname === `/api/brands/${BRAND.slug}/products/old-runner`) {
      return res.writeHead(301, { Location: `/api/brands/${BRAND.slug}/products/runner` }).end();
    }
    const detail = PRODUCTS.find(({ slug }) => pathname === `/api/brands/${BRAND.slug}/products/${slug}`);
    if (detail) return reply(200, { ...productRow(detail), brand: BRAND, reviews: [], siblings: PRODUCTS.filter((p) => p !== detail).map(productRow) });
    return reply(404, { detail: "not found" });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

  const home = await mkdtemp(join(tmpdir(), "aeko-shop-options-test-"));
  await mkdir(join(home, ".aeko-shop-mcp"));
  await writeFile(join(home, ".aeko-shop-mcp", "tokens.json"), JSON.stringify({
    personal: { client_id: "test-client", access_token: "test-access", expires_at: Date.now() + 3_600_000 },
  }));

  const client = new Client({ name: "product-options-test", version: "1" });
  t.after(async () => {
    await client.close();
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/cli.js", import.meta.url).pathname, "personal"],
    env: { HOME: home, USERPROFILE: home, AEKO_SHOP_API_BASE: `http://127.0.0.1:${api.address().port}` },
    stderr: "pipe",
  }));

  return {
    requests,
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      const { text } = result.content[0];
      let json;
      try { json = JSON.parse(text); } catch { /* a plain-text answer */ }
      return { isError: result.isError === true, text, json };
    },
  };
}

test("catalog.get_product shows every option with the id that cart.add_item takes", async (t) => {
  const { call } = await shop(t);
  const product = await call("catalog.get_product", { brand_slug: BRAND.slug, product_slug: "runner" });
  assert.equal(product.isError, false);
  assert.equal(product.json.id, RUNNER);
  assert.deepEqual(product.json.variants, RUNNER_CHOICES);
});

test("catalog.get_product shows the options of a product asked for by its old address", async (t) => {
  const { call } = await shop(t);
  const product = await call("catalog.get_product", { brand_slug: BRAND.slug, product_slug: "old-runner" });
  assert.deepEqual(product.json.variants, RUNNER_CHOICES);
});

test("catalog.get_product shows an empty list for a product without options", async (t) => {
  const { call } = await shop(t);
  const product = await call("catalog.get_product", { brand_slug: BRAND.slug, product_slug: "gift-card" });
  assert.deepEqual(product.json.variants, []);
});

test("catalog.get_product still answers when the options cannot be read", async (t) => {
  const { call } = await shop(t, { ucpStatus: 503 });
  const product = await call("catalog.get_product", { brand_slug: BRAND.slug, product_slug: "runner" });
  assert.equal(product.isError, false);
  assert.equal(product.json.id, RUNNER);
  assert.equal(product.json.variants, null);
});

test("cart.add_item sends the chosen option to the API", async (t) => {
  const { call, requests } = await shop(t);
  const added = await call("cart.add_item", { cart_id: CART, product_id: RUNNER, variant_id: SIZE_280, quantity: 2 });
  assert.equal(added.isError, false, added.text);
  assert.deepEqual(added.json.items, [{ product_id: RUNNER, variant_id: SIZE_280, quantity: 2 }]);
  assert.deepEqual(requests.map(({ body }) => body), [{ product_id: RUNNER, variant_id: SIZE_280, quantity: 2 }]);
});

test("cart.add_item without an option still adds a product that has only one", async (t) => {
  const { call, requests } = await shop(t);
  const added = await call("cart.add_item", { cart_id: CART, product_id: LACES });
  assert.equal(added.isError, false, added.text);
  // Same single request, same body as before options existed.
  assert.deepEqual(requests, [{ path: `/agent/v1/cart/${CART}/items`, body: { product_id: LACES, quantity: 1 } }]);
});

for (const [source, tool, args] of [
  ["catalog.search", "catalog.search", {}],
  ["catalog.get_brand", "catalog.get_brand", { slug: BRAND.slug }],
  ["another product's page", "catalog.get_product", { brand_slug: BRAND.slug, product_slug: "laces" }],
]) {
  test(`cart.add_item answers a missing option with the choices for a product found through ${source}`, async (t) => {
    const { call } = await shop(t);
    await call(tool, args);
    const refused = await call("cart.add_item", { cart_id: CART, product_id: RUNNER });
    assert.equal(refused.isError, true);
    assert.equal(refused.json?.added, false, refused.text);
    assert.equal(refused.json.reason, "option_required");
    assert.deepEqual(refused.json.variants, RUNNER_CHOICES);
  });
}

test("cart.add_item answers a sold-out option with the choices", async (t) => {
  const { call } = await shop(t);
  await call("catalog.search", {});
  const refused = await call("cart.add_item", { cart_id: CART, product_id: RUNNER, variant_id: SIZE_270 });
  assert.equal(refused.isError, true);
  assert.equal(refused.json?.reason, "option_sold_out", refused.text);
  assert.equal(refused.json.added, false);
  assert.deepEqual(refused.json.variants, RUNNER_CHOICES);
});

test("cart.add_item does not ask for a choice when every option is sold out", async (t) => {
  const { call } = await shop(t);
  await call("catalog.search", {});
  const refused = await call("cart.add_item", { cart_id: CART, product_id: SANDAL });
  assert.equal(refused.json?.reason, "option_required", refused.text);
  assert.match(refused.json.message, /Every option of this product is sold out/);
  assert.doesNotMatch(refused.json.message, /call cart\.add_item again/);
});

test("cart.add_item answers an option of another product with the right choices", async (t) => {
  const { call } = await shop(t);
  await call("catalog.search", {});
  const refused = await call("cart.add_item", { cart_id: CART, product_id: RUNNER, variant_id: LACES_ONLY });
  assert.equal(refused.isError, true);
  assert.equal(refused.json?.reason, "option_not_found", refused.text);
  assert.deepEqual(refused.json.variants, RUNNER_CHOICES);
});

test("cart.add_item says how to see the options when it cannot list them itself", async (t) => {
  const { call } = await shop(t);
  // Nothing was read first, and the API cannot look a product up by its id.
  const refused = await call("cart.add_item", { cart_id: CART, product_id: RUNNER });
  assert.equal(refused.isError, true);
  assert.equal(refused.json?.reason, "option_required", refused.text);
  assert.equal(refused.json.variants, null);
  assert.match(refused.json.message, /catalog\.get_product/);
});

test("cart.add_item leaves refusals that are not about an option unchanged", async (t) => {
  const { call, requests } = await shop(t, { cartCurrency: "KRW" });
  await call("catalog.search", {});
  const refused = await call("cart.add_item", { cart_id: CART, product_id: RUNNER });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.json, { detail: "cart currency mismatch" });
  assert.equal(requests.filter(({ path }) => path.startsWith("/ucp/")).length, 0);
});

test("a Shopify product with several options asks for one, then returns its checkout link", async (t) => {
  const { call } = await shop(t);
  await call("catalog.search", {});
  const refused = await call("cart.add_item", { cart_id: CART, product_id: BOOT });
  assert.equal(refused.json?.reason, "option_required", refused.text);
  assert.deepEqual(refused.json.variants.map(({ variant_id }) => variant_id), [BOOT_BLACK, BOOT_BROWN]);

  const soldOut = await call("cart.add_item", { cart_id: CART, product_id: BOOT, variant_id: BOOT_BROWN });
  assert.equal(soldOut.json?.reason, "option_sold_out", soldOut.text);

  const handoff = await call("cart.add_item", { cart_id: CART, product_id: BOOT, variant_id: BOOT_BLACK });
  assert.equal(handoff.isError, true);
  assert.equal(handoff.json.detail.code, "SHOPIFY_CHECKOUT_REQUIRED");
  assert.match(handoff.json.detail.checkout_url, new RegExp(BOOT_BLACK));
});
