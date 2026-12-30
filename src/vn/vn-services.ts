import kuromoji from '@sglkc/kuromoji';
import type {
  AppSettings,
  DictionaryEntry,
  FlashbackMemory,
  LookupContext,
  MonolingualGloss,
  SubtextAnalysis,
  VocabEntry,
} from '../types';
import { deconjugate } from '../core/deconjugator';
import {
  lookupLocalMatches,
  parseJishoItem,
} from '../core/dictionary';
import { repairMeCabMorphemes, type KuromojiMorpheme } from '../core/mecab-tokenizer';
import { rankDictionaryMatches } from '../core/match-ranker';
import { hasInstalledYomitanDicts, lookupYomitanMatches } from '../core/yomitan-dict';
import { cacheDictMatches, getDictMatchesCache } from '../core/storage';
import { kvGet, kvSet } from '../core/kv-store';
import { api } from '../../convex/_generated/api';
import { getAuthenticatedConvexHttpClient } from '../core/convex-auth';
import { idbGetFlashbacksByWord } from '../core/idb-store';
import {
  analyzeSubtext,
  generateMonolingualGloss,
  translateJapaneseSentence,
} from '../background/translate';
import { desktopFetch } from './tauri-bridge';

export interface VnClientConfig {
  gameTitle: string;
  wsUrl: string;
  autoConnectWs: boolean;
  clipboardWatch: boolean;
  nvlPrefixDiff: boolean;
  stripRubyBrackets: boolean;
  splitSentenceOnMine: boolean;
  overlayOpacity: number;
  fontSizePx: number;
  audioSource: string;
  autoStartAudio: boolean;
  trimAudioSilence: boolean;
  screenshotWindowId: string;
  autoCaptureLineScreenshot: boolean;
}

export const DEFAULT_VN_CONFIG: VnClientConfig = {
  gameTitle: '魔法使いの夜',
  wsUrl: 'ws://127.0.0.1:9001',
  autoConnectWs: true,
  clipboardWatch: false,
  nvlPrefixDiff: true,
  stripRubyBrackets: true,
  splitSentenceOnMine: true,
  overlayOpacity: 0.84,
  fontSizePx: 26,
  audioSource: 'auto',
  autoStartAudio: true,
  trimAudioSilence: true,
  screenshotWindowId: 'auto',
  autoCaptureLineScreenshot: false,
};

const VN_CONFIG_KEY = 'kotostream_vn_config_v1';

export async function getVnConfig(): Promise<VnClientConfig> {
  const saved = await kvGet<Partial<VnClientConfig>>(VN_CONFIG_KEY, {});
  const merged: VnClientConfig = { ...DEFAULT_VN_CONFIG, ...saved };
  // Upgrade legacy 'fullscreen' default to smart visual novel window auto-detection
  if (!merged.screenshotWindowId || merged.screenshotWindowId === 'fullscreen') {
    merged.screenshotWindowId = 'auto';
  }
  return merged;
}

export async function saveVnConfig(config: VnClientConfig): Promise<void> {
  await kvSet({ [VN_CONFIG_KEY]: config });
}

// ── Kuromoji MeCab Tokenizer (loads bundled /dict/*.dat.gz once) ──────────────

interface KuromojiTokenizer {
  tokenize(text: string): KuromojiMorpheme[];
}

let tokenizerPromise: Promise<KuromojiTokenizer> | null = null;

export function getVnMeCabTokenizer(): Promise<KuromojiTokenizer> {
  if (!tokenizerPromise) {
    tokenizerPromise = new Promise<KuromojiTokenizer>((resolve, reject) => {
      kuromoji.builder({ dicPath: './dict' }).build((err, tokenizer) => {
        if (err || !tokenizer) {
          tokenizerPromise = null;
          reject(err ?? new Error('Failed to load MeCab IPADIC dictionary'));
        } else {
          resolve(tokenizer as unknown as KuromojiTokenizer);
        }
      });
    });
  }
  return tokenizerPromise;
}

const morphemeMemo = new Map<string, KuromojiMorpheme[]>();

