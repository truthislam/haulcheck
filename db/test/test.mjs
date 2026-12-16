// Smoke tests for schema.sql + rls.sql on embedded Postgres (PGlite).
// Usage: cd <dir with node_modules/@electric-sql/pglite> && node test.mjs C:/Users/slave/tms/db
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { readFileSync } from 'fs';

const dir = process.argv[2];
const db = new PGlite({ extensions: { citext, pgcrypto } });
let pass = 0, fail = 0;
const ok = (n, c = true) => { if (c) { pass++; console.log('PASS', n); } else bad(n, 'condition false'); };
const bad = (n, e) => { fail++; console.log('FAIL', n, e?.message ?? e); };
async function expectOk(n, sql, p) { try { const r = await db.query(sql, p); ok(n); return r; } catch (e) { bad(n, e); } }
async function expectErr(n, sql, p, re) { try { await db.query(sql, p); bad(n, 'no error'); } catch (e) { re.test(e.message) ? ok(n) : bad(n, e); } }
const one = async (sql, p) => (await db.query(sql, p)).rows[0];

// Supabase stand-ins
await db.exec(`create schema auth;
  create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
  create role authenticated; create role anon;`);
await db.exec(readFileSync(dir + '/schema.sql', 'utf8')); ok('schema.sql applies');
await db.exec(readFileSync(dir + '/rls.sql', 'utf8')); ok('rls.sql applies');
await db.exec(readFileSync(dir + '/ratecon.sql', 'utf8')); ok('ratecon.sql applies');
await db.exec(readFileSync(dir + '/app.sql', 'utf8')); ok('app.sql applies');
await db.exec(readFileSync(dir + '/books.sql', 'utf8')); ok('books.sql applies');
await db.exec(readFileSync(dir + '/ops.sql', 'utf8')); ok('ops.sql applies');
await db.exec(readFileSync(dir + '/billing.sql', 'utf8')); ok('billing.sql applies');
await db.exec(readFileSync(dir + '/settlements.sql', 'utf8')); ok('settlements.sql applies');
await db.exec(readFileSync(dir + '/fuel.sql', 'utf8')); ok('fuel.sql applies');
await db.exec(readFileSync(dir + '/compliance.sql', 'utf8')); ok('compliance.sql applies');
await db.exec(readFileSync(dir + '/reports.sql', 'utf8')); ok('reports.sql applies');
await db.exec(readFileSync(dir + '/team.sql', 'utf8')); ok('team.sql applies');
await db.exec(readFileSync(dir + '/driver.sql', 'utf8')); ok('driver.sql applies');
await db.exec(readFileSync(dir + '/tracking.sql', 'utf8')); ok('tracking.sql applies');
await db.exec(readFileSync(dir + '/search.sql', 'utf8')); ok('search.sql applies');
await db.exec(readFileSync(dir + '/parity.sql', 'utf8')); ok('parity.sql applies');
await db.exec(readFileSync(dir + '/integrations.sql', 'utf8')); ok('integrations.sql applies');
await db.exec(readFileSync(dir + '/copilot.sql', 'utf8')); ok('copilot.sql applies');
await db.exec(readFileSync(dir + '/brokerage.sql', 'utf8')); ok('brokerage.sql applies');
await db.exec(readFileSync(dir + '/operations.sql', 'utf8')); ok('operations.sql applies');
await db.exec(readFileSync(dir + '/events.sql', 'utf8')); ok('events.sql applies');
await db.exec(readFileSync(dir + '/eld.sql', 'utf8')); ok('eld.sql applies');
await db.exec(`grant usage on schema public, auth to authenticated, anon;
  grant all on all tables in schema public to authenticated;
  grant all on all sequences in schema public to authenticated;
  revoke all on org_integrations, subscriptions from authenticated, anon;`);

const U_OWNER = '00000000-0000-0000-0000-00000000000a', U_DRV = '00000000-0000-0000-0000-00000000000b',
      U_DRV2 = '00000000-0000-0000-0000-00000000000c', U_OTHER = '00000000-0000-0000-0000-00000000000d';
const org = (await one(`insert into organizations(name) values('Acme Trucking') returning id`)).id;
const org2 = (await one(`insert into organizations(name) values('Other Co') returning id`)).id;
await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner')`, [org, U_OWNER]);
const mDrv = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [org, U_DRV])).id;
const mDrv2 = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [org, U_DRV2])).id;
await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner')`, [org2, U_OTHER]);
const drv = (await one(`insert into drivers(org_id,member_id,first_name,last_name) values($1,$2,'Ana','Diaz') returning id`, [org, mDrv])).id;
const drv2 = (await one(`insert into drivers(org_id,member_id,first_name,last_name) values($1,$2,'Bo','Li') returning id`, [org, mDrv2])).id;
const truck = (await one(`insert into assets(org_id,kind,unit_number) values($1,'truck','101') returning id`, [org])).id;
await expectErr('duplicate unit number rejected', `insert into assets(org_id,kind,unit_number) values($1,'truck','101')`, [org], /duplicate/);
await expectOk('same unit # allowed for trailer', `insert into assets(org_id,kind,unit_number,equipment_type) values($1,'trailer','101','reefer')`, [org]);
const cust = (await one(`insert into customers(org_id,name,mc_number) values($1,'Big Broker','123456') returning id`, [org])).id;

// numbering
const n1 = (await one(`select next_number($1,'load','L-') n`, [org])).n;
const n2 = (await one(`select next_number($1,'load','L-') n`, [org])).n;
(n1 === 'L-1001' && n2 === 'L-1002') ? ok('next_number sequential per org') : bad('next_number', n1 + ',' + n2);
(await one(`select next_number($1,'load','L-') n`, [org2])).n === 'L-1001' ? ok('counters isolated per org') : bad('counter isolation');

const mkLoad = async (num) => (await one(
  `insert into loads(org_id,load_number,customer_id,status,linehaul_cents,fuel_surcharge_cents,loaded_miles,empty_miles,truck_id)
   values($1,$2,$3,'assigned',250000,30000,1000,80,$4) returning id`, [org, num, cust, truck])).id;
const load = await mkLoad(n1), load2 = await mkLoad(n2);
await expectOk('stops insert', `insert into load_stops(org_id,load_id,seq,type,name) values($1,$2,1,'pickup','Shipper'),($1,$2,2,'delivery','Receiver')`, [org, load]);
await expectErr('duplicate stop seq rejected', `insert into load_stops(org_id,load_id,seq,type) values($1,$2,1,'fuel')`, [org, load], /duplicate/);
await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, load, drv]);
await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, load2, drv2]);
await db.query(`update loads set status='in_transit' where id=$1`, [load]);
(await one(`select count(*)::int c from load_status_history where load_id=$1`, [load])).c === 1 ? ok('status change logged') : bad('status history');

// charges
const ct = (await one(`insert into charge_types(org_id,code,name) values($1,'DETENTION','Detention') returning id`, [org])).id;
await expectOk('customer accessorial', `insert into load_charges(org_id,load_id,charge_type_id,party,quantity,unit_rate_cents,amount_cents) values($1,$2,$3,'customer',2,5000,10000)`, [org, load, ct]);
await expectErr('driver charge needs payee', `insert into load_charges(org_id,load_id,party,unit_rate_cents,amount_cents) values($1,$2,'driver',5000,5000)`, [org, load], /check/);

// pay rules
const pp = (await one(`insert into pay_profiles(org_id,name) values($1,'Solo 62.5c') returning id`, [org])).id;
await expectOk('per-mile rule w/ fractional cents', `insert into pay_rules(org_id,pay_profile_id,kind,rate_cents) values($1,$2,'per_loaded_mile',62.5)`, [org, pp]);
await expectErr('pct rule requires pct', `insert into pay_rules(org_id,pay_profile_id,kind) values($1,$2,'revenue_pct')`, [org, pp], /check/);
await expectErr('non-pct rule rejects pct', `insert into pay_rules(org_id,pay_profile_id,kind,rate_cents,pct) values($1,$2,'per_stop',2500,0.1)`, [org, pp], /check/);

// settlements
const st = (await one(`insert into settlements(org_id,number,period_start,period_end,driver_id) values($1,'ST-1001','2026-11-02','2026-11-08',$2) returning id`, [org, drv])).id;
await expectOk('add line to draft', `insert into settlement_lines(org_id,settlement_id,direction,description,load_id,quantity,unit_rate_cents,amount_cents) values($1,$2,'earning','1000 loaded mi x 62.5c',$3,1000,62.5,62500)`, [org, st, load]);
await db.query(`update settlements set gross_cents=62500, deduction_cents=5000 where id=$1`, [st]);
Number((await one(`select net_cents from settlements where id=$1`, [st])).net_cents) === 57500 ? ok('net_cents generated') : bad('net');
await expectErr('settlement needs exactly one payee', `insert into settlements(org_id,number,period_start,period_end) values($1,'ST-X','2026-11-02','2026-11-08')`, [org], /check/);
await db.query(`update settlements set status='approved' where id=$1`, [st]);
await expectErr('approved: lines frozen', `insert into settlement_lines(org_id,settlement_id,direction,description,amount_cents) values($1,$2,'earning','sneaky',100)`, [org, st], /void and reissue/);
await expectErr('approved: totals frozen', `update settlements set gross_cents=1 where id=$1`, [st], /void and reissue/);
await expectErr('approved: cannot go back to draft', `update settlements set status='draft' where id=$1`, [st], /void and reissue/);
await expectOk('approved -> paid allowed', `update settlements set status='paid', paid_at=now(), payment_method='ach' where id=$1`, [st]);
await expectOk('paid -> void allowed', `update settlements set status='void' where id=$1`, [st]);
await expectOk('reissue via supersedes_id', `insert into settlements(org_id,number,period_start,period_end,driver_id,supersedes_id) values($1,'ST-1002','2026-11-02','2026-11-08',$2,$3)`, [org, drv, st]);

// invoice + payment
const inv = (await one(`insert into invoices(org_id,number,customer_id,subtotal_cents) values($1,'INV-1001',$2,290000) returning id`, [org, cust])).id;
const pay = await one(`insert into payments_received(org_id,customer_id,received_on,method,gross_cents,fee_cents) values($1,$2,'2026-11-10','factoring',290000,8700) returning id, net_cents`, [org, cust]);
Number(pay.net_cents) === 281300 ? ok('payment net after factoring fee') : bad('payment net');
await expectOk('apply payment', `insert into payment_applications(payment_id,invoice_id,org_id,amount_cents) values($1,$2,$3,290000)`, [pay.id, inv, org]);

// docs dedupe + extraction
await db.query(`insert into documents(org_id,type,storage_path,sha256,load_id) values($1,'rate_con','o/1.pdf','abc',$2)`, [org, load]);
await expectErr('same ratecon uploaded twice rejected', `insert into documents(org_id,type,storage_path,sha256) values($1,'rate_con','o/2.pdf','abc')`, [org], /duplicate/);
await db.query(`insert into documents(org_id,type,storage_path,load_id,visible_to_driver) values($1,'invoice','o/inv.pdf',$2,false)`, [org, load]);
await db.query(`insert into documents(org_id,type,storage_path,load_id) values($1,'bol','o/bol2.pdf',$2)`, [org, load2]);
await expectOk('extraction row', `insert into document_extractions(org_id,document_id,status,result,field_confidence) select org_id,id,'needs_review','{"linehaul_cents":250000}','{"linehaul_cents":0.97}' from documents where sha256='abc'`);

const pr = await one(`select * from load_profit where load_id=$1`, [load]);
Number(pr.revenue_cents) === 290000 ? ok('load_profit revenue = linehaul+fsc+accessorials') : bad('profit', JSON.stringify(pr));

// ---------- RLS as real users
const as = async (uid, fn) => {
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${uid}'`);
  try { return await fn(); } finally { await db.exec(`reset role; reset request.jwt.claim.sub`); }
};
const cnt = async (sql, p) => (await db.query(sql, p)).rows[0].c;

await as(U_OWNER, async () => {
  (await cnt(`select count(*)::int c from loads`)) === 2 ? ok('owner sees org loads') : bad('owner loads');
  (await cnt(`select count(*)::int c from organizations`)) === 1 ? ok('owner sees only own org') : bad('owner orgs');
  await expectOk('owner uses next_number (definer)', `select next_number($1,'invoice','INV-')`, [org]);
});
await as(U_OTHER, async () => {
  (await cnt(`select count(*)::int c from loads`)) === 0 ? ok('other tenant sees 0 loads') : bad('tenant leak');
  await expectErr('other tenant cannot insert into org', `insert into loads(org_id,load_number) values($1,'HACK')`, [org], /row-level security/);
});
await as(U_DRV, async () => {
  (await cnt(`select count(*)::int c from loads`)) === 1 ? ok('driver sees only own load') : bad('driver loads');
  (await cnt(`select count(*)::int c from load_stops`)) === 2 ? ok('driver sees own stops') : bad('driver stops');
  const dc = await cnt(`select count(*)::int c from documents`);
  dc === 1 ? ok('driver sees visible docs on own load only') : bad('driver docs', dc);
  (await cnt(`select count(*)::int c from drivers`)) === 1 ? ok('driver sees only self') : bad('driver drivers');
  (await cnt(`select count(*)::int c from settlements`)) === 0 ? ok('driver cannot see draft/void statements') : bad('driver settlements');
  (await cnt(`select count(*)::int c from invoices`)) === 0 ? ok('driver cannot see invoices') : bad('driver invoices');
  (await cnt(`select count(*)::int c from load_profit`)) === 1 ? ok('profit view respects RLS') : bad('view rls');
  await expectErr('driver cannot write stop events directly', `insert into stop_events(org_id,load_id,kind,occurred_at,source) values($1,$2,'arrived',now(),'gps')`, [org, load], /row-level security/);
  await expectErr('driver cannot post on another load', `insert into stop_events(org_id,load_id,kind,occurred_at) values($1,$2,'arrived',now())`, [org, load2], /row-level security/);
  await expectOk('driver uploads POD', `insert into documents(org_id,type,storage_path,load_id,source) values($1,'pod','o/pod.pdf',$2,'driver_app')`, [org, load]);
  await expectErr('driver cannot create loads', `insert into loads(org_id,load_number) values($1,'X')`, [org], /row-level security/);
});

// ---------- rate-con pipeline
const mkDoc = async (o, sha) => (await one(`insert into documents(org_id,type,storage_path,sha256) values($1,'rate_con','o/rc.pdf',$2) returning id`, [o, sha])).id;
const rcDoc = await mkDoc(org, 'aa'), rcDoc2 = await mkDoc(org, 'bb'), rcDocO = await mkDoc(org2, 'cc');
const mkEx = async (o, d) => (await one(`insert into document_extractions(org_id,document_id) values($1,$2) returning id`, [o, d])).id;
const ex1 = await mkEx(org, rcDoc), ex2 = await mkEx(org, rcDoc2), exO = await mkEx(org2, rcDocO);
await as(U_OWNER, () => expectErr('authenticated cannot claim jobs', `select * from claim_extraction_jobs()`, [], /permission denied/));
const claimed = (await db.query(`select id from claim_extraction_jobs(10)`)).rows.length;
claimed === 3 ? ok('worker claims queued jobs') : bad('claim', claimed);
(await db.query(`select id from claim_extraction_jobs(10)`)).rows.length === 0 ? ok('claimed jobs not re-claimed') : bad('reclaim');
const aiResult = { customer: { name: 'Big Broker LLC', mc_number: 'MC-123456' }, customer_ref: 'BB-777', po_numbers: ['PO1', 'PO2'],
  equipment_type: 'reefer', linehaul_cents: 240000, fuel_surcharge_cents: 25000, temp_min_f: 34, temp_max_f: 36,
  stops: [{ type: 'pickup', name: 'Farm Co', address: { city: 'Fresno', state: 'CA' }, appt_start: '2026-11-12T08:00:00Z', ref_number: 'PU9' },
          { type: 'delivery', name: 'Grocer DC', address: { city: 'Reno', state: 'NV' }, appt_start: '2026-11-13T06:00:00Z' }],
  charges: [{ code: 'detention', description: 'Detention 2h', quantity: 2, unit_rate_cents: 5000 }] };
await db.query(`update loads set customer_ref='NB-1' where id=$1`, [load2]);
const newBroker = { ...aiResult, customer: { name: 'New Broker', mc_number: '999' }, customer_ref: 'NB-1' };
for (const [id, res] of [[ex1, aiResult], [ex2, newBroker], [exO, aiResult]])
  await db.query(`select complete_extraction($1,$2,$3,$4,'claude-opus-5-5','rc-v1',41000)`, [id, res, { linehaul_cents: 0.97 }, ['check appt']]);
const e1 = await one(`select status, matched_customer_id m from document_extractions where id=$1`, [ex1]);
(e1.status === 'needs_review' && e1.m === cust) ? ok('complete -> needs_review, MC matched') : bad('complete', JSON.stringify(e1));
(await one(`select warnings w from document_extractions where id=$1`, [ex2])).w.some(x => /already on load/.test(x)) ? ok('duplicate customer_ref warned') : bad('dup warn');
await db.query(`update loads set customer_ref=null where id=$1`, [load2]);

const reviewed = { ...aiResult, linehaul_cents: 245000 };  // human corrected the rate
await as(U_DRV, () => expectErr('driver cannot accept extraction', `select create_load_from_extraction($1,$2)`, [ex1, reviewed], /not allowed/));
await as(U_OTHER, () => expectErr('other tenant cannot accept', `select create_load_from_extraction($1,$2)`, [ex1, reviewed], /not allowed/));
await as(U_OWNER, async () => {
  await expectErr('missing delivery rejected', `select create_load_from_extraction($1,$2)`, [ex1, { ...reviewed, stops: [reviewed.stops[0]] }], /pickup and one delivery/);
  const r = await expectOk('owner accepts extraction', `select create_load_from_extraction($1,$2) id`, [ex1, reviewed]);
  const lid = r?.rows[0].id;
  const L = await one(`select customer_id, source, status, linehaul_cents::int lh, po_numbers from loads where id=$1`, [lid]);
  (L.customer_id === cust && L.source === 'ratecon_ai' && L.status === 'booked' && L.lh === 245000 && L.po_numbers.length === 2)
    ? ok('load created from reviewed result') : bad('load', JSON.stringify(L));
  (await cnt(`select count(*)::int c from load_stops where load_id=$1`, [lid])) === 2 ? ok('stops created') : bad('stops');
  const C = await one(`select amount_cents::int a, charge_type_id t, from_document_id f from load_charges where load_id=$1`, [lid]);
  (C.a === 10000 && C.t && C.f === rcDoc) ? ok('charge created, type matched, doc linked') : bad('charge', JSON.stringify(C));
  (await one(`select load_id from documents where id=$1`, [rcDoc])).load_id === lid ? ok('document linked to load') : bad('doc link');
  const E = await one(`select status, reviewed_by, corrections from document_extractions where id=$1`, [ex1]);
  (E.status === 'accepted' && E.reviewed_by && Object.keys(E.corrections).join() === 'linehaul_cents')
    ? ok('extraction accepted with corrections diff') : bad('extraction', JSON.stringify(E));
  await expectErr('double accept rejected', `select create_load_from_extraction($1,$2)`, [ex1, reviewed], /expected needs_review/);
  const lid2 = (await one(`select create_load_from_extraction($1,$2) id`, [ex2, newBroker])).id;
  (await one(`select c.name from loads l join customers c on c.id=l.customer_id where l.id=$1`, [lid2])).name === 'New Broker'
    ? ok('unknown broker created as customer') : bad('new customer');
  await expectErr('cannot reject accepted', `select reject_extraction($1,'x')`, [ex1], /cannot reject/);
});
await as(U_OTHER, () => expectOk('org2 owner rejects own extraction', `select reject_extraction($1,'blurry')`, [exO]));
(await one(`select status from document_extractions where id=$1`, [exO])).status === 'rejected' ? ok('rejected status stored') : bad('reject');
await db.query(`update document_extractions set status='processing', attempts=3 where id=$1`, [exO]);
await db.query(`select fail_extraction($1,'boom')`, [exO]);
(await one(`select status from document_extractions where id=$1`, [exO])).status === 'failed' ? ok('fail after max attempts -> failed') : bad('fail');

// ---------- app.sql: onboarding + queue_ratecon
const U_NEW = '00000000-0000-0000-0000-0000000000ee';
let newOrg;
await as(U_NEW, async () => {
  newOrg = (await one(`select create_organization('New Haul LLC') id`)).id;
  newOrg ? ok('create_organization returns org') : bad('create org');
  (await cnt(`select count(*)::int c from organizations`)) === 1 ? ok('new owner sees own org') : bad('new org vis');
  (await cnt(`select count(*)::int c from charge_types`)) === 6 ? ok('charge types seeded') : bad('seed');
  await expectErr('second org blocked', `select create_organization('Again')`, [], /already a member/);
  const ex1 = (await one(`select queue_ratecon($1,$2,'rc.pdf','application/pdf',1000,'abc') id`, [newOrg, newOrg + '/ratecons/x.pdf'])).id;
  const ex2 = (await one(`select queue_ratecon($1,$2,'rc.pdf','application/pdf',1000,'abc') id`, [newOrg, newOrg + '/ratecons/y.pdf'])).id;
  ex1 && ex1 === ex2 ? ok('queue_ratecon dedupes by sha256') : bad('dedupe', ex1 + ' ' + ex2);
  (await one(`select status from document_extractions where id=$1`, [ex1])).status === 'queued' ? ok('queued') : bad('queued');
  await expectErr('path must start with org', `select queue_ratecon($1,'other/x.pdf',null,null,null,null)`, [newOrg], /must start with org/);
  await expectErr('cannot queue into other org', `select queue_ratecon($1,$2,null,null,null,null)`, [org, org + '/x.pdf'], /not allowed/);
});
await expectErr('anon cannot create org', `select create_organization('X')`, [], /not signed in/);

