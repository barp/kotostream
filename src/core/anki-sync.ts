import type {
  AnkiSettings,
  AnkiSyncSummary,
  MinedCard,
  PendingAnkiCard,
  VocabEntry,
  WordStatus,
} from '../types';
import {
  escapeAnkiQueryValue,
  findAnkiCards,
  getAnkiCardsInfo,
  getAnkiNotesInfo,
  sendCardToAnkiWithUpgrade,
  stripAnkiFieldToWord,
  type AnkiCardInfo,
  type AnkiNoteFieldInfo,
} from './anki';
import {
  idbCountAnkiOutbox,
  idbEnqueueAnkiCard,
  idbGetMeta,
  idbListAnkiOutbox,
  idbRemoveAnkiOutboxItem,
  idbSetMeta,
  idbUpdateAnkiOutboxItem,
} from './idb-store';

export { stripAnkiFieldToWord };

const LAST_ANKI_SYNC_META_KEY = 'lastAnkiSync';
const MAX_SYNC_CARDS = 5000;
const ANKI_INFO_BATCH_SIZE = 500;

export interface GhostMineResult {
  sent: boolean;
  queued: boolean;
  noteId?: number;
  upgraded?: boolean;
  outboxCount: number;
  error?: string;
}

export interface FlushOutboxResult {
  flushed: number;
  remaining: number;
  errors: string[];
}

export function isAnkiUnreachableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/^AnkiConnect error:/i.test(msg)) {
    return false;
  }
  return (
    err instanceof TypeError ||
    /failed to fetch/i.test(msg) ||
    /fetch failed/i.test(msg) ||
    /networkerror/i.test(msg) ||
    /network/i.test(msg) ||
    /econnrefused/i.test(msg) ||
    /err_connection_refused/i.test(msg) ||
    /load failed/i.test(msg) ||
    /timeout/i.test(msg) ||
    /aborted/i.test(msg) ||
    /did not respond/i.test(msg) ||
    /unreachable/i.test(msg) ||
    /offline/i.test(msg) ||
    /connect/i.test(msg)
  );
}

/**
 * Ghost-mining entry point:
 * - When `settings.enabled` is true, attempts to send (or auto-upgrade duplicate) via AnkiConnect.
 * - If AnkiConnect is unreachable / offline, enqueues the card in local IndexedDB (`ankiOutbox`)
 *   for automatic flush later.
 * - Never throws.
 */
