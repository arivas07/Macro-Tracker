// Fetch wrapper with auth and an offline outbox for simple writes.
const TOKEN_KEY = "mt_token";
const OUTBOX_KEY = "mt_outbox";

export const auth = {
  get token() { return localStorage.getItem(TOKEN_KEY); },
  set token(v) { v ? localStorage.setItem(TOKEN_KEY, v) : localStorage.removeItem(TOKEN_KEY); },
};

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function api(method, path, body, { queue = false } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth.token) headers.authorization = `Bearer ${auth.token}`;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (err) {
    if (queue) {
      const box = outbox();
      box.push({ method, path, body });
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(box));
      onOutboxChange();
      return { queued: true };
    }
    throw new ApiError(0, "You're offline. Try again when you have a connection.");
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    if (res.status === 401 && path !== "/api/login") {
      auth.token = null;
      location.hash = "#/login";
    }
    throw new ApiError(res.status, data?.error || `Request failed (${res.status}).`);
  }
  return data;
}

export function outbox() {
  try { return JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]"); } catch { return []; }
}

let listeners = [];
export function watchOutbox(fn) { listeners.push(fn); fn(outbox().length); }
function onOutboxChange() { const n = outbox().length; listeners.forEach((f) => f(n)); }

export async function flushOutbox() {
  let box = outbox();
  if (!box.length || !auth.token) return 0;
  let sent = 0;
  while (box.length) {
    const item = box[0];
    try {
      await api(item.method, item.path, item.body);
    } catch (err) {
      if (err.status === 0) break; // still offline
      // Server rejected it: drop it so it does not block the rest.
    }
    box.shift();
    sent++;
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(box));
  }
  onOutboxChange();
  return sent;
}
