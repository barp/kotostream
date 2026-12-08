import { ConvexHttpClient } from 'convex/browser';
import { api } from '../../convex/_generated/api';

const CONVEX_AUTH_STORAGE_KEY = 'kotostream_convex_auth';

export interface StoredConvexAuth {
  sessionToken: string;
  jwt?: string;
  jwtExpiresAt?: number;
  email?: string;
  name?: string;
}

export function getConvexUrl(): string {
  return (import.meta.env?.VITE_CONVEX_URL ?? '').trim();
}

export function getConvexSiteUrl(): string {
  const explicit = (import.meta.env?.VITE_CONVEX_SITE_URL ?? '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const cloudUrl = getConvexUrl();
  if (cloudUrl.includes('.convex.cloud')) {
    return cloudUrl.replace('.convex.cloud', '.convex.site').replace(/\/+$/, '');
  }
  return '';
}

export function isConvexConfigured(): boolean {
  return Boolean(getConvexUrl() && getConvexSiteUrl());
}

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id) && Boolean(chrome.storage?.local);
}

export async function getStoredConvexAuth(): Promise<StoredConvexAuth | null> {
  if (!hasChromeStorage()) return null;
  try {
    const res = await chrome.storage.local.get(CONVEX_AUTH_STORAGE_KEY);
    const data = res[CONVEX_AUTH_STORAGE_KEY] as StoredConvexAuth | undefined;
    if (!data?.sessionToken) return null;
    return data;
  } catch {
    return null;
  }
}

export async function setStoredConvexAuth(auth: StoredConvexAuth | null): Promise<void> {
  if (!hasChromeStorage()) return;
  try {
    if (!auth) {
      await chrome.storage.local.remove(CONVEX_AUTH_STORAGE_KEY);
    } else {
      await chrome.storage.local.set({ [CONVEX_AUTH_STORAGE_KEY]: auth });
    }
  } catch {
    // Ignore extension context invalidation
  }
}

function decodeJwtExpMs(jwt: string): number | undefined {
  try {
    const parts = jwt.split('.');
    if (parts.length < 2) return undefined;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(base64)) as { exp?: number };
    return typeof json.exp === 'number' ? json.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches a fresh Convex JWT from Better Auth's `/api/auth/convex/token` endpoint
 * using the stored Better Auth Bearer session token.
 */
async function fetchConvexJwt(sessionToken: string): Promise<{ jwt: string; expiresAt?: number }> {
  const siteUrl = getConvexSiteUrl();
  if (!siteUrl) {
    throw new Error('VITE_CONVEX_SITE_URL is not configured.');
  }

  const res = await fetch(`${siteUrl}/api/auth/convex/token`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${sessionToken}`,
    },
  });

  if (res.status === 401 || res.status === 403) {
    await setStoredConvexAuth(null);
    throw new Error('Session expired. Please sign in again.');
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Failed to fetch Convex auth token (${res.status}): ${errText.slice(0, 160)}`);
  }

  const data = (await res.json()) as { token?: string };
  if (!data.token) {
    throw new Error('Auth server did not return a Convex JWT.');
  }

  return {
    jwt: data.token,
    expiresAt: decodeJwtExpMs(data.token),
  };
}

/**
 * Returns a valid Convex JWT for the signed-in user (refreshing automatically when near expiry),
 * or `null` if the user is not signed in.
 */
export async function getValidConvexJwt(forceRefresh = false): Promise<string | null> {
  if (!isConvexConfigured()) return null;
  const stored = await getStoredConvexAuth();
  if (!stored?.sessionToken) return null;

  const now = Date.now();
  if (!forceRefresh && stored.jwt && stored.jwtExpiresAt && stored.jwtExpiresAt - now > 60_000) {
    return stored.jwt;
  }

  try {
    const { jwt, expiresAt } = await fetchConvexJwt(stored.sessionToken);
    await setStoredConvexAuth({
      ...stored,
      jwt,
      jwtExpiresAt: expiresAt,
    });
    return jwt;
  } catch {
    return null;
  }
}

/**
 * Returns an authenticated `ConvexHttpClient` for background service worker actions,
 * or `null` if Convex is not configured or the user is signed out.
 */
export async function getAuthenticatedConvexHttpClient(): Promise<ConvexHttpClient | null> {
  const convexUrl = getConvexUrl();
  if (!convexUrl) return null;
  const jwt = await getValidConvexJwt();
  if (!jwt) return null;

  const client = new ConvexHttpClient(convexUrl);
  client.setAuth(jwt);
  return client;
}

async function completeAuthFromResponse(res: Response, fallbackEmail: string): Promise<StoredConvexAuth> {
  const body = (await res.json().catch(() => ({}))) as {
    token?: string;
    message?: string;
    error?: string;
    user?: { email?: string; name?: string };
  };

  if (!res.ok) {
    throw new Error(body.message || body.error || `Authentication failed (${res.status})`);
  }

  const sessionToken = res.headers.get('set-auth-token')?.trim() || body.token?.trim();
  if (!sessionToken) {
    throw new Error('Sign-in succeeded but no session token was returned by Better Auth.');
  }

  const { jwt, expiresAt } = await fetchConvexJwt(sessionToken);
  const auth: StoredConvexAuth = {
    sessionToken,
    jwt,
    jwtExpiresAt: expiresAt,
    email: body.user?.email ?? fallbackEmail,
    name: body.user?.name,
  };
  await setStoredConvexAuth(auth);

  // Initialize user row in Convex
  const convexUrl = getConvexUrl();
  if (convexUrl) {
    const client = new ConvexHttpClient(convexUrl);
    client.setAuth(jwt);
    await client.mutation(api.account.ensureAccount, {});
  }

  return auth;
}

export async function signInWithEmail(email: string, password: string): Promise<StoredConvexAuth> {
  const siteUrl = getConvexSiteUrl();
  if (!siteUrl) {
    throw new Error('Convex is not configured. Run `npm run convex:dev` and rebuild the extension.');
  }

  const res = await fetch(`${siteUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim(), password }),
  });

  return completeAuthFromResponse(res, email.trim());
}

export async function signUpWithEmail(name: string, email: string, password: string): Promise<StoredConvexAuth> {
  const siteUrl = getConvexSiteUrl();
  if (!siteUrl) {
    throw new Error('Convex is not configured. Run `npm run convex:dev` and rebuild the extension.');
  }

  const res = await fetch(`${siteUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: name.trim() || email.trim().split('@')[0] || 'KotoStream User',
      email: email.trim(),
      password,
    }),
  });

  return completeAuthFromResponse(res, email.trim());
}

export async function signOutConvex(): Promise<void> {
  const stored = await getStoredConvexAuth();
  const siteUrl = getConvexSiteUrl();
  if (stored?.sessionToken && siteUrl) {
    await fetch(`${siteUrl}/api/auth/sign-out`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stored.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    }).catch(() => {});
  }
  await setStoredConvexAuth(null);
}