// ---------- books.sql: statement import, fuel import, Money Home
const eq = (n, got, want) => JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
await expectOk('weekly_flat pay rule', `insert into pay_rules(org_id,pay_profile_id,kind,rate_cents) values ($1,$2,'weekly_flat',200000)`, [org, pp]);
await expectErr('tax pct must be a fraction', `update organizations set tax_set_aside_pct = 2 where id = $1`, [org], /check/);
await expectErr('extraction kind is checked', `insert into document_extractions(org_id,document_id,kind) select org_id,id,'bogus' from documents limit 1`, [], /check/);
eq('existing loads default to broker income', (await one(`select income_source s from loads where id = $1`, [load])).s, 'broker');

const stmt = { period_start: '2026-11-02', period_end: '2026-11-08', trips: [
  { trip_id: 'T-111', date: '2026-11-03', origin: 'PDX9 Portland OR', destination: 'SEA8 Seattle WA', miles: 500, linehaul_cents: 120000, fuel_surcharge_cents: 15000 },
  { trip_id: 'T-222', date: '2026-11-05', origin: 'SEA8', destination: 'GEG1', miles: 400, linehaul_cents: 90000, other_cents: -2000, other_description: 'Late fee' } ] };
let exS, exS2, bkTruck;
await as(U_NEW, async () => {
  bkTruck = (await one(`insert into assets(org_id,kind,unit_number) values ($1,'truck','T1') returning id`, [newOrg])).id;
  exS = (await one(`select queue_document($1,'relay_statement',$2,'pay.csv','text/csv',900,'st1') id`, [newOrg, newOrg + '/statements/a.csv'])).id;
  exS2 = (await one(`select queue_document($1,'relay_statement',$2,'pay2.csv','text/csv',900,'st2') id`, [newOrg, newOrg + '/statements/b.csv'])).id;
  eq('queue_document stores the kind', (await one(`select e.kind k, d.type::text t from document_extractions e join documents d on d.id = e.document_id where e.id = $1`, [exS])), { k: 'relay_statement', t: 'relay_statement' });
  await expectErr('unknown kind rejected', `select queue_document($1,'invoice',$2,null,null,null,null)`, [newOrg, newOrg + '/x'], /unknown document kind/);
  await expectErr('statement not ready until read', `select create_loads_from_statement($1,$2)`, [exS, stmt], /expected needs_review/);
});
for (const id of [exS, exS2]) await db.query(`update document_extractions set status = 'processing' where id = $1`, [id]);
for (const id of [exS, exS2]) await db.query(`select complete_extraction($1,$2,$3,$4,'claude-opus-5-5','rs-v1',1000)`, [id, stmt, {}, []]);
await as(U_OTHER, () => expectErr('other org cannot accept statement', `select create_loads_from_statement($1,$2)`, [exS, stmt], /not allowed/));
await as(U_NEW, async () => {
  await expectErr('statement cannot go through the rate-con path', `select create_load_from_extraction($1,$2)`, [exS, stmt], /not a rate con/);
  await expectErr('trip needs an id', `select create_loads_from_statement($1,$2)`, [exS, { trips: [{ date: '2026-11-03', linehaul_cents: 1 }] }], /needs a trip id/);
  eq('statement -> loads', (await one(`select create_loads_from_statement($1,$2) r`, [exS, stmt])).r, { created: 2, skipped: 0, money_in_cents: 223000 });
  eq('relay loads are finished, paid, on the only truck', await one(`select count(*)::int n, bool_and(status='completed' and billing_status='paid' and income_source='relay' and truck_id=$2) good from loads where org_id=$1`, [newOrg, bkTruck]), { n: 2, good: true });
  eq('trip stops recorded', await cnt(`select count(*)::int c from load_stops where org_id=$1`, [newOrg]), 4);
  await expectErr('double accept rejected (statement)', `select create_loads_from_statement($1,$2)`, [exS, stmt], /expected needs_review/);
  const again = { ...stmt, trips: [stmt.trips[0], { trip_id: 'T-333', date: '2026-11-12', linehaul_cents: 50000 }] };
  eq('overlapping statement skips known trips', (await one(`select create_loads_from_statement($1,$2) r`, [exS2, again])).r, { created: 1, skipped: 1, money_in_cents: 50000 });
  await expectErr('relay trip id is unique per org', `insert into loads(org_id,load_number,income_source,customer_ref,linehaul_cents) values ($1,'X-1','relay','T-111',1)`, [newOrg], /unique|duplicate/);

  const rows = [
    { txn_id: 'A1', purchased_at: '2026-11-03T15:00:00Z', state: 'or', city: 'Troutdale', vendor: 'TA', gallons: 100, total_cents: 40000, discount_cents: 1000 },
    { purchased_at: '2026-11-05T15:00:00Z', state: 'WA', gallons: 80, total_cents: 30000, unit: 't1' },
    { txn_id: 'A3', purchased_at: '2026-11-05T15:00:00Z', state: 'Wash', gallons: 80, total_cents: 30000 } ];
  const r1 = (await one(`select import_fuel_rows($1,null,'EFS',$2) r`, [newOrg, JSON.stringify(rows)])).r;
  eq('fuel import: good rows in, bad row reported', [r1.inserted, r1.duplicates, r1.invalid.length, r1.invalid[0]?.row, r1.spent_cents], [2, 0, 1, 3, 69000]);
  const r2 = (await one(`select import_fuel_rows($1,$2,'efs',$3) r`, [newOrg, bkTruck, JSON.stringify(rows)])).r;
  eq('fuel import twice stores nothing new', [r2.inserted, r2.duplicates], [0, 2]);
  await expectErr('fuel import: truck must be in org', `select import_fuel_rows($1,$2,'efs','[]')`, [newOrg, truck], /truck not in org/);
  await expectOk('repair expense', `insert into expenses(org_id,category,amount_cents,spent_on) values ($1,'repairs',20000,'2026-11-04')`, [newOrg]);

  const m = (await one(`select money_summary($1,'2026-11-02','2026-11-08') r`, [newOrg])).r;
  eq('money summary totals', [m.money_in_cents, m.money_out_cents, m.profit_cents, Number(m.miles), m.loads], [223000, 89000, 134000, 900, 2]);
  eq('money summary per-mile and set-aside', [Number(m.cost_per_mile_cents), Number(m.tax_set_aside_cents), Number(m.tax_set_aside_pct)], [98.9, 33500, 0.25]);
  eq('money out by category', m.by_category.filter(c => c.direction === 'out').map(c => [c.category, c.amount_cents]), [['fuel', 69000], ['repairs', 20000]]);
  await expectOk('owner sets tax set-aside', `select set_tax_set_aside($1, 0.3)`, [newOrg]);
  eq('set-aside follows the setting', Number((await one(`select money_summary($1,'2026-11-02','2026-11-08') r`, [newOrg])).r.tax_set_aside_cents), 40200);
  await expectErr('set-aside must be 0..1', `select set_tax_set_aside($1, 1.5)`, [newOrg], /between 0 and 1/);
  eq('IFTA gallons by state', (await db.query(`select state, gallons::float g from ifta_quarterly where org_id=$1 and gallons > 0 order by state`, [newOrg])).rows, [{ state: 'OR', g: 100 }, { state: 'WA', g: 80 }]);
});
await as(U_OTHER, async () => {
  await expectErr('other org cannot read money summary', `select money_summary($1,'2026-11-02','2026-11-08')`, [newOrg], /not allowed/);
  await expectErr('other org cannot import fuel', `select import_fuel_rows($1,null,'efs','[]')`, [newOrg], /not allowed/);
  await expectErr('other org cannot change set-aside', `select set_tax_set_aside($1, 0.1)`, [newOrg], /not allowed/);
  eq('ledger hidden from other orgs', await cnt(`select count(*)::int c from money_ledger where org_id=$1`, [newOrg]), 0);
  eq('IFTA hidden from other orgs', await cnt(`select count(*)::int c from ifta_quarterly where org_id=$1`, [newOrg]), 0);
});
await as(U_DRV, () => expectErr('driver cannot read money summary', `select money_summary($1,'2026-11-02','2026-11-08')`, [org], /not allowed/));
// ---------- ops.sql: manual loads, stop editing, double booking
const stopsJ = (extra = []) => JSON.stringify({ customer_id: cust, linehaul_cents: 180000, truck_id: truck,
  stops: [{ type: 'pickup', name: 'A', appt_start: '2026-12-01T08:00Z' }, ...extra, { type: 'delivery', name: 'B', appt_start: '2026-12-02T08:00Z' }],
  charges: [{ code: 'lumper', quantity: 1, amount_cents: 7500, description: 'lumper' }] });
let mLoad;
await as(U_OWNER, async () => {
  mLoad = (await one(`select create_load($1,$2::jsonb) id`, [org, stopsJ([{ type: 'fuel', name: 'F' }])])).id;
  eq('manual load is booked, numbered, manual', await one(`select status::text, source, load_number like 'L-%' numbered, linehaul_cents::int c from loads where id=$1`, [mLoad]), { status: 'booked', source: 'manual', numbered: true, c: 180000 });
  eq('manual load has 3 stops in order', (await db.query(`select name from load_stops where load_id=$1 order by seq`, [mLoad])).rows.map(r => r.name).join(''), 'AFB');
  eq('manual load charge saved', await cnt(`select amount_cents::int c from load_charges where load_id=$1`, [mLoad]), 7500);
  await expectErr('manual load needs a delivery', `select create_load($1,'{"linehaul_cents":1,"stops":[{"type":"pickup"}]}'::jsonb)`, [org], /pickup and one delivery/);
  await expectErr('manual load in a foreign org rejected', `select create_load($1,$2::jsonb)`, [org2, stopsJ()], /not allowed/);
  await expectErr('manual load: foreign truck rejected', `select create_load($1,$2::jsonb)`, [org, JSON.stringify({ ...JSON.parse(stopsJ()), truck_id: cust })], /truck not in org/);
  const [A, F, B] = (await db.query(`select id from load_stops where load_id=$1 order by seq`, [mLoad])).rows;
  await expectOk('save stops reorders + adds', `select save_load_stops($1,$2::jsonb)`, [mLoad, JSON.stringify([
    { id: A.id, type: 'pickup', name: 'A' }, { type: 'pickup', name: 'A2' }, { id: B.id, type: 'delivery', name: 'B' }])]);
  eq('stops after save', (await db.query(`select name from load_stops where load_id=$1 order by seq`, [mLoad])).rows.map(r => r.name).join(''), 'AA2B');
  eq('kept stop keeps its id', await cnt(`select seq c from load_stops where id=$1`, [B.id]), 3);
  eq('dropped stop is gone', await cnt(`select count(*)::int c from load_stops where id=$1`, [F.id]), 0);
  await expectErr('save stops still needs a delivery', `select save_load_stops($1,$2::jsonb)`, [mLoad, JSON.stringify([{ id: A.id, type: 'pickup' }])], /pickup and one delivery/);
  await expectErr('save stops rejects a stop from another load', `select save_load_stops($1,$2::jsonb)`, [mLoad, JSON.stringify([{ id: A.id, type: 'pickup' }, { id: (await one(`select id from load_stops where load_id<>$1 limit 1`, [mLoad])).id, type: 'delivery' }])], /stop not on this load/);
  await expectOk('save stops with times again', `select save_load_stops($1,$2::jsonb)`, [mLoad, JSON.stringify([
    { id: A.id, type: 'pickup', name: 'A', appt_start: '2026-12-01T08:00Z' }, { id: B.id, type: 'delivery', name: 'B', appt_start: '2026-12-02T08:00Z' }])]);
  const m2 = (await one(`select create_load($1,$2::jsonb) id`, [org, stopsJ()])).id;
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, mLoad, drv]);
  eq('double booking found', await cnt(`select count(*)::int c from driver_conflicts($1,$2)`, [m2, drv]), 1);
  eq('no clash for other driver', await cnt(`select count(*)::int c from driver_conflicts($1,$2)`, [m2, drv2]), 0);
});
await as(U_OTHER, () => expectErr('other org cannot edit stops', `select save_load_stops($1,'[]'::jsonb)`, [mLoad], /not allowed/));
await as(U_DRV, () => expectErr('driver cannot make loads', `select create_load($1,$2::jsonb)`, [org, stopsJ()], /not allowed/));

// ---------- billing.sql: invoices, payments, A/R
await as(U_OWNER, async () => {
  await expectErr('cannot invoice an undelivered load', `select create_invoice($1,array[$2]::uuid[])`, [org, mLoad], /only delivered/);
  await db.query(`update loads set status='delivered', fuel_surcharge_cents=20000 where id=$1`, [mLoad]);
  const inv = (await one(`select create_invoice($1,array[$2]::uuid[]) id`, [org, mLoad])).id;
  eq('invoice total = linehaul + fuel + lumper', await one(`select number like 'INV-%' n, status::text, total_cents::int t, due_on - issued_on d from invoices where id=$1`, [inv]), { n: true, status: 'draft', t: 207500, d: 30 });
  eq('invoice has 3 lines', await cnt(`select count(*)::int c from invoice_lines where invoice_id=$1`, [inv]), 3);
  eq('load is invoiced', await cnt(`select billing_status::text c from loads where id=$1`, [mLoad]), 'invoiced');
  await expectErr('load cannot be invoiced twice', `select create_invoice($1,array[$2]::uuid[])`, [org, mLoad], /not billed yet/);
  await expectErr('payment must add up', `select record_payment($1,$2,null,'ach','x',100000,0,0,$3::jsonb)`, [org, cust, JSON.stringify([{ invoice_id: inv, amount_cents: 90000 }])], /add up/);
  await expectErr('cannot overpay an invoice', `select record_payment($1,$2,null,'ach','x',300000,0,0,$3::jsonb)`, [org, cust, JSON.stringify([{ invoice_id: inv, amount_cents: 300000 }])], /balance/);
  const p1 = (await one(`select record_payment($1,$2,'2026-12-20','check','1001',100000,0,0,$3::jsonb) id`, [org, cust, JSON.stringify([{ invoice_id: inv, amount_cents: 100000 }])])).id;
  eq('partial payment', await one(`select status::text, paid_cents::int p from invoices where id=$1`, [inv]), { status: 'partially_paid', p: 100000 });
  await expectErr('cannot void with payments', `select void_invoice($1)`, [inv], /payments first/);
  await expectOk('short pay closes invoice', `select record_payment($1,$2,null,'ach','y',100000,0,0,$3::jsonb)`, [org, cust, JSON.stringify([{ invoice_id: inv, amount_cents: 100000, short_pay_reason: 'lumper not approved' }])]);
  eq('short-paid invoice is paid, load short_paid', await one(`select i.status::text s, l.billing_status::text b from invoices i, loads l where i.id=$1 and l.id=$2`, [inv, mLoad]), { s: 'paid', b: 'short_paid' });
  await expectOk('delete a payment', `select delete_payment($1)`, [p1]);
  eq('short pay still closes after deleting the other payment', await one(`select status::text, paid_cents::int p from invoices where id=$1`, [inv]), { status: 'paid', p: 100000 });
  const m3 = (await one(`select create_load($1,$2::jsonb) id`, [org, stopsJ()])).id;
  await db.query(`update loads set status='delivered' where id=$1`, [m3]);
  const inv2 = (await one(`select create_invoice($1,array[$2]::uuid[]) id`, [org, m3])).id;
  await expectOk('void unpaid invoice', `select void_invoice($1)`, [inv2]);
  eq('voided load is ready again', await cnt(`select billing_status::text c from loads where id=$1`, [m3]), 'ready');
  await expectOk('re-invoice after void', `select create_invoice($1,array[$2]::uuid[])`, [org, m3]);
  eq('A/R equals open invoice balances', await cnt(`select sum(total_cents)::int c from ar_aging($1)`, [org]), await cnt(`select sum(total_cents-paid_cents)::int c from invoices where org_id=$1 and status not in ('paid','void')`, [org]));
});
await as(U_DRV, () => expectErr('driver cannot invoice', `select create_invoice($1,array[$2]::uuid[])`, [org, mLoad], /not allowed/));
await as(U_OTHER, () => expectErr('other org cannot record payment', `select record_payment($1,null,null,'ach','',1,0,0,'[]'::jsonb)`, [org], /not allowed/));

// ---------- settlements.sql: driver pay, commission, approve/pay/void, disputes
const U_SAM = '00000000-0000-0000-0000-00000000000e', U_DISP = '00000000-0000-0000-0000-00000000000f';
const mSam = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [org, U_SAM])).id;
const ppO = (await one(`insert into pay_profiles(org_id,name) values($1,'O/O 62.5c') returning id`, [org])).id;
await db.query(`insert into pay_rules(org_id,pay_profile_id,kind,rate_cents,free_units,effective_from) values
  ($1,$2,'per_loaded_mile',62.5,null,'2026-01-01'),($1,$2,'per_stop',2500,2,'2026-01-01')`, [org, ppO]);
const sam = (await one(`insert into drivers(org_id,member_id,first_name,last_name,employment_type,pay_profile_id)
  values($1,$2,'Sam','Owner','owner_operator',$3) returning id`, [org, mSam, ppO])).id;
