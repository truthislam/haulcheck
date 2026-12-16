# Haulcheck

[![tests](https://github.com/truthislam/haulcheck/actions/workflows/test.yml/badge.svg)](https://github.com/truthislam/haulcheck/actions/workflows/test.yml)

Trucking management for small carriers: one place for loads, dispatch, drivers, paperwork and money. Designed from my years as a Class A driver.

**[Try the demo](https://haulcheck-app.pages.dev/?demo=1)** (sample data, no sign-up)

![Today screen: what needs attention, in order](docs/screenshots/today.png)

## The problem

A small carrier's office runs on rate confirmations, expiring documents, unpaid invoices and drivers asking where to go. Missing one costs money. The home screen answers one question first: what needs you now?

![Loads screen](docs/screenshots/loads.png)

## What is in it

- **Loads:** booking, dispatch, live map, load board, brokerage
- **Money:** invoices, settlements, fuel, expenses, reports
- **Compliance and equipment:** drivers, trucks, document dates and alerts
- **Views by role:** owner, dispatcher, accountant and driver
- **Server functions:** reading rate confirmations with an AI model, carrier lookup (FMCSA), email, billing

## Decisions worth a look

- **The database enforces who sees what.** Row-level security keeps each company, and each driver, to their own records. The tests check the refusals too, for example that another company sees no ELD rows.
- **708 database checks** run against a real Postgres engine in memory (PGlite), with no server to set up.
- **The demo needs no backend.** A stand-in database client runs the real app on invented data.
- **AI models are measured, not assumed.** `eval/ratecon` compares three models on rate confirmation reading, with accuracy, cost and time. All three read 54 of 54 fields on three generated samples, at very different cost. Three samples is a small test, not proof of real-world accuracy.

## Run it

```bash
cd web && npm ci && npm run dev      # then open the printed address with ?demo=1
cd db/test && npm ci && npm test     # database checks
```

Built with React, TypeScript, Vite, Postgres (Supabase) and Leaflet.

## How this was built

I am not a programmer. The code was written by AI coding tools, mainly Claude Code, under my direction. My part was the product: knowing the trade, deciding what to build and in what order, setting the rules, and testing the result.

© Kassim Abdullahi. All rights reserved. Published for viewing.
