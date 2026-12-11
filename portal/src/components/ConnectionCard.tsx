'use client';

import { useEffect, useState } from 'react';
import { getIdToken, reauthenticate } from '@/lib/firebase';
import { passkeyErrorMessage, reauthenticateWithPasskey } from '@/lib/passkeys';
import ConnectionEditForm from './ConnectionEditForm';

interface KeyMeta {
  key_prefix: string;
  label: string;
  connector_id: string;
  created_at: string;
  last_used: string | null;
  usage_count: number;
  status: string;
  // 1 (or true) when the key service keeps an encrypted copy of the key, so the URL can be shown again
  url_saved?: number | boolean;
}

// A shown URL hides itself after this long, even if the page stays open.
const REVEAL_SECONDS = 120;

interface Props {
  connection: KeyMeta;
  previewMode?: boolean;
  onRevoked: () => void;
  onUpdated?: () => void;
}

export default function ConnectionCard({ connection, previewMode = false, onRevoked, onUpdated }: Props) {
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  // The full URL lives only in this component's memory: closing it, a refresh or two minutes clear it.
  const [revealedUrl, setRevealedUrl] = useState<string | null>(null);
  const [urlBusy, setUrlBusy] = useState(false);
  const [urlError, setUrlError] = useState('');
  const [copied, setCopied] = useState(false);
  const [savingUrl, setSavingUrl] = useState(false);
  const [pastedUrl, setPastedUrl] = useState('');

  useEffect(() => {
    if (!revealedUrl) return;
    const timer = setTimeout(() => setRevealedUrl(null), REVEAL_SECONDS * 1000);
    return () => clearTimeout(timer);
  }, [revealedUrl]);

  const urlPath = `/api/connections/${encodeURIComponent(connection.key_prefix)}/url`;

  async function handleShowUrl() {
    if (previewMode) return;
    setUrlError('');
    setUrlBusy(true);
    try {
      // Every time: Google, GitHub or a passkey is asked again, so an open session alone can't show the URL.
      let token: string | null;
      try {
        token = await reauthenticate();
      } catch {
        setUrlError('Sign-in was cancelled, so the URL stays hidden.');
        return;
      }
      if (!token) {
        try {
          token = await reauthenticateWithPasskey();
        } catch (err) {
          setUrlError(`${passkeyErrorMessage(err)} The URL stays hidden.`);
          return;
        }
      }
      if (!token) {
        setUrlError('Sign in again to see this URL.');
        return;
      }
      const res = await fetch(urlPath, { method: 'POST', headers: { 'Authorization': `Bearer ${token}` } });
      const data = await res.json();
      if (!res.ok) {
        setUrlError(data.error || 'Could not show the URL');
        return;
      }
      setRevealedUrl(data.url);
    } catch {
      setUrlError('Network error');
    } finally {
      setUrlBusy(false);
    }
  }

  async function handleCopyUrl() {
    if (!revealedUrl) return;
    await navigator.clipboard.writeText(revealedUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function handleSaveUrl(e: React.FormEvent) {
    e.preventDefault();
    setUrlError('');
    setUrlBusy(true);
    try {
      const token = await getIdToken();
      const res = await fetch(urlPath, {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: pastedUrl }),
      });
      const data = await res.json();
      if (!res.ok) {
        setUrlError(data.error || 'Could not save the URL');
        return;
      }
      setPastedUrl('');
      setSavingUrl(false);
      setNotice(data.message || 'URL saved.');
      onUpdated?.();
    } catch {
      setUrlError('Network error');
    } finally {
      setUrlBusy(false);
    }
  }

  async function handleForgetUrl() {
    if (!window.confirm('Forget the saved URL? The key keeps working, but the portal can no longer show it.')) return;
    setUrlError('');
    setUrlBusy(true);
    try {
      const token = await getIdToken();
      const res = await fetch(urlPath, { method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` } });
      const data = await res.json();
      if (!res.ok) {
        setUrlError(data.error || 'Could not forget the URL');
        return;
      }
      setRevealedUrl(null);
      setNotice(data.message || 'Saved URL removed.');
      onUpdated?.();
    } catch {
      setUrlError('Network error');
    } finally {
      setUrlBusy(false);
    }
  }

  async function handleRevoke() {
    if (previewMode) return;
    setLoading(true);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/connections/${encodeURIComponent(connection.key_prefix)}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` },
      });

      if (res.ok) {
        onRevoked();
      }
    } catch (err) {
      console.error('Revoke failed:', err);
    } finally {
      setLoading(false);
      setConfirmRevoke(false);
    }
  }

  const statusColor = connection.status === 'active' ? 'var(--success)' : 'var(--warning)';

  return (
    <div className="rounded-lg border border-[var(--border)] p-4 bg-[var(--card)] hover:bg-[var(--card-hover)] transition-colors">
      <div className="flex items-start justify-between">
        <div>
          <h4 className="font-medium">{connection.label}</h4>
          <p className="text-sm text-[var(--text-secondary)]">{connection.connector_id}</p>
        </div>
        <span
          className="text-xs px-2 py-1 rounded-full capitalize"
          style={{ backgroundColor: statusColor, color: 'white' }}
        >
          {connection.status}
        </span>
      </div>

      <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-4 text-sm text-[var(--text-secondary)]">
        <div>
          <span className="block text-xs">Key Prefix</span>
          <code className="text-xs break-all">{connection.key_prefix}</code>
        </div>
        <div>
          <span className="block text-xs">Created</span>
          {new Date(connection.created_at).toLocaleDateString()}
        </div>
        <div>
          <span className="block text-xs">Usage</span>
          {connection.usage_count} resolve{connection.usage_count !== 1 ? 's' : ''}
        </div>
      </div>

      <div className="mt-3 text-sm">
        <span className="block text-xs text-[var(--text-secondary)]">MCP URL</span>
        {revealedUrl ? (
          <div className="mt-1 space-y-2">
            <div className="flex gap-2">
              <code className="flex-1 px-3 py-2 rounded bg-[var(--bg-secondary)] text-xs font-mono break-all">{revealedUrl}</code>
              <button
                onClick={handleCopyUrl}
                className="px-3 py-1 rounded border border-[var(--border)] text-xs hover:bg-[var(--bg-secondary)]"
              >
                {copied ? 'Copied!' : 'Copy'}
              </button>
            </div>
            <p className="text-xs text-[var(--text-secondary)]">
              Shown once: closing it, refreshing the page or two minutes hide it again. Anyone with this URL can use this
              connection, so keep it private.
            </p>
            <button
              onClick={() => setRevealedUrl(null)}
              className="text-xs px-3 py-1 rounded border border-[var(--border)] hover:bg-[var(--bg-secondary)]"
            >
              Close
            </button>
          </div>
        ) : connection.url_saved ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <button
              onClick={handleShowUrl}
              disabled={previewMode || urlBusy}
              className="text-xs px-3 py-1 rounded border border-[var(--border)] hover:bg-[var(--bg-secondary)] disabled:opacity-50"
            >
              {urlBusy ? 'Verifying...' : 'Show URL'}
            </button>
            <span className="text-xs text-[var(--text-secondary)]">You&apos;ll be asked to sign in again each time.</span>
            {/* Smaller than Show URL and pushed to the far end, so it isn't hit by mistake (it also asks first). */}
            <button
              onClick={handleForgetUrl}
              disabled={previewMode || urlBusy}
              title="The key keeps working; the portal just stops being able to show its URL"
              className="ml-auto text-[11px] leading-4 px-2 py-0.5 rounded border hover:bg-[var(--bg-secondary)] disabled:opacity-50"
              style={{ borderColor: 'var(--warning)', color: 'var(--warning)' }}
            >
              Forget saved URL
            </button>
          </div>
        ) : savingUrl ? (
          <form onSubmit={handleSaveUrl} className="mt-1 space-y-2">
            <input
              type="password"
              value={pastedUrl}
              onChange={e => setPastedUrl(e.target.value)}
              placeholder="https://mcp.techmavie.digital/.../mcp/usr_..."
              autoComplete="off"
              required
              className="w-full px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-[var(--text)] text-xs"
            />
            <p className="text-xs text-[var(--text-secondary)]">
              Paste this connection&apos;s current MCP URL once (from your MCP client&apos;s settings). It is checked
              against this key, then kept encrypted so Show URL works from now on.
            </p>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={urlBusy}
                className="text-xs px-3 py-1 rounded text-white disabled:opacity-50"
                style={{ backgroundColor: 'var(--primary)' }}
              >
                {urlBusy ? 'Saving...' : 'Save URL'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSavingUrl(false);
                  setPastedUrl('');
                }}
                className="text-xs px-3 py-1 rounded border border-[var(--border)]"
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span className="text-xs text-[var(--text-secondary)]">Not saved: this connection was made before URLs were kept.</span>
            <button
              onClick={() => setSavingUrl(true)}
              disabled={previewMode}
              className="text-xs px-3 py-1 rounded border border-[var(--border)] hover:bg-[var(--bg-secondary)] disabled:opacity-50"
            >
              Save URL
            </button>
          </div>
        )}
        {urlError && <p className="mt-1 text-xs" style={{ color: 'var(--danger)' }}>{urlError}</p>}
      </div>

      {notice && !editing && (
        <p className="mt-3 text-xs" style={{ color: 'var(--success)' }}>{notice}</p>
      )}

      {editing && (
        <ConnectionEditForm
          prefix={connection.key_prefix}
          onCancel={() => setEditing(false)}
          onSaved={message => {
            setEditing(false);
            setNotice(message);
            onUpdated?.();
          }}
        />
      )}

      <div className="mt-3 flex gap-2">
        {!confirmRevoke ? (
          <>
            {!editing && (
              <button
                onClick={() => {
                  setNotice('');
                  setEditing(true);
                }}
                disabled={previewMode}
                className="text-xs px-3 py-1 rounded border border-[var(--border)] hover:bg-[var(--bg-secondary)]"
              >
                Edit
              </button>
            )}
            <button
              onClick={() => setConfirmRevoke(true)}
              disabled={previewMode}
              className="text-xs px-3 py-1 rounded border border-[var(--border)] hover:bg-[var(--bg-secondary)]"
              style={{ color: 'var(--danger)' }}
            >
              {previewMode ? 'Preview' : 'Revoke'}
            </button>
          </>
        ) : (
          <div className="flex gap-2">
            <button
              onClick={handleRevoke}
              disabled={loading}
              className="text-xs px-3 py-1 rounded text-white disabled:opacity-50"
              style={{ backgroundColor: 'var(--danger)' }}
            >
              {loading ? 'Revoking...' : 'Confirm Revoke'}
            </button>
            <button
              onClick={() => setConfirmRevoke(false)}
              className="text-xs px-3 py-1 rounded border border-[var(--border)]"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
