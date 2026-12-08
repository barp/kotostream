import React, { useEffect, useMemo, useState } from 'react';
import { ConvexProvider, ConvexReactClient, useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import {
  getConvexUrl,
  getStoredConvexAuth,
  getValidConvexJwt,
  isConvexConfigured,
  signInWithEmail,
  signOutConvex,
  signUpWithEmail,
  type StoredConvexAuth,
} from '../../core/convex-auth';

interface AccountSectionProps {
  onNotice: (type: 'success' | 'error', text: string) => void;
}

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

export const AccountSection: React.FC<AccountSectionProps> = ({ onNotice }) => {
  const configured = isConvexConfigured();
  const convexUrl = getConvexUrl();

  const [auth, setAuth] = useState<StoredConvexAuth | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void getStoredConvexAuth().then((stored) => {
      setAuth(stored);
      setLoadingAuth(false);
    });
  }, []);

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!email.trim() || !password) {
      onNotice('error', 'Email and password are required.');
      return;
    }

    setSubmitting(true);
    try {
      const nextAuth =
        mode === 'signup'
          ? await signUpWithEmail(name, email, password)
          : await signInWithEmail(email, password);
      setAuth(nextAuth);
      setPassword('');
      onNotice('success', mode === 'signup' ? 'Account created and connected to Convex!' : 'Signed in to Convex!');
    } catch (err) {
      onNotice('error', err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    await signOutConvex();
    setAuth(null);
    onNotice('success', 'Signed out of Convex.');
  };

  return (
    <div className="panel" id="ks-sec-account">
      <h2>KotoStream Account (Convex Backend)</h2>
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
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              className={`btn ${mode === 'signin' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setMode('signin')}
            >
              Sign In
            </button>
            <button
              type="button"
              className={`btn ${mode === 'signup' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setMode('signup')}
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
                required
              />
            </div>
          </div>

          <div>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Please wait…' : mode === 'signup' ? 'Create Account' : 'Sign In'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
