import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendCardToAnkiWithUpgrade } from '../src/core/anki';
import {
  findMatchingCloudCardId,
  flushAnkiOutbox,
  getAnkiOutboxCount,
  getLastAnkiSyncSummary,
  ghostMineCardToAnki,
  stripAnkiFieldToWord,
  syncFromAnki,
  type FlushedOutboxItem,
} from '../src/core/anki-sync';
import {
  idbListAnkiOutbox,
  idbUpdateAnkiOutboxItem,
  resetMemoryIdbForTests,
} from '../src/core/idb-store';
import {
  bulkImportVocabEntries,
  getVocabMap,
  getVocabStats,
  mergeVocabAnkiMetadata,
  setWordStatus,
} from '../src/core/storage';
import { DEFAULT_SETTINGS, type AnkiSettings, type MinedCard, type VocabEntry } from '../src/types';

const enabledAnkiSettings: AnkiSettings = {
  ...DEFAULT_SETTINGS.anki,
  enabled: true,
  deckName: 'Japanese::Core 2k',
  modelName: 'Migaku Japanese',
  autoUpgradeDuplicates: true,
  twoWaySyncEnabled: true,
  matureIntervalDays: 21,
  leechLapseThreshold: 2,
};

const sampleCard: MinedCard = {
  id: 'card_upgrade_1',
  word: '約束',
  surfaceWord: '約束',
  reading: 'やくそく',
  meaning: 'promise; agreement',
  sentence: '絶対にあの約束を守る。',
  translation: 'I will definitely keep that promise.',
  notes: 'From Episode 3',
  cardType: 'sentence',
  sourceTitle: 'Prime Video Anime',
  sourceUrl: 'https://www.primevideo.com/detail/xyz',
  screenshotDataUrl: 'data:image/webp;base64,UklGR_SHOT',
  screenshotFormat: 'webp',
  audioBase64: 'UklGR_AUDIO',
  audioMimeType: 'audio/wav',
  createdAt: 1700000000000,
};

