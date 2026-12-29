import { ConvexHttpClient } from 'convex/browser';
import { api } from '../../convex/_generated/api';
import { kvGet, kvRemove, kvSet } from './kv-store';

const CONVEX_AUTH_STORAGE_KEY = 'kotostream_convex_auth';

export interface StoredConvexAuth {
  sessionToken: string;
  jwt?: string;
  jwtExpiresAt?: number;
  email?: string;
  name?: string;
}

export type SignUpResult =
  | { status: 'signed_in'; auth: StoredConvexAuth }
  | { status: 'verification_required'; email: string };

export class ConvexAuthError extends Error {
  public readonly code?: string;
  public readonly status?: number;

  constructor(message: string, opts?: { code?: string; status?: number }) {
    super(message);
    this.name = 'ConvexAuthError';
    this.code = opts?.code;
    this.status = opts?.status;
  }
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

export async function getStoredConvexAuth(): Promise<StoredConvexAuth | null> {
  const data = await kvGet<StoredConvexAuth | null>(CONVEX_AUTH_STORAGE_KEY, null);
  if (!data?.sessionToken) return null;
  return data;
}

export async function setStoredConvexAuth(auth: StoredConvexAuth | null): Promise<void> {
  if (!auth) {
    await kvRemove(CONVEX_AUTH_STORAGE_KEY);
  } else {
    await kvSet({ [CONVEX_AUTH_STORAGE_KEY]: auth });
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
 * Routes Better Auth HTTP calls through Tauri's native Rust `http_fetch` when running
 * inside the desktop client (bypassing WebKitGTK CORS / `set-auth-token` header
 * stripping and untrusted browser Origin checks), falling back to standard `fetch()`.
 */
async function authFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Response> {
  const tauriInvoke = (
    typeof window !== 'undefined'
      ? (window as unknown as {
          __TAURI__?: {
            core?: {
              invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
            };
          };
        }).__TAURI__?.core?.invoke
      : undefined
  );

  if (typeof tauriInvoke === 'function') {
    const res = await tauriInvoke<{
      status: number;
      ok: boolean;
      headers?: Record<string, string>;
      body: string;
    }>('http_fetch', {
      request: {
        url,
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
      },
    });
    const responseHeaders = new Headers();
    if (res.headers) {
      for (const [k, v] of Object.entries(res.headers)) {
        try {
          responseHeaders.set(k, v);
        } catch {
          // Ignore invalid header names if any
        }
      }
    }
    return new Response(res.body, {
      status: res.status,
      headers: responseHeaders,
    });
  }

  return fetch(url, init);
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

  const res = await authFetch(`${siteUrl}/api/auth/convex/token`, {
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

interface AuthJsonResponse {
  token?: string | null;
  code?: string;
  message?: string;
  error?: string;
  success?: boolean;
  status?: boolean;
  user?: { email?: string; name?: string; emailVerified?: boolean };
}

function formatAuthErrorMessage(code: string | undefined, rawMessage: string | undefined, status: number): string {
  switch (code) {
    case 'EMAIL_NOT_VERIFIED':
      return 'Please verify your email address before signing in. A fresh 6-digit code has been sent to your inbox.';
    case 'INVALID_OTP':
      return 'Invalid verification code. Please check the 6-digit code and try again.';
    case 'OTP_EXPIRED':
      return 'That code has expired. Request a new code and try again.';
    case 'TOO_MANY_ATTEMPTS':
      return 'Too many incorrect attempts. Please request a new verification code.';
    case 'PASSWORD_TOO_SHORT':
      return 'Password must be at least 8 characters long.';
    case 'PASSWORD_TOO_LONG':
      return 'Password is too long.';
    case 'INVALID_EMAIL':
      return 'Please enter a valid email address.';
    default:
      return rawMessage || `Authentication failed (${status})`;
  }
}

function requireConvexSiteUrl(): string {
  const siteUrl = getConvexSiteUrl();
  if (!siteUrl) {
    throw new ConvexAuthError('Convex is not configured. Run `npm run convex:dev` and rebuild the extension.');
  }
  return siteUrl;
}

async function parseAuthResponse(res: Response): Promise<AuthJsonResponse> {
  const body = (await res.json().catch(() => ({}))) as AuthJsonResponse;
  if (!res.ok) {
    const code = typeof body.code === 'string' ? body.code : undefined;
    const message = formatAuthErrorMessage(code, body.message || body.error, res.status);
    throw new ConvexAuthError(message, { code, status: res.status });
  }
  return body;
}

async function finalizeSession(
  sessionToken: string,
  user: { email?: string; name?: string } | undefined,
  fallbackEmail: string
): Promise<StoredConvexAuth> {
  const { jwt, expiresAt } = await fetchConvexJwt(sessionToken);
  const auth: StoredConvexAuth = {
    sessionToken,
    jwt,
    jwtExpiresAt: expiresAt,
    email: user?.email ?? fallbackEmail,
    name: user?.name,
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

async function completeAuthFromResponse(res: Response, fallbackEmail: string): Promise<StoredConvexAuth> {
  const body = await parseAuthResponse(res);
  const sessionToken = res.headers.get('set-auth-token')?.trim() || body.token?.trim();
  if (!sessionToken) {
    throw new ConvexAuthError('Sign-in succeeded but no session token was returned by Better Auth.');
  }
  return finalizeSession(sessionToken, body.user, fallbackEmail);
}

export async function signInWithEmail(email: string, password: string): Promise<StoredConvexAuth> {
  const siteUrl = requireConvexSiteUrl();
  const trimmedEmail = email.trim();

  const res = await authFetch(`${siteUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: trimmedEmail, password }),
  });

  return completeAuthFromResponse(res, trimmedEmail);
}

export async function signUpWithEmail(name: string, email: string, password: string): Promise<SignUpResult> {
  const siteUrl = requireConvexSiteUrl();
  const trimmedEmail = email.trim();

  const res = await authFetch(`${siteUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: name.trim() || trimmedEmail.split('@')[0] || 'KotoStream User',
      email: trimmedEmail,
      password,
    }),
  });

  const body = await parseAuthResponse(res);
  const sessionToken = res.headers.get('set-auth-token')?.trim() || body.token?.trim();
  if (sessionToken) {
    const auth = await finalizeSession(sessionToken, body.user, trimmedEmail);
    return { status: 'signed_in', auth };
  }

  return {
    status: 'verification_required',
    email: body.user?.email ?? trimmedEmail,
  };
}

export async function sendEmailVerificationOtp(email: string): Promise<void> {
  const siteUrl = requireConvexSiteUrl();
  const res = await authFetch(`${siteUrl}/api/auth/email-otp/send-verification-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim(),
      type: 'email-verification',
    }),
  });
  await parseAuthResponse(res);
}

export async function verifyEmailWithOtp(email: string, otp: string): Promise<StoredConvexAuth | null> {
  const siteUrl = requireConvexSiteUrl();
  const trimmedEmail = email.trim();
  const res = await authFetch(`${siteUrl}/api/auth/email-otp/verify-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: trimmedEmail,
      otp: otp.trim(),
    }),
  });

  const body = await parseAuthResponse(res);
  const sessionToken = res.headers.get('set-auth-token')?.trim() || body.token?.trim();
  if (!sessionToken) {
    return null;
  }
  return finalizeSession(sessionToken, body.user, trimmedEmail);
}

export async function requestPasswordResetOtp(email: string): Promise<void> {
  const siteUrl = requireConvexSiteUrl();
  const res = await authFetch(`${siteUrl}/api/auth/email-otp/request-password-reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim(),
    }),
  });
  await parseAuthResponse(res);
}

export async function resetPasswordWithOtp(
  email: string,
  otp: string,
  newPassword: string
): Promise<void> {
  const siteUrl = requireConvexSiteUrl();
  const res = await authFetch(`${siteUrl}/api/auth/email-otp/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim(),
      otp: otp.trim(),
      password: newPassword,
    }),
  });
  await parseAuthResponse(res);
}

export async function signOutConvex(): Promise<void> {
  const stored = await getStoredConvexAuth();
  const siteUrl = getConvexSiteUrl();
  if (stored?.sessionToken && siteUrl) {
    await authFetch(`${siteUrl}/api/auth/sign-out`, {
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
