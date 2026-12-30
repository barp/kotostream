import type { AnkiSettings, FuriganaFormat, MinedCard } from '../types';
import { alignFuriganaSegments } from './furigana';
import { escapeHtml } from './html';

export interface AnkiInvokeResponse<T = unknown> {
  result: T;
  error: string | null;
}

export interface AnkiNoteFieldInfo {
  value: string;
  order: number;
}

export interface AnkiNoteInfo {
  noteId: number;
  modelName: string;
  tags: string[];
  fields: Record<string, AnkiNoteFieldInfo>;
  cards?: number[];
}

export interface AnkiCardInfo {
  cardId: number;
  note: number;
  deckName: string;
  modelName: string;
  fieldOrder?: number;
  question?: string;
  answer?: string;
  fields?: Record<string, AnkiNoteFieldInfo>;
  type: number;
  queue: number;
  interval: number;
  reps: number;
  lapses: number;
  left?: number;
  due?: number;
  factor?: number;
}

export interface AnkiFieldPreviewItem {
  fieldName: string;
  html: string;
  hasImage?: boolean;
  hasAudio?: boolean;
}

/**
 * Low-level AnkiConnect HTTP RPC call.
 * Automatically proxies through the background service worker when invoked from
 * an HTTPS content script (like Amazon Prime Video) to avoid Mixed Content / PNA blocks.
 */
export async function invokeAnkiConnect<T = unknown>(
  action: string,
  params: Record<string, unknown> = {},
  url = 'http://127.0.0.1:8765'
): Promise<T> {
  const isWebContentScript =
    typeof window !== 'undefined' &&
    (window.location?.protocol === 'https:' || window.location?.protocol === 'http:') &&
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime?.sendMessage);

  if (isWebContentScript) {
    const res = (await chrome.runtime.sendMessage({
      type: 'ANKI_REQUEST',
      action,
      params,
      url,
    })) as { result?: T; error?: string } | undefined;
    if (!res) {
      throw new Error('Background service worker did not respond');
    }
    if (res.error) {
      throw new Error(res.error);
    }
    return res.result as T;
  }

  // In the standalone Tauri desktop client (`tauri://localhost`), route AnkiConnect
  // through Rust's CORS-free `http_fetch` command so WebKitGTK never blocks localhost:8765.
  const tauriInvoke =
    typeof window !== 'undefined'
      ? (
          window as unknown as {
            __TAURI__?: {
              core?: {
                invoke?: <R>(cmd: string, args?: Record<string, unknown>) => Promise<R>;
              };
            };
          }
        ).__TAURI__?.core?.invoke
      : undefined;

  if (typeof tauriInvoke === 'function') {
    const res = await tauriInvoke<{
      status: number;
      ok: boolean;
      body: string;
    }>('http_fetch', {
      request: {
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, version: 6, params }),
      },
    });
    if (!res.ok) {
      throw new Error(`AnkiConnect HTTP ${res.status}`);
    }
    const data = JSON.parse(res.body) as AnkiInvokeResponse<T>;
    if (data.error) {
      throw new Error(`AnkiConnect error: ${data.error}`);
    }
    return data.result;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, version: 6, params }),
  });

  if (!response.ok) {
    throw new Error(`AnkiConnect HTTP ${response.status}: ${response.statusText}`);
  }

  const data = (await response.json()) as AnkiInvokeResponse<T>;
  if (data.error) {
    throw new Error(`AnkiConnect error: ${data.error}`);
  }
  return data.result;
}

export async function testAnkiConnection(url: string): Promise<number> {
  return invokeAnkiConnect<number>('version', {}, url);
}

export async function getAnkiDecks(url: string): Promise<string[]> {
  return invokeAnkiConnect<string[]>('deckNames', {}, url);
}

export async function getAnkiModels(url: string): Promise<string[]> {
  return invokeAnkiConnect<string[]>('modelNames', {}, url);
}

export async function getAnkiModelFields(modelName: string, url: string): Promise<string[]> {
  return invokeAnkiConnect<string[]>('modelFieldNames', { modelName }, url);
}

export async function findAnkiNotes(
  query: string,
  url = 'http://127.0.0.1:8765'
): Promise<number[]> {
  return invokeAnkiConnect<number[]>('findNotes', { query }, url);
}

export async function getAnkiNotesInfo(
  notes: number[],
  url = 'http://127.0.0.1:8765'
): Promise<AnkiNoteInfo[]> {
  if (notes.length === 0) return [];
  return invokeAnkiConnect<AnkiNoteInfo[]>('notesInfo', { notes }, url);
}

