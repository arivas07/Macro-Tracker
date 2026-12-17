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
