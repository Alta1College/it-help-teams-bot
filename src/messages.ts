/**
 * The words and cards the bot sends. Kept apart so wording can change without touching logic.
 */
import { ActionSet, AdaptiveCard, OpenUrlAction, TextBlock } from '@microsoft/teams.cards';
import type { Outcome } from './conversation.js';
import type { TicketUpdate } from './glpi/webhook.js';

export const HELP_TEXT = [
  "Hi, I'm IT Help. Tell me what's wrong and I'll log a ticket for the IT team.",
  'Keep messaging here to add more detail. IT replies will appear in this chat.',
  'Type **new** to start a separate ticket.',
].join('\n\n');

function ticketCard(heading: string, body: string, url: string): AdaptiveCard {
  const blocks = [new TextBlock(heading, { wrap: true, weight: 'Bolder' })];
  if (body !== '') {
    blocks.push(new TextBlock(body, { wrap: true }));
  }
  return new AdaptiveCard(...blocks, new ActionSet(new OpenUrlAction(url).withTitle('View ticket')));
}

/** Reply to the user's own message: plain text, or a card when a ticket is involved. */
export function outcomeReply(outcome: Outcome, ticketUrl: (id: number) => string): string | AdaptiveCard {
  switch (outcome.kind) {
    case 'created':
      return ticketCard(
        `Ticket #${outcome.ticketId} created`,
        "Thanks, IT will be in touch here. Add anything else (what you tried, where you are) as a new message.",
        ticketUrl(outcome.ticketId),
      );
    case 'added':
      return `Added to ticket #${outcome.ticketId}.`;
    case 'new_started':
      return "OK, your next message starts a new ticket. Your earlier tickets stay open until IT closes them.";
    case 'help':
      return HELP_TEXT;
    case 'empty':
      return "I can only read text for now. Please type what's wrong.";
    case 'no_account':
      return "Sorry, I can't find your IT account. Please contact the IT office directly.";
    case 'error':
      return "Sorry, I couldn't reach the IT ticket system just now. Please try again in a few minutes.";
  }
}

/** A technician's reply or a solution, posted into the user's chat. */
export function updateCard(update: TicketUpdate, url: string): AdaptiveCard {
  const who = update.authorName !== '' ? update.authorName : 'IT';
  const title = update.ticketTitle !== '' ? `: ${update.ticketTitle}` : '';
  if (update.kind === 'solution') {
    return ticketCard(
      `Ticket #${update.ticketId} solved${title}`,
      `${update.text !== '' ? update.text + '\n\n' : ''}If it's still not working, just reply here.`,
      url,
    );
  }
  return ticketCard(`${who} replied on ticket #${update.ticketId}${title}`, update.text, url);
}
