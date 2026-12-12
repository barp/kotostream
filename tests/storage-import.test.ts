import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetMemoryIdbForTests } from '../src/core/idb-store';
import {
  addMinedCard,
  bulkImportVocabEntries,
  deleteMinedCard,
  getMinedCardCount,
  getMinedCards,
  getVocabMap,
  getVocabStats,
  markAllCardsSentToAnki,
  markCardSentToAnki,
  mergeVocabAnkiMetadata,
  setWordStatus,
} from '../src/core/storage';
import type { MinedCard, VocabEntry } from '../src/types';

type FakeChromeOptions = {
  signedIn?: boolean;
  sendMessage?: (message: unknown) => Promise<unknown>;
};

function installFakeChrome(opts: FakeChromeOptions = {}): Map<string, unknown> {
  const store = new Map<string, unknown>();
  if (opts.signedIn) {
    store.set('kotostream_convex_auth', { sessionToken: 'test-session-token' });
  }
  const g = globalThis as { chrome?: unknown };
  g.chrome = {
    runtime: {
      id: 'test-extension',
      sendMessage: opts.sendMessage,
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: store.get(key) }),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) store.delete(k);
        },
      },
    },
  };
  return store;
}

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

beforeEach(() => {
  resetMemoryIdbForTests();
});

