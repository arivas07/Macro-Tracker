import { auth, flushOutbox, watchOutbox } from "./api.js";
import { state, stopScanner, renderLogin, renderToday, renderAdd, renderWorkout, renderTrends, renderMe, toast, localDay } from "./views.js";
import { api } from "./api.js";

const routes = {
  "": ["today", renderToday],
  add: ["add", renderAdd],
  workout: ["workout", renderWorkout],
  trends: ["trends", renderTrends],
  me: ["me", renderMe],
};

let lastDay = localDay();

async function router() {
  stopScanner();
  const name = location.hash.replace(/^#\/?/, "").split("?")[0];
  if (name === "login" || !auth.token) {
    if (name !== "login") location.hash = "#/login";
    return renderLogin();
  }
  if (!state.me) {
    try {
      state.me = await api("GET", "/api/me");
    } catch (err) {
      if (err.status === 0) {
        document.getElementById("view").innerHTML = `<h1>Offline</h1><div class="card"><p>MacTrack needs a connection to load your data. Anything you log offline will sync once you're back.</p><button class="btn" onclick="location.reload()">Try again</button></div>`;
      }
      return;
    }
  }
  // Roll forward to the new day if the app was left open overnight.
  if (localDay() !== lastDay) {
    if (state.day === lastDay) state.day = localDay();
    lastDay = localDay();
  }
  const [tab, render] = routes[name] || routes[""];
  const tabs = document.getElementById("tabs");
  tabs.hidden = false;
  tabs.querySelectorAll("a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
  window.scrollTo(0, 0);
  try {
    await render();
  } catch (err) {
    console.error(err);
    toast(err.message || "Something went wrong.");
  }
}

window.addEventListener("hashchange", router);
document.getElementById("tabs").addEventListener("click", (e) => {
  // Tapping Today while on Today jumps back to the current date.
  const a = e.target.closest("a");
  if (a?.dataset.tab === "today" && (location.hash === "#/" || location.hash === "")) {
    state.day = localDay();
    router();
  }
});

watchOutbox((n) => {
  const b = document.getElementById("banner");
  b.hidden = n === 0;
  b.textContent = n ? `${n} change${n === 1 ? "" : "s"} saved offline. They'll sync when you're back online.` : "";
});
window.addEventListener("online", async () => {
  const n = await flushOutbox();
  if (n) {
    state.historyCache = null;
    toast(`Synced ${n} offline change${n === 1 ? "" : "s"}`);
    router();
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && localDay() !== lastDay) router();
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
flushOutbox().finally(router);
