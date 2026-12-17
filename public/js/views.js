import { api, auth } from "./api.js";
import { addSnap, listSnaps, deleteSnap, retrySnap } from "./snaps.js";
import { detectPlace, cachedPlace, placeMode, setPlaceOverride } from "./place.js";
import {
  ACTIVITIES, activityKcal, addDays, medalFor, weekRecap, weekStartOf, goalPlan, buildModel, daysBetween, fmtWeight, fromKg, toKg, targetFor, KG_PER_LB, KCAL_PER_KG,
} from "./model.js";
import { renderChart, shortDate } from "./charts.js";

// ---------- shared state & helpers ----------
export const state = {
  me: null,
  day: localDay(),
  historyCache: null,
  estimate: null, // in-progress AI estimate on the Food tab
  foodMode: "photo",
  trendRange: 30,
};

export function localDay(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const view = () => document.getElementById("view");
export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const k = (n) => (n == null || Number.isNaN(n) ? "–" : Math.round(n).toLocaleString());
const signed = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + Math.abs(Math.round(n)).toLocaleString();

export function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 2600);
}

function units() {
  return state.me?.profile?.units || "imperial";
}
function wUnit() {
  return units() === "metric" ? "kg" : "lb";
}
function dayLabel(d) {
  const t = localDay();
  if (d === t) return "Today";
  if (d === addDays(t, -1)) return "Yesterday";
  if (d === addDays(t, 1)) return "Tomorrow";
  const dt = new Date(d + "T12:00:00");
  return dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}
function profileReady(p) {
  return p && p.height_cm && p.start_weight_kg && p.birth_year;
}
function invalidate() {
  state.historyCache = null;
}

async function loadMe() {
  state.me = await api("GET", "/api/me");
  return state.me;
}

// History for the model: up to 150 days back, cached until a write.
async function loadHistory() {
  const to = addDays(localDay(), 1);
  const from = addDays(to, -150);
  if (state.historyCache && state.historyCache.to === to) return state.historyCache;
  const data = await api("GET", `/api/history?from=${from}&to=${to}`);
  state.historyCache = { from, to, data };
  return state.historyCache;
}

function modelFor(hist, toDay) {
  const p = state.me.profile;
  const firstData = [...hist.data.foods, ...hist.data.weights, ...hist.data.steps].map((r) => r.day).sort()[0];
  const from = firstData && firstData > hist.from ? firstData : addDays(toDay, -60);
  return buildModel(p, hist.data, from < toDay ? from : addDays(toDay, -1), toDay, { openDay: localDay() });
}

function macroTargets(kcalTarget, kg) {
  const protein = Math.round(kg * 1.8);
  const fat = Math.round((kcalTarget * 0.27) / 9);
  const carbs = Math.max(0, Math.round((kcalTarget - protein * 4 - fat * 9) / 4));
  return { protein, carbs, fat };
}

// ---------- login ----------
export function renderLogin() {
  document.getElementById("tabs").hidden = true;
  let mode = "login";
  const draw = () => {
    view().innerHTML = `
      <div class="auth">
        <div class="brand"><img src="/icons/icon.svg" alt=""><h1>MacTrack</h1><p class="muted">Calories in, calories out, wherever you are.</p></div>
        <div class="card">
          <div class="seg"><button data-m="login" class="${mode === "login" ? "on" : ""}">Log in</button><button data-m="signup" class="${mode === "signup" ? "on" : ""}">Create account</button></div>
          <form id="auth">
            <label>Username<input name="username" autocomplete="username" autocapitalize="none" required></label>
            <label>Password<input name="password" type="password" autocomplete="${mode === "login" ? "current-password" : "new-password"}" minlength="${mode === "signup" ? 8 : 1}" required></label>
            <button class="btn block" type="submit">${mode === "login" ? "Log in" : "Create account"}</button>
          </form>
          ${mode === "signup" ? `<p class="tiny" style="margin-top:10px">The first account becomes the owner. After that, sign-ups close.</p>` : ""}
        </div>
      </div>`;
    view().querySelectorAll(".seg button").forEach((b) => (b.onclick = () => { mode = b.dataset.m; draw(); }));
    view().querySelector("#auth").onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const btn = e.target.querySelector("button");
      btn.disabled = true;
      try {
        const res = await api("POST", mode === "login" ? "/api/login" : "/api/signup", { username: f.get("username"), password: f.get("password") });
        auth.token = res.token;
        await loadMe();
        location.hash = profileReady(state.me.profile) ? "#/" : "#/me";
      } catch (err) {
        toast(err.message);
        btn.disabled = false;
      }
    };
  };
  draw();
}

