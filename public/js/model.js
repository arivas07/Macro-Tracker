// MacTrack energy model. Pure functions, no DOM, so they run in tests too.
//
// Expenditure for a day = resting burn (BMR x 1.2, which covers digestion and
// light daily movement) + steps beyond a sedentary baseline + logged workouts
// (net METs above rest). That formula is then calibrated against your actual
// weight trend: if you lose slower than the math says, your maintenance is
// scaled down, and vice versa.

export const KCAL_PER_KG = 7700;
const BASE_STEPS = 2500; // steps already covered by the 1.2 multiplier

export const ACTIVITIES = {
  weights: { label: "Weights", mets: { light: 3.5, moderate: 5, hard: 6 }, cadence: 0 },
  incline_walk: { label: "Incline walk", mets: null, cadence: 110 },
  stairmaster: { label: "Stairmaster", mets: { light: 7, moderate: 9, hard: 11 }, cadence: 80 },
  tennis_match: { label: "Tennis match", mets: { light: 6, moderate: 7.3, hard: 8 }, cadence: 50 },
  tennis_training: { label: "Tennis training", mets: { light: 5, moderate: 6.5, hard: 7.5 }, cadence: 45 },
  run: { label: "Run", mets: { light: 8, moderate: 10, hard: 12 }, cadence: 160 },
  bike: { label: "Bike", mets: { light: 5, moderate: 7, hard: 10 }, cadence: 0 },
  swim: { label: "Swim", mets: { light: 6, moderate: 8, hard: 10 }, cadence: 0 },
  hike: { label: "Hike", mets: { light: 5, moderate: 6, hard: 7.5 }, cadence: 100 },
  sport: { label: "Other sport", mets: { light: 5, moderate: 7, hard: 9 }, cadence: 60 },
  other: { label: "Other", mets: { light: 3.5, moderate: 5, hard: 7 }, cadence: 0 },
};

export function ageOn(birthYear, dayStr) {
  if (!birthYear) return 30;
  return Number(dayStr.slice(0, 4)) - birthYear;
}

// Mifflin-St Jeor, or Katch-McArdle when body fat is known.
export function bmr(profile, kg, dayStr) {
  if (!kg || !profile?.height_cm) return null;
  if (profile.body_fat_pct) return 370 + 21.6 * kg * (1 - profile.body_fat_pct / 100);
  const s = profile.sex === "female" ? -161 : 5;
  return 10 * kg + 6.25 * profile.height_cm - 5 * ageOn(profile.birth_year, dayStr) + s;
}

// ACSM walking equation -> METs. speed km/h, incline %.
export function walkMets(speedKmh = 4.8, inclinePct = 12) {
  const mPerMin = (speedKmh * 1000) / 60;
  const vo2 = 3.5 + 0.1 * mPerMin + 1.8 * mPerMin * (inclinePct / 100);
  return vo2 / 3.5;
}

export function activityMets(a) {
  const def = ACTIVITIES[a.kind] || ACTIVITIES.other;
  if (a.kind === "incline_walk") return walkMets(a.speed || 4.8, a.incline ?? 12);
  return def.mets[a.intensity] ?? def.mets.moderate;
}

// Net calories above resting for one activity.
export function activityKcal(a, kg) {
  if (a.kcal_override != null) return a.kcal_override;
  return Math.max(0, activityMets(a) - 1) * kg * (a.minutes / 60);
}

export function overlapSteps(a) {
  const def = ACTIVITIES[a.kind] || ACTIVITIES.other;
  return def.cadence * a.minutes;
}

export function stepKcal(steps, kg) {
  return Math.max(0, steps - BASE_STEPS) * kg * 0.00055;
}

// Formula expenditure for one day, with its parts.
// `hours` is the real length of the day: 24 normally, more or less on a day
// you crossed time zones (resting burn scales with it; steps and workouts don't).
export function dayExpenditure(profile, kg, dayStr, steps, activities, hours = 24) {
  const rest = bmr(profile, kg, dayStr);
  if (rest == null) return null;
  const base = rest * 1.2 * (hours / 24);
  let workout = 0;
  let overlap = 0;
  for (const a of activities || []) {
    workout += activityKcal(a, kg);
    if (a.kcal_override == null) overlap += overlapSteps(a);
  }
  const effectiveSteps = profile.step_overlap ? Math.max(0, (steps || 0) - overlap) : steps || 0;
  const walking = stepKcal(effectiveSteps, kg);
  return { base, walking, workout, total: base + walking + workout, hours };
}