const mkDone = async (num, stops, day) => {
  const id = (await one(`insert into loads(org_id,load_number,customer_id,status,linehaul_cents,fuel_surcharge_cents,loaded_miles,empty_miles,truck_id)
    values($1,$2,$3,'delivered',250000,30000,1000,80,$4) returning id`, [org, num, cust, truck])).id;
  for (let i = 0; i < stops.length; i++) await db.query(`insert into load_stops(org_id,load_id,seq,type,name,arrived_at,departed_at)
    values($1,$2,$3,$4,$5,$6::timestamptz - interval '2 hours',$6::timestamptz)`, [org, id, i + 1, stops[i], 'S' + i, day + 'T12:00Z']);
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, id, sam]);
  return id;
};
const s1 = await mkDone('S-1', ['pickup', 'pickup', 'delivery'], '2026-11-05');
const s2 = await mkDone('S-2', ['pickup', 'delivery'], '2026-11-12');
await db.query(`insert into load_charges(org_id,load_id,charge_type_id,party,payee_driver_id,quantity,unit_rate_cents,amount_cents) values($1,$2,$3,'driver',$4,2,2500,5000)`, [org, s1, ct, sam]);
await db.query(`insert into expenses(org_id,category,amount_cents,spent_on,driver_id,driver_paid,vendor) values($1,'tolls',4200,'2026-11-10',$2,true,'PA Turnpike')`, [org, sam]);
await db.query(`insert into expenses(org_id,category,amount_cents,spent_on,driver_id,charge_to_driver,vendor) values($1,'cash_advance',20000,'2026-11-10',$2,true,'Comchek')`, [org, sam]);
await db.query(`insert into fuel_purchases(org_id,truck_id,driver_id,purchased_at,state,city,gallons,total_cents,discount_cents,card_provider) values($1,$2,$3,'2026-11-10T15:00Z','OH','Toledo',100,40000,3000,'efs')`, [org, truck, sam]);
const esc = (await one(`insert into recurring_items(org_id,driver_id,kind,description,amount_cents,balance_target_cents,balance_cents,starts_on) values($1,$2,'escrow','Escrow',10000,250000,245000,'2026-01-01') returning id`, [org, sam])).id;
await db.query(`insert into recurring_items(org_id,driver_id,kind,description,pct,starts_on) values($1,$2,'dispatch_fee','Dispatch fee 10%',0.10,'2026-01-01')`, [org, sam]);
const tot = (id) => one(`select status::text s, gross_cents::int g, reimbursement_cents::int r, deduction_cents::int d, net_cents::int n from settlements where id=$1`, [id]);
let ss, ss2;
await as(U_SAM, async () => eq('driver sees no settlement drafts', await cnt(`select count(*)::int c from settlements`), 0));
await as(U_OWNER, async () => {
  ss = (await one(`select build_settlement($1,$2,'2026-11-09','2026-11-15') id`, [org, sam])).id;
  eq('O/O statement totals', await tot(ss), { s: 'draft', g: 132500, r: 4200, d: 75250, n: 61450 });
  eq('statement lines', (await db.query(`select description d, amount_cents::int a from settlement_lines where settlement_id=$1 order by direction, amount_cents desc, description`, [ss])).rows.map(r => r.d + '=' + r.a), [
    'Load S-1 · Loaded miles=62500', 'Load S-2 · Loaded miles=62500', 'Detention · load S-1=5000', 'Load S-1 · Extra stops=2500',
    'Tolls · PA Turnpike=4200',
    'Fuel · EFS · Toledo, OH=37000', 'Cash Advance · Comchek=20000', 'Dispatch fee 10%=13250', 'Escrow=5000']);
  eq('stop pay trace explains itself', (await one(`select calc_trace->>'text' t from settlement_lines where settlement_id=$1 and description like '%Extra stops'`, [ss])).t, '1 paid stops (3 − 2 free) × $25.00');
  eq('escrow capped at target', (await one(`select calc_trace->>'text' t from settlement_lines where settlement_id=$1 and recurring_item_id=$2`, [ss, esc])).t, '1 × $100.00 weekly · $2,500.00 of $2,500.00 after this');
  eq('expenses and fuel marked settled', await cnt(`select (select count(*) from expenses where driver_id=$1 and settled_line_id is null)::int + (select count(*) from fuel_purchases where driver_id=$1 and settled_line_id is null)::int c`, [sam]), 0);
  const again = (await one(`select build_settlement($1,$2,'2026-11-09','2026-11-15') id`, [org, sam])).id;
  eq('rebuild pays nothing twice', await cnt(`select count(*)::int c from settlement_lines where settlement_id=$1`, [again]), 0);
  await expectErr('cannot pay a draft', `select pay_settlement($1,'ach')`, [again], /approve the settlement/);
  await expectErr('cannot void a draft', `select void_settlement($1)`, [again], /just be deleted/);
  await expectOk('delete empty draft', `select delete_settlement($1)`, [again]);
  const ln = (await one(`select add_settlement_line($1,'deduction','ELD',1500,'eld',null,null) id`, [ss])).id;
  eq('hand line moves net', (await tot(ss)).n, 59950);
  await expectErr('line needs an amount', `select add_settlement_line($1,'deduction','X',0,null,null,null)`, [ss], /more than zero/);
  await expectErr('line needs a description', `select add_settlement_line($1,'earning','  ',100,null,null,null)`, [ss], /what the line is for/);
  await expectOk('remove hand line', `select remove_settlement_line($1)`, [ln]);
  eq('net back after remove', (await tot(ss)).n, 61450);
  await expectOk('approve', `select approve_settlement($1)`, [ss]);
  eq('escrow balance moves on approve', await cnt(`select balance_cents::int c from recurring_items where id=$1`, [esc]), 250000);
  await expectErr('approved is frozen (add)', `select add_settlement_line($1,'earning','Bonus',100,null,null,null)`, [ss], /void and reissue/);
  await expectErr('approved is frozen (direct update)', `update settlement_lines set amount_cents=1 where settlement_id=$1`, [ss], /.+/);
  await expectErr('approved cannot be deleted', `select delete_settlement($1)`, [ss], /only a draft/);
  await expectErr('approve twice', `select approve_settlement($1)`, [ss], /already approved/);
});
const mileLine = (await one(`select id from settlement_lines where settlement_id=$1 and load_id=$2 and description like '%Loaded miles'`, [ss, s2])).id;
await as(U_SAM, async () => {
  eq('driver sees approved statement only', await cnt(`select count(*)::int c from settlements`), 1);
  eq('driver sees its lines', await cnt(`select count(*)::int c from settlement_lines`), 9);
  await expectOk('driver disputes a line', `select set_line_dispute($1,true,'S-2 was 1040 mi')`, [mileLine]);
  await expectErr('driver cannot approve', `select approve_settlement($1)`, [ss], /not allowed/);
});
await as(U_DRV, () => expectErr('other driver cannot dispute', `select set_line_dispute($1,true,'x')`, [mileLine], /not allowed/));
eq('dispute saved on frozen statement', await one(`select disputed, dispute_note n from settlement_lines where id=$1`, [mileLine]), { disputed: true, n: 'S-2 was 1040 mi' });
await as(U_OWNER, async () => {
  await expectOk('pay by ACH', `select pay_settlement($1,'ach','ACH-55','2026-11-16')`, [ss]);
  eq('paid', await one(`select status::text s, payment_method::text m, payment_ref r from settlements where id=$1`, [ss]), { s: 'paid', m: 'ach', r: 'ACH-55' });
  ss2 = (await one(`select void_settlement($1,true,'wrong miles') id`, [ss])).id;
  eq('old statement void', (await tot(ss)).s, 'void');
  eq('escrow reversed by void', await cnt(`select balance_cents::int c from recurring_items where id=$1`, [esc]), 245000);
  eq('reissue rebuilds the same math', await tot(ss2), { s: 'draft', g: 132500, r: 4200, d: 75250, n: 61450 });
  eq('reissue points back', await cnt(`select supersedes_id c from settlements where id=$1`, [ss2]), ss);
  await expectErr('void line cannot be disputed', `select set_line_dispute($1,false,null)`, [mileLine], /settlement is void/);
  await expectErr('void twice', `select void_settlement($1)`, [ss], /already void/);
});
// dispatcher commission
const ppD = (await one(`insert into pay_profiles(org_id,name) values($1,'Dispatch 5%') returning id`, [org])).id;
await db.query(`insert into pay_rules(org_id,pay_profile_id,kind,pct,pct_basis,effective_from) values($1,$2,'commission_pct',0.05,'linehaul','2026-01-01')`, [org, ppD]);
const mDisp = (await one(`insert into members(org_id,user_id,role,pay_profile_id) values($1,$2,'dispatcher',$3) returning id`, [org, U_DISP, ppD])).id;
await db.query(`update loads set dispatcher_id=$1 where id in ($2,$3)`, [mDisp, s1, s2]);
await as(U_OWNER, async () => {
  const cs = (await one(`select build_commission_settlement($1,$2,'2026-11-09','2026-11-15') id`, [org, mDisp])).id;
  eq('commission 5% of linehaul on 2 loads', (await tot(cs)).g, 25000);
  eq('commission rebuild is empty', (await tot((await one(`select build_commission_settlement($1,$2,'2026-11-09','2026-11-15') id`, [org, mDisp])).id)).g, 0);
  await expectErr('commission needs a profile', `select build_commission_settlement($1,$2,'2026-11-09','2026-11-15')`, [org, mDrv2], /pay profile first/);
  await expectErr('period must make sense', `select build_settlement($1,$2,'2026-11-15','2026-11-09')`, [org, sam], /pick a pay period/);
});
await as(U_DISP, async () => {
  await expectErr('dispatcher cannot build pay', `select build_settlement($1,$2,'2026-11-09','2026-11-15')`, [org, sam], /not allowed/);
  const pend = (await db.query(`select * from pay_pending($1,'2026-11-15')`, [org])).rows.find(r => r.driver_id === sam);
  eq('pay_pending row for Sam', pend && [pend.has_profile, pend.loads, pend.expenses, pend.open_drafts], [true, 0, 0, 1]);
});
await as(U_OTHER, () => expectErr('other org cannot build pay', `select build_settlement($1,$2,'2026-11-09','2026-11-15')`, [org, sam], /not allowed/));

// ---------- fuel.sql: expenses, fuel, IFTA, per diem
const t6 = (await one(`insert into assets(org_id,kind,unit_number) values($1,'truck','601') returning id`, [org])).id;
const trl6 = (await one(`insert into assets(org_id,kind,unit_number) values($1,'trailer','T601') returning id`, [org])).id;
let exA, exD, fuelA;
await as(U_OWNER, async () => {
  exA = (await one(`select save_expense($1,null,$2) id`, [org, { category: 'repairs', amount_cents: 45000, spent_on: '2026-07-03', asset_id: t6, vendor: 'TA Truck Service' }])).id;
  eq('expense saved', await one(`select amount_cents::int a, category::text c, created_by is not null b from expenses where id=$1`, [exA]), { a: 45000, c: 'repairs', b: true });
  await expectErr('expense needs amount', `select save_expense($1,null,$2)`, [org, { amount_cents: 0, spent_on: '2026-07-03' }], /more than zero/);
  await expectErr('expense needs day', `select save_expense($1,null,$2)`, [org, { amount_cents: 100 }], /day it was spent/);
  await expectErr('expense driver must be in org', `select save_expense($1,null,$2)`, [org, { amount_cents: 100, spent_on: '2026-07-03', driver_id: '00000000-0000-0000-0000-000000000099' }], /driver not in org/);
  await expectOk('expense edit', `select save_expense($1,$2,$3)`, [org, exA, { category: 'repairs', amount_cents: 47000, spent_on: '2026-07-03', asset_id: t6 }]);
});
eq('a settlement line exists to pin to', await cnt(`select count(*)::int c from settlement_lines`) > 0, true);
await db.query(`update expenses set settled_line_id=(select id from settlement_lines limit 1) where id=$1`, [exA]);
await as(U_OWNER, async () => {
  await expectErr('settled expense frozen', `select save_expense($1,$2,$3)`, [org, exA, { amount_cents: 1, spent_on: '2026-07-03' }], /void the settlement/);
  await expectErr('settled expense not deletable', `select delete_expense($1)`, [exA], /void the settlement/);
});
await as(U_DRV, async () => {
  exD = (await one(`select save_expense($1,null,$2) id`, [org, { category: 'tolls', amount_cents: 1850, spent_on: '2026-07-04', driver_paid: true, charge_to_driver: true }])).id;
  eq('driver expense is own, cannot charge self', await one(`select driver_id=$2 mine, charge_to_driver c, driver_paid p from expenses where id=$1`, [exD, drv]), { mine: true, c: false, p: true });
  await expectErr('driver cannot file for another driver', `select save_expense($1,null,$2)`, [org, { amount_cents: 100, spent_on: '2026-07-04', driver_id: drv2 }], /not allowed/);
  await expectErr('driver cannot edit company expense', `select save_expense($1,$2,$3)`, [org, exA, { amount_cents: 1, spent_on: '2026-07-03' }], /not allowed|void the settlement/);
});
await as(U_DRV2, () => expectErr('other driver cannot delete it', `select delete_expense($1)`, [exD], /not allowed/));
await as(U_OTHER, () => expectErr('other org cannot add expense', `select save_expense($1,null,$2)`, [org, { amount_cents: 100, spent_on: '2026-07-04' }], /not allowed/));
await as(U_DRV, () => expectOk('driver deletes own expense', `select delete_expense($1)`, [exD]));

// fuel
await as(U_DISP, () => expectErr('dispatcher cannot change fuel settings', `select set_fuel_settings($1,$2)`, [org, { default_discount_cpg: 10 }], /not allowed/));
await as(U_OWNER, async () => {
  await expectErr('discount sane', `select set_fuel_settings($1,$2)`, [org, { default_discount_cpg: 500 }], /0 to 200/);
  eq('fuel settings saved', (await one(`select set_fuel_settings($1,$2) s`, [org, { default_discount_cpg: 10 }])).s.fuel, { default_discount_cpg: 10 });
  fuelA = (await one(`select save_fuel_purchase($1,null,$2) id`, [org, { truck_id: t6, state: 'tx ', purchased_at: '2026-07-12', gallons: 100, total_cents: 38900, odometer: 100400 }])).id;
  eq('default discount applied, state cleaned', await one(`select discount_cents::int d, state s, (purchased_at at time zone 'America/Chicago')::date::text as day from fuel_purchases where id=$1`, [fuelA]), { d: 1000, s: 'TX', day: '2026-07-12' });
  await expectOk('typed discount wins', `select save_fuel_purchase($1,null,$2)`, [org, { truck_id: t6, state: 'NM', purchased_at: '2026-08-20', gallons: 50, total_cents: 20000, discount_cents: 0 }]);
  await expectErr('trailer is not a truck', `select save_fuel_purchase($1,null,$2)`, [org, { truck_id: trl6, state: 'TX', purchased_at: '2026-07-12', gallons: 10, total_cents: 100 }], /pick a truck/);
  await expectErr('state 2 letters', `select save_fuel_purchase($1,null,$2)`, [org, { truck_id: t6, state: 'Tex', purchased_at: '2026-07-12', gallons: 10, total_cents: 100 }], /2 letters/);
  await expectErr('gallons > 0', `select save_fuel_purchase($1,null,$2)`, [org, { truck_id: t6, state: 'TX', purchased_at: '2026-07-12', gallons: 0, total_cents: 100 }], /gallons/);
  await expectErr('discount <= total', `select save_fuel_purchase($1,null,$2)`, [org, { truck_id: t6, state: 'TX', purchased_at: '2026-07-12', gallons: 10, total_cents: 100, discount_cents: 200 }], /discount/);
  await expectOk('log TX miles', `select log_state_miles($1,$2,'tx',600,'2026-07-10',true)`, [org, t6]);
  await expectOk('log OK miles', `select log_state_miles($1,$2,'OK',400,'2026-08-01')`, [org, t6]);
  await expectErr('ifta_rates not writable by users', `insert into ifta_rates values ('2026-07-01','TX',20,0)`, [], /row-level security|permission denied/);
});
eq('rates loaded', await cnt(`select load_ifta_rates('2026-08-15',$1) c`, [JSON.stringify([{ jurisdiction: 'tx', rate_cents_per_gal: 20 }, { jurisdiction: 'OK', rate_cents_per_gal: 20.5 }])]), 2);
await as(U_DRV, async () => {
  eq('drivers can read rates', await cnt(`select count(*)::int c from ifta_rates`), 2);
  await expectOk('driver logs own odometer', `insert into odometer_readings(org_id,asset_id,driver_id,read_on,miles) values($1,$2,$3,'2026-07-01',100000)`, [org, t6, drv]);
  await expectErr('driver cannot log for another driver', `insert into odometer_readings(org_id,asset_id,driver_id,read_on,miles) values($1,$2,$3,'2026-07-01',1)`, [org, t6, drv2], /row-level security/);
  await expectErr('driver cannot see IFTA', `select ifta_report($1,'2026-07-01')`, [org], /not allowed/);
});
const ifta = async () => (await as(U_OWNER, () => one(`select ifta_report($1,'2026-08-15',$2) r`, [org, t6]))).r;
let R = await ifta();
const stR = (s) => R.states.find(x => x.state === s);
eq('ifta quarter + mpg', [R.quarter, R.quarter_end, Number(R.mpg)], ['2026-07-01', '2026-09-30', 6.67]);
eq('TX credit', [Number(stR('TX').taxable_gallons), Number(stR('TX').net_gallons), stR('TX').tax_cents], [89.955, -10.045, -201]);
eq('OK owed', [Number(stR('OK').taxable_gallons), stR('OK').tax_cents], [59.97, 1229]);
eq('NM fuel, no miles, no rate', [Number(stR('NM').net_gallons), stR('NM').tax_cents], [-50, null]);
eq('total blank while a rate is missing', [R.totals.tax_cents, R.totals.tax_cents_known, Number(R.totals.miles), Number(R.totals.gallons)], [null, 1028, 1000, 150]);
eq('warnings: NM rate, NM miles, end odometer', R.warnings.length, 3);
R.warnings.some(w => /no odometer reading near Sep 30/.test(w)) ? ok('missing end odometer warned') : bad('odo warn', R.warnings);
await db.query(`insert into odometer_readings(org_id,asset_id,read_on,miles) values($1,$2,'2026-09-30',101000)`, [org, t6]);
R = await ifta();
eq('odometer matches miles: no odometer warning', R.warnings.filter(w => /Unit 601/.test(w)).length, 0);
await db.query(`update odometer_readings set miles=102000 where asset_id=$1 and read_on='2026-09-30'`, [t6]);
R = await ifta();
R.warnings.some(w => /odometer shows 2,000 mi but state miles add up to 1,000/.test(w)) ? ok('odometer gap warned') : bad('odo gap', R.warnings);
await db.query(`insert into load_state_miles(org_id,truck_id,state,miles,source,traveled_on) values($1,$2,'AK',100,'manual','2026-09-01')`, [org, t6]);
R = await ifta();
eq('AK not IFTA: no tax, no taxable miles', [stR('AK').ifta_member, stR('AK').tax_cents, Number(R.totals.taxable_miles), Number(R.totals.miles)], [false, 0, 1000, 1100]);
await as(U_OWNER, () => expectErr('ifta truck must be in org', `select ifta_report($1,'2026-07-01',$2)`, [org, trl6], /truck not in org/));
await as(U_DISP, () => expectErr('dispatcher cannot see IFTA', `select ifta_report($1,'2026-07-01')`, [org], /not allowed/));
await as(U_OTHER, () => expectErr('other org cannot see IFTA', `select ifta_report($1,'2026-07-01')`, [org], /not allowed/));

// recurring bills
let rb;
await as(U_OWNER, async () => {
  rb = (await one(`insert into recurring_expenses(org_id,category,description,amount_cents,asset_id,frequency,next_due_on) values($1,'truck_payment','Unit 601 note',210000,$2,'monthly','2026-07-31') returning id`, [org, t6])).id;
  eq('not due yet', (await db.query(`select * from recurring_due($1,'2026-07-27')`, [org])).rows.length, 0);
  eq('due inside reminder days', (await db.query(`select * from recurring_due($1,'2026-07-28')`, [org])).rows.map(r => r.id), [rb]);
  const e = (await one(`select log_recurring_expense($1) id`, [rb])).id;
  eq('bill logged as expense', await one(`select amount_cents::int a, spent_on::text d, category::text c from expenses where id=$1`, [e]), { a: 210000, d: '2026-07-31', c: 'truck_payment' });
  eq('next due moves a month', await cnt(`select next_due_on::text c from recurring_expenses where id=$1`, [rb]), '2026-08-31');
  await expectErr('bill amount > 0', `select log_recurring_expense($1,null,0)`, [rb], /more than zero/);
});
await as(U_DISP, async () => {
  eq('dispatcher hides recurring bills by default', await cnt(`select count(*)::int c from recurring_expenses`), 0);
  await expectErr('dispatcher cannot add bills', `insert into recurring_expenses(org_id,amount_cents,frequency,next_due_on) values($1,1,'weekly','2026-08-01')`, [org], /row-level security/);
  await expectErr('dispatcher cannot log bills', `select log_recurring_expense($1)`, [rb], /not allowed/);
});

// per diem
const pd = (await one(`insert into drivers(org_id,first_name,last_name) values($1,'Pat','Dee') returning id`, [org])).id;
const mkPd = async (num, status, a, b) => {
  const l = (await one(`insert into loads(org_id,load_number,status,truck_id) values($1,$2,$3,$4) returning id`, [org, num, status, t6])).id;
  await db.query(`insert into load_stops(org_id,load_id,seq,type,appt_start,arrived_at) values($1,$2,1,'pickup',$3,null),($1,$2,2,'delivery',null,$4)`, [org, l, a, b]);
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, l, pd]);
};
await mkPd('PD-1', 'delivered', '2026-07-06T13:00Z', '2026-07-09T20:00Z');
await mkPd('PD-2', 'delivered', '2026-07-20T14:00Z', '2026-07-20T20:00Z');
await mkPd('PD-3', 'cancelled', '2026-07-24T14:00Z', '2026-07-27T20:00Z');
await as(U_OWNER, async () => {
  const P = (await one(`select per_diem_summary($1,$2,'2026-07-01','2026-07-31') p`, [org, pd])).p;
  eq('per diem: 4-day trip + 1-day trip, cancelled skipped', [P.trips.map(t => [t.start, t.end, t.days, t.amount_cents]), P.days_away, P.amount_cents, P.deductible_cents],
     [[['2026-07-06', '2026-07-09', 4, 28000], ['2026-07-20', '2026-07-20', 1, 0]], 5, 28000, 22400]);
  await db.query(`select set_fuel_settings($1,$2)`, [org, { per_diem_rate_cents: 6900 }]);
  eq('per diem rate from settings', (await one(`select per_diem_summary($1,$2,'2026-07-01','2026-07-31') p`, [org, pd])).p.amount_cents, 24150);
  eq('trip ending after range is left out', (await one(`select per_diem_summary($1,$2,'2026-07-01','2026-07-08') p`, [org, pd])).p.trips.length, 0);
  await expectErr('per diem range', `select per_diem_summary($1,$2,'2026-07-31','2026-07-01')`, [org, pd], /date range/);
});
await as(U_DRV, async () => {
  await expectOk('driver sees own per diem', `select per_diem_summary($1,$2,'2026-07-01','2026-07-31')`, [org, drv]);
  await expectErr('driver cannot see another driver per diem', `select per_diem_summary($1,$2,'2026-07-01','2026-07-31')`, [org, pd], /not allowed/);
});