// ---------- Today ----------
export async function renderToday() {
  const d = state.day;
  view().innerHTML = `<p class="muted"><span class="spinner"></span></p>`;
  const p = state.me.profile;
  if (!profileReady(p)) {
    view().innerHTML = `<h1>Welcome</h1><div class="card"><p>First, add your height, weight and age so MacTrack can estimate what you burn.</p><a class="btn block" href="#/me">Set up my profile</a></div>`;
    return;
  }
  let dayData, hist;
  try {
    [dayData, hist] = await Promise.all([api("GET", `/api/day?date=${d}`), loadHistory()]);
  } catch (err) {
    if (err.status === 0) return renderTodayOffline();
    throw err;
  }
  const snaps = (await listSnaps().catch(() => [])).filter((x) => x.day === d);
  const latest = d > localDay() ? d : localDay();
  const model = modelFor(hist, latest);
  const row = model.days.find((r) => r.day === d) || model.days[model.days.length - 1];
  const kg = row?.kg || p.start_weight_kg;

  const eaten = dayData.foods.reduce((s, f) => s + f.kcal, 0);
  const macros = dayData.foods.reduce((s, f) => ({ protein: s.protein + f.protein, carbs: s.carbs + f.carbs, fat: s.fat + f.fat }), { protein: 0, carbs: 0, fat: 0 });
  // Use today's live logs for the burn so new entries show up immediately.
  const stepsN = dayData.steps?.steps || 0;
  const factor = model.calibration.factor;
  const liveParts = buildModel(
    { ...p, start_weight_kg: kg },
    { foods: [], activities: dayData.activities, steps: dayData.steps ? [{ day: d, steps: stepsN }] : [], weights: [], flags: [], tz: hist.data.tz },
    d, d
  ).days[0]?.parts;
  const burn = liveParts ? liveParts.total * factor : null;
  const net = burn != null ? eaten - burn : null;
  const target = targetFor(burn, p);
  const left = target != null ? target - eaten : null;
  const mt = macroTargets(target || 2000, kg);
  const isToday = d === localDay();

  view().innerHTML = `
    <div class="datebar">
      <button class="icon-btn" id="prev" aria-label="Previous day">‹</button>
      <h1>${dayLabel(d)}</h1>
      <button class="icon-btn" id="next" aria-label="Next day" ${d >= localDay() ? "disabled" : ""}>›</button>
    </div>
    ${weekStrip(model, d)}
    ${recapBanner(model, d)}

    <div class="card hero">
      ${eaten === 0 ? `<div class="big">${k(burn)}</div><div class="label">kcal estimated burn${isToday ? " today" : ""}</div>` : `
      <div class="big ${net < 0 ? "deficit" : "surplus"} num">${signed(net)}</div>
      <div class="label">kcal ${net < 0 ? "deficit" : "surplus"}${isToday ? " so far" : ""}</div>`}
      <div class="eq num">
        <div class="cell"><div class="v">${k(eaten)}</div><div class="k">eaten</div></div>
        <div class="op">−</div>
        <div class="cell"><div class="v">${k(burn)}</div><div class="k">burned</div></div>
        <div class="op">=</div>
        <div class="cell"><div class="v">${eaten ? signed(net) : "–"}</div><div class="k">net</div></div>
      </div>
      ${target != null ? `
        <div class="meter"><span style="width:${Math.min(100, (eaten / target) * 100).toFixed(1)}%"></span></div>
        <div class="small muted">Target ${k(target)} kcal${p.goal_rate_kg_week ? ` (${goalWords(p)})` : " (maintain)"} · <b>${left >= 0 ? `${k(left)} left` : `${k(-left)} over`}</b></div>` : ""}
    </div>

    ${goalCard(model, p)}

    <div class="card">
      <div class="macros">
        ${macroCell("Protein", macros.protein, mt.protein, "var(--protein)")}
        ${macroCell("Carbs", macros.carbs, mt.carbs, "var(--carbs)")}
        ${macroCell("Fat", macros.fat, mt.fat, "var(--fat)")}
      </div>
    </div>

    <div class="card">
      <div class="row spread"><h2>Food</h2>${foodButtons()}</div>
      <ul class="list">
        ${snaps.map(snapRow).join("")}
        ${dayData.foods.length ? dayData.foods.map(foodRow).join("") : snaps.length ? "" : `<li class="empty">Nothing logged yet. Tap Snap, take a photo, and you're done.</li>`}
      </ul>
    </div>

    <div class="card">
      <div class="row spread"><h2>Activity</h2><a class="btn small" href="#/workout">＋ Add</a></div>
      <ul class="list">
        ${dayData.activities.map((a) => `
          <li>
            <div class="grow"><div class="name">${esc(ACTIVITIES[a.kind]?.label || a.kind)}</div>
            <div class="sub">${a.minutes} min${a.kind === "incline_walk" ? walkWords(a) : ` · ${a.intensity}`}${a.kcal_override != null ? " · from watch" : ""}${a.note ? ` · ${esc(a.note)}` : ""}</div></div>
            <div class="kc num">${k(activityKcal(a, kg) * factor)}</div>
            <button class="icon-btn" data-del-act="${a.id}" aria-label="Delete">✕</button>
          </li>`).join("") || `<li class="empty">No workouts logged.</li>`}
      </ul>
      <form class="inline-form" id="stepsForm" style="margin-top:10px">
        <input name="steps" type="number" inputmode="numeric" min="0" max="150000" placeholder="Steps" value="${dayData.steps ? dayData.steps.steps : ""}">
        <button class="btn ghost" type="submit">Save steps</button>
      </form>
      <p class="tiny" style="margin-top:6px">${dayData.steps ? (dayData.steps.source === "health" ? "Synced from Apple Health." : "Entered by hand.") : "Add steps by hand, or set up Health sync under Me."}</p>
    </div>

    ${liveParts ? `
    <div class="card">
      <h2>Where the burn comes from</h2>
      <ul class="list small">
        <li><div class="grow">Resting + daily life${Math.abs(liveParts.hours - 24) >= 1 ? ` <span class="pill">✈︎ ${Math.round(liveParts.hours)}-hour day</span>` : ""}</div><div class="num">${k(liveParts.base * factor)}</div></li>
        <li><div class="grow">Steps${stepsN ? ` (${stepsN.toLocaleString()})` : ""}</div><div class="num">${k(liveParts.walking * factor)}</div></li>
        <li><div class="grow">Workouts</div><div class="num">${k(liveParts.workout * factor)}</div></li>
      </ul>
      ${Math.abs(liveParts.hours - 24) >= 1 ? `<p class="tiny" style="margin-top:8px">You changed time zones, so this date lasted about ${Math.round(liveParts.hours)} hours for you. Resting burn is scaled to match; steps and workouts count as logged.</p>` : ""}
      <p class="tiny" style="margin-top:8px">${model.calibration.confidence > 0
        ? (Math.abs(factor - 1) < 0.015 ? "Checked against your weight trend: the formula matches you well." : `Adjusted ${factor >= 1 ? "up" : "down"} ${Math.abs((factor - 1) * 100).toFixed(0)}% to match your real weight trend.`)
        : "Not calibrated yet. Log food and weigh in for 2+ weeks and this will adjust to your body."}</p>
    </div>` : ""}

    <div class="card">
      <h2>Weight</h2>
      <form class="inline-form" id="weightForm">
        <input name="w" type="number" inputmode="decimal" step="0.1" placeholder="Weight (${wUnit()})" value="${dayData.weight ? fromKg(dayData.weight.kg, units()).toFixed(1) : ""}">
        <button class="btn ghost" type="submit">Save</button>
      </form>
      <p class="tiny" style="margin-top:6px">Weigh in the morning, same scale if you can. Daily noise is fine; the trend smooths it.</p>
      <label class="row" style="margin-top:10px;color:var(--text-2)"><input type="checkbox" id="untracked" style="width:auto" ${dayData.untracked ? "checked" : ""}> I didn't log everything this day (leave it out of the maintenance math)</label>
    </div>`;

  wireWeekStrip();
  wireFoodButtons(d);
  wireSnapRows();
  wireRecapBanner();
  const go = (n) => { state.day = addDays(d, n); renderToday(); };
  view().querySelector("#prev").onclick = () => go(-1);
  view().querySelector("#next").onclick = () => go(1);
  view().querySelectorAll("[data-del-food]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this food?")) return;
    await api("DELETE", `/api/foods/${b.dataset.delFood}`);
    invalidate();
    renderToday();
  }));
  view().querySelectorAll("[data-del-act]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this activity?")) return;
    await api("DELETE", `/api/activities/${b.dataset.delAct}`);
    invalidate();
    renderToday();
  }));
  view().querySelectorAll("form[data-edit-food]").forEach((f) => (f.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(f);
    const orig = dayData.foods.find((x) => String(x.id) === f.dataset.editFood);
    await api("PUT", `/api/foods/${orig.id}`, { ...orig, name: fd.get("name"), kcal: fd.get("kcal"), protein: fd.get("protein"), carbs: fd.get("carbs"), fat: fd.get("fat") });
    invalidate();
    toast("Updated");
    renderToday();
  }));
  view().querySelector("#stepsForm").onsubmit = async (e) => {
    e.preventDefault();
    const v = new FormData(e.target).get("steps");
    if (v === "") return;
    const r = await api("PUT", "/api/steps", { day: d, steps: Number(v) }, { queue: true });
    invalidate();
    toast(r?.queued ? "Saved offline" : "Steps saved");
    if (!r?.queued) renderToday();
  };
  view().querySelector("#weightForm").onsubmit = async (e) => {
    e.preventDefault();
    const v = Number(new FormData(e.target).get("w"));
    if (!v) return;
    const r = await api("PUT", "/api/weights", { day: d, kg: toKg(v, units()) }, { queue: true });
    invalidate();
    toast(r?.queued ? "Saved offline" : "Weight saved");
    if (!r?.queued) renderToday();
  };
  view().querySelector("#untracked").onchange = async (e) => {
    await api("PUT", "/api/day-flag", { day: d, untracked: e.target.checked });
    invalidate();
    toast(e.target.checked ? "Left out of the maintenance math" : "Counted again");
  };
}

// ---------- week strip: a medal per logged day ----------
// Gold: deficit. Silver: surplus of 0-300 kcal. Bronze: surplus over 300.
const MEDAL_WORDS = { gold: "deficit", silver: "surplus up to 300", bronze: "surplus over 300" };
const STAR_PATH = "M12 2.6l2.83 5.73 6.32.92-4.57 4.46 1.08 6.29L12 17.03 6.34 20l1.08-6.29L2.85 9.25l6.32-.92z";

function weekStart(dayStr) {
  const dow = new Date(dayStr + "T12:00:00").getDay(); // weeks run Sunday to Saturday
  return addDays(dayStr, -dow);
}

function dayMedal(row, today) {
  if (!row || !row.intake || row.expenditure == null) return null;
  if (row.day !== today && !row.tracked) return null; // flagged "didn't log everything"
  return medalFor(row.intake - row.expenditure);
}

function weekStrip(model, selected) {
  const today = localDay();
  const byDay = Object.fromEntries(model.days.map((r) => [r.day, r]));
  const first = model.days.find((r) => r.intake)?.day || today;
  const lastWeek = weekStart(today);
  let start = weekStart(first < selected ? first : selected);
  const oldest = addDays(lastWeek, -7 * 52);
  if (start < oldest) start = oldest;

  const weeks = [];
  for (let w = start; w <= lastWeek; w = addDays(w, 7)) {
    const days = [];
    let tally = { gold: 0, silver: 0, bronze: 0 };
    for (let i = 0; i < 7; i++) {
      const day = addDays(w, i);
      const medal = day <= today ? dayMedal(byDay[day], today) : null;
      if (medal && day !== today) tally[medal]++;
      days.push({ day, medal, future: day > today });
    }
    weeks.push({ start: w, days, tally });
  }
  const fmt = (dd, o) => new Date(dd + "T12:00:00").toLocaleDateString(undefined, o);
  const label = (wk) => {
    const end = addDays(wk.start, 6);
    const range = `${fmt(wk.start, { month: "short", day: "numeric" })} – ${fmt(end, fmt(wk.start, { month: "short" }) === fmt(end, { month: "short" }) ? { day: "numeric" } : { month: "short", day: "numeric" })}`;
    const t = ["gold", "silver", "bronze"].filter((m) => wk.tally[m]).map((m) => `<span class="tally ${m}">${star(m, 11)}${wk.tally[m]}</span>`).join("");
    return `<span>${wk.start === lastWeek ? "This week" : range}</span>${t}`;
  };
  return `
    <div class="weekstrip" id="weekstrip" data-weeks='${JSON.stringify(weeks.map(label))}'>
      <div class="weeks" id="weeks">
        ${weeks.map((wk) => `
          <div class="week" data-start="${wk.start}">
            ${wk.days.map((x) => `
              <button class="wd${x.day === selected ? " sel" : ""}${x.day === today ? " today" : ""}" ${x.future ? "disabled" : `data-day="${x.day}"`}
                aria-label="${fmt(x.day, { weekday: "long", month: "short", day: "numeric" })}${x.medal ? `: ${x.medal} star, ${MEDAL_WORDS[x.medal]}${x.day === today ? " so far" : ""}` : ""}">
                <span class="dow">${fmt(x.day, { weekday: "narrow" })}</span>
                ${star(x.medal, 22, x.day === today)}
                <span class="dn">${Number(x.day.slice(8))}</span>
              </button>`).join("")}
          </div>`).join("")}
      </div>
      <div class="weeklabel" id="weeklabel"></div>
    </div>`;
}

function star(medal, size, live = false) {
  if (!medal) return `<svg class="star none" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="${STAR_PATH}"/></svg>`;
  return `<svg class="star ${medal}${live ? " live" : ""}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="${STAR_PATH}" fill="url(#g-${medal})"/></svg>`;
}

function wireWeekStrip() {
  const strip = view().querySelector("#weeks");
  if (!strip) return;
  const labels = JSON.parse(view().querySelector("#weekstrip").dataset.weeks);
  const labelEl = view().querySelector("#weeklabel");
  const pages = [...strip.children];
  const sel = strip.querySelector(".wd.sel")?.closest(".week") || pages[pages.length - 1];
  const show = () => {
    const i = Math.max(0, Math.min(pages.length - 1, Math.round(strip.scrollLeft / strip.clientWidth)));
    labelEl.innerHTML = labels[i];
  };
  strip.scrollLeft = sel.offsetLeft - strip.offsetLeft;
  show();
  let raf;
  strip.addEventListener("scroll", () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(show); }, { passive: true });
  strip.querySelectorAll("[data-day]").forEach((b) => (b.onclick = () => {
    if (b.dataset.day === state.day) return;
    state.day = b.dataset.day;
    renderToday();
  }));
}

// ---------- distance to goal ----------
function goalCard(model, p) {
  if (!p.goal_weight_kg) return `<a class="card goalcard empty" href="#/me"><span class="small muted">Set a goal weight under <b>Me</b> to see how far away it is.</span></a>`;
  const today = localDay();
  const last = [...model.days].reverse().find((r) => r.trend != null);
  const nowKg = last ? last.trend : p.start_weight_kg;
  const g = goalPlan(nowKg, p.goal_weight_kg, today);
  if (!g) return "";
  const u = units();
  const w = (kgv) => (u === "metric" ? kgv : kgv / KG_PER_LB).toFixed(1);
  if (g.direction === "reached") {
    return `<div class="card goalcard"><div class="row spread"><h2 style="margin:0">Goal</h2><span class="small muted">${w(p.goal_weight_kg)} ${wUnit()}</span></div><p style="margin:8px 0 0"><b>You're at your goal.</b> Switch your pace to Maintain under Me.</p></div>`;
  }
  // Progress from the heaviest (or lightest, when gaining) point in recent history.
  const ws = model.days.filter((r) => r.trend != null).map((r) => r.trend);
  const startKg = ws.length ? (g.direction === "lose" ? Math.max(...ws, nowKg) : Math.min(...ws, nowKg)) : nowKg;
  const pct = Math.max(0, Math.min(100, (Math.abs(startKg - nowKg) / Math.abs(startKg - p.goal_weight_kg || 1)) * 100));
  const verb = g.direction === "lose" ? "deficit" : "surplus";
  const date = (d) => new Date(d + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}) });
  const pace = model.prediction?.goalDay && model.prediction.goalDay !== "reached" ? model.prediction.goalDay : null;
  return `<div class="card goalcard">
    <div class="row spread" style="align-items:baseline">
      <h2 style="margin:0">Goal</h2>
      <span class="small muted num">${w(nowKg)} → ${w(p.goal_weight_kg)} ${wUnit()}</span>
    </div>
    <div class="goalaway"><span class="big num">${w(Math.abs(g.diffKg))}</span> <span class="unit">${wUnit()} to ${g.direction}</span></div>
    <div class="meter"><span style="width:${pct.toFixed(1)}%"></span></div>
    <div class="goalplans">
      ${g.plans.map((pl) => `<div><div class="tiny">${g.direction === "lose" ? "−" : "+"}${pl.kcal.toLocaleString()}/day</div><b class="num">${pl.days.toLocaleString()} days</b><div class="tiny">${date(pl.day)}</div></div>`).join("")}
    </div>
    <p class="tiny" style="margin-top:8px">Days at a steady daily ${verb} of 500, 800 or 1,000 kcal, from your trend weight (${u === "metric" ? "7,700 kcal ≈ 1 kg" : "3,500 kcal ≈ 1 lb"}).${pace ? ` At your recent pace: around <b>${date(pace)}</b>.` : ""}</p>
  </div>`;
}

