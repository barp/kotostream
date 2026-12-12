import { ConvexError, v } from 'convex/values';
import type { Id } from './_generated/dataModel';
import { internalQuery, mutation, type MutationCtx, type QueryCtx } from './_generated/server';
import { podcastEpisodeKindValidator } from './schema';

const MAX_EPISODES_PER_USER = 50;
const FEED_EPISODES_LIMIT = 30;
const MAX_TITLE_CHARS = 200;
const MAX_SHOW_TITLE_CHARS = 200;
const MAX_MIME_TYPE_CHARS = 100;
const MAX_DURATION_SEC = 86_400; // 24 hours sanity cap

export interface RssEpisodeInput {
  id: string;
  kind: 'condensed' | 'anki_booster';
  title: string;
  showTitle: string;
  durationSec: number;
  lineCount: number;
  audioUrl: string;
  mimeType: string;
  bytes: number;
  createdAt: number;
}

export interface BuildRssFeedParams {
  feedTitle: string;
  feedDescription: string;
  feedUrl: string;
  episodes: RssEpisodeInput[];
}

const INVALID_XML_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export function escapeXml(raw: string): string {
  return raw
    .replace(INVALID_XML_CONTROL_CHARS_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatItunesDuration(durationSec: number): string {
  const totalSec = Number.isFinite(durationSec) ? Math.max(0, Math.round(durationSec)) : 0;
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Pure helper generating a valid RSS 2.0 + iTunes podcast XML feed with proper escaping
 * and `<enclosure>` elements for each episode.
 */
export function buildRssFeedXml(params: BuildRssFeedParams): string {
  const safeFeedTitle = escapeXml(params.feedTitle.trim() || 'KotoFM');
  const safeFeedDescription = escapeXml(
    params.feedDescription.trim() || 'Private Japanese immersion audio feed from KotoStream.'
  );
  const safeFeedUrl = escapeXml(params.feedUrl.trim());

  const itemsXml = params.episodes
    .map((ep) => {
      const kindLabel = ep.kind === 'anki_booster' ? 'Anki Audio Booster' : 'Condensed Episode';
      const safeTitle = escapeXml(ep.title.trim() || 'Untitled Episode');
      const safeShow = escapeXml(ep.showTitle.trim() || 'KotoStream');
      const safeGuid = escapeXml(`kotostream-episode-${ep.id}`);
      const safeAudioUrl = escapeXml(ep.audioUrl);
      const safeMime = escapeXml(ep.mimeType.trim() || 'audio/mpeg');
      const safeBytes = Number.isFinite(ep.bytes) ? Math.max(0, Math.round(ep.bytes)) : 0;
      const safeLines = Number.isFinite(ep.lineCount) ? Math.max(0, Math.floor(ep.lineCount)) : 0;
      const durationStr = formatItunesDuration(ep.durationSec);
      const pubDate = new Date(Number.isFinite(ep.createdAt) ? ep.createdAt : 0).toUTCString();
      const summary = `${ep.showTitle.trim() || 'KotoStream'} — ${kindLabel} (${safeLines} lines, ${durationStr})`;
      const safeSummary = escapeXml(summary);

      return [
        '    <item>',
        `      <title>${safeTitle}</title>`,
        `      <guid isPermaLink="false">${safeGuid}</guid>`,
        `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
        `      <description>${safeSummary}</description>`,
        `      <enclosure url="${safeAudioUrl}" length="${safeBytes}" type="${safeMime}" />`,
        `      <itunes:duration>${durationStr}</itunes:duration>`,
        `      <itunes:subtitle>${safeShow}</itunes:subtitle>`,
        `      <itunes:summary>${safeSummary}</itunes:summary>`,
        '      <itunes:explicit>false</itunes:explicit>',
        '    </item>',
      ].join('\n');
    })
    .join('\n');

  const channelLines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${safeFeedTitle}</title>`,
    `    <link>${safeFeedUrl}</link>`,
    `    <description>${safeFeedDescription}</description>`,
    '    <language>ja</language>',
    `    <atom:link href="${safeFeedUrl}" rel="self" type="application/rss+xml" />`,
    '    <itunes:author>KotoStream</itunes:author>',
    `    <itunes:summary>${safeFeedDescription}</itunes:summary>`,
    '    <itunes:explicit>false</itunes:explicit>',
    '    <itunes:block>yes</itunes:block>',
  ];

  if (itemsXml) {
    channelLines.push(itemsXml);
  }

  channelLines.push('  </channel>', '</rss>');
  return channelLines.join('\n');
}

function generateSecretHexToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function buildRssUrl(token: string): string {
  const siteUrl = (process.env.CONVEX_SITE_URL ?? '').trim().replace(/\/+$/, '');
  return siteUrl ? `${siteUrl}/rss/${token}.xml` : `/rss/${token}.xml`;
}

async function requireUser(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
  }

  const user = await ctx.db
    .query('users')
    .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
    .unique();

  if (!user) {
    throw new ConvexError({ code: 'ACCOUNT_NOT_INITIALIZED', message: 'Call account:ensureAccount first.' });
  }

  return user;
}

async function listUserEpisodesWithUrls(ctx: QueryCtx | MutationCtx, userId: Id<'users'>, limit: number) {
  const docs = await ctx.db
    .query('podcastEpisodes')
    .withIndex('by_user_created', (q) => q.eq('userId', userId))
    .order('desc')
    .take(limit);

  return Promise.all(
    docs.map(async (doc) => {
      const audioUrl = (await ctx.storage.getUrl(doc.audioStorageId)) ?? undefined;
      return {
        id: String(doc._id),
        kind: doc.kind,
        title: doc.title,
        showTitle: doc.showTitle,
        durationSec: doc.durationSec,
        lineCount: doc.lineCount,
        bytes: doc.bytes,
        mimeType: doc.mimeType,
        ...(audioUrl ? { audioUrl } : {}),
        createdAt: doc.createdAt,
      };
    })
  );
}

/**
 * Ensures the signed-in user has a private 32-byte hex podcast feed token and returns
 * their RSS feed URL along with the latest 30 episodes and signed audio URLs.
 */
export const ensureFeed = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);

    let tokenDoc = await ctx.db
      .query('podcastFeedTokens')
      .withIndex('by_user', (q) => q.eq('userId', user._id))
      .unique();

    if (!tokenDoc) {
      const now = Date.now();
      const token = generateSecretHexToken();
      const id = await ctx.db.insert('podcastFeedTokens', {
        userId: user._id,
        token,
        createdAt: now,
        rotatedAt: now,
      });
      tokenDoc = await ctx.db.get(id);
    }

    if (!tokenDoc) {
      throw new ConvexError({ code: 'FEED_INIT_FAILED', message: 'Failed to initialize podcast feed token.' });
    }

    const episodes = await listUserEpisodesWithUrls(ctx, user._id, FEED_EPISODES_LIMIT);

    return {
      token: tokenDoc.token,
      rssUrl: buildRssUrl(tokenDoc.token),
      episodes,
    };
  },
});

