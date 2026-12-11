'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { onAuthChange, getIdToken, isFirebaseClientConfigured, linkGoogle, linkGitHub, unlinkProvider, getFirebaseAuth } from '@/lib/firebase';
import Navbar from '@/components/Navbar';
import SubscriptionCard from '@/components/SubscriptionCard';
import ConnectionForm from '@/components/ConnectionForm';
import ConnectionCard from '@/components/ConnectionCard';
import KeyDisplay from '@/components/KeyDisplay';
import LinkedAccounts from '@/components/LinkedAccounts';
import DeleteAccount from '@/components/DeleteAccount';
import {
  addPasskey,
  changeUnverifiedEmail,
  forgetPasskeysOnDevice,
  isPasskeyAccount,
  listPasskeys,
  passkeyErrorMessage,
  refreshEmailVerified,
  removePasskey,
  sendVerificationEmail,
  type PasskeyInfo,
} from '@/lib/passkeys';
import PriceDisplay from '@/components/PriceDisplay';
import CurrencySelector from '@/components/CurrencySelector';
import RatesAttribution from '@/components/RatesAttribution';
import type { User } from 'firebase/auth';

interface Profile {
  email: string;
  display_name: string | null;
  subscription_status: string;
  current_period_end: string | null;
  is_admin: boolean;
  key_count: number;
}

interface KeyMeta {
  key_prefix: string;
  label: string;
  connector_id: string;
  created_at: string;
  last_used: string | null;
  usage_count: number;
  status: string;
  url_saved?: number | boolean;
}

interface NewKey {
  api_key: string;
  label: string;
  connector_id: string;
  usage: { url_example: string; supported_servers: string[] };
}

