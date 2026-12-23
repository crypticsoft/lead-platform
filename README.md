# lead-platform

The lead operations layer between your ad platforms or website and your CRM. It validates each lead, scores it,
routes it, records what happened to it (booked, won, lost, paid), and can report those results back to ad platforms.

**Status: early (0.0.0).** Usable locally and tested, not yet proven on live traffic. See [what is not ready](#what-is-not-ready).

## Install

Needs Node 22.12 or newer. Nothing else: the database runs in-process.

```bash
corepack enable
```

```bash
pnpm install
```

```bash
pnpm build
```

```bash
pnpm smoke
```

`pnpm smoke` starts the engine, sends a test lead, marks it won, reads the report and stops. It ends with
`smoke test passed`.

Using a coding agent? Point it at this repository and ask it to set the project up: [AGENTS.md](AGENTS.md) has the steps.

## Run it

```bash
pnpm start:quickstart
```

The engine listens on `127.0.0.1:8787`. In a second terminal, send a lead:

```bash
curl -s localhost:8787/v1/ingest/website -H 'x-api-key: local-dev-web-key' -H 'content-type: application/json' -d '{"first_name":"Sam","phone":"+15125550142","zip":"78704","service":"ac_repair","urgency":"emergency","homeowner":true,"consent_sms_calls":"tcpa-2026-03"}'
```

The answer holds a `leadId`, `tier`, `score` and `route`. Mark it won, replacing `LEAD_ID`:

```bash
curl -s localhost:8787/v1/actions/outcome.record -H 'x-api-key: local-dev-admin-key' -H 'content-type: application/json' -d '{"lead":"LEAD_ID","kind":"won","valueCents":450000}'
```

See results by source:

```bash
curl -s localhost:8787/v1/actions/quality.ledger -H 'x-api-key: local-dev-admin-key' -H 'content-type: application/json' -d '{"by":"source"}'
```

## Make it yours

Copy [examples/quickstart](examples/quickstart/) and edit the copy:

| To change | Edit |
| --- | --- |
| Form fields, service area, scoring, routing | `campaign.json` |
| Where leads come in, and their keys | `sources:` in `engine.yaml` |
| Where leads go (`log`, signed `webhook`, or a plugin) | `destinations:` and `routes:` |
| The database (Postgres for production) | `database.url` |

```bash
node engine/dist/main.js check --config path/to/engine.yaml
```

Every configuration option is in [contracts/src/relay-config.ts](contracts/src/relay-config.ts). More examples are in
[examples/](examples/), and features are described in [docs/reference.md](docs/reference.md).

**Before the engine is reachable by anyone but you, read [SECURITY.md](SECURITY.md).**

## What is not ready

- No sign-up or tenant provisioning, and one admin key reaches every tenant.
- The Google and Meta conversion uploaders are examples tested only against fake APIs.
- The SMS reply agent has only run with scripted models.
- No website tracking script, and no built-in source for Meta lead forms.
- No CRM reads or ad spend reads.
- Live intake scores with the campaign's point rules; the `score` and `replay` commands use the weighted rule language.

## Contributing and license

[Apache-2.0](LICENSE): use it, change it, host it or sell it. Contributions are welcome under the same license, with no
contributor agreement to sign. See [CONTRIBUTING.md](CONTRIBUTING.md).
