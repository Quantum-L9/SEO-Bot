# Changelog

Every release has a section headed with its version and date. The release runner reads it.

## Unreleased

### Added

- A client's Search Console can be read as a user of its own Google Workspace domain, where that domain's administrator has authorized the service account for reading Search Console. Google's form for adding a service account to a property has refused new ones since April 2026. `search-performance` takes that user as its fourth value; one of another domain is refused. When Google refuses a sign-in, the error names Google's reason.

### Changed

- When Google refuses the key for the Chrome UX Report's own API, the same real-visit numbers are taken from PageSpeed's answer, which was fetched anyway. A page with too few visits is stored as such; the whole site's numbers are never stored as a page's.

- SEO-Bot works whether Website-Bot's repository is public or private. The check contract for live pages ships in the image, held to its digest, and is no longer read from GitHub. The comparison of the shared packages falls back to a lock file when Website-Bot cannot be read.

## 2.3.0 - 2026-12-30

### Added

- An operation for l9-deploy's Release Operation: `target-keywords`. It sets the search terms a client is looked up for, or removes them. Until it is confirmed it only says what they would cost. `client-add` stores none, so until now an added client was never looked up and nothing said so.
- The dashboard lists a client without search terms as not looked up, and every job that had nothing to work on logs `Nothing to do for this client` with the reason.

### Changed

- Perplexity calls count toward the daily, weekly and monthly spending limits, as every other paid call does. Each is reserved before it is sent and then counted at the cost its reply names. An answer is limited to 4,096 tokens.
- Updated: fastify, @fastify/rate-limit, nodemailer and openai.

### Fixed

- Every scheduled job runs at its time in `BOT_TIMEZONE`, New York. The setting never reached the scheduler, so jobs ran at those hours in UTC, four or five hours early. The stored schedules move at the next start. A zone name that does not exist now stops the start.
- FAQ and ranking-plan proposals say when the same kind of change was tried before and did not work, and the model that writes a ranking plan is told what failed for the keyword.
- The deployment names Website-Bot's check contract 1.3.0. Without it every live check of a registered site would have reported a critical finding, and no page could have been verified.
- The log no longer holds the e-mail address a weekly report was sent to, or was refused for.
- A failed database query no longer leaves its values in the log, in the job table or in the job queue. The error named every one of them, names, addresses and keys included. It now names the statement and the PostgreSQL error code. E-mail addresses are taken out of every log line.
- The dashboard shows what all paid calls cost today and this month. It showed the AI calls alone.
- An alert that reaches nobody, because neither e-mail nor Telegram is set up, is logged as that and no longer as sent. The dashboard says it too.

## 2.2.0 - 2026-12-29

### Added

- Two contracts for Advertising-Bot (ADR-0029), in `contracts/advertising/`: whether a landing page is a verified release, and delivering a paid result once. Both are closed until `ADVERTISING_BOT_API_KEY` is set and an operator binds the client.
- Each live check keeps its verdict per page, under the production release it checked.
- An operation for l9-deploy's Release Operation: `advertising`.
- The reporting view `paid_performance_signals`.

### Changed

- A new production release queues a live check at once, also when its site spec did not change. The check is free.

### Fixed

- The port on C2 is 18110. L9-Ops-MCP was deployed on 18100, the port this product declared, so a deploy could not have started the container.
- A deploy is accepted only when `/health` answers the released version. Until now any answer with status 200 was enough.
- A test double that the release scan would have refused, as it refused 2.1.2.
- One site has one spending total. AI calls were counted under one id and builds and search data under another once Website-Bot had registered the site, so each limit could be used twice. Spend already recorded counts.
- A remedy that was released, measured and did not work is not proposed again for the same finding. The finding goes to a person with what was learned. Until now it was proposed again at the next run.
- With governed memory on, a failed remedy is kept as something to avoid and is never promoted to an insight. Only successes were kept. Memory stays off on C2.
- With `NODE_ENV=production` the bot does not start unless `DAILY_SPEND_CAP` and `DEFAULT_CLIENT_MONTHLY_BUDGET` are stated and valid. Without them it ran with no daily limit and 200 USD a month.

### Database

- Migration `0014` adds one table, one index and one view. It changes no stored row.

## 2.1.3 - 2026-12-26

The release scan refused 2.1.2, so it was published and never deployed. This release carries everything 2.1.2 names below.

### Fixed

- The two findings of the release scan. Both were one test that put a database name into its SQL text; the name is now fixed and the statements are constants.

## 2.1.2 - 2026-12-25

The first release prepared to run on C2. The deploy of 2.1.1 stopped before its container started.

### Added

- Engagement is stored by complete day, and a day that could not be read says so.
- Four findings from Google Search and visitor behaviour, each with its own verdict (ADR-0028). They compare a site with itself, and a verdict that chance could explain is withheld.
- The free Search Console job is scheduled. It is off for each client until an operator turns it on.
- Backlink prospects are qualified on real data, and a link counts only when the page that carries it was read. Drafts are never sent.
- The outcome report, the dashboard and a weekly e-mail show visits, links and whether changes worked. Leads and revenue are named as not connected.
- Two operations for l9-deploy's Release Operation: `client-add` and `search-performance`.

### Fixed

- The image names its user by number, `1000`. The deploy refuses a name, because it cannot prove that a name is not root.
- A migration needs `DATABASE_URL` and no other setting. The deploy starts it with the vault's values only, so it would have refused to run.

### Database

- Migrations `0012` and `0013` add columns, two indexes and a view. They change no stored row.

## 2.1.1 - 2026-12-25

The release scan refused 2.1.0. This release passed it.

### Fixed

- The 18 findings of the release scan. Seventeen were tests that used `Object.assign`; they now define the properties, which cannot replace a prototype. The other was the improvement-proposals route: it returns its list, and the response stays the same JSON.
- The version in `/health` and in build-intelligence artifacts is read from `package.json`.
- The image no longer carries npm and the other build tools, one of which had a critical vulnerability, and takes the system's security updates.

## 2.1.0 - 2026-12-25

The first tagged release, prepared for C2 at `seo-bot.quantumaipartners.com` (ADR-0027). It ships on the same bot-interop contract, 1.12.0, as Website-Bot 3.1.0.

### Added

- `.l9/deployment.yaml`: the container, its PostgreSQL and Redis, backups with a restore test, and the address.
- `.github/workflows/l9-release.yml`: a release tag publishes one image and requests its deployment.
- `.l9/release.json`: the organization's release runner can release this repository.

### Changed

- Production uses the hosted PostHog.
- `/health` reports the released version. It always said 1.0.0.

### Database

- Migrations through `0011` are applied before the new container starts.