// ---------- Snap & go (Today) ----------
function foodButtons() {
  return `<div class="row" style="gap:6px">
    <label class="btn small ghost" style="margin:0">📷 Snap<input type="file" accept="image/*" capture="environment" id="snapFile" hidden></label>
    <a class="btn small ghost" href="#/add?scan">▦ Scan</a>
    <a class="btn small" href="#/add">＋</a></div>`;
}

function wireFoodButtons(d) {
  const f = view().querySelector("#snapFile");
  if (!f) return;
  f.onchange = async () => {
    if (!f.files[0]) return;
    let image;
    try {
      image = await shrinkImage(f.files[0]);
    } catch {
      return toast("Couldn't read that photo. Try another.");
    }
    // Don't hold the photo hostage to a slow GPS fix.
    const place = await Promise.race([detectPlace({ fallback: state.me.profile.location }), new Promise((r) => setTimeout(() => r(cachedPlace()), 2500))]);
    await addSnap({ day: d, meal: d === localDay() ? defaultMeal() : "meal", image, location: place?.label || state.me.profile.location || null });
    toast(navigator.onLine ? "Got it. Estimating in the background…" : "Saved. It'll be estimated when you're back online.");
    renderToday();
  };
}

function snapRow(x) {
  const status = x.status === "failed"
    ? `<span style="color:var(--bad)">Couldn't estimate: ${esc(x.error || "unknown error")}</span>`
    : x.status === "working" || (x.status === "waiting" && navigator.onLine) ? `<span class="spinner" style="width:12px;height:12px;border-width:2px;vertical-align:-1px"></span> Estimating…` : "Waiting for a connection";
  return `<li class="snaprow">
    <img src="${x.image}" alt="" class="thumb">
    <div class="grow"><div class="name">📷 Snapped ${new Date(x.created).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</div><div class="sub">${status}</div></div>
    ${x.status === "failed" ? `<button class="btn small ghost" data-retry="${x.id}">Retry</button>` : ""}
    <button class="icon-btn" data-del-snap="${x.id}" aria-label="Delete snap">✕</button>
  </li>`;
}

function wireSnapRows() {
  view().querySelectorAll("[data-retry]").forEach((b) => (b.onclick = async () => { await retrySnap(b.dataset.retry); renderToday(); }));
  view().querySelectorAll("[data-del-snap]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this photo without logging it?")) return;
    await deleteSnap(b.dataset.delSnap);
    renderToday();
  }));
}

// Today when the network is down: snaps and manual entries still work.
async function renderTodayOffline() {
  const d = state.day;
  const snaps = (await listSnaps().catch(() => [])).filter((x) => x.day === d);
  view().innerHTML = `
    <div class="datebar"><span></span><h1>${dayLabel(d)}</h1><span></span></div>
    <div class="card"><p><b>You're offline.</b></p><p class="small muted">Snap your food anyway: photos are kept on your phone and estimated as soon as you're back online. Manual entries sync too.</p></div>
    <div class="card">
      <div class="row spread"><h2>Food</h2>${foodButtons()}</div>
      <ul class="list">${snaps.map(snapRow).join("") || `<li class="empty">No snaps waiting.</li>`}</ul>
    </div>`;
  wireFoodButtons(d);
  wireSnapRows();
}

// ---------- weekly recap ----------
function recapBanner(model, d) {
  const today = localDay();
  if (d !== today) return "";
  const dow = new Date(today + "T12:00:00").getDay();
  if (dow > 2) return ""; // Sunday to Tuesday only
  const start = addDays(weekStartOf(today), -7);
  if (localStorage.getItem("mt_recap_seen") === start) return "";
  const r = weekRecap(model.days, start);
  if (!r.loggedDays) return "";
  return `<a class="card recapbanner" href="#/trends?recap=${start}" id="recapBanner">
    <div class="grow"><div class="small"><b>Last week</b> · ${medalTally(r.medals)}</div>
    <div class="tiny">${r.avgBalance < 0 ? "Avg deficit" : "Avg surplus"} ${k(Math.abs(r.avgBalance))} kcal/day · tap for your recap</div></div>
    <button class="icon-btn" id="recapX" aria-label="Dismiss">✕</button></a>`;
}
function wireRecapBanner() {
  const x = view().querySelector("#recapX");
  if (!x) return;
  x.onclick = (e) => {
    e.preventDefault();
    localStorage.setItem("mt_recap_seen", addDays(weekStartOf(localDay()), -7));
    view().querySelector("#recapBanner").remove();
  };
}
function medalTally(m) {
  return ["gold", "silver", "bronze"].map((x) => `<span class="tally ${x}">${star(x, 12)}${m[x]}</span>`).join(" ");
}

function drawRecap(el, model) {
  const today = localDay();
  const thisWeek = weekStartOf(today);
  const first = model.days.find((x) => x.intake)?.day || today;
  const start = state.recapWeek;
  const r = weekRecap(model.days, start);
  const u = units();
  const lbs = (kgv) => (kgv == null ? "–" : `${kgv > 0 ? "+" : kgv < 0 ? "−" : ""}${Math.abs(u === "metric" ? kgv : kgv / KG_PER_LB).toFixed(1)} ${wUnit()}`);
  const prev = weekRecap(model.days, addDays(start, -7));
  const fmt = (dd) => new Date(dd + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const inProgress = start === thisWeek;
  el.innerHTML = `
    <div class="row spread">
      <button class="icon-btn" id="rPrev" ${start <= weekStartOf(first) ? "disabled" : ""} aria-label="Previous week">‹</button>
      <div style="text-align:center"><h2 style="margin:0">${inProgress ? "This week so far" : "Week recap"}</h2><div class="tiny">${fmt(r.start)} – ${fmt(r.end)}</div></div>
      <button class="icon-btn" id="rNext" ${inProgress ? "disabled" : ""} aria-label="Next week">›</button>
    </div>
    ${!r.loggedDays ? `<p class="small muted" style="text-align:center;margin-top:10px">No fully logged days this week.</p>` : `
    <div class="recapmedals">${["gold", "silver", "bronze"].map((m) => `<div>${star(m, 30)}<b class="num">${r.medals[m]}</b><span class="tiny">${m === "gold" ? "deficit" : m === "silver" ? "≤300 over" : "300+ over"}</span></div>`).join("")}</div>
    <div class="tiles" style="margin:12px 0 0">
      <div class="tile"><div class="k">Avg ${r.avgBalance < 0 ? "deficit" : "surplus"}</div><div class="v num" style="color:${r.avgBalance < 0 ? "var(--deficit)" : "var(--surplus)"}">${k(Math.abs(r.avgBalance))}</div><div class="s">${prev.loggedDays ? `${r.avgBalance < prev.avgBalance ? "▼" : "▲"} ${k(Math.abs(r.avgBalance - prev.avgBalance))} vs week before` : `${r.loggedDays} logged days`}</div></div>
      <div class="tile"><div class="k">Eaten · burned</div><div class="v num" style="font-size:18px">${k(r.avgIntake)} · ${k(r.avgBurn)}</div><div class="s">kcal per day, average</div></div>
      <div class="tile"><div class="k">Weight: logs said</div><div class="v num">${lbs(r.expectedKg)}</div><div class="s">from your calorie balance</div></div>
      <div class="tile"><div class="k">Weight: scale trend</div><div class="v num">${lbs(r.trendKg)}</div><div class="s">${r.trendKg == null ? "weigh in to compare" : Math.abs(r.trendKg - r.expectedKg) < (u === "metric" ? 0.25 : 0.25 * KG_PER_LB * 2) ? "close match" : r.trendKg < r.expectedKg ? "lost more than logged" : "lost less than logged"}</div></div>
    </div>
    <ul class="list small" style="margin-top:10px">
      <li><div class="grow">Workouts</div><div class="num">${r.workouts}${r.workoutMinutes ? ` · ${Math.round(r.workoutMinutes / 6) / 10} h` : ""}</div></li>
      <li><div class="grow">Avg steps</div><div class="num">${r.avgSteps == null ? "–" : Math.round(r.avgSteps).toLocaleString()}</div></li>
      <li><div class="grow">Avg protein</div><div class="num">${Math.round(r.avgProtein)} g</div></li>
      ${r.travelDays ? `<li><div class="grow">Travel days (time-zone change)</div><div class="num">${r.travelDays}</div></li>` : ""}
    </ul>
    <p class="tiny" style="margin-top:8px">${inProgress ? "Today isn't counted until it's over." : "Scale trend and logs rarely match exactly in one week (water, salt, timing). Over a few weeks the maintenance calibration uses the gap to fit your real burn."}</p>`}`;
  el.querySelector("#rPrev").onclick = () => { state.recapWeek = addDays(start, -7); drawRecap(el, model); };
  el.querySelector("#rNext").onclick = () => { state.recapWeek = addDays(start, 7); drawRecap(el, model); };
}

function goalWords(p) {
  const r = p.goal_rate_kg_week;
  const amt = units() === "metric" ? `${Math.abs(r).toFixed(2).replace(/0$/, "")} kg` : `${(Math.abs(r) / KG_PER_LB).toFixed(1)} lb`;
  return `${r < 0 ? "lose" : "gain"} ${amt}/wk`;
}
function walkWords(a) {
  const sp = a.speed ? (units() === "metric" ? `${a.speed.toFixed(1)} km/h` : `${(a.speed / 1.609344).toFixed(1)} mph`) : "";
  return [sp, a.incline != null ? `${a.incline}% incline` : ""].filter(Boolean).map((s) => ` · ${s}`).join("");
}
function macroCell(name, v, target, color) {
  return `<div class="macro"><div class="small muted">${name}</div><div class="v num">${Math.round(v)}<span class="tiny"> / ${target} g</span></div>
    <div class="bar"><span style="width:${Math.min(100, (v / (target || 1)) * 100).toFixed(1)}%;background:${color}"></span></div></div>`;
}
function foodRow(f) {
  const src = { photo: "📷", describe: "💬", recent: "↺", package: "▦", manual: "" }[f.source] || "";
  return `<li style="flex-wrap:wrap">
    <details class="grow">
      <summary style="list-style:none;cursor:pointer">
        <div class="row"><div class="grow"><div class="name">${src ? src + " " : ""}${esc(f.name)}${f.confidence === "low" ? `<span class="pill">rough</span>` : ""}</div>
        <div class="sub">${f.detail ? esc(f.detail) + " · " : ""}P ${Math.round(f.protein)} · C ${Math.round(f.carbs)} · F ${Math.round(f.fat)}</div></div>
        <div class="kc num">${k(f.kcal)}</div></div>
      </summary>
      <form data-edit-food="${f.id}" style="margin-top:10px">
        <label>Name<input name="name" value="${esc(f.name)}"></label>
        <div class="grid2"><label>kcal<input name="kcal" type="number" inputmode="decimal" value="${Math.round(f.kcal)}"></label>
        <label>Protein g<input name="protein" type="number" inputmode="decimal" value="${Math.round(f.protein)}"></label>
        <label>Carbs g<input name="carbs" type="number" inputmode="decimal" value="${Math.round(f.carbs)}"></label>
        <label>Fat g<input name="fat" type="number" inputmode="decimal" value="${Math.round(f.fat)}"></label></div>
        <div class="row"><button class="btn small" type="submit">Save</button><button class="btn small danger" type="button" data-del-food="${f.id}">Delete</button></div>
      </form>
    </details>
  </li>`;
}

// ---------- Add food ----------
function defaultMeal() {
  const h = new Date().getHours();
  if (h < 10) return "breakfast";
  if (h < 15) return "lunch";
  if (h < 21) return "dinner";
  return "snack";
}

export function renderAdd() {
  stopScanner();
  if (location.hash.includes("?scan")) {
    history.replaceState(null, "", "#/add");
    state.foodMode = "package";
    state.pkg = null;
    state.autoScan = true;
  }
  const mode = state.foodMode;
  if (!state.estimate) state.estimate = { meal: defaultMeal(), image: null, description: "", answers: [], result: null, busy: false };
  const est = state.estimate;
  const aiOff = !state.me.ai;

  view().innerHTML = `
    <h1>Add food</h1>
    <p class="small muted" style="margin-top:-8px">Logging to <b>${dayLabel(state.day)}</b> · <button class="linkbtn" id="place">${placeLabel()}</button></p>
    <div class="chips" id="meals">${["breakfast", "lunch", "dinner", "snack", "drink"].map((m) => `<button class="chip ${est.meal === m ? "on" : ""}" data-meal="${m}">${m[0].toUpperCase() + m.slice(1)}</button>`).join("")}</div>
    <div class="seg modes" id="modes">
      ${[["photo", "📷", "Photo"], ["describe", "💬", "Describe"], ["package", "▦", "Package"], ["manual", "✎", "Manual"], ["recent", "↺", "Recent"]].map(([m, i, l]) => `<button data-mode="${m}" class="${mode === m ? "on" : ""}"><span class="si">${i}</span>${l}</button>`).join("")}
    </div>
    <div id="pane"></div>`;
  view().querySelectorAll("[data-meal]").forEach((b) => (b.onclick = () => { est.meal = b.dataset.meal; renderAdd(); }));
  wirePlace();
  view().querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => { state.foodMode = b.dataset.mode; renderAdd(); }));
  const pane = view().querySelector("#pane");

  if ((mode === "photo" || mode === "describe") && aiOff) {
    pane.innerHTML = `<div class="card"><p><b>AI estimates aren't available right now.</b></p><p class="small muted">Use Package for anything with a barcode, or Manual.</p></div>`;
    return;
  }
  if (mode === "photo" || mode === "describe") return renderEstimatePane(pane, mode);
  if (mode === "package") return renderPackagePane(pane);
  if (mode === "manual") return renderManualPane(pane);
  return renderRecentPane(pane);
}

