import React, { useState } from 'react';
import { signIn } from '../lib/portalAuth';

/** Portal sign-in: one support password (PORTAL_ADMIN_PASSWORD on the server). */
export default function LoginPage({ onSignedIn }: { onSignedIn: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await signIn(password);
      onSignedIn();
    } catch (err: any) {
      setError(err?.message || 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-backdrop flex w-full h-screen items-center justify-center text-fg p-6">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-xl border p-6 space-y-5"
        style={{ background: 'var(--surface)', borderColor: 'var(--line-strong)', boxShadow: 'var(--shadow)' }}
      >
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">Omnipos portal</h1>
          <p className="text-sm text-muted">Sign in to manage licenses and backups.</p>
        </div>
        <label className="block">
          <span className="eyebrow block mb-2">Portal password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            autoFocus
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="text-sm" style={{ color: 'var(--bad)' }}>
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary w-full justify-center" disabled={busy || !password}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