// ---------- compliance.sql
const T = '2026-11-14';
await db.query(`update drivers set cdl_expires_on='2026-12-01', medical_expires_on='2026-11-01', twic_expires_on='2028-01-01', mvr_reviewed_on='2025-12-10' where id=$1`, [drv]);
await db.query(`update assets set registration_expires_on='2027-06-30', annual_inspection_on='2025-11-20', insurance_expires_on='2026-11-20' where id=$1`, [t6]);
let ci;
await as(U_OWNER, async () => {
  const rows = (await db.query(`select * from compliance_due($1,30,$2)`, [org, T])).rows;
  const of = id => Object.fromEntries(rows.filter(r => r.subject_id === id).map(r => [r.item, [r.status, r.days_left]]));
  eq('driver items', of(drv), { 'Medical card': ['overdue', -13], 'CDL': ['due_soon', 17], 'Annual MVR review': ['due_soon', 26], 'TWIC': ['ok', 413] });
  eq('unit items', of(t6), { 'Annual inspection': ['due_soon', 6], 'Insurance': ['due_soon', 6], 'Registration': ['ok', 228] });
  eq('missing required dates show as missing', of(drv2), { 'CDL': ['missing', null], 'Medical card': ['missing', null] });
  eq('overdue sorts first', rows[0].status, 'overdue');
  ci = (await one(`select save_compliance_item($1,null,$2) id`, [org, { name: 'UCR 2027', expires_on: '2026-12-31' }])).id;
  await one(`select save_compliance_item($1,null,$2) id`, [org, { name: 'Port badge', expires_on: '2026-11-30', driver_id: drv }]);
  const c = (await db.query(`select * from compliance_due($1,30,$2) where item='UCR 2027'`, [org, T])).rows[0];
  eq('company item', [c.subject_kind, c.subject_label, c.status, c.item_id], ['company', 'Company', 'ok', ci]);
  await expectErr('item needs a date', `select save_compliance_item($1,null,$2)`, [org, { name: 'X' }], /expires/);
  await expectErr('driver or unit, not both', `select save_compliance_item($1,null,$2)`, [org, { name: 'X', expires_on: T, driver_id: drv, asset_id: t6 }], /not both/);
  await expectErr('days ahead bounded', `select * from compliance_due($1,999,$2)`, [org, T], /0 to 365/);
  await db.query(`update drivers set termination_date='2026-11-01' where id=$1`, [drv2]);
  eq('terminated driver drops off', (await db.query(`select * from compliance_due($1,30,$2) where subject_id=$3`, [org, T, drv2])).rows.length, 0);
  await db.query(`update drivers set termination_date=null where id=$1`, [drv2]);
});
await as(U_OTHER, () => expectErr('other org cannot add items', `select save_compliance_item($1,null,$2)`, [org2, { name: 'X', expires_on: T, driver_id: drv }], /driver not in org/));
await as(U_DRV, async () => {
  const rows = (await db.query(`select * from compliance_due($1,30,$2)`, [org, T])).rows;
  eq('driver sees only own rows', [...new Set(rows.map(r => r.subject_id))], [drv]);
  eq('driver sees own port badge', rows.some(r => r.item === 'Port badge'), true);
  eq('driver reads only own items', await cnt(`select count(*)::int c from compliance_items`), 1);
  await expectErr('driver cannot add items', `select save_compliance_item($1,null,$2)`, [org, { name: 'X', expires_on: T }], /not allowed/);
  await expectErr('driver cannot see maintenance', `select * from maintenance_due($1)`, [org], /not allowed/);
});
await as(U_OTHER, () => expectErr('other org cannot see compliance', `select * from compliance_due($1)`, [org], /not allowed/));

// maintenance
let oil, insp, wo;
await as(U_OWNER, async () => {
  oil = (await one(`select save_schedule($1,null,$2) id`, [org, { asset_id: t6, name: 'Oil change', every_miles: 15000, every_days: 90, last_done_on: '2026-09-01', last_done_miles: 88000 }])).id;
  insp = (await one(`select save_schedule($1,null,$2) id`, [org, { asset_id: t6, name: 'Brake check', every_days: 180 }])).id;
  await one(`select save_schedule($1,null,$2) id`, [org, { asset_id: trl6, name: 'Trailer PM', every_days: 120, last_done_on: '2026-10-01' }]);
  const M = Object.fromEntries((await db.query(`select * from maintenance_due($1,null,$2)`, [org, T])).rows.map(r => [r.name, r]));
  eq('oil: 1,000 mi left -> due soon', [M['Oil change'].miles_left, M['Oil change'].days_left, M['Oil change'].status], [1000, 16, 'due_soon']);
  eq('current miles from readings', M['Oil change'].current_miles, 102000);
  eq('no history yet', M['Brake check'].status, 'no_history');
  eq('trailer PM ok', [M['Trailer PM'].status, M['Trailer PM'].next_due_on.toISOString().slice(0,10) === '2027-01-29' || M['Trailer PM'].next_due_on.getDate() === 29], ['ok', true]);
  await db.query(`insert into odometer_readings(org_id,asset_id,read_on,miles) values($1,$2,'2026-11-10',103500)`, [org, t6]);
  eq('overdue by miles', (await one(`select * from maintenance_due($1,$2,$3) where schedule_id=$4`, [org, t6, T, oil])).status, 'overdue');
  await expectErr('schedule needs miles or days', `select save_schedule($1,null,$2)`, [org, { asset_id: t6, name: 'X' }], /miles or days/);
  await expectErr('schedule unit in org', `select save_schedule($1,null,$2)`, [org, { asset_id: '11111111-1111-1111-1111-111111111111', name: 'X', every_days: 1 }], /not in org/);

  wo = (await one(`select save_work_order($1,null,$2) id`, [org, { asset_id: t6, opened_on: '2026-11-12', vendor: 'Rush Truck Center', description: 'Oil + brakes', labor_cents: 30000, parts_cents: 18000, other_cents: 2500, schedule_ids: [oil, insp] }])).id;
  eq('numbered + totaled', await one(`select number, total_cents::int t from work_orders where id=$1`, [wo]), { number: 'WO-1001', t: 50500 });
  eq('open WO shows on schedule', (await one(`select * from maintenance_due($1,$2,$3) where schedule_id=$4`, [org, t6, T, oil])).open_work_order, 'WO-1001');
  await expectErr('schedule must be on same unit', `select save_work_order($1,$2,$3)`, [org, wo, { asset_id: trl6, schedule_ids: [oil] }], /not on this unit/);
  await expectErr('no negative amounts', `select save_work_order($1,null,$2)`, [org, { asset_id: t6, labor_cents: -1 }], /negative/);
  const e = (await one(`select close_work_order($1,'2026-11-13',103600,true) id`, [wo])).id;
  eq('expense posted', await one(`select category::text c, amount_cents::int a, spent_on::text d, asset_id=$2 u, description from expenses where id=$1`, [e, t6]),
     { c: 'repairs', a: 50500, d: '2026-11-13', u: true, description: 'WO-1001: Oil + brakes' });
  eq('WO closed + linked', await one(`select status, closed_on::text d, expense_id=$2 x from work_orders where id=$1`, [wo, e]), { status: 'closed', d: '2026-11-13', x: true });
  const after = await one(`select last_done_on::text d, last_done_miles m, next_due_miles n, status from maintenance_due($1,$2,$3) where schedule_id=$4`, [org, t6, T, oil]);
  eq('schedule reset by close', after, { d: '2026-11-13', m: 103600, n: 118600, status: 'ok' });
  eq('brake check now has history', await cnt(`select next_due_on::text c from maintenance_due($1,$2,$3) where schedule_id=$4`, [org, t6, T, insp]), '2027-05-12');
  eq('unit odometer raised', await cnt(`select odometer_miles c from assets where id=$1`, [t6]), 103600);
  await expectErr('closed WO frozen', `select save_work_order($1,$2,$3)`, [org, wo, { asset_id: t6 }], /closed/);
  await expectErr('closed WO kept', `select delete_work_order($1)`, [wo], /history/);
  await expectErr('cannot close twice', `select close_work_order($1)`, [wo], /already closed/);
  const w2 = (await one(`select save_work_order($1,null,$2) id`, [org, { asset_id: trl6, opened_on: '2026-11-14' }])).id;
  eq('second number', await cnt(`select number c from work_orders where id=$1`, [w2]), 'WO-1002');
  await expectErr('no expense without a bill', `select close_work_order($1,null,null,true)`, [w2], /bill amount/);
  await expectErr('close before open', `select close_work_order($1,'2026-11-01')`, [w2], /before the opened/);
  await expectOk('open WO can be deleted', `select delete_work_order($1)`, [w2]);
  await expectOk('delete schedule', `select delete_schedule($1)`, [insp]);
  eq('deleted schedule removed from WO', await cnt(`select array_length(schedule_ids,1) c from work_orders where id=$1`, [wo]), 1);
  await expectOk('delete compliance item', `select delete_compliance_item($1)`, [ci]);
});
await as(U_DISP, async () => {
  await expectOk('dispatcher sees maintenance', `select * from maintenance_due($1)`, [org]);
  await expectErr('work orders write only by RPC', `insert into work_orders(org_id,number,asset_id,opened_on) values($1,'X',$2,'2026-11-14')`, [org, t6], /row-level security/);
});
await as(U_OTHER, async () => {
  await expectErr('other org cannot see maintenance', `select * from maintenance_due($1)`, [org], /not allowed/);
  await expectErr('other org cannot close WO', `select close_work_order($1)`, [wo], /not allowed/);
  eq('other org sees no work orders', await cnt(`select count(*)::int c from work_orders`), 0);
});

