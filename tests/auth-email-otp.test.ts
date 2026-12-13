import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOtpEmail, sendResendEmail } from '../convex/lib/email';
import {
  ConvexAuthError,
  requestPasswordResetOtp,
  resetPasswordWithOtp,
  sendEmailVerificationOtp,
  signInWithEmail,
  signUpWithEmail,
  verifyEmailWithOtp,
} from '../src/core/convex-auth';

describe('Convex OTP email builder and Resend delivery', () => {
  it('builds verification and password-reset emails with code and expiry', () => {
    const verify = buildOtpEmail({ otp: '482913', type: 'email-verification', expiresInMinutes: 10 });
    expect(verify.subject).toBe('Verify your KotoStream email');
    expect(verify.text).toContain('482913');
    expect(verify.text).toContain('10 minutes');
    expect(verify.html).toContain('482913');

    const reset = buildOtpEmail({ otp: '905174', type: 'forget-password', expiresInMinutes: 10 });
    expect(reset.subject).toBe('Reset your KotoStream password');
    expect(reset.text).toContain('905174');
    expect(reset.text).toContain('password will not change');
    expect(reset.html).toContain('905174');
  });

  it('escapes HTML characters in dynamic fields', () => {
    const built = buildOtpEmail({
      otp: '123456',
      type: 'email-verification',
      appName: '<Koto&"Stream">',
    });
    expect(built.html).toContain('&lt;Koto&amp;&quot;Stream&quot;&gt;');
    expect(built.html).not.toContain('<Koto&"Stream">');
  });

  it('throws clear errors when Resend env vars are missing', async () => {
    await expect(
      sendResendEmail({
        apiKey: '  ',
        from: 'KotoStream <no-reply@example.com>',
        to: 'user@example.com',
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      })
    ).rejects.toThrow('RESEND_API_KEY is not configured');

    await expect(
      sendResendEmail({
        apiKey: 're_test_123',
        from: '',
        to: 'user@example.com',
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      })
    ).rejects.toThrow('EMAIL_FROM is not configured');
  });

  it('sends Resend API request with Bearer auth and surfaces API failures', async () => {
    const okFetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ id: 'email_123' }), { status: 200 })
    );
    const res = await sendResendEmail({
      apiKey: 're_live_abc',
      from: 'KotoStream <auth@kotostream.app>',
      to: 'learner@example.com',
      subject: 'Verify your KotoStream email',
      html: '<p>123456</p>',
      text: '123456',
      fetchImpl: okFetch as unknown as typeof fetch,
    });

    expect(res).toEqual({ id: 'email_123' });
    expect(okFetch).toHaveBeenCalledTimes(1);
    const [url, init] = okFetch.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer re_live_abc');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      from: 'KotoStream <auth@kotostream.app>',
      to: ['learner@example.com'],
      subject: 'Verify your KotoStream email',
    });

    const failFetch = vi.fn(async () => new Response('{"message":"Invalid domain"}', { status: 403 }));
    await expect(
      sendResendEmail({
        apiKey: 're_live_abc',
        from: 'KotoStream <auth@kotostream.app>',
        to: 'learner@example.com',
        subject: 'Verify',
        html: '<p>123456</p>',
        text: '123456',
        fetchImpl: failFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow('Resend email delivery failed (403)');
  });
});

describe('Extension Better Auth OTP client flows', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubEnv('VITE_CONVEX_URL', 'https://demo.convex.cloud');
    vi.stubEnv('VITE_CONVEX_SITE_URL', 'https://demo.convex.site');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns verification_required when sign-up succeeds without a session token', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          token: null,
          user: { email: 'alice@example.com', name: 'Alice', emailVerified: false },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const result = await signUpWithEmail('Alice', ' alice@example.com ', 'supersecret123');
    expect(result).toEqual({
      status: 'verification_required',
      email: 'alice@example.com',
    });
  });

  it('throws ConvexAuthError with EMAIL_NOT_VERIFIED on unverified sign-in', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ code: 'EMAIL_NOT_VERIFIED', message: 'Email not verified' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await signInWithEmail('alice@example.com', 'supersecret123');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ConvexAuthError);
    expect((caught as ConvexAuthError).code).toBe('EMAIL_NOT_VERIFIED');
    expect((caught as ConvexAuthError).status).toBe(403);
    expect((caught as ConvexAuthError).message).toContain('verify your email');
  });

  it('calls Better Auth emailOTP endpoints for verification and password reset', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/email-otp/verify-email')) {
        return new Response(
          JSON.stringify({ status: true, token: null, user: { email: 'alice@example.com' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await sendEmailVerificationOtp(' alice@example.com ');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://demo.convex.site/api/auth/email-otp/send-verification-otp',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'alice@example.com', type: 'email-verification' }),
      })
    );

    const verifiedAuth = await verifyEmailWithOtp('alice@example.com', ' 654321 ');
    expect(verifiedAuth).toBeNull();
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://demo.convex.site/api/auth/email-otp/verify-email',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'alice@example.com', otp: '654321' }),
      })
    );

    await requestPasswordResetOtp('alice@example.com');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://demo.convex.site/api/auth/email-otp/request-password-reset',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'alice@example.com' }),
      })
    );

    await resetPasswordWithOtp('alice@example.com', '123456', 'new-password-123');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://demo.convex.site/api/auth/email-otp/reset-password',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          email: 'alice@example.com',
          otp: '123456',
          password: 'new-password-123',
        }),
      })
    );
  });

  it('surfaces INVALID_OTP cleanly from verifyEmailWithOtp', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ code: 'INVALID_OTP', message: 'Invalid OTP' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    await expect(verifyEmailWithOtp('alice@example.com', '000000')).rejects.toMatchObject({
      name: 'ConvexAuthError',
      code: 'INVALID_OTP',
      status: 400,
    });
  });
});
