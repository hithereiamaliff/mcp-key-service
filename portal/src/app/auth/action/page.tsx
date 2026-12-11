'use client';

import { useEffect, useState } from 'react';
import { applyActionCode } from 'firebase/auth';
import { getFirebaseAuth } from '@/lib/firebase';
import Navbar from '@/components/Navbar';

// Where Firebase's emails send people (Firebase console → Authentication → Templates → Customize action
// URL: https://mcpkeys.techmavie.digital/auth/action). Firebase adds mode, oobCode and continueUrl.
// The portal only sends email-verification links; other kinds are not used here.
type State = 'working' | 'verified' | 'failed' | 'unsupported';

export default function AuthActionPage() {
  const [state, setState] = useState<State>('working');
  const [message, setMessage] = useState('');
  const [next, setNext] = useState('/dashboard');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get('mode');
    const code = params.get('oobCode');
    // Continue only within this site (never an open redirect).
    try {
      const continueUrl = params.get('continueUrl');
      if (continueUrl) {
        const url = new URL(continueUrl, window.location.origin);
        if (url.origin === window.location.origin) setNext(url.pathname + url.search);
      }
    } catch {
      // Keep the dashboard.
    }
    if (mode !== 'verifyEmail' || !code) {
      setState('unsupported');
      return;
    }
    const auth = getFirebaseAuth();
    if (!auth) {
      setState('failed');
      setMessage('Sign-in is not configured on this site.');
      return;
    }
    applyActionCode(auth, code)
      .then(async () => {
        // Signed in in this browser: refresh now, so the dashboard knows at once.
        if (auth.currentUser) {
          await auth.currentUser.reload();
          await auth.currentUser.getIdToken(true);
        }
        setState('verified');
      })
      .catch((err: { code?: string; message?: string }) => {
        setState('failed');
        setMessage(
          err.code === 'auth/invalid-action-code' || err.code === 'auth/expired-action-code'
            ? 'This link has expired or was already used. If your email isn\'t verified yet, send a new link from the dashboard.'
            : err.message || 'The link could not be used.',
        );
      });
  }, []);

  return (
    <>
      <Navbar />
      <main className="max-w-md mx-auto mt-20 px-6">
        <div className="rounded-xl border border-[var(--border)] p-6 bg-[var(--card)] text-center space-y-4">
          {state === 'working' && <p className="text-[var(--text-secondary)]">Verifying your email address...</p>}
          {state === 'verified' && (
            <>
              <h1 className="text-xl font-semibold" style={{ color: 'var(--success)' }}>Email verified</h1>
              <p className="text-sm text-[var(--text-secondary)]">Your email address is confirmed. You can use MCP Key Service now.</p>
            </>
          )}
          {state === 'failed' && (
            <>
              <h1 className="text-xl font-semibold" style={{ color: 'var(--danger)' }}>Link not accepted</h1>
              <p className="text-sm text-[var(--text-secondary)]">{message}</p>
            </>
          )}
          {state === 'unsupported' && (
            <>
              <h1 className="text-xl font-semibold">Nothing to do here</h1>
              <p className="text-sm text-[var(--text-secondary)]">This link isn&apos;t one MCP Key Service uses.</p>
            </>
          )}
          {state !== 'working' && (
            <a
              href={next}
              className="inline-block py-2 px-4 rounded-lg font-medium text-white hover:brightness-110"
              style={{ backgroundColor: 'var(--primary)' }}
            >
              Continue to the dashboard
            </a>
          )}
        </div>
      </main>
    </>
  );
}
