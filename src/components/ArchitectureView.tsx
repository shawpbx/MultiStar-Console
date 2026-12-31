import { useEffect, useState } from 'react';
import { Check, Copy, Download, GitBranch, RefreshCw, RotateCw } from 'lucide-react';
import type { ProjectFileItem, SystemUpdateStatus } from '../types';
import { apiFetch } from '../lib/authFetch';

interface ArchitectureViewProps {
  updateState: SystemUpdateStatus | null;
  updateBusy: boolean;
  onGitHubUpdate: () => Promise<void>;
  onCheckUpdate: () => Promise<void>;
}

const DIRECTORY_TREE = `multistarconsole/
├── install.sh                       # Automated native installer for Raspberry Pi 4/5 & Debian 12/13
├── systemd/
│   ├── multistarconsole-nginx.conf  # Nginx HTTPS reverse proxy (port 443 + HTTP->HTTPS redirect)
│   ├── multistarconsole-web.service # FastAPI web dashboard (/run/multistarconsole/web.sock)
│   ├── mmdvmhost.service            # MMDVMHost daemon (user mmdvm, dialout group, stdout log)
│   ├── ysfgateway.service           # YSFGateway (System Fusion reflector gateway)
│   ├── ysfparrot.service            # YSFParrot (Local System Fusion audio echo test server)
│   ├── dgidgateway.service          # DGIdGateway (100-channel System Fusion DG-ID multiplexer)
│   ├── multistar-ysf2dmr@.service   # Per-DG-ID YSF2DMR bridge instance (/etc/mmdvmhost/dgid/)
│   ├── multistar-ysf2p25@.service   # Per-DG-ID YSF2P25 bridge instance (/etc/mmdvmhost/dgid/)
│   ├── multistar-ysf2nxdn@.service  # Per-DG-ID YSF2NXDN bridge instance (/etc/mmdvmhost/dgid/)
│   ├── p25gateway.service           # P25Gateway (APCO Project 25 gateway)
│   ├── nxdngateway.service          # NXDNGateway (NXDN digital voice gateway)
│   └── multistarconsole-mosquitto.conf # Loopback-only 127.0.0.1:1883 MQTT broker for g4klx daemons
├── backend/
│   ├── main.py                      # FastAPI SSE log stream, INI APIs, USB scanner & systemctl
│   ├── ysf_services.py              # YSFParrot & DGIdGateway INI + port-chaining manager
│   ├── port_broker.py               # Central UDP port broker & per-DG-ID bridge INI generator
│   ├── mmdvm_parser.py              # Standard MMDVM-YYYY-MM-DD.log voice header/end parser
│   └── requirements.txt             # fastapi, uvicorn[standard], pydantic
├── config/
│   ├── MMDVM.ini                    # Clean default MMDVMHost config (ZUMspot-USB + local MQTT)
│   ├── YSFGateway.ini               # Clean default YSFGateway config (127.0.0.1:3200/4200)
│   ├── DGIdGateway.ini              # Clean default DGIdGateway config (DG-ID 0 Gateway, DG-ID 1 Parrot)
│   ├── P25Gateway.ini               # Clean default P25Gateway config (127.0.0.1:32010/42020)
│   ├── NXDNGateway.ini              # Clean default NXDNGateway config (127.0.0.1:14020/14021)
│   └── CrossMode.ini                # Clean default Cross-Mode bridges (all disabled)
└── src/                             # Dark-mode web dashboard compiled to dist/ for FastAPI`;

