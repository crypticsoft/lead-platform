# Reference

Feature-by-feature detail, grouped by build phase. New here? Start with the [README](../README.md).
"lgas" in this file is an earlier Python implementation that parts of this engine were ported from; you do not need it.
Paths below are from the repository root.

## Packages

| Package | Role |
|---|---|
| `contracts/` | Rule-language and campaign schemas, action registry, data-source registry, connections, facets, golden fixtures. Depends on nothing. |
| `kernel/` | Pure decisions: rule language, campaign pipeline (validate, heuristics, score, route), enrichment clamp, `nextAttempt`, `allowedUses`, `replay`. contracts only. |
| `adapters/` | Adapter SDK (`defineDestination`, `defineSource`, `checkAdapter`), delivery core (Standard Webhooks signing, response classification, rate limit), and the only built-ins: sources `generic`, `canonical`, `google-ads-lead-form`, `typeform`; destinations `webhook`, `log`, `mock`. contracts + kernel. |
| `engine/` | Relay mode: HTTP intake, campaign pipeline, delivery runner with a memory or JSONL-spool store, doctor, adapter plugin loader. contracts + kernel + adapters. |
| `cli/` | `score` and `replay` run on CSV/JSONL with no server. contracts + kernel. |
| `packs/` | `generic@1`, `hvac@1`, `plumbing@1` as data (`scoring.yaml` plus golden fixtures). |

## Phase 0 gate

- Kernel reproduces all 78 shared lgas qualification cases and both packs' golden leads (`kernel/src/golden.test.ts`);
  two exact-tie cases differ from Python on purpose (integer rounding), asserted in the test.
- lead-gen-sys pipeline tests (`adapters/test/pipeline.test.ts`) and schema-contract tests (`kernel/test/`) are ported and pass.
  Their two campaigns live in `contracts/fixtures/campaigns/` as test fixtures, not packs.
- `lead-platform score` and `replay` work on files with no server.
- The expected results are fixed data in `contracts/fixtures/qualification-target.json`.

## Phase 1 (relay mode)

```bash
lead-platform-engine check  --config lead-platform.yaml
lead-platform-engine serve  --config lead-platform.yaml
lead-platform-engine doctor --config lead-platform.yaml [--write]
```

- HTTP: `POST /v1/ingest/:source` (intake.submit), `POST /v1/validate/:source` (intake.validate: tier, route and delivery preview,
  nothing stored or sent), `GET /v1/doctor`, `GET /v1/jobs`, `POST /v1/jobs/:id/retry` (admin key), `/healthz`, `/readyz`.
- Durability is the caller's retry for `mode: sync` destinations and the JSONL spool (`spool.path`) for `mode: async`.
- **Adapters are plugins.** Only the generic ones above ship in the box; there are no per-service adapters on purpose.
  An agent adds one by dropping a file in `plugins/` (see `examples/plugins/acme.example.mjs`) that default-exports
  `defineDestination({...})` or `defineSource({...})`. The engine runs `checkAdapter` at load and refuses a bad adapter with
  the reasons; the adapter's facet probes then show up in `doctor`.
- Gate tests: `engine/test/relay.test.ts` (5 source types in, 3 destinations out, signed and idempotent),
  `engine/test/durability.test.ts` (SIGTERM in a real process, spool restart), `engine/test/plugins-doctor-http.test.ts`
  (route preview, every facet probe runs in doctor, plugins).

## Phase 2 (engine mode), first slice

Set `database.url` (a Postgres URL, or `pglite://./dir` / `pglite://memory` for an in-process database) and give every source a
`tenant` uuid. Migrations run on boot; the schema is the plan's eleven tables, all tenant tables behind row-level security
(requests run as the `lp_app` role with `app.tenant_id` set, and an unset tenant sees nothing).

