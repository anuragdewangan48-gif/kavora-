'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { LoaderCircle, LogIn, ShieldCheck } from 'lucide-react';
import {
  isSafeReturnPath,
  signInWithPassword,
  signUpWithPassword,
  supabasePublicConfig,
} from '@/features/auth/supabase-session';
import { useSessionSnapshot } from '@/features/auth/use-session';
import { signOut } from '@/features/settings/use-settings';

type Mode = 'sign-in' | 'sign-up';

export interface AuthFormProps {
  /** Where to go after a successful sign-in / immediate-sign-in sign-up. */
  next?: string;
}

/**
 * Email + password sign-in and sign-up against Supabase Auth.
 *
 * This is the account boundary the Plugins marketplace needs: plugin
 * connections store third-party OAuth credentials, so the server only
 * accepts requests carrying a verified Supabase Auth JWT
 * (`getAuthedUser` → `/auth/v1/user`). A guest (`kavora_owner` cookie) is
 * never accepted there.
 *
 * Everything here uses the public anon key from the shared session module;
 * the service-role key and provider OAuth secrets stay server-side.
 */
export function AuthForm({ next }: AuthFormProps) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { status: sessionStatus, email: sessionEmail } = useSessionSnapshot();
  const configured = Boolean(supabasePublicConfig());
  const returnTo = isSafeReturnPath(next) ? next : '/plugins';
  // A stored session means "possibly signed in"; only the server can verify it.
  const currentUser = sessionEmail ? { email: sessionEmail } : null;

  const finish = () => {
    // Replace so the auth screen is not re-entered with the back button.
    router.replace(returnTo);
    router.refresh();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim() || !password || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === 'sign-in') {
        await signInWithPassword(email.trim(), password);
        finish();
        return;
      }
      const result = await signUpWithPassword(email.trim(), password);
      if (result.needsConfirmation) {
        // Supabase created the account but returned no session because
        // "Confirm Email" is enabled. That is a success, not a failure.
        setNotice(
          'Account created! Please check your email to confirm your account before signing in.',
        );
        setMode('sign-in');
        setPassword('');
        return;
      }
      finish();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Authentication failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await signOut();
      setPassword('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not sign out.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="kv-auth" aria-labelledby="auth-title">
      <div className="kv-auth-card">
        <p className="kv-plugins-eyebrow">KAVORA ACCOUNT</p>
        <h1 id="auth-title">
          {currentUser
            ? 'Signed in'
            : sessionStatus === 'expired'
              ? 'Session expired'
              : mode === 'sign-in'
                ? 'Sign in'
                : 'Create account'}
        </h1>

        {currentUser && sessionStatus === 'expired' && (
          <div className="kv-auth-notice" role="status">
            <ShieldCheck aria-hidden="true" />
            <span>
              Your previous session expired. Sign in again as <strong>{currentUser.email}</strong>{' '}
              to resume managing plugin connections.
            </span>
          </div>
        )}

        {currentUser && sessionStatus !== 'expired' ? (
          <>
            <p className="kv-auth-copy">
              Signed in as <strong>{currentUser.email}</strong>. Plugin connections are stored
              against this verified account.
            </p>
            <div className="kv-auth-actions">
              <Link className="kv-auth-primary" href={returnTo}>
                {returnTo.startsWith('/plugins') ? 'Continue to Plugins' : 'Continue'}
              </Link>
              <button
                type="button"
                className="kv-auth-secondary"
                onClick={() => void handleSignOut()}
                disabled={busy}
              >
                {busy ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="kv-auth-copy">
              A verified account is required to connect third-party providers. Guest chat keeps
              working without an account — signing in only unlocks plugin connections and
              cross-device settings sync.
            </p>

            {!configured && (
              <div className="kv-auth-notice" role="alert">
                <ShieldCheck aria-hidden="true" />
                <span>
                  Accounts are not configured for this deployment. Ask the operator to set{' '}
                  <code>NEXT_PUBLIC_SUPABASE_URL</code> and{' '}
                  <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code>.
                </span>
              </div>
            )}

            <div className="kv-auth-tabs" role="tablist" aria-label="Account access">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'sign-in'}
                onClick={() => {
                  setMode('sign-in');
                  setError(null);
                }}
                disabled={busy}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'sign-up'}
                onClick={() => {
                  setMode('sign-up');
                  setError(null);
                }}
                disabled={busy}
              >
                Create account
              </button>
            </div>

            <form className="kv-auth-form" onSubmit={(event) => void submit(event)}>
              <label className="kv-auth-label" htmlFor="auth-email">
                Email
              </label>
              <input
                id="auth-email"
                className="kv-auth-input"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              <label className="kv-auth-label" htmlFor="auth-password">
                Password
              </label>
              <input
                id="auth-password"
                className="kv-auth-input"
                type="password"
                minLength={6}
                autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <button type="submit" className="kv-auth-primary" disabled={busy || !configured}>
                {busy ? (
                  <>
                    <LoaderCircle aria-hidden="true" className="is-spinning" />
                    {mode === 'sign-in' ? 'Signing in…' : 'Creating account…'}
                  </>
                ) : (
                  <>
                    <LogIn aria-hidden="true" />
                    {mode === 'sign-in' ? 'Sign in' : 'Create account'}
                  </>
                )}
              </button>
            </form>

            {notice && (
              <div className="kv-auth-success" role="status">
                {notice}
              </div>
            )}
            {error && (
              <div className="kv-auth-error" role="alert">
                {error}
              </div>
            )}

            <p className="kv-auth-footnote">
              Continue as guest: <Link href="/">return to chat</Link> or{' '}
              <Link href="/plugins">browse plugins</Link> without connecting a provider.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
