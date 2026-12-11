'use client';

import { useEffect, useState } from 'react';
import { getIdToken } from '@/lib/firebase';

// A saved field as the key service describes it: text and URL fields with their value, secrets
// (password fields) only with whether one is saved. Secrets are never sent back to the browser.
interface SavedField {
  key: string;
  label: string;
  type: 'text' | 'url' | 'password';
  required: boolean;
  placeholder?: string;
  helpText?: string;
  saved: boolean;
  value?: string;
}

interface Settings {
  key_prefix: string;
  label: string;
  connector_id: string;
  connector_label: string;
  fields: SavedField[];
}

interface Props {
  prefix: string;
  onCancel: () => void;
  onSaved: (message: string) => void;
}

const inputClass = 'w-full px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-[var(--text)]';

export default function ConnectionEditForm({ prefix, onCancel, onSaved }: Props) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [label, setLabel] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = await getIdToken();
        const res = await fetch(`/api/connections/${encodeURIComponent(prefix)}`, {
          headers: { 'Authorization': `Bearer ${token}` },
        });
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(data.error || 'Could not load this connection');
          return;
        }
        setSettings(data);
        setLabel(data.label);
        // Secrets start empty: left empty, they keep their saved value.
        setValues(Object.fromEntries((data.fields as SavedField[]).map(f => [f.key, f.type === 'password' ? '' : f.value ?? ''])));
      } catch {
        if (!cancelled) setError('Network error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [prefix]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setError('');
    setSaving(true);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/connections/${encodeURIComponent(prefix)}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          label,
          credentials: values,
          clear_fields: Object.keys(removed).filter(key => removed[key]),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Update failed');
        return;
      }
      onSaved(data.message || 'Connection updated.');
    } catch {
      setError('Network error');
    } finally {
      setSaving(false);
    }
  }

  if (!settings) {
    return (
      <div className="mt-3 text-sm text-[var(--text-secondary)]">
        {error ? <p style={{ color: 'var(--danger)' }}>{error}</p> : <p>Loading settings...</p>}
        <button
          type="button"
          onClick={onCancel}
          className="mt-2 text-xs px-3 py-1 rounded border border-[var(--border)]"
        >
          Close
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="mt-4 space-y-4 border-t border-[var(--border)] pt-4">
      <p className="text-xs text-[var(--text-secondary)]">
        Editing {settings.connector_label}. The key and its MCP URLs stay the same. Saved secrets are never shown:
        leave a secret empty to keep it.
      </p>

      <div>
        <label className="block text-sm font-medium mb-1">Connection Label</label>
        <input
          type="text"
          value={label}
          onChange={e => setLabel(e.target.value)}
          maxLength={100}
          required
          className={inputClass}
        />
      </div>

      {settings.fields.map(field => {
        const secret = field.type === 'password';
        const isRemoved = Boolean(removed[field.key]);
        return (
          <div key={field.key}>
            <label className="block text-sm font-medium mb-1">{field.label}</label>
            <input
              type={secret ? 'password' : 'text'}
              value={values[field.key] || ''}
              onChange={e => setValues(prev => ({ ...prev, [field.key]: e.target.value }))}
              placeholder={secret && field.saved ? (isRemoved ? 'Will be removed' : 'Saved. Leave empty to keep it.') : field.placeholder || ''}
              required={field.required && (!secret || !field.saved)}
              disabled={isRemoved}
              autoComplete={secret ? 'new-password' : 'off'}
              className={`${inputClass} disabled:opacity-50`}
            />
            {secret && field.saved && !field.required && (
              <label className="mt-1 flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={isRemoved}
                  onChange={e => {
                    setRemoved(prev => ({ ...prev, [field.key]: e.target.checked }));
                    if (e.target.checked) setValues(prev => ({ ...prev, [field.key]: '' }));
                  }}
                />
                Remove the saved value
              </label>
            )}
            {field.helpText && <p className="mt-1 text-xs text-[var(--text-secondary)]">{field.helpText}</p>}
          </div>
        );
      })}

      {error && <p className="text-sm" style={{ color: 'var(--danger)' }}>{error}</p>}

      <div className="flex gap-2">
        <button
          type="submit"
          disabled={saving}
          className="py-2 px-4 rounded-lg font-medium text-white disabled:opacity-50 hover:brightness-110 transition-all duration-200 cursor-pointer"
          style={{ backgroundColor: 'var(--primary)' }}
        >
          {saving ? 'Saving...' : 'Save changes'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="py-2 px-4 rounded-lg border border-[var(--border)] disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
