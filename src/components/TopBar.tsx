import { useState, type FormEvent } from 'react';
import { KeyRound, LogOut, Menu, Monitor, X } from 'lucide-react';
import type { NavTab } from '../types';

interface TopBarProps {
  activeTab: NavTab;
  onOpenMobileMenu: () => void;
  onLaunchKiosk?: () => void;
  username?: string | null;
  envPasswordConfigured?: boolean;
  onLogout?: () => void;
  onChangePassword?: (payload: {
    currentPassword: string;
    newPassword: string;
    username?: string;
  }) => Promise<void>;
}

const TAB_LABELS: Record<NavTab, string> = {
  live: 'Live Activity',
  dgid: 'DG-ID & Port Broker',
  config: 'Configuration',
  network: 'Networking & Wi-Fi Hotspot',
  service: 'Service',
  crossmode: 'Cross-Mode',
  beacon: 'LAN Beacon',
  fleet: 'Fleet Control',
  logs: 'Raw Log',
  install: 'Install & System',
};

const SETUP_TABS = new Set<NavTab>(['config', 'network', 'service', 'logs', 'install']);

export function TopBar({
  activeTab,
  onOpenMobileMenu,
  onLaunchKiosk,
  username,
  envPasswordConfigured,
  onLogout,
  onChangePassword,
}: TopBarProps) {
  const inSetup = SETUP_TABS.has(activeTab);
  const [pwModalOpen, setPwModalOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPw, setSavingPw] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!onChangePassword) return;
    setPwError(null);
    if (newPassword.length < 8) {
      setPwError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError('New passwords do not match.');
      return;
    }
    setSavingPw(true);
    try {
      await onChangePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwModalOpen(false);
    } catch (err) {
      setPwError(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setSavingPw(false);
    }
  };

  return (
    <>
      <header className="sticky top-0 z-30 h-14 flex items-center justify-between gap-4 px-5 lg:px-8 bg-[#090D14]/95 backdrop-blur-sm border-b border-[#1F2A3C]">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenMobileMenu}
            aria-label="Open navigation menu"
            className="lg:hidden p-2 -ml-2 text-slate-400 hover:text-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="flex items-center gap-2 text-sm truncate">
            <span className="text-slate-500 hidden sm:inline">MultiStarConsole</span>
            <span className="text-slate-600 hidden sm:inline" aria-hidden="true">
              /
            </span>
            {inSetup && (
              <>
                <span className="text-slate-400 whitespace-nowrap">Setup</span>
                <span className="text-slate-600" aria-hidden="true">
                  /
                </span>
              </>
            )}
            <h1 className="font-semibold text-slate-100 truncate">
              {TAB_LABELS[activeTab]}
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {onLaunchKiosk && (
            <button
              type="button"
              onClick={onLaunchKiosk}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md border border-[#38BDF8]/45 bg-[#38BDF8]/12 text-[#38BDF8] hover:bg-[#38BDF8]/20 hover:text-sky-200 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
            >
              <Monitor className="h-3.5 w-3.5 shrink-0" />
              <span>Launch Kiosk View</span>
            </button>
          )}
          {username && (
            <>
              <span className="hidden sm:inline text-xs font-mono text-slate-400 whitespace-nowrap">
                {username}
              </span>
              {!envPasswordConfigured && onChangePassword && (
                <button
                  type="button"
                  onClick={() => {
                    setPwError(null);
                    setPwModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#111722] text-slate-300 hover:text-slate-100 hover:border-cyan-500/40 transition-colors whitespace-nowrap shrink-0"
                >
                  <KeyRound className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                  <span className="hidden md:inline">Password</span>
                </button>
              )}
              {onLogout && (
                <button
                  type="button"
                  onClick={onLogout}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#111722] text-slate-300 hover:text-rose-200 hover:border-rose-500/40 transition-colors whitespace-nowrap shrink-0"
                >
                  <LogOut className="h-3.5 w-3.5 shrink-0" />
                  <span>Sign Out</span>
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {pwModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Change Admin Password"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs"
        >
          <div className="w-full max-w-sm bg-[#111722] border border-[#1F2A3C] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1F2A3C] flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-100">Change Password</h2>
              <button
                type="button"
                onClick={() => setPwModalOpen(false)}
                aria-label="Close password dialog"
                className="p-1 text-slate-400 hover:text-slate-100 rounded"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handlePasswordSubmit(e)} className="p-5 space-y-3.5">
              {pwError && (
                <div
                  role="alert"
                  className="px-3 py-2 text-xs text-rose-300 bg-rose-950/35 border border-rose-500/35 rounded-md"
                >
                  {pwError}
                </div>
              )}
              <div>
                <label className="block text-xs text-slate-300 mb-1">Current Password</label>
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full h-9 px-3 text-xs font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">New Password (min 8 chars)</label>
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full h-9 px-3 text-xs font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">Confirm New Password</label>
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full h-9 px-3 text-xs font-mono rounded-md bg-[#090D14] border border-[#243247] text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>
              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPwModalOpen(false)}
                  className="px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] text-slate-300 hover:text-slate-100 whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingPw}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-md bg-cyan-600/25 border border-cyan-500/50 text-cyan-100 hover:bg-cyan-600/35 disabled:opacity-50 whitespace-nowrap"
                >
                  {savingPw ? 'Updating…' : 'Update Password'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
