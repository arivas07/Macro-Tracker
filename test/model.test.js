import { test } from "node:test";
import assert from "node:assert/strict";
import { bmr, walkMets, dayExpenditure, buildModel, addDays, trendSeries, medalFor, dayHours, weekRecap, weekStartOf, goalPlan } from "../public/js/model.js";

const profile = { sex: "male", birth_year: 2001, height_cm: 180, start_weight_kg: 80, goal_weight_kg: 76, goal_rate_kg_week: -0.4, step_overlap: 1 };

test("Mifflin BMR", () => {
  assert.equal(Math.round(bmr(profile, 80, "2026-12-17")), 1805);
});

test("incline walk METs are sane", () => {
  const m = walkMets(4.8, 12);
  assert.ok(m > 6 && m < 9, String(m));
});

test("step overlap is removed for walking workouts", () => {
  const acts = [{ kind: "incline_walk", minutes: 30, speed: 4.8, incline: 12 }];
  const withOverlap = dayExpenditure(profile, 80, "2026-12-17", 10000, acts);
  const noOverlap = dayExpenditure({ ...profile, step_overlap: 0 }, 80, "2026-12-17", 10000, acts);
  assert.ok(withOverlap.walking < noOverlap.walking);
});

test("trend smooths noise", () => {
  const w = [{ day: "2026-01-01", kg: 80 }, { day: "2026-01-02", kg: 81.5 }, { day: "2026-01-03", kg: 79.8 }];
  const t = trendSeries(w);
  assert.equal(t.length, 3);
  assert.ok(t[2].trend > 79.8 && t[2].trend < 81.5);
});

test("calibration moves maintenance toward what the scale shows", () => {
  // True burn 2900/day, eats 2300 -> loses ~0.078 kg/day. Formula will say less than 2900.
  const start = "2026-11-01";
  const foods = [], weights = [], steps = [], activities = [];
  let kg = 80;
  for (let i = 0; i < 35; i++) {
    const d = addDays(start, i);
    foods.push({ day: d, kcal: 2300, protein: 160, carbs: 250, fat: 70, n: 3 });
    steps.push({ day: d, steps: 9000 });
    if (i % 2 === 0) weights.push({ day: d, kg: kg + (i % 4 === 0 ? 0.3 : -0.3) });
    kg -= 600 / 7700;
  }
  const end = addDays(start, 34);
  const m = buildModel(profile, { foods, weights, steps, activities, flags: [] }, start, end);
  const c = m.calibration;
  assert.ok(c.confidence > 0.9, JSON.stringify(c));
  assert.ok(c.factor > 1, "should raise maintenance: " + c.factor);
  assert.ok(m.prediction.perWeekKg < 0);
  const lastDay = m.days[m.days.length - 1];
  assert.ok(lastDay.expenditure > lastDay.formula);
});

test("day medals: gold deficit, silver 0-300 surplus, bronze over 300", () => {
  assert.equal(medalFor(-450), "gold");
  assert.equal(medalFor(-1), "gold");
  assert.equal(medalFor(0), "silver");
  assert.equal(medalFor(300), "silver");
  assert.equal(medalFor(300.4), "silver");
  assert.equal(medalFor(301), "bronze");
  assert.equal(medalFor(null), null);
});

test("travel days: resting burn follows the real length of the day", () => {
  const tz = [
    { day: "2026-03-01", first_offset: 540, last_offset: 540 },   // Tokyo
    { day: "2026-03-02", first_offset: 540, last_offset: -480 },  // fly to Oregon, same date
    { day: "2026-03-03", first_offset: -480, last_offset: -480 },
    { day: "2026-03-04", first_offset: -480, last_offset: -300 }, // Oregon -> New York
  ];
  assert.equal(dayHours(tz, "2026-03-01"), 24);
  assert.equal(dayHours(tz, "2026-03-02"), 41);
  assert.equal(dayHours(tz, "2026-03-03"), 24);
  assert.equal(dayHours(tz, "2026-03-04"), 21);
  assert.equal(dayHours([], "2026-03-04"), 24);
  const normal = dayExpenditure(profile, 80, "2026-03-03", 8000, [], 24);
  const long = dayExpenditure(profile, 80, "2026-03-02", 8000, [], 41);
  assert.ok(Math.abs(long.base / normal.base - 41 / 24) < 1e-9);
  assert.equal(long.walking, normal.walking);
});

test("weekly recap counts medals and compares expected vs actual weight", () => {
  const start = weekStartOf("2026-03-04"); // Wednesday -> Sunday Mar 1
  assert.equal(start, "2026-03-01");
  const hist = { foods: [], activities: [], steps: [], weights: [], flags: [] };
  for (let i = -7; i < 7; i++) {
    const day = addDays(start, i);
    hist.foods.push({ day, kcal: i === 2 ? 4200 : 2000, protein: 150, carbs: 200, fat: 60, n: 3 });
    hist.weights.push({ day, kg: 80 - (i + 7) * 0.05 });
    if (i >= 0 && i % 2 === 0) hist.activities.push({ day, kind: "weights", minutes: 60, intensity: "moderate" });
  }
  const m = buildModel(profile, hist, addDays(start, -7), addDays(start, 6));
  const r = weekRecap(m.days, start);
  assert.equal(r.loggedDays, 7);
  assert.equal(r.medals.gold + r.medals.silver + r.medals.bronze, 7);
  assert.equal(r.medals.bronze, 1);
  assert.equal(r.workouts, 4);
  assert.equal(r.workoutMinutes, 240);
  assert.ok(r.trendKg < 0);
  assert.ok(Math.abs(r.expectedKg - (r.totalBalance / 7700)) < 1e-9);
});

test("goal plan: days to goal at 500, 800 and 1000 kcal a day", () => {
  const g = goalPlan(80, 75, "2026-01-01"); // 5 kg = 38,500 kcal
  assert.equal(g.direction, "lose");
  assert.deepEqual(g.plans.map((p) => p.days), [77, 49, 39]);
  assert.equal(g.plans[0].day, "2026-03-19");
  assert.equal(goalPlan(70, 72, "2026-01-01").direction, "gain");
  assert.equal(goalPlan(75.05, 75, "2026-01-01").direction, "reached");
  assert.equal(goalPlan(null, 75, "2026-01-01"), null);
});
