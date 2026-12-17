// Where you are right now, for AI estimates. GPS (with permission) is most
// accurate abroad; the network guess can show your home country when you are
// roaming on mobile data, so it is only the fallback.
import { api } from "./api.js";

const MODE_KEY = "mt_loc_mode"; // "gps" | "network" | "manual"
const CACHE_KEY = "mt_place";
const FRESH_MS = 30 * 60 * 1000;

export const placeMode = {
  get: () => localStorage.getItem(MODE_KEY) || "gps",
  set: (v) => { localStorage.setItem(MODE_KEY, v); localStorage.removeItem(CACHE_KEY); },
};

export function cachedPlace() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    return c && Date.now() - c.at < FRESH_MS ? c : null;
  } catch {
    return null;
  }
}

// Override for a few hours ("I'm actually in Kyoto").
export function setPlaceOverride(label) {
  if (!label) return localStorage.removeItem(CACHE_KEY);
  localStorage.setItem(CACHE_KEY, JSON.stringify({ label, source: "you", at: Date.now() + 3 * 60 * 60 * 1000 - FRESH_MS }));
}

let inflight = null;
export function detectPlace({ fallback } = {}) {
  const mode = placeMode.get();
  if (mode === "manual") return Promise.resolve(fallback ? { label: fallback, source: "profile" } : null);
  const c = cachedPlace();
  if (c) return Promise.resolve(c);
  inflight ||= (async () => {
    let place = null;
    if (mode === "gps") place = await fromGps().catch(() => null);
    if (!place) place = await fromNetwork().catch(() => null);
    if (place) localStorage.setItem(CACHE_KEY, JSON.stringify({ ...place, at: Date.now() }));
    return place || (fallback ? { label: fallback, source: "profile" } : null);
  })().finally(() => { inflight = null; });
  return inflight;
}

function fromGps() {
  if (!navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        try {
          const u = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${coords.latitude.toFixed(3)}&longitude=${coords.longitude.toFixed(3)}&localityLanguage=en`;
          const r = await fetch(u);
          const d = await r.json();
          const city = d.city || d.locality || d.principalSubdivision;
          const region = d.countryCode === "US" ? d.principalSubdivision : null;
          const label = [city, region !== city ? region : null, d.countryName].filter(Boolean).join(", ");
          resolve(label ? { label, source: "gps" } : null);
        } catch {
          resolve(null);
        }
      },
      () => resolve(null),
      { timeout: 8000, maximumAge: FRESH_MS, enableHighAccuracy: false }
    );
  });
}

async function fromNetwork() {
  const r = await api("GET", "/api/whereami");
  return r.label ? { label: r.label, source: "network" } : null;
}