function renderEstimatePane(pane, mode) {
  const est = state.estimate;
  const r = est.result;
  pane.innerHTML = `
    ${mode === "photo" ? `
      <label class="drop" id="drop">
        ${est.image ? `<img src="${est.image}" alt="Your food">` : `<span class="ic">📷</span><b>Take or choose a photo</b><span class="small">Get the whole plate in. A fork or hand in the shot helps with size.</span>`}
        <input type="file" accept="image/*" id="file" hidden>
      </label>
      <label style="margin-top:10px">Anything the photo doesn't show? (optional)
        <textarea id="desc" placeholder="e.g. shared with 2 people, cooked in butter, large size">${esc(est.description)}</textarea></label>` : `
      <label>What did you eat?
        <textarea id="desc" placeholder="e.g. chicken shawarma wrap from a street stand in Istanbul, plus a can of Coke">${esc(est.description)}</textarea></label>`}
    ${!r && mode === "photo" && est.image && !est.busy ? `
      <div class="grid2"><button class="btn" id="snapgo">Log now, check later</button><button class="btn ghost" id="go">Estimate first</button></div>
      <p class="tiny" style="margin-top:6px">"Log now" estimates in the background (even offline) and adds it to your day. You can edit it anytime.</p>` :
    !r ? `<button class="btn block" id="go" ${est.busy ? "disabled" : ""}>${est.busy ? `<span class="spinner"></span> Estimating…` : "Estimate"}</button>` : ""}
    <div id="result"></div>`;

  const desc = pane.querySelector("#desc");
  desc.oninput = () => (est.description = desc.value);
  const file = pane.querySelector("#file");
  if (file) {
    file.onchange = async () => {
      if (!file.files[0]) return;
      try {
        est.image = await shrinkImage(file.files[0]);
        est.result = null;
        est.answers = [];
        renderAdd();
      } catch {
        toast("Couldn't read that photo. Try another.");
      }
    };
  }
  const go = pane.querySelector("#go");
  if (go) go.onclick = () => runEstimate(mode, false);
  const snapgo = pane.querySelector("#snapgo");
  if (snapgo) snapgo.onclick = async () => {
    snapgo.disabled = true;
    await addSnap({ day: state.day, meal: est.meal, image: est.image, note: est.description, location: currentPlace() });
    state.estimate = null;
    toast(navigator.onLine ? "Logged. Estimating in the background…" : "Saved. It'll be estimated when you're back online.");
    location.hash = "#/";
  };
  if (r) renderResult(pane.querySelector("#result"), mode);
}

async function runEstimate(mode, force) {
  const est = state.estimate;
  if (mode === "photo" && !est.image) return toast("Add a photo first.");
  if (mode === "describe" && !est.description.trim()) return toast("Describe what you ate first.");
  est.busy = true;
  renderAdd();
  try {
    const res = await api("POST", "/api/estimate", {
      image: mode === "photo" ? est.image : null,
      description: est.description,
      location: currentPlace(),
      answers: est.answers,
      meal: est.meal,
      force,
    });
    est.result = res;
  } catch (err) {
    toast(err.message);
  }
  est.busy = false;
  renderAdd();
}

function renderResult(el, mode) {
  const est = state.estimate;
  const r = est.result;
  const total = r.items.reduce((s, i) => s + i.kcal, 0);
  el.innerHTML = `
    ${r.status === "need_info" ? `
      <div class="card">
        <h2>A couple of quick questions</h2>
        <p class="small muted">These change the number the most. Skip any you don't know.</p>
        ${r.questions.map((q, qi) => `
          <div class="question" data-q="${qi}">
            <div class="q">${esc(q.question)}</div>
            <div class="chips">${q.options.map((o) => `<button class="chip" data-opt="${esc(o)}">${esc(o)}</button>`).join("")}</div>
            <input placeholder="Or type an answer" data-free>
          </div>`).join("")}
        <div class="grid2">
          <button class="btn" id="answer" ${est.busy ? "disabled" : ""}>${est.busy ? `<span class="spinner"></span>` : "Update estimate"}</button>
          <button class="btn ghost" id="force" ${est.busy ? "disabled" : ""}>Just estimate</button>
        </div>
      </div>` : ""}
    <div class="card">
      <div class="row spread"><h2>${esc(r.meal_name || "Your meal")}</h2><div class="kc num" style="font-size:20px;font-weight:800" id="total">${k(total)}</div></div>
      <p class="range">Likely ${k(r.kcal_low)}–${k(r.kcal_high)} kcal · ${r.confidence} confidence${r.status === "need_info" ? " (best guess so far)" : ""}</p>
      ${r.notes ? `<p class="small muted">${esc(r.notes)}</p>` : ""}
      ${r.engine === "free" ? `<p class="tiny">Free AI estimate: give portions a quick sanity check before logging.</p>` : ""}
      <div class="items">
        ${r.items.map((it, i) => `
          <div class="item" data-i="${i}">
            <div><input data-f="name" value="${esc(it.name)}" aria-label="Name"><div class="tiny" style="margin-top:3px">${esc(it.portion)}${it.memory ? ` <span class="pill">your number</span>` : it.stated ? ` <span class="pill">as you said</span>` : ""}</div></div>
            <input data-f="kcal" type="number" inputmode="decimal" value="${it.kcal}" aria-label="Calories">
            <div class="macro-inputs">
              <div class="mi"><label>Protein g</label><input data-f="protein_g" type="number" inputmode="decimal" value="${it.protein_g}"></div>
              <div class="mi"><label>Carbs g</label><input data-f="carbs_g" type="number" inputmode="decimal" value="${it.carbs_g}"></div>
              <div class="mi"><label>Fat g</label><input data-f="fat_g" type="number" inputmode="decimal" value="${it.fat_g}"></div>
            </div>
          </div>`).join("") || `<p class="empty">No food found.</p>`}
      </div>
      <div class="chips" style="margin-top:12px" id="portion">
        <span class="small muted" style="align-self:center">I ate:</span>
        ${[["0.5", "½"], ["0.75", "¾"], ["1", "All"], ["1.5", "1½×"], ["2", "2×"]].map(([v, l]) => `<button class="chip ${v === "1" ? "on" : ""}" data-scale="${v}">${l}</button>`).join("")}
      </div>
      ${r.items.length ? `
        <label class="row" style="color:var(--text-2);margin:4px 0 8px"><input type="checkbox" id="saveMeal" style="width:auto"> Save as a meal for one-tap logging</label>
        <input id="mealName" value="${esc(r.meal_name || "")}" placeholder="Meal name" hidden style="margin-bottom:10px">
        <button class="btn block" id="log">Log it</button>
        <p class="tiny" style="margin-top:6px">Fix any number before logging and MacTrack remembers it for next time.</p>` : ""}
      <button class="btn ghost block" id="reset" style="margin-top:8px">Start over</button>
    </div>`;

  let scale = 1;
  const items = r.items.map((i) => ({ ...i }));
  el.querySelectorAll(".item").forEach((row) => {
    const i = Number(row.dataset.i);
    row.querySelectorAll("input[data-f]").forEach((inp) => (inp.oninput = () => {
      items[i][inp.dataset.f] = inp.dataset.f === "name" ? inp.value : Number(inp.value) || 0;
      el.querySelector("#total").textContent = k(items.reduce((s, x) => s + x.kcal, 0) * scale);
    }));
  });
  el.querySelectorAll("[data-scale]").forEach((b) => (b.onclick = () => {
    scale = Number(b.dataset.scale);
    el.querySelectorAll("[data-scale]").forEach((x) => x.classList.toggle("on", x === b));
    el.querySelector("#total").textContent = k(items.reduce((s, x) => s + x.kcal, 0) * scale);
  }));
  el.querySelectorAll(".question").forEach((qEl) => {
    qEl.querySelectorAll("[data-opt]").forEach((c) => (c.onclick = () => {
      const was = c.classList.contains("on");
      qEl.querySelectorAll("[data-opt]").forEach((x) => x.classList.remove("on"));
      if (!was) c.classList.add("on");
    }));
  });
  const collect = () => {
    el.querySelectorAll(".question").forEach((qEl) => {
      const q = r.questions[Number(qEl.dataset.q)];
      const chosen = qEl.querySelector("[data-opt].on")?.dataset.opt;
      const free = qEl.querySelector("[data-free]").value.trim();
      est.answers.push({ question: q.question, answer: [chosen, free].filter(Boolean).join("; ") || "don't know", round: r.round });
    });
  };
  const answer = el.querySelector("#answer");
  if (answer) answer.onclick = () => { collect(); runEstimate(mode, false); };
  const force = el.querySelector("#force");
  if (force) force.onclick = () => { collect(); runEstimate(mode, true); };
  el.querySelector("#reset").onclick = () => { state.estimate = null; renderAdd(); };
  const saveMeal = el.querySelector("#saveMeal");
  if (saveMeal) saveMeal.onchange = () => (el.querySelector("#mealName").hidden = !saveMeal.checked);
  const log = el.querySelector("#log");
  if (log) log.onclick = async () => {
    log.disabled = true;
    const rows = items.map((i, idx) => ({ ...i, learn: learnFor(r.items[idx], i) })).filter((i) => i.kcal > 0 || i.protein_g > 0).map((i) => ({
      day: state.day,
      meal: est.meal,
      name: i.name,
      detail: scale === 1 ? i.portion : `${i.portion} ×${scale}`,
      kcal: Math.round(i.kcal * scale),
      protein: Math.round(i.protein_g * scale),
      carbs: Math.round(i.carbs_g * scale),
      fat: Math.round(i.fat_g * scale),
      source: mode,
      confidence: r.confidence,
      learn: i.learn,
    }));
    try {
      await api("POST", "/api/foods", { items: rows });
      if (saveMeal?.checked) {
        const name = el.querySelector("#mealName").value.trim() || r.meal_name || "Meal";
        await api("POST", "/api/meals", { name, items: rows.map(({ learn, ...x }) => x) }).catch((e) => toast(e.message));
      }
      invalidate();
      state.estimate = null;
      toast(`Logged ${k(rows.reduce((s, x) => s + x.kcal, 0))} kcal`);
      location.hash = "#/";
    } catch (err) {
      toast(err.message);
      log.disabled = false;
    }
  };
}