/**
 * Generates a fresh 32-byte secret feed token for the signed-in user,
 * immediately invalidating the previous private RSS URL.
 */
export const rotateFeedToken = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    const now = Date.now();
    const nextToken = generateSecretHexToken();

    const existing = await ctx.db
      .query('podcastFeedTokens')
      .withIndex('by_user', (q) => q.eq('userId', user._id))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        token: nextToken,
        rotatedAt: now,
      });
    } else {
      await ctx.db.insert('podcastFeedTokens', {
        userId: user._id,
        token: nextToken,
        createdAt: now,
        rotatedAt: now,
      });
    }

    const episodes = await listUserEpisodesWithUrls(ctx, user._id, FEED_EPISODES_LIMIT);

    return {
      token: nextToken,
      rssUrl: buildRssUrl(nextToken),
      rotatedAt: now,
      episodes,
    };
  },
});

/**
 * Generates a short-lived Convex File Storage upload URL for podcast episode audio.
 */
export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requireUser(ctx);
    return ctx.storage.generateUploadUrl();
  },
});

/**
 * Publishes a new condensed or Anki booster audio episode to the user's private feed.
 * Prunes the oldest episodes beyond 50 per user along with their `_storage` blobs.
 */
export const createEpisode = mutation({
  args: {
    kind: podcastEpisodeKindValidator,
    title: v.string(),
    showTitle: v.string(),
    durationSec: v.number(),
    lineCount: v.number(),
    audioStorageId: v.id('_storage'),
    mimeType: v.string(),
    bytes: v.number(),
    createdAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);

    const title = args.title.trim().slice(0, MAX_TITLE_CHARS);
    if (!title) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Episode title cannot be empty.' });
    }

    const showTitle = args.showTitle.trim().slice(0, MAX_SHOW_TITLE_CHARS) || 'KotoStream';
    const mimeType = args.mimeType.trim().slice(0, MAX_MIME_TYPE_CHARS);
    if (!mimeType || !/^audio\/[a-z0-9.+-]+(?:\s*;.*)?$/i.test(mimeType)) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Invalid audio MIME type.' });
    }

    if (!Number.isFinite(args.durationSec) || args.durationSec < 0 || args.durationSec > MAX_DURATION_SEC) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Invalid episode duration.' });
    }
    if (!Number.isFinite(args.lineCount) || args.lineCount < 0) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Invalid episode line count.' });
    }
    if (!Number.isFinite(args.bytes) || args.bytes <= 0) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Invalid episode byte size.' });
    }

    const durationSec = Math.round(args.durationSec);
    const lineCount = Math.floor(args.lineCount);
    const bytes = Math.round(args.bytes);
    const createdAt = args.createdAt ?? Date.now();

    const id = await ctx.db.insert('podcastEpisodes', {
      userId: user._id,
      kind: args.kind,
      title,
      showTitle,
      durationSec,
      lineCount,
      audioStorageId: args.audioStorageId,
      mimeType,
      bytes,
      createdAt,
    });

    // Prune oldest episodes beyond MAX_EPISODES_PER_USER (50) including their storage blobs
    const recent = await ctx.db
      .query('podcastEpisodes')
      .withIndex('by_user_created', (q) => q.eq('userId', user._id))
      .order('desc')
      .take(MAX_EPISODES_PER_USER + 50);

    if (recent.length > MAX_EPISODES_PER_USER) {
      const overflow = recent.slice(MAX_EPISODES_PER_USER);
      for (const oldDoc of overflow) {
        await ctx.storage.delete(oldDoc.audioStorageId);
        await ctx.db.delete(oldDoc._id);
      }
    }

    const audioUrl = (await ctx.storage.getUrl(args.audioStorageId)) ?? undefined;

    return {
      id: String(id),
      kind: args.kind,
      title,
      showTitle,
      durationSec,
      lineCount,
      bytes,
      mimeType,
      ...(audioUrl ? { audioUrl } : {}),
      createdAt,
    };
  },
});

