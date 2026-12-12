import { ConvexHttpClient } from 'convex/browser';
import type { FunctionReference } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type {
  KotoMeshTranscript,
  SavedSubtitleTrack,
  SubtitleLine,
  TargetLanguage,
} from '../types';
import {
  getAuthenticatedConvexHttpClient,
  getConvexUrl,
  getStoredConvexAuth,
} from './convex-auth';
import { idbGetKotoMeshTranscript, idbPutKotoMeshTranscript } from './idb-store';

const MAX_CUES_JSON_CHARS = 450_000;
const MIN_CLOUD_CUES_TO_PUBLISH = 3;
const DEFAULT_CUE_DURATION_SEC = 2.5;
const MAX_OFFSET_SEC = 30;

type CompactCueTuple = [number, number, string];

interface CloudKotoMeshTranscriptDoc {
  mediaKey: string;
  language?: TargetLanguage;
  title: string;
  model: string;
  durationSec: number;
  cuesJson: string;
  cueCount?: number;
  avgOffsetSec?: number;
  offsetVoteCount?: number;
  contributorCount?: number;
  hitCount?: number;
  updatedAt: number;
}

interface KotoMeshApiModule {
  lookupTranscript: FunctionReference<
    'query',
    'public',
    { mediaKey: string; language?: TargetLanguage },
    CloudKotoMeshTranscriptDoc | null
  >;
  recordHit: FunctionReference<
    'mutation',
    'public',
    { mediaKey: string; language?: TargetLanguage },
    unknown
  >;
  publishTranscript: FunctionReference<
    'mutation',
    'public',
    {
      mediaKey: string;
      language: TargetLanguage;
      title: string;
      model: string;
      durationSec: number;
      cuesJson: string;
      cueCount: number;
    },
    unknown
  >;
  reportSyncOffset: FunctionReference<
    'mutation',
    'public',
    { mediaKey: string; language?: TargetLanguage; offsetSec: number },
    { updated?: boolean; avgOffsetSec?: number; offsetVoteCount?: number } | null | void
  >;
}

function getKotoMeshApi(): KotoMeshApiModule {
  return (api as unknown as { kotomesh: KotoMeshApiModule }).kotomesh;
}