export async function analyzeVnTextWithMeCab(text: string): Promise<KuromojiMorpheme[]> {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const cached = morphemeMemo.get(trimmed);
  if (cached) return cached;

  const tokenizer = await getVnMeCabTokenizer();
  const repaired = repairMeCabMorphemes(tokenizer.tokenize(trimmed), (sub) =>
    tokenizer.tokenize(sub)
  );
  if (morphemeMemo.size > 600) {
    const firstKey = morphemeMemo.keys().next().value;
    if (firstKey) morphemeMemo.delete(firstKey);
  }
  morphemeMemo.set(trimmed, repaired);
  return repaired;
}

// ── Dictionary Lookup (Yomitan + Local Core + CORS-free Jisho.org) ────────────

interface JishoApiData {
  data?: Array<{
    slug: string;
    is_common?: boolean;
    jlpt?: string[];
    japanese: Array<{ word?: string; reading?: string }>;
    senses: Array<{
      english_definitions: string[];
      parts_of_speech: string[];
      tags?: string[];
    }>;
  }>;
}

async function fetchJishoMatchesViaDesktop(word: string): Promise<DictionaryEntry[]> {
  const query = word.trim();
  if (!query) return [];
  const candidates = deconjugate(query);
  const candidateSet = new Set(candidates);

  const url = `https://jisho.org/api/v1/search/words?keyword=${encodeURIComponent(query)}`;
  const res = await desktopFetch(url);
  if (!res.ok) return [];

  const json = JSON.parse(res.body) as JishoApiData;
  const data = json.data ?? [];
  if (data.length === 0) return [];

  const collected: DictionaryEntry[] = [];
  const exact = data.filter((item) =>
    item.japanese.some(
      (j) => (j.word && candidateSet.has(j.word)) || (j.reading && candidateSet.has(j.reading))
    )
  );

  for (const item of exact.slice(0, 8)) {
    collected.push(parseJishoItem(item, query, candidates));
  }

  if (collected.length === 0) {
    for (const item of data.slice(0, 5)) {
      collected.push(parseJishoItem(item, query, candidates));
    }
  }
  return collected;
}

export async function lookupVnWord(
  word: string,
  surface?: string,
  context?: LookupContext
): Promise<DictionaryEntry[]> {
  const primary = word.trim();
  if (!primary) return [];

  const combined: DictionaryEntry[] = [];
  const seen = new Set<string>();
  const pushUnique = (items: DictionaryEntry[]) => {
    for (const item of items) {
      const k = `${item.word}|${item.reading}|${item.dictionaryName ?? item.source}`;
      if (!seen.has(k)) {
        seen.add(k);
        combined.push(item);
      }
    }
  };

  // 1. Installed Yomitan dictionaries (local IndexedDB)
  try {
    if (await hasInstalledYomitanDicts()) {
      const yomitanHits = await lookupYomitanMatches(primary);
      pushUnique(yomitanHits);
      if (surface && surface !== primary) {
        pushUnique(await lookupYomitanMatches(surface));
      }
    }
  } catch {
    // Continue with local + Jisho
  }

  // 2. Bundled offline core dictionary
  pushUnique(lookupLocalMatches(primary));
  if (surface && surface !== primary) {
    pushUnique(lookupLocalMatches(surface));
  }

  // 3. Cached Jisho results
  const matchesCache = await getDictMatchesCache();
  const cached = matchesCache[primary];
  if (cached && cached.length > 0) {
    pushUnique(cached);
  } else {
    // 4. Live Jisho.org JMdict lookup via CORS-free desktop fetch
    try {
      const jishoHits = await fetchJishoMatchesViaDesktop(primary);
      if (jishoHits.length > 0) {
        pushUnique(jishoHits);
        void cacheDictMatches(primary, jishoHits).catch(() => {});
      } else if (surface && surface !== primary) {
        const surfaceHits = await fetchJishoMatchesViaDesktop(surface);
        if (surfaceHits.length > 0) {
          pushUnique(surfaceHits);
          void cacheDictMatches(primary, surfaceHits).catch(() => {});
        }
      }
    } catch {
      // Offline — local + Yomitan results still returned
    }
  }

  return rankDictionaryMatches(combined, {
    word: primary,
    surface,
    context,
  });
}

