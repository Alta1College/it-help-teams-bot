/**
 * HTTP routes GLPI's core webhooks call: POST /glpi/followup and POST /glpi/solution.
 * The raw body is kept as text, because the signature is over the exact bytes GLPI sent.
 */
import express, { type Express, type Request, type Response } from 'express';
import { createHmac } from 'node:crypto';
import { verifySignature } from './glpi/signature.js';
import { decideWebhook, type TicketUpdate } from './glpi/webhook.js';
import type { Store } from './store.js';

export interface GlpiRouteDeps {
  secret: string;
  store: Store;
  /** The GLPI service user's ID, so the bot never echoes its own follow-ups. */
  serviceUserId: () => number;
  sendUpdate: (conversationId: string, update: TicketUpdate) => Promise<void>;
  log: (message: string) => void;
}

export interface WebhookResult {
  status: number;
  note: string;
}

/** The route logic without Express, so it can be unit tested. */
export async function handleGlpiWebhook(
  deps: GlpiRouteDeps,
  kind: string,
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
): Promise<WebhookResult> {
  const check = verifySignature(rawBody, timestamp, signature, deps.secret);
  if (!check.ok) {
    return { status: 401, note: `signature ${check.reason}` };
  }

  const serviceUserId = deps.serviceUserId();
  if (serviceUserId === 0) {
    // Without it we can't tell the bot's own follow-ups apart: let GLPI retry later.
    return { status: 503, note: 'GLPI service user not known yet' };
  }

  const decision = decideWebhook(rawBody, kind, serviceUserId);
  if (!decision.send) {
    return { status: 200, note: `ignored: ${decision.reason}` };
  }
  if (deps.store.hasSeen(decision.eventKey)) {
    return { status: 200, note: 'ignored: duplicate' };
  }
  const conversationId = deps.store.conversationForTicket(decision.update.ticketId);
  if (conversationId === null) {
    deps.store.markSeen(decision.eventKey);
    return { status: 200, note: 'ignored: not a Teams ticket' };
  }

  try {
    await deps.sendUpdate(conversationId, decision.update);
  } catch (e) {
    // 503 makes GLPI retry the queued webhook later.
    return { status: 503, note: `Teams send failed: ${(e as Error).name}` };
  }
  deps.store.markSeen(decision.eventKey);

  return { status: 200, note: `sent ${decision.eventKey} for ticket ${decision.update.ticketId}` };
}

/** GLPI's optional challenge–response check: answer HMAC(crc_token) with the shared secret. */
export function craAnswer(token: string, secret: string): string {
  return createHmac('sha256', secret).update(token, 'utf8').digest('hex');
}

export function registerGlpiRoutes(app: Express, deps: GlpiRouteDeps): void {
  const raw = express.text({ type: () => true, limit: '1mb' });

  app.get('/glpi/:kind', (req: Request, res: Response) => {
    const token = typeof req.query.crc_token === 'string' ? req.query.crc_token : '';
    if (token === '' || !/^[0-9a-f]{64}$/i.test(token)) {
      res.status(400).end();
      return;
    }
    res.type('text/plain').send(craAnswer(token, deps.secret));
  });

  app.post('/glpi/:kind', raw, async (req: Request, res: Response) => {
    const body = typeof req.body === 'string' ? req.body : '';
    const result = await handleGlpiWebhook(
      deps,
      String(req.params.kind),
      body,
      req.get('X-GLPI-timestamp'),
      req.get('X-GLPI-signature'),
    );
    deps.log(`webhook ${req.params.kind}: ${result.status} ${result.note}`);
    res.status(result.status).end();
  });
}
