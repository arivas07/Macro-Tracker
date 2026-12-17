import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeEstimate, parseLooseJson } from "../src/normalize.js";

// Minimal stand-ins for Cloudflare bindings.
globalThis.caches = { default: { match: async () => null, put: async () => {} } };
function fakeDb() {
  return {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        first: async () => {
          if (sql.includes("FROM sessions")) return { user_id: 1 };
          if (sql.includes("estimate_usage")) return { count: 1 };
          if (sql.includes("FROM profiles")) return { location: "Bangkok, Thailand" };
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => ({ meta: {} }),
      };
      return stmt;
    },
  };
}
const { default: worker } = await import("../src/worker.js");
const req = (path, body) => new Request("https://x.test" + path, {
  method: body ? "POST" : "GET",
  headers: { authorization: "Bearer t", "content-type": "application/json" },
  body: body ? JSON.stringify(body) : undefined,
});

test("parseLooseJson handles fences and objects", () => {
  assert.deepEqual(parseLooseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseLooseJson({ a: 2 }), { a: 2 });
  assert.equal(parseLooseJson("no json here"), null);
});

test("normalizeEstimate fixes types and ranges", () => {
  const r = normalizeEstimate({ status: "need_info", questions: [], items: [{ name: "Pad thai", kcal: "650 kcal", protein: 25, carbs_g: "80", fat_g: 22 }] });
  assert.equal(r.status, "estimate"); // need_info without questions becomes an estimate
  assert.equal(r.items[0].kcal, 650);
  assert.equal(r.items[0].protein_g, 25);
  assert.ok(r.kcal_low <= 650 && r.kcal_high >= 650);
  assert.equal(r.confidence, "low");
});

test("free engine is used without an Anthropic key, photo sent as data URI", async () => {
  let sent;
  const env = {
    DB: fakeDb(),
    AI: { run: async (model, input) => { sent = { model, input }; return { response: 'Sure! ```json {"status":"estimate","questions":[],"meal_name":"Pad thai","items":[{"name":"Pad thai","portion":"1 plate","kcal":700,"protein_g":28,"carbs_g":85,"fat_g":26}],"confidence":"medium","kcal_low":600,"kcal_high":850,"notes":"Street portion."} ```' }; } },
  };
  const res = await worker.fetch(req("/api/estimate", { image: "data:image/jpeg;base64,AAAA", description: "pad thai" }), env);
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.engine, "free");
  assert.equal(out.items[0].kcal, 700);
  assert.match(sent.model, /^@cf\//);
  const user = sent.input.messages[1].content;
  assert.equal(user[0].type, "image_url");
  assert.match(user[0].image_url.url, /^data:image\/jpeg;base64,/);
  assert.match(user[1].text, /Bangkok/);
});

test("free engine retries without JSON mode if it errors", async () => {
  let calls = 0;
  const env = { DB: fakeDb(), AI: { run: async (m, input) => { calls++; if (input.response_format) throw new Error("json mode unsupported"); return { response: '{"status":"estimate","items":[{"name":"Tea","kcal":40}]}' }; } } };
  const res = await worker.fetch(req("/api/estimate", { description: "milk tea" }), env);
  const out = await res.json();
  assert.equal(calls, 2);
  assert.equal(out.items[0].kcal, 40);
});

test("barcode lookup maps Open Food Facts nutriments", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /openfoodfacts\.org\/api\/v2\/product\/4901085089133/);
    return new Response(JSON.stringify({ status: 1, product: { product_name: "Pocari Sweat", brands: "Otsuka", quantity: "500 ml", serving_size: "500 ml", serving_quantity: 500, nutriments: { "energy-kcal_100g": 25, proteins_100g: 0, carbohydrates_100g: 6.2, fat_100g: 0 } } }));
  };
  try {
    const res = await worker.fetch(req("/api/barcode/4901085089133"), { DB: fakeDb() });
    const { product } = await res.json();
    assert.equal(product.name, "Pocari Sweat");
    assert.equal(product.per100.kcal, 25);
    assert.equal(product.serving.grams, 500);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("/api/me reports the free engine", async () => {
  const db = fakeDb();
  const orig = db.prepare;
  db.prepare = (sql) => {
    const s = orig(sql);
    if (sql.includes("FROM users")) s.first = async () => ({ username: "a", sync_token_hash: null });
    if (sql.includes("SELECT * FROM profiles")) s.first = async () => ({ units: "metric" });
    return s;
  };
  const res = await worker.fetch(req("/api/me"), { DB: db, AI: {} });
  const me = await res.json();
  assert.equal(me.ai, true);
  assert.equal(me.aiEngine, "free");
});
