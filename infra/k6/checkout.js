// k6 run -e BASE=http://localhost:4000 infra/k6/checkout.js   (needs the dev stack: pnpm dev:all). LOAD-1/LOAD-2.
import http from "k6/http"; import { check, sleep } from "k6";
export const options = { scenarios: { browse: { executor: "ramping-vus", stages: [{ duration: "30s", target: 50 }, { duration: "1m", target: 50 }], exec: "browse" }, buy: { executor: "constant-arrival-rate", rate: 5, timeUnit: "1s", duration: "1m", preAllocatedVUs: 20, exec: "buy" } },
  thresholds: { "http_req_duration{scenario:browse}": ["p(95)<500"], "http_req_failed{scenario:browse}": ["rate<0.01"], "checks{scenario:buy}": ["rate>0.95"] } };
const B = __ENV.BASE || "http://localhost:4000"; const J = { headers: { "content-type": "application/json" } };
export function browse() { const r = http.get(`${B}/catalog/products`); check(r, { ok: (x) => x.status === 200 }); sleep(1); }
export function buy() {
  const email = `k6_${__VU}_${__ITER}_${Date.now()}@example.com`; http.post(`${B}/auth/register`, JSON.stringify({ email, password: "Passw0rd!long-k6" }), J);
  const t = http.post(`${B}/auth/login`, JSON.stringify({ email, password: "Passw0rd!long-k6" }), J).json("accessToken"); const h = { headers: { "content-type": "application/json", authorization: `Bearer ${t}` } };
  const p = http.get(`${B}/catalog/products/heavyweight-tee`).json(); const v = p.variants.find((x) => x.available > 0);
  http.put(`${B}/cart`, JSON.stringify({ items: [{ variantId: v.id, qty: 1 }] }), h);
  const c = http.post(`${B}/checkout`, JSON.stringify({ email, address: { name: "K", line1: "1", city: "Pune", postalCode: "411001", country: "IN" } }), { headers: { ...h.headers, "idempotency-key": `${__VU}-${__ITER}-${Date.now()}` } });
  check(c, { "checkout 200 or 409 (sold out)": (x) => x.status === 200 || x.status === 409 });
}