export default function DashboardPage() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [keys, setKeys] = useState<KeyMeta[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [newKey, setNewKey] = useState<NewKey | null>(null);
  const [hasCreatedConnection, setHasCreatedConnection] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [linkingProvider, setLinkingProvider] = useState<'google' | 'github' | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyInfo[]>([]);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  // After signing up with a passkey: suggest linking Google or GitHub as a backup.
  const [showPasskeyWelcome, setShowPasskeyWelcome] = useState(false);
  // Accounts made with a passkey verify their email (Firebase's link) before they can do anything.
  const [emailVerified, setEmailVerified] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyMessage, setVerifyMessage] = useState('');
  const [changingEmail, setChangingEmail] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const fetchRequestIdRef = useRef(0);
  const router = useRouter();
  const firebaseConfigured = isFirebaseClientConfigured();
  const previewAvailable = process.env.NODE_ENV === 'development' && !firebaseConfigured;

  useEffect(() => {
    if (previewAvailable) {
      const params = new URLSearchParams(window.location.search);
      setPreviewMode(params.get('preview') === '1');
      return;
    }
    setPreviewMode(false);
  }, [previewAvailable]);

  const fetchData = useCallback(async () => {
    const requestId = ++fetchRequestIdRef.current;

    if (previewMode) {
      const previewKeys: KeyMeta[] = [
        {
          key_prefix: 'usr_preview01...a1b2',
          label: 'Main Nextcloud',
          connector_id: 'nextcloud',
          created_at: new Date().toISOString(),
          last_used: new Date().toISOString(),
          usage_count: 24,
          status: 'active',
          url_saved: 1,
        },
        {
          key_prefix: 'usr_preview02...c3d4',
          label: 'Docs Research',
          connector_id: 'exa',
          created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
          last_used: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          usage_count: 8,
          status: 'active',
        },
      ];

      if (requestId !== fetchRequestIdRef.current) return;

      setProfile({
        email: 'preview@techmavie.digital',
        display_name: 'Preview User',
        subscription_status: 'active',
        current_period_end: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
        is_admin: true,
        key_count: 2,
      });
      setKeys(previewKeys);
      setHasCreatedConnection(false);
      setLoading(false);
      return;
    }

    const token = await getIdToken();
    if (!token || requestId !== fetchRequestIdRef.current) return;

    try {
      const syncRes = await fetch('/api/user/sync', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ display_name: user?.displayName }),
      });

      if (requestId !== fetchRequestIdRef.current) return;

      if (syncRes.ok) {
        const { user: userData } = await syncRes.json();
        if (requestId !== fetchRequestIdRef.current) return;
        if (userData) {
          setProfile({
            email: userData.email,
            display_name: userData.display_name,
            subscription_status: userData.subscription_status,
            current_period_end: userData.current_period_end,
            is_admin: userData.is_admin === 1,
            key_count: 0,
          });
        }
      }

      const keysRes = await fetch('/api/connections', {
        headers: { 'Authorization': `Bearer ${token}` },
      });

      if (requestId !== fetchRequestIdRef.current) return;

      if (keysRes.ok) {
        const data = await keysRes.json();
        if (requestId !== fetchRequestIdRef.current) return;

        const nextKeys = data.keys || [];
        const nextUsableKeyCount = nextKeys.filter((key: KeyMeta) => key.status !== 'suspended').length;
        setKeys(nextKeys);

        // Keep the optimistic lock until fresh data confirms the new connection exists.
        if (nextUsableKeyCount > 0) {
          setHasCreatedConnection(false);
        }
      }
    } catch (err) {
      if (requestId === fetchRequestIdRef.current) {
        console.error('Failed to refresh dashboard data:', err);
      }
    }
  }, [previewMode, user]);

  useEffect(() => {
    if (previewMode) {
      void fetchData();
      return;
    }

    const unsub = onAuthChange((u) => {
      setUser(u);
      setLoading(false);
      // In preview (development without Firebase) previewMode is switched on by the effect above, which can
      // run after this one: don't send the preview back to the home page meanwhile.
      const previewRequested = previewAvailable && new URLSearchParams(window.location.search).get('preview') === '1';
      if (!u && !previewRequested) router.push('/');
    });
    return unsub;
  }, [fetchData, previewAvailable, previewMode, router]);

  useEffect(() => {
    if (!previewMode && user) void fetchData();
  }, [previewMode, user, fetchData]);

  const refreshPasskeys = useCallback(async () => {
    try {
      setPasskeys(await listPasskeys());
    } catch {
      // Shown as none; adding one reports its own errors.
    }
  }, []);

  useEffect(() => {
    if (!previewMode && user) void refreshPasskeys();
  }, [previewMode, user, refreshPasskeys]);

  useEffect(() => {
    setEmailVerified(Boolean(user?.emailVerified));
  }, [user]);

  const needsVerification = !previewMode && isPasskeyAccount(user) && !emailVerified;

  // Back from the link in another tab: check again when this tab is focused.
  useEffect(() => {
    if (!needsVerification) return;
    const onFocus = () => {
      void refreshEmailVerified().then(ok => {
        if (ok) {
          setEmailVerified(true);
          void fetchData();
        }
      });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [needsVerification, fetchData]);

  async function handleCheckVerified() {
    setVerifyBusy(true);
    setVerifyMessage('');
    try {
      const ok = await refreshEmailVerified();
      setEmailVerified(ok);
      if (ok) await fetchData();
      else setVerifyMessage('Not verified yet: open the link in the email, then try again.');
    } catch (err) {
      setVerifyMessage((err as Error).message);
    } finally {
      setVerifyBusy(false);
    }
  }

  async function handleResendVerification() {
    if (!user) return;
    setVerifyBusy(true);
    setVerifyMessage('');
    try {
      await sendVerificationEmail(user);
      setVerifyMessage(`Sent again to ${user.email}. Check your spam folder too.`);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      setVerifyMessage(e.code === 'auth/too-many-requests' ? 'Too many emails sent: wait a few minutes, then try again.' : e.message || 'Could not send the email.');
    } finally {
      setVerifyBusy(false);
    }
  }

  async function handleChangeEmail(e: React.FormEvent) {
    e.preventDefault();
    setVerifyBusy(true);
    setVerifyMessage('');
    try {
      await changeUnverifiedEmail(newEmail);
      setChangingEmail(false);
      setNewEmail('');
      setVerifyMessage(`Email changed. We sent a new link to ${newEmail.trim().toLowerCase()}.`);
    } catch (err) {
      setVerifyMessage((err as Error).message);
    } finally {
      setVerifyBusy(false);
    }
  }

  useEffect(() => {
    if (sessionStorage.getItem('passkey-welcome') === '1') {
      sessionStorage.removeItem('passkey-welcome');
      setShowPasskeyWelcome(true);
    }
  }, []);

  async function handleLink(provider: 'google' | 'github') {
    if (!user) return;
    const label = provider === 'google' ? 'Google' : 'GitHub';
    setLinkingProvider(provider);
    setLinkError(null);
    try {
      await (provider === 'google' ? linkGoogle(user) : linkGitHub(user));
      const auth = getFirebaseAuth();
      await auth?.currentUser?.reload();
      setUser(auth?.currentUser ?? null);
      setShowPasskeyWelcome(false);
    } catch (err: unknown) {
      const e = err as { code?: string; message?: string };
      if (e.code === 'auth/credential-already-in-use') {
        setLinkError(`This ${label} account is already linked to another user.`);
      } else if (e.code !== 'auth/popup-closed-by-user') {
        setLinkError(e.message || `Failed to link ${label} account`);
      }
    } finally {
      setLinkingProvider(null);
    }
  }

  async function handleAddPasskey() {
    setPasskeyBusy(true);
    setLinkError(null);
    try {
      await addPasskey();
      await refreshPasskeys();
    } catch (err) {
      setLinkError(passkeyErrorMessage(err));
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function handleRemovePasskey(id: string) {
    if (!window.confirm('Remove this passkey? It will no longer sign in to this account.')) return;
    setPasskeyBusy(true);
    setLinkError(null);
    try {
      await removePasskey(id);
      await forgetPasskeysOnDevice([id]);
      await refreshPasskeys();
    } catch (err) {
      setLinkError((err as Error).message);
    } finally {
      setPasskeyBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-[var(--text-secondary)]">Loading...</p>
      </div>
    );
  }

  if (!user && !previewMode) return null;

  const isSubscribed = profile?.subscription_status === 'active';
  const usableKeyCount = keys.filter(key => key.status !== 'suspended').length;
  const effectiveUsableKeyCount = hasCreatedConnection ? Math.max(usableKeyCount, 1) : usableKeyCount;
  const canAddConnection = isSubscribed || effectiveUsableKeyCount === 0;

  async function handleUpgrade() {
    if (previewMode) return;
    try {
      const token = await getIdToken();
      const res = await fetch('/api/stripe/create-checkout', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (data.url) window.location.href = data.url;
    } catch (err) {
      console.error('Checkout error:', err);
    }
  }

  return (
    <>
      <Navbar />
      <main className="max-w-4xl mx-auto px-6 py-8">
        {needsVerification && user && (
          <div className="mb-6 rounded-lg border-2 p-5 bg-[var(--card)]" style={{ borderColor: 'var(--warning)' }}>
            <h2 className="font-semibold mb-1">{user.email ? 'Verify your email address' : 'Add your email address'}</h2>
            <p className="text-sm text-[var(--text-secondary)] mb-3">
              {user.email ? (
                <>
                  We sent a link to <strong>{user.email}</strong>. Open it to start using MCP Key Service: until then you
                  can&apos;t add connections, show URLs or subscribe.
                </>
              ) : (
                <>
                  Accounts made with a passkey need a verified email address. Add yours and open the link we send to start
                  using MCP Key Service.
                </>
              )}
            </p>
            {changingEmail || !user.email ? (
              <form onSubmit={handleChangeEmail} className="flex flex-wrap gap-2">
                <input
                  type="email"
                  value={newEmail}
                  onChange={e => setNewEmail(e.target.value)}
                  required
                  maxLength={254}
                  placeholder="The right email address"
                  className="flex-1 min-w-[220px] px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-[var(--text)] text-sm"
                />
                <button
                  type="submit"
                  disabled={verifyBusy}
                  className="px-3 py-2 rounded-lg text-sm text-white disabled:opacity-50"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  Save and send link
                </button>
                {user.email && (
                  <button type="button" onClick={() => setChangingEmail(false)} className="px-3 py-2 rounded-lg text-sm border border-[var(--border)]">
                    Cancel
                  </button>
                )}
              </form>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={handleCheckVerified}
                  disabled={verifyBusy}
                  className="px-3 py-2 rounded-lg text-sm text-white disabled:opacity-50"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  {verifyBusy ? 'Checking...' : "I've opened the link"}
                </button>
                <button
                  onClick={handleResendVerification}
                  disabled={verifyBusy}
                  className="px-3 py-2 rounded-lg text-sm border border-[var(--border)] hover:bg-[var(--bg-secondary)] disabled:opacity-50"
                >
                  Send the email again
                </button>
                <button
                  onClick={() => setChangingEmail(true)}
                  disabled={verifyBusy}
                  className="px-3 py-2 rounded-lg text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-secondary)] disabled:opacity-50"
                >
                  Wrong email?
                </button>
              </div>
            )}
            {verifyMessage && <p className="mt-2 text-sm text-[var(--text-secondary)]">{verifyMessage}</p>}
          </div>
        )}

        <div className="flex items-center justify-between mb-6">
          <h1 className="text-2xl font-bold">Dashboard</h1>
          {profile?.is_admin && (
            <a
              href="/admin"
              className="text-sm px-3 py-1 rounded border border-[var(--border)] hover:bg-[var(--bg-secondary)]"
            >
              Admin Panel
            </a>
          )}
        </div>

        <div className="grid gap-6 md:grid-cols-2 mb-8">
          <SubscriptionCard
            status={profile?.subscription_status || 'none'}
            periodEnd={profile?.current_period_end || null}
            previewMode={previewMode}
          />
          <div className="rounded-lg border border-[var(--border)] p-6 bg-[var(--card)]">
            <h3 className="font-semibold mb-2">Connections</h3>
            <p className="text-3xl font-bold">{effectiveUsableKeyCount}</p>
            <p className="text-sm text-[var(--text-secondary)]">active connection{effectiveUsableKeyCount !== 1 ? 's' : ''}</p>
          </div>
        </div>

        {/* Linked Accounts */}
        {user && !previewMode && (
          <LinkedAccounts
            user={user}
            linkingProvider={linkingProvider}
            linkError={linkError}
            onLinkGoogle={() => handleLink('google')}
            onLinkGitHub={() => handleLink('github')}
            onUnlink={async (providerId: string) => {
              if (user.providerData.length + passkeys.length <= 1) {
                setLinkError('You must keep at least one way to sign in (Google, GitHub or a passkey).');
                return;
              }
              setLinkError(null);
              try {
                await unlinkProvider(user, providerId);
                const auth = getFirebaseAuth();
                await auth?.currentUser?.reload();
                setUser(auth?.currentUser ?? null);
              } catch (err: unknown) {
                const e = err as { message?: string };
                setLinkError(e.message || 'Failed to unlink account');
              }
            }}
            passkeys={passkeys}
            passkeyBusy={passkeyBusy}
            onAddPasskey={handleAddPasskey}
            onRemovePasskey={handleRemovePasskey}
          />
        )}

        {/* New Key Display */}
        {newKey && (
          <div className="mb-8">
            <KeyDisplay
              apiKey={newKey.api_key}
              label={newKey.label}
              connectorId={newKey.connector_id}
              usage={newKey.usage}
              onDismiss={() => {
                setNewKey(null);
                void fetchData();
              }}
            />
          </div>
        )}

        {/* Add Connection */}
        {canAddConnection && !needsVerification && (
          <div className="mb-8">
            {!showForm ? (
              <div className="flex items-center gap-3">
                <button
                  onClick={() => setShowForm(true)}
                  className="py-2 px-4 rounded-lg font-medium text-white hover:brightness-110 hover:shadow-md active:scale-[0.98] transition-all duration-200 cursor-pointer"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  + Add Connection
                </button>
                {!isSubscribed && effectiveUsableKeyCount === 0 && (
                  <span className="text-xs text-[var(--text-secondary)]">1 free connection included</span>
                )}
              </div>
            ) : (
              <div className="rounded-lg border border-[var(--border)] p-6 bg-[var(--card)]">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="font-semibold">New Connection</h3>
                  <button
                    onClick={() => setShowForm(false)}
                    className="text-sm text-[var(--text-secondary)]"
                  >
                    Cancel
                  </button>
                </div>
                <ConnectionForm
                  previewMode={previewMode}
                  onCreated={(result) => {
                    setNewKey(result);
                    setShowForm(false);
                    setHasCreatedConnection(true);
                    void fetchData();
                  }}
                  onSubscriptionRequired={() => {
                    setShowForm(false);
                    setShowUpgradeModal(true);
                    void fetchData();
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* Upgrade prompt for free users who have used their free connection */}
        {!isSubscribed && effectiveUsableKeyCount > 0 && !needsVerification && (
          <div className="mb-8">
            <button
              onClick={() => setShowUpgradeModal(true)}
              className="py-2 px-4 rounded-lg font-medium text-white hover:brightness-110 hover:shadow-md active:scale-[0.98] transition-all duration-200 cursor-pointer"
              style={{ backgroundColor: 'var(--primary)' }}
            >
              + Add Connection
            </button>
          </div>
        )}

        {/* Existing Connections */}
        {keys.length > 0 && (
          <div>
            <h3 className="font-semibold mb-3">Your Connections</h3>
            <div className="grid gap-4">
              {keys.map(key => (
                <ConnectionCard
                  key={key.key_prefix}
                  connection={key}
                  previewMode={previewMode}
                  onRevoked={fetchData}
                  onUpdated={fetchData}
                />
              ))}
            </div>
          </div>
        )}

        {effectiveUsableKeyCount === 0 && !showForm && !newKey && (
          <p className="text-center text-[var(--text-secondary)] py-8">
            No connections yet. Click &quot;Add Connection&quot; to get started — your first one is free.
          </p>
        )}

        {previewMode && (
          <p className="mt-8 text-sm text-[var(--text-secondary)]">
            Preview mode is active. Configure `NEXT_PUBLIC_FIREBASE_*` values in `portal/.env.local`
            to enable real sign-in and live data.
          </p>
        )}

        {/* Upgrade Modal */}
        {(user || previewMode) && <DeleteAccount previewMode={previewMode} />}

        {showPasskeyWelcome && user && user.providerData.length === 0 && !needsVerification && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setShowPasskeyWelcome(false)}>
            <div
              className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-8 max-w-md w-full mx-4 shadow-xl"
              onClick={e => e.stopPropagation()}
            >
              <h2 className="text-xl font-bold mb-2">Add a backup way to sign in</h2>
              <p className="text-[var(--text-secondary)] mb-4">
                Your account was created with a passkey. If that passkey is lost (a new phone, a reset device), you
                won&apos;t be able to sign in. Link Google or GitHub now as a backup; you can also add a passkey on
                another device later in Linked Accounts.
              </p>
              {linkError && <p className="text-sm mb-4" style={{ color: 'var(--danger)' }}>{linkError}</p>}
              <div className="flex gap-3 mb-3">
                <button
                  onClick={() => handleLink('google')}
                  disabled={linkingProvider !== null}
                  className="flex-1 py-2 px-4 rounded-lg font-medium border border-[var(--border)] hover:bg-[var(--bg-secondary)] disabled:opacity-50 transition-all duration-200 cursor-pointer"
                >
                  {linkingProvider === 'google' ? 'Linking...' : 'Link Google'}
                </button>
                <button
                  onClick={() => handleLink('github')}
                  disabled={linkingProvider !== null}
                  className="flex-1 py-2 px-4 rounded-lg font-medium border border-[var(--border)] hover:bg-[var(--bg-secondary)] disabled:opacity-50 transition-all duration-200 cursor-pointer"
                >
                  {linkingProvider === 'github' ? 'Linking...' : 'Link GitHub'}
                </button>
              </div>
              <button
                onClick={() => setShowPasskeyWelcome(false)}
                className="w-full py-2 px-4 rounded-lg text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-secondary)] transition-all duration-200 cursor-pointer"
              >
                Not now
              </button>
            </div>
          </div>
        )}

        {showUpgradeModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setShowUpgradeModal(false)}>
            <div
              className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-8 max-w-md w-full mx-4 shadow-xl"
              onClick={e => e.stopPropagation()}
            >
              <h2 className="text-xl font-bold mb-2">Upgrade to add more connections</h2>
              <p className="text-[var(--text-secondary)] mb-6">
                Your free plan includes 1 connection. Subscribe to create unlimited MCP connections.
              </p>
              <div className="flex items-center justify-between mb-2">
                <p className="text-2xl font-bold"><PriceDisplay amountMYR={49} /></p>
                <CurrencySelector />
              </div>
              <RatesAttribution className="mb-2" />
              <p className="text-xs text-[var(--text-secondary)] italic mb-6">
                All subscription charges are in Malaysian Ringgit (RM). Currency conversions are estimates only.
              </p>
              <div className="flex gap-3">
                <button
                  onClick={handleUpgrade}
                  className="flex-1 py-2 px-4 rounded-lg font-medium text-white hover:brightness-110 hover:shadow-md active:scale-[0.98] transition-all duration-200 cursor-pointer"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  Subscribe Now
                </button>
                <button
                  onClick={() => setShowUpgradeModal(false)}
                  className="flex-1 py-2 px-4 rounded-lg font-medium border border-[var(--border)] hover:bg-[var(--bg-secondary)] transition-all duration-200 cursor-pointer"
                >
                  Maybe Later
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </>
  );
}