function ankiJsonResponse(result: unknown, error: string | null = null): Response {
  return new Response(JSON.stringify({ result, error }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

beforeEach(() => {
  resetMemoryIdbForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMemoryIdbForTests();
  (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

describe('stripAnkiFieldToWord', () => {
  it('strips ruby HTML, Migaku bracket furigana, sound tags, and whitespace', () => {
    expect(stripAnkiFieldToWord('<ruby>約束<rt>やくそく</rt></ruby>')).toBe('約束');
    expect(stripAnkiFieldToWord('<ruby>食<rp>(</rp><rt>た</rt><rp>)</rp></ruby>べる')).toBe('食べる');
    expect(stripAnkiFieldToWord('食[た]べる')).toBe('食べる');
    expect(stripAnkiFieldToWord('引[ひ]き落[お]とす')).toBe('引き落とす');
    expect(stripAnkiFieldToWord('約束[やくそく,a]')).toBe('約束');
    expect(stripAnkiFieldToWord('  <b>約束</b>  ')).toBe('約束');
    expect(stripAnkiFieldToWord('[sound:yakusoku.mp3] 約束')).toBe('約束');
    expect(stripAnkiFieldToWord('約束<br>extra note')).toBe('約束');
    expect(stripAnkiFieldToWord('')).toBe('');
  });
});

describe('sendCardToAnkiWithUpgrade', () => {
  it('upgrades an existing empty-media Core 2k note without clobbering existing definitions', async () => {
    const ankiCalls: Array<{ action: string; params: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        action: string;
        params: Record<string, unknown>;
      };
      ankiCalls.push({ action: body.action, params: body.params });

      switch (body.action) {
        case 'storeMediaFile':
          return ankiJsonResponse(body.params.filename);
        case 'addNote':
          return ankiJsonResponse(null, 'cannot create note because it is a duplicate');
        case 'findNotes':
          return ankiJsonResponse([424242]);
        case 'notesInfo':
          return ankiJsonResponse([
            {
              noteId: 424242,
              modelName: 'Migaku Japanese',
              tags: ['core2k'],
              fields: {
                'Target Word': { value: '約束', order: 0 },
                Reading: { value: 'やくそく (existing)', order: 1 },
                Definitions: { value: 'Core 2k curated definition — DO NOT OVERWRITE', order: 2 },
                Sentence: { value: '', order: 3 },
                Translation: { value: '<br>', order: 4 },
                Image: { value: '', order: 5 },
                'Sentence Audio': { value: '   ', order: 6 },
                Notes: { value: '', order: 7 },
              },
            },
          ]);
        case 'updateNoteFields':
        case 'addTags':
          return ankiJsonResponse(null);
        default:
          throw new Error(`Unexpected Anki action: ${body.action}`);
      }
    });

    const result = await sendCardToAnkiWithUpgrade(sampleCard, enabledAnkiSettings);
    expect(result).toEqual({ noteId: 424242, upgraded: true });

    const updateCall = ankiCalls.find((c) => c.action === 'updateNoteFields');
    expect(updateCall).toBeDefined();
    const updatedNote = updateCall!.params.note as { id: number; fields: Record<string, string> };
    expect(updatedNote.id).toBe(424242);

    // Must fill empty fields (media, sentence, translation, notes)
    expect(updatedNote.fields.Image).toBe('<img src="kotostream_card_upgrade_1.webp">');
    expect(updatedNote.fields['Sentence Audio']).toBe('[sound:kotostream_card_upgrade_1.wav]');
    expect(updatedNote.fields.Sentence).toContain('約束');
    expect(updatedNote.fields.Translation).toBe('I will definitely keep that promise.');
    expect(updatedNote.fields.Notes).toBe('From Episode 3');

    // Must NEVER clobber already-filled fields!
    expect(updatedNote.fields['Target Word']).toBeUndefined();
    expect(updatedNote.fields.Reading).toBeUndefined();
    expect(updatedNote.fields.Definitions).toBeUndefined();

    // Must add kotostream tag
    const tagCall = ankiCalls.find((c) => c.action === 'addTags');
    expect(tagCall).toBeDefined();
    expect(tagCall!.params.notes).toEqual([424242]);
    expect(String(tagCall!.params.tags)).toContain('kotostream');
  });

  it('preserves existing image/audio media tags on duplicate notes and does not overwrite them', async () => {
    const ankiCalls: Array<{ action: string; params: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        action: string;
        params: Record<string, unknown>;
      };
      ankiCalls.push({ action: body.action, params: body.params });

      if (body.action === 'storeMediaFile') return ankiJsonResponse(body.params.filename);
      if (body.action === 'addNote') return ankiJsonResponse(null, 'cannot create note because it is a duplicate');
      if (body.action === 'findNotes') return ankiJsonResponse([9001]);
      if (body.action === 'notesInfo') {
        return ankiJsonResponse([
          {
            noteId: 9001,
            modelName: 'Migaku Japanese',
            tags: [],
            fields: {
              'Target Word': { value: '約束', order: 0 },
              Reading: { value: 'やくそく', order: 1 },
              Definitions: { value: 'promise', order: 2 },
              Sentence: { value: '既存の例文。', order: 3 },
              Translation: { value: '', order: 4 },
              Image: { value: '<img src="existing_shot.jpg">', order: 5 },
              'Sentence Audio': { value: '[sound:existing_audio.mp3]', order: 6 },
              Notes: { value: '', order: 7 },
            },
          },
        ]);
      }
      return ankiJsonResponse(null);
    });

    const result = await sendCardToAnkiWithUpgrade(sampleCard, enabledAnkiSettings);
    expect(result).toEqual({ noteId: 9001, upgraded: true });

    const updateCall = ankiCalls.find((c) => c.action === 'updateNoteFields');
    const updatedFields = (updateCall!.params.note as { fields: Record<string, string> }).fields;
    expect(updatedFields.Image).toBeUndefined();
    expect(updatedFields['Sentence Audio']).toBeUndefined();
    expect(updatedFields.Sentence).toBeUndefined();
    expect(updatedFields.Translation).toBe('I will definitely keep that promise.');
    expect(updatedFields.Notes).toBe('From Episode 3');
  });

  it('throws duplicate error when autoUpgradeDuplicates is disabled', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { action: string };
      if (body.action === 'storeMediaFile') return ankiJsonResponse('ok');
      if (body.action === 'addNote') return ankiJsonResponse(null, 'cannot create note because it is a duplicate');
      return ankiJsonResponse(null);
    });

    await expect(
      sendCardToAnkiWithUpgrade(sampleCard, { ...enabledAnkiSettings, autoUpgradeDuplicates: false })
    ).rejects.toThrow(/duplicate/i);
  });
});

