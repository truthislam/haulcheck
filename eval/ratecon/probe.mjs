// Check that every extract-ratecon schema is accepted by the API, exactly as sent.
// Usage (key in the same command): ANTHROPIC_API_KEY=... node probe.mjs
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'fs';
const src = readFileSync('C:/Users/slave/tms/supabase/functions/extract-ratecon/index.ts', 'utf8');
const head = src.slice(src.indexOf('const OPT ='), src.indexOf('const RC_PROMPT')).replace(/: Record<string, \w+>/g, '');
const names = ['RC', 'RS', 'FR', 'FS', 'ER', 'SI', 'CD', 'FM'];
const schemas = new Function(head + '; return {' + names.map(n => `${n}: ${n}_SCHEMA`).join(',') + '};')();
const optCount = s => { let n = 0; const w = o => { if (o?.properties) for (const [k, v] of Object.entries(o.properties)) { if (!o.required.includes(k)) n++; w(v); } if (o?.items) w(o.items); }; w(s); return n; };
const client = new Anthropic();
let bad = 0;
for (const [name, s] of Object.entries(schemas)) {
  const schema = JSON.parse(JSON.stringify(s));
  try {
    await client.messages.create({ model: 'claude-haiku-5-5', max_tokens: 2000, output_config: { format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: 'Return an empty example.' }] });
    console.log(name, 'optional:', optCount(schema), 'OK');
  } catch (e) { bad++; console.log(name, 'optional:', optCount(schema), 'FAIL', e.status, e.error?.error?.message); }
}
process.exit(bad ? 1 : 0);
