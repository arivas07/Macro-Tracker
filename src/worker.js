// MacTrack API: accounts, food / activity / steps / weight logs, and
// Claude-powered macro estimates from photos or descriptions.
import Anthropic from "@anthropic-ai/sdk";
import { normalizeEstimate, parseLooseJson, splitDescription, missingParts, applyStatedKcal, mergeItems, memoryKey, relevantMemories, applyMemories } from "./normalize.js";

const ESTIMATE_MODEL = "claude-opus-5-5";
const ESTIMATES_PER_DAY = { claude: 80, free: 40 }; // free stays inside Workers AI's daily allowance

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "Something went wrong on the server." }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function body(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Expected a JSON body.");
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function day(value) {
  if (typeof value !== "string" || !DAY_RE.test(value)) throw new HttpError(400, "Dates must look like 2026-12-17.");
  return value;
}
function num(value, { min = -Infinity, max = Infinity, required = false, name = "value" } = {}) {
  if (value === null || value === undefined || value === "") {
    if (required) throw new HttpError(400, `Missing ${name}.`);
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${name} is out of range.`);
  return n;
}
function text(value, max = 200) {
  if (value === null || value === undefined) return null;
  return String(value).slice(0, max).trim() || null;
}

// ---------- crypto helpers ----------
const enc = new TextEncoder();
function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}
async function sha256(value) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(value)));
}
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return hex(bits);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearer(request) {
  const h = request.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

async function requireUser(request, env) {
  const token = bearer(request);
  if (!token) throw new HttpError(401, "Please log in.");
  const row = await env.DB.prepare("SELECT user_id FROM sessions WHERE token_hash = ?").bind(await sha256(token)).first();
  if (!row) throw new HttpError(401, "Your session expired. Please log in again.");
  return row.user_id;
}

async function newSession(env, userId) {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id) VALUES (?, ?)").bind(await sha256(token), userId).run();
  return token;
}

// ---------- router ----------
async function route(request, env, url) {
  const { pathname } = url;
  const method = request.method;

  if (pathname === "/api/health") return json({ ok: true, ai: aiEngine(env) });
  if (pathname === "/api/signup" && method === "POST") return signup(request, env);
  if (pathname === "/api/login" && method === "POST") return login(request, env);
  if (pathname === "/api/sync" && method === "POST") return healthSync(request, env);

  const userId = await requireUser(request, env);

  if (pathname === "/api/logout" && method === "POST") {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(bearer(request))).run();
    return json({ ok: true });
  }
  if (pathname === "/api/me" && method === "GET") return me(env, userId);
  if (pathname === "/api/profile" && method === "PUT") return saveProfile(request, env, userId);
  if (pathname === "/api/sync-token" && method === "POST") return rotateSyncToken(env, userId);
  if (pathname === "/api/history" && method === "GET") return history(env, userId, url);
  if (pathname === "/api/day" && method === "GET") return getDay(env, userId, day(url.searchParams.get("date")));
  if (pathname === "/api/recent-foods" && method === "GET") return recentFoods(env, userId);
  if (pathname === "/api/food-search" && method === "GET") return foodSearch(url);
  let bc;
  if ((bc = pathname.match(/^\/api\/barcode\/(\d{6,14})$/)) && method === "GET") return barcodeLookup(bc[1]);
  if (pathname === "/api/estimate" && method === "POST") return estimate(request, env, userId);

  if (pathname === "/api/whereami" && method === "GET") return whereAmI(request);
  if (pathname === "/api/tz" && method === "PUT") return putTz(request, env, userId);
  if (pathname === "/api/meals" && method === "GET") return listMeals(env, userId);
  if (pathname === "/api/meals" && method === "POST") return saveMeal(request, env, userId);
  if (pathname === "/api/memory" && method === "GET") return listMemory(env, userId);
  if (pathname === "/api/memory" && method === "DELETE") {
    await env.DB.prepare("DELETE FROM food_memory WHERE user_id = ? AND key = ?").bind(userId, text(url.searchParams.get("key"), 200)).run();
    return json({ ok: true });
  }

  if (pathname === "/api/foods" && method === "POST") return addFood(request, env, userId);
  if (pathname === "/api/activities" && method === "POST") return addActivity(request, env, userId);
  if (pathname === "/api/steps" && method === "PUT") return putSteps(request, env, userId);
  if (pathname === "/api/weights" && method === "PUT") return putWeight(request, env, userId);
  if (pathname === "/api/day-flag" && method === "PUT") return putDayFlag(request, env, userId);

  let m;
  if ((m = pathname.match(/^\/api\/foods\/(\d+)$/))) {
    if (method === "DELETE") return del(env, "foods", m[1], userId);
    if (method === "PUT") return updateFood(request, env, userId, m[1]);
  }
  if ((m = pathname.match(/^\/api\/meals\/(\d+)$/)) && method === "DELETE") return del(env, "saved_meals", m[1], userId);
  if ((m = pathname.match(/^\/api\/activities\/(\d+)$/)) && method === "DELETE") return del(env, "activities", m[1], userId);
  if ((m = pathname.match(/^\/api\/weights\/(\d{4}-\d{2}-\d{2})$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM weights WHERE user_id = ? AND day = ?").bind(userId, m[1]).run();
    return json({ ok: true });
  }
  if ((m = pathname.match(/^\/api\/steps\/(\d{4}-\d{2}-\d{2})$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM steps WHERE user_id = ? AND day = ?").bind(userId, m[1]).run();
    return json({ ok: true });
  }
  throw new HttpError(404, "Not found.");
}

// ---------- accounts ----------
async function signup(request, env) {
  const b = await body(request);
  const username = text(b.username, 40);
  const password = String(b.password || "");
  if (!username || !/^[A-Za-z0-9_.-]{3,40}$/.test(username)) throw new HttpError(400, "Pick a username: 3+ letters, numbers, . _ or -.");
  if (password.length < 8) throw new HttpError(400, "Use a password with at least 8 characters.");
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  if (count.n > 0 && env.ALLOW_SIGNUPS !== "true") {
    throw new HttpError(403, "This MacTrack is private. Sign-ups are closed.");
  }
  const salt = randomToken(16);
  const passHash = await hashPassword(password, salt);
  let res;
  try {
    res = await env.DB.prepare("INSERT INTO users (username, pass_hash, pass_salt) VALUES (?, ?, ?)").bind(username, passHash, salt).run();
  } catch {
    throw new HttpError(409, "That username is taken.");
  }
  const userId = res.meta.last_row_id;
  await env.DB.prepare("INSERT INTO profiles (user_id) VALUES (?)").bind(userId).run();
  return json({ token: await newSession(env, userId) });
}

async function login(request, env) {
  const b = await body(request);
  const user = await env.DB.prepare("SELECT id, pass_hash, pass_salt FROM users WHERE username = ?").bind(String(b.username || "")).first();
  const wrong = new HttpError(401, "Wrong username or password.");
  if (!user) throw wrong;
  const hash = await hashPassword(String(b.password || ""), user.pass_salt);
  if (!safeEqual(hash, user.pass_hash)) throw wrong;
  return json({ token: await newSession(env, user.id) });
}

async function me(env, userId) {
  const user = await env.DB.prepare("SELECT username, sync_token_hash FROM users WHERE id = ?").bind(userId).first();
  const profile = await env.DB.prepare("SELECT * FROM profiles WHERE user_id = ?").bind(userId).first();
  return json({
    username: user.username,
    hasSyncToken: Boolean(user.sync_token_hash),
    ai: Boolean(aiEngine(env)),
    aiEngine: aiEngine(env),
    profile,
  });
}

async function saveProfile(request, env, userId) {
  const b = await body(request);
  const sex = b.sex === "female" ? "female" : "male";
  const units = b.units === "metric" ? "metric" : "imperial";
  await env.DB.prepare(
    `UPDATE profiles SET sex = ?, birth_year = ?, height_cm = ?, start_weight_kg = ?, goal_weight_kg = ?,
       goal_rate_kg_week = ?, body_fat_pct = ?, units = ?, location = ?, step_overlap = ?, updated_at = datetime('now')
     WHERE user_id = ?`
  )
    .bind(
      sex,
      num(b.birth_year, { min: 1900, max: 2025, name: "birth year" }),
      num(b.height_cm, { min: 100, max: 250, name: "height" }),
      num(b.start_weight_kg, { min: 30, max: 300, name: "weight" }),
      num(b.goal_weight_kg, { min: 30, max: 300, name: "goal weight" }),
      num(b.goal_rate_kg_week, { min: -1.5, max: 1.5, name: "goal rate" }) ?? 0,
      num(b.body_fat_pct, { min: 3, max: 60, name: "body fat" }),
      units,
      text(b.location, 80),
      b.step_overlap === false ? 0 : 1,
      userId
    )
    .run();
  return me(env, userId);
}

async function rotateSyncToken(env, userId) {
  const token = "mt_" + randomToken(24);
  await env.DB.prepare("UPDATE users SET sync_token_hash = ? WHERE id = ?").bind(await sha256(token), userId).run();
  return json({ token });
}

// ---------- Apple Health sync (iPhone Shortcut) ----------
// POST /api/sync  Authorization: Bearer mt_...
// { "date": "2026-12-17", "steps": 12345, "weight": 81.2, "weight_unit": "kg" }
async function healthSync(request, env) {
  const token = bearer(request);
  if (!token) throw new HttpError(401, "Missing sync token.");
  const user = await env.DB.prepare("SELECT id FROM users WHERE sync_token_hash = ?").bind(await sha256(token)).first();
  if (!user) throw new HttpError(401, "Unknown sync token. Make a new one in MacTrack settings.");
  const b = await body(request);
  const d = normalizeShortcutDate(b.date);
  const saved = { date: d };
  const steps = parseShortcutNumber(b.steps);
  if (steps !== null) {
    if (steps < 0 || steps > 150000) throw new HttpError(400, "Step count is out of range.");
    await upsertSteps(env, user.id, d, Math.round(steps), "health");
    saved.steps = Math.round(steps);
  }
  let weight = parseShortcutNumber(b.weight);
  if (weight !== null && weight > 0) {
    const unit = String(b.weight_unit || "kg").toLowerCase();
    if (unit.startsWith("lb")) weight = weight * 0.45359237;
    if (weight < 30 || weight > 300) throw new HttpError(400, "Weight is out of range.");
    await upsertWeight(env, user.id, d, weight, "health");
    saved.weight_kg = Math.round(weight * 10) / 10;
  }
  return json({ ok: true, saved });
}

// Shortcuts sends numbers as strings like "12,345" or sums of samples.
function parseShortcutNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
}
function normalizeShortcutDate(v) {
  if (typeof v === "string") {
    const iso = v.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const parsed = new Date(v);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  throw new HttpError(400, "Send the date as yyyy-MM-dd.");
}

// ---------- logs ----------
async function getDay(env, userId, d) {
  const [foods, acts, steps, weight, flag] = await Promise.all([
    env.DB.prepare("SELECT * FROM foods WHERE user_id = ? AND day = ? ORDER BY id").bind(userId, d).all(),
    env.DB.prepare("SELECT * FROM activities WHERE user_id = ? AND day = ? ORDER BY id").bind(userId, d).all(),
    env.DB.prepare("SELECT steps, source FROM steps WHERE user_id = ? AND day = ?").bind(userId, d).first(),
    env.DB.prepare("SELECT kg, source FROM weights WHERE user_id = ? AND day = ?").bind(userId, d).first(),
    env.DB.prepare("SELECT untracked FROM day_flags WHERE user_id = ? AND day = ?").bind(userId, d).first(),
  ]);
  return json({ date: d, foods: foods.results, activities: acts.results, steps, weight, untracked: Boolean(flag?.untracked) });
}

// Everything the trends / maintenance model needs, one row per logged day.
async function history(env, userId, url) {
  const from = day(url.searchParams.get("from"));
  const to = day(url.searchParams.get("to"));
  const q = (sql) => env.DB.prepare(sql).bind(userId, from, to).all();
  const [foods, acts, steps, weights, flags, tz] = await Promise.all([
    q(`SELECT day, SUM(kcal) AS kcal, SUM(protein) AS protein, SUM(carbs) AS carbs, SUM(fat) AS fat, COUNT(*) AS n
       FROM foods WHERE user_id = ? AND day BETWEEN ? AND ? GROUP BY day`),
    q("SELECT day, kind, minutes, intensity, speed, incline, kcal_override FROM activities WHERE user_id = ? AND day BETWEEN ? AND ?"),
    q("SELECT day, steps FROM steps WHERE user_id = ? AND day BETWEEN ? AND ?"),
    q("SELECT day, kg FROM weights WHERE user_id = ? AND day BETWEEN ? AND ? ORDER BY day"),
    q("SELECT day, untracked FROM day_flags WHERE user_id = ? AND day BETWEEN ? AND ?"),
    q("SELECT day, first_offset, last_offset FROM day_tz WHERE user_id = ? AND day BETWEEN date(?, '-1 day') AND ?"),
  ]);
  return json({
    foods: foods.results,
    activities: acts.results,
    steps: steps.results,
    weights: weights.results,
    flags: flags.results,
    tz: tz.results,
  });
}

async function recentFoods(env, userId) {
  const rows = await env.DB.prepare(
    `SELECT name, detail, kcal, protein, carbs, fat, MAX(id) AS last_id, COUNT(*) AS times
     FROM foods WHERE user_id = ? GROUP BY lower(name), round(kcal) ORDER BY last_id DESC LIMIT 30`
  )
    .bind(userId)
    .all();
  return json({ foods: rows.results });
}

function foodFields(b) {
  return {
    day: day(b.day),
    meal: ["breakfast", "lunch", "dinner", "snack", "drink", "meal"].includes(b.meal) ? b.meal : "meal",
    name: text(b.name, 120) || "Food",
    detail: text(b.detail, 400),
    kcal: num(b.kcal, { min: 0, max: 10000, required: true, name: "calories" }),
    protein: num(b.protein, { min: 0, max: 1000, name: "protein" }) ?? 0,
    carbs: num(b.carbs, { min: 0, max: 2000, name: "carbs" }) ?? 0,
    fat: num(b.fat, { min: 0, max: 1000, name: "fat" }) ?? 0,
    source: ["manual", "photo", "describe", "recent", "package"].includes(b.source) ? b.source : "manual",
    confidence: ["low", "medium", "high"].includes(b.confidence) ? b.confidence : null,
  };
}

async function addFood(request, env, userId) {
  const b = await body(request);
  const items = Array.isArray(b.items) ? b.items : [b];
  if (items.length === 0 || items.length > 30) throw new HttpError(400, "Send between 1 and 30 foods.");
  const rows = items.map(foodFields);
  const learned = items.map((it, i) => learnFields(it?.learn, rows[i].name)).filter(Boolean);
  await env.DB.batch([
    ...rows.map((f) =>
      env.DB.prepare(
        "INSERT INTO foods (user_id, day, meal, name, detail, kcal, protein, carbs, fat, source, confidence) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(userId, f.day, f.meal, f.name, f.detail, f.kcal, f.protein, f.carbs, f.fat, f.source, f.confidence)
    ),
    ...learned.map((m) => rememberStmt(env, userId, m)),
  ]);
  return json({ ok: true, added: rows.length });
}

async function updateFood(request, env, userId, id) {
  const f = foodFields(await body(request));
  const before = await env.DB.prepare("SELECT name, kcal, detail FROM foods WHERE id = ? AND user_id = ?").bind(id, userId).first();
  // A hand correction teaches MacTrack this food's real numbers.
  if (before && (Math.abs(before.kcal - f.kcal) >= 1 || before.name !== f.name)) {
    const m = learnFields({ kcal: f.kcal, protein: f.protein, carbs: f.carbs, fat: f.fat, portion: f.detail, ai_kcal: before.kcal }, f.name);
    if (m) await rememberStmt(env, userId, m).run();
  }
  await env.DB.prepare(
    "UPDATE foods SET day = ?, meal = ?, name = ?, detail = ?, kcal = ?, protein = ?, carbs = ?, fat = ? WHERE id = ? AND user_id = ?"
  )
    .bind(f.day, f.meal, f.name, f.detail, f.kcal, f.protein, f.carbs, f.fat, id, userId)
    .run();
  return json({ ok: true });
}

// ---------- personal food memory, saved meals, travel ----------
function learnFields(l, name) {
  if (!l || typeof l !== "object") return null;
  const key = memoryKey(name);
  const kcal = Number(l.kcal);
  if (!key || !Number.isFinite(kcal) || kcal < 0 || kcal > 10000) return null;
  const g = (v) => Math.max(0, Math.min(2000, Number(v) || 0));
  const ai = Number(l.ai_kcal);
  return { key, name: text(name, 120), portion: text(l.portion, 120), kcal, protein: g(l.protein), carbs: g(l.carbs), fat: g(l.fat), ai_kcal: Number.isFinite(ai) ? ai : null };
}
function rememberStmt(env, userId, m) {
  return env.DB.prepare(
    `INSERT INTO food_memory (user_id, key, name, portion, kcal, protein, carbs, fat, ai_kcal) VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT (user_id, key) DO UPDATE SET name = excluded.name, portion = excluded.portion, kcal = excluded.kcal,
       protein = excluded.protein, carbs = excluded.carbs, fat = excluded.fat,
       ai_kcal = COALESCE(excluded.ai_kcal, food_memory.ai_kcal), uses = food_memory.uses + 1, updated_at = datetime('now')`
  ).bind(userId, m.key, m.name, m.portion, m.kcal, m.protein, m.carbs, m.fat, m.ai_kcal);
}
async function listMemory(env, userId) {
  const r = await env.DB.prepare("SELECT key, name, portion, kcal, protein, carbs, fat, ai_kcal, uses FROM food_memory WHERE user_id = ? ORDER BY updated_at DESC LIMIT 300").bind(userId).all();
  return json({ foods: r.results });
}

async function listMeals(env, userId) {
  const r = await env.DB.prepare("SELECT id, name, items, uses FROM saved_meals WHERE user_id = ? ORDER BY uses DESC, id DESC LIMIT 50").bind(userId).all();
  return json({ meals: r.results.map((m) => ({ ...m, items: JSON.parse(m.items) })) });
}
async function saveMeal(request, env, userId) {
  const b = await body(request);
  if (b.id) { // logged again: count it so favorites float to the top
    await env.DB.prepare("UPDATE saved_meals SET uses = uses + 1 WHERE id = ? AND user_id = ?").bind(Number(b.id), userId).run();
    return json({ ok: true });
  }
  const name = text(b.name, 80);
  if (!name) throw new HttpError(400, "Give the meal a name.");
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 20).map((i) => {
    const f = foodFields({ ...i, day: "2000-01-01" });
    return { name: f.name, detail: f.detail, kcal: f.kcal, protein: f.protein, carbs: f.carbs, fat: f.fat };
  });
  if (!items.length) throw new HttpError(400, "A meal needs at least one food.");
  const r = await env.DB.prepare("INSERT INTO saved_meals (user_id, name, items) VALUES (?, ?, ?) RETURNING id").bind(userId, name, JSON.stringify(items)).first();
  return json({ ok: true, id: r.id });
}

// Rough place from the network, used when GPS is off or unavailable.
function whereAmI(request) {
  const cf = request.cf || {};
  const parts = [cf.city, cf.country === "US" ? cf.region : null, cf.country ? countryName(cf.country) : null].filter(Boolean);
  return json({ label: parts.join(", ") || null, timezone: cf.timezone || null });
}
function countryName(code) {
  try { return new Intl.DisplayNames(["en"], { type: "region" }).of(code); } catch { return code; }
}

async function putTz(request, env, userId) {
  const b = await body(request);
  const offset = Math.round(num(b.offset, { min: -14 * 60, max: 14 * 60, required: true, name: "offset" }));
  await env.DB.prepare(
    `INSERT INTO day_tz (user_id, day, first_offset, last_offset, zone) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET last_offset = excluded.last_offset, zone = excluded.zone, updated_at = datetime('now')`
  ).bind(userId, day(b.day), offset, offset, text(b.zone, 64)).run();
  return json({ ok: true });
}

const KINDS = ["weights", "incline_walk", "stairmaster", "tennis_match", "tennis_training", "run", "bike", "swim", "hike", "sport", "other"];

async function addActivity(request, env, userId) {
  const b = await body(request);
  if (!KINDS.includes(b.kind)) throw new HttpError(400, "Unknown activity.");
  await env.DB.prepare(
    "INSERT INTO activities (user_id, day, kind, minutes, intensity, speed, incline, kcal_override, note) VALUES (?,?,?,?,?,?,?,?,?)"
  )
    .bind(
      userId,
      day(b.day),
      b.kind,
      num(b.minutes, { min: 1, max: 600, required: true, name: "minutes" }),
      ["light", "moderate", "hard"].includes(b.intensity) ? b.intensity : "moderate",
      num(b.speed, { min: 0.5, max: 25, name: "speed" }),
      num(b.incline, { min: 0, max: 40, name: "incline" }),
      num(b.kcal_override, { min: 0, max: 5000, name: "calories" }),
      text(b.note, 200)
    )
    .run();
  return json({ ok: true });
}

async function upsertSteps(env, userId, d, steps, source) {
  await env.DB.prepare(
    `INSERT INTO steps (user_id, day, steps, source) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET steps = excluded.steps, source = excluded.source, updated_at = datetime('now')`
  )
    .bind(userId, d, steps, source)
    .run();
}
async function upsertWeight(env, userId, d, kg, source) {
  await env.DB.prepare(
    `INSERT INTO weights (user_id, day, kg, source) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET kg = excluded.kg, source = excluded.source, updated_at = datetime('now')`
  )
    .bind(userId, d, kg, source)
    .run();
}

async function putSteps(request, env, userId) {
  const b = await body(request);
  await upsertSteps(env, userId, day(b.day), Math.round(num(b.steps, { min: 0, max: 150000, required: true, name: "steps" })), "manual");
  return json({ ok: true });
}
async function putWeight(request, env, userId) {
  const b = await body(request);
  await upsertWeight(env, userId, day(b.day), num(b.kg, { min: 30, max: 300, required: true, name: "weight" }), "manual");
  return json({ ok: true });
}
async function putDayFlag(request, env, userId) {
  const b = await body(request);
  await env.DB.prepare(
    `INSERT INTO day_flags (user_id, day, untracked) VALUES (?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET untracked = excluded.untracked`
  )
    .bind(userId, day(b.day), b.untracked ? 1 : 0)
    .run();
  return json({ ok: true });
}

async function del(env, table, id, userId) {
  await env.DB.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).bind(id, userId).run();
  return json({ ok: true });
}

// ---------- Claude estimates ----------
const ESTIMATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "questions", "meal_name", "items", "confidence", "kcal_low", "kcal_high", "notes"],
  properties: {
    status: { type: "string", enum: ["need_info", "estimate"] },
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "options"],
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
        },
      },
    },
    meal_name: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "portion", "kcal", "protein_g", "carbs_g", "fat_g"],
        properties: {
          name: { type: "string" },
          portion: { type: "string" },
          kcal: { type: "number" },
          protein_g: { type: "number" },
          carbs_g: { type: "number" },
          fat_g: { type: "number" },
        },
      },
    },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    kcal_low: { type: "number" },
    kcal_high: { type: "number" },
    notes: { type: "string" },
  },
};

const ESTIMATE_SYSTEM = `You estimate the calories and macronutrients of food for a calorie-tracking app used by someone who travels a lot and eats out, so exact numbers are rarely available. You receive a photo, a description, or both, plus answers to any questions you asked earlier.

How to estimate:
- Identify each component of the meal and estimate its portion from visual cues (plate and utensil size, hands, packaging) or from the description. Use typical restaurant portions for the country or cuisine named when no size is given; restaurant food usually carries more oil and butter than home cooking, so account for cooking fats and sauces.
- If a packaged product with a nutrition label is visible, use the label.
- Give one line item per distinct component, with a short human portion such as "1 cup rice (~200 g)". kcal should agree with the macros (4/4/9 kcal per gram).
- Every food or drink the person mentions gets its own line item. "A muffin, eggs, bacon and fajitas" is four items, never one.
- If the person states the calories for one item ("a muffin for 130 calories"), use exactly that number for that item only, and still estimate everything else. A stated number never stands for the whole meal.
- kcal_low and kcal_high bound the realistic range for the whole meal. confidence reflects how wide that range is.
- notes: one or two short sentences on the biggest assumptions, written to the user.

When to ask instead of estimating:
- Set status "need_info" only when an answer would move the total by roughly 20% or more (unknown portion size, fried vs grilled, whether a drink had sugar or alcohol, hidden sauces, how much of a shared dish they ate). Ask at most 3 short questions, each with 2-5 tappable answer options. Still fill in items and the range with your best current guess.
- Never ask about things that barely change the number, and never ask again about something already answered.
- If the request says a best guess is required now, set status "estimate".
- When status is "estimate", questions is an empty array.

If the photo or text is not food or drink, return status "estimate" with no items and explain in notes.`;

// Claude when an Anthropic key is set, otherwise Cloudflare's free Workers AI.
const FREE_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
function aiEngine(env) {
  if (env.ANTHROPIC_API_KEY) return "claude";
  if (env.AI) return "free";
  return null;
}

async function estimate(request, env, userId) {
  const engine = aiEngine(env);
  if (!engine) throw new HttpError(503, "AI estimates are not set up on this server.");
  const b = await body(request);
  const description = text(b.description, 2000);
  const image = typeof b.image === "string" ? b.image : null;
  const answers = Array.isArray(b.answers) ? b.answers.slice(0, 12) : [];
  if (!description && !image) throw new HttpError(400, "Add a photo or a description.");

  let media = null;
  let data = null;
  if (image) {
    const m = image.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw new HttpError(400, "That photo format is not supported.");
    if (m[2].length > 6_000_000) throw new HttpError(413, "That photo is too large.");
    media = m[1];
    data = m[2];
  }

  const today = new Date().toISOString().slice(0, 10);
  const usage = await env.DB.prepare(
    `INSERT INTO estimate_usage (user_id, day, count) VALUES (?, ?, 1)
     ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1 RETURNING count`
  )
    .bind(userId, today)
    .first();
  if (usage.count > ESTIMATES_PER_DAY[engine]) throw new HttpError(429, "You hit today's estimate limit. Enter this one by hand.");

  const profile = await env.DB.prepare("SELECT location FROM profiles WHERE user_id = ?").bind(userId).first();
  const location = text(b.location, 80) || profile?.location;
  const round = answers.length ? Math.max(...answers.map((a) => Number(a.round) || 1)) : 0;
  const forceEstimate = Boolean(b.force) || round >= 2;

  const lines = [];
  if (location) lines.push(`Where they are eating: ${location}.`);
  if (b.meal) lines.push(`Meal: ${text(b.meal, 20)}.`);
  lines.push(description ? `Their description: ${description}` : "No description; estimate from the photo.");
  if (answers.length) {
    lines.push("Answers to your earlier questions:");
    for (const a of answers) lines.push(`- ${text(a.question, 300)} -> ${text(a.answer, 300) || "(skipped)"}`);
  }
  const memRows = (await env.DB.prepare("SELECT key, name, portion, kcal, protein, carbs, fat, uses FROM food_memory WHERE user_id = ? ORDER BY updated_at DESC LIMIT 300").bind(userId).all()).results;
  const relevant = relevantMemories(memRows, `${description} ${answers.map((a) => a.answer).join(" ")}`);
  if (relevant.length) {
    lines.push("This person's own numbers for foods they have logged before. When the same food appears, use these, scaled to the portion:");
    for (const m of relevant) lines.push(`- ${m.name}${m.portion ? ` (${m.portion})` : ""}: ${Math.round(m.kcal)} kcal, P ${Math.round(m.protein)} g, C ${Math.round(m.carbs)} g, F ${Math.round(m.fat)} g`);
  }
  if (forceEstimate) lines.push("A best guess is required now: set status to \"estimate\" and ask nothing further.");

  const raw = engine === "claude"
    ? await claudeEstimate(env, media, data, lines.join("\n"))
    : await freeEstimate(env, image, lines.join("\n"));
  const result = normalizeEstimate(raw);

  // Smaller models sometimes list only the first food. Check the answer against
  // what was typed, estimate anything skipped, and keep calories the person gave.
  const parts = splitDescription(description);
  if (parts.length > 1 && (forceEstimate || result.status === "estimate")) {
    const missing = missingParts(parts, result.items);
    if (missing.length) {
      const counted = result.items.map((i) => `${i.name} (${i.portion})`).join("; ") || "nothing yet";
      const extras = await Promise.all(missing.map(async (p) => {
        const prompt = [
          location ? `Where they are eating: ${location}.` : "",
          `This is one part of a meal. Already counted: ${counted}.`,
          `Estimate only this food, as a single line item: ${p.text}`,
          "If it is clearly already one of the counted items, return no items.",
          "A best guess is required now: set status to \"estimate\" and ask nothing.",
        ].filter(Boolean).join("\n");
        try {
          const r = engine === "claude" ? await claudeEstimate(env, null, null, prompt) : await freeEstimate(env, null, prompt);
          const n = normalizeEstimate(r);
          n.items = n.items.slice(0, 2);
          return n;
        } catch (err) {
          console.error("part estimate failed", p.text, err?.message);
          return null;
        }
      }));
      mergeItems(result, extras);
      const stillMissing = missingParts(parts, result.items);
      if (stillMissing.length) {
        result.notes = `${result.notes} Couldn't estimate: ${stillMissing.map((p) => p.text).join(", ")}. Add ${stillMissing.length > 1 ? "them" : "it"} with Manual.`.trim();
      }
    }
  }
  if (parts.some((p) => p.kcal)) applyStatedKcal(result, parts);
  const usedMem = applyMemories(result, memRows, parts);
  if (usedMem.length) result.notes = `${result.notes} Used your own numbers for ${usedMem.map((m) => m.name).join(", ")}.`.trim();

  if (forceEstimate) {
    result.status = "estimate";
    result.questions = [];
  }
  result.round = round + 1;
  result.engine = engine;
  return json(result);
}

