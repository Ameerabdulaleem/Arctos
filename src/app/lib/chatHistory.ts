// Keeps the AI chat on this device, so leaving the page and coming back does not lose it. Each
// person's history stays in their own browser and is never sent anywhere. Only plain question and
// answer text is kept, capped in count and size, and anything stored is checked again on load.

export interface StoredMessage {
  id: string;
  text: string;
  role: 'user' | 'ai';
}

const KEY = 'arctos_ai_chat_v1';
export const MAX_STORED_MESSAGES = 60;
const MAX_TEXT = 8_000;
const MAX_BYTES = 200_000;

/** Rebuilds a history from untrusted stored JSON. Anything unusable is dropped. */
export function sanitizeHistory(raw: unknown): StoredMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredMessage[] = [];
  for (const m of raw.slice(-MAX_STORED_MESSAGES)) {
    if (!m || typeof m !== 'object') continue;
    const o = m as Record<string, unknown>;
    if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > 64) continue;
    if (o.role !== 'user' && o.role !== 'ai') continue;
    if (typeof o.text !== 'string' || o.text.length === 0) continue;
    out.push({ id: o.id, role: o.role, text: o.text.slice(0, MAX_TEXT) });
  }
  return out;
}

export function loadHistory(): StoredMessage[] {
  try {
    return sanitizeHistory(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
  } catch {
    return [];
  }
}

/** Saves the newest messages that fit. Failed answers are not kept. */
export function saveHistory(messages: Array<StoredMessage & { isError?: boolean }>): void {
  let list = sanitizeHistory(messages.filter((m) => !m.isError));
  try {
    let json = JSON.stringify(list);
    while (json.length > MAX_BYTES && list.length > 0) {
      list = list.slice(Math.ceil(list.length / 4));
      json = JSON.stringify(list);
    }
    if (list.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, json);
  } catch {
    /* storage blocked or full: kept for this visit only */
  }
}

export function clearHistory(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* storage blocked */
  }
}
