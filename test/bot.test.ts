import { strict as assert } from 'node:assert';
import { beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { ConversationHandler, loginFromUpn, titleFrom, type GlpiPort, type IncomingMessage } from '../src/conversation.js';
import { GlpiClient, GlpiError, rsqlQuote, type GlpiTicket } from '../src/glpi/client.js';
import { sign } from '../src/glpi/signature.js';
import type { TicketUpdate } from '../src/glpi/webhook.js';
import { craAnswer, handleGlpiWebhook, type GlpiRouteDeps } from '../src/glpiRoutes.js';
import { Store } from '../src/store.js';

class FakeGlpi implements GlpiPort {
  calls: string[] = [];
  users = new Map<string, number>([['jo@school.example', 31]]);
  statuses = new Map<number, number>();
  nextId = 100;
  fail = false;

  async findUserByLogin(login: string) {
    this.calls.push(`find ${login}`);
    const id = this.users.get(login);
    return id ? { id, username: login } : null;
  }
  async createTicket(title: string, _description: string, requesterId: number) {
    if (this.fail) throw new GlpiError('down', 502);
    const id = this.nextId++;
    this.statuses.set(id, 1);
    this.calls.push(`create ${id} "${title}" for ${requesterId}`);
    return id;
  }
  async addFollowup(ticketId: number, _text: string, authorId: number) {
    this.calls.push(`followup ${ticketId} by ${authorId}`);
    return 500 + ticketId;
  }
  async getTicket(ticketId: number): Promise<GlpiTicket> {
    const status = this.statuses.get(ticketId);
    if (status === undefined) throw new GlpiError('not found', 404);
    return { id: ticketId, name: 't', status };
  }
}

function msg(text: string, conversationId = 'conv-1', aadObjectId = 'aad-1'): IncomingMessage {
  return { conversationId, aadObjectId, text, getUpn: async () => 'jo@school.example' };
}

describe('helpers', () => {
  it('builds logins like entrasync', () => {
    assert.equal(loginFromUpn(' Jo@school.example ', 'upn'), 'Jo@school.example');
    assert.equal(loginFromUpn('jo@school.example', 'upn_local'), 'jo');
  });

  it('makes a ticket title from the first non-empty line', () => {
    assert.equal(titleFrom('\n  Printer   in B12 jammed \nmore detail'), 'Printer in B12 jammed');
    const long = titleFrom('word '.repeat(40));
    assert.ok(long.length <= 80 && long.endsWith('…') && !long.includes('wor…'));
  });

  it('quotes RSQL values', () => {
    assert.equal(rsqlQuote('a"b\\c'), '"a\\"b\\\\c"');
  });
});

describe('ConversationHandler', () => {
  let glpi: FakeGlpi;
  let store: Store;
  let handler: ConversationHandler;

  beforeEach(() => {
    glpi = new FakeGlpi();
    store = new Store(':memory:');
    handler = new ConversationHandler(glpi, store, 'upn');
  });

  it('creates a ticket, then adds follow-ups to it', async () => {
    assert.deepEqual(await handler.handle(msg('Printer jammed')), { kind: 'created', ticketId: 100 });
    assert.deepEqual(await handler.handle(msg('It is in B12')), { kind: 'added', ticketId: 100 });
    assert.deepEqual(glpi.calls, ['find jo@school.example', 'create 100 "Printer jammed" for 31', 'followup 100 by 31']);
    assert.equal(store.conversationForTicket(100), 'conv-1');
    assert.equal(store.hasSeen('followup:600'), true, 'own follow-up must not be echoed back');
  });

  it('keeps adding to a solved ticket but starts a new one when closed', async () => {
    await handler.handle(msg('First'));
    glpi.statuses.set(100, 5);
    assert.deepEqual(await handler.handle(msg('Still broken')), { kind: 'added', ticketId: 100 });
    glpi.statuses.set(100, 6);
    assert.deepEqual(await handler.handle(msg('Another problem')), { kind: 'created', ticketId: 101 });
    assert.equal(store.conversationForTicket(100), 'conv-1', 'old ticket still posts to the chat');
  });

  it('"new" starts a separate ticket; "help" and empty text do nothing', async () => {
    await handler.handle(msg('First'));
    assert.deepEqual(await handler.handle(msg('New.')), { kind: 'new_started' });
    assert.deepEqual(await handler.handle(msg('Second issue')), { kind: 'created', ticketId: 101 });
    assert.deepEqual(await handler.handle(msg('help')), { kind: 'help' });
    assert.deepEqual(await handler.handle(msg('   ')), { kind: 'empty' });
  });

  it('refuses unknown users and reports GLPI errors without throwing', async () => {
    const unknown: IncomingMessage = { ...msg('Hi'), getUpn: async () => 'nobody@school.example' };
    assert.deepEqual(await handler.handle(unknown), { kind: 'no_account' });
    assert.deepEqual(await handler.handle({ ...msg('Hi'), getUpn: async () => null }), { kind: 'no_account' });
    glpi.fail = true;
    assert.deepEqual(await handler.handle(msg('Hi')), { kind: 'error' });
  });

  it('starts a new ticket if the linked one was deleted', async () => {
    await handler.handle(msg('First'));
    glpi.statuses.delete(100);
    assert.deepEqual(await handler.handle(msg('Hello?')), { kind: 'created', ticketId: 101 });
  });
});

describe('handleGlpiWebhook', () => {
  const secret = 's'.repeat(40);
  let store: Store;
  let sent: Array<{ conversationId: string; update: TicketUpdate }>;
  let deps: GlpiRouteDeps;
  let sendFails: boolean;

  const call = (kind: string, item: Record<string, unknown>, sig?: string) => {
    const body = JSON.stringify({ item, event: 'new', parent_item: { id: item.items_id, name: 'Printer' } });
    const ts = String(Math.floor(Date.now() / 1000));
    return handleGlpiWebhook(deps, kind, body, ts, sig ?? sign(body, ts, secret));
  };
  const tech = { id: 700, itemtype: 'Ticket', items_id: 100, content: '<p>On my way</p>', is_private: false, user: { id: 7, name: 'Sam' } };

  beforeEach(() => {
    store = new Store(':memory:');
    store.linkTicket('conv-1', 'aad-1', 31, 100);
    sent = [];
    sendFails = false;
    deps = {
      secret,
      store,
      serviceUserId: () => 99,
      log: () => {},
      sendUpdate: async (conversationId, update) => {
        if (sendFails) throw new Error('Teams down');
        sent.push({ conversationId, update });
      },
    };
  });

  it('posts a technician reply into the linked chat once', async () => {
    assert.equal((await call('followup', tech)).status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.conversationId, 'conv-1');
    assert.equal(sent[0]?.update.text, 'On my way');
    assert.equal((await call('followup', tech)).note, 'ignored: duplicate');
    assert.equal(sent.length, 1);
  });

  it('rejects bad signatures and asks GLPI to retry when Teams or GLPI is down', async () => {
    assert.equal((await call('followup', tech, 'bad')).status, 401);
    sendFails = true;
    assert.equal((await call('followup', tech)).status, 503);
    sendFails = false;
    assert.equal((await call('followup', tech)).status, 200, 'the retry still goes through');
    deps.serviceUserId = () => 0;
    assert.equal((await call('followup', { ...tech, id: 701 })).status, 503);
  });

  it('ignores tickets not started from Teams and follow-ups the bot wrote', async () => {
    assert.equal((await call('followup', { ...tech, items_id: 555 })).note, 'ignored: not a Teams ticket');
    store.markSeen('followup:800');
    assert.equal((await call('followup', { ...tech, id: 800, user: { id: 31 } })).note, 'ignored: duplicate');
    assert.equal(sent.length, 0);
  });

  it('answers the challenge-response check like GLPI expects', () => {
    // GLPI checks hash_hmac('sha256', token, secret) against our answer.
    assert.equal(craAnswer('abc', 'key'), '9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab');
  });
});

describe('GlpiClient', () => {
  it('gets a password-grant token once and reuses it', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith('/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 5, name: 'Printer', status: { id: 2 } }), { status: 200 });
    }) as typeof fetch;
    const client = new GlpiClient(
      { baseUrl: 'https://glpi.example.org/', clientId: 'c', clientSecret: 's', username: 'svc', password: 'p', entityId: 0 },
      fakeFetch,
    );

    assert.deepEqual(await client.getTicket(5), { id: 5, name: 'Printer', status: 2 });
    await client.getTicket(5);

    assert.equal(requests.length, 3);
    assert.equal(requests[0]?.url, 'https://glpi.example.org/api.php/token');
    const form = new URLSearchParams(String(requests[0]?.init.body));
    assert.equal(form.get('grant_type'), 'password');
    assert.equal(form.get('scope'), 'api');
    const headers = requests[1]?.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer tok');
    assert.equal(headers['GLPI-Entity'], '0');
    assert.equal(requests[1]?.url, 'https://glpi.example.org/api.php/v2/Assistance/Ticket/5');
    assert.equal(client.ticketUrl(5), 'https://glpi.example.org/front/ticket.form.php?id=5');
  });

  it('raises GlpiError with the status and no response body', async () => {
    const fakeFetch = (async (url: string) =>
      url.endsWith('/token')
        ? new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        : new Response('secret ticket text', { status: 500 })) as typeof fetch;
    const client = new GlpiClient({ baseUrl: 'https://g.example', clientId: 'c', clientSecret: 's', username: 'u', password: 'p' }, fakeFetch);

    await assert.rejects(client.getTicket(1), (e: unknown) => e instanceof GlpiError && e.status === 500 && !e.message.includes('secret'));
  });
});