describe('ghostMineCardToAnki & flushAnkiOutbox', () => {
  it('queues cards locally when AnkiConnect is offline and drains them once Anki comes back online', async () => {
    // Phase 1: Anki is closed -> fetch rejects with network error
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));

    const offlineRes = await ghostMineCardToAnki(sampleCard, enabledAnkiSettings);
    expect(offlineRes.sent).toBe(false);
    expect(offlineRes.queued).toBe(true);
    expect(offlineRes.outboxCount).toBe(1);
    expect(offlineRes.error).toContain('Failed to fetch');
    expect(await getAnkiOutboxCount()).toBe(1);

    // Flushing while still offline stops early and increments attempts
    const stillOfflineFlush = await flushAnkiOutbox(enabledAnkiSettings);
    expect(stillOfflineFlush.flushed).toBe(0);
    expect(stillOfflineFlush.remaining).toBe(1);
    expect(stillOfflineFlush.errors).toHaveLength(1);
    const queuedItems = await idbListAnkiOutbox();
    expect(queuedItems[0].attempts).toBe(2);

    // Phase 2: Anki comes back online -> flush drains the outbox
    vi.restoreAllMocks();
    const sentActions: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { action: string; params: Record<string, unknown> };
      sentActions.push(body.action);
      if (body.action === 'storeMediaFile') return ankiJsonResponse(body.params.filename);
      if (body.action === 'addNote') return ankiJsonResponse(777888);
      return ankiJsonResponse(null);
    });

    const onlineFlush = await flushAnkiOutbox(enabledAnkiSettings);
    expect(onlineFlush).toEqual({ flushed: 1, remaining: 0, errors: [] });
    expect(await getAnkiOutboxCount()).toBe(0);
    expect(sentActions).toContain('addNote');
  });

  it('reports flushed item noteId and linked cloudCardId via onItemFlushed and matches cloud cards reliably', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const offlineRes = await ghostMineCardToAnki(sampleCard, enabledAnkiSettings);
    expect(offlineRes.queued).toBe(true);

    // Simulate background linking the Convex cloudCardId onto the queued outbox entry
    const [queued] = await idbListAnkiOutbox();
    await idbUpdateAnkiOutboxItem({ ...queued, cloudCardId: 'convex_card_42' });

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { action: string; params: Record<string, unknown> };
      if (body.action === 'storeMediaFile') return ankiJsonResponse(body.params.filename);
      if (body.action === 'addNote') return ankiJsonResponse(991122);
      return ankiJsonResponse(null);
    });

    const flushedItems: FlushedOutboxItem[] = [];
    const flushRes = await flushAnkiOutbox(enabledAnkiSettings, {
      onItemFlushed: (item) => {
        flushedItems.push(item);
      },
    });

    expect(flushRes).toEqual({ flushed: 1, remaining: 0, errors: [] });
    expect(flushedItems).toHaveLength(1);
    expect(flushedItems[0]).toMatchObject({
      outboxId: sampleCard.id,
      cloudCardId: 'convex_card_42',
      noteId: 991122,
      upgraded: false,
    });
    expect(typeof flushedItems[0].sentAt).toBe('number');

    // Direct cloudCardId match takes priority
    expect(findMatchingCloudCardId(flushedItems[0], [])).toBe('convex_card_42');

    // Legacy queued card without cloudCardId falls back to matching unsent cloud card by (word, sentence)
    const legacyFlushed: FlushedOutboxItem = {
      outboxId: 'ghost_legacy_1',
      card: { ...sampleCard, id: 'ghost_legacy_1', createdAt: 2000 },
      noteId: 991123,
      sentAt: 3000,
    };
    const cloudCards: MinedCard[] = [
      { ...sampleCard, id: 'cloud_already_sent', createdAt: 2000, ankiNoteId: 111, ankiSentAt: 2100 },
      { ...sampleCard, id: 'cloud_unsent_old', createdAt: 1000 },
      { ...sampleCard, id: 'cloud_unsent_closest', createdAt: 2050 },
    ];
    expect(findMatchingCloudCardId(legacyFlushed, cloudCards)).toBe('cloud_unsent_closest');
    // Respects alreadyMatchedIds so duplicate cards don't collide
    expect(
      findMatchingCloudCardId(legacyFlushed, cloudCards, new Set(['cloud_unsent_closest']))
    ).toBe('cloud_unsent_old');
  });
});