/**
 * Deletes a podcast episode owned by the signed-in user along with its `_storage` audio blob.
 */
export const deleteEpisode = mutation({
  args: {
    id: v.id('podcastEpisodes'),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const existing = await ctx.db.get(args.id);
    if (!existing || existing.userId !== user._id) {
      return { deleted: false };
    }

    await ctx.storage.delete(existing.audioStorageId);
    await ctx.db.delete(args.id);
    return { deleted: true };
  },
});

/**
 * Internal query invoked by the HTTP `/rss/<token>.xml` endpoint to fetch a user's
 * latest 30 podcast episodes with signed `_storage` URLs.
 */
export const getFeedByTokenInternal = internalQuery({
  args: {
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const token = args.token.trim();
    if (!token) return null;

    const tokenDoc = await ctx.db
      .query('podcastFeedTokens')
      .withIndex('by_token', (q) => q.eq('token', token))
      .unique();
    if (!tokenDoc) return null;

    const user = await ctx.db.get(tokenDoc.userId);
    const userName = user?.name?.trim() || user?.email?.split('@')[0]?.trim() || 'KotoStream';

    const docs = await ctx.db
      .query('podcastEpisodes')
      .withIndex('by_user_created', (q) => q.eq('userId', tokenDoc.userId))
      .order('desc')
      .take(FEED_EPISODES_LIMIT);

    const resolved = await Promise.all(
      docs.map(async (doc) => {
        const audioUrl = await ctx.storage.getUrl(doc.audioStorageId);
        if (!audioUrl) return null;
        return {
          id: String(doc._id),
          kind: doc.kind,
          title: doc.title,
          showTitle: doc.showTitle,
          durationSec: doc.durationSec,
          lineCount: doc.lineCount,
          audioUrl,
          mimeType: doc.mimeType,
          bytes: doc.bytes,
          createdAt: doc.createdAt,
        } satisfies RssEpisodeInput;
      })
    );

    const episodes = resolved.filter((ep): ep is RssEpisodeInput => ep !== null);

    return {
      userName,
      episodes,
    };
  },
});
