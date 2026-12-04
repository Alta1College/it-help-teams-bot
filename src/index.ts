/**
 * IT Help bot: Teams chat <-> GLPI tickets. See docs/15-teams-bot-design.md.
 *
 * One HTTP server (Express) carries both:
 *   POST /api/messages   Teams (JWT checked by the Teams SDK)
 *   POST /glpi/:kind     GLPI core webhooks (HMAC checked by us)
 *   GET  /health         for Docker and the reverse proxy
 */
import http from 'node:http';
import express from 'express';
import { App, ExpressAdapter } from '@microsoft/teams.apps';
import { MessageActivityInput } from '@microsoft/teams.api';
import { loadConfig } from './config.js';
import { ConversationHandler } from './conversation.js';
import { GlpiClient } from './glpi/client.js';
import { registerGlpiRoutes } from './glpiRoutes.js';
import { HELP_TEXT, outcomeReply, updateCard } from './messages.js';
import { Store } from './store.js';

const log = (message: string): void => console.log(`${new Date().toISOString()} ${message}`);

const config = loadConfig();
const store = new Store(config.dbPath);
const glpi = new GlpiClient(config.glpi);
const handler = new ConversationHandler(glpi, store, config.loginFormat, log);

let serviceUserId = 0;
async function refreshServiceUser(): Promise<void> {
  try {
    serviceUserId = (await glpi.whoAmI()).id;
    log(`GLPI service user id ${serviceUserId}`);
  } catch (e) {
    log(`GLPI not reachable yet (${(e as Error).message}); will retry`);
  }
}

const expressApp = express();
expressApp.disable('x-powered-by');
expressApp.get('/health', (_req, res) => {
  res.json({ status: 'ok', glpi: serviceUserId > 0 });
});

const app = new App({ httpServerAdapter: new ExpressAdapter(expressApp) });

app.on('install.add', async ({ send }) => {
  await send(HELP_TEXT);
});

app.on('message', async ({ activity, send, api }) => {
  // 1:1 chats only: in group chats and channels several people share one conversation.
  if (activity.conversation.conversationType !== 'personal') {
    return;
  }
  const aadObjectId = activity.from.aadObjectId ?? '';
  if (aadObjectId === '') {
    await send(outcomeReply({ kind: 'no_account' }, (id) => glpi.ticketUrl(id)));
    return;
  }

  const outcome = await handler.handle({
    conversationId: activity.conversation.id,
    aadObjectId,
    text: activity.text ?? '',
    getUpn: async () => {
      const member = await api.conversations.getMemberById(activity.conversation.id, activity.from.id);
      return member.userPrincipalName ?? null;
    },
  });

  await send(outcomeReply(outcome, (id) => glpi.ticketUrl(id)));
});

registerGlpiRoutes(expressApp, {
  secret: config.webhookSecret,
  store,
  serviceUserId: () => serviceUserId,
  log,
  sendUpdate: async (conversationId, update) => {
    const card = updateCard(update, glpi.ticketUrl(update.ticketId));
    await app.send(conversationId, new MessageActivityInput().addCard('adaptive', card));
  },
});

await app.initialize(); // registers /api/messages on Express; does not listen
await refreshServiceUser();
store.pruneSeen();

let minutes = 0;
setInterval(() => {
  if (serviceUserId === 0) {
    void refreshServiceUser(); // webhooks get 503 (GLPI retries) until this works
  }
  if (++minutes % (24 * 60) === 0) {
    store.pruneSeen();
  }
}, 60 * 1000).unref();

const server = http.createServer(expressApp);
server.listen(config.port, () => log(`IT Help bot listening on port ${config.port}`));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
