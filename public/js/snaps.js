// Snap & go: photos are saved on the phone first, then estimated and logged
// in the background. Works offline; the queue survives closing the app.
import { api } from "./api.js";

const DB_NAME = "mactrack";
const STORE = "snaps";

function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  });
}

export const listSnaps = () => tx("readonly", (s) => s.getAll()).then((r) => (r || []).sort((a, b) => a.created - b.created));
const putSnap = (snap) => tx("readwrite", (s) => s.put(snap));
export const deleteSnap = (id) => tx("readwrite", (s) => s.delete(id));

let listeners = [];
export function onSnapsChange(fn) { listeners.push(fn); }
const changed = (info) => listeners.forEach((f) => f(info));

export async function addSnap({ day, meal, image, note, location }) {
  const snap = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, day, meal, image, note: note || "", location: location || null, created: Date.now(), status: "waiting", error: null };
  await putSnap(snap);
  changed({ type: "added", snap });
  processSnaps();
  return snap;
}

export async function retrySnap(id) {
  const snap = (await listSnaps()).find((s) => s.id === id);
  if (!snap) return;
  await putSnap({ ...snap, status: "waiting", error: null });
  changed({ type: "retry" });
  processSnaps();
}

let running = false;
export async function processSnaps() {
  if (running || !navigator.onLine) return;
  running = true;
  try {
    for (const snap of await listSnaps()) {
      if (snap.status === "failed") continue;
      await putSnap({ ...snap, status: "working" });
      changed({ type: "working", snap });
      try {
        const r = await api("POST", "/api/estimate", { image: snap.image, description: snap.note, meal: snap.meal, location: snap.location, force: true });
        if (!r.items.length) throw Object.assign(new Error(r.notes || "No food found in that photo."), { status: 422 });
        const items = r.items.map((i) => ({
          day: snap.day, meal: snap.meal, name: i.name, detail: i.portion, kcal: i.kcal,
          protein: i.protein_g, carbs: i.carbs_g, fat: i.fat_g, source: "photo", confidence: r.confidence,
        }));
        await api("POST", "/api/foods", { items });
        await deleteSnap(snap.id);
        changed({ type: "logged", snap, kcal: items.reduce((t, i) => t + i.kcal, 0), name: r.meal_name });
      } catch (err) {
        if (err.status === 0) {
          await putSnap({ ...snap, status: "waiting" });
          changed({ type: "offline" });
          break;
        }
        await putSnap({ ...snap, status: "failed", error: err.message });
        changed({ type: "failed", snap, error: err.message });
      }
    }
  } finally {
    running = false;
  }
}

// Mark snaps stuck in "working" (app closed mid-request) as waiting again.
export async function recoverSnaps() {
  for (const s of await listSnaps()) if (s.status === "working") await putSnap({ ...s, status: "waiting" });
}
