import React, { useEffect, useMemo, useState } from 'react';
import { ConvexProvider, ConvexReactClient, useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import {
  ConvexAuthError,
  getConvexUrl,
  getStoredConvexAuth,
  getValidConvexJwt,
  isConvexConfigured,
  requestPasswordResetOtp,
  resetPasswordWithOtp,
  sendEmailVerificationOtp,
  signInWithEmail,
  signOutConvex,
  signUpWithEmail,
  verifyEmailWithOtp,
  type StoredConvexAuth,
} from '../../core/convex-auth';

interface AccountSectionProps {
  onNotice: (type: 'success' | 'error', text: string) => void;
  onAuthChange?: (auth: StoredConvexAuth | null) => void;
}

type AuthMode = 'signin' | 'signup' | 'verify-email' | 'forgot-password' | 'reset-password';

const RESEND_COOLDOWN_SECONDS = 30;

const LiveAccountCard: React.FC<{
  auth: StoredConvexAuth;
  onSignOut: () => Promise<void>;
}> = ({ auth, onSignOut }) => {
  const me = useQuery(api.account.getMe, {});
  const [signingOut, setSigningOut] = useState(false);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await onSignOut();
    } finally {
      setSigningOut(false);
    }
  };

  const planLabel = me ? me.effectivePlan.toUpperCase() : '…';
  const sttUsedMin = me ? Math.round((me.usage.sttSecondsUsed / 60) * 10) / 10 : 0;
  const sttLimitMin = me ? Math.round(me.limits.sttSecondsPerMonth / 60) : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: '14px' }}>
            {me?.name || auth.name || auth.email || 'Signed In'}
          </div>
          <div style={{ fontSize: '12px', opacity: 0.75 }}>{me?.email || auth.email}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span
            style={{
              padding: '3px 10px',
              borderRadius: '999px',
              fontSize: '11px',
              fontWeight: 700,
              letterSpacing: '0.04em',
              background: 'rgba(91, 94, 247, 0.18)',
              color: '#a5b4fc',
            }}
          >
            {planLabel} PLAN
          </span>
          <button type="button" className="btn btn-secondary" onClick={handleSignOut} disabled={signingOut}>
            {signingOut ? 'Signing out…' : 'Sign Out'}
          </button>
        </div>
      </div>

      {me ? (
        <div className="grid-2" style={{ gap: '10px' }}>
          <div
            style={{
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'rgba(255,255,255,0.03)',
              border: '1px solid rgba(255,255,255,0.08)',
            }}
          >
            <div style={{ fontSize: '11px', opacity: 0.7 }}>AI Translations ({me.usage.periodKey})</div>
            <div style={{ fontSize: '15px', fontWeight: 600, marginTop: '2px' }}>
              {me.usage.translationsCount.toLocaleString()} / {me.limits.translationsPerMonth.toLocaleString()}
            </div>
          </div>
          <div
            style={{
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'rgba(255,255,255,0.03)',
              border: '1px solid rgba(255,255,255,0.08)',
            }}
          >
            <div style={{ fontSize: '11px', opacity: 0.7 }}>AI Transcription ({me.usage.periodKey})</div>
            <div style={{ fontSize: '15px', fontWeight: 600, marginTop: '2px' }}>
              {sttUsedMin} / {sttLimitMin} min
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: '12px', opacity: 0.75 }}>Connecting to Convex…</div>
      )}
    </div>
  );
};

