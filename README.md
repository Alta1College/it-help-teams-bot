# IT Help: Teams bot for GLPI

A Teams chat bot for Alta-1 College IT. People message **IT Help** in Teams; the bot logs a GLPI ticket in their name, adds their later messages as follow-ups, and posts IT's public replies and solutions back into the chat.

- **Design:** `docs/15-teams-bot-design.md` (outside this repository).
- **No GLPI plugin needed:** it uses GLPI's own REST API and webhooks.

**Status: v0.1, not yet compiled or run.** Build and test it on the test server only.

## How it works

```
Teams ──/api/messages──▶ bot ──HL API (service user)──▶ GLPI
  ▲                       │                               │
  └──── proactive msg ◀── /glpi/followup, /glpi/solution ◀┘ (core webhooks, HMAC signed)
```

- **Libraries:** Teams SDK (`@microsoft/teams.apps` 2.2), Express and Node's built-in SQLite.
- **Stored data:** the database holds only IDs: chat ↔ ticket, plus which webhook events were already handled. It stores no message text and no names, and logs hold the same, IDs only.

## Chat commands

| Type | Does |
|---|---|
| anything | First message: new ticket. Later: added to the same ticket until it is closed. |
| `new` | The next message starts a separate ticket |
| `help` | What the bot does |

## Setup

### 1. Microsoft 365 (Teams admin)

1. In the **Teams Developer Portal**, create an app and add a bot. Choose to create the bot there (Teams-managed: no Azure subscription), **single tenant**.
2. Set the bot endpoint to `https://<bot-host>/api/messages`.
3. Create a client secret and note its expiry date. Note the client ID and the tenant ID.
4. Build the app package:
   - Copy `appPackage/manifest.json` and replace `{{CLIENT_ID}}` and `{{GLPI_HOST}}`.
   - Add `color.png` (192×192) and `outline.png` (32×32, white on transparent).
   - Zip the three files.
5. Upload the zip as a custom app for testers first. Publish it to the org catalog later.

### 2. GLPI

1. **Profile** "Teams bot (API)":
   - Tickets: create, see all, **assign** (the bot sets the requester through the ticket's team).
   - Followups: add to all tickets.
   - Users: read.
2. **User** `svc-teams-bot`: a local account with a strong password and that profile on the root entity (recursive).
3. **Setup > OAuth clients:** add a client with the `api` scope and the password grant.
4. **Setup > Webhooks:** add two webhooks, both with the **default payload** (no custom template), the same random secret of 32 or more characters, root entity + recursive, and 5 retries.

   | Item type | Event | URL |
   |---|---|---|
   | Followup | New | `https://<bot-host>/glpi/followup` |
   | Solution | New | `https://<bot-host>/glpi/solution` |

5. Set the **queuedwebhook** automatic action to run every minute, so replies reach Teams quickly.

### 3. Server (Docker)

1. On the server, copy `.env.example` to `.env` and fill it in.
2. Start the bot:

   ```sh
   docker compose up -d --build
   ```
3. The building step runs the unit tests. The container listens on `127.0.0.1:3978`.
4. Point the reverse proxy (HTTPS) for `<bot-host>` at it. Teams needs `/api/messages` and GLPI needs `/glpi/*`. Keep `/health` internal if possible.
5. The bot needs outbound access to `login.microsoftonline.com`, `smba.trafficmanager.net` and GLPI.
6. Data lives in the `teams-bot-data` volume (one SQLite file). Back it up with the server.

## Tests

The unit tests cover:
- signature checks
- the webhook filter
- HTML↔text conversion
- the conversation rules
- the GLPI client (with a fake `fetch`)
- the config checks

Run them with:

```sh
npm install
npm test
```

## Test plan (test server)

The items to verify against `/api.php/doc` are listed in the design doc. In short:

1. **New ticket:** message the bot. The ticket should appear with you as the only requester and request source "Teams".
2. **Follow-up:** send a second message. It should appear as your follow-up, not the service user's. It must not come back to you in Teams.
3. **Replies:** as a tech, add a public follow-up, which should appear in Teams. Add a private one, which must not.
4. **Solve:** solve the ticket. A "solved" card appears in Teams. Reply and check that GLPI handles it as a reply to the solution.
5. **Close and `new`:** close the ticket, then message again: a new ticket. Then type `new` and check the next message starts another ticket.
6. **Failure handling:** stop the bot, add a tech reply, and start the bot again. GLPI's retry should deliver the reply once.
7. **Unknown user:** use a Teams account without a GLPI user. You should get the "can't find your account" reply, and no ticket should be created.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
