// Turn whatever an AI model returned into a safe, consistent estimate.

// Smaller models sometimes wrap JSON in prose or code fences.
export function parseLooseJson(value) {
  if (value && typeof value === "object") return value;
  const s = String(value || "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch { /* fall through */ }
  }
  return null;
}

const n0 = (v) => {
  const x = Number(String(v ?? "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(x) ? Math.max(0, Math.round(x)) : 0;
};

// Make any engine's answer safe for the app: right types, sane numbers.
export function normalizeEstimate(r) {
  const items = (Array.isArray(r?.items) ? r.items : []).slice(0, 20).map((i) => {
    const protein_g = n0(i?.protein_g ?? i?.protein);
    const carbs_g = n0(i?.carbs_g ?? i?.carbs);
    const fat_g = n0(i?.fat_g ?? i?.fat);
    let kcal = n0(i?.kcal ?? i?.calories);
    const fromMacros = protein_g * 4 + carbs_g * 4 + fat_g * 9;
    if (!kcal && fromMacros) kcal = fromMacros;
    return { name: String(i?.name || "Food").slice(0, 120), portion: String(i?.portion || "").slice(0, 120), kcal, protein_g, carbs_g, fat_g };
  });
  const total = items.reduce((s, i) => s + i.kcal, 0);
  let low = n0(r?.kcal_low);
  let high = n0(r?.kcal_high);
  if (!low || low > total) low = Math.round(total * 0.8);
  if (!high || high < total) high = Math.round(total * 1.25);
  const questions = (Array.isArray(r?.questions) ? r.questions : []).slice(0, 3)
    .filter((q) => q && q.question)
    .map((q) => ({ question: String(q.question).slice(0, 200), options: (Array.isArray(q.options) ? q.options : []).slice(0, 5).map((o) => String(o).slice(0, 60)) }));
  const status = r?.status === "need_info" && questions.length ? "need_info" : "estimate";
  return {
    status,
    questions: status === "need_info" ? questions : [],
    meal_name: String(r?.meal_name || items[0]?.name || "Your meal").slice(0, 120),
    items,
    confidence: ["low", "medium", "high"].includes(r?.confidence) ? r.confidence : "low",
    kcal_low: low,
    kcal_high: high,
    notes: String(r?.notes || "").slice(0, 400),
  };
}

// ---------- making sure every food in a description gets counted ----------

const STOP = new Set(
  ("a an the of and with some my our i we ate had have has got get drank eat eating just also then plus " +
   "large small medium big little huge tiny regular extra scoop scoops cup cups piece pieces slice slices " +
   "bowl bowls plate plates side sides serving servings portion portions half quarter few couple about around " +
   "roughly maybe like for at from in on to was were it its calorie calories kcal kcals cal cals " +
   "g gram grams oz ounce ounces ml lb lbs glass glasses can cans bottle bottles pack packet handful " +
   "one two three four five six seven eight nine ten breakfast lunch dinner snack meal").split(" ")
);

const stem = (w) => w.replace(/ies$/, "y").replace(/(?<=[a-z]{3})(es|s)$/, "");

export function keywords(s) {
  return (String(s || "").toLowerCase().match(/[a-zà-ÿ]+/g) || [])
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map(stem);
}

// "english muffin for 130 calories" -> 130
export function statedKcal(s) {
  const m = String(s || "").match(/(\d{2,4}(?:\.\d+)?)\s*(?:k?cals?|kcals?|calories|calorie)\b/i);
  return m ? Math.round(Number(m[1])) : null;
}

// Split "an english muffin, 2 eggs, bacon and a coke" into its foods.
// "and" only splits when what follows starts like a new food ("and a coke",
// "and 2 eggs"), so "mac and cheese" or "fish and chips" stay whole.
const NEW_FOOD = "(?:a|an|some|one|two|three|four|five|half|\\d[\\d./]*)\\b";
export function splitDescription(desc) {
  const cleaned = String(desc || "")
    .replace(/\b(?:i|we)\s+(?:just\s+|also\s+)?(?:ate|had|have had|got|drank|eaten)\b/gi, " ")
    .replace(/\bfor (?:breakfast|lunch|dinner|a snack)\b/gi, " ");
  const parts = cleaned
    .split(/\s*(?:[,;\n+&]|\bplus\b|\band then\b|\balso\b)\s*/i)
    .flatMap((p) => p.split(new RegExp(`\\s+and\\s+(?=${NEW_FOOD})`, "i")))
    .map((p) => p.replace(/^\s*(?:and|then|with)\s+/i, "").trim())
    .filter((p) => keywords(p).length);
  return parts.slice(0, 10).map((text) => ({ text, kcal: statedKcal(text), words: keywords(text) }));
}

const itemWords = (i) => new Set(keywords(`${i.name} ${i.portion}`));
const covers = (item, part) => {
  const w = itemWords(item);
  return part.words.some((x) => w.has(x));
};

// Which described foods have no matching line item.
export function missingParts(parts, items) {
  return parts.filter((p) => !items.some((i) => covers(i, p)));
}

// Use a calorie number the person typed for an item exactly, scaling macros to match.
export function applyStatedKcal(result, parts) {
  for (const p of parts) {
    if (!p.kcal) continue;
    const item = result.items.find((i) => covers(i, p));
    if (!item) continue;
    item.stated = true;
    if (item.kcal === p.kcal) continue;
    const scale = item.kcal > 0 ? p.kcal / item.kcal : 0;
    if (scale) {
      item.protein_g = Math.round(item.protein_g * scale);
      item.carbs_g = Math.round(item.carbs_g * scale);
      item.fat_g = Math.round(item.fat_g * scale);
    }
    item.kcal = p.kcal;
  }
  return fixRange(result);
}

// Add line items for foods the first answer skipped, widening the range to match.
export function mergeItems(result, extras) {
  for (const e of extras) {
    if (!e?.items?.length) continue;
    result.items.push(...e.items);
    result.kcal_low += e.kcal_low;
    result.kcal_high += e.kcal_high;
  }
  return fixRange(result);
}

function fixRange(result) {
  const total = result.items.reduce((s, i) => s + i.kcal, 0);
  if (result.kcal_low > total) result.kcal_low = Math.round(total * 0.8);
  if (result.kcal_high < total) result.kcal_high = Math.round(total * 1.25);
  if (result.items.length) result.meal_name = result.meal_name || result.items[0].name;
  return result;
}

// ---------- personal food memory ----------

// Order-free key for a food name: "Scrambled eggs" and "eggs, scrambled" match.
export function memoryKey(name) {
  return [...new Set(keywords(name))].sort().join(" ");
}

// Past corrections worth showing the AI for this description, best first.
export function relevantMemories(memories, description, limit = 8) {
  const words = new Set(keywords(description));
  if (!words.size) return [];
  return memories
    .map((m) => {
      const k = m.key.split(" ").filter(Boolean);
      const hits = k.filter((w) => words.has(w)).length;
      return { m, score: hits ? hits / k.length + hits * 0.1 + Math.min(m.uses, 5) * 0.01 : 0 };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.m);
}

// When the AI names a food the person has corrected before, use their numbers.
// Items whose calories the person typed in this request are left alone.
export function applyMemories(result, memories, parts = []) {
  const byKey = new Map(memories.map((m) => [m.key, m]));
  const used = [];
  for (const item of result.items) {
    const m = byKey.get(memoryKey(item.name));
    if (!m) continue;
    if (parts.some((p) => p.kcal && p.words.some((w) => m.key.split(" ").includes(w)))) continue;
    Object.assign(item, {
      kcal: Math.round(m.kcal), protein_g: Math.round(m.protein), carbs_g: Math.round(m.carbs), fat_g: Math.round(m.fat),
      portion: m.portion || item.portion, memory: true,
    });
    used.push(m);
  }
  if (used.length) fixRange(result);
  return used;
}