export const AccountSection: React.FC<AccountSectionProps> = ({ onNotice, onAuthChange }) => {
  const configured = isConvexConfigured();
  const convexUrl = getConvexUrl();

  const [auth, setAuth] = useState<StoredConvexAuth | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [mode, setMode] = useState<AuthMode>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  useEffect(() => {
    void getStoredConvexAuth().then((stored) => {
      setAuth(stored);
      setLoadingAuth(false);
    });
  }, []);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const convexClient = useMemo(() => {
    if (!configured || !auth?.sessionToken || !convexUrl) return null;
    const client = new ConvexReactClient(convexUrl);
    client.setAuth(async ({ forceRefreshToken }) => {
      return getValidConvexJwt(forceRefreshToken);
    });
    return client;
  }, [configured, auth?.sessionToken, convexUrl]);

  useEffect(() => {
    return () => {
      void convexClient?.close();
    };
  }, [convexClient]);

  const updateAuthState = (next: StoredConvexAuth | null) => {
    setAuth(next);
    onAuthChange?.(next);
  };

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setOtp('');
    setPassword('');
    setConfirmPassword('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      onNotice('error', 'Please enter your email address.');
      return;
    }

    if (mode === 'signin' || mode === 'signup') {
      if (!password) {
        onNotice('error', 'Email and password are required.');
        return;
      }
      if (mode === 'signup' && password.length < 8) {
        onNotice('error', 'Password must be at least 8 characters long.');
        return;
      }

      setSubmitting(true);
      try {
        if (mode === 'signup') {
          const result = await signUpWithEmail(name, trimmedEmail, password);
          setPassword('');
          if (result.status === 'signed_in') {
            updateAuthState(result.auth);
            onNotice('success', 'Account created and connected to Convex!');
          } else {
            setEmail(result.email);
            setOtp('');
            setMode('verify-email');
            setResendCooldown(RESEND_COOLDOWN_SECONDS);
            onNotice('success', `We sent a 6-digit confirmation code to ${result.email}.`);
          }
        } else {
          const nextAuth = await signInWithEmail(trimmedEmail, password);
          updateAuthState(nextAuth);
          setPassword('');
          onNotice('success', 'Signed in to Convex!');
        }
      } catch (err) {
        if (mode === 'signin' && err instanceof ConvexAuthError && err.code === 'EMAIL_NOT_VERIFIED') {
          setPassword('');
          setOtp('');
          setMode('verify-email');
          setResendCooldown(RESEND_COOLDOWN_SECONDS);
          onNotice('error', err.message);
        } else {
          onNotice('error', err instanceof Error ? err.message : 'Authentication failed.');
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'verify-email') {
      const cleanedOtp = otp.replace(/\s+/g, '');
      if (cleanedOtp.length < 6) {
        onNotice('error', 'Please enter the 6-digit verification code from your email.');
        return;
      }

      setSubmitting(true);
      try {
        const nextAuth = await verifyEmailWithOtp(trimmedEmail, cleanedOtp);
        setOtp('');
        if (nextAuth) {
          updateAuthState(nextAuth);
          setMode('signin');
          onNotice('success', 'Email confirmed! You are now signed in.');
        } else {
          setMode('signin');
          onNotice('success', 'Email confirmed! You can now sign in.');
        }
      } catch (err) {
        onNotice('error', err instanceof Error ? err.message : 'Email verification failed.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'forgot-password') {
      setSubmitting(true);
      try {
        await requestPasswordResetOtp(trimmedEmail);
        setOtp('');
        setPassword('');
        setConfirmPassword('');
        setMode('reset-password');
        setResendCooldown(RESEND_COOLDOWN_SECONDS);
        onNotice('success', `If an account exists for ${trimmedEmail}, a 6-digit reset code has been sent.`);
      } catch (err) {
        onNotice('error', err instanceof Error ? err.message : 'Could not send reset code.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'reset-password') {
      const cleanedOtp = otp.replace(/\s+/g, '');
      if (cleanedOtp.length < 6) {
        onNotice('error', 'Please enter the 6-digit reset code from your email.');
        return;
      }
      if (password.length < 8) {
        onNotice('error', 'New password must be at least 8 characters long.');
        return;
      }
      if (password !== confirmPassword) {
        onNotice('error', 'Passwords do not match.');
        return;
      }

      setSubmitting(true);
      try {
        await resetPasswordWithOtp(trimmedEmail, cleanedOtp, password);
        const newPassword = password;
        setOtp('');
        setPassword('');
        setConfirmPassword('');

        try {
          const nextAuth = await signInWithEmail(trimmedEmail, newPassword);
          updateAuthState(nextAuth);
          setMode('signin');
          onNotice('success', 'Password reset! You are now signed in.');
        } catch {
          setMode('signin');
          onNotice('success', 'Password reset! Sign in with your new password.');
        }
      } catch (err) {
        onNotice('error', err instanceof Error ? err.message : 'Could not reset password.');
      } finally {
        setSubmitting(false);
      }
    }
  };

  const handleResendCode = async () => {
    if (resending || resendCooldown > 0) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      onNotice('error', 'Enter your email address first.');
      return;
    }

    setResending(true);
    try {
      if (mode === 'verify-email') {
        await sendEmailVerificationOtp(trimmedEmail);
        onNotice('success', `A new 6-digit confirmation code was sent to ${trimmedEmail}.`);
      } else {
        await requestPasswordResetOtp(trimmedEmail);
        onNotice('success', `If an account exists for ${trimmedEmail}, a new 6-digit reset code has been sent.`);
      }
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Could not resend code.');
    } finally {
      setResending(false);
    }
  };

  const handleSignOut = async () => {
    await signOutConvex();
    updateAuthState(null);
    onNotice('success', 'Signed out of Convex.');
  };

  const isPrimaryAuthMode = mode === 'signin' || mode === 'signup';

  return (
    <div className="panel" id="ks-sec-account">
      <h2>KotoStream Account</h2>
      <p className="panel-desc">
        Sign in to route AI translations and speech-to-text through your Convex backend without entering an OpenRouter key in the extension.
      </p>

      {!configured ? (
        <div style={{ fontSize: '13px', opacity: 0.8 }}>
          Convex URL not bundled in this build. Run <code>npm run convex:dev</code> to generate <code>.env.local</code>, then run <code>npm run build</code> and reload the extension.
        </div>
      ) : loadingAuth ? (
        <div style={{ fontSize: '13px', opacity: 0.75 }}>Checking session…</div>
      ) : auth && convexClient ? (
        <ConvexProvider client={convexClient}>
          <LiveAccountCard auth={auth} onSignOut={handleSignOut} />
        </ConvexProvider>
      ) : (
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {isPrimaryAuthMode ? (
            <>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn ${mode === 'signin' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => switchMode('signin')}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  className={`btn ${mode === 'signup' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => switchMode('signup')}
                >
                  Create Account
                </button>
              </div>

              <div className="grid-2">
                {mode === 'signup' && (
                  <div className="field">
                    <label htmlFor="ks-auth-name">Name</label>
                    <input
                      id="ks-auth-name"
                      type="text"
                      placeholder="Your name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      autoComplete="name"
                    />
                  </div>
                )}
                <div className="field">
                  <label htmlFor="ks-auth-email">Email</label>
                  <input
                    id="ks-auth-email"
                    type="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="ks-auth-password">Password</label>
                  <input
                    id="ks-auth-password"
                    type="password"
                    placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                    minLength={mode === 'signup' ? 8 : undefined}
                    required
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Please wait…' : mode === 'signup' ? 'Create Account' : 'Sign In'}
                </button>
                {mode === 'signin' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => switchMode('forgot-password')}
                    >
                      Forgot Password?
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => switchMode('verify-email')}
                    >
                      Confirm Email Code
                    </button>
                  </>
                )}
              </div>
            </>
          ) : mode === 'verify-email' ? (
            <>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'rgba(99, 102, 241, 0.1)',
                  border: '1px solid rgba(165, 180, 252, 0.25)',
                  fontSize: '12.5px',
                  lineHeight: 1.5,
                }}
              >
                Enter the 6-digit verification code sent to <strong>{email.trim() || 'your email'}</strong> to confirm your account.
              </div>

              <div className="grid-2">
                <div className="field">
                  <label htmlFor="ks-verify-email">Email</label>
                  <input
                    id="ks-verify-email"
                    type="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="ks-verify-otp">6-Digit Confirmation Code</label>
                  <input
                    id="ks-verify-otp"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="123456"
                    maxLength={6}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                    style={{ letterSpacing: '0.2em', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                    required
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Verifying…' : 'Confirm Email'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleResendCode}
                  disabled={resending || resendCooldown > 0}
                >
                  {resending
                    ? 'Sending…'
                    : resendCooldown > 0
                      ? `Resend Code (${resendCooldown}s)`
                      : 'Resend Code'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => switchMode('signin')}>
                  Back to Sign In
                </button>
              </div>
            </>
          ) : mode === 'forgot-password' ? (
            <>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'rgba(255, 255, 255, 0.03)',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  fontSize: '12.5px',
                  lineHeight: 1.5,
                }}
              >
                Enter your account email and we&apos;ll send a 6-digit password reset code.
              </div>

              <div className="grid-2">
                <div className="field">
                  <label htmlFor="ks-forgot-email">Email</label>
                  <input
                    id="ks-forgot-email"
                    type="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    required
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Sending…' : 'Send Reset Code'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setMode('reset-password')}>
                  Already Have a Code?
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => switchMode('signin')}>
                  Back to Sign In
                </button>
              </div>
            </>
          ) : (
            <>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'rgba(99, 102, 241, 0.1)',
                  border: '1px solid rgba(165, 180, 252, 0.25)',
                  fontSize: '12.5px',
                  lineHeight: 1.5,
                }}
              >
                Enter the 6-digit reset code sent to <strong>{email.trim() || 'your email'}</strong> and choose a new password.
              </div>

              <div className="grid-2">
                <div className="field">
                  <label htmlFor="ks-reset-email">Email</label>
                  <input
                    id="ks-reset-email"
                    type="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="ks-reset-otp">6-Digit Reset Code</label>
                  <input
                    id="ks-reset-otp"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="123456"
                    maxLength={6}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                    style={{ letterSpacing: '0.2em', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="ks-reset-password">New Password</label>
                  <input
                    id="ks-reset-password"
                    type="password"
                    placeholder="At least 8 characters"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="ks-reset-password-confirm">Confirm New Password</label>
                  <input
                    id="ks-reset-password-confirm"
                    type="password"
                    placeholder="Re-enter new password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    required
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Updating…' : 'Reset Password'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleResendCode}
                  disabled={resending || resendCooldown > 0}
                >
                  {resending
                    ? 'Sending…'
                    : resendCooldown > 0
                      ? `Resend Code (${resendCooldown}s)`
                      : 'Resend Code'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => switchMode('signin')}>
                  Back to Sign In
                </button>
              </div>
            </>
          )}
        </form>
      )}
    </div>
  );
};