// ---------- reports.sql
{
  const U_R = '00000000-0000-0000-0000-000000000010';
  const o3 = (await one(`insert into organizations(name) values('Report Co') returning id`)).id;
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner')`, [o3, U_R]);
  const rt = (await one(`insert into assets(org_id,kind,unit_number) values($1,'truck','R1') returning id`, [o3])).id;
  const ra = (await one(`insert into drivers(org_id,first_name,last_name) values($1,'Cy','Ng') returning id`, [o3])).id;
  const rb = (await one(`insert into drivers(org_id,first_name,last_name) values($1,'Di','Ox') returning id`, [o3])).id;
  const rc = (await one(`insert into customers(org_id,name) values($1,'Lane Broker') returning id`, [o3])).id;
  const mk = async (num, status, earned, cents, miles, truckId) => (await one(
    `insert into loads(org_id,load_number,customer_id,status,linehaul_cents,fuel_surcharge_cents,loaded_miles,empty_miles,truck_id,earned_on)
     values($1,$2,$3,$4,$5,0,$6,0,$7,$8) returning id`, [o3, num, rc, status, cents, miles, truckId, earned])).id;
  const A = await mk('R-1', 'delivered', '2026-11-10', 100000, 400, rt);
  const B = await mk('R-2', 'booked', '2026-11-12', 50000, 100, null);
  await mk('R-3', 'cancelled', '2026-11-11', 999999, 50, rt);
  const addr = (c, st) => JSON.stringify({ city: c, state: st });
  await db.query(`insert into load_stops(org_id,load_id,seq,type,address) values($1,$2,1,'pickup',$3),($1,$2,2,'delivery',$4)`, [o3, A, addr('Dallas', 'TX'), addr('Austin', 'TX')]);
  await db.query(`insert into load_stops(org_id,load_id,seq,type,address,appt_start) values($1,$2,1,'pickup',$3,'2026-11-13 10:00-06'),($1,$2,2,'delivery',$4,null)`, [o3, B, addr('Dallas', 'TX'), addr('Houston', 'TX')]);
  await db.query(`insert into load_drivers(org_id,load_id,driver_id,role,leg_miles) values($1,$2,$3,'primary',300),($1,$2,$4,'team',100)`, [o3, A, ra, rb]);
  await db.query(`insert into invoices(org_id,number,customer_id,subtotal_cents,status,due_on) values($1,'R-INV-1',$2,20000,'sent','2026-11-01')`, [o3, rc]);
  const rep = async (dim, from = '2026-11-01', to = '2026-11-30') =>
    (await db.query(`select * from report_by($1,$2,$3,$4)`, [o3, dim, from, to])).rows
      .map((r) => [r.label, Number(r.loads), Number(r.miles), Number(r.revenue_cents), r.rate_per_mile == null ? null : Number(r.rate_per_mile)]);
  await as(U_R, async () => {
    eq('report by truck (cancelled left out)', await rep('truck'), [['Truck R1', 1, 400, 100000, 250], ['No truck', 1, 100, 50000, 500]]);
    eq('report by driver splits team load by leg miles', await rep('driver'), [['Cy Ng', 0.75, 300, 75000, 250], ['Di Ox', 0.25, 100, 25000, 250]]);
    eq('report by lane', await rep('lane'), [['Dallas, TX → Austin, TX', 1, 400, 100000, 250], ['Dallas, TX → Houston, TX', 1, 100, 50000, 500]]);
    eq('report by customer', (await rep('customer')).map((r) => [r[0], r[3]]), [['Lane Broker', 150000]]);
    eq('report date range filters', (await rep('truck', '2026-11-11', '2026-11-30')).map((r) => r[0]), ['No truck']);
    await expectErr('unknown report dimension rejected', `select * from report_by($1,'planet','2026-11-01','2026-11-30')`, [o3], /unknown report/);
    const ar = (await db.query(`select * from action_required($1,'2026-11-14')`, [o3])).rows;
    const k = (kind) => ar.filter((r) => r.kind === kind);
    eq('action: late pickup flagged', k('late_stop').map((r) => [r.label, r.severity]), [['Load R-2: late to pickup', 'high']]);
    eq('action: booked load with no driver', k('no_driver').map((r) => r.label), ['Load R-2: no driver']);
    eq('action: delivered load missing paperwork', k('missing_docs').map((r) => [r.detail, r.severity]), [['Missing rate con, BOL, POD', 'medium']]);
    eq('action: overdue invoice', k('overdue_invoice').map((r) => r.detail), ['Lane Broker owes $200.00 · 13 days late']);
    const lastHigh = ar.map((r) => r.severity).lastIndexOf('high'), firstMed = ar.findIndex((r) => r.severity === 'medium');
    eq('action: high items sort first', firstMed === -1 || firstMed > lastHigh, true);
  });
  await as(U_DISP, () => expectOk('dispatcher can run reports', `select * from report_by($1,'dispatcher','2026-11-01','2026-11-30')`, [org]));
  await as(U_DISP, () => expectOk('dispatcher sees Action Required', `select * from action_required($1)`, [org]));
  await as(U_DRV, () => expectErr('driver cannot run reports', `select * from report_by($1,'truck','2026-11-01','2026-11-30')`, [org], /not allowed/));
  await as(U_DRV, () => expectErr('driver cannot see Action Required', `select * from action_required($1)`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org cannot run reports', `select * from report_by($1,'truck','2026-11-01','2026-11-30')`, [o3], /not allowed/));
}

// ---------- team.sql
{
  const U_T = '00000000-0000-0000-0000-000000000011', U_A = '00000000-0000-0000-0000-000000000012',
        U_J = '00000000-0000-0000-0000-000000000013', U_K = '00000000-0000-0000-0000-000000000014';
  const o4 = (await one(`insert into organizations(name) values('Team Co') returning id`)).id;
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner')`, [o4, U_T]);
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'admin')`, [o4, U_A]);
  const tdrv = (await one(`insert into drivers(org_id,first_name,last_name,email,cdl_number) values($1,'Ali','Omar','ali@x.com','D123') returning id`, [o4])).id;
  const inv = async (role, email = null, drv = null) => (await one(`select create_invite($1,$2,$3,$4) as r`, [o4, email, role, drv])).r;
  const claims = (sub, email) => db.query(`select set_config('request.jwt.claims', $1, false)`, [sub ? JSON.stringify({ sub, email }) : '']);

  let tok;
  await as(U_T, async () => {
    const r = await inv('driver', 'ali@x.com', tdrv);
    tok = r.token;
    eq('invite token is 64 chars', tok.length, 64);
    eq('invite stores only the hash', (await one(`select count(*)::int c from invites where token_hash = $1`, [tok])).c, 0);
    eq('owner sees pending invites', (await one(`select count(*)::int c from invites where org_id=$1`, [o4])).c, 1);
  });
  await as(U_A, () => expectErr('admin cannot invite an owner', `select create_invite($1,null,'owner')`, [o4], /only an owner/));
  await as(U_DRV, () => expectErr('driver cannot invite', `select create_invite($1,null,'dispatcher')`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org cannot invite', `select create_invite($1,null,'dispatcher')`, [o4], /not allowed/));
  await as(U_DRV, async () => eq('non-admin cannot read invites', (await one(`select count(*)::int c from invites`)).c, 0));

  await as(U_J, async () => {
    eq('invite preview shows org and role', (await db.query(`select org_name, role from invite_preview($1)`, [tok])).rows, [{ org_name: 'Team Co', role: 'driver' }]);
    eq('bad token previews nothing', (await db.query(`select * from invite_preview('nope')`)).rows.length, 0);
    await claims(U_J, 'someone@else.com');
    await expectErr('invite to another email rejected', `select accept_invite($1)`, [tok], /different email/);
    await claims(U_J, 'ALI@x.com');
    eq('accept invite returns org', (await one(`select accept_invite($1) as o`, [tok])).o, o4);
    await claims(null);
    eq('accepted member has driver role', (await one(`select role from members where org_id=$1 and user_id=$2`, [o4, U_J])).role, 'driver');
    await expectErr('invite works only once', `select accept_invite($1)`, [tok], /not valid/);
  });
  const mJ = (await one(`select id from members where org_id=$1 and user_id=$2`, [o4, U_J])).id;
  eq('invite links the driver login', (await one(`select member_id from drivers where id=$1`, [tdrv])).member_id, mJ);

  let tok2, invId2;
  await as(U_T, async () => { const r = await inv('dispatcher'); tok2 = r.token; invId2 = r.id; });
  await as(U_DRV, () => expectErr('member of another org cannot accept', `select accept_invite($1)`, [tok2], /already a member/));
  await as(U_T, () => expectOk('owner revokes invite', `select revoke_invite($1)`, [invId2]));
  await as(U_K, () => expectErr('revoked invite cannot be used', `select accept_invite($1)`, [tok2], /not valid/));
  let tok3;
  await as(U_T, async () => { tok3 = (await inv('dispatcher')).token; });
  await db.query(`update invites set expires_at = now() - interval '1 minute' where token_hash = encode(sha256(convert_to($1,'utf8')),'hex')`, [tok3]);
  await as(U_K, () => expectErr('expired invite cannot be used', `select accept_invite($1)`, [tok3], /not valid/));
  await expectErr('accept needs sign-in', `select accept_invite($1)`, [tok2], /not signed in/);

  // roles and the owner guard
  const mT = (await one(`select id from members where org_id=$1 and user_id=$2`, [o4, U_T])).id;
  const mA = (await one(`select id from members where org_id=$1 and user_id=$2`, [o4, U_A])).id;
  await as(U_A, () => expectErr('admin cannot demote the owner', `select set_member_role($1,'dispatcher')`, [mT], /only an owner/));
  await as(U_A, () => expectErr('admin cannot make an owner', `select set_member_role($1,'owner')`, [mJ], /only an owner/));
  await as(U_A, () => expectErr('admin cannot archive the owner', `select archive_member($1)`, [mT], /only an owner/));
  await as(U_T, () => expectErr('last owner cannot step down', `select set_member_role($1,'admin')`, [mT], /at least one owner/));
  await as(U_T, () => expectErr('last owner cannot be archived', `select archive_member($1)`, [mT], /at least one owner/));
  await as(U_T, () => expectErr('direct delete of last owner blocked', `delete from members where id=$1`, [mT], /at least one owner/));
  await as(U_A, () => expectOk('admin changes a driver to dispatcher', `select set_member_role($1,'dispatcher')`, [mJ]));
  await as(U_T, () => expectOk('owner promotes admin to owner', `select set_member_role($1,'owner')`, [mA]));
  await as(U_T, () => expectOk('owner can step down when another owner exists', `select set_member_role($1,'admin')`, [mT]));
  await as(U_A, () => expectOk('owner archives a member', `select archive_member($1)`, [mJ]));
  eq('archive unlinks driver login', (await one(`select member_id from drivers where id=$1`, [tdrv])).member_id, null);
  await as(U_J, async () => eq('archived member loses access', (await one(`select app_role($1) r`, [o4])).r, null));
  await as(U_DRV, () => expectErr('driver cannot change roles', `select set_member_role($1,'admin')`, [mJ], /not allowed/));

  // settings + numbering (U_A is owner now)
  await as(U_A, async () => {
    await expectOk('save company profile', `select save_org_settings($1,$2)`, [o4, { profile: { name: 'Team Trucking', mc_number: 'MC9', timezone: 'America/New_York' } }]);
    eq('profile saved', await one(`select name, mc_number, timezone from organizations where id=$1`, [o4]), { name: 'Team Trucking', mc_number: 'MC9', timezone: 'America/New_York' });
    await expectErr('unknown time zone rejected', `select save_org_settings($1,$2)`, [o4, { profile: { timezone: 'Mars/Base' } }], /time zone/);
    await expectErr('blank company name rejected', `select save_org_settings($1,$2)`, [o4, { profile: { name: ' ' } }], /name required/);
    await expectOk('set load prefix and next number', `select save_org_settings($1,$2)`, [o4, { numbering: { load: { prefix: 'TC-', next: 5000 } } }]);
    eq('numbering shows new prefix and next', (await db.query(`select name, prefix, next_value::int n from org_numbering($1)`, [o4])).rows[0], { name: 'load', prefix: 'TC-', n: 5000 });
    eq('next load number uses org prefix', (await one(`select next_number($1,'load','L-') v`, [o4])).v, 'TC-5000');
    await expectOk('lower next number is ignored', `select save_org_settings($1,$2)`, [o4, { numbering: { load: { next: 10 } } }]);
    eq('counter never goes backward', (await one(`select next_number($1,'load','L-') v`, [o4])).v, 'TC-5001');
    await expectOk('turn voice control off', `select save_org_settings($1,$2)`, [o4, { voice: { enabled: false } }]);
    eq('voice off saved', (await one(`select settings->'voice'->>'enabled' v from organizations where id=$1`, [o4])).v, 'false');
    await expectOk('set arrival mode auto', `select save_org_settings($1,$2)`, [o4, { arrival: { mode: 'auto' } }]);
    eq('arrival mode saved', (await one(`select settings->'arrival'->>'mode' v from organizations where id=$1`, [o4])).v, 'auto');
    await expectErr('bad arrival mode rejected', `select save_org_settings($1,$2)`, [o4, { arrival: { mode: 'gps' } }], /tap, ask or auto/);
    await expectOk('save EIN', `select save_org_settings($1,$2)`, [o4, { profile: { ein: '123456789' } }]);
    eq('EIN stored as 12-3456789', (await one(`select ein from organizations where id=$1`, [o4])).ein, '12-3456789');
    await expectErr('bad EIN rejected', `select save_org_settings($1,$2)`, [o4, { profile: { ein: '12-345' } }], /EIN must be 9 digits/);
    const co2 = (await one(`select add_company('Second Haul LLC','Second Haul Logistics LLC','MC777','DOT888','98-7654321') id`)).id;
    co2 ? ok('owner adds a second company') : bad('add_company');
    eq('caller owns the new company', (await one(`select app_role($1) r`, [co2])).r, 'owner');
    eq('new company keeps its own MC/DOT/EIN', await one(`select mc_number, dot_number, ein from organizations where id=$1`, [co2]), { mc_number: 'MC777', dot_number: 'DOT888', ein: '98-7654321' });
    eq('new company gets charge types', (await one(`select count(*)::int c from charge_types where org_id=$1`, [co2])).c, 6);
    eq('one login now sees two companies', (await one(`select count(*)::int c from members where user_id=auth.uid() and archived_at is null and org_id in ($1,$2)`, [o4, co2])).c, 2);
    await expectErr('add_company rejects bad EIN', `select add_company('X Co',null,null,null,'1234')`, [], /EIN must be 9 digits/);
    await expectErr('add_company needs a name', `select add_company(' ')`, [], /name required/);
  });
  await as(U_DRV, () => expectErr('driver cannot add a company', `select add_company('Driver Co')`, [], /owner or admin/));
  await expectErr('anon cannot add a company', `select add_company('Anon Co')`, [], /not signed in/);
  await as(U_A, async () => {
    await expectErr('voice flag must be true or false', `select save_org_settings($1,$2)`, [o4, { voice: { enabled: 'x' } }], /true or false/);
    await expectErr('bad prefix rejected', `select save_org_settings($1,$2)`, [o4, { numbering: { invoice: { prefix: 'IN V' } } }], /prefix/);
    await expectErr('unknown numbering rejected', `select save_org_settings($1,$2)`, [o4, { numbering: { truck: { prefix: 'T' } } }], /unknown numbering/);
    await expectOk('save branding', `select save_org_settings($1,$2)`, [o4, { branding: { invoice_footer: 'Thanks!', remit_to: 'PO Box 1' } }]);
    await expectOk('branding merges', `select save_org_settings($1,$2)`, [o4, { branding: { remit_to: 'PO Box 2' } }]);
    eq('branding kept both fields', (await one(`select settings->'branding'->>'invoice_footer' f, settings->'branding'->>'remit_to' r from organizations where id=$1`, [o4])), { f: 'Thanks!', r: 'PO Box 2' });
    const notF = (await one(`insert into customers(org_id,name) values($1,'Plain Broker') returning id`, [o4])).id;
    await expectErr('non-factoring customer rejected as factor', `select save_org_settings($1,$2)`, [o4, { factoring: { default_company_id: notF } }], /factoring company/);
  });
  const fac = (await one(`insert into customers(org_id,name,is_factoring_company) values($1,'Fast Factor',true) returning id`, [o4])).id;
  await as(U_A, async () => {
    await expectOk('set default factoring company', `select save_org_settings($1,$2)`, [o4, { factoring: { default_company_id: fac } }]);
    const s = (await one(`select settings from organizations where id=$1`, [o4])).settings;
    eq('settings keep numbering, branding and factoring', [s.numbering.load.prefix, s.branding.remit_to, s.factoring.default_company_id], ['TC-', 'PO Box 2', fac]);
  });
  eq('other orgs keep default prefix', (await one(`select next_number($1,'load','L-') v`, [org2])).v.startsWith('L-'), true);
  await as(U_DISP, () => expectErr('dispatcher cannot change settings', `select save_org_settings($1,$2)`, [org, { profile: { name: 'X' } }], /not allowed/));
  await as(U_DISP, () => expectOk('dispatcher can read numbering', `select * from org_numbering($1)`, [org]));

  // CSV import
  await as(U_A, async () => {
    const d = (await one(`select import_drivers($1,$2) r`, [o4, JSON.stringify([
      { first_name: 'Bo', last_name: 'Li', email: 'bo@x.com', cdl_state: 'tx', hire_date: '2025-01-02' },
      { first_name: 'Ali', last_name: 'Again', email: 'ALI@x.com' },
      { first_name: 'Cy', last_name: 'Dup', cdl_number: 'd123' },
      { first_name: '', last_name: 'NoFirst' },
      { first_name: 'Ed', last_name: 'Bad', hire_date: 'not a date' }])])).r;
    eq('driver import counts', [d.inserted, d.skipped, d.errors.map((e) => e.row)], [1, 2, [4, 5]]);
    eq('imported driver state uppercased', (await one(`select cdl_state from drivers where org_id=$1 and email='bo@x.com'`, [o4])).cdl_state, 'TX');
    const a = (await one(`select import_assets($1,$2) r`, [o4, JSON.stringify([
      { kind: 'truck', unit_number: '101', year: '2020', make: 'Freightliner' },
      { kind: 'trailer', unit_number: '53A', equipment_type: 'reefer' },
      { kind: 'truck', unit_number: '101' },
      { kind: 'boat', unit_number: '9' }])])).r;
    eq('asset import counts', [a.inserted, a.skipped, a.errors.map((e) => e.row)], [2, 1, [4]]);
    const l = (await one(`select import_loads($1,$2) r`, [o4, JSON.stringify([
      { customer: 'Echo Global', customer_ref: 'E-1', linehaul_cents: 250000, loaded_miles: '500', pickup_city: 'Dallas', pickup_state: 'tx', pickup_date: '2026-11-01', delivery_city: 'Atlanta', delivery_state: 'GA' },
      { customer: 'echo global', customer_ref: 'E-1', linehaul_cents: 1, pickup_city: 'A', delivery_city: 'B' },
      { customer: 'ECHO GLOBAL', customer_ref: 'E-2', linehaul_cents: 100, pickup_city: 'A', delivery_city: 'B' },
      { customer: 'X', linehaul_cents: 100, pickup_city: 'A' }])])).r;
    eq('load import counts', [l.inserted, l.skipped, l.errors.map((e) => e.row)], [2, 1, [4]]);
    eq('import matched customer by name once', (await one(`select count(*)::int c from customers where org_id=$1 and lower(name)='echo global'`, [o4])).c, 1);
    const ld = await one(`select load_number, source, status, loaded_miles from loads where org_id=$1 and customer_ref='E-1'`, [o4]);
    eq('imported load uses prefix, source and status', [ld.load_number.startsWith('TC-'), ld.source, ld.status, Number(ld.loaded_miles)], [true, 'import', 'booked', 500]);
    eq('imported load has pickup and delivery stops', (await db.query(`select s.type, s.address->>'state' st from load_stops s join loads l on l.id=s.load_id where l.customer_ref='E-1' and l.org_id=$1 order by s.seq`, [o4])).rows, [{ type: 'pickup', st: 'TX' }, { type: 'delivery', st: 'GA' }]);
    await expectErr('import over 2000 rows rejected', `select import_assets($1,$2)`, [o4, JSON.stringify(Array(2001).fill({}))], /2000/);
  });
  await as(U_DRV, () => expectErr('driver cannot import', `select import_drivers($1,'[]')`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org cannot import', `select import_loads($1,'[]')`, [o4], /not allowed/));
}

// ---------- module 10: driver app RPCs
{
  const base = Date.now(), at = (min) => new Date(base + min * 60000).toISOString();
  const lD = await mkLoad('L-D1'), lR = await mkLoad('L-D2');
  const [sP, sF, sD] = (await db.query(
    `insert into load_stops(org_id,load_id,seq,type,name,appt_start,free_time_min) values
       ($1,$2,1,'pickup','Shipper',$3::timestamptz,120),($1,$2,2,'fuel','Loves',null,0),($1,$2,3,'delivery','Receiver',null,120)
     returning id`, [org, lD, at(-150)])).rows.map(r => r.id);
  const sR = (await one(`insert into load_stops(org_id,load_id,seq,type) values($1,$2,1,'pickup') returning id`, [org, lR])).id;
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3),($1,$4,$3)`, [org, lD, drv, lR]);
  await db.query(`insert into compliance_items(org_id,driver_id,name,expires_on) values($1,$2,'Med card',current_date+10),($1,$3,'Bo card',current_date+5)`, [org, drv, drv2]);

  await as(U_DRV, async () => {
    eq('driver cannot edit load money directly', (await db.query(`update loads set linehaul_cents=999999 where id=$1`, [lD])).affectedRows ?? 0, 0);
    eq('driver cannot edit stop times directly', (await db.query(`update load_stops set arrived_at=now() where id=$1`, [sP])).affectedRows ?? 0, 0);
    eq('driver cannot self-accept directly', (await db.query(`update load_drivers set accepted_at=now() where load_id=$1`, [lD])).affectedRows ?? 0, 0);
    const b = (await one(`select driver_board($1) b`, [org])).b;
    eq('board names the driver', b.driver_name, 'Ana Diaz');
    const bl = b.loads.find(x => x.id === lD);
    eq('board shows load with 3 ordered stops', bl && bl.stops.map(x => x.seq), [1, 2, 3]);
    eq('board hides money', bl && 'linehaul_cents' in bl, false);
    eq('board shows only own expirations', [b.due.some(x => x.item === 'Med card'), b.due.some(x => x.item === 'Bo card')], [true, false]);
  });
  eq('linehaul unchanged', (await one(`select linehaul_cents::int v from loads where id=$1`, [lD])).v, 250000);
  await as(U_DRV2, () => expectErr('other driver cannot accept', `select driver_accept_load($1)`, [lD], /not allowed/));
  await as(U_DRV2, () => expectErr('other driver cannot check in', `select stop_arrive($1)`, [sP], /not allowed/));
  await as(U_OWNER, () => expectErr('owner has no driver board', `select driver_board($1)`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org cannot check in', `select stop_arrive($1)`, [sP], /not allowed/));

  await as(U_DRV, async () => {
    eq('accept moves to accepted', (await one(`select driver_accept_load($1) s`, [lD])).s, 'accepted');
    eq('accept is idempotent', (await one(`select driver_accept_load($1) s`, [lD])).s, 'accepted');
    await expectErr('stops in order', `select stop_arrive($1,$2)`, [sD, at(-60)], /earlier stop/);
    await expectErr('no future times', `select stop_arrive($1,$2)`, [sP, at(60)], /future/);
    await expectErr('no week-old times', `select stop_arrive($1,$2)`, [sP, at(-8 * 1440)], /7 days/);
    await expectErr('cannot depart before arriving', `select stop_depart($1,$2)`, [sP, at(-60)], /check in/);
    eq('arrive pickup -> at_pickup', (await one(`select stop_arrive($1,$2,40.7,-74.0) s`, [sP, at(-180)])).s, 'at_pickup');
    eq('offline retry is a no-op', (await one(`select stop_arrive($1,$2,40.7,-74.0) s`, [sP, at(-180)])).s, 'at_pickup');
    await expectErr('second different arrival rejected', `select stop_arrive($1,$2)`, [sP, at(-170)], /already checked in/);
    await expectErr('cannot reject once started', `select driver_reject_load($1,'x')`, [lD], /trip has started/);
    await expectErr('departure before arrival rejected', `select stop_depart($1,$2)`, [sP, at(-200)], /before arrival/);
    eq('depart pickup -> in_transit', (await one(`select stop_depart($1,$2) s`, [sP, at(-10)])).s, 'in_transit');
    await expectErr('arrival before last departure rejected', `select stop_arrive($1,$2)`, [sF, at(-20)], /before you left/);
    eq('fuel stop keeps in_transit', (await one(`select stop_arrive($1,$2) s`, [sF, at(-8)])).s, 'in_transit');
    eq('depart fuel', (await one(`select stop_depart($1,$2) s`, [sF, at(-6)])).s, 'in_transit');
    const st = (await one(`select driver_board($1) b`, [org])).b.loads.find(x => x.id === lD).stops;
    eq('detention starts at appointment (140 on site past appt - 120 free)', st[0].detention_min, 20);
    eq('zero free time counts every minute', st[1].detention_min, 2);
    eq('arrive delivery -> at_delivery', (await one(`select stop_arrive($1,$2) s`, [sD, at(-5)])).s, 'at_delivery');
    eq('depart last stop -> delivered', (await one(`select stop_depart($1) s`, [sD])).s, 'delivered');
    eq('driver sees own stop events', (await one(`select count(*)::int c from stop_events where load_id=$1`, [lD])).c, 6);
    eq('delivered load stays on board', (await one(`select driver_board($1) b`, [org])).b.loads.some(x => x.id === lD), true);
  });
  const ev = await one(`select source::text, created_by from stop_events where stop_id=$1 and kind='arrived'`, [sP]);
  eq('gps event stamped with member', [ev.source, ev.created_by], ['gps', mDrv]);
  eq('accepted_at set', (await one(`select accepted_at is not null v from load_drivers where load_id=$1`, [lD])).v, true);

  await as(U_DRV, async () => {
    eq('reject returns load to booked', (await one(`select driver_reject_load($1,'  Too heavy ') s`, [lR])).s, 'booked');
    await expectErr('rejected driver cannot check in', `select stop_arrive($1)`, [sR], /not allowed/);
    await expectErr('rejected driver cannot re-accept', `select driver_accept_load($1)`, [lR], /not allowed/);
    eq('rejected load leaves board', (await one(`select driver_board($1) b`, [org])).b.loads.some(x => x.id === lR), false);
  });
  eq('dispatch gets a message', (await one(`select body from messages where load_id=$1`, [lR])).body, 'Turned down load L-D2: Too heavy');
  await as(U_OWNER, async () => eq('dispatcher can check in for driver', (await one(`select stop_arrive($1) s`, [sR])).s, 'at_pickup'));
}

// ---------- module 11: tracking map, broker link, messages
{
  const U_T = '00000000-0000-0000-0000-000000000010', U_T2 = '00000000-0000-0000-0000-000000000011';
  const mT = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [org, U_T])).id;
  const mT2 = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [org, U_T2])).id;
  const dT = (await one(`insert into drivers(org_id,member_id,first_name,last_name,phone) values($1,$2,'Cal','Reed','555-0101') returning id`, [org, mT])).id;
  const dT2 = (await one(`insert into drivers(org_id,member_id,first_name,last_name) values($1,$2,'Dee','Fox') returning id`, [org, mT2])).id;
  const dO = (await one(`insert into drivers(org_id,first_name,last_name) values($1,'Out','Side') returning id`, [org2])).id;
  await db.query(`update members set first_name='Pat', last_name='Owner' where org_id=$1 and user_id=$2`, [org, U_OWNER]);
  const lT = await mkLoad('L-T1'), lT2 = await mkLoad('L-T2');
  await db.query(`update loads set customer_ref='PO-77' where id=$1`, [lT]);
  await db.query(`insert into load_stops(org_id,load_id,seq,type,name,address,lat,lng,contact_phone,arrived_at,departed_at)
    values($1,$2,1,'pickup','Shipper Inc','{"city":"Dallas","state":"TX"}',32.78,-96.80,'555-9999',now()-interval '3 hours',now()-interval '2 hours'),
          ($1,$2,2,'delivery','Receiver LLC','{"city":"Houston","state":"TX"}',29.76,-95.37,'555-8888',null,null)`, [org, lT]);
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, lT, dT]);
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, lT2, dT2]);
  await db.query(`update loads set status='in_transit' where id=$1`, [lT]);
  const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();

  await as(U_T, async () => {
    eq('driver_ping keeps only good points', (await one(`select driver_ping($1,$2) n`, [org, JSON.stringify([
      { lat: 31.5, lng: -96.0, recorded_at: iso(10), speed_mph: 62, heading: 370 },
      { lat: 31.0, lng: -95.8, recorded_at: iso(2) },
      { lat: 0, lng: 0, recorded_at: iso(1) },
      { lat: 95, lng: 10, recorded_at: iso(1) },
      { lat: 31.2, lng: -95.9, recorded_at: iso(60 * 24 * 8) },
      { lat: 31.2, lng: -95.9, recorded_at: iso(-60) }])])).n, 2);
    await expectErr('ping batch must be a list', `select driver_ping($1,'{}')`, [org], /must be a list/);
    await expectErr('ping batch max 500', `select driver_ping($1,$2)`, [org, JSON.stringify(Array(501).fill({ lat: 1, lng: 1, recorded_at: iso(1) }))], /too many/);
    await expectErr('driver cannot insert pings directly', `insert into location_pings(org_id,driver_id,lat,lng,recorded_at) values($1,$2,1,1,now())`, [org, dT], /row-level security/);
    await expectErr('driver cannot insert messages directly', `insert into messages(org_id,driver_id,body) values($1,$2,'hi')`, [org, dT], /row-level security/);
    await expectErr('driver cannot see the fleet map', `select fleet_positions($1)`, [org], /not allowed/);
    await expectErr('driver cannot see a load track', `select load_track($1)`, [lT], /not allowed/);
    await expectErr('driver cannot make a tracking link', `select create_tracking_link($1)`, [lT], /not allowed/);
  });
  const pg = await one(`select load_id, truck_id, heading from location_pings where driver_id=$1 order by recorded_at limit 1`, [dT]);
  eq('ping filled active load, truck, heading mod 360', [pg.load_id, pg.truck_id, Number(pg.heading)], [lT, truck, 10]);

  await as(U_OWNER, async () => {
    const fp = (await one(`select fleet_positions($1) f`, [org])).f;
    const r = fp.find(x => x.driver_id === dT);
    eq('fleet map: last position + fresh', [r.lat, r.stale, r.truck, r.driver_name], [31.0, false, '101', 'Cal Reed']);
    eq('fleet map: trip + next stop', [r.load?.load_number, r.load?.status, r.next_stop?.city], ['L-T1', 'in_transit', 'Houston']);
    eq('fleet map: ETA and road miles', [r.next_stop?.eta != null, r.next_stop?.miles > 80 && r.next_stop?.miles < 150], [true, true]);
    eq('fleet map: other org drivers hidden', fp.some(x => x.driver_id === dO), false);
    const tr = (await one(`select load_track($1) t`, [lT])).t;
    eq('load track: stops + pings oldest first', [tr.stops.length, tr.pings.length, tr.pings[0][0]], [2, 2, 31.5]);
  });
  await as(U_OTHER, () => expectErr('other org cannot see the fleet map', `select fleet_positions($1)`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org cannot see a load track', `select load_track($1)`, [lT], /not allowed/));

  // broker link
  const anon = async (fn) => { await db.exec('set role anon'); try { return await fn(); } finally { await db.exec('reset role'); } };
  let link;
  await as(U_DISP, async () => {
    link = (await one(`select create_tracking_link($1, 7) l`, [lT])).l;
    eq('tracking link token is 64 hex', /^[0-9a-f]{64}$/.test(link.token), true);
    await expectErr('link lasts 1-30 days', `select create_tracking_link($1, 31)`, [lT], /1 to 30 days/);
    eq('dispatcher sees links', await cnt(`select count(*)::int c from tracking_links where load_id=$1`, [lT]), 1);
  });
  await as(U_T, async () => {
    eq('driver sees no links', await cnt(`select count(*)::int c from tracking_links`), 0);
    await expectErr('driver cannot revoke a link', `select revoke_tracking_link($1)`, [link.id], /not allowed/);
  });
  await as(U_OTHER, () => expectErr('other org cannot revoke a link', `select revoke_tracking_link($1)`, [link.id], /not allowed/));
  await anon(async () => {
    const pt = (await one(`select public_tracking($1) p`, [link.token])).p;
    eq('broker page: load + carrier', [pt.load_number, pt.customer_ref, pt.status, pt.carrier?.name], ['L-T1', 'PO-77', 'in_transit', 'Acme Trucking']);
    eq('broker page: rounded position + next stop', [pt.position?.lat, pt.position?.lng, pt.next_stop?.city], [31, -95.8, 'Houston']);
    eq('broker page: pickup + delivery only', pt.stops.map(s => s.city), ['Dallas', 'Houston']);
    const txt = JSON.stringify(pt);
    eq('broker page hides money, contacts, driver', ['250000', 'linehaul', '555-', 'Cal', 'Reed'].filter(w => txt.includes(w)), []);
    await expectErr('short token rejected', `select public_tracking('abc')`, [], /not valid/);
    await expectErr('unknown token rejected', `select public_tracking($1)`, ['0'.repeat(64)], /expired or was turned off/);
    await expectErr('signed-out cannot see the fleet map', `select fleet_positions($1)`, [org], /permission denied/);
  });
  await as(U_DISP, () => db.query(`select revoke_tracking_link($1)`, [link.id]));
  await anon(() => expectErr('revoked link stops working', `select public_tracking($1)`, [link.token], /turned off/));
  let link2, link3;
  await as(U_OWNER, async () => {
    link2 = (await one(`select create_tracking_link($1, 1) l`, [lT])).l;
    link3 = (await one(`select create_tracking_link($1) l`, [lT])).l;
  });
  await db.query(`update tracking_links set expires_at = now() - interval '1 minute' where id=$1`, [link2.id]);
  await anon(() => expectErr('expired link stops working', `select public_tracking($1)`, [link2.token], /expired/));

  // messages
  await as(U_OWNER, async () => {
    await one(`select send_message($1,$2,'  Call me at the dock ',$3) id`, [org, dT, lT]);
    await expectErr('empty message rejected', `select send_message($1,$2,'   ')`, [org, dT], /empty/);
    await expectErr('2000 char limit', `select send_message($1,$2,$3)`, [org, dT, 'x'.repeat(2001)], /too long/);
    await expectErr('cannot message another org driver', `select send_message($1,$2,'hi')`, [org, dO], /not in org/);
  });
  await as(U_T, async () => {
    await one(`select driver_send_message($1,'At the gate',$2) id`, [org, lT]);
    await expectErr('driver cannot tag a load not theirs', `select driver_send_message($1,'x',$2)`, [org, lT2], /not allowed/);
    const th = (await one(`select message_thread($1) t`, [org])).t;
    eq('thread sides marked', th.map(m => [m.body, m.from_driver, m.sender]).sort(), [['At the gate', true, null], ['Call me at the dock', false, 'Pat Owner']]);
    eq('thread shows load number', th.every(m => m.load_number === 'L-T1'), true);
    eq('driver always gets own thread', (await one(`select jsonb_array_length(message_thread($1,$2)) n`, [org, dT2])).n, 2);
    eq('driver reads only own messages', await cnt(`select count(*)::int c from messages`), 2);
    eq('driver marks office lines read', (await one(`select mark_thread_read($1) n`, [org])).n, 1);
    await expectErr('driver cannot send alerts', `select send_alert($1,null,'x')`, [org], /not allowed/);
    await expectErr('driver has no inbox list', `select message_threads($1)`, [org], /not allowed/);
  });
  await as(U_OWNER, async () => {
    let r = (await one(`select message_threads($1) t`, [org])).t.find(x => x.driver_id === dT);
    eq('inbox: last line + unread', [r.last_body, r.last_from_driver, r.unread], ['At the gate', true, 1]);
    eq('office marks driver lines read', (await one(`select mark_thread_read($1,$2) n`, [org, dT])).n, 1);
    r = (await one(`select message_threads($1) t`, [org])).t.find(x => x.driver_id === dT);
    eq('inbox unread clears', r.unread, 0);
  });
  const active = (await one(`select count(*)::int c from drivers where org_id=$1 and archived_at is null`, [org])).c;
  await as(U_DISP, async () => {
    eq('alert to all active drivers', (await one(`select send_alert($1,null,'Ice on I-35') n`, [org])).n, active);
    eq('alert to picked drivers', (await one(`select send_alert($1,$2,'Call in') n`, [org, [dT, dT2, dO]])).n, 2);
  });
  await as(U_T, async () => eq('driver sees alerts', (await one(`select message_thread($1) t`, [org])).t.filter(m => m.kind === 'alert').length, 2));
  await as(U_T2, async () => {
    const th = (await one(`select message_thread($1) t`, [org])).t;
    eq('other driver sees only own thread', [th.length, th.every(m => m.kind === 'alert')], [2, true]);
  });
  await as(U_OTHER, async () => {
    await expectErr('other org cannot read a thread', `select message_thread($1,$2)`, [org, dT], /not allowed/);
    await expectErr('other org cannot message', `select send_message($1,$2,'x')`, [org, dT], /not allowed/);
  });

  // after delivery the broker sees no position
  await db.query(`update loads set status='delivered' where id=$1`, [lT]);
  await anon(async () => {
    const pt = (await one(`select public_tracking($1) p`, [link3.token])).p;
    eq('delivered: status shown, position hidden', [pt.status, pt.position ?? null], ['delivered', null]);
  });
}

// ---------- search.sql: Ctrl K data search
{
  const U_ACC = '00000000-0000-0000-0000-0000000000a1', U_DSP = '00000000-0000-0000-0000-0000000000a2';
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'accountant'),($1,$3,'dispatcher')`, [org, U_ACC, U_DSP]);
  const sc = (await one(`insert into customers(org_id,name,mc_number) values($1,'Zebra Freight LLC','778899') returning id`, [org])).id;
  const sl = (await one(`insert into loads(org_id,load_number,customer_id,customer_ref,po_numbers) values($1,'L-QZ1',$2,'BRK-5521',array['PO-31337']) returning id`, [org, sc])).id;
  await db.query(`insert into load_stops(org_id,load_id,seq,type,name,address) values
    ($1,$2,1,'pickup','Kwik Foods DC','{"city":"Quapaw","state":"OK"}'),($1,$2,2,'delivery','Mart 9','{"city":"Yuma","state":"AZ"}')`, [org, sl]);
  await db.query(`insert into drivers(org_id,first_name,last_name,phone) values($1,'Xavi','Mwangi','(612) 555-0199')`, [org]);
  await db.query(`insert into assets(org_id,kind,unit_number,make) values($1,'trailer','T-QX7','Wabash')`, [org]);
  await db.query(`insert into locations(org_id,name,address) values($1,'Yard Qeshm','{"city":"Duluth","state":"MN"}')`, [org]);
  await db.query(`insert into loads(org_id,load_number,customer_ref) values($1,'L-PCT','100%_off')`, [org]);
  await db.query(`insert into loads(org_id,load_number,customer_ref) values($1,'L-QZ9','BRK-5521')`, [org2]);
  const inv = (await one(`select number from invoices where org_id=$1 limit 1`, [org])).number;
  const st = (await one(`select number from settlements where org_id=$1 limit 1`, [org])).number;
  const S = async (q, lim) => (await one(`select global_search($1,$2${lim ? ',' + lim : ''}) r`, [org, q])).r;
  const kinds = r => r.map(x => x.kind + ':' + x.title);
  await as(U_OWNER, async () => {
    let r = await S('qz1');
    eq('load by our number', kinds(r), ['load:L-QZ1']);
    eq('load row: customer, ref, lane, status', r[0].sub, 'Zebra Freight LLC · BRK-5521 · Quapaw → Yuma · draft');
    eq('load by broker ref', kinds(await S('brk-5521')), ['load:L-QZ1']);
    eq('load by PO', kinds(await S('31337')), ['load:L-QZ1']);
    eq('load by stop name', kinds(await S('kwik')), ['load:L-QZ1']);
    eq('load by stop city', kinds(await S('quapaw')), ['load:L-QZ1']);
    eq('customer name finds contact and its loads', kinds(await S('zebra')).sort(), ['customer:Zebra Freight LLC', 'load:L-QZ1']);
    eq('contact by MC', kinds(await S('778899')), ['customer:Zebra Freight LLC']);
    eq('driver by name', kinds(await S('xavi mw')), ['driver:Xavi Mwangi']);
    eq('driver by phone digits', kinds(await S('612-555-01')), ['driver:Xavi Mwangi']);
    eq('trailer by unit', kinds(await S('qx7')), ['trailer:Trailer T-QX7']);
    eq('location by name', kinds(await S('qeshm')), ['location:Yard Qeshm']);
    eq('invoice found for owner', (await S(inv)).some(x => x.kind === 'invoice'), true);
    eq('pay statement found for owner', (await S(st)).some(x => x.kind === 'settlement'), true);
    eq('one letter returns nothing', await S('q'), []);
    eq('blank returns nothing', await S('   '), []);
    eq('% is a plain letter, not a wildcard', kinds(await S('0%_')), ['load:L-PCT']);
    eq('_ is a plain letter, not a wildcard', (await S('l_q')).length, 0);
    eq('limit per kind', (await S('l-', 1)).filter(x => x.kind === 'load').length, 1);
    eq('other org loads never show', kinds(await S('l-qz9')), []);
  });
  await as(U_ACC, async () => eq('accountant sees invoices', (await S(inv)).some(x => x.kind === 'invoice'), true));
  await as(U_DSP, async () => {
    eq('dispatcher finds loads', kinds(await S('qz1')), ['load:L-QZ1']);
    eq('dispatcher gets no invoices', (await S(inv)).some(x => x.kind === 'invoice'), false);
    eq('dispatcher gets no pay statements', (await S(st)).some(x => x.kind === 'settlement'), false);
  });
  await as(U_DRV, () => expectErr('driver cannot search the office', `select global_search($1,'qz1')`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org cannot search', `select global_search($1,'qz1')`, [org], /not allowed/));
  const anon = async (fn) => { await db.exec('set role anon'); try { return await fn(); } finally { await db.exec('reset role'); } };
  await anon(() => expectErr('signed-out cannot search', `select global_search($1,'qz1')`, [org], /not allowed|permission denied/));
}

// ---------- parity.sql, integrations.sql, copilot.sql
{
  const anon = async (fn) => { await db.exec('set role anon'); try { return await fn(); } finally { await db.exec('reset role'); } };
  let pLink, invP, exFuel, exShop, exComp;

  await as(U_OWNER, async () => {
    // 1. Layover / Drop&Hook stops + Coords + Deadhead + Round-trip + Templates
    const lt = (await one(`
      insert into load_templates(org_id,name,customer_id,linehaul_cents,loaded_miles,truck_id,repeat_rule,next_run_on,stops)
      values($1,'Chicago → Dallas Daily',$2,220000,920,$3,'weekly','2026-12-01',$4::jsonb) returning id`,
      [org, cust, truck, JSON.stringify([
        { type: 'pickup', name: 'Chi Mill', address: { city: 'Chicago', state: 'IL' }, time: '08:00' },
        { type: 'drop_hook', name: 'Dal Yard', address: { city: 'Dallas', state: 'TX' }, day_offset: 1 },
        { type: 'delivery', name: 'Dal DC', address: { city: 'Dallas', state: 'TX' }, day_offset: 1 },
      ])])).id;
    const gen = (await one(`select instantiate_load_template($1,'2026-12-01',2) ids`, [lt])).ids;
    eq('template creates 2 loads', gen.length, 2);
    eq('template advances next_run_on by 2 wks', (await one(`select next_run_on::text d from load_templates where id=$1`, [lt])).d, '2026-12-15');
    await expectOk('set stop coords on load', `select set_load_stop_coords($1,$2::jsonb)`, [gen[0], JSON.stringify([
      { seq: 1, lat: 41.8781, lng: -87.6298 }, { seq: 3, lat: 32.7767, lng: -96.7970 }
    ])]);

    const prevL = (await one(`select create_load($1,$2::jsonb) id`, [org, JSON.stringify({
      customer_id: cust, truck_id: truck, linehaul_cents: 150000, loaded_miles: 500,
      stops: [
        { type: 'pickup', name: 'StL A', address: { city: 'St Louis', state: 'MO' }, appt_start: '2026-11-28T08:00Z' },
        { type: 'delivery', name: 'Mil B', address: { city: 'Milwaukee', state: 'WI' }, appt_start: '2026-11-28T14:00Z', departed_at: '2026-11-28T15:00Z' },
      ]
    })])).id;
    await db.query(`update loads set status='delivered' where id=$1`, [prevL]);
    await db.query(`select set_load_stop_coords($1,$2::jsonb)`, [prevL, JSON.stringify([{ seq: 2, lat: 43.0389, lng: -87.9065 }])]);
    const dh = (await one(`select compute_deadhead($1,$2,$3,true) d`, [org, gen[0], prevL])).d;
    eq('deadhead links previous_load_id', dh.previous_load_id, prevL);
    ok('deadhead computes positive road miles (' + dh.empty_miles + ')');
    Number(dh.empty_miles) > 70 ? ok('deadhead realistic MKE->CHI') : bad('deadhead distance', dh.empty_miles);

    const rt = (await one(`select create_round_trip($1,$2,185000) id`, [org, gen[0]])).id;
    eq('round trip points back', (await one(`select round_trip_of_id r, linehaul_cents::int c from loads where id=$1`, [rt])), { r: gen[0], c: 185000 });
    eq('round trip flips first stop to pickup from delivery', (await one(`select name, type::text t from load_stops where load_id=$1 and seq=1`, [rt])), { name: 'Dal DC', t: 'pickup' });

    await expectOk('log check call', `select log_check_call($1,$2,null,'Rolled past I-55 OK',40.5,-88.9)`, [org, gen[0]]);
    const ac = (await one(`select search_locations_autocomplete($1,'Chicago',5) r`, [org])).r;
    ac.some(x => x.name === 'Chi Mill') ? ok('location autocomplete finds past stop') : bad('autocomplete', ac);

    // 2. Customer portal + contacts + reminders opt-out
    await expectOk('customer contact insert', `insert into customer_contacts(org_id,customer_id,name,email,receive_invoices) values($1,$2,'Amy AP','ap@bigbroker.test',true)`, [org, cust]);
    invP = (await one(`select create_invoice($1,$2) id`, [org, [prevL]])).id;
    pLink = (await one(`select create_portal_link($1,$2,30) p`, [org, cust])).p;
    eq('portal token is 64 hex', pLink.token.length, 64);
    await expectOk('mark invoice reminded', `select mark_invoice_reminded($1)`, [invP]);
    eq('reminder count bumped', (await one(`select reminder_count::int c from invoices where id=$1`, [invP])).c, 1);

    // 3. Reissue -R1 + Staff hourly pay + Per-mile recurring + Starter deductions + Owner-op fuel
    const paidS = (await one(`select build_settlement($1,$2,'2026-11-25','2026-11-30') id`, [org, drv])).id;
    await db.query(`select approve_settlement($1)`, [paidS]);
    const reissued = (await one(`select void_settlement($1,true,'fix rate') id`, [paidS])).id;
    const reNum = (await one(`select number, replaces_id from settlements where id=$1`, [reissued]));
    reNum.number.endsWith('-R1') && reNum.replaces_id === paidS ? ok('void_settlement creates -R1 with replaces_id') : bad('reissue -R1', reNum);

    const ppHr = (await one(`insert into pay_profiles(org_id,name,applies_to) values($1,'Office Hourly','dispatcher') returning id`, [org])).id;
    await db.query(`insert into pay_rules(org_id,pay_profile_id,kind,rate_cents,effective_from) values($1,$2,'per_hour',3250,'2026-01-01')`, [org, ppHr]);
    const mStaff = (await one(`insert into members(org_id,user_id,role,first_name,last_name,pay_profile_id) values($1,'00000000-0000-0000-0000-0000000000e1','accountant','Kim','Books',$2) returning id`, [org, ppHr])).id;
    const stHr = (await one(`select build_staff_settlement($1,$2,'2026-11-09','2026-11-15',40,null) id`, [org, mStaff])).id;
    eq('staff hourly settlement 40h x $32.50', (await one(`select gross_cents::int g from settlements where id=$1`, [stHr])).g, 130000);

    eq('starter deductions seeded', (await one(`select seed_starter_deductions($1,$2,'owner_op_standard') c`, [org, drv])).c, 4);
    const fullSet = (await one(`select build_settlement_full($1,$2,'2026-11-01','2026-12-31',true) id`, [org, drv])).id;
    fullSet ? ok('build_settlement_full created') : bad('build_settlement_full');

    // 4. Scorecards & Odometer reconciliation
    const sc = (await one(`select driver_scorecards($1,'2026-01-01','2026-12-31') s`, [org])).s;
    Array.isArray(sc) && sc.length > 0 ? ok('driver_scorecards returns fleet list') : bad('scorecards', sc);
    await db.query(`insert into odometer_readings(org_id,asset_id,read_on,miles) values($1,$2,'2026-11-01',400000),($1,$2,'2026-11-28',401500)`, [org, truck]);
    const odo = (await one(`select odometer_reconciliation($1,'2026-11-01',$2) o`, [org, truck])).o;
    odo[0].odometer_miles === 1500 ? ok('odometer_reconciliation computes quarter delta') : bad('odometer_reconciliation', odo);

    // 5. Expanded Queue Extractions (Fuel, Shop Invoice, Compliance)
    exFuel = (await one(`select queue_document($1,'fuel_receipt',$2,'fuel.jpg','image/jpeg',400,'f1') id`, [org, org + '/fuel/f1.jpg'])).id;
    exShop = (await one(`select queue_document($1,'shop_invoice',$2,'shop.pdf','application/pdf',500,'sh1') id`, [org, org + '/maint/s1.pdf'])).id;
    exComp = (await one(`select queue_document($1,'compliance_doc',$2,'cdl.jpg','image/jpeg',300,'c1') id`, [org, org + '/docs/c1.jpg'])).id;
  });

  // Worker completes expanded extractions
  await db.query(`update document_extractions set status='needs_review' where id in ($1,$2,$3)`, [exFuel, exShop, exComp]);
  await as(U_OWNER, async () => {
    eq('accept fuel receipt creates fuel purchase', (await one(`select accept_fuel_extraction($1,$2::jsonb) c`, [exFuel, JSON.stringify({ truck_id: truck, state: 'IL', city: 'Joliet', vendor: 'Pilot', gallons: 120.5, total_cents: 45000, odometer: 401800 })])).c, 1);
    const woId = (await one(`select accept_expense_extraction($1,$2::jsonb) id`, [exShop, JSON.stringify({ asset_id: truck, vendor: 'TA Truck Service', description: 'PM & Brakes', labor_cents: 25000, parts_cents: 40000, odometer_miles: 401900, close_now: true, record_expense: true })])).id;
    woId ? ok('accept shop invoice creates work order') : bad('shop invoice');
    eq('shop invoice bumped truck odometer', (await one(`select odometer_miles::int o from assets where id=$1`, [truck])).o, 401900);
    await expectOk('accept compliance extraction updates CDL expiry', `select accept_compliance_extraction($1,$2::jsonb)`, [exComp, JSON.stringify({ driver_id: drv, doc_kind: 'cdl', expires_on: '2029-05-01', identifier: 'CDL-9988' })]);
    eq('CDL expiry updated on driver', (await one(`select cdl_expires_on::text d from drivers where id=$1`, [drv])).d, '2029-05-01');
  });

  // Public portal anon access + reminder opt-out + token security
  await anon(async () => {
    const pp = (await one(`select public_portal($1) p`, [pLink.token])).p;
    eq('portal exposes customer & carrier', [pp.customer.name, pp.invoices.length > 0, pp.loads.length > 0], ['Big Broker', true, true]);
    const s = JSON.stringify(pp);
    (!s.includes('driver_id') && !s.includes('driver_name') && !s.includes('linehaul_cents')) ? ok('portal hides driver PII and internal pay/rates') : bad('portal leak', pp);
    const opt = (await one(`select public_opt_out_reminders($1) o`, [pLink.token])).o;
    eq('customer opt out works via portal token', opt.ok, true);
    await expectErr('portal rejects invalid token', `select public_portal('short')`, [], /not valid/);
  });

  // Driver isolation on receipts, pay tab, disputes, language, geofence
  await as(U_DRV, async () => {
    await expectOk('driver sets language to Somali', `select driver_set_language($1,'so')`, [org]);
    await expectOk('driver queues mobile fuel receipt', `select driver_queue_receipt($1,'fuel_receipt',$2,'pump.jpg','image/jpeg',200,'drvfuel1')`, [org, org + '/driver/pump.jpg']);
    await expectErr('driver cannot open office queue_document', `select queue_document($1,'fuel_receipt',$2,'x.jpg','image/jpeg',10,'x1')`, [org, org + '/x.jpg'], /not allowed/);
    const dp = (await one(`select driver_pay_statements($1) d`, [org])).d;
    typeof dp.ytd_net_cents === 'number' && Array.isArray(dp.statements) ? ok('driver_pay_statements works') : bad('driver pay');
    const appLine = dp.statements[0]?.lines?.[0]?.id;
    if (appLine) {
      await expectOk('driver disputes line via Pay tab', `select driver_dispute_line($1,'Check detention hours')`, [appLine]);
    }
    const gf = (await one(`select geofence_check($1,$2,41.8781,-87.6298) g`, [org, drv])).g;
    Array.isArray(gf) ? ok('geofence_check executes safely') : bad('geofence_check');
  });

  // Integrations secret isolation + safe status RPC + Inbound address
  await as(U_OWNER, async () => {
    await expectErr('direct SELECT on org_integrations blocked', `select * from org_integrations`, [], /permission denied/);
    await expectErr('direct SELECT on subscriptions blocked', `select * from subscriptions`, [], /permission denied/);
    await expectOk('ensure_inbound_address creates address', `select * from ensure_inbound_address($1)`, [org]);
    await expectOk('save integration non-secret settings', `select save_integration_settings($1,'quickbooks',$2::jsonb)`, [org, JSON.stringify({ auto_sync_invoices: true })]);
    const st = (await db.query(`select * from integration_status($1)`, [org])).rows;
    eq('integration_status exposes safe projection only', [st[0].provider, st[0].connected], ['quickbooks', false]);
    const sub = (await one(`select subscription_summary($1) s`, [org])).s;
    sub.estimated_monthly_cents > 0 && !('stripe_customer_id' in sub) ? ok('subscription_summary hides stripe IDs') : bad('sub', sub);
  });

  // Co-Pilot RLS scoping verification
  await as(U_OWNER, async () => {
    const snap = (await one(`select copilot_org_snapshot($1,'#/ops',null) s`, [org])).s;
    snap.role === 'owner' && snap.counts && snap.org.name === 'Acme Trucking' ? ok('copilot_org_snapshot works for owner') : bad('copilot owner', snap);
    const fd = (await one(`select copilot_find_drivers($1,'2026-12-20T08:00Z','2026-12-20T18:00Z') f`, [org])).f;
    fd.length > 0 ? ok('copilot_find_drivers ranks drivers') : bad('find_drivers', fd);
    const ev = (await one(`select copilot_evaluate_load($1,300000,900,100) e`, [org])).e;
    eq('copilot_evaluate_load computes RPM', ev.all_in_rpm_usd, 3);
  });
  await as(U_DISP, async () => {
    const snap = (await one(`select copilot_org_snapshot($1,'#/dispatch',null) s`, [org])).s;
    eq('copilot_org_snapshot strips money from dispatcher', [snap.role, snap.overdue_invoices.length, snap.trailing_cpm_usd], ['dispatcher', 0, null]);
  });
  await as(U_DRV, () => expectErr('driver excluded from copilot_org_snapshot', `select copilot_org_snapshot($1,null,null)`, [org], /not allowed/));
  await as(U_OTHER, () => expectErr('other org excluded from copilot_org_snapshot', `select copilot_org_snapshot($1,null,null)`, [org], /not allowed/));

  // Brokerage, partner carriers & owner-operator onboarding
  let brCarrier, brSuspCarrier, brLoad;
  await as(U_OWNER, async () => {
    brCarrier = (await one(
      `insert into carriers(org_id,name,carrier_kind,mc_number,dot_number,quickpay_enabled,quickpay_fee_pct,w9_on_file,auto_liability_expires_on,cargo_insurance_expires_on,authority_status)
       values($1,'Midwest Express Carriers','carrier','MC-918200','3991200',true,0.03,true,'2026-12-05','2027-06-01','authorized') returning id`,
      [org],
    )).id;
    brSuspCarrier = (await one(
      `insert into carriers(org_id,name,mc_number,onboarding_status,authority_status)
       values($1,'Suspended Hauling','MC-999111','suspended','out_of_service') returning id`,
      [org],
    )).id;
    await expectErr('duplicate carrier MC rejected per org',
      `insert into carriers(org_id,name,mc_number) values($1,'Dup Carrier','MC-918200')`, [org], /duplicate/);

    brLoad = (await one(`select create_load($1,$2::jsonb) id`, [org, JSON.stringify({
      customer_id: cust, customer_ref: 'BRK-881', linehaul_cents: 260000, fuel_surcharge_cents: 20000, loaded_miles: 800,
      stops: [
        { type: 'pickup', name: 'Shipper One', address: { city: 'Chicago', state: 'IL' }, appt_start: '2026-11-16T08:00Z' },
        { type: 'delivery', name: 'Receiver One', address: { city: 'Dallas', state: 'TX' }, appt_start: '2026-11-17T14:00Z' },
      ],
    })])).id;

    await expectErr('suspended carrier blocked on dispatch',
      `select assign_carrier_to_load($1,$2,$3,200000,0,0)`, [org, brLoad, brSuspCarrier], /suspended or out of service/);
    await expectErr('cannot broker load already assigned to fleet driver',
      `select assign_carrier_to_load($1,$2,$3,190000,0,0)`, [org, load, brCarrier], /unassign fleet driver/);

    const ac = (await one(`select assign_carrier_to_load($1,$2,$3,210000,10000,5000) r`, [org, brLoad, brCarrier])).r;
    eq('assign_carrier_to_load computes total pay', ac.carrier_total_cents, 225000);
    await expectOk('mark_carrier_ratecon_sent works', `select mark_carrier_ratecon_sent($1,$2)`, [org, brLoad]);

    const lp = await one(`select revenue_cents::int rev, carrier_pay_cents::int cp, margin_cents::int mg, dispatch_mode from load_profit where load_id=$1`, [brLoad]);
    eq('load_profit includes brokerage carrier pay and margin', [lp.rev, lp.cp, lp.mg, lp.dispatch_mode], [280000, 225000, 55000, 'brokered']);

    const led = await one(`select direction, category, amount_cents::int amt from money_ledger where org_id=$1 and load_id=$2 and source='carrier_pay'`, [org, brLoad]);
    eq('money_ledger tracks brokered carrier_pay out', [led.direction, led.category, led.amt], ['out', 'carrier_pay', 225000]);

    await db.query(`update loads set status='delivered', earned_on='2026-11-17' where id=$1`, [brLoad]);
    const ar = (await db.query(`select * from action_required($1,'2026-11-18')`, [org])).rows;
    eq('brokered load with carrier does not trigger no_driver', ar.some((r) => r.kind === 'no_driver' && r.ref_id === brLoad), false);
    eq('delivered unpaid brokered load triggers carrier_pay', ar.some((r) => r.kind === 'carrier_pay' && r.ref_id === brLoad), true);
    eq('expiring carrier COI triggers carrier_compliance', ar.some((r) => r.kind === 'carrier_compliance' && r.ref_id === brCarrier), true);

    const bsum = (await one(`select brokerage_summary($1,'2026-11-01','2026-11-30') s`, [org])).s;
    eq('brokerage_summary totals', [bsum.brokered_loads, bsum.brokered_revenue_cents, bsum.carrier_pay_cents, bsum.margin_cents], [1, 280000, 225000, 55000]);
    eq('brokerage_summary lists unpaid carrier load', bsum.unpaid_carrier_loads.length, 1);

    const repCar = (await db.query(`select * from report_by($1,'carrier','2026-11-01','2026-11-30')`, [org])).rows;
    eq('report_by carrier returns margin', [repCar[0].label, Number(repCar[0].profit_cents)], ['Midwest Express Carriers', 55000]);

    const gsCar = (await one(`select global_search($1,'Midwest',5) r`, [org])).r;
    eq('global_search finds partner carriers', gsCar.some((x) => x.kind === 'carrier' && x.title === 'Midwest Express Carriers'), true);
  });

  await as(U_DISP, () => expectErr('dispatcher cannot pay carrier directly',
    `select record_carrier_payment($1,$2,'ach','REF-1',null,false)`, [org, brLoad], /not allowed/));

  await as(U_OWNER, async () => {
    const pay = (await one(`select record_carrier_payment($1,$2,'ach','ACH-991','CAR-INV-12',true) p`, [org, brLoad])).p;
    eq('record_carrier_payment computes QuickPay 3% fee', [pay.gross_cents, pay.fee_cents, pay.net_cents], [225000, 6750, 218250]);
    await expectErr('cannot double-pay carrier load', `select record_carrier_payment($1,$2,'ach','ACH-992',null,false)`, [org, brLoad], /already paid/);
    await expectErr('cannot release carrier after payment', `select release_carrier_from_load($1,$2)`, [org, brLoad], /cannot remove carrier/);

    // Release works on unpaid brokered load
    const brLoad2 = (await one(`select create_load($1,$2::jsonb) id`, [org, JSON.stringify({
      customer_id: cust, dispatch_mode: 'brokered', carrier_id: brCarrier, carrier_rate_cents: 150000,
      linehaul_cents: 190000, stops: [{ type: 'pickup', name: 'A' }, { type: 'delivery', name: 'B' }],
    })])).id;
    await expectOk('release_carrier_from_load resets unpaid load to fleet booked', `select release_carrier_from_load($1,$2)`, [org, brLoad2]);
    eq('released load resets status and mode', await one(`select dispatch_mode, status::text, carrier_id from loads where id=$1`, [brLoad2]), { dispatch_mode: 'fleet', status: 'booked', carrier_id: null });

    // Owner-operator one-screen onboarding
    const oo = (await one(`select onboard_owner_operator($1,$2::jsonb) o`, [org, JSON.stringify({
      first_name: 'Hassan', last_name: 'Abdi', email: 'hassan@oo.test', phone: '206-555-0199',
      employment_type: 'owner_operator', split_pct: 0.88, preferred_language: 'so',
      seed_deductions: true, create_invite: true,
      truck: { unit_number: 'OO-707', year: 2022, make: 'Freightliner', model: 'Cascadia' },
    })])).o;
    eq('onboard_owner_operator creates driver, truck, pay profile, and invite',
      [Boolean(oo.driver_id), Boolean(oo.truck_id), Boolean(oo.pay_profile_id), Boolean(oo.invite?.token)],
      [true, true, true, true]);
    eq('owner-op recurring starter deductions created',
      await cnt(`select count(*)::int c from recurring_items where driver_id=$1`, [oo.driver_id]), 4);
  });

  await as(U_DRV, async () => {
    eq('driver sees 0 partner carriers under RLS', await cnt(`select count(*)::int c from carriers where org_id=$1`, [org]), 0);
    await expectErr('driver cannot assign partner carrier', `select assign_carrier_to_load($1,$2,$3,100000,0,0)`, [org, brLoad, brCarrier], /not allowed/);
    await expectErr('driver cannot onboard owner-operator', `select onboard_owner_operator($1,$2::jsonb)`, [org, JSON.stringify({ first_name: 'X', last_name: 'Y' })], /not allowed/);
  });
  await as(U_OTHER, async () => {
    eq('other org sees 0 carriers under RLS', await cnt(`select count(*)::int c from carriers where org_id=$1`, [org]), 0);
    await expectErr('other org cannot call brokerage_summary', `select brokerage_summary($1,'2026-11-01','2026-11-30')`, [org], /not allowed/);
  });
}

// ---------- operations.sql
{
  // 1. Dispatcher money isolation + Users & Roles custom overrides + My Commission
  await as(U_DISP, async () => {
    const perms = (await one(`select member_permissions($1) p`, [org])).p;
    eq('dispatcher view_money defaults false', perms.permissions.view_money, false);
    eq('dispatcher dispatch defaults true', perms.permissions.dispatch, true);
    eq('dispatcher sees 0 invoices via RLS', await cnt(`select count(*)::int c from invoices where org_id=$1`, [org]), 0);
    eq('dispatcher sees 0 settlements via RLS', await cnt(`select count(*)::int c from settlements where org_id=$1`, [org]), 0);
    eq('dispatcher report_by strips dollar columns',
      await one(`select (revenue_cents is null and profit_cents is null and loads >= 0) ok from report_by($1,'dispatcher','2026-11-01','2026-11-30') limit 1`, [org]),
      { ok: true });
    const bs = (await one(`select brokerage_summary($1,'2026-11-01','2026-11-30') b`, [org])).b;
    eq('dispatcher brokerage_summary hides money totals', [bs.brokered_revenue_cents, bs.margin_cents, bs.unpaid_carrier_loads.length], [null, null, 0]);
    const arKinds = (await db.query(`select distinct kind from action_required($1,'2026-11-14')`, [org])).rows.map((r) => r.kind);
    eq('dispatcher action_required hides overdue_invoice & carrier_pay', arKinds.includes('overdue_invoice') || arKinds.includes('carrier_pay'), false);
    const comm = (await one(`select dispatcher_my_commission($1) c`, [org])).c;
    ok('dispatcher_my_commission returns own commission view', comm.member_id === mDisp && Array.isArray(comm.pending_loads));
  });

  // Owner grants temporary view_money override to dispatcher, verifies access, then reverts
  await as(U_OWNER, async () => {
    const mOwnId = (await one(`select id from members where org_id=$1 and role='owner' limit 1`, [org])).id;
    await expectErr('cannot customize owner permissions', `select save_member_permissions($1,$2)`, [mOwnId, { dispatch: false }], /owner always/);
    const updated = (await one(`select save_member_permissions($1,$2) p`, [mDisp, { view_money: true }])).p;
    eq('permission override saved', updated.permissions.view_money, true);
  });
  await as(U_DISP, async () => {
    eq('overridden dispatcher sees recurring bills', await cnt(`select count(*)::int c from recurring_expenses where org_id=$1`, [org]), 1);
    ok('overridden dispatcher sees invoices', (await cnt(`select count(*)::int c from invoices where org_id=$1`, [org])) > 0);
  });
  await as(U_OWNER, () => db.query(`select save_member_permissions($1,$2)`, [mDisp, {}]));

  // 2. Driver / Owner-Operator dispatch blocking & out-of-service truck blocking
  const blkDrv = (await one(`insert into drivers(org_id,first_name,last_name,employment_type,terminal,haul_scope) values($1,'Tariq','Noor','owner_operator','Chicago','regional') returning id`, [org])).id;
  const oosTrk = (await one(`insert into assets(org_id,kind,unit_number,status) values($1,'truck','T-OOS9','out_of_service') returning id`, [org])).id;
  const blkLoad = (await one(`insert into loads(org_id,load_number,status,linehaul_cents) values($1,'L-BLK1','booked',95000) returning id`, [org])).id;

  await as(U_DISP, async () => {
    const blkRes = (await one(`select set_driver_dispatch_block($1,true,'Expired COI on lease') r`, [blkDrv])).r;
    eq('owner-operator blocked', blkRes.dispatch_blocked, true);
    const found = (await one(`select copilot_find_drivers($1,'2026-12-25T08:00Z','2026-12-25T18:00Z') f`, [org])).f;
    eq('copilot_find_drivers excludes blocked driver', found.some((x) => x.driver_id === blkDrv), false);
    await expectErr('cannot assign blocked driver to load',
      `insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, blkLoad, blkDrv], /blocked from dispatch/);
    await expectErr('cannot assign OOS truck to load',
      `update loads set truck_id=$1 where id=$2`, [oosTrk, blkLoad], /out of service/);
    await db.query(`select set_driver_dispatch_block($1,false,null)`, [blkDrv]);
    await expectOk('unblocked owner-operator can be assigned',
      `insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [org, blkLoad, blkDrv]);
  });

  // 3. Branded tracking, factoring fee in load_profit, alerts ack, customer stats & import
  await as(U_OWNER, async () => {
    await db.query(`select save_org_settings($1,$2)`, [org, {
      branding: {
        primary_color: '#123456',
        tracking_color: '#1E40AF',
        tracking_tagline: '24/7 Refrigerated Freight Visibility',
        logo_data_url: 'https://example.com/logo.png',
      },
      factoring: { fee_pct: 0.03 },
    }]);
    const prof = await one(`select revenue_cents::int r, factoring_fee_cents::int f, margin_cents::int m from load_profit where load_id=$1`, [blkLoad]);
    eq('factoring fee deducted from load_profit', [prof.r, prof.f, prof.m], [95000, 2850, 92150]);
    const tokRes = (await one(`select create_tracking_link($1, 7) t`, [blkLoad])).t;
    const pub = (await one(`select public_tracking($1) p`, [tokRes.token])).p;
    eq('public_tracking includes brand logo, color & tagline',
      [pub.carrier.logo_data_url, pub.carrier.brand_color, pub.carrier.tracking_tagline],
      ['https://example.com/logo.png', '#1E40AF', '24/7 Refrigerated Freight Visibility']);
    await db.query(`select save_org_settings($1,$2)`, [org, { factoring: { fee_pct: 0 } }]);
  });

  // Alert acknowledgement roundtrip (make sure Tariq has a user login to ack)
  const U_BLK = '00000000-0000-0000-0000-0000000000f1';
  const mBlk = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [org, U_BLK])).id;
  await db.query(`update drivers set member_id=$1 where id=$2`, [mBlk, blkDrv]);
  await as(U_DISP, () => db.query(`select send_alert($1,$2,'Confirm chain check',null,true)`, [org, [blkDrv]]));
  let msgId;
  await as(U_BLK, async () => {
    const th = (await one(`select message_thread($1) t`, [org])).t;
    msgId = th.find((x) => x.kind === 'alert' && x.require_ack).id;
    ok('driver sees require_ack alert', !!msgId);
    await expectOk('driver acknowledges alert', `select acknowledge_alert($1)`, [msgId]);
  });
  await as(U_DISP, async () => {
    const acks = (await one(`select alert_acks($1) a`, [org])).a;
    eq('office alert_acks shows acknowledged_at', acks.some((a) => a.id === msgId && !!a.acknowledged_at), true);
  });

  // Customer import from loads & stats money gating
  const impDoc = (await one(`insert into documents(org_id,type,storage_path,file_name) values($1,'rate_con','x/summit.pdf','summit.pdf') returning id`, [org])).id;
  await db.query(`insert into document_extractions(org_id, document_id, kind, status, created_load_id, result)
    values($1, $2, 'rate_con', 'accepted', $3, '{"customer":{"name":"Summit Fresh Foods","mc_number":"884422","billing_email":"ap@summit.test"}}'::jsonb)`, [org, impDoc, blkLoad]);
  await as(U_OWNER, async () => {
    const imp = (await one(`select import_customers_from_loads($1) i`, [org])).i;
    eq('import_customers_from_loads creates & links broker', imp.created >= 1 && imp.linked >= 1, true);
    const stOwner = (await db.query(`select * from customer_stats($1)`, [org])).rows;
    ok('owner sees customer revenue_cents', stOwner.some((x) => Number(x.revenue_cents) > 0));
  });
  await as(U_DISP, async () => {
    const stDisp = (await db.query(`select * from customer_stats($1)`, [org])).rows;
    eq('dispatcher sees customer load_count but null revenue_cents', stDisp.every((x) => x.revenue_cents === null), true);
  });

  // 4. Driver <-> Fleet Manager Scale Binder, Fuel & Miles, and Live Telemetry
  await as(U_BLK, async () => {
    const b0 = (await one(`select driver_scale_binder($1) b`, [org])).b;
    ok('driver_scale_binder returns carrier, driver & truck', !!b0.carrier?.name && b0.driver?.id === blkDrv && !!b0.truck?.id);

    const b1 = (await one(`select driver_update_scale_binder($1, $2) b`, [org, {
      cdl_number: 'IL-9988-7766',
      cdl_state: 'IL',
      cdl_class: 'A',
      cdl_expires_on: '2029-06-30',
      medical_expires_on: '2028-04-15',
      plate: 'ILTRK77',
      plate_state: 'IL',
      odometer_miles: 455120,
      registration_expires_on: '2028-01-31',
      insurance_policy: 'PRG-778899',
      insurance_expires_on: '2028-03-31',
      doc_type: 'registration',
      file_name: 'IRP_Cab_Card_2028.pdf',
      compliance_name: 'IRP Cab Card Renewal',
      expires_on: '2028-01-31',
    }])).b;
    eq('driver_update_scale_binder updates driver CDL & truck plate/odometer',
      [b1.driver.cdl_number, b1.truck.plate, b1.truck.odometer_miles, b1.truck.insurance_policy],
      ['IL-9988-7766', 'ILTRK77', 455120, 'PRG-778899']);

    const fmRes = (await one(`select driver_log_fuel_and_miles($1, $2) r`, [org, {
      kind: 'fuel',
      state: 'IN',
      city: 'Indianapolis',
      vendor: 'Love\'s #318',
      gallons: 105.4,
      def_gallons: 5.0,
      total_cents: 41250,
      discount_cents: 1250,
      odometer: 455340,
      state_miles: 220,
      loaded: true,
      driver_paid: true,
    }])).r;
    ok('driver_log_fuel_and_miles creates fuel, reimbursable expense, odometer & state miles',
      !!fmRes.ok && !!fmRes.fuel_id && !!fmRes.expense_id && !!fmRes.odometer_id && !!fmRes.state_miles_id);
  });

  await as(U_OWNER, async () => {
    const fp = (await one(`select fleet_positions($1) f`, [org])).f;
    const tariqPos = fp.find((x) => x.driver_id === blkDrv);
    eq('fleet_positions reflects driver-updated CDL, truck plate & odometer for Fleet Manager',
      [tariqPos.cdl_number, tariqPos.truck_plate, tariqPos.truck_odometer],
      ['IL-9988-7766', 'ILTRK77', 455340]);
  });
}

// ---------- events.sql (attention engine)
{
  const U_EO = '00000000-0000-0000-0000-0000000000e1', U_ED = '00000000-0000-0000-0000-0000000000e2', U_EDISP = '00000000-0000-0000-0000-0000000000e3';
  const eorg = (await one(`insert into organizations(name) values('Events Co') returning id`)).id;
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner'),($1,$3,'dispatcher')`, [eorg, U_EO, U_EDISP]);
  const emDrv = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [eorg, U_ED])).id;
  const edrv = (await one(`insert into drivers(org_id,member_id,first_name,last_name) values($1,$2,'Eve','Ng') returning id`, [eorg, emDrv])).id;
  const eload = (await one(`insert into loads(org_id,load_number,status) values($1,'E-1','booked') returning id`, [eorg])).id;
  await db.query(`insert into compliance_items(org_id,driver_id,name,expires_on) values($1,$2,'Med card',current_date+5)`, [eorg, edrv]);

  eq('78 global event rules seeded', await cnt(`select count(*)::int c from event_rules where org_id is null`), 78);

  await as(U_EO, async () => {
    const n = (await one(`select sync_attention_events($1) n`, [eorg])).n;
    ok('sync returns open count', n >= 2);
    const e9 = await one(`select * from events where org_id=$1 and event_no=9`, [eorg]);
    eq('unassigned load raises event 9', [e9?.subject_id, e9?.status, e9?.source], [eload, 'open', 'action_required']);
    const e63 = await one(`select * from events where org_id=$1 and event_no=63 and subject_id=$2`, [eorg, edrv]);
    eq('med card in 5 days raises event 63 at now', [e63?.urgency, e63?.subject_kind], ['now', 'driver']);
    await db.query(`select sync_attention_events($1)`, [eorg]);
    eq('second sync does not duplicate', await cnt(`select count(*)::int c from events where org_id=$1 and event_no=9`, [eorg]), 1);
    await expectErr('clients cannot insert events directly', `insert into events(org_id,event_no,code,urgency,title) values($1,1,'x','now','x')`, [eorg], /row-level security/);
  });

  await as(U_ED, async () => {
    const rows = (await db.query(`select event_no, subject_id from events where org_id=$1`, [eorg])).rows;
    ok('driver sees own doc event', rows.some((r) => r.event_no === 63) && rows.every((r) => r.subject_id === edrv));
    await expectErr('driver cannot sync', `select sync_attention_events($1)`, [eorg], /not allowed/);
    await expectErr('driver cannot open today_feed', `select today_feed($1)`, [eorg], /not allowed/);
  });

  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [eorg, eload, edrv]);
  await as(U_EO, async () => {
    await db.query(`select sync_attention_events($1)`, [eorg]);
    eq('event 9 auto-resolves once a driver is assigned',
      await one(`select status, resolution from events where org_id=$1 and event_no=9`, [eorg]), { status: 'resolved', resolution: 'auto' });

    const e63 = (await one(`select id from events where org_id=$1 and event_no=63 and status='open'`, [eorg])).id;
    await expectErr('snooze over 30 days rejected', `select snooze_event($1, now() + interval '40 days')`, [e63], /30 days/);
    await expectOk('snooze event', `select snooze_event($1, now() + interval '1 day')`, [e63]);
    const f = (await one(`select today_feed($1) f`, [eorg])).f;
    ok('snoozed event leaves the feed', ![...f.now, ...f.today, ...f.coming_up].some((x) => x.id === e63));
  });
  await db.query(`update events set snoozed_until = now() - interval '1 minute' where org_id=$1 and status='snoozed'`, [eorg]);
  await as(U_EO, async () => {
    await db.query(`select sync_attention_events($1)`, [eorg]);
    eq('snooze wakes on sync', (await one(`select status from events where org_id=$1 and event_no=63`, [eorg])).status, 'open');
    const f = (await one(`select today_feed($1) f`, [eorg])).f;
    eq('today_feed has 4 sections', Object.keys(f).sort(), ['coming_up', 'handled', 'now', 'today']);
    ok('med card event is in Now', f.now.some((x) => x.event_no === 63));

    const rid = (await one(`select log_ai_receipt($1,1,'load',$2,'Built load E-1 from rate con','Email from broker','rate_con.pdf',$3::jsonb) id`,
      [eorg, eload, JSON.stringify({ action: 'delete_load', id: eload })])).id;
    ok('AI receipt logged', !!rid);
    await expectErr('receipt needs a what', `select log_ai_receipt($1,1,'load',$2,' ','x')`, [eorg, eload], /say what/);
    const f2 = (await one(`select today_feed($1) f`, [eorg])).f;
    ok('receipt shows in Handled with undo', f2.handled.some((x) => x.id === rid && x.can_undo === true));
    { const u = (await one(`select undo_event($1) u`, [rid])).u; eq('undo returns payload', [u.action, u.id], ['delete_load', eload]); }
    await expectErr('second undo fails', `select undo_event($1)`, [rid], /nothing to undo/);

    const e63id = (await one(`select id from events where org_id=$1 and event_no=63 and status='open'`, [eorg])).id;
    await expectOk('resolve event by hand', `select resolve_event($1)`, [e63id]);
    await expectErr('resolve twice fails', `select resolve_event($1)`, [e63id], /not open/);

    const ov = await one(`select (set_event_rule($1,9,'{"urgency":"week"}'::jsonb)).*`, [eorg]);
    eq('org override row written', [ov.org_id, ov.urgency], [eorg, 'week']);
    eq('global rule untouched', (await one(`select urgency from event_rules where org_id is null and event_no=9`)).urgency, 'today');
    await expectErr('bad urgency rejected', `select set_event_rule($1,9,'{"urgency":"asap"}'::jsonb)`, [eorg], /check|urgency/);
    await db.query(`select set_event_rule($1,1,'{"enabled":false}'::jsonb)`, [eorg]);
    eq('disabled rule logs nothing', (await one(`select log_ai_receipt($1,1,'load',$2,'x','y') id`, [eorg, eload])).id, null);
  });

  await db.query(`delete from load_drivers where load_id=$1`, [eload]);
  await as(U_EO, async () => {
    await db.query(`select sync_attention_events($1)`, [eorg]);
    eq('override urgency applies to new event', (await one(`select urgency from events where org_id=$1 and event_no=9 and status='open'`, [eorg]))?.urgency, 'week');
    await db.query(`select log_ai_receipt($1,43,'invoice',null,'Sent reminder for INV-1','5 days late')`, [eorg]);
  });

  await as(U_EDISP, async () => {
    await expectErr('dispatcher cannot change rules', `select set_event_rule($1,9,'{"urgency":"now"}'::jsonb)`, [eorg], /not allowed/);
    eq('dispatcher cannot see money-gated events', await cnt(`select count(*)::int c from events where org_id=$1 and money_gated`, [eorg]), 0);
    const f = (await one(`select today_feed($1) f`, [eorg])).f;
    ok('dispatcher feed hides money receipt', !f.handled.some((x) => x.event_no === 43));
    await expectOk('dispatcher can sync', `select sync_attention_events($1)`, [eorg]);
  });
  await as(U_EO, async () => {
    eq('owner sees money receipt', await cnt(`select count(*)::int c from events where org_id=$1 and event_no=43`, [eorg]), 1);
  });

  await as(U_OTHER, async () => {
    eq('other org sees 0 events', await cnt(`select count(*)::int c from events where org_id=$1`, [eorg]), 0);
    eq('other org sees no override rules', await cnt(`select count(*)::int c from event_rules where org_id=$1`, [eorg]), 0);
    await expectErr('other org cannot sync', `select sync_attention_events($1)`, [eorg], /not allowed/);
    await expectErr('other org cannot change rules', `select set_event_rule($1,9,'{"enabled":false}'::jsonb)`, [eorg], /not allowed/);
    await expectErr('other org cannot log receipts', `select log_ai_receipt($1,1,'load',null,'x','y')`, [eorg], /not allowed/);
  });
}
// ---------- eld.sql (Motive / Samsara ingest)
{
  const U_FO = '00000000-0000-0000-0000-0000000000f1', U_FD = '00000000-0000-0000-0000-0000000000f2', U_FX = '00000000-0000-0000-0000-0000000000f3';
  const forg = (await one(`insert into organizations(name) values('ELD Co') returning id`)).id;
  const xorg = (await one(`insert into organizations(name) values('Other ELD Co') returning id`)).id;
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner')`, [forg, U_FO]);
  await db.query(`insert into members(org_id,user_id,role) values($1,$2,'owner')`, [xorg, U_FX]);
  const fmDrv = (await one(`insert into members(org_id,user_id,role) values($1,$2,'driver') returning id`, [forg, U_FD])).id;
  const drvA = (await one(`insert into drivers(org_id,member_id,first_name,last_name,email) values($1,$2,'Abdi','Hassan','abdi@example.com') returning id`, [forg, fmDrv])).id;
  const drvB = (await one(`insert into drivers(org_id,first_name,last_name) values($1,'Mary','Otieno') returning id`, [forg])).id;
  const t101 = (await one(`insert into assets(org_id,kind,unit_number,odometer_miles) values($1,'truck','101',500000) returning id`, [forg])).id;
  const t202 = (await one(`insert into assets(org_id,kind,unit_number,vin) values($1,'truck','202','1FUJGLDR0CLBP1234') returning id`, [forg])).id;
  const fload = (await one(`insert into loads(org_id,load_number,status,truck_id) values($1,'F-1','in_transit',$2) returning id`, [forg, t101])).id;
  await db.query(`insert into load_drivers(org_id,load_id,driver_id) values($1,$2,$3)`, [forg, fload, drvA]);
  await db.query(`insert into load_stops(org_id,load_id,seq,type,name,lat,lng) values
    ($1,$2,1,'pickup','Chicago DC',41.88,-87.63), ($1,$2,2,'delivery','Dallas DC',32.78,-96.80)`, [forg, fload]);
  await db.query(`update load_stops set arrived_at = now() - interval '5 hours', departed_at = now() - interval '4 hours' where load_id=$1 and seq=1`, [fload]);

  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  const ingest = async (payload) => (await one(`select eld_ingest($1,'motive',$2) r`, [forg, JSON.stringify(payload)])).r;

  const r1 = await ingest({
    drivers: [
      { external_id: 'mdA', email: 'ABDI@example.com', first_name: 'A', last_name: 'H', duty_status: 'driving',
        drive_left_min: 60, shift_left_min: 300, cycle_left_min: 2000, break_left_min: 20, recorded_at: ago(2) },
      { external_id: 'mdB', first_name: 'mary', last_name: 'OTIENO', duty_status: 'off_duty',
        drive_left_min: 660, shift_left_min: 840, cycle_left_min: 3000, break_left_min: 480, recorded_at: ago(2) },
      { external_id: 'mdZ', first_name: 'Nobody', last_name: 'Here', duty_status: 'on_duty' },
    ],
    vehicles: [
      { external_id: 'mv1', number: '101', driver_external_id: 'mdA', lat: 41.0, lng: -88.5, speed_mph: 62, heading: 200,
        odometer_miles: 500120.4, located_at: ago(1) },
      { external_id: 'mv2', number: 'X-9', vin: '1fujgldr0clbp1234', lat: 39.1, lng: -94.6, odometer_miles: 310000, located_at: ago(3) },
      { external_id: 'mv3', number: '999', vin: 'NOPE' },
    ],
  });
  eq('eld_ingest counts', [r1.vehicles, r1.pings, r1.drivers], [2, 2, 2]);
  eq('unmatched truck and driver reported', [r1.unmatched_vehicles.map((x) => x.external_id), r1.unmatched_drivers.map((x) => x.external_id)], [['mv3'], ['mdZ']]);
  eq('trucks linked by unit number and by VIN', (await db.query(`select eld_external_id e from assets where id in ($1,$2) order by unit_number`, [t101, t202])).rows.map((x) => x.e), ['mv1', 'mv2']);
  eq('drivers linked by email and by name', (await db.query(`select eld_external_id e from drivers where id in ($1,$2) order by first_name`, [drvA, drvB])).rows.map((x) => x.e), ['mdA', 'mdB']);
  const p1 = await one(`select source, driver_id, load_id from location_pings where truck_id=$1`, [t101]);
  eq('ELD ping saved with driver and load', [p1?.source, p1?.driver_id, p1?.load_id], ['eld', drvA, fload]);
  eq('odometer rounded onto the truck', (await one(`select odometer_miles from assets where id=$1`, [t101])).odometer_miles, 500120);
  eq('hos_clocks upserted', (await one(`select duty_status, drive_left_min, break_left_min from hos_clocks where driver_id=$1`, [drvA])), { duty_status: 'driving', drive_left_min: 60, break_left_min: 20 });
  const sl = await one(`select status, detail from integration_sync_logs where org_id=$1 order by created_at desc limit 1`, [forg]);
  eq('sync log marked partial', [sl?.status, JSON.parse(sl?.detail ?? '{}').unmatched_vehicles?.length], ['partial', 1]);

  const e22 = await one(`select urgency, source, route, detail from events where org_id=$1 and event_no=22 and status='open'`, [forg]);
  eq('#22 raised for a break due while driving', [e22?.urgency, e22?.source, e22?.route], ['now', 'system', '#/drivers/' + drvA]);
  eq('#22 says break due', /break due in 20 min/.test(e22?.detail ?? ''), true);
  const e21 = await one(`select subject_id, route from events where org_id=$1 and event_no=21 and status='open'`, [forg]);
  eq('#21 raised: next stop further than drive time left', [e21?.subject_id, e21?.route], [drvA, '#/loads/' + fload]);
  eq('no #22 for an off-duty driver', await cnt(`select count(*)::int c from events where org_id=$1 and event_no=22 and subject_id=$2`, [forg, drvB]), 0);
  eq('no #25 while the position is fresh', await cnt(`select count(*)::int c from events where org_id=$1 and event_no=25`, [forg]), 0);

  await as(U_FO, async () => { await db.query(`select sync_attention_events($1)`, [forg]); });
  eq('ELD events survive the attention sync', await cnt(`select count(*)::int c from events where org_id=$1 and event_no in (21,22) and status='open'`, [forg]), 2);

  // Second sync: an older position is skipped, a lower odometer never rolls back, clocks recover, truck goes dark.
  const r2 = await ingest({
    drivers: [{ external_id: 'mdA', duty_status: 'driving', drive_left_min: 600, shift_left_min: 700, cycle_left_min: 2000, break_left_min: 400, recorded_at: ago(1) }],
    vehicles: [
      { external_id: 'mv1', lat: 40.0, lng: -89.0, odometer_miles: 400000, located_at: ago(90) },
      { external_id: 'mv2', lat: 39.2, lng: -94.7, odometer_miles: 310050, located_at: ago(0) },
    ],
  });
  eq('older position skipped, newer saved', r2.pings, 1);
  eq('odometer never goes backwards', (await one(`select odometer_miles from assets where id=$1`, [t101])).odometer_miles, 500120);
  eq('one ELD odometer reading per truck per day, highest kept',
    (await db.query(`select miles from odometer_readings where asset_id=$1 and source='eld'`, [t202])).rows.map((x) => x.miles), [310050]);
  eq('#22 auto-resolves when the clocks recover',
    await one(`select status, resolution from events where org_id=$1 and event_no=22 order by created_at desc limit 1`, [forg]), { status: 'resolved', resolution: 'auto' });
  eq('#21 stays open: 600 min left, ~15 h to Dallas',
    (await one(`select status from events where org_id=$1 and event_no=21 order by created_at desc limit 1`, [forg])).status, 'open');
  const e25 = await one(`select subject_id, urgency from events where org_id=$1 and event_no=25 and status='open'`, [forg]);
  eq('#25 raised: moving load, ELD position 90 min old', [e25?.subject_id, e25?.urgency], [drvA, 'today']);
  eq('older clocks never overwrite newer ones', await ingest({ drivers: [{ external_id: 'mdA', duty_status: 'off_duty', drive_left_min: 1, recorded_at: ago(60) }] }).then(() =>
    one(`select duty_status from hos_clocks where driver_id=$1`, [drvA])).then((x) => x.duty_status), 'driving');

  // DVIRs
  const dv = {
    dvirs: [
      { external_id: 'd1', vehicle_external_id: 'mv2', driver_external_id: 'mdB', inspected_at: ago(30), kind: 'pre_trip', odometer_miles: 310060,
        safe_to_drive: false, defects: [{ area: 'Brakes', note: 'air leak', critical: true }] },
      { external_id: 'd2', vehicle_external_id: 'mv1', driver_external_id: 'mdA', inspected_at: ago(20), kind: 'post_trip',
        safe_to_drive: true, defects: [{ area: 'Lights', note: 'marker out' }] },
      { external_id: 'd3', vehicle_external_id: 'mv1', inspected_at: ago(10), kind: 'pre_trip', safe_to_drive: true, defects: [] },
    ],
  };
  eq('3 DVIRs stored', (await ingest(dv)).dvirs, 3);
  eq('same DVIRs again are skipped', (await ingest(dv)).dvirs, 0);
  eq('has_defects computed', (await db.query(`select has_defects h from dvirs where org_id=$1 order by external_id`, [forg])).rows.map((x) => x.h), [true, true, false]);
  eq('critical defect takes the truck out of service', (await one(`select status from assets where id=$1`, [t202])).status, 'out_of_service');
  const wo = await one(`select w.description, w.odometer_miles from dvirs d join work_orders w on w.id = d.work_order_id where d.external_id='d1' and d.org_id=$1`, [forg]);
  eq('critical defect opens a linked work order', [wo?.description, wo?.odometer_miles], ['DVIR defect: Brakes: air leak', 310060]);
  eq('minor defect: no work order, truck stays active',
    [(await one(`select work_order_id from dvirs where external_id='d2' and org_id=$1`, [forg])).work_order_id, (await one(`select status from assets where id=$1`, [t101])).status], [null, 'active']);
  eq('#68 urgency: now for critical, today for minor',
    (await db.query(`select urgency from events where org_id=$1 and event_no=68 and status='open' order by urgency`, [forg])).rows.map((x) => x.urgency), ['now', 'today']);
  const rc = await one(`select status, source, receipt from events where org_id=$1 and event_no=68 and status='handled_by_ai'`, [forg]);
  eq('AI receipt with undo payload', [rc?.source, rc?.receipt?.undo?.action, rc?.receipt?.undo?.asset_id], ['ai', 'undo_dvir_oos', t202]);

  // Alerts
  const ra = await ingest({
    alerts: [
      { external_id: 'a1', kind: 'fault_code', code: 'SPN 3226', description: 'NOx sensor', vehicle_external_id: 'mv1', severity: 'normal', occurred_at: ago(5) },
      { external_id: 'a2', kind: 'harsh_brake', vehicle_external_id: 'mv1', driver_external_id: 'mdA', occurred_at: ago(4) },
      { external_id: 'a3', kind: 'crash', vehicle_external_id: 'mv1', driver_external_id: 'mdA', severity: 'critical', occurred_at: ago(3) },
    ],
  });
  eq('3 alerts stored', ra.alerts, 3);
  eq('fault code raises #74 at today', (await one(`select urgency, subject_id from events where org_id=$1 and event_no=74`, [forg])), { urgency: 'today', subject_id: t101 });
  eq('crash raises #27 for the driver; a harsh brake does not',
    (await db.query(`select subject_id, detail from events where org_id=$1 and event_no=27`, [forg])).rows.map((x) => [x.subject_id, /crash/.test(x.detail)]), [[drvA, true]]);

  // Access
  await expectErr('bad provider rejected', `select eld_ingest($1,'geotab','{}')`, [forg], /unknown ELD provider/);
  await as(U_FO, async () => {
    await expectErr('signed-in users cannot call eld_ingest', `select eld_ingest($1,'motive','{}')`, [forg], /not allowed|permission denied/);
    const b = (await one(`select hos_board($1) b`, [forg])).b;
    eq('hos_board lists both drivers', b.map((x) => x.driver_name).sort(), ['Abdi Hassan', 'Mary Otieno']);
    eq('hos_board flags fresh clocks as not stale', b.find((x) => x.driver_id === drvA)?.stale, false);
    await expectErr('clients cannot write hos_clocks', `insert into hos_clocks(org_id,driver_id,provider,duty_status) values($1,$2,'motive','driving')`, [forg, drvB], /row-level security|permission denied/);
    eq('owner sees DVIRs and alerts', [await cnt(`select count(*)::int c from dvirs`), await cnt(`select count(*)::int c from eld_alerts`)], [3, 3]);
  });
  await as(U_FD, async () => {
    eq('driver sees only their own clocks', (await db.query(`select driver_id from hos_clocks`)).rows.map((x) => x.driver_id), [drvA]);
    eq('driver sees only their own DVIRs', (await db.query(`select external_id from dvirs order by external_id`)).rows.map((x) => x.external_id), ['d2']);
    eq('driver sees no alerts', await cnt(`select count(*)::int c from eld_alerts`), 0);
    await expectErr('driver cannot open hos_board', `select hos_board($1)`, [forg], /not allowed/);
  });
  await as(U_FX, async () => {
    eq('other org sees no ELD rows', await cnt(`select (select count(*) from hos_clocks) + (select count(*) from dvirs) + (select count(*) from eld_alerts) c`), 0);
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
