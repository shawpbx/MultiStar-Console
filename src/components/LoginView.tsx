import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock, Radio, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../lib/authFetch';

export interface AuthSessionResult {
  token: string;
  username: string;
  expiresAt: string | null;
}

interface LoginViewProps {
  needsSetup: boolean;
  httpsActive: boolean;
  defaultUsername: string;
  onAuthenticated: (session: AuthSessionResult) => void;
}

export function LoginView({
  needsSetup,
  httpsActive,
  defaultUsername,
  onAuthenticated,
}: LoginViewProps) {
  const [username, setUsername] = useState(defaultUsername || 'admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isBrowserHttps =
    typeof window !== 'undefined' && window.location.protocol === 'https:';
  const secureTransport = httpsActive || isBrowserHttps;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanUser = username.trim();
    if (!cleanUser) {
      setError('Enter your username.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }
    if (needsSetup) {
      if (password.length < 8) {
        setError('Admin password must be at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: cleanUser, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || (needsSetup ? 'Unable to create admin account.' : 'Invalid username or password.'));
      }
      if (!data.token) {
        throw new Error('Server did not return a session token.');
      }
      onAuthenticated({
        token: String(data.token),
        username: String(data.username || cleanUser),
        expiresAt: data.expiresAt ? String(data.expiresAt) : null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#090D14] text-[#E6EDF5] flex flex-col justify-between px-4 py-10">
      <div className="w-full max-w-md mx-auto my-auto">
        {/* Brand lockup */}
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="h-11 w-11 rounded-lg bg-[#111722] border border-[#1F2A3C] flex items-center justify-center mb-4">
            <Radio className="h-5 w-5 text-cyan-400" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            MultiStarConsole
          </h1>
          <p className="mt-1.5 text-xs text-slate-400 flex items-center justify-center gap-2">
            <span>{secureTransport ? 'HTTPS Encrypted' : 'HTTPS on Port 443'}</span>
            <span aria-hidden="true">·</span>
            <span>Digital Voice Hotspot Console</span>
          </p>
        </div>

        {/* Auth Panel */}
        <section className="bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
          <div className="px-6 py-5 border-b border-[#1F2A3C]">
            <h2 className="text-sm font-semibold text-slate-100">
              {needsSetup ? 'Create Admin Login' : 'Sign In'}
            </h2>
            <p className="mt-1 text-xs text-slate-400 leading-relaxed">
              {needsSetup
                ? 'Set an administrator username and password to protect this hotspot console before first use.'
                : 'Sign in with your station administrator credentials to monitor and manage MMDVMHost.'}
            </p>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="p-6 space-y-4">
            {error && (
              <div
                role="alert"
                className="px-3.5 py-2.5 text-xs text-rose-300 bg-rose-950/35 border border-rose-500/35 rounded-md"
              >
                {error}
              </div>
            )}

            <div>
              <label
                htmlFor="login-username"
                className="block text-xs font-medium text-slate-300 mb-1.5"
              >
                Username
              </label>
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                autoFocus
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
                className="w-full h-10 px-3 text-sm font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 transition-colors"
              />
            </div>

            <div>
              <label
                htmlFor="login-password"
                className="block text-xs font-medium text-slate-300 mb-1.5"
              >
                Password
              </label>
              <div className="relative">
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={needsSetup ? 'new-password' : 'current-password'}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={needsSetup ? 'Minimum 8 characters' : 'Enter password'}
                  className="w-full h-10 pl-3 pr-10 text-sm font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {needsSetup && (
              <div>
                <label
                  htmlFor="login-confirm"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Confirm Password
                </label>
                <input
                  id="login-confirm"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full h-10 px-3 text-sm font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500 transition-colors"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-10 mt-2 inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-md bg-cyan-600/25 border border-cyan-500/50 text-cyan-100 hover:bg-cyan-600/35 disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 whitespace-nowrap"
            >
              <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {submitting
                  ? needsSetup
                    ? 'Creating Account…'
                    : 'Signing In…'
                  : needsSetup
                    ? 'Create Admin Account'
                    : 'Sign In'}
              </span>
            </button>
          </form>

          <div className="px-6 py-3.5 bg-[#0D131D] border-t border-[#1F2A3C] flex items-center gap-2 text-[11px] text-slate-400">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
            <span>
              {secureTransport
                ? 'TLS encryption is active. Credentials are hashed server-side with scrypt.'
                : 'Production Pi installs serve directly over HTTPS (port 443) with HTTP redirect.'}
            </span>
          </div>
        </section>
      </div>

      <footer className="mt-8 text-center text-xs text-slate-500">
        MultiStarConsole · Standard HTTPS Access (Port 443)
      </footer>
    </div>
  );
}
