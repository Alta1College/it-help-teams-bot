/**
 * Turns GLPI rich-text (HTML) into plain text for a Teams message.
 *
 * Deliberately small: technicians' replies are short notes. Links keep their address,
 * list items get a bullet, block elements become line breaks, everything else is dropped.
 * The result is sent as plain text (Teams escapes it), so no HTML from GLPI reaches Teams.
 */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+[0-9]*);/gi, (match, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) {
      return safeCodePoint(parseInt(lower.slice(2), 16), match);
    }
    if (lower.startsWith('#')) {
      return ENTITIES[lower] ?? safeCodePoint(parseInt(lower.slice(1), 10), match);
    }
    return ENTITIES[lower] ?? match;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}

export function htmlToText(html: string | null | undefined, maxLength = 3000): string {
  if (!html) {
    return '';
  }
  // Old GLPI content can be stored entity-encoded ("&lt;p&gt;"): decode once first if so.
  let text = /^\s*&lt;/.test(html) ? decodeEntities(html) : html;

  text = text
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<a\b[^>]*?href\s*=\s*(["'])(https?:[^"']*)\1[^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, _q, href: string, label: string) => {
      const inner = label.replace(/<[^>]*>/g, '').trim();
      return inner === '' || decodeEntities(inner) === decodeEntities(href) ? href : `${inner} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|h[1-6]|tr|blockquote|pre|ul|ol|table)\s*>/gi, '\n')
    .replace(/<(p|div|h[1-6]|tr|blockquote|pre|ul|ol|table)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, '\t')
    .replace(/<[^>]*>/g, '');

  text = decodeEntities(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t ]+\n/g, '\n')
    .replace(/\n[ \t ]+(?!•)/g, '\n')
    .replace(/•\n+/g, '• ') // <li><p>text</p></li>: keep the text on the bullet's line
    .replace(/[  ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (text.length > maxLength) {
    text = text.slice(0, maxLength - 1).trimEnd() + '…';
  }

  return text;
}

/** Escapes plain text typed in Teams before it goes into a GLPI rich-text field. */
export function textToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  return escaped
    .split(/\r?\n{2,}/)
    .map((para) => `<p>${para.replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
}
