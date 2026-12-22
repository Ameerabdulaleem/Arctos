// Keeps the snipe journal: records each paper snipe with what it was bought on, marks it finished
// when the position is gone, and copies new and changed entries to the data service. The journal
// lives in this browser first, so nothing is lost when the service has no database.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PaperAccount } from '../../lib/paperTrading';
import {
  closeFinished, loadJournal, loadTuning, saveJournal, saveTuning,
  type AutoTuning, type JournalEntry,
} from '../../lib/snipeJournal';
import { journalService } from '../../services/journalService';

const SYNC_MS = 60_000;

export function useSnipeJournal(account: PaperAccount) {
  const [entries, setEntries] = useState<JournalEntry[]>(loadJournal);
  const [tuning, setTuningState] = useState<Partial<AutoTuning>>(loadTuning);
  const [server, setServer] = useState<{ stored: boolean; note: string | null }>({ stored: false, note: null });
  const syncing = useRef(false);
  const latest = useRef(entries);
  useEffect(() => {
    latest.current = entries;
    saveJournal(entries);
  }, [entries]);

  const record = useCallback((entry: JournalEntry) => {
    setEntries((list) => [...list, entry]);
  }, []);

  // A snipe is finished once its position is gone from the paper account.
  useEffect(() => {
    const held = new Set(Object.values(account.positions).filter((p) => p.source === 'sniper').map((p) => p.key));
    setEntries((list) => {
      const { list: next, changed } = closeFinished(list, held, account.fills);
      return changed ? next : list;
    });
  }, [account.positions, account.fills]);

  const sync = useCallback(async () => {
    if (syncing.current) return;
    const pending = latest.current.filter((e) => !e.synced).slice(0, 100);
    if (pending.length === 0) return;
    syncing.current = true;
    try {
      const r = await journalService.save(pending);
      const saved = new Set(r.saved);
      setEntries((list) => list.map((e) => (saved.has(e.id) && pending.some((p) => p.id === e.id && p.closedAt === e.closedAt) ? { ...e, synced: true } : e)));
      setServer({ stored: true, note: null });
    } catch (e) {
      // No database on this deployment, or the service is down: the journal stays in this browser.
      setServer({ stored: false, note: e instanceof Error ? e.message : 'The journal could not be saved on the server.' });
    } finally {
      syncing.current = false;
    }
  }, []);

  useEffect(() => {
    void sync();
    const timer = setInterval(() => void sync(), SYNC_MS);
    return () => clearInterval(timer);
  }, [sync]);
  useEffect(() => {
    if (entries.some((e) => !e.synced)) void sync();
  }, [entries, sync]);

  /** Applies a limit the user approved. */
  const setTuning = useCallback((next: Partial<AutoTuning>) => {
    saveTuning(next);
    setTuningState(next);
  }, []);

  return { entries, record, tuning, setTuning, server };
}
