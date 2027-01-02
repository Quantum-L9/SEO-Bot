# ADR-0030: Search Console Is Read by a User's Consent

## Status
**Accepted** (2027-01-02, operator: ordinary read-only OAuth with refresh tokens, not domain-wide
delegation).

## Context

The daily Search Console job (ADR-0028 uses its rows) read with a Google service account that had to
be a user of each property. Since April 2026 Google's form refuses new service accounts with "Failed
to add user: email not found", so a new one cannot be given access.

Three ways remain:

| Way | What it opens |
|---|---|
| Make the service account an owner of the property | More than reading |
| Domain-wide delegation in the client's Google Workspace | Every user of that domain, whatever this code allows itself |
| OAuth consent of one user, for `webmasters.readonly`, with a refresh token | Reading what that one user can see |

## Decision

1. Each client is read with the consent of one Google user, for `webmasters.readonly` and nothing else.
2. The operation `search-console-link` prints a link for one client. It is signed and works for 7 days,
   once: a link older than the consent in use is refused. It is no secret: whoever opens it can only connect that client, and only with an account that can
   see the client's property.
3. Google answers this server. No token passes through a person, a chat or a log.
4. The refresh token is stored per client, sealed with AES-256-GCM and bound to the client's id. The
   key is derived from the OAuth client's secret, which the vault holds and the database does not.
   Changing that secret therefore needs new consent.
5. Access is renewed at each run. When the consent no longer works, because Google ended it or its
   user lost the property, the job fails and an alert is sent, again each week until a new consent. A
   fault of this server's own settings is reported as that, and no consent is touched. A consent that
   ended is never replaced by the service account.
6. The OAuth app is "External" and "In production". In "Testing" Google ends a consent after 7 days;
   "Internal" admits only users of our own organization, and clients are others. Below 100 users Google
   asks for no verification, and shows a warning on the consent page instead.
7. The service account stays for clients without a consent.

## Consequences

- A consent reads everything its user can see in Search Console. Choose a user who sees only that
  client's property where there is one. The ownership check of the property
  (`property-ownership.ts`) still decides what is asked for.
- It ends when the user revokes it, when it was unused for six months, when that
  user loses the property, or when a Workspace administrator blocks the app.
- No operation disconnects a client. `search-performance ... off` stops the reading, and the user can
  withdraw the consent at Google.
- Google's rules were read on 2027-01-02:
  [OAuth 2.0](https://developers.google.com/identity/protocols/oauth2),
  [publishing status](https://support.google.com/cloud/answer/15549945),
  [verification](https://support.google.com/cloud/answer/13464323).
