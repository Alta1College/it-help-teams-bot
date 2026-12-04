/**
 * Reads a GLPI webhook call and decides whether it should reach Teams.
 *
 * We use GLPI's DEFAULT payload (no custom template). GLPI builds it with json_encode, so
 * it is always valid JSON, and it already holds what we need:
 *   { "event": "new", "item": { Followup or Solution }, "parent_item": { Ticket } }
 * A custom Twig template would risk broken JSON (GLPI only escapes double quotes, not
 * new lines), so it is not worth it. Private follow-ups do reach the bot; it drops them
 * here without logging their text.
 */
import { htmlToText } from './html.js';

export type WebhookKind = 'followup' | 'solution';

export interface TicketUpdate {
  kind: WebhookKind;
  ticketId: number;
  itemId: number;
  authorId: number;
  authorName: string;
  text: string;
  ticketTitle: string;
}

export type WebhookDecision =
  | { send: true; update: TicketUpdate; eventKey: string }
  | { send: false; reason: 'not_json' | 'unsupported' | 'not_ticket' | 'private' | 'own_message' | 'empty' };

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function int(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** GLPI dropdown fields come as { id, name } in HL API payloads; plain ids are accepted too. */
function ref(value: unknown): { id: number; name: string } {
  const o = obj(value);
  return o ? { id: int(o.id), name: str(o.name) } : { id: int(value), name: '' };
}

/**
 * Followups carry itemtype/items_id; solutions on HL API v2 carry the same pair.
 * We tell them apart by the "kind" the bot's URL was configured with (/glpi/followup,
 * /glpi/solution), because the payload itself does not name its own type.
 */
export function decideWebhook(rawBody: string, kind: string, serviceUserId: number): WebhookDecision {
  if (kind !== 'followup' && kind !== 'solution') {
    return { send: false, reason: 'unsupported' };
  }

  let body: Json | null;
  try {
    body = obj(JSON.parse(rawBody));
  } catch {
    return { send: false, reason: 'not_json' };
  }
  const item = obj(body?.item);
  if (!body || !item) {
    return { send: false, reason: 'not_json' };
  }
  if (str(body.event).toLowerCase() !== 'new') {
    return { send: false, reason: 'unsupported' };
  }

  const parent = obj(body.parent_item);
  const itemtype = str(item.itemtype);
  const ticketId = int(item.items_id) || int(parent?.id);
  if ((itemtype !== '' && itemtype !== 'Ticket') || ticketId === 0) {
    return { send: false, reason: 'not_ticket' };
  }

  if (item.is_private === true || item.is_private === 1 || item.is_private === '1') {
    return { send: false, reason: 'private' };
  }

  const author = ref(item.user);
  if (serviceUserId > 0 && author.id === serviceUserId) {
    // The bot wrote this itself (the user's own Teams message): don't echo it back.
    return { send: false, reason: 'own_message' };
  }

  const text = htmlToText(str(item.content));
  if (text === '' && kind === 'followup') {
    return { send: false, reason: 'empty' };
  }

  const itemId = int(item.id);

  return {
    send: true,
    eventKey: `${kind}:${itemId || `${ticketId}:${str(item.date_creation)}`}`,
    update: {
      kind,
      ticketId,
      itemId,
      authorId: author.id,
      authorName: author.name,
      text,
      ticketTitle: str(parent?.name),
    },
  };
}
