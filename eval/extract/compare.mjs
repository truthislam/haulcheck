// Compare live extraction results to answer_key.json.
// Usage: node compare.mjs samples/answer_key.json results.json
// results.json = [{kind, status, result, warnings, cost_usd_micros, error}]
import { readFileSync } from "node:fs";
const key = JSON.parse(readFileSync(process.argv[2], "utf8"));
const rows = JSON.parse(readFileSync(process.argv[3], "utf8"));
const get = (o, path) => path.split(".").reduce((v, p) =>
  v == null ? v : p === "count" && Array.isArray(v) ? v.length : v[p], o);
let ok = 0, n = 0;
for (const [kind, k] of Object.entries(key)) {
  const r = rows.find((x) => x.kind === kind);
  if (!r) { console.log(`${kind}: NO ROW`); continue; }
  const miss = [];
  for (const [path, want] of Object.entries(k.checks)) {
    n++;
    const got = get(r.result, path);
    const same = typeof want === "string"
      ? String(got ?? "").toLowerCase().includes(want.toLowerCase())
      : got === want;
    if (same) ok++; else miss.push(`${path}: want ${JSON.stringify(want)} got ${JSON.stringify(got)}`);
  }
  console.log(`${kind}: ${r.status} cost=${r.cost_usd_micros} warn=${JSON.stringify(r.warnings ?? [])}${r.error ? " err=" + r.error : ""}`);
  for (const m of miss) console.log("   MISS " + m);
}
console.log(`fields right: ${ok}/${n}`);
