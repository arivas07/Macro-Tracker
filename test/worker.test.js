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

test("every food in a description is counted, and stated calories are kept", async () => {
  const description = "i ate a english muffin for 130 calories, a large scoop of cafeteria eggs, 1.5 pieces of bacon, and a cup of fajitas with patatos";
  const perPart = {
    eggs: { name: "Scrambled eggs", portion: "large scoop (~150 g)", kcal: 240, protein_g: 16, carbs_g: 2, fat_g: 18 },
    bacon: { name: "Bacon", portion: "1.5 slices", kcal: 65, protein_g: 5, carbs_g: 0, fat_g: 5 },
    fajitas: { name: "Chicken fajitas with potatoes", portion: "1 cup", kcal: 300, protein_g: 20, carbs_g: 25, fat_g: 13 },
  };
  const prompts = [];
  let system;
  const env = {
    DB: fakeDb(),
    AI: {
      run: async (m, input) => {
        const p = input.messages[1].content;
        prompts.push(p);
        system ??= input.messages[0].content;
        // First call mimics the bug: only the muffin, with the wrong calories.
        if (prompts.length === 1) return { response: { status: "estimate", items: [{ name: "English muffin", portion: "1 muffin", kcal: 150, protein_g: 5, carbs_g: 28, fat_g: 1 }], kcal_low: 104, kcal_high: 420, confidence: "medium", notes: "" } };
        const key = Object.keys(perPart).find((k) => p.includes(`food, as a single line item: `) && p.split("line item: ")[1].includes(k.slice(0, 4)));
        return { response: { status: "estimate", items: [perPart[key]], kcal_low: perPart[key].kcal * 0.8, kcal_high: perPart[key].kcal * 1.3 } };
      },
    },
  };
  const res = await worker.fetch(req("/api/estimate", { description, meal: "lunch" }), env);
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(prompts.length, 4, "one follow-up per skipped food");
  assert.deepEqual(out.items.map((i) => i.name), ["English muffin", "Scrambled eggs", "Bacon", "Chicken fajitas with potatoes"]);
  assert.equal(out.items[0].kcal, 130, "the muffin keeps the 130 the user typed");
  const total = out.items.reduce((s, i) => s + i.kcal, 0);
  assert.equal(total, 130 + 240 + 65 + 300);
  assert.ok(out.kcal_low <= total && out.kcal_high >= total);
  assert.match(system, /never one/);
});

test("nothing extra is called when the model lists every food", async () => {
  let calls = 0;
  const env = { DB: fakeDb(), AI: { run: async () => { calls++; return { response: { status: "estimate", items: [{ name: "Mac and cheese", kcal: 600 }, { name: "Coke", kcal: 140 }] } }; } } };
  const out = await (await worker.fetch(req("/api/estimate", { description: "mac and cheese and a coke" }), env)).json();
  assert.equal(calls, 1);
  assert.equal(out.items.length, 2);
});

test("food memory: corrected numbers are reused for the same food", async () => {
  const { memoryKey, relevantMemories, applyMemories, splitDescription } = await import("../src/normalize.js");
  assert.equal(memoryKey("Scrambled eggs"), memoryKey("eggs, scrambled"));
  const mem = [
    { key: memoryKey("Scrambled eggs"), name: "Scrambled eggs", portion: "large scoop", kcal: 250, protein: 16, carbs: 2, fat: 19, uses: 3 },
    { key: memoryKey("Pad thai"), name: "Pad thai", portion: "1 plate", kcal: 820, protein: 30, carbs: 95, fat: 34, uses: 1 },
  ];
  assert.deepEqual(relevantMemories(mem, "cafeteria eggs and bacon").map((m) => m.name), ["Scrambled eggs"]);
  const result = normalizeEstimate({ status: "estimate", items: [{ name: "Scrambled Eggs", kcal: 180, protein_g: 12, carbs_g: 1, fat_g: 14 }, { name: "Bacon", kcal: 80 }] });
  const used = applyMemories(result, mem, splitDescription("eggs and a bit of bacon"));
  assert.equal(used.length, 1);
  assert.equal(result.items[0].kcal, 250);
  assert.equal(result.items[0].memory, true);
  assert.ok(result.kcal_high >= 330);
  // A number typed in this request wins over memory.
  const r2 = normalizeEstimate({ status: "estimate", items: [{ name: "Scrambled eggs", kcal: 180 }] });
  assert.equal(applyMemories(r2, mem, splitDescription("scrambled eggs for 200 calories")).length, 0);
});

test("estimate uses memories and logging a correction stores it", async () => {
  const stmts = [];
  const memRow = { key: "egg scrambled", name: "Scrambled eggs", portion: "large scoop", kcal: 250, protein: 16, carbs: 2, fat: 19, uses: 2 };
  const db = {
    prepare(sql) {
      const st = {
        args: [],
        bind: (...a) => { st.args = a; return st; },
        first: async () => (sql.includes("FROM sessions") ? { user_id: 1 } : sql.includes("estimate_usage") ? { count: 1 } : null),
        all: async () => ({ results: sql.includes("FROM food_memory") ? [memRow] : [] }),
        run: async () => ({ meta: {} }),
      };
      stmts.push({ sql, st });
      return st;
    },
    batch: async (list) => list.map(() => ({ meta: {} })),
  };
  let prompt;
  const env = { DB: db, AI: { run: async (m, input) => { prompt = input.messages[1].content; return { response: { status: "estimate", items: [{ name: "Scrambled eggs", portion: "1 scoop", kcal: 170, protein_g: 12, carbs_g: 1, fat_g: 13 }] } }; } } };
  const out = await (await worker.fetch(req("/api/estimate", { description: "cafeteria eggs" }), env)).json();
  assert.match(prompt, /own numbers/);
  assert.match(prompt, /Scrambled eggs \(large scoop\): 250 kcal/);
  assert.equal(out.items[0].kcal, 250);

  stmts.length = 0;
  const res = await worker.fetch(req("/api/foods", { items: [{ day: "2026-12-17", name: "Cafeteria eggs", kcal: 300, protein: 18, carbs: 2, fat: 24, source: "describe", learn: { kcal: 300, protein: 18, carbs: 2, fat: 24, portion: "large scoop", ai_kcal: 170 } }] }), env);
  assert.equal(res.status, 200);
  const mem = stmts.find((x) => x.sql.includes("INSERT INTO food_memory"));
  assert.ok(mem, "memory upsert sent");
  assert.equal(mem.st.args[1], "cafeteria egg");
  assert.equal(mem.st.args[4], 300);
  assert.equal(mem.st.args[8], 170);
});

test("whereami reads Cloudflare's network location", async () => {
  const r = new Request("https://x.test/api/whereami", { headers: { authorization: "Bearer t" } });
  Object.defineProperty(r, "cf", { value: { city: "Kyoto", country: "JP", timezone: "Asia/Tokyo" } });
  const out = await (await worker.fetch(r, { DB: fakeDb() })).json();
  assert.equal(out.label, "Kyoto, Japan");
  assert.equal(out.timezone, "Asia/Tokyo");
});
