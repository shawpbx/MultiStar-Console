import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Pause, Play, Search } from 'lucide-react';

interface RawLogViewProps {
  rawLines: string[];
  logFile: string;
}

export function RawLogView({ rawLines, logFile }: RawLogViewProps) {
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState('');
  const [frozenLines, setFrozenLines] = useState<string[]>(rawLines);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!paused) {
      setFrozenLines(rawLines);
    }
  }, [rawLines, paused]);

  const visibleLines = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return frozenLines;
    return frozenLines.filter((line) => line.toLowerCase().includes(q));
  }, [frozenLines, filter]);

  useEffect(() => {
    if (!paused) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [visibleLines.length, paused]);

  const handleDownload = () => {
    const blob = new Blob([frozenLines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = logFile.split('/').pop() || 'MMDVM.log';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-100">MMDVM Log Tail</h2>
          <p className="mt-0.5 text-xs font-mono text-slate-400 truncate">
            {logFile || './logs/MMDVM.log'} · {visibleLines.length} lines
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500"
              aria-hidden="true"
            />
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Search log lines..."
              aria-label="Search raw log lines"
              className="w-full h-9 pl-8 pr-3 text-xs bg-[#111722] border border-[#1F2A3C] rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
            />
          </div>

          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-md border border-[#243247] bg-[#111722] text-slate-200 hover:bg-[#192232] transition-colors whitespace-nowrap"
          >
            {paused ? <Play className="h-3.5 w-3.5 text-emerald-400" /> : <Pause className="h-3.5 w-3.5 text-amber-400" />}
            <span>{paused ? 'Resume' : 'Pause'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-md border border-[#243247] bg-[#111722] text-slate-200 hover:bg-[#192232] transition-colors whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5 text-cyan-400" />
            <span>Export .log</span>
          </button>
        </div>
      </div>

      <section className="border border-[#1F2A3C] bg-[#0B1018] rounded-lg overflow-hidden">
        <div className="h-[68vh] overflow-y-auto p-4 font-mono text-xs leading-6">
          {visibleLines.length === 0 ? (
            <p className="text-slate-500 py-8 text-center">No matching log lines in buffer.</p>
          ) : (
            visibleLines.map((line, index) => {
              const isEnd = line.includes('end of');
              const isInfo = line.startsWith('I:');
              const isWarn = line.startsWith('W:') || line.startsWith('E:');
              const colorClass = isWarn
                ? 'text-rose-300'
                : isInfo
                  ? 'text-cyan-300/90'
                  : isEnd
                    ? 'text-slate-200'
                    : 'text-slate-400';
              return (
                <div key={`${index}-${line.slice(0, 24)}`} className={`whitespace-pre-wrap break-all ${colorClass}`}>
                  {line}
                </div>
              );
            })
          )}
          <div ref={bottomRef} />
        </div>
      </section>
    </div>
  );
}