// ── Translation, Subtext, Monolingual Gloss & Flashbacks ─────────────────────

export async function translateVnSentence(
  sentence: string,
  settings: AppSettings,
  ctx: {
    targetWord?: string;
    contextBefore?: string[];
    contextAfter?: string[];
    gameTitle?: string;
  }
): Promise<{ translation: string; providerUsed: string }> {
  // Keep within Convex translateSentence's 500-char limit so NVL paragraphs never reject
  const safeSentence = sentence.trim().slice(0, 490);
  if (!safeSentence) return { translation: '', providerUsed: 'none' };

  try {
    const res = await translateJapaneseSentence(safeSentence, settings, {
      targetWord: ctx.targetWord,
      contextBefore: ctx.contextBefore,
      contextAfter: ctx.contextAfter,
      showTitle: ctx.gameTitle,
    });
    if (res.translation || res.providerUsed === 'off') {
      return res;
    }
  } catch {
    // Fall through to CORS-free Rust Google Translate fallback
  }

  // Fallback to CORS-free Google Translate via Rust backend
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=${encodeURIComponent(
      settings.anki.translationTargetLang || 'en'
    )}&dt=t&q=${encodeURIComponent(safeSentence)}`;
    const res = await desktopFetch(url);
    if (!res.ok) return { translation: '', providerUsed: 'error' };
    const data = JSON.parse(res.body) as unknown[];
    const segments = Array.isArray(data[0]) ? (data[0] as unknown[]) : [];
    const joined = segments
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('')
      .trim();
    return { translation: joined, providerUsed: joined ? 'google_free' : 'error' };
  } catch {
    return { translation: '', providerUsed: 'error' };
  }
}

export async function analyzeVnSubtext(
  sentence: string,
  settings: AppSettings,
  ctx: {
    targetWord?: string;
    contextBefore?: string[];
    contextAfter?: string[];
    gameTitle?: string;
    screenshotDataUrl?: string;
  }
): Promise<SubtextAnalysis> {
  return analyzeSubtext(sentence, settings, {
    targetWord: ctx.targetWord,
    contextBefore: ctx.contextBefore,
    contextAfter: ctx.contextAfter,
    showTitle: ctx.gameTitle,
    screenshotDataUrl: ctx.screenshotDataUrl,
  });
}

export async function fetchVnMonolingualGloss(
  word: string,
  reading: string | undefined,
  sentence: string,
  settings: AppSettings,
  vocabMap: Record<string, VocabEntry>
): Promise<MonolingualGloss> {
  const knownWords = Object.values(vocabMap)
    .filter((v) => v.status === 'known')
    .map((v) => v.word);
  return generateMonolingualGloss(
    {
      word,
      reading,
      sentence,
      knownSample: knownWords.slice(0, 80),
      knownCount: knownWords.length,
    },
    settings
  );
}

export async function findVnFlashbacks(
  word: string,
  excludeSourceUrl?: string
): Promise<FlashbackMemory[]> {
  const combined: FlashbackMemory[] = [];
  const seen = new Set<string>();

  // 1. Live Convex Cloud Flashbacks (includes cards mined from anime in Chrome extension!)
  try {
    const client = await getAuthenticatedConvexHttpClient();
    if (client) {
      const cloudHits = await client.query(api.cards.getFlashbacksByWord, {
        word: word.trim(),
        excludeSourceUrl,
        limit: 3,
      });
      for (const hit of cloudHits) {
        if (!seen.has(hit.id)) {
          seen.add(hit.id);
          combined.push(hit);
        }
      }
    }
  } catch {
    // Fall through to local IndexedDB flashbacks
  }

  // 2. Local IndexedDB Flashbacks
  try {
    const localHits = await idbGetFlashbacksByWord(word);
    for (const hit of localHits) {
      if (excludeSourceUrl && hit.sourceUrl === excludeSourceUrl) continue;
      if (!seen.has(hit.id)) {
        seen.add(hit.id);
        combined.push(hit);
      }
    }
  } catch {
    // Ignore local IDB errors
  }

  return combined;
}