// What to teach the food memory: numbers the person changed, typed, or confirmed.
function learnFor(orig, now) {
  if (!orig) return undefined;
  const changedKcal = Math.abs(now.kcal - orig.kcal) > Math.max(15, orig.kcal * 0.1);
  const renamed = now.name.trim().toLowerCase() !== orig.name.trim().toLowerCase();
  if (!changedKcal && !renamed && !orig.stated && !orig.memory) return undefined;
  return {
    kcal: now.kcal, protein: now.protein_g, carbs: now.carbs_g, fat: now.fat_g, portion: orig.portion,
    ai_kcal: orig.memory || orig.stated ? null : orig.kcal,
  };
}

// ---------- location for estimates ----------
function currentPlace() {
  return cachedPlace()?.label || state.me.profile.location || null;
}
function placeLabel() {
  const c = cachedPlace();
  if (c) return `📍 ${esc(c.label)}${c.source === "you" ? "" : ""}`;
  if (placeMode.get() === "manual") return state.me.profile.location ? `in ${esc(state.me.profile.location)}` : "set location";
  return `📍 finding you…`;
}
function wirePlace() {
  const b = view().querySelector("#place");
  if (!b) return;
  if (!cachedPlace() && placeMode.get() !== "manual") {
    detectPlace({ fallback: state.me.profile.location }).then((pl) => {
      const el = view().querySelector("#place");
      if (el) el.innerHTML = pl ? `📍 ${esc(pl.label)}` : "set location";
    });
  }
  b.onclick = () => {
    const v = prompt("Where are you eating? (city, country)", currentPlace() || "");
    if (v === null) return;
    setPlaceOverride(v.trim());
    b.innerHTML = v.trim() ? `📍 ${esc(v.trim())}` : placeLabel();
  };
}

// Resize to ≤1280px JPEG so uploads are quick on hotel wifi.
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1280;
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * s);
      c.height = Math.round(img.height * s);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = reject;
    img.src = url;
  });
}

function renderManualPane(pane) {
  pane.innerHTML = `
    <form class="card" id="manual">
      <label>Food<input name="name" required placeholder="e.g. Protein bar"></label>
      <div class="grid2">
        <label>Calories<input name="kcal" type="number" inputmode="decimal" required></label>
        <label>Protein g<input name="protein" type="number" inputmode="decimal"></label>
        <label>Carbs g<input name="carbs" type="number" inputmode="decimal"></label>
        <label>Fat g<input name="fat" type="number" inputmode="decimal"></label>
      </div>
      <button class="btn block" type="submit">Log it</button>
    </form>`;
  pane.querySelector("#manual").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const r = await api("POST", "/api/foods", {
      day: state.day, meal: state.estimate.meal, name: f.get("name"),
      kcal: f.get("kcal"), protein: f.get("protein"), carbs: f.get("carbs"), fat: f.get("fat"), source: "manual",
    }, { queue: true });
    invalidate();
    toast(r?.queued ? "Saved offline, will sync later" : "Logged");
    location.hash = "#/";
  };
}

async function renderRecentPane(pane) {
  pane.innerHTML = `<p class="muted"><span class="spinner"></span></p>`;
  const [{ foods }, { meals }] = await Promise.all([api("GET", "/api/recent-foods"), api("GET", "/api/meals")]);
  pane.innerHTML = `${meals.length ? `<div class="card"><h2>Saved meals</h2><ul class="list">${meals.map((m, i) => `
    <li><div class="grow"><div class="name">${esc(m.name)}</div><div class="sub">${m.items.map((x) => esc(x.name)).join(", ")}</div></div>
    <div class="kc num">${k(m.items.reduce((t, x) => t + x.kcal, 0))}</div>
    <button class="btn small" data-meal-log="${i}">＋</button><button class="icon-btn" data-meal-del="${m.id}" aria-label="Delete meal">✕</button></li>`).join("")}</ul></div>` : ""}
    <div class="card"><h2>Recent foods</h2><ul class="list">${foods.map((f, i) => `
    <li><div class="grow"><div class="name">${esc(f.name)}</div><div class="sub">${f.detail ? esc(f.detail) + " · " : ""}P ${Math.round(f.protein)} · C ${Math.round(f.carbs)} · F ${Math.round(f.fat)}</div></div>
    <div class="kc num">${k(f.kcal)}</div><button class="btn small" data-add="${i}">＋</button></li>`).join("") || `<li class="empty">Foods you log show up here for one-tap repeats.</li>`}</ul></div>`;
  pane.querySelectorAll("[data-meal-log]").forEach((b) => (b.onclick = async () => {
    const m = meals[Number(b.dataset.mealLog)];
    const r = await api("POST", "/api/foods", { items: m.items.map((x) => ({ ...x, day: state.day, meal: state.estimate.meal, source: "recent" })) }, { queue: true });
    if (!r?.queued) api("POST", "/api/meals", { id: m.id }).catch(() => {});
    invalidate();
    toast(r?.queued ? "Saved offline" : `Logged ${m.name}`);
  }));
  pane.querySelectorAll("[data-meal-del]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this saved meal?")) return;
    await api("DELETE", `/api/meals/${b.dataset.mealDel}`);
    renderRecentPane(pane);
  }));
  pane.querySelectorAll("[data-add]").forEach((b) => (b.onclick = async () => {
    const f = foods[Number(b.dataset.add)];
    const r = await api("POST", "/api/foods", { day: state.day, meal: state.estimate.meal, name: f.name, detail: f.detail, kcal: f.kcal, protein: f.protein, carbs: f.carbs, fat: f.fat, source: "recent" }, { queue: true });
    invalidate();
    toast(r?.queued ? "Saved offline" : `Logged ${f.name}`);
  }));
}

// ---------- Activity ----------
const KIND_ICONS = { weights: "🏋️", incline_walk: "⛰️", stairmaster: "🪜", tennis_match: "🎾", tennis_training: "🎯", run: "🏃", bike: "🚴", swim: "🏊", hike: "🥾", sport: "⚽", other: "✳️" };

export function renderWorkout() {
  const s = renderWorkout.s || (renderWorkout.s = { kind: "weights", minutes: 60, intensity: "moderate", speed: null, incline: 12, kcal: "" });
  const metric = units() === "metric";
  const speedShown = s.speed != null ? s.speed : metric ? 4.8 : 3.0;
  const kg = state.me.profile.start_weight_kg || 75;
  const act = {
    kind: s.kind, minutes: s.minutes, intensity: s.intensity,
    speed: metric ? speedShown : speedShown * 1.609344, incline: s.incline,
    kcal_override: s.kcal === "" ? null : Number(s.kcal),
  };
  const est = activityKcal(act, kg);

  view().innerHTML = `
    <h1>Activity</h1>
    <p class="small muted" style="margin-top:-8px">Logging to <b>${dayLabel(state.day)}</b></p>
    <div class="kinds">${Object.keys(ACTIVITIES).map((kd) => `<button class="kind ${s.kind === kd ? "on" : ""}" data-kind="${kd}"><span class="e">${KIND_ICONS[kd]}</span>${ACTIVITIES[kd].label}</button>`).join("")}</div>
    <div class="card">
      <label>Minutes<input id="min" type="number" inputmode="numeric" value="${s.minutes}"></label>
      <div class="chips">${[30, 45, 60, 90, 120].map((m) => `<button class="chip ${s.minutes === m ? "on" : ""}" data-min="${m}">${m < 60 ? m + " min" : m / 60 + " h"}</button>`).join("")}</div>
      ${s.kind === "incline_walk" ? `
        <div class="grid2">
          <label>Speed (${metric ? "km/h" : "mph"})<input id="speed" type="number" inputmode="decimal" step="0.1" value="${speedShown}"></label>
          <label>Incline %<input id="incline" type="number" inputmode="decimal" step="0.5" value="${s.incline}"></label>
        </div>` : `
        <div class="seg" id="int">${["light", "moderate", "hard"].map((i) => `<button data-int="${i}" class="${s.intensity === i ? "on" : ""}">${intensityLabel(s.kind, i)}</button>`).join("")}</div>`}
      <label>Calories from your watch (optional)<input id="kcal" type="number" inputmode="numeric" placeholder="Leave blank to estimate" value="${s.kcal}"></label>
      <p class="preview">≈ <b class="num">${k(est)}</b> kcal on top of resting burn</p>
      <button class="btn block" id="save">Log ${esc(ACTIVITIES[s.kind].label.toLowerCase())}</button>
      <p class="tiny" style="margin-top:10px">If you enter watch calories, use the <i>active</i> number, not total. Steps taken during walks, stairs and tennis aren't counted twice.</p>
    </div>`;

  const redraw = () => renderWorkout();
  view().querySelectorAll("[data-kind]").forEach((b) => (b.onclick = () => {
    s.kind = b.dataset.kind;
    if (s.kind.startsWith("tennis") && s.minutes < 60) s.minutes = 90;
    redraw();
  }));
  view().querySelectorAll("[data-min]").forEach((b) => (b.onclick = () => { s.minutes = Number(b.dataset.min); redraw(); }));
  view().querySelectorAll("[data-int]").forEach((b) => (b.onclick = () => { s.intensity = b.dataset.int; redraw(); }));
  const bind = (id, key) => {
    const el = view().querySelector(id);
    if (el) el.onchange = () => { s[key] = el.value === "" ? (key === "kcal" ? "" : null) : Number(el.value); redraw(); };
  };
  bind("#min", "minutes");
  bind("#speed", "speed");
  bind("#incline", "incline");
  bind("#kcal", "kcal");
  view().querySelector("#save").onclick = async () => {
    const r = await api("POST", "/api/activities", {
      day: state.day, kind: s.kind, minutes: s.minutes, intensity: s.intensity,
      speed: s.kind === "incline_walk" ? act.speed : null,
      incline: s.kind === "incline_walk" ? s.incline : null,
      kcal_override: act.kcal_override,
    }, { queue: true });
    invalidate();
    s.kcal = "";
    toast(r?.queued ? "Saved offline" : "Activity logged");
    location.hash = "#/";
  };
}

