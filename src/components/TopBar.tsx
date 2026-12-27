import { Menu } from 'lucide-react';
import type { NavTab } from '../types';

interface TopBarProps {
  activeTab: NavTab;
  onOpenMobileMenu: () => void;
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
}: TopBarProps) {
  const inSetup = SETUP_TABS.has(activeTab);

  return (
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
    </header>
  );
}
