import { useMemo, useState } from 'react';

interface MapScaleBarProps {
  scale: number; svgWidthPx: number; metersPerUnit: number;
  onMetersPerUnitChange: (v: number) => void;
  baseWidth?: number; maxBarPx?: number;
  defaultMetersPerUnit: number;
}

function niceMeters(raw: number): number {
  if (!isFinite(raw) || raw <= 0) return 1;
  const base = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / base;
  return (n >= 5 ? 5 : n >= 2 ? 2 : 1) * base;
}

export default function MapScaleBar({
  scale, svgWidthPx, metersPerUnit, onMetersPerUnitChange,
  baseWidth = 1000, maxBarPx = 120, defaultMetersPerUnit,
}: MapScaleBarProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(metersPerUnit));

  const { meters, barPx } = useMemo(() => {
    const w = svgWidthPx > 0 ? svgWidthPx : 1;
    const mPerPx = ((baseWidth / Math.max(scale, 0.0001)) / w) * Math.max(metersPerUnit, 0.0001);
    const target = niceMeters(maxBarPx * mPerPx);
    return { meters: target, barPx: Math.max(24, Math.min(maxBarPx * 1.6, target / mPerPx)) };
  }, [scale, svgWidthPx, metersPerUnit, baseWidth, maxBarPx]);

  const label = meters >= 1000
    ? `${(meters / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} км`
    : `${Math.round(meters)} м`;

  return (
    <div className="pointer-events-auto select-none rounded-md border border-white/10 bg-slate-950/70 px-2.5 py-1.5 shadow-lg backdrop-blur-sm">
      <div className="flex items-end gap-2">
        <div>
          <div className="relative h-2.5" style={{ width: barPx }}>
            <div className="absolute inset-0 flex overflow-hidden rounded-[2px] ring-1 ring-slate-200/50">
              <div className="h-full bg-slate-100" style={{ width: barPx / 2 }} />
              <div className="h-full bg-slate-800" style={{ width: barPx / 2 }} />
            </div>
            <div className="absolute -top-1 left-0 h-4 w-px bg-slate-200/70" />
            <div className="absolute -top-1 right-0 h-4 w-px bg-slate-200/70" />
          </div>
          <div className="mt-1 flex justify-between font-mono text-[9px] tabular-nums text-slate-400" style={{ width: barPx }}>
            <span>0</span><span className="text-slate-200">≈ {label}</span>
          </div>
        </div>
        <div className="pb-0.5 text-[9px] text-slate-500">
          {editing ? (
            <span className="flex items-center gap-1">
              1 ед =
              <input autoFocus type="number" min={0.01} step={0.1} value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => { const v = parseFloat(draft); if (v > 0) onMetersPerUnitChange(v); setEditing(false); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') setEditing(false);
                }}
                className="w-14 rounded border border-slate-600 bg-slate-900 px-1 py-0.5 text-[9px] text-slate-100 outline-none focus:border-sky-500" />
              м
            </span>
          ) : (
            <span className="flex items-center gap-1">
              <button
                onClick={() => { setDraft(String(metersPerUnit)); setEditing(true); }}
                title="Калибровка: сколько метров в одной единице карты"
                className="rounded px-1 py-0.5 hover:bg-white/5 hover:text-slate-300">
                1 ед = {metersPerUnit} м
              </button>
              {metersPerUnit !== defaultMetersPerUnit && (
                <button
                  onClick={() => onMetersPerUnitChange(defaultMetersPerUnit)}
                  title="Вернуть эталонную калибровку карты"
                  className="rounded px-1 py-0.5 text-slate-500 hover:bg-white/5 hover:text-slate-300">
                  ↺
                </button>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}