export async function findAnkiCards(
  query: string,
  url = 'http://127.0.0.1:8765'
): Promise<number[]> {
  return invokeAnkiConnect<number[]>('findCards', { query }, url);
}

export async function getAnkiCardsInfo(
  cards: number[],
  url = 'http://127.0.0.1:8765'
): Promise<AnkiCardInfo[]> {
  if (cards.length === 0) return [];
  return invokeAnkiConnect<AnkiCardInfo[]>('cardsInfo', { cards }, url);
}

export async function updateAnkiNoteFields(
  noteId: number,
  fields: Record<string, string>,
  url = 'http://127.0.0.1:8765'
): Promise<void> {
  await invokeAnkiConnect<null>('updateNoteFields', { note: { id: noteId, fields } }, url);
}

export async function addAnkiNoteTags(
  noteIds: number[],
  tags: string,
  url = 'http://127.0.0.1:8765'
): Promise<void> {
  const trimmedTags = tags.trim();
  if (noteIds.length === 0 || !trimmedTags) return;
  await invokeAnkiConnect<null>('addTags', { notes: noteIds, tags: trimmedTags }, url);
}

/**
 * Escapes backslashes and double quotes for Anki search query syntax.
 */
export function escapeAnkiQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Strips HTML tags, ruby `<rt>`/`<rp>` annotations, `[sound:...]` tags, and Migaku
 * bracket furigana (`食[た]べる`) to extract a clean Japanese headword.
 */