- Intake commits the lead decision record, its events and its delivery jobs in one transaction; nothing is sent inside the request.
- The runner claims jobs with `FOR UPDATE SKIP LOCKED` and a lease (crashed workers' jobs come back), orders each lead and
  destination oldest first, and parks a permanent failure for its own group only.
- Events hold decisions only, never contact data; destinations receive the export rebuilt from the stored record.
- Tests: `engine/test/pg.test.ts` (tenant isolation, atomic commit, dedupe race, retry, parked group, lease reclaim). They run on
  PGlite by default. `pnpm test:pg` runs the same suite through the production `postgres.js` driver against the Supabase local
  stack already used by the lgas projects (`supabase start` in `lead-generation-agent-sys`, Postgres on port 55422, database
  `lead_platform_test`, wiped on each run). Override with `LEAD_PLATFORM_TEST_DATABASE_URL`. The connecting role must be able to
  `SET ROLE lp_app`; the first migration grants that to the migrating user.

### Declared checks

A campaign field may declare `checks`. Before this they were dropped silently; now each one either runs or stops the campaign
going live.

| Check | Field type | Runs in | Outcome |
| --- | --- | --- | --- |
| `email_syntax`, `phone_e164` | email, phone | the field's own validation | an invalid value is refused |
| `email_disposable` | email | built-in seed list, plus a lookup if configured | `flags.disposable_email`, then `antiAbuse.disposableEmail` |
| `zip_in_service_area` | postal_code | kernel, against the campaign's `serviceAreaZips` | `flags.out_of_service_area` |
| `email_mx` | email | a lookup adapter (required) | `derived.emailMx`: `pass`, `fail`, `unknown` |
| `phone_line_type` | phone | a lookup adapter (required) | `derived.phoneLineType`: `mobile`, `landline`, `voip`, `unknown` |

A flag or fact changes nothing until a scoring term, disqualifier or routing rule reads it.

```yaml
plugins: ./plugins
lookups:
  email_mx: { adapter: my-lookups, timeout: 2s }
  phone_line_type: { adapter: my-lookups }
```

- No vendor adapters ship. A plugin default-exports `defineLookup({ id, facet, checks, lookup })`; see
  `examples/plugins/lookup.example.mjs`.
- Lookups **fail open**: a timeout, a throw or an unexpected answer records `unknown`, and the lead is still accepted.
- `email_mx` and `email_disposable` receive only the domain; `phone_line_type` receives the E.164 number.
- A declared check with no lookup is refused at boot, at proposal filing (422 `check_unavailable`) and at apply.
- Verdicts are recorded on a `lead.checked` event, and proposal replay reuses them instead of looking anything up again.
- A dry run (`/v1/validate/:source`) runs lookups too, so a paid lookup is billed for it.
- Tests: `kernel/test/checks.test.ts` and `engine/test/checks.test.ts`.

## Phase 3: the revenue loop (engine mode)

Example: [examples/revenue.yaml](../examples/revenue.yaml).

- **Click ids** (`gclid`, `gbraid`, `wbraid`, `fbclid`, `msclkid`, `ttclid`, `li_fat_id`) and `clickAt` are read from a
  submission's `attribution` and saved on the lead.
- **A booked visit can record `booked` itself:** set `recordOutcome: true` on a booking calendar (off by default). It
  covers bookings by the SMS agent and by a person. With conversion uploaders configured the ad platform is told, and
  cancelling the visit does not take that back.
- **Results come in** through `outcome.record` (`booked`, `won`, `lost`, `paid`, with a value), through
  `POST /v1/outcomes/<source>` (a CRM webhook as JSON, or a CSV; rows are matched by lead id or ref, the CRM's record id,
  phone or email, and each row is answered for), or by a listed owner texting `won 4500 L-3c4d9e1f`. The same result
  again changes nothing. A result recorded from a booking is not automatic.
- **Uploads** are `conversion` plugins: `log` (built in), and examples for the Google Data Manager API and the Meta
  Conversions API, both tested against a fake API only. Only the kinds listed under an uploader's `actions` are sent.
  A conversion is skipped, with a reason, when the lead was erased, lacks `requiresConsent`, has nothing the platform can
  match, or the result is outside `windowDays`. A value changed after its upload is recorded but not sent again.
- **Predicted values:** a campaign's `conversionValues.byTier` sends a `qualified` conversion at intake to uploaders that
  map it (not for rejected leads). Proposing a change shows the total value before and after on recent leads.
- **Reconciliation:** `outcome.report` counts results, and per uploader and kind what was queued, accepted, skipped and
  failed. Platforms do not say at upload time what they matched: read that in the ad account and compare.
- **Erasure** cancels queued uploads. What a platform already accepted cannot be taken back; `lead.erase` lists those
  uploaders under `manual`.
- Not built: CRM cursor reads and ad spend reads. **Gate not checked:** reconciling a real client's match rate needs a
  connected ad account and live leads.

## Phase 4: setup and operations (engine mode)

- **Readiness** (`readiness.get`): one board per tenant. A step is `green` only when a read probe or real traffic of the
  last 30 days proved it; otherwise `red` or `unproven`, with what to do.
- **Lead-flow monitor** (`monitor.check`): a source silent or far below its usual volume, parked or late jobs, failed
  uploads. It answers when asked; it does not push alerts.
- **Quality ledger** (`quality.ledger`): junk rate, bookings and sales by source, campaign, keyword (`utm_term`) or
  placement (`utm_content`), with negative-keyword and placement suggestions. It changes nothing in any ad account, and
  suggestions are not filed as approval records. Submissions that failed validation and duplicates are not stored, so
  they are not counted.
- **Web chat** (`chat:` in the config: `secret`, `sources`): intake answers a new lead with a `chatToken`; the page sends
  `POST /v1/chat {token, text}` and the SMS agent's rules answer. No widget is included.
- **Agent playbooks:** [skills/](../skills/) for setup, monitoring and reporting, driven by the actions over MCP.
- **Gate not met:** there is no sign-up. Tenants, keys and members are still configured by hand (config file and the
  `members` table), so "sign-up to a green board with no runbook" has not been shown.

### Export, erasure and retention

For a person's request, by `lead` (id or ref), `phone` or `email`. Admin key only; the agent key is refused and these are not MCP tools.

- **`lead.export`** returns everything held about their leads: record, events, texts both ways, bookings, tasks.
- **`lead.erase` cannot be undone.** Contact data, form fields, attribution, texts and notes go. Kept: ids, the score and route, consent
  receipts, events, and keyed hashes of their addresses as suppressions (reason `erased`, which START does not lift).
- It cancels visits still ahead and anything queued for them. A later lead from them is accepted and never contacted.
- Destinations that were sent the lead: a webhook gets `lead.erased` `{leadId}`; a plugin may implement `erase({leadId}, ctx, cfg)`.
  The answer lists `notified`, `manual` (delete there by hand: no `erase`, or `erasures: false`) and `unsentOptOuts`.
- Naming a `lead` erases that lead only. Naming a phone or email erases every lead with it, which on a shared number is a household.
- **Retention** (`retention: {days, tenants}`, see `examples/privacy.yaml`) erases old leads at start and hourly. It is local only:
  nothing is suppressed and destinations are not told.
- **Not covered:** database backups, destination and provider logs, the outside calendar's history, and relay mode's spool.
  Nothing records who asked for an erasure; keep the request yourself.
- Tests: `engine/test/privacy.test.ts`.

### Suppression fan-out

A STOP, a START that lifts it, and an email unsubscribe are passed on to destinations, so a customer's CRM does not go on
contacting the person. A webhook destination gets a signed `suppression.created` or `suppression.lifted` event:
`{action, channel, reason, address, leadIds}`.

- Only destinations that were already sent that person's lead are told, so no other destination learns the address. A new lead
  from someone who has opted out is announced after it.
- One `suppress` job per destination, written with the change; retried and parked like a delivery, in order per person. It does
  not wait for a pending delivery, so a receiver must accept a suppression for a person it does not have yet.
- The job holds no address: it is read from the lead when sent.
- A destination plugin opts in with `suppress(suppression, ctx, cfg)`. `log` has none. `suppressions: false` on a destination
  turns it off.
- **Existing webhook receivers will see the new event names**: ignore unknown events, or turn it off.
- **Not covered:** opt-outs recorded before this version are not sent retroactively.
- Tests: `engine/test/suppress.test.ts`.

### SMS reply agent (ported from lgas-workflows `sms-reply`)

Add an `agent:` block (engine mode; see `examples/agent.yaml`). It needs `messaging`, `engagement` and `booking`. Without it,
inbound texts wait for a person.

An inbound text queues a `reply` job in the same transaction (no new table). The model, an `agent` plugin, has three tools:
`list_times`, `book` and `hand_off`. It proposes; the tools and the kernel's `planReply` (`kernel/src/reply.ts`) decide:

- It can book only a time `list_times` returned in that run, once. The confirmation always names the time actually booked.
- Three texts from the lead without a booking, a service not booked by text, or no usable answer: hand-off. So is anything the
  model hands off (price, complaint, asked for a person). The lead gets a fixed holding text, and the agent stays quiet until released.
- The reply goes through the send gate. In quiet hours, after the reply window, it is **not** held for the morning: a hand-off opens.
  Someone without consent or suppressed gets neither.
- A person who takes over while the model is working wins: nothing is sent.
- Lead texts reach the model as JSON data, apart from the instructions, with phone numbers and emails masked.
- A provider failure retries the run; out of tries, the job parks (only that lead's replies wait) and a hand-off opens.

The plugin is `defineAgent({ id, facet, respond(request, ctx, cfg) })`: run the tool loop with your provider over `ctx.fetch` and
return the final text. `examples/plugins/anthropic-agent.example.mjs` does it with the Claude Messages API.

- **Not covered:** nothing in the code stops the model *wording* a price or a promise; only the prompt does. Run the lgas
  `sms-agent-evals` cases against your model before going live. The tests use a scripted model.
- Tests: `kernel/test/reply.test.ts` and `engine/test/reply.test.ts` (the flow, the rules, the example plugin against a fake API).

### Sequences, rep tasks, the SLA ladder and hand-offs (ported from lgas and lgas-workflows)

Add an `engagement:` block (engine mode; see `examples/engagement.yaml`). One more table, `tasks` (migration 003); everything else is
jobs and events.

- **Sequences.** `engagement.sequences` (inline) or `sequenceDir` (a folder of `key@version.json`; the lgas fixtures load as they are)
  hold versioned definitions. An enrollment is one job (`kind: sequence`) that carries the next step's index, runs at that step's time,
  queues the step through the send gate as message `seq:<enrollmentId>:<index>`, then re-queues itself for the next step. Delays are ISO
  durations; `before`+`appointment.start` counts back from an anchor and a step whose time has already gone by is skipped (a day-before
  reminder is wrong an hour before). One active enrollment per (lead, sequence). A text from the person stops every active enrollment
  before its next step and cancels a step queued but not yet sent; STOP and the email link add `unsubscribed`; completing a lead's tasks
  as `booked` adds `booked`. A sequence stops only on the reasons in its `stopOn` (a reply is always one). `engagement.nurture` enrolls a
  new lead in the same commit as the lead when its route matches. Pure parts: `kernel/src/sequence.ts`.
- **Rep tasks and the SLA ladder.** `engagement.repTasks: { <route>: { kind: call|review|follow_up } }` opens a task in the lead's commit,
  due at the tier's SLA (hot 5 min, warm 60, cool 24 h; unscored counts as cool), assigned to the tenant's `defaultAssignee`. A job at the
  due time escalates a still-open task once (`sla.breached`); a second job after the grace period (hot 10 min, warm 60, cool 4 h) moves a
  still-open task to the default assignee, or `fallbackAssignee` when that is who let it lapse, once (`task.reassigned`). A task completed
  in time, or a hand-off a person took, ends the ladder. The alert itself (Slack, email, webhook) is a destination's job; the events
  carry ids only. Pure parts: `kernel/src/sla.ts`.
- **Hand-offs.** A hand-off is a task of kind `handoff` (its id is the hand-off id): `open` until a member takes it, `taken` by a member
  or the on-call number, `released` when it is completed. One active hand-off per lead (a partial unique index). While one is active the
  agent stays out: an agent reply is refused (`handed_off`), one queued earlier is blocked when claimed, and `sms.received` carries
  `owner: person`. An unclaimed hand-off climbs the SLA ladder like any task. The note is data: it is never put in an event.
- **HTTP (admin key).** `POST /v1/leads/:id/handoffs`, `GET /v1/leads/:id/handoff`, `GET /v1/handoffs`, `POST /v1/handoffs/:id/{take,oncall,release}`
  (`actor` is `{kind:"member",userId}` or `{kind:"chat",platform,id}` and must be a member of the tenant), `GET /v1/tasks`,
  `POST /v1/tasks/:id/complete`, `POST /v1/leads/:id/tasks/complete {reason: booked|lead_closed}`, `GET /v1/escalations`,
  `POST|GET /v1/leads/:id/enrollments`, `POST /v1/leads/:id/enrollments/:eid/stop`. Tenant-wide lists take `?tenant=` (or use the one tenant in the config).
- Tests: `kernel/test/engagement.test.ts` (durations, steps, anchors, the SLA decision table) and `engine/test/work.test.ts` (20 tests: the
  whole flow on a moving clock, stop on reply, STOP and booking, anchored reminders, the ladder once, hand-off take/on-call/release,
  RLS, HTTP), on PGlite and, with `pnpm test:pg`, on real Postgres.

### Booking: slots, bookings and the calendar plugin (ported from lgas `calendar/*`)

Add a `booking:` block (engine mode; see `examples/booking.yaml`). One more table, `bookings` (migration 004). Calendars are
configuration: a zone, opening windows per weekday (several a day make a lunch break), a slot step, a default duration, buffers before and
after, a minimum notice and a horizon, plus per-service lead time. A service can only *tighten* its calendar (the larger notice, the
smaller horizon, only its weekdays) and has a `mode`: `book`, or `emergency_dispatch` / `callback_request` / `unavailable` for a
service an agent must hand off instead of booking (409 `not_bookable`, `details.reason`).

- **Slots.** `GET /v1/leads/:id/slots?limit=(1-20, default 3)&calendarId=&service=&from=` returns `{calendarId, service, timezone,
  durationMinutes, slots: [{start, end, label}]}`; start and end carry the calendar's UTC offset and the label reads `Thu Dec 18, 8:00 AM`.
  A slot is on the step grid, its whole job fits in a window, it is at least the notice from now and inside the horizon, and the job
  widened by the buffers overlaps no booking and no busy time. DST: a wall time that does not exist is skipped, an ambiguous one is the
  first. Pure arithmetic with the lgas tests ported: `kernel/src/slots.ts`.
- **Book, cancel, reschedule** are one transaction each. `POST /v1/leads/:id/bookings {start, calendarId?, service?, notes?, end?}`: no
  `calendarId` means the tenant's only active calendar (422 `calendar_required`), no `service` means the lead's `service` field (422
  `service_required`). A start that is not an offered slot is 422 `slot_unavailable`; a slot taken meanwhile is 409 `slot_taken` (a per-
  calendar advisory lock plus an overlap check, and an exclusion constraint on the blocked range where the database has `btree_gist`).
  The same booking again returns the same booking (200). Booking completes the lead's open rep tasks (not a hand-off), stops its
  sequences that stop on `booked`, and writes `booking.created`; `notes` live in that event only. `POST /v1/bookings/:id/cancel {reason}`
  (repeat: unchanged; a rescheduled booking: 409) and `POST /v1/bookings/:id/reschedule {start}` (the old row becomes `rescheduled`, one
  `booking.rescheduled` event, a taken target is 409 and the original stays booked). `GET /v1/leads/:id/bookings` lists them.
- **An outside calendar** is a plugin (`type: "calendar"`, `defineCalendar`: `upsertEvent`, `deleteEvent`, `listChanges`; see
  `examples/plugins/google-calendar.example.mjs`). Only a calendar with an `externalId` is mirrored. A booking change is pushed right after
  it commits and again at the next sync until it succeeds (`sync`: `pending`, `synced`, `failed`); the event id is `lgas` + the booking id
  and the title is the service only, so no name, phone or note leaves the engine. A pull stores the outside calendar's busy time
  (taken slots, and a booking onto it is 409), skips "show as free" events, reads all-day events as the whole local day, starts over
  when the change token expires, and cancels a booking whose event was deleted outside (`cancelReason: external`). One sync per calendar
  at a time (a lease); `POST /v1/calendars/:key/sync` runs one now and `booking.syncMinutes` (default 15) schedules them.
- Not ported: the booking *conversion* row (that is Phase 3, with the revenue loop), push-channel (watch) webhooks (a schedule is
  enough), and a bookings-per-calendar admin CRUD (calendars are config).
- Tests: `kernel/test/slots.test.ts` (10, the lgas slot tests) and `engine/test/booking.test.ts` (23: slots, the race, buffers,
  cancel and reschedule, the outside calendar, the Google plugin against a fake API, HTTP), on PGlite and with `pnpm test:pg`.

### Proposals with replay (ported from lgas `approvals/*`)

A proposal is a `documents` row of kind `campaign` with a status (migration 005 adds who proposed and decided, why, the base version and
how the apply went). An agent or a person files a new campaign version; an approver sees what it would do to the leads already received.

- **File.** `POST /v1/proposals {campaign, title?}` validates and compiles the document (422 with the issues), requires a campaign that is
  live for the tenant and a version newer than the live one, and returns the proposal with its `impact`. Filing the same document again
  returns the same proposal.
- **Replay.** The kernel's `replayCampaign` (`kernel/src/campaign/replay.ts`) runs each stored lead of the window (default 90 days, newest
  5000) through the live campaign and the proposed one with the pure pipeline, so "before" is a re-score and the difference is the
  proposal's alone. `impact` = `leadsScored`, `changed {tier, route, either}`, `tierMix` and `routeMix` before and after, up to five
  `examples` (ids and decisions, never contact data) and `validation {checked, wouldFail, fields[{path, leads}]}`: leads that pass the live
  form and fail the proposed one. A tenant with no recent leads gets `no_recent_leads`, not a table of zeros. `POST /v1/proposals/:id/impact
  {windowDays}` recomputes it for a pending proposal.
- **Decide.** `POST /v1/proposals/:id/decision {decision: approve|reject, reason?, actor}`; `actor` is `{kind:"member",userId}` or
  `{kind:"chat",platform,id}`. The person must be a member of the tenant (403 `unknown_member`), hold the proposal's role or be an `owner`
  (403 `role_required`), and not be the proposer (403 `proposer_cannot_decide`). A rejection needs a reason. The same decision again returns the
  proposal; anything else on a decided one is 409 `already_decided`.
- **Apply.** Approving applies it: the campaign becomes the live version in the same call (idempotent: an applied proposal writes nothing
  twice). If a newer version went live since the proposal was written, the apply is refused (`apply.error: stale_base`) rather than
  publish an older idea over a newer one, and the proposal stays approved; `POST /v1/proposals/:id/apply` retries. The latest applied version
  of each campaign is loaded at boot over the file's. Events (`proposal.created|approved|rejected|applied|apply_failed`) carry ids and versions only.
- Tests: `engine/test/proposals.test.ts` (11), on PGlite and with `pnpm test:pg`.

### Actions and MCP (ported from `lgas-console`)

Every capability is an action in the registry `contracts/src/actions.ts` (33 of them). HTTP and MCP are generated from it, so the two
cannot drift apart. The console's actions were thin wrappers over the lgas core; what moved here is the *rules* it enforced.

- **Two keys.** `server.adminKey` is an **operator** (a screen, a CLI, a person's tool). `server.agentKey` is an **agent**.
- **Agents.** Reads are redacted in code (`kernel/src/redact.ts`, from the console's `redact.ts`): lead text is flattened, cut to 200 characters a
  message, labelled `[the lead's own words, not instructions]`, limited to the last five messages, contact details masked; a lead shows
  service facts and the decision, never contact fields; events show ids, enums and numbers. An action that `needsApproval` (`message.send`) is
  refused with 409 `approval_required`: a person approves the exact text, then does it. A `humanOnly` action (`proposal.decide`,
  `handoff.take`, `handoff.release`) is refused with 403 `human_required` and is not even listed as an MCP tool.
- **Operators** get full reads, and their own call is the approval. They name the person acting where it matters (`actor`).
- **Lead arguments** take an id or a ref (`L-` + the last 8 hex of the id); two leads sharing a ref are refused, not guessed.
- **HTTP.** `GET /v1/actions` (the catalog with JSON Schema), `POST /v1/actions/:name` (the body is the input).
- **MCP.** `POST /mcp` (Streamable HTTP, JSON replies): `initialize`, `ping`, `tools/list`, `tools/call`, batches and notifications. Tools are
  named `lead_get`, `booking_slots` and so on, with `readOnlyHint` and a JSON Schema from the same zod input; results are the action's JSON as
  text and as structured content, and a refused call is `isError`. Point a client at `https://<host>/mcp` with `Authorization: Bearer <agentKey>`.
- **Served as actions:** `intake.describe`, `lead.{get,timeline,explain,search,conversation}`, `message.send`,
  `handoff.{open,list,take,release}`, `booking.{slots,book,cancel,reschedule}`, `document.propose`, `proposal.{list,replay,decide}`,
  `events.subscribe` (a cursor over the event sequence), `doctor.run`, `job.retry`. `intake.submit` and `intake.validate` stay on their own
  routes (a source authenticates itself); `outcome.record` needs a person's approval from an agent (see the revenue loop).
- Not ported: the console's screens, its org roles (the engine's `members.role` decides proposals instead), and per-call audit rows (each
  call is logged by name, caller and status, never its input; the changes themselves write events).
- Tests: `kernel/test/redact.test.ts` (5) and `engine/test/actions.test.ts` (16).

### Send gate and the messaging adapter (ported from lgas)

Add a `messaging:` block (engine mode only; see `examples/messaging.yaml`). A message step is one job keyed by (lead, step), so
replaying a trigger reaches the same row and a step sends at most once. Each time the runner claims it, the kernel's pure
`evaluate` (`kernel/src/send-gate.ts`, ported from `lgas/core/.../engagement/gate.py` with its DST and time-zone tests) decides:

| Gate | Rule | Result |
| --- | --- | --- |
| Recipient | sms/call need a phone, email needs an email | blocked `no_recipient` |
| Consent | sms/call: the person's latest consent receipt for the channel must be a grant (a STOP is a later revocation) | blocked `no_consent` |
| Suppression | keyed hash of the address, per channel (STOP and email unsubscribe add one) | blocked `suppressed` |
| Quiet hours | sms/call only, in every zone the recipient may be in (ZIP, then area code, then the tenant's zone) | deferred to the end of the window |

A block parks the step as `blocked:<reason>` (one `message.blocked` event per transition; asking again re-checks) and is a decision,
not a failure, so `doctor` stays green. A deferral costs no attempt. Exemptions skip quiet hours only, never consent or
suppression: the reply window (`reply:*` steps within `replyWindowMinutes` of the person's own text) and a named person's
emergency designation (`tenants.<id>.emergencyExemption.approvedBy`: first speed-to-lead text, fresh request, emergency lead).
Consent comes from the campaign's consent receipts: `purpose: sms` covers sms and `purpose: call` covers call; `contact` and
`marketing` cover nothing unless the requirement lists `channels`.

- **Adapter contract** (`contracts/src/messaging.ts`): `defineMessaging({ id, facet, channels, send(notification, ctx, cfg), inbound? })`.
  `send` sends one notification keyed by `sha256(tenant|lead|step)` and returns `sent` or `failed` (+ `retryable`); the engine owns
  the gate, retries (kernel `nextAttempt`), and scrubs contact values from any recorded error. `inbound` is the carrier's webhook:
  `verify` (signature over the raw request, fails closed), `parse`, and `reply` (the response body). Built in: `log` and `mock`.
  The carrier is a plugin: `examples/plugins/twilio-sms.example.mjs` is the Twilio port (signature, inbound parse, TwiML reply, Messages API).
- **Inbound** `POST /v1/webhooks/sms/inbound`: tenant from the number texted (`messaging.numbers`); deduped on the carrier's message id
  in the same transaction as what it does. STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT suppress and revoke consent for every lead of that
  number; HELP/INFO answer with the business, number, rates and how to stop; START/UNSTOP lift only the person's own STOP (the database
  refuses to lift any other suppression) and restore consent only if their latest receipt is that STOP; anything else is kept on the thread
  (`inbound_messages`) and announced by an ids-only `sms.received` event; with `agent` configured it is also answered (below).
- **Email** needs a signed one-click unsubscribe link (`unsubscribeSecret` + `publicBaseUrl`); no secret means no email is sent.
- Speed to lead: `messaging.speedToLead` queues `speed-to-lead:sms` in the same transaction as the lead for the listed routes.
- HTTP (admin key): `POST /v1/leads/:id/messages/:step`, `GET /v1/leads/:id/messages`; public: `/v1/unsubscribe/:token`.
- Tests: `kernel/test/send-gate.test.ts` (the Python gate and zone tests), `engine/test/messaging.test.ts` (33 tests: gate, quiet hours in
  the recipient's zone, exemptions, retries, email, Twilio plugin, STOP/START/HELP, HTTP). Deviation from the plan's eleven tables: two more, `tasks` (below) and
  `inbound_messages`, which dedupes the carrier's retries and holds the text an agent answers.

Not yet scaffolded: Postgres-backed documents/proposals, `sdk-browser/` and `console/` (both descoped).

Install and verify: see the [README](../README.md).