function roundTimeSec(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

/**
 * Legal hygiene gate for KotoMesh publishing.
 * STRICTLY permits only user/AI-generated STT tracks (`source === 'generated'`)
 * with a non-empty `mediaKey`. Explicitly rejects DRM/platform/third-party tracks
 * (`'netflix'`, `'jimaku'`, `'file'`, `'youtube'`, `'kotomesh'`).
 */
export function isEligibleForKotoMesh(
  mediaKey: string,
  source: SavedSubtitleTrack['source']
): boolean {
  if (typeof mediaKey !== 'string' || mediaKey.trim().length === 0) {
    return false;
  }
  return source === 'generated';
}

/**
 * Serializes subtitle cues into compact `[startSec, endSec, text]` JSON tuples
 * for KotoMesh transport and storage.
 */
export function serializeKotoMeshCues(cues: SubtitleLine[]): {
  cuesJson: string;
  cueCount: number;
} {
  if (!Array.isArray(cues) || cues.length === 0) {
    return { cuesJson: '[]', cueCount: 0 };
  }

  const tuples: CompactCueTuple[] = [];
  for (const cue of cues) {
    if (!cue || cue.isInterim) continue;
    const text = typeof cue.text === 'string' ? cue.text.trim() : '';
    if (!text) continue;

    const rawStart =
      typeof cue.videoTimeSec === 'number' && Number.isFinite(cue.videoTimeSec)
        ? cue.videoTimeSec
        : Number.isFinite(cue.timestampMs)
          ? cue.timestampMs / 1000
          : 0;
    const startSec = roundTimeSec(Math.max(0, rawStart));

    const rawEnd =
      typeof cue.endTimeSec === 'number' && Number.isFinite(cue.endTimeSec) && cue.endTimeSec >= startSec
        ? cue.endTimeSec
        : startSec + DEFAULT_CUE_DURATION_SEC;
    const endSec = roundTimeSec(Math.max(startSec, rawEnd));

    tuples.push([startSec, endSec, text]);
  }

  tuples.sort((a, b) => a[0] - b[0]);

  return {
    cuesJson: JSON.stringify(tuples),
    cueCount: tuples.length,
  };
}

/**
 * Deserializes compact `[startSec, endSec, text]` JSON tuples back into clean
 * `SubtitleLine` items with `source: 'file'` and `videoTimeSec`/`endTimeSec`.
 */
export function deserializeKotoMeshCues(cuesJson: string): SubtitleLine[] {
  if (typeof cuesJson !== 'string' || !cuesJson.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cuesJson);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const lines: SubtitleLine[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item: unknown = parsed[i];
    if (!Array.isArray(item) || item.length < 3) continue;

    const rawStart = Number(item[0]);
    const rawEnd = Number(item[1]);
    const text = typeof item[2] === 'string' ? item[2].trim() : '';
    if (!text || !Number.isFinite(rawStart)) continue;

    const startSec = roundTimeSec(Math.max(0, rawStart));
    const endSec =
      Number.isFinite(rawEnd) && rawEnd >= startSec
        ? roundTimeSec(rawEnd)
        : roundTimeSec(startSec + DEFAULT_CUE_DURATION_SEC);
    const timestampMs = Math.round(startSec * 1000);

    lines.push({
      id: `kotomesh-${lines.length}-${timestampMs}`,
      text,
      timestampMs,
      videoTimeSec: startSec,
      endTimeSec: endSec,
      source: 'file',
    });
  }

  return lines;
}

async function getReadableConvexClient(): Promise<{
  client: ConvexHttpClient;
  authenticated: boolean;
} | null> {
  const authed = await getAuthenticatedConvexHttpClient();
  if (authed) return { client: authed, authenticated: true };
  const convexUrl = getConvexUrl();
  if (!convexUrl) return null;
  return { client: new ConvexHttpClient(convexUrl), authenticated: false };
}

/**
 * Looks up a KotoMesh AI-generated transcript by `(mediaKey, language)`.
 * Checks local IndexedDB cache first, then queries Convex (`api.kotomesh.lookupTranscript`),
 * caching cloud hits locally and firing `api.kotomesh.recordHit` best-effort when authenticated.
 */
export async function lookupKotoMeshTranscript(
  mediaKey: string,
  language: TargetLanguage = 'ja'
): Promise<KotoMeshTranscript | null> {
  const cleanKey = mediaKey.trim();
  if (!cleanKey) return null;

  try {
    const local = await idbGetKotoMeshTranscript(cleanKey, language);
    if (local && local.cues.length > 0) {
      return local;
    }
  } catch {
    // Fall through to cloud lookup
  }

  const conn = await getReadableConvexClient();
  if (!conn) return null;
  const { client, authenticated } = conn;

  try {
    const kotomeshApi = getKotoMeshApi();
    const doc = await client.query(kotomeshApi.lookupTranscript, {
      mediaKey: cleanKey,
      language,
    });
    if (!doc || typeof doc.cuesJson !== 'string') {
      return null;
    }

    const cues = deserializeKotoMeshCues(doc.cuesJson);
    if (cues.length === 0) {
      return null;
    }

    const transcript: KotoMeshTranscript = {
      mediaKey: doc.mediaKey?.trim() || cleanKey,
      language: doc.language ?? language,
      title: doc.title ?? '',
      model: doc.model ?? 'unknown',
      durationSec: Number.isFinite(doc.durationSec) ? Math.max(0, doc.durationSec) : 0,
      cues,
      avgOffsetSec: Number.isFinite(doc.avgOffsetSec) ? doc.avgOffsetSec! : 0,
      offsetVoteCount: Number.isFinite(doc.offsetVoteCount)
        ? Math.max(0, Math.floor(doc.offsetVoteCount!))
        : 0,
      contributorCount: Number.isFinite(doc.contributorCount)
        ? Math.max(1, Math.floor(doc.contributorCount!))
        : 1,
      hitCount: Number.isFinite(doc.hitCount) ? Math.max(0, Math.floor(doc.hitCount!)) : 0,
      updatedAt: Number.isFinite(doc.updatedAt) ? doc.updatedAt : Date.now(),
    };

    await idbPutKotoMeshTranscript(transcript).catch(() => {});

    // Fire-and-forget hit counter increment (auth-gated mutation on Convex)
    if (authenticated) {
      void client
        .mutation(kotomeshApi.recordHit, {
          mediaKey: cleanKey,
          language,
        })
        .catch(() => {});
    }

    return transcript;
  } catch {
    return null;
  }
}

/**
 * Publishes an AI-generated STT transcript to local IndexedDB cache and,
 * when signed in, to Convex Cloud (`api.kotomesh.publishTranscript`).
 */
export async function publishKotoMeshTranscript(params: {
  mediaKey: string;
  language?: TargetLanguage;
  title: string;
  model: string;
  durationSec: number;
  cues: SubtitleLine[];
}): Promise<{ published: boolean; cachedLocally: boolean }> {
  const cleanKey = params.mediaKey.trim();
  const language: TargetLanguage = params.language ?? 'ja';
  if (!cleanKey || !Array.isArray(params.cues) || params.cues.length === 0) {
    return { published: false, cachedLocally: false };
  }

  const { cuesJson, cueCount } = serializeKotoMeshCues(params.cues);
  if (cueCount === 0) {
    return { published: false, cachedLocally: false };
  }

  const normalizedCues = deserializeKotoMeshCues(cuesJson);
  const title = params.title.trim();
  const model = params.model.trim() || 'unknown';
  const durationSec = Number.isFinite(params.durationSec) ? Math.max(0, params.durationSec) : 0;

  let cachedLocally = false;
  try {
    const existing = await idbGetKotoMeshTranscript(cleanKey, language).catch(() => null);
    await idbPutKotoMeshTranscript({
      mediaKey: cleanKey,
      language,
      title,
      model,
      durationSec,
      cues: normalizedCues,
      avgOffsetSec: existing?.avgOffsetSec ?? 0,
      offsetVoteCount: existing?.offsetVoteCount ?? 0,
      contributorCount: existing?.contributorCount ?? 1,
      hitCount: existing?.hitCount ?? 0,
      updatedAt: Date.now(),
    });
    cachedLocally = true;
  } catch {
    cachedLocally = false;
  }

  if (cuesJson.length > MAX_CUES_JSON_CHARS || cueCount < MIN_CLOUD_CUES_TO_PUBLISH || !title) {
    return { published: false, cachedLocally };
  }

  try {
    const auth = await getStoredConvexAuth();
    if (!auth?.sessionToken) {
      return { published: false, cachedLocally };
    }

    const client = await getAuthenticatedConvexHttpClient();
    if (!client) {
      return { published: false, cachedLocally };
    }

    const kotomeshApi = getKotoMeshApi();
    await client.mutation(kotomeshApi.publishTranscript, {
      mediaKey: cleanKey,
      language,
      title,
      model,
      durationSec,
      cuesJson,
      cueCount,
    });
    return { published: true, cachedLocally };
  } catch {
    return { published: false, cachedLocally };
  }
}

/**
 * Reports a user/acoustic sync timing offset for a KotoMesh transcript.
 * Updates the local IDB cache's `avgOffsetSec` when present and, if signed in,
 * submits the vote to Convex Cloud (`api.kotomesh.reportSyncOffset`).
 */
export async function reportKotoMeshOffset(
  mediaKey: string,
  offsetSec: number,
  language: TargetLanguage = 'ja'
): Promise<boolean> {
  const cleanKey = mediaKey.trim();
  if (!cleanKey || !Number.isFinite(offsetSec)) {
    return false;
  }

  const clampedOffset = roundTimeSec(Math.max(-MAX_OFFSET_SEC, Math.min(MAX_OFFSET_SEC, offsetSec)));

  let updatedLocal = false;
  try {
    const existing = await idbGetKotoMeshTranscript(cleanKey, language);
    if (existing) {
      const prevVotes = Math.max(0, existing.offsetVoteCount || 0);
      const nextVotes = prevVotes + 1;
      const nextAvg =
        prevVotes > 0
          ? roundTimeSec((existing.avgOffsetSec * prevVotes + clampedOffset) / nextVotes)
          : clampedOffset;
      await idbPutKotoMeshTranscript({
        ...existing,
        avgOffsetSec: nextAvg,
        offsetVoteCount: nextVotes,
        updatedAt: Date.now(),
      });
      updatedLocal = true;
    }
  } catch {
    updatedLocal = false;
  }

  let reportedCloud = false;
  try {
    const auth = await getStoredConvexAuth();
    if (auth?.sessionToken) {
      const client = await getAuthenticatedConvexHttpClient();
      if (client) {
        const kotomeshApi = getKotoMeshApi();
        const res = await client.mutation(kotomeshApi.reportSyncOffset, {
          mediaKey: cleanKey,
          language,
          offsetSec: clampedOffset,
        });
        reportedCloud = Boolean(res?.updated ?? true);

        if (
          res &&
          res.updated !== false &&
          typeof res.avgOffsetSec === 'number' &&
          Number.isFinite(res.avgOffsetSec)
        ) {
          const latest = await idbGetKotoMeshTranscript(cleanKey, language).catch(() => null);
          if (latest) {
            await idbPutKotoMeshTranscript({
              ...latest,
              avgOffsetSec: res.avgOffsetSec,
              offsetVoteCount:
                typeof res.offsetVoteCount === 'number' && Number.isFinite(res.offsetVoteCount)
                  ? res.offsetVoteCount
                  : latest.offsetVoteCount,
              updatedAt: Date.now(),
            }).catch(() => {});
          }
        }
      }
    }
  } catch {
    reportedCloud = false;
  }

  return reportedCloud || updatedLocal;
}
