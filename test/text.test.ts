import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { charCount, cutAtSentence } from '../src/text.ts';

describe('text', () => {
  it('counts code points like the server', () => {
    assert.equal(charCount('a😀b'), 3);
  });

  it('keeps text that fits', () => {
    assert.equal(cutAtSentence('  One. Two.  ', 20), 'One. Two.');
  });

  it('cuts at the last sentence end within the limit', () => {
    assert.equal(cutAtSentence('First sentence. Second one! Third sentence goes on.', 30), 'First sentence. Second one!');
    assert.equal(cutAtSentence('He said “stop.” Then he left the room for good.', 20), 'He said “stop.”');
  });

  it('treats the end of a line as a boundary', () => {
    assert.equal(cutAtSentence('A heading without a stop\n\nTwo people I know chose it.', 30), 'A heading without a stop');
    assert.equal(cutAtSentence('- first item\n- second item that is long', 20), '- first item');
  });

  it('prefers a sentence end to a line break inside a wrapped paragraph', () => {
    assert.equal(cutAtSentence('One sentence. Another that is\nwrapped across lines and long.', 40), 'One sentence.');
  });

  it('does not take a decimal point at the cut for a sentence end', () => {
    assert.equal(cutAtSentence('Pi is 3.14 and more. Next.', 8), 'Pi is');
  });

  it('falls back to a word boundary when one sentence is too long', () => {
    assert.equal(cutAtSentence('A very long sentence without any end in sight', 20), 'A very long sentence');
  });

  it('never exceeds the limit in code points', () => {
    const text = '😀'.repeat(30) + '. ' + 'b'.repeat(50);
    assert.ok(charCount(cutAtSentence(text, 40)) <= 40);
  });
});
