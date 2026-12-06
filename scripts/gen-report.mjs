// Builds docs/TEST-MATRIX.md from real result files. Usage: node scripts/gen-report.mjs  (after vitest --reporter=json and playwright)
import fs from "node:fs";
const vt = JSON.parse(fs.readFileSync("services/api/reports/vitest.json", "utf8"));
const pw = fs.existsSync("e2e/results.json") ? JSON.parse(fs.readFileSync("e2e/results.json", "utf8")) : null;
const results = []; // {title, file, status}
for (const f of vt.testResults) for (const t of f.assertionResults) results.push({ title: t.fullName, file: f.name.replace(/.*clothing-platform\//, ""), status: t.status === "passed" ? "PASS" : "FAIL" });
const walk = (s, file) => { for (const sp of s.specs ?? []) results.push({ title: sp.title, file: "e2e/" + file, status: sp.ok ? "PASS" : "FAIL" }); for (const c of s.suites ?? []) walk(c, file); };
if (pw) for (const s of pw.suites) walk(s, s.file);
const CAT = {
  AUTH: ["P1", "P2", "P3", "P4", ...Array.from({ length: 11 }, (_, i) => "N" + (i + 1))],
  CAT: ["P1", "P2", "P3", "P4", ...Array.from({ length: 6 }, (_, i) => "N" + (i + 1))],
  ORD: ["P1", "P2", "P3", "P4", ...Array.from({ length: 10 }, (_, i) => "N" + (i + 1))],
  PAY: ["P1", "P2", "P3", ...Array.from({ length: 14 }, (_, i) => "N" + (i + 1))],
  KFK: ["P1", "P2", "P3", ...Array.from({ length: 8 }, (_, i) => "N" + (i + 1))],
  NET: Array.from({ length: 13 }, (_, i) => "N" + (i + 1)),
  "E2E": ["P1", "N1", "N2", "N3", "N4", "N5"],
};
const NOT_APPLICABLE = { "NET-N6": "No user-review feature exists. Covered instead by escaping tests on email templates and product fields (NET-N6) - partial.", "NET-N9": "No file-upload feature exists, so there is no path to traverse (not implemented; nothing to test).", "NET-N1": "Needs real network namespaces / Docker. Only DB-role isolation is tested (NET-N1b). Compose topology provided but not executed here." };
const rows = []; let pass = 0, total = 0;
for (const [p, ids] of Object.entries(CAT)) for (const id of ids) {
  const key = `${p}-${id}`; const hits = results.filter((r) => new RegExp(`(^|[ >])${key}([a-z]?)( |$)`).test(r.title.replace(/^.*?> /, "") ) || r.title.includes(` ${key} `) || r.title.includes(`> ${key} `) || r.title.startsWith(key + " ") || r.title.includes(`${key}b `) || r.title.includes(`${key}a `));
  total++;
  if (!hits.length) { rows.push(`| ${key} | ${NOT_APPLICABLE[key] ? "(see note)" : "-"} | ${NOT_APPLICABLE[key] ? "NOT RUN" : "MISSING"} | ${NOT_APPLICABLE[key] ?? ""} |`); continue; }
  const ok = hits.every((h) => h.status === "PASS"); if (ok) pass++;
  rows.push(`| ${key} | ${[...new Set(hits.map((h) => h.file))].join(", ")} | ${ok ? "PASS" : "FAIL"} | ${NOT_APPLICABLE[key] ?? ""} |`);
}
const all = results.filter((r) => r.status === "PASS").length;
fs.writeFileSync("docs/TEST-MATRIX.md", `# Test catalog matrix (generated)\n\nCatalog IDs covered and passing: **${pass}/${total}**. Total executed tests: ${results.length} (${all} passed).\n\n| ID | Test file | Result | Note |\n|---|---|---|---|\n${rows.join("\n")}\n\nExtra (non-catalog) tests: TR-* state-machine compensations, RECON-1, ANL-*, contract tests.\n`);
console.log(`catalog ${pass}/${total}; tests ${all}/${results.length}`);