describe('syncFromAnki (two-way AnkiConnect sync)', () => {
  it('graduates mature cards, marks learning cards, flags leeches, protects ignored words, and flushes outbox', async () => {
    // Queue 1 offline card first to verify syncFromAnki flushes the outbox too
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await ghostMineCardToAnki(
      { ...sampleCard, id: 'queued_card_1', screenshotDataUrl: undefined, audioBase64: undefined },
      enabledAnkiSettings
    );
    expect(await getAnkiOutboxCount()).toBe(1);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        action: string;
        params: Record<string, unknown>;
      };
      switch (body.action) {
        case 'findCards':
          return ankiJsonResponse([1, 2, 3, 4, 5, 6]);
        case 'cardsInfo':
          return ankiJsonResponse([
            // 1: Mature card (interval 45 >= 21) -> graduate to 'known'
            {
              cardId: 1,
              note: 101,
              deckName: 'Japanese::Core 2k',
              modelName: 'Migaku Japanese',
              type: 2,
              queue: 2,
              interval: 45,
              reps: 12,
              lapses: 0,
              fields: {
                'Target Word': { value: '<ruby>冒険<rt>ぼうけん</rt></ruby>', order: 0 },
                Reading: { value: 'ぼうけん', order: 1 },
              },
            },
            // 2: Studied young card (interval 5, reps 3, queue 2) -> mark 'learning'
            {
              cardId: 2,
              note: 102,
              deckName: 'Japanese::Core 2k',
              modelName: 'Migaku Japanese',
              type: 2,
              queue: 2,
              interval: 5,
              reps: 3,
              lapses: 0,
              fields: {
                'Target Word': { value: '食[た]べる', order: 0 },
                Reading: { value: 'たべる', order: 1 },
              },
            },
            // 3: Leech by lapses (lapses 3 >= 2)
            {
              cardId: 3,
              note: 103,
              deckName: 'Japanese::Core 2k',
              modelName: 'Migaku Japanese',
              type: 2,
              queue: 2,
              interval: 7,
              reps: 10,
              lapses: 3,
              fields: {
                'Target Word': { value: '複雑', order: 0 },
                Reading: { value: 'ふくざつ', order: 1 },
              },
            },
            // 4: Leech by relearning queue (queue === 3, lapses 1)
            {
              cardId: 4,
              note: 104,
              deckName: 'Japanese::Core 2k',
              modelName: 'Migaku Japanese',
              type: 3,
              queue: 3,
              interval: 1,
              reps: 4,
              lapses: 1,
              fields: {
                'Target Word': { value: '影響', order: 0 },
                Reading: { value: 'えいきょう', order: 1 },
              },
            },
            // 5: Mature card for an IGNORED word -> must stay 'ignored'
            {
              cardId: 5,
              note: 105,
              deckName: 'Japanese::Core 2k',
              modelName: 'Migaku Japanese',
              type: 2,
              queue: 2,
              interval: 90,
              reps: 20,
              lapses: 0,
              fields: {
                'Target Word': { value: 'うん', order: 0 },
              },
            },
            // 6: Card without inline fields -> triggers notesInfo fallback
            {
              cardId: 6,
              note: 106,
              deckName: 'Japanese::Core 2k',
              modelName: 'Migaku Japanese',
              type: 2,
              queue: 2,
              interval: 30,
              reps: 8,
              lapses: 0,
            },
          ]);
        case 'notesInfo':
          return ankiJsonResponse([
            {
              noteId: 106,
              modelName: 'Migaku Japanese',
              tags: [],
              fields: {
                Expression: { value: '希望', order: 0 },
                Reading: { value: 'きぼう', order: 1 },
              },
            },
          ]);
        case 'addNote':
          return ankiJsonResponse(555001);
        default:
          throw new Error(`Unexpected action: ${body.action}`);
      }
    });

    const currentVocab: Record<string, VocabEntry> = {
      冒険: {
        word: '冒険',
        reading: 'ぼうけん',
        meaning: 'adventure',
        status: 'learning',
        encounters: 2,
        firstSeenAt: 100,
        updatedAt: 100,
      },
      うん: {
        word: 'うん',
        reading: 'うん',
        meaning: 'yeah',
        status: 'ignored',
        encounters: 5,
        firstSeenAt: 100,
        updatedAt: 100,
      },
    };

    const { updates, summary } = await syncFromAnki(enabledAnkiSettings, currentVocab);

    const byWord = Object.fromEntries(updates.map((u) => [u.word, u]));

    expect(byWord['冒険']).toMatchObject({
      status: 'known',
      ankiInterval: 45,
      ankiLapses: 0,
      isLeech: false,
    });
    expect(byWord['食べる']).toMatchObject({
      status: 'learning',
      reading: 'たべる',
      ankiInterval: 5,
      isLeech: false,
    });
    expect(byWord['複雑']).toMatchObject({
      status: 'learning',
      ankiLapses: 3,
      isLeech: true,
    });
    expect(byWord['影響']).toMatchObject({
      status: 'learning',
      ankiLapses: 1,
      isLeech: true,
    });
    // Ignored word must NEVER be clobbered to known!
    expect(byWord['うん']).toMatchObject({
      status: 'ignored',
      ankiInterval: 90,
      isLeech: false,
    });
    // Fallback notesInfo card graduated to known
    expect(byWord['希望']).toMatchObject({
      status: 'known',
      reading: 'きぼう',
      ankiInterval: 30,
    });

    expect(summary.cardsScanned).toBe(6);
    expect(summary.graduatedKnown).toBe(2); // 冒険 + 希望 (not うん)
    expect(summary.markedLearning).toBe(3); // 食べる + 複雑 + 影響
    expect(summary.leechesDetected).toBe(2); // 複雑 + 影響
    expect(summary.flushedOutbox).toBe(1);
    expect(summary.error).toBeUndefined();

    const savedSummary = await getLastAnkiSyncSummary();
    expect(savedSummary).toEqual(summary);
    expect(await getAnkiOutboxCount()).toBe(0);
  });
});