function intensityLabel(kind, i) {
  if (kind === "tennis_match") return { light: "Doubles", moderate: "Singles", hard: "Intense singles" }[i];
  if (kind === "tennis_training") return { light: "Drills", moderate: "Live ball", hard: "Hard sets" }[i];
  if (kind === "weights") return { light: "Long rests", moderate: "Normal", hard: "Supersets" }[i];
  return i[0].toUpperCase() + i.slice(1);
}

// ---------- Trends ----------
export async function renderTrends() {
  view().innerHTML = `<h1>Trends</h1><p class="muted"><span class="spinner"></span></p>`;
  const p = state.me.profile;
  if (!profileReady(p)) {
    view().innerHTML = `<h1>Trends</h1><div class="card"><a class="btn block" href="#/me">Set up your profile first</a></div>`;
    return;
  }
  const hist = await loadHistory();
  const today = localDay();
  const model = modelFor(hist, today);
  const qWeek = location.hash.match(/recap=(\d{4}-\d{2}-\d{2})/)?.[1];
  if (qWeek) { state.recapWeek = qWeek; history.replaceState(null, "", "#/trends"); }
  if (!state.recapWeek) state.recapWeek = addDays(weekStartOf(today), -7);
  const range = state.trendRange;
  const from = addDays(today, -(range - 1));
  const days = model.days.filter((d) => d.day >= from);
  const tracked = days.filter((d) => d.tracked);
  const avg = (arr, f) => (arr.length ? arr.reduce((s, x) => s + f(x), 0) / arr.length : null);
  const avgIn = avg(tracked, (d) => d.intake);
  const avgOut = avg(tracked, (d) => d.expenditure);
  const avgBal = avg(tracked, (d) => d.balance);
  const trendDays = days.filter((d) => d.trend != null);
  const weekly = trendDays.length > 7 ? ((trendDays[trendDays.length - 1].trend - trendDays[0].trend) / daysBetween(trendDays[0].day, trendDays[trendDays.length - 1].day)) * 7 : null;
  const c = model.calibration;
  const pred = model.prediction;
  const maint = c.confidence > 0 ? avg(model.days.slice(-14).filter((d) => d.expenditure != null), (d) => d.expenditure) : avg(model.days.slice(-14).filter((d) => d.formula != null), (d) => d.formula);
  const u = units();
  const wFmt = (kgv) => (u === "metric" ? kgv.toFixed(1) : (kgv / KG_PER_LB).toFixed(1));
  const rate = (kgw) => (kgw == null ? "–" : `${kgw > 0 ? "+" : kgw < 0 ? "−" : ""}${Math.abs(u === "metric" ? kgw : kgw / KG_PER_LB).toFixed(u === "metric" ? 2 : 1)} ${wUnit()}/wk`);

  view().innerHTML = `
    <h1>Trends</h1>
    <div class="card" id="recap"></div>
    <div class="seg" id="range">${[[14, "2 weeks"], [30, "Month"], [90, "3 months"]].map(([n, l]) => `<button data-r="${n}" class="${range === n ? "on" : ""}">${l}</button>`).join("")}</div>
    <div class="tiles">
      <div class="tile"><div class="k">Avg eaten</div><div class="v num">${k(avgIn)}</div><div class="s">${tracked.length} logged days</div></div>
      <div class="tile"><div class="k">Avg burned</div><div class="v num">${k(avgOut)}</div><div class="s">on logged days</div></div>
      <div class="tile"><div class="k">Avg daily ${avgBal != null && avgBal > 0 ? "surplus" : "deficit"}</div><div class="v num" style="color:${avgBal == null ? "inherit" : avgBal < 0 ? "var(--deficit)" : "var(--surplus)"}">${avgBal == null ? "–" : k(Math.abs(avgBal))}</div><div class="s">${avgBal == null ? "" : `≈ ${rate((avgBal * 7) / KCAL_PER_KG)} expected`}</div></div>
      <div class="tile"><div class="k">Weight trend</div><div class="v num">${trendDays.length ? wFmt(trendDays[trendDays.length - 1].trend) : "–"}<span class="tiny"> ${wUnit()}</span></div><div class="s">${rate(weekly)}</div></div>
    </div>

    <div class="card">
      <h2>Weight</h2>
      <div id="wchart"></div>
      <div class="legend"><span><i class="dot" style="background:var(--accent);opacity:.55"></i>Weigh-ins</span><span><i style="background:var(--accent)"></i>Trend</span><span style="color:var(--accent)"><i class="dash"></i><span style="color:var(--text-2)">Forecast</span></span></div>
    </div>

    <div class="card">
      <h2>Prediction</h2>
      ${pred ? `
        <p class="small muted">At your recent average (${signed(pred.avgBalance)} kcal/day over ${pred.basedOn} logged days), your trend moves about <b>${rate(pred.perWeekKg)}</b>.</p>
        <table><tr><th>When</th><th>Trend weight</th></tr>
        ${pred.points.filter((x) => [14, 30, 90].includes(x.days)).map((x) => `<tr><td>${x.days === 14 ? "2 weeks" : x.days === 30 ? "1 month" : "3 months"} <span class="tiny">${shortDate(x.day)}</span></td><td>${fmtWeight(x.kg, u)}</td></tr>`).join("")}
        </table>
        ${p.goal_weight_kg ? `<p class="small" style="margin-top:10px">Goal ${fmtWeight(p.goal_weight_kg, u)}: ${pred.goalDay === "reached" ? "<b>you're there.</b>" : pred.goalDay ? `around <b>${new Date(pred.goalDay + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</b> at this pace.` : "not on track at this pace."}</p>` : ""}
        ${!pred.calibrated ? `<p class="tiny">Based on the formula only until calibration kicks in.</p>` : ""}`
        : `<p class="small muted">Log food for a few days and weigh in at least twice to see a prediction.</p>`}
    </div>

    <div class="card">
      <h2>Your maintenance</h2>
      <p style="font-size:28px;font-weight:800;margin:0" class="num">${k(maint)} <span class="small muted" style="font-weight:400">kcal/day</span></p>
      <p class="tiny">Average burn over the last 2 weeks, including workouts and steps. Today is left out of averages until it\'s over.</p>
      <div class="callout" style="margin-top:10px">${calibrationWords(c, u)}</div>
    </div>

    <div class="card">
      <h2>Daily balance</h2>
      <div id="bchart"></div>
      <div class="legend"><span><i style="background:var(--deficit);height:8px"></i>Deficit</span><span><i style="background:var(--surplus);height:8px"></i>Surplus</span></div>
    </div>

    <div class="card">
      <h2>Eaten vs burned</h2>
      <div id="ichart"></div>
      <div class="legend"><span><i style="background:var(--accent)"></i>Eaten</span><span><i style="background:var(--accent-2)"></i>Burned</span></div>
      <details class="table"><summary>Show as table</summary>
        <table><tr><th>Day</th><th>Eaten</th><th>Burned</th><th>Net</th><th>Steps</th><th>Wt</th></tr>
        ${[...days].reverse().map((d) => `<tr><td>${shortDate(d.day)}</td><td>${d.intake != null ? k(d.intake) : "–"}</td><td>${k(d.expenditure)}</td><td>${d.balance != null ? signed(d.balance) : "–"}</td><td>${d.steps != null ? d.steps.toLocaleString() : "–"}</td><td>${d.trend != null ? wFmt(d.trend) : "–"}</td></tr>`).join("")}
        </table>
      </details>
    </div>`;

  view().querySelectorAll("[data-r]").forEach((b) => (b.onclick = () => { state.trendRange = Number(b.dataset.r); renderTrends(); }));
  drawRecap(view().querySelector("#recap"), model);

  const measured = Object.fromEntries(hist.data.weights.map((w) => [w.day, w.kg]));
  const conv = (v) => (v == null ? null : u === "metric" ? v : v / KG_PER_LB);
  const forecastEnd = pred ? addDays(pred.from, Math.max(14, Math.round(range / 3))) : today;
  const forecast = pred ? [{ day: pred.from, v: conv(pred.fromKg) }, { day: forecastEnd, v: conv(pred.fromKg + (pred.perWeekKg / 7) * daysBetween(pred.from, forecastEnd)) }] : [];
  renderChart(view().querySelector("#wchart"), {
    from, to: forecastEnd, height: 190, label: "Weight trend",
    yFmt: (v) => v.toFixed(v % 1 ? 1 : 0),
    dots: [{ color: "var(--accent)", points: days.filter((d) => measured[d.day] != null).map((d) => ({ day: d.day, v: conv(measured[d.day]) })) }],
    lines: [
      { color: "var(--accent)", points: days.map((d) => ({ day: d.day, v: conv(d.trend) })) },
      { color: "var(--accent)", dash: "5 4", points: forecast },
    ],
    tip: (d) => {
      const row = days.find((x) => x.day === d);
      if (row && (row.trend != null || measured[d] != null)) return `${measured[d] != null ? `Weighed ${conv(measured[d]).toFixed(1)}<br>` : ""}${row.trend != null ? `Trend ${conv(row.trend).toFixed(1)} ${wUnit()}` : ""}`;
      if (pred && d > pred.from) return `Forecast ${conv(pred.fromKg + (pred.perWeekKg / 7) * daysBetween(pred.from, d)).toFixed(1)} ${wUnit()}`;
      return null;
    },
  });
  renderChart(view().querySelector("#bchart"), {
    from, to: today, height: 160, zero: true, label: "Daily calorie balance",
    yFmt: (v) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)),
    bars: { points: days.map((d) => ({ day: d.day, v: d.balance })), color: (v) => (v < 0 ? "var(--deficit)" : "var(--surplus)") },
    tip: (d) => {
      const row = days.find((x) => x.day === d);
      return row?.balance != null ? `${signed(row.balance)} kcal ${row.balance < 0 ? "deficit" : "surplus"}` : null;
    },
  });
  renderChart(view().querySelector("#ichart"), {
    from, to: today, height: 170, label: "Calories eaten and burned",
    yFmt: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)),
    lines: [
      { color: "var(--accent)", points: days.map((d) => ({ day: d.day, v: d.tracked ? d.intake : null })) },
      { color: "var(--accent-2)", points: days.map((d) => ({ day: d.day, v: d.expenditure })) },
    ],
    dots: [{ color: "var(--accent)", opacity: 1, r: 2.5, points: days.map((d) => ({ day: d.day, v: d.tracked ? d.intake : null })) }],
    tip: (d) => {
      const row = days.find((x) => x.day === d);
      if (!row) return null;
      return `Eaten ${row.tracked ? k(row.intake) : "–"}<br>Burned ${k(row.expenditure)}`;
    },
  });
}