export async function ghostMineCardToAnki(
  card: MinedCard,
  settings: AnkiSettings
): Promise<GhostMineResult> {
  if (!settings.enabled) {
    return {
      sent: false,
      queued: false,
      outboxCount: await idbCountAnkiOutbox(),
    };
  }

  try {
    const { noteId, upgraded } = await sendCardToAnkiWithUpgrade(card, settings);
    return {
      sent: true,
      queued: false,
      noteId,
      upgraded,
      outboxCount: await idbCountAnkiOutbox(),
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (isAnkiUnreachableError(err)) {
      const pending: PendingAnkiCard = {
        id: card.id || `pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        card,
        createdAt: Date.now(),
        attempts: 1,
        lastError: errorMessage,
      };
      await idbEnqueueAnkiCard(pending);
      return {
        sent: false,
        queued: true,
        outboxCount: await idbCountAnkiOutbox(),
        error: errorMessage,
      };
    }

    return {
      sent: false,
      queued: false,
      outboxCount: await idbCountAnkiOutbox(),
      error: errorMessage,
    };
  }
}

/**
 * Drains queued ghost-mined cards from IndexedDB to AnkiConnect.
 * Stops early if AnkiConnect is unreachable so we don't spam failed requests while Anki is closed.
 */
export async function flushAnkiOutbox(settings: AnkiSettings): Promise<FlushOutboxResult> {
  const items = await idbListAnkiOutbox();
  if (items.length === 0) {
    return { flushed: 0, remaining: 0, errors: [] };
  }

  let flushed = 0;
  const errors: string[] = [];

  for (const item of items) {
    try {
      await sendCardToAnkiWithUpgrade(item.card, settings);
      await idbRemoveAnkiOutboxItem(item.id);
      flushed++;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      errors.push(errMsg);
      await idbUpdateAnkiOutboxItem({
        ...item,
        attempts: item.attempts + 1,
        lastError: errMsg,
      });
      if (isAnkiUnreachableError(err)) {
        break;
      }
    }
  }

  const remaining = await idbCountAnkiOutbox();
  return { flushed, remaining, errors };
}

function extractTargetWordFromFields(
  fields: Record<string, AnkiNoteFieldInfo> | undefined,
  settings: AnkiSettings
): string {
  if (!fields) return '';
  const candidates = [
    settings.fieldMapping.targetWord?.trim(),
    'Expression',
    'Target Word',
    'Word',
    'Vocabulary',
    'Front',
  ].filter((name): name is string => Boolean(name));

  for (const fieldName of candidates) {
    const val = fields[fieldName]?.value;
    if (val) {
      const word = stripAnkiFieldToWord(val);
      if (word) return word;
    }
  }

  const sortedFields = Object.values(fields).sort((a, b) => a.order - b.order);
  for (const field of sortedFields) {
    if (field?.value) {
      const word = stripAnkiFieldToWord(field.value);
      if (word) return word;
    }
  }

  return '';
}

function extractReadingFromFields(
  fields: Record<string, AnkiNoteFieldInfo> | undefined,
  settings: AnkiSettings
): string {
  if (!fields) return '';
  const candidates = [settings.fieldMapping.reading?.trim(), 'Reading'].filter(
    (name): name is string => Boolean(name)
  );
  for (const fieldName of candidates) {
    const val = fields[fieldName]?.value;
    if (val) {
      const reading = stripAnkiFieldToWord(val);
      if (reading) return reading;
    }
  }
  return '';
}

interface AggregatedAnkiWordStats {
  maxInterval: number;
  maxLapses: number;
  maxReps: number;
  hasActiveQueue: boolean;
  isRelearning: boolean;
  reading: string;
}

/**
 * Two-way AnkiConnect sync:
 * 1. Scans cards in the configured Anki deck (or model) up to 5000 cards in batches of 500.
 * 2. Computes per-word maturity (`interval`), study progress (`reps`/`queue`), and leech/lapse
 *    signals (`lapses >= leechLapseThreshold || queue === 3`).
 * 3. Produces `VocabEntry` updates (graduating mature words to `known`, studied unknown words to
 *    `learning`, flagging leeches, and never clobbering `ignored` words).
 * 4. Flushes any queued ghost-mined outbox cards and persists the `AnkiSyncSummary` in IndexedDB.
 */
export async function syncFromAnki(
  settings: AnkiSettings,
  currentVocabMap: Record<string, VocabEntry>
): Promise<{ updates: VocabEntry[]; summary: AnkiSyncSummary }> {
  const syncedAt = Date.now();
  const deckName = settings.deckName.trim();
  const modelName = settings.modelName.trim();
  const query = deckName
    ? `deck:"${escapeAnkiQueryValue(deckName)}"`
    : modelName
      ? `note:"${escapeAnkiQueryValue(modelName)}"`
      : 'deck:*';

  try {
    const allCardIds = await findAnkiCards(query, settings.url);
    const cappedCardIds = allCardIds.slice(0, MAX_SYNC_CARDS);

    const cards: AnkiCardInfo[] = [];
    for (let i = 0; i < cappedCardIds.length; i += ANKI_INFO_BATCH_SIZE) {
      const batch = cappedCardIds.slice(i, i + ANKI_INFO_BATCH_SIZE);
      const info = await getAnkiCardsInfo(batch, settings.url);
      if (Array.isArray(info)) {
        cards.push(...info);
      }
    }

    // Fetch notesInfo for any cards that didn't include inline fields
    const missingFieldNoteIds = Array.from(
      new Set(
        cards
          .filter((card) => !card.fields || Object.keys(card.fields).length === 0)
          .map((card) => card.note)
          .filter((id): id is number => typeof id === 'number')
      )
    );

    const noteFieldsById = new Map<number, Record<string, AnkiNoteFieldInfo>>();
    for (let i = 0; i < missingFieldNoteIds.length; i += ANKI_INFO_BATCH_SIZE) {
      const batch = missingFieldNoteIds.slice(i, i + ANKI_INFO_BATCH_SIZE);
      const notesInfo = await getAnkiNotesInfo(batch, settings.url);
      for (const note of notesInfo) {
        if (note?.noteId && note.fields) {
          noteFieldsById.set(note.noteId, note.fields);
        }
      }
    }

    const byWord = new Map<string, AggregatedAnkiWordStats>();
    for (const card of cards) {
      const fields =
        card.fields && Object.keys(card.fields).length > 0
          ? card.fields
          : noteFieldsById.get(card.note);

      const word = extractTargetWordFromFields(fields, settings);
      if (!word) continue;

      const intervalDays = typeof card.interval === 'number' && card.interval > 0 ? card.interval : 0;
      const lapses = typeof card.lapses === 'number' && card.lapses > 0 ? card.lapses : 0;
      const reps = typeof card.reps === 'number' && card.reps > 0 ? card.reps : 0;
      const hasActiveQueue = typeof card.queue === 'number' && card.queue > 0;
      const isRelearning = card.queue === 3;
      const reading = extractReadingFromFields(fields, settings);

      const prev = byWord.get(word);
      if (!prev) {
        byWord.set(word, {
          maxInterval: intervalDays,
          maxLapses: lapses,
          maxReps: reps,
          hasActiveQueue,
          isRelearning,
          reading,
        });
      } else {
        prev.maxInterval = Math.max(prev.maxInterval, intervalDays);
        prev.maxLapses = Math.max(prev.maxLapses, lapses);
        prev.maxReps = Math.max(prev.maxReps, reps);
        prev.hasActiveQueue = prev.hasActiveQueue || hasActiveQueue;
        prev.isRelearning = prev.isRelearning || isRelearning;
        if (!prev.reading && reading) prev.reading = reading;
      }
    }

    const matureIntervalDays = Math.max(1, settings.matureIntervalDays || 21);
    const leechLapseThreshold = Math.max(1, settings.leechLapseThreshold || 2);

    let graduatedKnown = 0;
    let markedLearning = 0;
    let leechesDetected = 0;
    const updates: VocabEntry[] = [];

    for (const [word, agg] of byWord.entries()) {
      const existing = currentVocabMap[word];
      const isLeech = agg.maxLapses >= leechLapseThreshold || agg.isRelearning;
      let nextStatus: WordStatus = existing?.status ?? 'unknown';

      if (existing?.status === 'ignored') {
        // Never clobber explicitly ignored words
        nextStatus = 'ignored';
      } else if (agg.maxInterval >= matureIntervalDays) {
        nextStatus = 'known';
        if (existing?.status !== 'known') {
          graduatedKnown++;
        }
      } else if ((agg.maxReps > 0 || agg.hasActiveQueue) && (!existing || existing.status === 'unknown')) {
        nextStatus = 'learning';
        markedLearning++;
      }

      if (isLeech) {
        leechesDetected++;
      }

      // Skip unstudied new cards that aren't already tracked in vocabMap
      if (!existing && nextStatus === 'unknown' && !isLeech) {
        continue;
      }

      updates.push({
        word,
        reading: existing?.reading || agg.reading || '',
        meaning: existing?.meaning ?? '',
        status: nextStatus,
        encounters: existing?.encounters ?? Math.max(1, agg.maxReps),
        firstSeenAt: existing?.firstSeenAt ?? syncedAt,
        updatedAt: nextStatus !== existing?.status ? syncedAt : (existing?.updatedAt ?? syncedAt),
        ankiInterval: agg.maxInterval,
        ankiLapses: agg.maxLapses,
        isLeech,
        ankiSyncedAt: syncedAt,
      });
    }

    const outboxRes = await flushAnkiOutbox(settings);

    const summary: AnkiSyncSummary = {
      syncedAt,
      cardsScanned: cards.length,
      graduatedKnown,
      markedLearning,
      leechesDetected,
      flushedOutbox: outboxRes.flushed,
    };

    await idbSetMeta(LAST_ANKI_SYNC_META_KEY, summary);
    return { updates, summary };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const summary: AnkiSyncSummary = {
      syncedAt,
      cardsScanned: 0,
      graduatedKnown: 0,
      markedLearning: 0,
      leechesDetected: 0,
      flushedOutbox: 0,
      error: errorMessage,
    };
    await idbSetMeta(LAST_ANKI_SYNC_META_KEY, summary);
    return { updates: [], summary };
  }
}

export async function getLastAnkiSyncSummary(): Promise<AnkiSyncSummary | null> {
  return idbGetMeta<AnkiSyncSummary>(LAST_ANKI_SYNC_META_KEY);
}

export async function getAnkiOutboxCount(): Promise<number> {
  return idbCountAnkiOutbox();
}