describe('local-first storage.ts when signed out', () => {
  it('reads, writes, bulk-imports, computes stats, and merges Anki metadata locally without Convex sign-in', async () => {
    // No chrome runtime / signed out
    (globalThis as { chrome?: unknown }).chrome = undefined;

    expect(await getVocabMap()).toEqual({});
    expect(await getVocabStats()).toEqual({ known: 0, learning: 0, ignored: 0, total: 0 });

    const created = await setWordStatus('約束', 'learning', { reading: 'やくそく', meaning: 'promise' });
    expect(created).toMatchObject({
      word: '約束',
      status: 'learning',
      reading: 'やくそく',
      meaning: 'promise',
      encounters: 1,
    });

    const importRes = await bulkImportVocabEntries([
      { word: '食べる', status: 'known', reading: 'たべる' },
      { word: 'うん', status: 'ignored' },
      { word: '未読', status: 'unknown' },
    ]);
    expect(importRes).toEqual({ added: 2, updated: 0, persisted: true });

    await mergeVocabAnkiMetadata([
      {
        word: '約束',
        reading: 'やくそく',
        meaning: 'promise',
        status: 'known',
        encounters: 4,
        firstSeenAt: created.firstSeenAt,
        updatedAt: Date.now() + 1000,
        ankiInterval: 35,
        ankiLapses: 1,
        isLeech: false,
        ankiSyncedAt: 1700000001000,
      },
    ]);

    const map = await getVocabMap();
    expect(map['約束']).toMatchObject({
      status: 'known',
      ankiInterval: 35,
      ankiLapses: 1,
      isLeech: false,
      ankiSyncedAt: 1700000001000,
    });
    expect(map['食べる']).toMatchObject({ status: 'known', reading: 'たべる' });
    expect(map['うん']).toMatchObject({ status: 'ignored' });
    expect(map['未読']).toBeUndefined();

    expect(await getVocabStats()).toEqual({
      known: 2,
      learning: 0,
      ignored: 1,
      total: 3,
    });
  });
});