function calibrationWords(c, u) {
  if (!c.confidence) {
    return `<b>Still learning.</b> ${c.trackedDays ? `${c.trackedDays} logged days over ${c.windowDays} days so far. ` : ""}Once you have about 2 weeks of food logs and a few weigh-ins, MacTrack compares what the math predicted with what your scale shows, and adjusts your maintenance to match.`;
  }
  const f = (kgv) => (u === "metric" ? `${kgv > 0 ? "+" : kgv < 0 ? "−" : ""}${Math.abs(kgv).toFixed(1)} kg` : `${kgv > 0 ? "+" : kgv < 0 ? "−" : ""}${Math.abs(kgv / KG_PER_LB).toFixed(1)} lb`);
  const pct = Math.round((c.factor - 1) * 100);
  return `Over the last ${c.windowDays} days the formula predicted <b>${f(c.predictedDeltaKg)}</b>; your trend actually moved <b>${f(c.actualDeltaKg)}</b>.
    ${Math.abs(pct) < 2 ? "That's a close match, so no adjustment is needed." : `So your burn is likely ${pct > 0 ? "higher" : "lower"} than the formula: maintenance is adjusted <b>${pct > 0 ? "+" : "−"}${Math.abs(pct)}%</b>.`}
    <span class="tiny" style="display:block;margin-top:6px">Confidence ${Math.round(c.confidence * 100)}% (${c.trackedDays} logged days). Keeps updating as you weigh in.</span>`;
}

// ---------- Me / settings ----------
export function renderMe() {
  const p = state.me.profile;
  const metric = p.units === "metric";
  const hIn = p.height_cm ? p.height_cm / 2.54 : null;
  const ft = hIn ? Math.floor(hIn / 12) : "";
  const inch = hIn ? Math.round(hIn - Math.floor(hIn / 12) * 12) : "";
  const w = (kgv) => (kgv ? fromKg(kgv, p.units).toFixed(1) : "");
  const rateVal = p.goal_rate_kg_week ? String(Math.round((metric ? p.goal_rate_kg_week : p.goal_rate_kg_week / KG_PER_LB) * 4) / 4) : "0";
  const rates = metric ? ["-0.75", "-0.5", "-0.25", "0", "0.25"] : ["-1.5", "-1", "-0.5", "0", "0.5"];

  view().innerHTML = `
    <h1>Me</h1>
    <form class="card" id="profile">
      <h2>Body</h2>
      <div class="seg" id="units"><button type="button" data-u="imperial" class="${!metric ? "on" : ""}">lb · ft</button><button type="button" data-u="metric" class="${metric ? "on" : ""}">kg · cm</button></div>
      <div class="grid2">
        <label>Sex<select name="sex"><option value="male" ${p.sex === "male" ? "selected" : ""}>Male</option><option value="female" ${p.sex === "female" ? "selected" : ""}>Female</option></select></label>
        <label>Birth year<input name="birth_year" type="number" inputmode="numeric" value="${p.birth_year ?? ""}" required></label>
      </div>
      ${metric ? `<label>Height (cm)<input name="height_cm" type="number" inputmode="decimal" value="${p.height_cm ? Math.round(p.height_cm) : ""}" required></label>`
        : `<div class="grid2"><label>Height (ft)<input name="ft" type="number" inputmode="numeric" value="${ft}" required></label><label>(in)<input name="in" type="number" inputmode="numeric" value="${inch}"></label></div>`}
      <div class="grid2">
        <label>Current weight (${wUnit()})<input name="weight" type="number" inputmode="decimal" step="0.1" value="${w(latestWeight() || p.start_weight_kg)}" required></label>
        <label>Goal weight (${wUnit()})<input name="goal" type="number" inputmode="decimal" step="0.1" value="${w(p.goal_weight_kg)}"></label>
      </div>
      <label>Goal pace (${wUnit()} per week)
        <select name="rate">${rates.map((r) => `<option value="${r}" ${Number(r) === Number(rateVal) ? "selected" : ""}>${Number(r) === 0 ? "Maintain" : (Number(r) < 0 ? "Lose " : "Gain ") + Math.abs(Number(r))}</option>`).join("")}
          ${rates.some((r) => Number(r) === Number(rateVal)) ? "" : `<option value="${rateVal}" selected>${rateVal}</option>`}</select></label>
      <label>Body fat % (optional, improves the resting estimate)<input name="bf" type="number" inputmode="decimal" step="0.5" value="${p.body_fat_pct ?? ""}"></label>
      <h2 style="margin-top:8px">Travel</h2>
      <div class="small muted" style="margin-bottom:6px">Location for AI estimates</div>
      <div class="seg" id="locmode">${[["gps", "Automatic (GPS)"], ["network", "Automatic (network)"], ["manual", "Typed"]].map(([v, l]) => `<button type="button" data-loc="${v}" class="${placeMode.get() === v ? "on" : ""}">${l}</button>`).join("")}</div>
      <p class="tiny" style="margin:-4px 0 10px">GPS is most accurate abroad (your phone asks once). Network needs no permission but can show your home country when roaming on mobile data.</p>
      <label>Home / fallback location<input name="location" placeholder="e.g. Portland, Oregon" value="${esc(p.location || "")}"></label>
      <label class="row" style="color:var(--text-2)"><input type="checkbox" name="overlap" style="width:auto" ${p.step_overlap ? "checked" : ""}> My step count includes steps from walks, stairs and tennis (don't count them twice)</label>
      <button class="btn block" type="submit">Save</button>
    </form>

    <div class="card">
      <h2>Foods MacTrack has learned</h2>
      <p class="small muted">When you fix an AI number or type exact calories, MacTrack remembers it and uses it next time.</p>
      <ul class="list" id="memory"><li><span class="spinner"></span></li></ul>
    </div>

    <div class="card" id="sync">
      <h2>Apple Health steps</h2>
      <p class="small muted">An iPhone Shortcut can send your steps (and weight, if a smart scale writes to Health) to MacTrack every night.</p>
      <div id="syncBody"></div>
    </div>

    <div class="card">
      <h2>Add to Home Screen</h2>
      <p class="small muted">In Safari, tap Share, then <b>Add to Home Screen</b>. MacTrack opens full screen like an app.</p>
    </div>

    <div class="card">
      <div class="row spread"><div><b>${esc(state.me.username)}</b><div class="tiny">Signed in</div></div><button class="btn ghost" id="logout">Log out</button></div>
    </div>`;

  view().querySelectorAll("[data-u]").forEach((b) => (b.onclick = async () => {
    await api("PUT", "/api/profile", { ...p, units: b.dataset.u, step_overlap: Boolean(p.step_overlap) });
    await loadMe();
    renderMe();
  }));
  view().querySelector("#profile").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const height = metric ? Number(f.get("height_cm")) : (Number(f.get("ft")) * 12 + Number(f.get("in") || 0)) * 2.54;
    const weightKg = toKg(Number(f.get("weight")), p.units);
    const goal = f.get("goal") ? toKg(Number(f.get("goal")), p.units) : null;
    const rate = Number(f.get("rate"));
    try {
      await api("PUT", "/api/profile", {
        sex: f.get("sex"), birth_year: f.get("birth_year"), height_cm: height, start_weight_kg: weightKg, goal_weight_kg: goal,
        goal_rate_kg_week: metric ? rate : rate * KG_PER_LB, body_fat_pct: f.get("bf") || null, units: p.units,
        location: f.get("location"), step_overlap: f.get("overlap") === "on",
      });
      // Record today's weight too, if it changed.
      const latest = latestWeight();
      if (!latest || Math.abs(latest - weightKg) > 0.05) await api("PUT", "/api/weights", { day: localDay(), kg: weightKg });
      await loadMe();
      invalidate();
      toast("Saved");
      location.hash = "#/";
    } catch (err) {
      toast(err.message);
    }
  };
  view().querySelector("#logout").onclick = async () => {
    try { await api("POST", "/api/logout"); } catch { /* ignore */ }
    auth.token = null;
    state.me = null;
    location.hash = "#/login";
  };
  drawSync(view().querySelector("#syncBody"));
  view().querySelectorAll("[data-loc]").forEach((b) => (b.onclick = () => {
    placeMode.set(b.dataset.loc);
    view().querySelectorAll("[data-loc]").forEach((x) => x.classList.toggle("on", x === b));
    if (b.dataset.loc === "gps") detectPlace().then((pl) => pl && toast(`📍 ${pl.label}`));
  }));
  drawMemory(view().querySelector("#memory"));
}

async function drawMemory(el) {
  let foods;
  try {
    ({ foods } = await api("GET", "/api/memory"));
  } catch {
    el.innerHTML = `<li class="empty">Couldn't load right now.</li>`;
    return;
  }
  el.innerHTML = foods.map((f) => `
    <li><div class="grow"><div class="name">${esc(f.name)}</div><div class="sub">${f.portion ? esc(f.portion) + " · " : ""}P ${Math.round(f.protein)} · C ${Math.round(f.carbs)} · F ${Math.round(f.fat)}${f.ai_kcal != null ? ` · AI said ${k(f.ai_kcal)}` : ""}</div></div>
    <div class="kc num">${k(f.kcal)}</div><button class="icon-btn" data-forget="${esc(f.key)}" aria-label="Forget">✕</button></li>`).join("")
    || `<li class="empty">Nothing yet. Fix a number on an estimate and it shows up here.</li>`;
  el.querySelectorAll("[data-forget]").forEach((b) => (b.onclick = async () => {
    await api("DELETE", `/api/memory?key=${encodeURIComponent(b.dataset.forget)}`);
    drawMemory(el);
  }));
}

function latestWeight() {
  const w = state.historyCache?.data.weights;
  return w && w.length ? w[w.length - 1].kg : null;
}