function formatUpdatedAt(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ArchitectureView({
  updateState,
  updateBusy,
  onGitHubUpdate,
  onCheckUpdate,
}: ArchitectureViewProps) {
  const [files, setFiles] = useState<ProjectFileItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>('install.sh');
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  useEffect(() => {
    let active = true;
    apiFetch('/api/project-files')
      .then((r) => r.json())
      .then((data) => {
        if (!active) return;
        const list: ProjectFileItem[] = Array.isArray(data.files) ? data.files : [];
        setFiles(list);
        if (list.length > 0 && !list.some((f) => f.key === selectedKey)) {
          setSelectedKey(list[0].key);
        }
      })
      .catch(() => {
        if (active) setFiles([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const currentFile = files.find((f) => f.key === selectedKey) || files[0];

  const handleCopy = async () => {
    if (!currentFile) return;
    try {
      await navigator.clipboard.writeText(currentFile.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be blocked in restricted iframes
    }
  };

  const handleCheckStatus = async () => {
    setCheckingUpdate(true);
    try {
      await onCheckUpdate();
    } finally {
      setCheckingUpdate(false);
    }
  };

  const statusTone = (() => {
    if (updateBusy || updateState?.status === 'updating') {
      return {
        dot: 'bg-cyan-400 animate-pulse',
        text: 'text-cyan-300',
        label: 'Updating',
        banner: 'bg-cyan-950/25 text-cyan-200 border-cyan-500/25',
      };
    }
    if (updateState?.status === 'error') {
      return {
        dot: 'bg-rose-400',
        text: 'text-rose-300',
        label: 'Error',
        banner: 'bg-rose-950/25 text-rose-200 border-rose-500/25',
      };
    }
    if (updateState?.status === 'completed') {
      return {
        dot: 'bg-emerald-400',
        text: 'text-emerald-300',
        label: 'Updated',
        banner: 'bg-emerald-950/20 text-emerald-200 border-emerald-500/25',
      };
    }
    if (updateState?.updateAvailable) {
      return {
        dot: 'bg-amber-400',
        text: 'text-amber-300',
        label: 'Update Available',
        banner: 'bg-amber-950/20 text-amber-200 border-amber-500/25',
      };
    }
    return {
      dot: 'bg-emerald-500',
      text: 'text-slate-200',
      label: updateState ? 'Up to Date' : 'Ready',
      banner: 'bg-[#0D131D] text-slate-300 border-[#1F2A3C]',
    };
  })();

  return (
    <div className="space-y-6">
      {/* GitHub Update & Live Status */}
      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1F2A3C] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <GitBranch className="h-4 w-4 text-cyan-400 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-100">GitHub Software Update</h2>
            </div>
            <p className="text-xs text-slate-400 mt-0.5 font-mono truncate">
              {updateState?.repoUrl || 'https://github.com/shawpbx/MultiStar-Console.git'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={checkingUpdate || updateBusy}
              onClick={() => void handleCheckStatus()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#0D131D] text-slate-200 hover:bg-[#172030] hover:border-cyan-500/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-slate-400 ${checkingUpdate ? 'animate-spin text-cyan-400' : ''}`} />
              <span>{checkingUpdate ? 'Checking…' : 'Check Status'}</span>
            </button>

            <button
              type="button"
              disabled={updateBusy}
              onClick={() => void onGitHubUpdate()}
              className="inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-medium rounded-md border border-cyan-500/50 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25 hover:border-cyan-400/70 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              {updateBusy ? (
                <RotateCw className="h-3.5 w-3.5 text-cyan-300 animate-spin shrink-0" />
              ) : (
                <Download className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
              )}
              <span>{updateBusy ? 'Updating from GitHub…' : 'GitHub Update'}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#1F2A3C]">
          <div className="px-5 py-3">
            <div className="text-[11px] text-slate-400">Update Status</div>
            <div className="mt-1 flex items-center gap-2">
              <span className={`h-2 w-2 rounded-full shrink-0 ${statusTone.dot}`} aria-hidden="true" />
              <span className={`text-xs font-semibold ${statusTone.text}`}>{statusTone.label}</span>
            </div>
            {updateState?.step && (
              <div className="mt-0.5 font-mono text-[11px] text-slate-500 truncate">
                step: {updateState.step}
              </div>
            )}
          </div>

          <div className="px-5 py-3">
            <div className="text-[11px] text-slate-400">Installed Commit</div>
            <div className="mt-1 font-mono text-xs font-semibold text-slate-200 tabular-nums">
              {updateState?.currentCommit || '—'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              {updateState?.mockMode ? 'Preview simulation' : 'Local repository'}
            </div>
          </div>

          <div className="px-5 py-3">
            <div className="text-[11px] text-slate-400">GitHub Remote</div>
            <div className="mt-1 font-mono text-xs font-semibold text-slate-200 tabular-nums">
              {updateState?.remoteCommit || '—'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              {updateState?.updateAvailable ? 'Newer revision available' : 'origin/main'}
            </div>
          </div>

          <div className="px-5 py-3">
            <div className="text-[11px] text-slate-400">Last Updated</div>
            <div className="mt-1 font-mono text-xs font-semibold text-slate-200 tabular-nums">
              {formatUpdatedAt(updateState?.updatedAt)}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              Preserves /etc/mmdvmhost INIs
            </div>
          </div>
        </div>

        <div className={`px-5 py-2.5 border-t text-xs flex items-center justify-between gap-3 ${statusTone.banner}`}>
          <span className="font-mono text-[11px] leading-relaxed">
            {updateState?.message || 'Ready to pull the latest MultiStarConsole release from GitHub.'}
          </span>
        </div>
      </section>

      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1F2A3C] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Native Linux Installation (Raspberry Pi 4/5 · Debian 12/13)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Compiles MMDVMHost, YSFGateway, YSFParrot, DGIdGateway, P25Gateway &amp; NXDNGateway natively · managed by systemd
            </p>
          </div>
          <code className="font-mono text-xs text-cyan-300 bg-[#0B1018] px-2.5 py-1 rounded border border-[#1F2A3C] whitespace-nowrap">
            sudo bash install.sh
          </code>
        </div>
        <pre className="p-5 font-mono text-xs text-slate-300 overflow-x-auto leading-6 bg-[#0B1018]">
          {DIRECTORY_TREE}
        </pre>
      </section>

      <section className="border border-[#1F2A3C] bg-[#111722] rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-[#1F2A3C] flex flex-wrap items-center justify-between gap-3 bg-[#0D131D]">
          <div className="flex items-center gap-1 overflow-x-auto">
            {files.map((file) => {
              const active = file.key === currentFile?.key;
              return (
                <button
                  key={file.key}
                  type="button"
                  onClick={() => setSelectedKey(file.key)}
                  className={`px-3 py-1.5 font-mono text-xs rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[#1D283A] text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {file.label}
                </button>
              );
            })}
          </div>

          {currentFile && (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#243247] bg-[#131A26] text-slate-200 hover:bg-[#1B2536] transition-colors whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5 text-slate-400" />}
              <span>{copied ? 'Copied' : 'Copy File'}</span>
            </button>
          )}
        </div>

        <div className="h-[58vh] overflow-auto bg-[#0B1018] p-5">
          {loading ? (
            <p className="text-xs text-slate-500 font-mono">Loading source files...</p>
          ) : currentFile ? (
            <pre className="font-mono text-xs text-slate-300 leading-relaxed whitespace-pre">
              {currentFile.content}
            </pre>
          ) : (
            <p className="text-xs text-slate-500">No source files available.</p>
          )}
        </div>
      </section>
    </div>
  );
}
