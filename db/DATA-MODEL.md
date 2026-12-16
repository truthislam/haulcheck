# TMS data model (v0.1, 2026-11-11)

This is a clean-room Postgres/Supabase schema for a small-carrier TMS covering 1–10 trucks.
- `schema.sql` holds the tables, enums, triggers and the `load_profit` view.
- `rls.sql` holds the per-org, per-role security.
- `ratecon.sql` holds the rate-con pipeline RPCs (worker: claim/complete/fail, service_role only; reviewer: `create_load_from_extraction`, `reject_extraction`). Run it after rls.sql.
- `app.sql` holds the web-client RPCs. Run it after ratecon.sql.
  - `create_organization(name, tz)`: onboarding. The caller becomes owner, gets a 14-day trial, and default charge_types are seeded. One org per user.
  - `queue_ratecon(org, path, ...)`: called after a storage upload. It inserts `documents` plus a queued extraction and dedupes by sha256. The path must start with `<org_id>/`.
- `../supabase/setup.sql` is Supabase-only and untested: the `documents` bucket, storage policies keyed on the first path segment, and the pg_cron job.
- `books.sql` holds the books RPCs. Run it after app.sql: `money_summary`, `set_tax_set_aside`, `import_fuel_rows`, `queue_document`, `create_loads_from_statement`.
- Load order: schema, rls, ratecon, app, books.
- `test/test.mjs` runs 109 smoke tests on embedded Postgres (PGlite). Run it with `cd test && node test.mjs ..`.

## Conventions
- Every tenant table has `org_id`. RLS isolates orgs.
- Money is stored as `bigint` cents.
- Per-unit rates are `numeric(12,4)` cents, so 62.5¢/mi is stored as `62.5`.
- Percentages are fractions (`0.25`).
- Load, invoice and settlement numbers come from `next_number(org, name, prefix)`. They are gap-free per org (L-1001…).

## Entity map
| Area | Tables |
|---|---|
| Tenancy | organizations, members (auth user ↔ org with a role), org_counters, audit_log |
| People/equipment | drivers (the login is optional), assets (trucks and trailers in one table), asset_assignments (history) |
| Customers | customers (brokers, direct shippers, factoring companies), locations (reusable facilities with a geofence) |
| Loads | loads, load_stops (**all** pickups and deliveries), load_drivers (primary/team/relay legs), stop_events, load_status_history (filled by a trigger), location_pings, messages |
| Docs + AI | documents (sha256 dedupe), **document_extractions** (rate-con AI: result, per-field confidence, warnings, human corrections, cost) |
| Charges | charge_types, load_charges (party = customer → invoice; driver/owner/dispatcher → settlement) |
| Pay engine | pay_profiles → pay_rules (stackable kinds: per-mile, %, per-stop, detention, FSC…), recurring_items (lease, escrow, insurance), pay_schedules |
| Settlements | settlements (one payee per period), settlement_lines (each with a `calc_trace` shown on the statement) |
| Spend/IFTA | expenses (reimburse or charge back to the driver), fuel_purchases (reefer and DEF kept separate, card import dedupe), load_state_miles |
| AR | invoices, invoice_lines, payments_received (fee and reserve for factoring), payment_applications (short pays) |
| Attention (`events.sql`) | event_rules (the 78-event catalogue from `research\CLICK-MAP.md`: who, urgency, channels, driver timing, money-gated; global rows have org_id NULL as read-only reference, and an org override row comes from `set_event_rule`), events (one row per thing that needs a person or an AI receipt with an undo payload; one open row per `dedupe_key`). `sync_attention_events` folds `action_required` + `compliance_due` into events, wakes snoozes and auto-resolves; `today_feed` returns Now / Today / Coming up / Handled. Clients write only through functions. |
| ELD (`eld.sql`) | hos_clocks (one row per driver: duty status and drive/shift/cycle/break minutes left), dvirs (pre/post-trip inspections with defects; a critical defect opens a work order and puts the truck out of service, with an AI receipt and undo), eld_alerts (fault codes, harsh events, crashes; one row per provider id). Trucks and drivers are matched by `org_integrations`-scoped external ids, VIN/number or email. `eld_ingest(org, provider, payload)` is service-role only: the `integrations-sync` edge function maps Motive/Samsara into one normalized payload and calls it; it saves pings and odometer, upserts clocks, DVIRs and alerts, raises events #21, #22, #25, #27, #68 and #74, and writes the sync log. `hos_board(org)` returns the dispatcher HOS view. |

## Improvements over the market incumbent's model (from public sources)
1. Stops only. No duplicated pickup_*/delivery_* columns.
2. One money unit. The incumbent mixes decimal `rate` with `*Cents` fields.
3. One `assets` table instead of duplicated truck and trailer tables.
4. Settlements are frozen by triggers once approved. A change means void, then reissue through `supersedes_id`.
5. AI extraction is a first-class table. The corrections it stores become eval and training data.
6. Factoring is modeled on the payment, with gross, fee, reserve and net.

## MVP vs phase 2
- **MVP:** everything in schema.sql.
- **Phase 2:**
  - maintenance schedules and work orders
  - sub-carriers / brokerage
  - customer portal
  - load board integrations
  - QuickBooks sync jobs
  - partitioning for `location_pings`

## Legal note
This is an original design written from scratch. It was informed only by publicly observable features. It contains no copied code, text or assets.
