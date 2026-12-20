import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ProjectFileItem } from '../types';

const DIRECTORY_TREE = `multistarconsole/
├── install.sh                       # Automated native installer for Raspberry Pi 4/5 & Debian 12/13
├── systemd/
│   ├── multistarconsole-web.service # FastAPI web dashboard (/opt/multistarconsole/venv, port 8000)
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

export function ArchitectureView() {
  const [files, setFiles] = useState<ProjectFileItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>('install.sh');
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/project-files')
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

  return (
    <div className="space-y-6">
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