// Real length of a calendar day from the UTC offsets seen on it (minutes).
// Flying Tokyo -> Oregon on one date makes it ~41 h; Oregon -> New York ~21 h.
export function dayHours(tzRows, dayStr) {
  if (!tzRows?.length) return 24;
  const by = tzRows.byDay || (tzRows.byDay = Object.fromEntries(tzRows.map((r) => [r.day, r])));
  const today = by[dayStr];
  if (!today) return 24;
  const prev = by[addDays(dayStr, -1)];
  const start = prev ? prev.last_offset : today.first_offset;
  const h = 24 + (start - today.last_offset) / 60;
  return Math.min(48, Math.max(12, h));
}

// ---------- dates ----------
export function addDays(dayStr, n) {
  const d = new Date(dayStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(a, b) {
  return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
}

// ---------- weight trend ----------
// Daily exponentially smoothed weight. Gaps are filled by straight lines
// between weigh-ins so a missed week does not jerk the trend.
export function trendSeries(weights, endDay, alpha = 0.1) {
  const pts = [...weights].sort((a, b) => (a.day < b.day ? -1 : 1));
  if (!pts.length) return [];
  const out = [];
  let trend = pts[0].kg;
  let j = 0;
  const last = endDay && endDay > pts[pts.length - 1].day ? endDay : pts[pts.length - 1].day;
  for (let d = pts[0].day; d <= last; d = addDays(d, 1)) {
    while (j < pts.length - 1 && pts[j + 1].day <= d) j++;
    let est;
    let measured = null;
    if (pts[j].day === d) {
      est = pts[j].kg;
      measured = pts[j].kg;
    } else if (j < pts.length - 1) {
      const span = daysBetween(pts[j].day, pts[j + 1].day);
      const t = daysBetween(pts[j].day, d) / span;
      est = pts[j].kg + (pts[j + 1].kg - pts[j].kg) * t;
    } else {
      est = null; // after the last weigh-in: hold the trend
    }
    if (est != null) trend = trend + alpha * (est - trend);
    out.push({ day: d, trend, measured });
  }
  return out;
}

// ---------- full model ----------
// history: { foods:[{day,kcal,protein,carbs,fat,n}], activities:[...], steps:[{day,steps}],
//            weights:[{day,kg}], flags:[{day,untracked}] }
export function buildModel(profile, history, fromDay, toDay, { openDay = null } = {}) {
  const foodBy = Object.fromEntries(history.foods.map((f) => [f.day, f]));
  const stepsBy = Object.fromEntries(history.steps.map((s) => [s.day, s.steps]));
  const untracked = new Set(history.flags.filter((f) => f.untracked).map((f) => f.day));
  const actsBy = {};
  for (const a of history.activities) (actsBy[a.day] ||= []).push(a);

  const trend = trendSeries(history.weights, toDay);
  const trendBy = Object.fromEntries(trend.map((t) => [t.day, t.trend]));
  const measuredBy = Object.fromEntries(history.weights.map((w) => [w.day, w.kg]));
  const fallbackKg = history.weights.length ? history.weights[history.weights.length - 1].kg : profile.start_weight_kg;

  const days = [];
  let lastKg = profile.start_weight_kg || fallbackKg;
  for (let d = fromDay; d <= toDay; d = addDays(d, 1)) {
    if (trendBy[d] != null) lastKg = trendBy[d];
    const kg = lastKg;
    const hours = dayHours(history.tz, d);
    const exp = kg ? dayExpenditure(profile, kg, d, stepsBy[d] || 0, actsBy[d], hours) : null;
    const food = foodBy[d];
    // The day in progress is never "complete", so it stays out of averages.
    const tracked = Boolean(food && food.n > 0) && !untracked.has(d) && d !== openDay;
    days.push({
      day: d,
      kg,
      trend: trendBy[d] ?? null,
      measured: measuredBy[d] ?? null,
      steps: stepsBy[d] ?? null,
      intake: food ? food.kcal : null,
      protein: food?.protein ?? null,
      carbs: food?.carbs ?? null,
      fat: food?.fat ?? null,
      tracked,
      hours,
      workouts: (actsBy[d] || []).length,
      workoutMinutes: (actsBy[d] || []).reduce((t, a) => t + (Number(a.minutes) || 0), 0),
      formula: exp ? exp.total : null,
      parts: exp,
    });
  }

  const calibration = calibrate(days);
  for (const d of days) {
    d.expenditure = d.formula != null ? d.formula * calibration.factor : null;
    d.balance = d.tracked && d.expenditure != null ? d.intake - d.expenditure : null;
  }
  return { days, trend, calibration, prediction: predict(days, profile, calibration) };
}

// Compare the weight change the formula predicts with the trend you actually
// measured, over the most recent window (up to 28 days).
export function calibrate(days) {
  const withTrend = days.filter((d) => d.trend != null);
  const none = { factor: 1, observed: null, formulaAvg: null, confidence: 0, windowDays: 0, trackedDays: 0, reason: "Log weight and food for 2+ weeks to calibrate." };
  if (withTrend.length < 2) return none;
  const end = withTrend[withTrend.length - 1];
  const startIdx = Math.max(0, withTrend.length - 29);
  const start = withTrend[startIdx];
  const span = daysBetween(start.day, end.day);
  const windowDays = days.filter((d) => d.day > start.day && d.day <= end.day);
  const tracked = windowDays.filter((d) => d.tracked && d.formula != null);
  if (span < 10 || tracked.length < 7) {
    return { ...none, windowDays: span, trackedDays: tracked.length };
  }
  const avgIntake = tracked.reduce((s, d) => s + d.intake, 0) / tracked.length;
  const formulaDays = windowDays.filter((d) => d.formula != null);
  const formulaAvg = formulaDays.reduce((s, d) => s + d.formula, 0) / formulaDays.length;
  // Fit a straight line through the actual weigh-ins in the window. The
  // smoothed trend lags real change, which would bias the calibration.
  const pts = days.filter((d) => d.day >= start.day && d.day <= end.day && d.measured != null);
  if (pts.length < 4) return { ...none, windowDays: span, trackedDays: tracked.length };
  const xs = pts.map((d) => daysBetween(start.day, d.day));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = pts.reduce((a, d) => a + d.measured, 0) / pts.length;
  let sxy = 0, sxx = 0;
  pts.forEach((d, i) => { sxy += (xs[i] - mx) * (d.measured - my); sxx += (xs[i] - mx) ** 2; });
  if (sxx === 0) return { ...none, windowDays: span, trackedDays: tracked.length };
  const deltaKg = (sxy / sxx) * span;
  const observed = avgIntake - (deltaKg * KCAL_PER_KG) / span;
  const ratio = Math.min(1.2, Math.max(0.8, observed / formulaAvg));
  const confidence = Math.min(1, tracked.length / 21) * Math.min(1, span / 21);
  const factor = 1 + confidence * (ratio - 1);
  const predictedDelta = ((avgIntake - formulaAvg) * span) / KCAL_PER_KG;
  return {
    factor,
    observed,
    formulaAvg,
    avgIntake,
    confidence,
    windowDays: span,
    trackedDays: tracked.length,
    actualDeltaKg: deltaKg,
    predictedDeltaKg: predictedDelta,
    reason: null,
  };
}

// Project the trend forward from your recent average balance.
export function predict(days, profile, calibration) {
  const recent = days.filter((d) => d.balance != null).slice(-14);
  const lastTrend = [...days].reverse().find((d) => d.trend != null);
  if (!lastTrend || recent.length < 3) return null;
  const avgBalance = recent.reduce((s, d) => s + d.balance, 0) / recent.length;
  const perDay = avgBalance / KCAL_PER_KG;
  const points = [7, 14, 30, 60, 90].map((n) => ({ days: n, day: addDays(lastTrend.day, n), kg: lastTrend.trend + perDay * n }));
  let goalDay = null;
  if (profile.goal_weight_kg) {
    const gap = profile.goal_weight_kg - lastTrend.trend;
    if (Math.abs(gap) < 0.2) goalDay = "reached";
    else if (perDay !== 0 && Math.sign(gap) === Math.sign(perDay)) {
      const n = Math.round(gap / perDay);
      if (n <= 730) goalDay = addDays(lastTrend.day, n);
    }
  }
  return { from: lastTrend.day, fromKg: lastTrend.trend, avgBalance, perWeekKg: perDay * 7, points, goalDay, basedOn: recent.length, calibrated: calibration.confidence > 0 };
}

// Calorie target for a day: calibrated expenditure plus the goal rate.
export function targetFor(expenditure, profile) {
  if (expenditure == null) return null;
  return expenditure + ((profile.goal_rate_kg_week || 0) * KCAL_PER_KG) / 7;
}

// ---------- units ----------
export const KG_PER_LB = 0.45359237;
export function fmtWeight(kg, units, digits = 1) {
  if (kg == null) return "–";
  return units === "metric" ? `${kg.toFixed(digits)} kg` : `${(kg / KG_PER_LB).toFixed(digits)} lb`;
}
export function toKg(value, units) {
  return units === "metric" ? value : value * KG_PER_LB;
}
export function fromKg(kg, units) {
  return units === "metric" ? kg : kg / KG_PER_LB;
}

// Day medal from net calories (eaten minus burned).
// Gold: deficit. Silver: surplus of 0-300 kcal. Bronze: surplus over 300.
export function medalFor(net) {
  if (net == null || !Number.isFinite(net)) return null;
  const n = Math.round(net);
  if (n < 0) return "gold";
  return n <= 300 ? "silver" : "bronze";
}

// ---------- weekly recap ----------
export function weekStartOf(dayStr) {
  const dow = new Date(dayStr + "T12:00:00Z").getUTCDay(); // Sunday-start weeks
  return addDays(dayStr, -dow);
}

// Summary of one Sunday-Saturday week from buildModel's day rows.
export function weekRecap(days, start) {
  const end = addDays(start, 6);
  const by = Object.fromEntries(days.map((d) => [d.day, d]));
  const week = [];
  for (let i = 0; i < 7; i++) if (by[addDays(start, i)]) week.push(by[addDays(start, i)]);
  const tracked = week.filter((d) => d.balance != null);
  const avg = (arr, f) => (arr.length ? arr.reduce((t, d) => t + f(d), 0) / arr.length : null);
  const medals = { gold: 0, silver: 0, bronze: 0 };
  for (const d of tracked) medals[medalFor(d.balance)]++;
  const totalBalance = tracked.reduce((t, d) => t + d.balance, 0);
  // Weight: trend at the end of the week vs the end of the week before.
  const before = by[addDays(start, -1)]?.trend ?? week.find((d) => d.trend != null)?.trend ?? null;
  const after = [...week].reverse().find((d) => d.trend != null)?.trend ?? null;
  const stepDays = week.filter((d) => d.steps != null);
  return {
    start, end,
    loggedDays: tracked.length,
    medals,
    avgIntake: avg(tracked, (d) => d.intake),
    avgBurn: avg(tracked, (d) => d.expenditure),
    avgBalance: avg(tracked, (d) => d.balance),
    totalBalance,
    // Untracked days are assumed to average like tracked ones.
    expectedKg: tracked.length ? (totalBalance / tracked.length) * 7 / KCAL_PER_KG : null,
    trendKg: before != null && after != null ? after - before : null,
    avgProtein: avg(tracked, (d) => d.protein || 0),
    workouts: week.reduce((t, d) => t + (d.workouts || 0), 0),
    workoutMinutes: week.reduce((t, d) => t + (d.workoutMinutes || 0), 0),
    avgSteps: avg(stepDays, (d) => d.steps),
    travelDays: week.filter((d) => d.hours && Math.abs(d.hours - 24) >= 1).length,
  };
}

// ---------- distance to goal ----------
// Days to reach the goal at a steady daily deficit (or surplus when gaining).
export function goalPlan(currentKg, goalKg, fromDay, rates = [500, 800, 1000]) {
  if (currentKg == null || goalKg == null) return null;
  const diffKg = currentKg - goalKg; // positive: weight to lose
  const done = Math.abs(diffKg) < 0.1;
  return {
    diffKg,
    direction: done ? "reached" : diffKg > 0 ? "lose" : "gain",
    plans: rates.map((kcal) => {
      const days = done ? 0 : Math.ceil((Math.abs(diffKg) * KCAL_PER_KG) / kcal);
      return { kcal, days, day: addDays(fromDay, days) };
    }),
  };
}
