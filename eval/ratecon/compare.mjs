// Run each sample rate con through several models with the SAME prompt/schema as extract-ratecon,
// score against answer_key.json, report accuracy + cost. Needs ANTHROPIC_API_KEY in env.
// Usage: node compare.mjs <samplesDir> [model ...]
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync } from 'fs';

const src = readFileSync('C:/Users/slave/tms/supabase/functions/extract-ratecon/index.ts', 'utf8');
// Pull the real schema + prompt out of the function so the test can't drift from production.
const head = src.slice(src.indexOf('const OPT ='), src.indexOf('const RS_SCHEMA')).replace(/: Record<string, \w+>/g, '');
const prompt = src.match(/const RC_PROMPT = `([\s\S]*?)`;/)[1];
const RC_SCHEMA = new Function(head + '; return RC_SCHEMA;')();

const PRICE = { 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.10, 0.50] };
const dir = process.argv[2];
const models = process.argv.length > 3 ? process.argv.slice(3) : Object.keys(PRICE);
const key = JSON.parse(readFileSync(`${dir}/answer_key.json`, 'utf8'));
const client = new Anthropic();

const norm = v => typeof v === 'string' ? v.toLowerCase().replace(/[^a-z0-9]/g, '') : v;
function get(r, path) {
  if (path === 'stops.count') return (r.stops ?? []).length;
  if (path === 'charges.sum_cents') return (r.charges ?? []).reduce((s, c) => s + (c.amount_cents ?? 0), 0);
  const p = path.split('.');
  if (p[0] === 'stops' && p[2] === 'city') return r.stops?.[+p[1]]?.address?.city;
  return p.reduce((o, k) => o?.[k], r);
}

const rows = [];
for (const model of models) {
  for (const name of Object.keys(key)) {
    const data = readFileSync(`${dir}/${name}.pdf`).toString('base64');
    const t0 = Date.now();
    const msg = await client.messages.stream({
      model, max_tokens: 16000, thinking: { type: 'adaptive' },
      output_config: { format: { type: 'json_schema', schema: RC_SCHEMA } },
      messages: [{ role: 'user', content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
        { type: 'text', text: prompt }] }],
    }).finalMessage();
    const secs = (Date.now() - t0) / 1000;
    const u = msg.usage, [pi, po] = PRICE[model];
    const usd = (u.input_tokens * pi + u.output_tokens * po) / 1e6;
    let ok = 0, misses = [];
    let r = {};
    try { r = JSON.parse(msg.content.filter(b => b.type === 'text').map(b => b.text).join(''), (_k, v) => (v === '' ? null : v)).result; } catch { misses.push('BAD JSON'); }
    for (const [f, want] of Object.entries(key[name])) {
      const got = get(r, f);
      if (norm(got ?? null) === norm(want) || (typeof want === 'number' && Number(got) === want)) ok++;
      else misses.push(`${f}: want ${JSON.stringify(want)} got ${JSON.stringify(got)}`);
    }
    const total = Object.keys(key[name]).length;
    rows.push({ model, name, score: `${ok}/${total}`, usd: +usd.toFixed(5), secs, in: u.input_tokens, out: u.output_tokens, stop: msg.stop_reason, misses, charges: r.charges, rate: r.rate });
    console.log(model, name, `${ok}/${total}`, `$${usd.toFixed(4)}`, `${secs}s`, misses.length ? misses.join(' | ') : '');
  }
}
writeFileSync(`${dir}/../results.json`, JSON.stringify(rows, null, 1));
for (const m of models) {
  const mr = rows.filter(x => x.model === m);
  const [ok, tot] = mr.reduce(([a, b], x) => { const [o, t] = x.score.split('/').map(Number); return [a + o, b + t]; }, [0, 0]);
  console.log(`TOTAL ${m}: ${ok}/${tot} fields, $${mr.reduce((s, x) => s + x.usd, 0).toFixed(4)} for ${mr.length} docs`);
}
