import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { decodeEntities, htmlToText, textToHtml } from '../src/glpi/html.js';
import { MAX_AGE_SECONDS, sign, verifySignature } from '../src/glpi/signature.js';
import { decideWebhook } from '../src/glpi/webhook.js';

const SECRET = 'x'.repeat(40);
const NOW = 1_800_000_000;

describe('verifySignature', () => {
  const body = '{"event":"new"}';
  const ts = String(NOW - 10);

  it('accepts a correct signature (hex HMAC-SHA256 of body + timestamp)', () => {
    assert.deepEqual(verifySignature(body, ts, sign(body, ts, SECRET), SECRET, NOW), { ok: true });
  });

  it('accepts upper-case hex and surrounding spaces', () => {
    assert.equal(verifySignature(body, ts, ` ${sign(body, ts, SECRET).toUpperCase()} `, SECRET, NOW).ok, true);
  });

  it('rejects a changed body, wrong secret or missing headers', () => {
    const sig = sign(body, ts, SECRET);
    assert.deepEqual(verifySignature(body + ' ', ts, sig, SECRET, NOW), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(body, ts, sig, 'y'.repeat(40), NOW), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(body, undefined, sig, SECRET, NOW), { ok: false, reason: 'missing' });
    assert.deepEqual(verifySignature(body, ts, sig, '', NOW), { ok: false, reason: 'missing' });
    assert.deepEqual(verifySignature(body, '12ab', sig, SECRET, NOW), { ok: false, reason: 'bad_timestamp' });
  });

  it('accepts hours-old retries but not very old or future timestamps', () => {
    const old = String(NOW - 6 * 3600);
    assert.equal(verifySignature(body, old, sign(body, old, SECRET), SECRET, NOW).ok, true);
    const tooOld = String(NOW - MAX_AGE_SECONDS - 1);
    assert.deepEqual(verifySignature(body, tooOld, sign(body, tooOld, SECRET), SECRET, NOW), { ok: false, reason: 'too_old' });
    const future = String(NOW + 3600);
    assert.deepEqual(verifySignature(body, future, sign(body, future, SECRET), SECRET, NOW), { ok: false, reason: 'too_old' });
  });
});

describe('htmlToText', () => {
  it('keeps paragraphs, line breaks, lists and links', () => {
    const html =
      '<p>Hi,</p><p>Try this:<br>restart</p><ul><li>One</li><li>Two</li></ul>' +
      '<p>See <a href="https://kb.example.org/a">the guide</a> or <a href="https://x.org">https://x.org</a></p>';
    assert.equal(htmlToText(html), 'Hi,\n\nTry this:\nrestart\n\n• One\n• Two\n\nSee the guide (https://kb.example.org/a) or https://x.org');
  });

  it('drops scripts, styles, unsafe links and tags, and decodes entities', () => {
    assert.equal(
      htmlToText('<style>p{}</style><p>Tom &amp; Jerry&nbsp;&lt;3 <a href="javascript:alert(1)">x</a></p><script>alert(1)</script>'),
      'Tom & Jerry <3 x',
    );
  });

  it('decodes old entity-encoded content first', () => {
    assert.equal(htmlToText('&lt;p&gt;Printer fixed&lt;/p&gt;'), 'Printer fixed');
  });

  it('cuts long text', () => {
    const out = htmlToText(`<p>${'a'.repeat(50)}</p>`, 20);
    assert.equal(out.length, 20);
    assert.ok(out.endsWith('…'));
  });

  it('handles empty input and numeric entities', () => {
    assert.equal(htmlToText(null), '');
    assert.equal(decodeEntities('&#39;&#x41;&bogus;'), "'A&bogus;");
  });
});

describe('textToHtml', () => {
  it('escapes and keeps paragraphs and line breaks', () => {
    assert.equal(textToHtml('a <b> & "c"\nnext\n\nnew para'), '<p>a &lt;b&gt; &amp; &quot;c&quot;<br>next</p><p>new para</p>');
  });
});

function payload(item: Record<string, unknown>, parent: Record<string, unknown> = { id: 42, name: 'Printer jam' }): string {
  return JSON.stringify({ item, event: 'new', parent_item: parent }, null, 4);
}

const followup = { id: 456, itemtype: 'Ticket', items_id: 42, content: '<p>On my way</p>', is_private: false, user: { id: 7, name: 'Sam Tech' } };

describe('decideWebhook', () => {
  it('sends a public technician follow-up', () => {
    const d = decideWebhook(payload(followup), 'followup', 99);
    assert.deepEqual(d, {
      send: true,
      eventKey: 'followup:456',
      update: { kind: 'followup', ticketId: 42, itemId: 456, authorId: 7, authorName: 'Sam Tech', text: 'On my way', ticketTitle: 'Printer jam' },
    });
  });

  it('sends a solution', () => {
    const d = decideWebhook(payload({ id: 9, itemtype: 'Ticket', items_id: 42, content: '<p>Replaced toner</p>', user: { id: 7, name: 'Sam' } }), 'solution', 99);
    assert.equal(d.send, true);
    assert.equal(d.send && d.eventKey, 'solution:9');
  });

  it('drops private, own, non-ticket, empty and malformed calls', () => {
    assert.deepEqual(decideWebhook(payload({ ...followup, is_private: true }), 'followup', 99), { send: false, reason: 'private' });
    assert.deepEqual(decideWebhook(payload({ ...followup, is_private: 1 }), 'followup', 99), { send: false, reason: 'private' });
    assert.deepEqual(decideWebhook(payload({ ...followup, user: { id: 99 } }), 'followup', 99), { send: false, reason: 'own_message' });
    assert.deepEqual(decideWebhook(payload({ ...followup, itemtype: 'Change' }), 'followup', 99), { send: false, reason: 'not_ticket' });
    assert.deepEqual(decideWebhook(payload({ ...followup, content: '<p> </p>' }), 'followup', 99), { send: false, reason: 'empty' });
    assert.deepEqual(decideWebhook('{not json', 'followup', 99), { send: false, reason: 'not_json' });
    assert.deepEqual(decideWebhook(payload(followup), 'task', 99), { send: false, reason: 'unsupported' });
    assert.deepEqual(
      decideWebhook(JSON.stringify({ item: followup, event: 'update' }), 'followup', 99),
      { send: false, reason: 'unsupported' },
    );
  });

  it('falls back to the parent ticket ID', () => {
    const d = decideWebhook(payload({ ...followup, itemtype: undefined, items_id: undefined }), 'followup', 99);
    assert.equal(d.send && d.update.ticketId, 42);
  });
});
