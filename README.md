# Argus — AI Invoice & Accounting Automation

Argus is a production-oriented platform that ingests supplier invoices and bank statements, extracts structured data with LLMs, validates it against accounting rules, runs them through a review workflow, and exports journal entries to a range of accounting systems.

> **Note:** This is a sanitized public showcase of a private project originally built for a client. Real client data, credentials, sales/strategy documents, and sample documents have been removed; seed data is synthetic. The engineering — API, AI extraction pipeline, validators, export adapters, auth/RBAC, and tests — is intact.

## What it does

- **Document ingestion** — upload invoices/bank statements (PDF/image), or pull them automatically over IMAP.
- **AI extraction** — multi-provider LLM extraction (Anthropic Claude, Google Gemini, OpenAI) with a normalized schema, retry, and provider fallback so a single provider outage or rate-limit doesn't stop processing.
- **Validation** — VAT-number/VIES checks, totals and arithmetic validation, duplicate detection, and field-level confidence.
- **Accounting workflow** — invoices move through a review state machine (extracted → reviewed → approved → exported) with an audit trail and role-restricted transitions.
- **Journal generation & export** — generates double-entry journal entries and exports them through pluggable adapters for multiple Bulgarian and international accounting systems (NetSuite, SAP B1, Microinvest/Delta, Ajur, Plus-Minus, SAF-T, NAP VAT, generic CSV, webhook, and more).
- **Bank reconciliation** — parses bank statements and matches transactions against invoices.

## Architecture

| Area | Where |
|---|---|
| HTTP API + app server | `server.js` (Express) |
| Persistence + schema/migrations | `db.js` (SQLite via `better-sqlite3`) |
| AI extraction providers | `ai/` |
| Document/bank parsers | `parsers/`, `bank-module.js` |
| Validation rules | `validators/`, `classify-module.js` |
| Export adapters | `adapters/` |
| External integrations (IMAP, etc.) | `integrations/` |
| Background work | `queue/` |
| Auth & RBAC | `auth.js`, `rbac.js`, `claudeAuth.js` |
| Web UI | `public/` |

**Stack:** Node.js 20+, Express, better-sqlite3, JWT auth, bcrypt, Helmet, rate limiting. AI via `@anthropic-ai/sdk`, `@google/genai`, and `openai`.

## Getting started

```bash
npm install
cp .env.example .env        # then fill in your keys
npm start                   # serves on PORT (default 3000)
```

Open `http://localhost:3000`. With `FIXTURE_MODE` enabled the app runs on bundled fixtures and needs no AI keys, which is handy for a quick look without provider credentials.

### Environment

See `.env.example`. Key variables:

- `ANTHROPIC_API_KEY` (and optionally `GEMINI_API_KEY` / `OPENAI_API_KEY`) — extraction providers
- `JWT_SECRET` — set to a random 64-char string
- `FIXTURE_MODE` — `off` for live AI, or a fixture mode to run without keys
- `DB_PATH` — SQLite location (default `data/automaton.db`)

## Tests

```bash
npm test                # test-demo.js — end-to-end demo flow
node smoke-test.js      # smoke checks against a running server
node full-test.js       # fuller API integration pass
```

## Highlights for reviewers

- Multi-provider AI abstraction with **retry + fallback** rather than a single hard-coded model.
- Pluggable **export-adapter** architecture — adding a new accounting target is a self-contained module.
- Real **auth/RBAC**, rate limiting, and an **audit-friendly** workflow state machine.
- Designed to degrade gracefully (fixture mode, provider fallback) so a demo or a provider outage never hard-fails.

## License

ISC. Showcase repository — not affiliated with or containing data from any client.
