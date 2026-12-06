export const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
export const money = (cents: number, cur = "USD") => new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(cents / 100);

/** Session lives in sessionStorage (tab-scoped). Production hardening: move refresh token into an httpOnly cookie via a Next route handler. */
const get = (k: string) => (typeof window === "undefined" ? null : sessionStorage.getItem(k));
export const session = {
  get access() { return get("at"); }, get refresh() { return get("rt"); },
  set(a: string, r: string) { sessionStorage.setItem("at", a); sessionStorage.setItem("rt", r); window.dispatchEvent(new Event("session")); },
  clear() { sessionStorage.removeItem("at"); sessionStorage.removeItem("rt"); window.dispatchEvent(new Event("session")); },
};
export class ApiError extends Error { constructor(public status: number, public code: string) { super(code); } }

async function raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (session.access) h.authorization = `Bearer ${session.access}`;
  return fetch(API + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}
export async function call<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  let r = await raw(method, path, body, headers);
  if (r.status === 401 && session.refresh && path !== "/auth/refresh") { // transparent refresh: cart (localStorage) survives, request is retried once
    const rr = await fetch(API + "/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: session.refresh }) });
    if (rr.ok) { const t = await rr.json(); session.set(t.accessToken, t.refreshToken); r = await raw(method, path, body, headers); } else session.clear();
  }
  const text = await r.text(); const json = text ? JSON.parse(text) : null;
  if (!r.ok) throw new ApiError(r.status, json?.error ?? "error");
  return json as T;
}

export interface CartLine { variantId: string; qty: number; name: string; slug: string; size: string; colour: string; priceCents: number }
export const cart = {
  read(): CartLine[] { try { return JSON.parse(localStorage.getItem("cart") ?? "[]"); } catch { return []; } },
  write(l: CartLine[]) { localStorage.setItem("cart", JSON.stringify(l)); window.dispatchEvent(new Event("cart")); },
  add(l: CartLine) { const c = cart.read(); const e = c.find((x) => x.variantId === l.variantId); if (e) e.qty = Math.min(10, e.qty + l.qty); else c.push(l); cart.write(c); },
  clear() { cart.write([]); },
};

/** Live order status over SSE (fetch streaming so the Authorization header can be sent), falling back to polling. */
export function watchOrder(id: string, on: (status: string) => void): () => void {
  const ac = new AbortController(); let stopped = false;
  (async () => {
    try {
      const r = await fetch(`${API}/orders/${id}/events`, { headers: { authorization: `Bearer ${session.access}` }, signal: ac.signal });
      const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = "";
      while (!stopped) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); for (const m of buf.matchAll(/"status":"([A-Z_]+)"/g)) on(m[1]!); buf = buf.slice(-200); }
    } catch { /* aborted or unsupported */ }
    while (!stopped) { await new Promise((r) => setTimeout(r, 3000)); try { on((await call("GET", `/orders/${id}`)).status); } catch { /* retry */ } }
  })();
  return () => { stopped = true; ac.abort(); };
}
