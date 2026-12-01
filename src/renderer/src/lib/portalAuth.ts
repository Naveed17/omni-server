/**
 * Portal session: the token from POST /api/portal-auth/login is kept in localStorage and added
 * to every same-origin /api/admin and /api/portal-auth request by a small fetch wrapper, so the
 * existing fetch('/api/admin/…') calls need no change. A 401 from those routes signs out.
 */
const TOKEN_KEY = 'omnipos.portal.session';
const LOGOUT_EVENT = 'omnipos:portal-logout';

interface Session {
  token: string;
  expiresAt: string;
}

function readSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null') as Session | null;
    if (s?.token && new Date(s.expiresAt).getTime() > Date.now()) return s;
  } catch {
    /* ignore */
  }
  return null;
}

export function isSignedIn(): boolean {
  return !!readSession();
}

export function signOut(): void {
  localStorage.removeItem(TOKEN_KEY);
  window.dispatchEvent(new Event(LOGOUT_EVENT));
}

export function onSignOut(cb: () => void): () => void {
  window.addEventListener(LOGOUT_EVENT, cb);
  return () => window.removeEventListener(LOGOUT_EVENT, cb);
}

export async function signIn(password: string): Promise<void> {
  const res = await fetch('/api/portal-auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.token) throw new Error(json?.error || json?.message?.error || `Sign-in failed (${res.status})`);
  localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: json.token, expiresAt: json.expiresAt }));
}

function isPortalApi(input: RequestInfo | URL): boolean {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(raw, window.location.origin);
  return url.origin === window.location.origin && (url.pathname.startsWith('/api/admin') || url.pathname === '/api/portal-auth/me');
}

let installed = false;

/** Call once at start-up, before any query runs. */
export function installPortalFetch(): void {
  if (installed) return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isPortalApi(input)) return original(input, init);
    const session = readSession();
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    if (session) headers.set('authorization', `Bearer ${session.token}`);
    const res = await original(input, { ...init, headers });
    if (res.status === 401) signOut();
    return res;
  };
}
