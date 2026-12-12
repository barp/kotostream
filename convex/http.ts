import { httpRouter } from 'convex/server';
import { internal } from './_generated/api';
import { httpAction } from './_generated/server';
import { authComponent, createAuth } from './auth';
import type { PlanId, SubscriptionStatus } from './lib/plans';
import { buildRssFeedXml } from './podcasts';

const http = httpRouter();

// Mount Better Auth routes (/api/auth/*) with CORS enabled for web + Chrome extension origins
authComponent.registerRoutes(http, createAuth, { cors: true });

async function verifyHmacSha256(payload: string, signatureHex: string, secret: string): Promise<boolean> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const cleanProvided = signatureHex.replace(/^sha256=/i, '').trim().toLowerCase();
  if (cleanProvided.length !== expectedHex.length) return false;

  // Constant-time comparison
  let diff = 0;
  for (let i = 0; i < expectedHex.length; i++) {
    diff |= expectedHex.charCodeAt(i) ^ cleanProvided.charCodeAt(i);
  }
  return diff === 0;
}

http.route({
  path: '/health',
  method: 'GET',
  handler: httpAction(async () => {
    return new Response(JSON.stringify({ ok: true, service: 'kotostream-convex' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }),
});

/**
 * Billing webhook endpoint for syncing subscription state (Stripe / Polar / Lemon Squeezy).
 * Expects header `x-webhook-signature` = HMAC-SHA256 hex digest of raw request body using `BILLING_WEBHOOK_SECRET`.
 */
http.route({
  path: '/webhooks/billing',
  method: 'POST',
  handler: httpAction(async (ctx, request) => {
    const secret = process.env.BILLING_WEBHOOK_SECRET?.trim();
    if (!secret) {
      return new Response(JSON.stringify({ error: 'BILLING_WEBHOOK_SECRET not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const rawBody = await request.text();
    const signature = request.headers.get('x-webhook-signature') ?? '';
    const valid = await verifyHmacSha256(rawBody, signature, secret);
    if (!valid) {
      return new Response(JSON.stringify({ error: 'Invalid webhook signature' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    let payload: {
      tokenIdentifier?: string;
      billingCustomerId?: string;
      billingSubscriptionId?: string;
      plan?: PlanId;
      subscriptionStatus?: SubscriptionStatus;
      currentPeriodEnd?: number;
    };

    try {
      payload = JSON.parse(rawBody) as typeof payload;
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const allowedPlans: PlanId[] = ['free', 'pro', 'unlimited'];
    const allowedStatuses: SubscriptionStatus[] = ['none', 'active', 'trialing', 'past_due', 'canceled'];
    if (
      !payload.plan ||
      !allowedPlans.includes(payload.plan) ||
      !payload.subscriptionStatus ||
      !allowedStatuses.includes(payload.subscriptionStatus)
    ) {
      return new Response(JSON.stringify({ error: 'Invalid plan or subscriptionStatus' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const result = await ctx.runMutation(internal.internal.syncSubscriptionFromWebhook, {
      tokenIdentifier: payload.tokenIdentifier,
      billingCustomerId: payload.billingCustomerId,
      billingSubscriptionId: payload.billingSubscriptionId,
      plan: payload.plan,
      subscriptionStatus: payload.subscriptionStatus,
      currentPeriodEnd: payload.currentPeriodEnd,
    });

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }),
});

/**
 * Private token-gated KotoCast / KotoFM podcast RSS feed endpoint.
 * Accepts `/rss/<token>.xml` or `/rss/<token>`.
 */
http.route({
  pathPrefix: '/rss/',
  method: 'GET',
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const rawSuffix = url.pathname.startsWith('/rss/') ? url.pathname.slice('/rss/'.length) : '';
    const token = rawSuffix.replace(/\.xml$/i, '').trim();

    if (!token || !/^[a-zA-Z0-9_-]{8,128}$/.test(token)) {
      return new Response('Feed not found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const feed = await ctx.runQuery(internal.podcasts.getFeedByTokenInternal, { token });
    if (!feed) {
      return new Response('Feed not found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const xml = buildRssFeedXml({
      feedTitle: `${feed.userName} — KotoFM`,
      feedDescription: 'Private Japanese immersion condensed audio & Anki audio booster podcast feed from KotoStream.',
      feedUrl: url.toString(),
      episodes: feed.episodes,
    });

    return new Response(xml, {
      status: 200,
      headers: {
        'Content-Type': 'application/rss+xml; charset=utf-8',
        'Cache-Control': 'private, max-age=60',
      },
    });
  }),
});

export default http;