export function stripAnkiFieldToWord(rawHtml: string): string {
  if (!rawHtml) return '';
  const cleaned = rawHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:div|p|li)>/gi, '\n')
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
    .replace(/\[sound:[^\]]*\]/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\[[^\]]*\]/g, '')
    .replace(/［[^］]*］/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');

  const firstLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  return (firstLine ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Formats a Japanese word with furigana according to Migaku-style settings.
 * Furigana is aligned per kanji run so it never covers the word's kana parts
 * (e.g. 食[た]べる, 引[ひ]き落[お]とす) — exactly like Migaku's bracket format.
 */
export function formatWordWithFurigana(word: string, reading: string, format: FuriganaFormat): string {
  const safeWord = escapeHtml(word);

  if (!reading || reading === word || format === 'none') {
    return safeWord;
  }

  const segments = alignFuriganaSegments(word, reading);
  if (format === 'migaku_brackets') {
    return segments
      .map((s) => (s.isKanji ? `${escapeHtml(s.surface)}[${escapeHtml(s.reading)}]` : escapeHtml(s.surface)))
      .join('');
  }
  return segments
    .map((s) =>
      s.isKanji ? `<ruby>${escapeHtml(s.surface)}<rt>${escapeHtml(s.reading)}</rt></ruby>` : escapeHtml(s.surface)
    )
    .join('');
}

/**
 * Highlights the target word (or its conjugated surface form) inside the sentence.
 */
export function formatSentenceHtml(
  sentence: string,
  targetWord: string,
  surfaceWord: string | undefined,
  highlight: boolean
): string {
  const safeSentence = escapeHtml(sentence);
  if (!highlight) return safeSentence;

  const needle = surfaceWord && sentence.includes(surfaceWord)
    ? surfaceWord
    : targetWord && sentence.includes(targetWord)
      ? targetWord
      : '';

  if (!needle) return safeSentence;

  const safeNeedle = escapeHtml(needle);
  const idx = safeSentence.indexOf(safeNeedle);
  if (idx === -1) return safeSentence;

  return (
    safeSentence.slice(0, idx) +
    `<b class="ks-target-word">${safeNeedle}</b>` +
    safeSentence.slice(idx + safeNeedle.length)
  );
}

/**
 * Builds the AnkiConnect `addNote` payload from a MinedCard and Migaku-style AnkiSettings.
 */
export function buildAnkiNotePayload(
  card: MinedCard,
  settings: AnkiSettings,
  mediaFilenames: { image?: string; audio?: string } = {}
): {
  deckName: string;
  modelName: string;
  fields: Record<string, string>;
  options: { allowDuplicate: boolean };
  tags: string[];
} {
  const fields: Record<string, string> = {};
  const map = settings.fieldMapping;

  const appendField = (fieldName: string | undefined, value: string) => {
    const trimmed = fieldName?.trim();
    if (!trimmed || !value) return;
    if (fields[trimmed]) {
      fields[trimmed] += `<br><br>${value}`;
    } else {
      fields[trimmed] = value;
    }
  };

  const wordHtml = formatWordWithFurigana(card.word, card.reading, settings.furiganaFormat);
  const sentenceHtml = formatSentenceHtml(
    card.sentence,
    card.word,
    card.surfaceWord,
    settings.highlightTargetInSentence
  );

  appendField(map.targetWord, wordHtml);
  appendField(map.reading, escapeHtml(card.reading));
  appendField(map.sentence, sentenceHtml);
  appendField(map.translation, card.translation ? escapeHtml(card.translation) : '');
  appendField(map.definitions, escapeHtml(card.meaning).replace(/\n/g, '<br>'));
  appendField(map.notes, card.notes ? escapeHtml(card.notes).replace(/\n/g, '<br>') : '');
  appendField(map.source, card.sourceTitle ? escapeHtml(card.sourceTitle) : '');

  if (mediaFilenames.image) {
    const imgTag = `<img src="${mediaFilenames.image}">`;
    if (map.image?.trim()) {
      appendField(map.image, imgTag);
    } else if (map.definitions?.trim()) {
      appendField(map.definitions, imgTag);
    }
  }

  if (mediaFilenames.audio) {
    const soundTag = `[sound:${mediaFilenames.audio}]`;
    if (map.sentenceAudio?.trim()) {
      appendField(map.sentenceAudio, soundTag);
    } else if (map.definitions?.trim()) {
      appendField(map.definitions, soundTag);
    }
  }

  const baseTags = settings.tags.length > 0 ? [...settings.tags] : ['kotostream'];
  const cardTypeTag = `kotostream::${card.cardType ?? settings.cardType}`;
  if (!baseTags.includes(cardTypeTag)) {
    baseTags.push(cardTypeTag);
  }

  return {
    deckName: settings.deckName,
    modelName: settings.modelName,
    fields,
    options: { allowDuplicate: settings.allowDuplicate },
    tags: baseTags,
  };
}

/**
 * Generates a live preview list of every mapped Anki field for the Card Creator modal.
 */
export function buildAnkiFieldPreview(
  card: Partial<MinedCard> & { word: string; reading: string; meaning: string; sentence: string },
  settings: AnkiSettings
): AnkiFieldPreviewItem[] {
  const hasImage = Boolean(settings.includeScreenshot && card.screenshotDataUrl);
  const hasAudio = Boolean(settings.includeAudio && card.audioBase64);

  const payload = buildAnkiNotePayload(
    {
      id: card.id ?? 'preview',
      word: card.word,
      surfaceWord: card.surfaceWord,
      reading: card.reading,
      meaning: card.meaning,
      sentence: card.sentence,
      translation: card.translation,
      notes: card.notes,
      cardType: card.cardType ?? settings.cardType,
      sourceTitle: card.sourceTitle ?? '',
      sourceUrl: card.sourceUrl ?? '',
      screenshotDataUrl: card.screenshotDataUrl,
      audioBase64: card.audioBase64,
      createdAt: Date.now(),
    },
    settings,
    {
      image: hasImage ? '__PREVIEW_IMAGE__' : undefined,
      audio: hasAudio ? '__PREVIEW_AUDIO__' : undefined,
    }
  );

  return Object.entries(payload.fields).map(([fieldName, rawHtml]) => {
    let html = rawHtml;
    const fieldHasImage = html.includes('__PREVIEW_IMAGE__');
    const fieldHasAudio = html.includes('__PREVIEW_AUDIO__');

    if (fieldHasImage && card.screenshotDataUrl) {
      html = html.replace(
        '<img src="__PREVIEW_IMAGE__">',
        `<img class="ks-preview-img" src="${escapeHtml(card.screenshotDataUrl)}" alt="Video screenshot">`
      );
    }
    if (fieldHasAudio) {
      html = html.replace(
        '[sound:__PREVIEW_AUDIO__]',
        `<span class="ks-preview-audio-badge"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg> Sentence Audio Clip</span>`
      );
    }

    return {
      fieldName,
      html,
      hasImage: fieldHasImage,
      hasAudio: fieldHasAudio,
    };
  });
}

async function uploadCardMediaToAnki(
  card: MinedCard,
  settings: AnkiSettings
): Promise<{ image?: string; audio?: string }> {
  const mediaFilenames: { image?: string; audio?: string } = {};
  const safeId = card.id.replace(/[^a-zA-Z0-9_-]/g, '');

  if (settings.includeScreenshot && (card.screenshotDataUrl || card.screenshotUrl)) {
    let base64 = '';
    let detectedMime = '';
    if (card.screenshotDataUrl) {
      base64 = stripDataUrlPrefix(card.screenshotDataUrl);
      const mimeMatch = card.screenshotDataUrl.match(/^data:([^;]+);base64,/i);
      detectedMime = mimeMatch?.[1] ?? '';
    } else if (card.screenshotUrl) {
      const fetched = await fetchUrlAsBase64(card.screenshotUrl);
      base64 = fetched.base64;
      detectedMime = fetched.mimeType;
    }

    if (base64) {
      const ext = resolveImageExt(card.screenshotFormat, detectedMime, settings.screenshotFormat);
      const filename = `kotostream_${safeId}.${ext}`;
      await invokeAnkiConnect('storeMediaFile', { filename, data: base64 }, settings.url);
      mediaFilenames.image = filename;
    }
  }

  if (settings.includeAudio && (card.audioBase64 || card.audioUrl)) {
    let audioBase64 = '';
    let audioMime = card.audioMimeType ?? '';
    if (card.audioBase64) {
      audioBase64 = stripDataUrlPrefix(card.audioBase64);
    } else if (card.audioUrl) {
      const fetched = await fetchUrlAsBase64(card.audioUrl);
      audioBase64 = fetched.base64;
      if (!audioMime) audioMime = fetched.mimeType;
    }

    if (audioBase64) {
      const ext = resolveAudioExt(audioMime);
      const filename = `kotostream_${safeId}.${ext}`;
      await invokeAnkiConnect('storeMediaFile', { filename, data: audioBase64 }, settings.url);
      mediaFilenames.audio = filename;
    }
  }

  return mediaFilenames;
}

function isAnkiFieldEmpty(rawValue: string | undefined): boolean {
  if (!rawValue) return true;
  if (/<img\b/i.test(rawValue) || /\[sound:[^\]]+\]/i.test(rawValue)) {
    return false;
  }
  const textOnly = rawValue
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .trim();
  return textOnly.length === 0;
}

async function findExistingNoteForWord(
  word: string,
  settings: AnkiSettings
): Promise<AnkiNoteInfo | null> {
  const trimmedWord = word.trim();
  if (!trimmedWord) return null;

  const escapedWord = escapeAnkiQueryValue(trimmedWord);
  const deckName = settings.deckName.trim();
  const deckClause = deckName ? `deck:"${escapeAnkiQueryValue(deckName)}"` : '';
  const targetField = settings.fieldMapping.targetWord?.trim() || '';

  const candidateQueries: string[] = [];
  if (targetField) {
    const escapedField = escapeAnkiQueryValue(targetField);
    candidateQueries.push([deckClause, `"${escapedField}:${escapedWord}"`].filter(Boolean).join(' '));
    candidateQueries.push([deckClause, `"${escapedField}:*${escapedWord}*"`].filter(Boolean).join(' '));
  }
  candidateQueries.push([deckClause, `"${escapedWord}"`].filter(Boolean).join(' '));
  if (deckClause) {
    if (targetField) {
      const escapedField = escapeAnkiQueryValue(targetField);
      candidateQueries.push(`"${escapedField}:*${escapedWord}*"`);
    } else {
      candidateQueries.push(`"${escapedWord}"`);
    }
  }

  const seenQueries = new Set<string>();
  for (const query of candidateQueries) {
    if (!query || seenQueries.has(query)) continue;
    seenQueries.add(query);

    const noteIds = await findAnkiNotes(query, settings.url);
    if (!noteIds || noteIds.length === 0) continue;

    const notesInfo = await getAnkiNotesInfo(noteIds.slice(0, 20), settings.url);
    if (!notesInfo || notesInfo.length === 0) continue;

    // Prefer an exact stripped-headword match on the target word field
    const exactMatch = notesInfo.find((info) => {
      const rawField =
        (targetField ? info.fields?.[targetField]?.value : undefined) ??
        info.fields?.Expression?.value ??
        info.fields?.['Target Word']?.value ??
        Object.values(info.fields ?? {}).sort((a, b) => a.order - b.order)[0]?.value ??
        '';
      return stripAnkiFieldToWord(rawField) === trimmedWord;
    });

    if (exactMatch) return exactMatch;
    if (notesInfo.length === 1) return notesInfo[0];
  }

  return null;
}

/**
 * Uploads screenshot/audio media (if enabled) and adds a note to Anki via AnkiConnect.
 * Supports both in-memory media (`screenshotDataUrl` / `audioBase64`) and cloud storage URLs
 * (`screenshotUrl` / `audioUrl`).
 */
export async function exportCardToAnki(card: MinedCard, settings: AnkiSettings): Promise<number> {
  const mediaFilenames = await uploadCardMediaToAnki(card, settings);
  const note = buildAnkiNotePayload(card, settings, mediaFilenames);
  return invokeAnkiConnect<number>('addNote', { note }, settings.url);
}

/**
 * Backwards-compatible alias for `exportCardToAnki`.
 */
export const sendCardToAnki = exportCardToAnki;

/**
 * Uploads media and sends a mined card to Anki. When `settings.autoUpgradeDuplicates` is enabled
 * (and `settings.allowDuplicate` is false), existing duplicate notes (e.g. Core 2k cards) are
 * non-destructively upgraded by filling ONLY empty/missing fields (image, sentence audio,
 * sentence, translation, notes) and tagging them with `kotostream`.
 */
export async function sendCardToAnkiWithUpgrade(
  card: MinedCard,
  settings: AnkiSettings
): Promise<{ noteId: number; upgraded: boolean }> {
  const mediaFilenames = await uploadCardMediaToAnki(card, settings);
  const note = buildAnkiNotePayload(card, settings, mediaFilenames);

  try {
    const noteId = await invokeAnkiConnect<number>('addNote', { note }, settings.url);
    return { noteId, upgraded: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isDuplicate = /duplicate/i.test(message);
    if (!isDuplicate || !settings.autoUpgradeDuplicates || settings.allowDuplicate) {
      throw err;
    }

    const existingNote = await findExistingNoteForWord(card.word, settings);
    if (!existingNote) {
      throw err;
    }

    const fieldsToUpdate: Record<string, string> = {};
    for (const [fieldName, newValue] of Object.entries(note.fields)) {
      if (!newValue) continue;
      const existingField = existingNote.fields?.[fieldName];
      if (isAnkiFieldEmpty(existingField?.value)) {
        fieldsToUpdate[fieldName] = newValue;
      }
    }

    if (Object.keys(fieldsToUpdate).length > 0) {
      await updateAnkiNoteFields(existingNote.noteId, fieldsToUpdate, settings.url);
    }

    const upgradeTags = Array.from(
      new Set(['kotostream', ...settings.tags.map((t) => t.trim()).filter(Boolean)])
    ).join(' ');
    await addAnkiNoteTags([existingNote.noteId], upgradeTags, settings.url);

    return { noteId: existingNote.noteId, upgraded: true };
  }
}

/**
 * Exports mined cards as an Anki-importable TSV string (Tab-Separated Values).
 */
export function exportCardsToTsv(cards: MinedCard[]): string {
  const sanitize = (s: string) => s.replace(/\t/g, ' ').replace(/\r?\n/g, '<br>');
  const rows = cards.map((c) =>
    [c.word, c.reading, c.meaning, c.sentence, c.translation ?? '', c.sourceTitle].map(sanitize).join('\t')
  );
  return rows.join('\n');
}

function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf('base64,');
  return idx >= 0 ? dataUrl.slice(idx + 7) : dataUrl;
}

function resolveImageExt(
  cardFormat?: string,
  mimeType?: string,
  settingsFormat?: string
): string {
  if (cardFormat) return cardFormat;
  if (mimeType?.includes('png')) return 'png';
  if (mimeType?.includes('jpeg') || mimeType?.includes('jpg')) return 'jpeg';
  if (mimeType?.includes('webp')) return 'webp';
  return settingsFormat ?? 'webp';
}

function resolveAudioExt(mimeType?: string): string {
  if (mimeType?.includes('wav')) return 'wav';
  if (mimeType?.includes('ogg')) return 'ogg';
  if (mimeType?.includes('mpeg') || mimeType?.includes('mp3')) return 'mp3';
  if (mimeType?.includes('mp4') || mimeType?.includes('m4a')) return 'm4a';
  return 'webm';
}

async function fetchUrlAsBase64(url: string): Promise<{ base64: string; mimeType: string }> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch card media (HTTP ${response.status})`);
  }
  const mimeType = response.headers.get('content-type') ?? '';
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return { base64: btoa(binary), mimeType };
}