async function claudeEstimate(env, media, data, promptText) {
  const content = [];
  if (data) content.push({ type: "image", source: { type: "base64", media_type: media, data } });
  content.push({ type: "text", text: promptText });

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined });
  let response;
  try {
    response = await client.beta.messages.create({
      model: ESTIMATE_MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: { type: "json_schema", schema: ESTIMATE_SCHEMA } },
      system: ESTIMATE_SYSTEM,
      messages: [{ role: "user", content }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new HttpError(502, "The Anthropic API key was rejected. Check the ANTHROPIC_API_KEY secret.");
    if (err instanceof Anthropic.RateLimitError) throw new HttpError(429, "The AI is busy right now. Try again in a minute.");
    if (err instanceof Anthropic.BadRequestError) {
      console.error("estimate bad request", err.message);
      throw new HttpError(400, "The AI could not read that request. Try a smaller photo or shorter text.");
    }
    if (err instanceof Anthropic.APIError) {
      console.error("estimate api error", err.status, err.message);
      throw new HttpError(502, "The AI service had a problem. Try again.");
    }
    throw err;
  }

  if (response.stop_reason === "refusal") throw new HttpError(422, "The AI declined this one. Enter it by hand.");
  if (response.stop_reason === "max_tokens") throw new HttpError(502, "The estimate was cut off. Try again.");
  const textBlock = response.content.find((c) => c.type === "text");
  try {
    return JSON.parse(textBlock?.text || "");
  } catch {
    throw new HttpError(502, "The AI answer could not be read. Try again.");
  }
}

const FREE_FORMAT_HINT = `Reply with only a JSON object, no other text, in exactly this shape:
{"status":"need_info" or "estimate","questions":[{"question":"...","options":["...","..."]}],"meal_name":"...","items":[{"name":"...","portion":"...","kcal":0,"protein_g":0,"carbs_g":0,"fat_g":0}],"confidence":"low" or "medium" or "high","kcal_low":0,"kcal_high":0,"notes":"..."}`;

async function freeEstimate(env, imageDataUri, promptText) {
  const userContent = imageDataUri
    ? [{ type: "image_url", image_url: { url: imageDataUri } }, { type: "text", text: promptText }]
    : promptText;
  const messages = [
    { role: "system", content: `${ESTIMATE_SYSTEM}\n\n${FREE_FORMAT_HINT}` },
    { role: "user", content: userContent },
  ];
  const run = (extra) => env.AI.run(FREE_MODEL, { messages, max_tokens: 1500, temperature: 0.2, ...extra });
  let out;
  try {
    out = await run({ response_format: { type: "json_schema", json_schema: ESTIMATE_SCHEMA } });
  } catch (err) {
    console.error("free estimate (json mode) failed, retrying as text", err?.message);
    try {
      out = await run({});
    } catch (err2) {
      console.error("free estimate failed", err2?.message);
      const msg = String(err2?.message || "");
      if (/neuron|quota|limit|4006|3036/i.test(msg)) throw new HttpError(429, "Today's free AI allowance is used up. It resets at midnight UTC; enter this one by hand.");
      throw new HttpError(502, "The free AI had a problem. Try again, or enter it by hand.");
    }
  }
  const parsed = parseLooseJson(out?.response ?? out);
  if (!parsed) throw new HttpError(502, "The AI answer could not be read. Try again, or describe it a bit differently.");
  return parsed;
}

// ---------- packaged food (Open Food Facts, free, no key) ----------
const OFF_HEADERS = { "user-agent": "MacTrack/1.0 (personal calorie tracker)" };
const OFF_FIELDS = "code,product_name,product_name_en,generic_name,brands,quantity,serving_size,serving_quantity,nutriments,image_front_small_url";

function offProduct(p) {
  const nm = p.nutriments || {};
  const per100 = {
    kcal: Number(nm["energy-kcal_100g"] ?? (nm.energy_100g ? nm.energy_100g / 4.184 : NaN)),
    protein: Number(nm.proteins_100g),
    carbs: Number(nm.carbohydrates_100g),
    fat: Number(nm.fat_100g),
  };
  if (!Number.isFinite(per100.kcal)) return null;
  for (const k of ["protein", "carbs", "fat"]) if (!Number.isFinite(per100[k])) per100[k] = 0;
  const servingG = Number(p.serving_quantity);
  return {
    code: p.code,
    name: String(p.product_name_en || p.product_name || p.generic_name || "Packaged food").trim(),
    brand: String(p.brands || "").split(",")[0].trim(),
    quantity: p.quantity || "",
    serving: Number.isFinite(servingG) && servingG > 0 ? { label: p.serving_size || `${servingG} g`, grams: servingG } : null,
    per100,
    image: p.image_front_small_url || null,
  };
}

async function cachedJson(url) {
  const cache = caches.default;
  const key = new Request(url);
  const hit = await cache.match(key);
  if (hit) return hit.json();
  let res;
  try {
    res = await fetch(url, { headers: OFF_HEADERS });
  } catch {
    throw new HttpError(502, "The food database didn't answer. Try again.");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, "The food database is busy. Try again in a moment.");
  const data = await res.json();
  await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=86400" } }));
  return data;
}

async function barcodeLookup(code) {
  const data = await cachedJson(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${OFF_FIELDS}`);
  const product = data && data.status === 1 && data.product ? offProduct({ code, ...data.product }) : null;
  if (!product) throw new HttpError(404, "That barcode isn't in the food database yet. Try the photo or describe tab.");
  return json({ product });
}

async function foodSearch(url) {
  const q = text(url.searchParams.get("q"), 80);
  if (!q || q.length < 2) return json({ products: [] });
  const api = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=20&sort_by=unique_scans_n&fields=${OFF_FIELDS}`;
  const data = await cachedJson(api);
  const products = (data?.products || []).map(offProduct).filter(Boolean).slice(0, 15);
  return json({ products });
}
