import { afterEach, describe, expect, it } from 'vitest';
import {
  addMinedCard,
  bulkImportVocabEntries,
  deleteMinedCard,
  getCardMedia,
  getMinedCards,
  getVocabMap,
  hydrateMinedCard,
  markAllCardsSentToAnki,
  markCardSentToAnki,
  setWordStatus,
  updateMinedCard,
} from '../src/core/storage';
import type { VocabEntry } from '../src/types';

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

afterEach(() => {
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

describe('backend-only vocabulary storage (no local copy)', () => {
  it('returns empty map and refuses writes when signed out without creating a local copy', async () => {
    const store = installFakeChrome({ signedIn: false });
    expect(await getVocabMap()).toEqual({});

    const importRes = await bulkImportVocabEntries([{ word: '食べる', status: 'known', reading: 'たべる' }]);
    expect(importRes.persisted).toBe(false);
    expect(importRes.error).toContain('Sign in');

    await expect(setWordStatus('食べる', 'known')).rejects.toThrow(/Sign in/);
    expect(store.has('kotostream_vocab')).toBe(false);
  });

  it('routes reads, single updates, and bulk imports through the background BE cache with zero local persistence', async () => {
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

    // Critical invariant: no persistent local copy in chrome.storage.local
    expect(store.has('kotostream_vocab')).toBe(false);
  });
});

describe('mined card media decoupling', () => {
  it('stores heavy audio/screenshot blobs under per-card keys and hydrates on demand', async () => {
    const store = installFakeChrome();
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

    // Returned card is immediately hydrated for direct Anki export
    expect(created.audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');
    expect(created.screenshotDataUrl).toBe('data:image/webp;base64,FULL_SHOT');
    expect(created.hasAudio).toBe(true);
    expect(created.hasScreenshot).toBe(true);

    // Index array in kotostream_cards stays lightweight without base64 blobs
    const listed = await getMinedCards();
    expect(listed).toHaveLength(1);
    expect(listed[0].audioBase64).toBeUndefined();
    expect(listed[0].screenshotDataUrl).toBeUndefined();
    expect(listed[0].hasAudio).toBe(true);
    expect(listed[0].hasScreenshot).toBe(true);

    // Per-card media key holds exact untouched audio and screenshot
    const media = await getCardMedia(created.id);
    expect(media.audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');
    expect(media.screenshotDataUrl).toBe('data:image/webp;base64,FULL_SHOT');

    // Hydration restores full blobs on demand
    const hydrated = await hydrateMinedCard(listed[0]);
    expect(hydrated.audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');
    expect(hydrated.screenshotDataUrl).toBe('data:image/webp;base64,FULL_SHOT');

    // Updating ankiNoteId keeps media decoupled and intact
    await updateMinedCard({ ...listed[0], ankiNoteId: 999 });
    const afterUpdate = await getMinedCards();
    expect(afterUpdate[0].ankiNoteId).toBe(999);
    expect(afterUpdate[0].audioBase64).toBeUndefined();
    expect((await getCardMedia(created.id)).audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');

    // Marking a card as sent to Anki persists both ankiNoteId and ankiSentAt without touching media
    const marked = await markCardSentToAnki(created.id, 123456789);
    expect(marked?.ankiNoteId).toBe(123456789);
    expect(typeof marked?.ankiSentAt).toBe('number');
    const afterMark = await getMinedCards();
    expect(afterMark[0].ankiNoteId).toBe(123456789);
    expect(typeof afterMark[0].ankiSentAt).toBe('number');
    expect((await getCardMedia(created.id)).audioBase64).toBe('UklGR_FULL_48KHZ_STEREO_WAV');

    // Bulk-marking all unsent cards marks only cards that were not yet sent
    const unsent = await addMinedCard({
      word: '希望',
      reading: 'きぼう',
      meaning: 'hope',
      sentence: '希望を持つ。',
      sourceTitle: 'Prime Video',
      sourceUrl: 'https://www.primevideo.com/detail/test',
    });
    const markedCount = await markAllCardsSentToAnki();
    expect(markedCount).toBe(1);
    const afterBulk = await getMinedCards();
    const unsentAfter = afterBulk.find((c) => c.id === unsent.id);
    expect(typeof unsentAfter?.ankiSentAt).toBe('number');
    expect(await markAllCardsSentToAnki()).toBe(0);

    // Deleting the card cleans up both the index entry and its media key
    await deleteMinedCard(created.id);
    await deleteMinedCard(unsent.id);
    expect(await getMinedCards()).toHaveLength(0);
    expect(store.has(`kotostream_card_media_${created.id}`)).toBe(false);
  });
});
