// Client for the snipe journal in the data service. Entries are tied to this browser's keeper key,
// which the service only ever stores as a hash.

import { apiPost, isRecord } from './api';
import { deviceKey } from './keeperService';
import type { JournalEntry } from '../lib/snipeJournal';

export interface JournalSaveResponse {
  /** Ids the service stored. */
  saved: string[];
}

export const journalService = {
  save: (entries: JournalEntry[], signal?: AbortSignal) =>
    apiPost<JournalSaveResponse>(
      '/api/sniper/journal',
      { entries: entries.map((e) => ({ ...e, synced: undefined })) },
      { signal, timeoutMs: 20_000, headers: { Authorization: `Bearer ${deviceKey()}` }, check: (v) => isRecord(v) && Array.isArray(v.saved) },
    ),
};
