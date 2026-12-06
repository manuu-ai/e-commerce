"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { call, session } from "../../lib/api";
export default function Login() {
  const r = useRouter(); const [mode, setMode] = useState<"in" | "up">("in"); const [email, setEmail] = useState(""); const [password, setPassword] = useState(""); const [msg, setMsg] = useState(""); const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setMsg("");
    try {
      if (mode === "up") { await call("POST", "/auth/register", { email, password }); setMsg("Account created (if the address was new). Signing you in..."); }
      const t = await call("POST", "/auth/login", { email, password }); session.set(t.accessToken, t.refreshToken); r.push("/shop");
    } catch (x: any) { setMsg(x.status === 429 ? "Too many attempts. Try again in a minute." : x.status === 423 ? "Account temporarily locked." : "Invalid email or password."); } finally { setBusy(false); }
  }
  return <form onSubmit={submit} style={{ maxWidth: 380, margin: "48px auto" }}><h1>{mode === "in" ? "Sign in" : "Create account"}</h1>
    <label>Email</label><input aria-label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
    <label>Password {mode === "up" && "(12+ characters)"}</label><input aria-label="Password" type="password" required minLength={mode === "up" ? 12 : 1} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "in" ? "current-password" : "new-password"} />
    {msg && <p className="err">{msg}</p>}<button className="btn" disabled={busy}>{mode === "in" ? "Sign in" : "Create account"}</button>
    <p><a href="#" onClick={(e) => { e.preventDefault(); setMode(mode === "in" ? "up" : "in"); }}>{mode === "in" ? "New here? Create an account" : "Have an account? Sign in"}</a></p></form>;
}