describe('loadConfig', () => {
  const base = {
    CLIENT_ID: 'a',
    CLIENT_SECRET: 'b',
    TENANT_ID: 'c',
    GLPI_URL: 'https://glpi.example.org/',
    GLPI_CLIENT_ID: 'd',
    GLPI_CLIENT_SECRET: 'e',
    GLPI_USERNAME: 'svc',
    GLPI_PASSWORD: 'f',
    GLPI_WEBHOOK_SECRET: 'z'.repeat(32),
  };

  it('reads settings with defaults', () => {
    const config = loadConfig(base);
    assert.equal(config.port, 3978);
    assert.equal(config.loginFormat, 'upn');
    assert.equal(config.glpi.baseUrl, 'https://glpi.example.org');
    assert.equal(config.glpi.entityId, undefined);
  });

  it('refuses missing, weak or unsafe settings', () => {
    assert.throws(() => loadConfig({ ...base, TENANT_ID: '' }), /TENANT_ID/);
    assert.throws(() => loadConfig({ ...base, GLPI_WEBHOOK_SECRET: 'short' }), /32/);
    assert.throws(() => loadConfig({ ...base, GLPI_URL: 'http://glpi.example.org' }), /https/);
    assert.throws(() => loadConfig({ ...base, LOGIN_FORMAT: 'email' }), /LOGIN_FORMAT/);
    assert.throws(() => loadConfig({ ...base, GLPI_ENTITY_ID: '-1' }), /whole number/);
  });
});