function drawSync(el, token) {
  const endpoint = `${location.origin}/api/sync`;
  el.innerHTML = `
    ${token ? `<p class="small"><b>Your sync key</b> (shown once; copy it into the Shortcut):</p><code class="token">${esc(token)}</code>` : ""}
    <button class="btn ${token ? "ghost" : ""} block" id="mk" style="margin-top:10px">${state.me.hasSyncToken || token ? "Make a new key (old one stops working)" : "Create sync key"}</button>
    <details style="margin-top:12px"><summary class="small" style="cursor:pointer">How to set up the Shortcut</summary>
      <ol class="steps" style="margin-top:10px">
        <li>Open <b>Shortcuts</b> → <b>＋</b> new shortcut. Name it <i>MacTrack sync</i>.</li>
        <li>Add <b>Find Health Samples</b>: type <i>Steps</i>, filter <i>Start Date is today</i>.</li>
        <li>Add <b>Calculate Statistics</b>: <i>Sum</i> of the Health Samples.</li>
        <li>Add <b>Format Date</b>: Current Date, Custom format <code>yyyy-MM-dd</code>.</li>
        <li>Add <b>Get Contents of URL</b>: <code>${esc(endpoint)}</code>. Method <b>POST</b>.
          Header <b>Authorization</b> = <code>Bearer YOUR_KEY</code>. Request body <b>JSON</b>:
          <i>date</i> = Formatted Date, <i>steps</i> = Statistics Result.</li>
        <li>Optional weight: add <b>Find Health Samples</b> (Weight, latest 1, today) and a <i>weight</i> field plus <i>weight_unit</i> = lb or kg.</li>
        <li>Run it once and allow Health access. Then in <b>Automation</b> → <b>Time of Day</b> (e.g. 11:30 PM, daily) → run the shortcut, <i>Run Immediately</i>.</li>
      </ol>
      <p class="tiny">You can run it anytime to refresh today's steps; it overwrites that day.</p>
    </details>`;
  el.querySelector("#mk").onclick = async () => {
    if ((state.me.hasSyncToken || token) && !confirm("Make a new key? Your current Shortcut will stop working until you paste the new one.")) return;
    const r = await api("POST", "/api/sync-token");
    state.me.hasSyncToken = true;
    drawSync(el, r.token);
  };
}

// ---------- Packaged food: barcode + search (Open Food Facts) ----------
let scanner = null;
export function stopScanner() {
  if (scanner) {
    try { scanner.reset(); } catch { /* ignore */ }
    scanner = null;
  }
}

function loadZxing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/vendor/zxing.min.js";
    s.onload = () => resolve(window.ZXing);
    s.onerror = () => reject(new Error("Couldn't load the scanner."));
    document.head.appendChild(s);
  });
}

function makeReader(ZXing) {
  const hints = new Map();
  const F = ZXing.BarcodeFormat;
  hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E]);
  hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
  return new ZXing.BrowserMultiFormatReader(hints, 300);
}

function renderPackagePane(pane) {
  const ps = state.pkg || (state.pkg = { query: "", results: null, product: null });
  if (ps.product) return renderProduct(pane, ps.product);
  pane.innerHTML = `
    <div class="card">
      <h2>Scan a barcode</h2>
      <div id="cam" hidden><video id="video" playsinline muted style="width:100%;border-radius:12px;background:#000;max-height:260px;object-fit:cover"></video>
        <p class="tiny" style="margin-top:6px">Hold the barcode flat, about a hand's length away.</p>
        <button class="btn ghost block" id="stopCam" style="margin-top:6px">Stop camera</button></div>
      <div class="grid2" id="scanBtns">
        <button class="btn" id="live">📷 Live scan</button>
        <label class="btn ghost" style="margin:0">🖼 From photo<input type="file" accept="image/*" id="bcPhoto" hidden></label>
      </div>
      <form class="inline-form" id="codeForm" style="margin-top:10px">
        <input name="code" inputmode="numeric" pattern="[0-9]*" placeholder="Or type the numbers under the barcode">
        <button class="btn ghost" type="submit">Look up</button>
      </form>
    </div>
    <div class="card">
      <h2>Search packaged food</h2>
      <form class="inline-form" id="searchForm">
        <input name="q" placeholder="e.g. Pocari Sweat, Kinder Bueno" value="${esc(ps.query)}">
        <button class="btn ghost" type="submit">Search</button>
      </form>
      <ul class="list" id="results" style="margin-top:8px">${ps.results ? resultRows(ps.results) : ""}</ul>
      <p class="tiny" style="margin-top:8px">From Open Food Facts, a free worldwide database. For meals without a package, use Photo or Describe.</p>
    </div>`;

  const lookup = async (code) => {
    code = String(code || "").replace(/\D/g, "");
    if (code.length < 6) return toast("That barcode looks too short.");
    try {
      const { product } = await api("GET", `/api/barcode/${code}`);
      stopScanner();
      ps.product = product;
      renderAdd();
    } catch (err) {
      toast(err.message);
    }
  };

  pane.querySelector("#codeForm").onsubmit = (e) => { e.preventDefault(); lookup(new FormData(e.target).get("code")); };
  pane.querySelector("#searchForm").onsubmit = async (e) => {
    e.preventDefault();
    ps.query = new FormData(e.target).get("q").trim();
    if (ps.query.length < 2) return;
    const list = pane.querySelector("#results");
    list.innerHTML = `<li><span class="spinner"></span></li>`;
    try {
      const { products } = await api("GET", `/api/food-search?q=${encodeURIComponent(ps.query)}`);
      ps.results = products;
      list.innerHTML = resultRows(products);
      bindResults();
    } catch (err) {
      list.innerHTML = "";
      toast(err.message);
    }
  };
  const bindResults = () => pane.querySelectorAll("[data-pick]").forEach((b) => (b.onclick = () => {
    ps.product = ps.results[Number(b.dataset.pick)];
    renderAdd();
  }));
  bindResults();

  pane.querySelector("#live").onclick = async () => {
    if (!navigator.mediaDevices?.getUserMedia) return toast("This browser can't open the camera here. Use From photo.");
    try {
      const ZXing = await loadZxing();
      stopScanner();
      scanner = makeReader(ZXing);
      pane.querySelector("#cam").hidden = false;
      pane.querySelector("#scanBtns").hidden = true;
      await scanner.decodeFromConstraints({ video: { facingMode: "environment" } }, pane.querySelector("#video"), (result) => {
        if (result) {
          if (navigator.vibrate) navigator.vibrate(60);
          lookup(result.getText());
        }
      });
    } catch (err) {
      stopScanner();
      pane.querySelector("#cam").hidden = true;
      pane.querySelector("#scanBtns").hidden = false;
      toast(err?.name === "NotAllowedError" ? "Camera access was blocked. Allow it in Settings, or use From photo." : "Couldn't start the camera. Use From photo.");
    }
  };
  if (state.autoScan) {
    state.autoScan = false;
    setTimeout(() => pane.querySelector("#live")?.click(), 0);
  }
  pane.querySelector("#stopCam").onclick = () => {
    stopScanner();
    pane.querySelector("#cam").hidden = true;
    pane.querySelector("#scanBtns").hidden = false;
  };
  pane.querySelector("#bcPhoto").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const ZXing = await loadZxing();
      const url = URL.createObjectURL(file);
      const result = await makeReader(ZXing).decodeFromImageUrl(url);
      URL.revokeObjectURL(url);
      lookup(result.getText());
    } catch {
      toast("Couldn't read a barcode in that photo. Try closer, or type the numbers.");
    }
  };
}

function resultRows(products) {
  if (!products.length) return `<li class="empty">Nothing found. Try the brand name, or Describe it instead.</li>`;
  return products.map((p, i) => `
    <li><div class="grow"><div class="name">${esc(p.name)}</div><div class="sub">${esc([p.brand, p.quantity].filter(Boolean).join(" · "))}</div></div>
    <div class="kc num small">${k(p.per100.kcal)}<span class="tiny">/100g</span></div><button class="btn small" data-pick="${i}">Pick</button></li>`).join("");
}

// Pull a gram/ml amount out of "330 ml", "6 x 50 g" etc. so "whole pack" works.
function packGrams(q) {
  const m = String(q || "").replace(",", ".").match(/(?:(\d+)\s*[x×]\s*)?(\d+(?:\.\d+)?)\s*(kg|g|ml|cl|l)\b/i);
  if (!m) return null;
  const mult = { kg: 1000, g: 1, ml: 1, cl: 10, l: 1000 }[m[3].toLowerCase()];
  return Number(m[2]) * mult * (m[1] ? Number(m[1]) : 1);
}

function renderProduct(pane, p) {
  const ps = state.pkg;
  const whole = packGrams(p.quantity);
  const opts = [];
  if (p.serving) opts.push({ label: `1 serving (${p.serving.label})`, g: p.serving.grams });
  opts.push({ label: "100 g/ml", g: 100 });
  if (whole && whole !== 100 && whole !== p.serving?.grams) opts.push({ label: `Whole pack (${p.quantity})`, g: whole });
  let grams = ps.grams || opts[0].g;
  const calc = () => {
    const f = grams / 100;
    return { kcal: p.per100.kcal * f, protein: p.per100.protein * f, carbs: p.per100.carbs * f, fat: p.per100.fat * f };
  };
  const draw = () => {
    const c = calc();
    pane.innerHTML = `
      <div class="card">
        <div class="row" style="align-items:flex-start">
          ${p.image ? `<img src="${esc(p.image)}" alt="" style="width:64px;height:64px;object-fit:contain;border-radius:10px;background:#fff">` : ""}
          <div class="grow"><h2 style="margin-bottom:2px">${esc(p.name)}</h2><div class="small muted">${esc([p.brand, p.quantity].filter(Boolean).join(" · "))}</div></div>
        </div>
        <div class="chips" style="margin-top:12px">${opts.map((o) => `<button class="chip ${Math.abs(o.g - grams) < 0.01 ? "on" : ""}" data-g="${o.g}">${esc(o.label)}</button>`).join("")}</div>
        <label>Amount (g or ml)<input id="grams" type="number" inputmode="decimal" value="${Math.round(grams * 10) / 10}"></label>
        <div class="grid3" style="text-align:center;margin:6px 0 12px">
          <div><div class="tiny">kcal</div><b class="num" style="font-size:22px">${k(c.kcal)}</b></div>
          <div><div class="tiny">Protein</div><b class="num">${Math.round(c.protein)} g</b></div>
          <div><div class="tiny">Carbs · Fat</div><b class="num">${Math.round(c.carbs)} · ${Math.round(c.fat)} g</b></div>
        </div>
        <button class="btn block" id="logPkg">Log it</button>
        <button class="btn ghost block" id="back" style="margin-top:8px">Back</button>
        <p class="tiny" style="margin-top:8px">Per 100 g: ${k(p.per100.kcal)} kcal · P ${Math.round(p.per100.protein)} · C ${Math.round(p.per100.carbs)} · F ${Math.round(p.per100.fat)}</p>
      </div>`;
    pane.querySelectorAll("[data-g]").forEach((b) => (b.onclick = () => { grams = Number(b.dataset.g); ps.grams = grams; draw(); }));
    pane.querySelector("#grams").onchange = (e) => { grams = Math.max(0, Number(e.target.value) || 0); ps.grams = grams; draw(); };
    pane.querySelector("#back").onclick = () => { ps.product = null; ps.grams = null; renderAdd(); };
    pane.querySelector("#logPkg").onclick = async () => {
      const c2 = calc();
      const r = await api("POST", "/api/foods", {
        day: state.day, meal: state.estimate.meal, name: p.brand ? `${p.name} (${p.brand})` : p.name,
        detail: `${Math.round(grams)} g`, kcal: Math.round(c2.kcal), protein: Math.round(c2.protein), carbs: Math.round(c2.carbs), fat: Math.round(c2.fat),
        source: "package", confidence: "high",
      }, { queue: true });
      invalidate();
      ps.product = null;
      ps.grams = null;
      toast(r?.queued ? "Saved offline" : `Logged ${k(c2.kcal)} kcal`);
      location.hash = "#/";
    };
  };
  draw();
}