afterEach(() => {
  resetMemoryIdbForTests();
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

describe('local-first vocabulary storage with cloud sync', () => {
  it('persists reads, writes, stats, and bulk imports locally in IndexedDB when signed out without touching chrome.storage.local', async () => {
    const store = installFakeChrome({ signedIn: false });
    expect(await getVocabMap()).toEqual({});

    const importRes = await bulkImportVocabEntries([{ word: '食べる', status: 'known', reading: 'たべる' }]);
    expect(importRes).toEqual({ added: 1, updated: 0, persisted: true });

    const updated = await setWordStatus('行く', 'learning', { reading: 'いく' });
    expect(updated).toMatchObject({ word: '行く', status: 'learning', reading: 'いく' });

    const map = await getVocabMap();
    expect(map['食べる']).toMatchObject({ status: 'known', reading: 'たべる' });
    expect(map['行く']).toMatchObject({ status: 'learning', reading: 'いく' });
    expect(await getVocabStats()).toEqual({ known: 1, learning: 1, ignored: 0, total: 2 });

    // Critical invariant: no persistent local copy in chrome.storage.local
    expect(store.has('kotostream_vocab')).toBe(false);
  });

  it('routes reads, single updates, and bulk imports through the background BE cache and preserves local Anki telemetry', async () => {
    const backendCache: Record<string, VocabEntry> = {};
    const store = installFakeChrome({
      signedIn: true,
      sendMessage: async (msg: unknown) => {
        const m = msg as {
          type: string;
          word?: string;
          status?: VocabEntry['status'];
          meta?: { reading?: string; meaning?: string };
          entries?: Array<{ word: string; status: VocabEntry['status']; reading?: string }>;
        };
        if (m.type === 'VOCAB_GET_MAP') {
          return { ok: true, vocabMap: { ...backendCache }, source: 'cloud' };
        }
        if (m.type === 'VOCAB_SET_STATUS' && m.word && m.status) {
          const now = Date.now();
          const entry: VocabEntry = {
            word: m.word,
            reading: m.meta?.reading ?? '',
            meaning: m.meta?.meaning ?? '',
            status: m.status,
            encounters: 1,
            firstSeenAt: now,
            updatedAt: now,
          };
          backendCache[m.word] = entry;
          return { ok: true, entry };
        }
        if (m.type === 'VOCAB_BULK_IMPORT' && m.entries) {
          let added = 0;
          let updated = 0;
          const now = Date.now();
          for (const e of m.entries) {
            if (e.status === 'unknown') continue;
            const existed = Boolean(backendCache[e.word]);
            backendCache[e.word] = {
              word: e.word,
              reading: backendCache[e.word]?.reading || e.reading || '',
              meaning: '',
              status: e.status,
              encounters: 1,
              firstSeenAt: now,
              updatedAt: now,
            };
            if (existed) updated++;
            else added++;
          }
          return { ok: true, added, updated, persisted: true };
        }
        return { ok: false };
      },
    });

    const res = await bulkImportVocabEntries([
      { word: '食べる', status: 'known', reading: 'たべる' },
      { word: 'うん', status: 'ignored' },
      { word: '未読', status: 'unknown' },
    ]);
    expect(res).toEqual({ added: 2, updated: 0, persisted: true, error: undefined });

    const single = await setWordStatus('行く', 'learning', { reading: 'いく' });
    expect(single).toMatchObject({ word: '行く', status: 'learning', reading: 'いく' });

    const map = await getVocabMap();
    expect(map['食べる']).toMatchObject({ status: 'known', reading: 'たべる' });
    expect(map['うん']).toMatchObject({ status: 'ignored' });
    expect(map['行く']).toMatchObject({ status: 'learning', reading: 'いく' });
    expect(map['未読']).toBeUndefined();

    // Merge local Anki telemetry and verify cloud refresh preserves it
    await mergeVocabAnkiMetadata([
      {
        ...map['行く'],
        ankiInterval: 14,
        ankiLapses: 2,
        isLeech: true,
        ankiSyncedAt: 1700000000000,
      },
    ]);
    const refreshed = await getVocabMap(true);
    expect(refreshed['行く']).toMatchObject({
      status: 'learning',
      ankiInterval: 14,
      ankiLapses: 2,
      isLeech: true,
      ankiSyncedAt: 1700000000000,
    });

    // Critical invariant: no persistent local copy in chrome.storage.local
    expect(store.has('kotostream_vocab')).toBe(false);
  });
});

describe('backend-only mined cards history (cloud media storage, no local copy)', () => {
  it('routes card creation with media upload, listing, Anki marking, and deletion through BE without persisting locally', async () => {
    const backendCards: MinedCard[] = [];
    let nextId = 1;
    const store = installFakeChrome({
      signedIn: true,
      sendMessage: async (msg: unknown) => {
        const m = msg as {
          type: string;
          card?: Omit<MinedCard, 'id' | 'createdAt'>;
          cardId?: string;
          ankiNoteId?: number;
        };
        if (m.type === 'CARDS_CREATE' && m.card) {
          // Media blobs are forwarded to the background worker for Convex File Storage upload
          expect(m.card.audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');
          expect(m.card.screenshotDataUrl).toBe('data:image/webp;base64,FULL_SHOT');
          const { audioBase64: _a, screenshotDataUrl: _s, ...meta } = m.card;
          const created: MinedCard = {
            ...meta,
            id: `be_card_${nextId++}`,
            hasScreenshot: true,
            screenshotUrl: 'https://convex.cloud/storage/shot_1.webp',
            hasAudio: true,
            audioUrl: 'https://convex.cloud/storage/audio_1.wav',
            createdAt: Date.now(),
          };
          backendCards.unshift(created);
          return { ok: true, card: created };
        }
        if (m.type === 'CARDS_GET_LIST') {
          return { ok: true, cards: [...backendCards] };
        }
        if (m.type === 'CARDS_GET_COUNT') {
          return { ok: true, count: backendCards.length };
        }
        if (m.type === 'CARDS_MARK_ANKI_SENT' && m.cardId) {
          const target = backendCards.find((c) => c.id === m.cardId);
          if (target) {
            target.ankiNoteId = m.ankiNoteId;
            target.ankiSentAt = Date.now();
          }
          return { ok: true };
        }
        if (m.type === 'CARDS_DELETE' && m.cardId) {
          const idx = backendCards.findIndex((c) => c.id === m.cardId);
          if (idx >= 0) backendCards.splice(idx, 1);
          return { ok: true, deleted: true };
        }
        if (m.type === 'VOCAB_SET_STATUS') {
          return { ok: true, entry: { word: '約束', reading: 'やくそく', meaning: 'promise', status: 'learning', encounters: 1, firstSeenAt: Date.now(), updatedAt: Date.now() } };
        }
        return { ok: false };
      },
    });

    const created = await addMinedCard({
      word: '約束',
      surfaceWord: '約束',
      reading: 'やくそく',
      meaning: 'promise',
      sentence: '約束を守る。',
      sourceTitle: 'Prime Video',
      sourceUrl: 'https://www.primevideo.com/detail/test',
      audioBase64: 'UklGR_FULL_48KHZ_STEREO_WAV',
      audioMimeType: 'audio/wav',
      screenshotDataUrl: 'data:image/webp;base64,FULL_SHOT',
      screenshotFormat: 'webp',
    });

    // Returned card keeps transient media in memory for immediate Anki export AND cloud URLs
    expect(created.audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');
    expect(created.screenshotDataUrl).toBe('data:image/webp;base64,FULL_SHOT');
    expect(created.screenshotUrl).toBe('https://convex.cloud/storage/shot_1.webp');
    expect(created.audioUrl).toBe('https://convex.cloud/storage/audio_1.wav');

    // Listed BE cards expose cloud storage URLs without inline base64 blobs
    const listed = await getMinedCards();
    expect(listed).toHaveLength(1);
    expect(listed[0].screenshotUrl).toBe('https://convex.cloud/storage/shot_1.webp');
    expect(listed[0].audioUrl).toBe('https://convex.cloud/storage/audio_1.wav');
    expect(listed[0].audioBase64).toBeUndefined();
    expect(listed[0].screenshotDataUrl).toBeUndefined();
    expect(await getMinedCardCount()).toBe(1);

    // Mark as sent to Anki
    await markCardSentToAnki(created.id, 123456789);
    const afterMark = await getMinedCards();
    expect(afterMark[0].ankiNoteId).toBe(123456789);
    expect(typeof afterMark[0].ankiSentAt).toBe('number');

    // Mark multiple cards sent via markAllCardsSentToAnki
    const second = await addMinedCard({
      word: '希望',
      reading: 'きぼう',
      meaning: 'hope',
      sentence: '希望を持つ。',
      sourceTitle: 'Prime Video',
      sourceUrl: 'https://www.primevideo.com/detail/test',
      audioBase64: 'UklGR_FULL_48KHZ_STEREO_WAV',
      audioMimeType: 'audio/wav',
      screenshotDataUrl: 'data:image/webp;base64,FULL_SHOT',
      screenshotFormat: 'webp',
    });
    const markedCount = await markAllCardsSentToAnki([second.id]);
    expect(markedCount).toBe(1);
    const afterBatchMark = await getMinedCards();
    expect(typeof afterBatchMark.find((c) => c.id === second.id)?.ankiSentAt).toBe('number');

    // Delete cards from BE history
    await deleteMinedCard(second.id);
    await deleteMinedCard(created.id);
    expect(await getMinedCards()).toHaveLength(0);
    expect(await getMinedCardCount()).toBe(0);

    // Critical invariant: no local card or media keys in chrome.storage.local
    expect(store.has('kotostream_cards')).toBe(false);
    expect(store.has(`kotostream_card_media_${created.id}`)).toBe(false);
  });
});
