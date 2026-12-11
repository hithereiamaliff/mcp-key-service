'use client';

import { useState } from 'react';
import { getIdToken, reauthenticate, signOut } from '@/lib/firebase';
import { forgetPasskeysOnDevice, passkeyErrorMessage, reauthenticateWithPasskey } from '@/lib/passkeys';

interface Deletion {
  allowed: boolean;
  code?: string;
  reason?: string;
  until?: string | null;
}

// Delete the account: refused while a subscription is running; otherwise type DELETE and sign in once more.
export default function DeleteAccount({ previewMode = false }: { previewMode?: boolean }) {
  const [open, setOpen] = useState(false);
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleOpen() {
    setOpen(true);
    setError('');
    setDeletion(null);
    setConfirmText('');
    if (previewMode) {
      setDeletion({ allowed: true });
      return;
    }
    try {
      const token = await getIdToken();
      const res = await fetch('/api/user/account', { headers: { 'Authorization': `Bearer ${token}` } });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not check your account');
        return;
      }
      setDeletion(data.deletion);
    } catch {
      setError('Network error');
    }
  }

  async function handleDelete(e: React.FormEvent) {
    e.preventDefault();
    if (confirmText !== 'DELETE') return;
    if (previewMode) {
      setError('Preview only: nothing is deleted.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      // Sign in once more (Google, GitHub or a passkey): an open session alone can't delete the account.
      let token: string | null;
      try {
        token = await reauthenticate();
      } catch {
        setError('Sign-in was cancelled, so nothing was deleted.');
        return;
      }
      if (!token) {
        try {
          token = await reauthenticateWithPasskey();
        } catch (err) {
          setError(`${passkeyErrorMessage(err)} Nothing was deleted.`);
          return;
        }
      }
      const res = await fetch('/api/user/account', {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'The account could not be deleted');
        return;
      }
      await forgetPasskeysOnDevice(data.passkey_ids ?? []);
      await signOut();
      window.location.href = '/?deleted=1';
    } catch {
      setError('Network error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-12 rounded-lg border p-6 bg-[var(--card)]" style={{ borderColor: 'var(--danger)' }}>
      <h3 className="font-semibold mb-1" style={{ color: 'var(--danger)' }}>Delete account</h3>
      <p className="text-sm text-[var(--text-secondary)] mb-4">
        Permanently delete your account, its connections and saved credentials. This can&apos;t be undone.
      </p>

      {!open ? (
        <button
          onClick={handleOpen}
          className="px-4 py-2 text-sm rounded-lg border border-[var(--danger)] text-[var(--danger)] hover:bg-[var(--danger)] hover:text-white active:scale-[0.98] transition-colors duration-200"
        >
          Delete account...
        </button>
      ) : !deletion ? (
        <p className="text-sm text-[var(--text-secondary)]">{error ? '' : 'Checking your account...'}</p>
      ) : !deletion.allowed ? (
        <div className="space-y-3">
          <p className="text-sm" style={{ color: 'var(--warning)' }}>{deletion.reason}</p>
          <button onClick={() => setOpen(false)} className="px-4 py-2 text-sm rounded-lg border border-[var(--border)] hover:bg-[var(--card-hover)] transition-colors duration-200">
            Close
          </button>
        </div>
      ) : (
        <form onSubmit={handleDelete} className="space-y-3">
          <ul className="text-sm list-disc pl-5 text-[var(--text-secondary)] space-y-1">
            <li>Every connection is deleted, and its MCP URL stops working at once.</li>
            <li>Saved credentials (API keys, tokens) and your passkeys are deleted from this service.</li>
            <li>You&apos;ll sign in once more to confirm, then you&apos;re signed out.</li>
            <li>Billing records stay with Stripe.</li>
          </ul>
          <div>
            <label className="block text-sm font-medium mb-1">Type DELETE to confirm</label>
            <input
              value={confirmText}
              onChange={e => setConfirmText(e.target.value)}
              autoComplete="off"
              placeholder="DELETE"
              className="w-full max-w-xs px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-[var(--text)]"
            />
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busy || confirmText !== 'DELETE'}
              className="px-4 py-2 text-sm rounded-lg font-medium text-white bg-[var(--danger)] hover:bg-[var(--danger-hover)] active:scale-[0.98] transition-colors duration-200 disabled:opacity-50 disabled:hover:bg-[var(--danger)]"
            >
              {busy ? 'Deleting...' : 'Delete my account'}
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              disabled={busy}
              className="px-4 py-2 text-sm rounded-lg border border-[var(--border)] hover:bg-[var(--card-hover)] transition-colors duration-200"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && <p className="mt-2 text-sm" style={{ color: 'var(--danger)' }}>{error}</p>}
    </div>
  );
}
