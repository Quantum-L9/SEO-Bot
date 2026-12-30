# Advertising-Bot's two contracts

Decision: [ADR-0029](../../adr/ADR-0029-advertising-bot-asks-and-reports-through-two-contracts.md).
The contracts are the files; this page only explains them.

| Contract | File | Route |
| --- | --- | --- |
| `urn:l9:seo-bot:landing_release:1.0` | [landing_release.v1.json](../../contracts/advertising/landing_release.v1.json) | `GET /api/advertising/v1/landing-release?tenant_ref=&url=` |
| `urn:l9:seo-bot:paid_signal:1.0` | [paid_signal.v1.json](../../contracts/advertising/paid_signal.v1.json) | `POST /api/advertising/v1/paid-signals` |

Each file has the JSON Schema of the request and of every answer, the rules, and how each answer maps
to Advertising-Bot's port.

## Reading an answer

Only a body with the contract's id and an `outcome` is an answer. Everything else is no answer: 400,
401, 403, 425, 429 (more than 120 requests a minute from one address), 5xx, a timeout. For a landing page
that means `unavailable`. For a signal it means "send the same one again".

A page is verified when `verification` is `pass` and `verified_at <= now < valid_until`:

```json
{
  "contract": "urn:l9:seo-bot:landing_release:1.0",
  "outcome": "found",
  "release": {
    "tenant_ref": "acme",
    "url": "https://www.example.com/offer",
    "release_ref": "acme:build:3f1c…",
    "verification": "pass",
    "verified_at": 1798340400,
    "valid_until": 1798434000
  },
  "provenance": {
    "released_at": 1798297200,
    "content_digest": "9b74…",
    "check_contract_version": "1.3.0",
    "checks": []
  }
}
```

Ask for the page's address as the site's sitemap has it, without a query. A closing slash is part of
it.

## Opening it for a client

1. Put `ADVERTISING_BOT_API_KEY` (32 characters or more, unlike every other key) in the Infisical
   project `seo-bot`, and the same value where Advertising-Bot reads its secrets. Without it the
   routes answer 401.
2. Bind the client to the name Advertising-Bot uses for it, with the operation `advertising`
   (RUNBOOK, "On C2"). `off` with the same name closes it.
3. The client needs a production release with a site spec, and its `verify` capability on (a handoff
   with a site spec turns it on).
4. `DISCOVERABILITY_CONTRACT_SOURCE` must name Website-Bot's check contract 1.2.0 or later.
   `.l9/deployment.yaml` names 1.3.0, the copy in the image. SEO-Bot 2.2.0 was deployed without it
   and verifies no page.

## Reading the paid results

`paid_performance_signals` in the [reporting gateway](../../README.md). An operator sees client and
topic; the agent audience sees figures and dates only.

## Changing a contract

Within 1.0 nothing a caller relies on may change. Anything else is a new id under a new path, beside
this one. After editing `src/api/advertising/contracts.ts`, run the command in
`scripts/contracts/advertising.ts`.
