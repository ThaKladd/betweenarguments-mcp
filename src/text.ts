// Text helpers. The API counts characters as Unicode code points, so we do too.

export function charCount(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** Normalizes line endings and trims, like the server does before it counts. */
export function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/**
 * The longest start of `text` that fits in `limit` characters and ends at a sentence boundary or a line end.
 * Falls back to a word boundary when the first sentence alone is longer than the limit.
 */
export function cutAtSentence(text: string, limit: number): string {
  const chars = [...normalizeText(text)];
  if (chars.length <= limit) return chars.join('');
  const head = chars.slice(0, limit).join('');
  // Look one character past the limit so "3.14" at the cut point is not taken for a sentence end.
  const window = head + (chars[limit] ?? '');
  // Best: the end of a sentence (. ! ? or …, maybe followed by closing quotes or brackets, then whitespace)
  // or of a paragraph. Next best: the end of any line, such as a heading or list item without a full stop.
  const best = lastBoundary(window, head.length, /[.!?…]["'”’)\]]*(?=\s)|[^\s](?=[ \t]*\n[ \t]*\n)/g)
    ?? lastBoundary(window, head.length, /[^\s](?=[ \t]*\n)/g);
  if (best !== null) return head.slice(0, best).trim();
  if (/\s/.test(chars[limit] ?? '')) return head.trim();
  const space = head.search(/\s\S*$/);
  return (space > 0 ? head.slice(0, space) : head).trim();
}

function lastBoundary(text: string, max: number, pattern: RegExp): number | null {
  let best: number | null = null;
  for (const match of text.matchAll(pattern)) {
    const end = match.index + match[0].length;
    if (end <= max && end > 0) best = end;
  }
  return best;
}
