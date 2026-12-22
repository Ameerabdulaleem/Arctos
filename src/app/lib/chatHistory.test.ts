import { describe, expect, it } from 'vitest';
import { MAX_STORED_MESSAGES, sanitizeHistory } from './chatHistory';

describe('chat history', () => {
  it('keeps plain questions and answers and drops anything else', () => {
    const raw = [
      { id: 'u1', role: 'user', text: 'Hi' },
      { id: 'a1', role: 'ai', text: 'Hello', retry: [{ role: 'user', content: 'x' }] },
      { id: 'x', role: 'admin', text: 'nope' },
      { id: '', role: 'user', text: 'no id' },
      'junk',
      null,
    ];
    expect(sanitizeHistory(raw)).toEqual([
      { id: 'u1', role: 'user', text: 'Hi' },
      { id: 'a1', role: 'ai', text: 'Hello' },
    ]);
    expect(sanitizeHistory({ not: 'a list' })).toEqual([]);
  });

  it('keeps only the newest messages', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, role: 'user', text: String(i) }));
    const kept = sanitizeHistory(many);
    expect(kept).toHaveLength(MAX_STORED_MESSAGES);
    expect(kept[kept.length - 1].text).toBe('99');
  });
});
