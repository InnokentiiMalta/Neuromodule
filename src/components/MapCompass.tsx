import { useCallback, useEffect, useRef, useState } from 'react';

interface MapCompassProps { angle: number; onChange: (a: number) => void; size?: number; }

const CARDINALS = [
  { label: 'С', deg: 0 }, { label: 'В', deg: 90 },
  { label: 'Ю', deg: 180 }, { label: 'З', deg: 270 },
];

export default function MapCompass({ angle, onChange, size = 76 }: MapCompassProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const angleFromEvent = useCallback((cx: number, cy: number, snap: boolean) => {
    const el = ref.current;
    if (!el) return angle;
    const r = el.getBoundingClientRect();
    const dx = cx - (r.left + r.width / 2);
    const dy = cy - (r.top + r.height / 2);
    let deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
    if (deg < 0) deg += 360;
    deg = snap ? Math.round(deg / 15) * 15 : Math.round(deg);
    return ((deg % 360) + 360) % 360;
  }, [angle]);

  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => onChange(angleFromEvent(e.clientX, e.clientY, e.shiftKey));
    const up = () => setDragging(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [dragging, angleFromEvent, onChange]);

  const ticks = Array.from({ length: 24 }, (_, i) => i * 15);

  return (
    <div className="select-none" style={{ width: size }}>
      <div
        ref={ref}
        role="slider" aria-label="Азимут севера"
        aria-valuemin={0} aria-valuemax={359} aria-valuenow={Math.round(angle)}
        tabIndex={0}
        onPointerDown={(e) => { e.preventDefault(); setDragging(true); onChange(angleFromEvent(e.clientX, e.clientY, e.shiftKey)); }}
        onDoubleClick={() => onChange(0)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') { e.preventDefault(); onChange((angle + 359) % 360); }
          if (e.key === 'ArrowRight') { e.preventDefault(); onChange((angle + 1) % 360); }
          if (e.key === 'Home') { e.preventDefault(); onChange(0); }
        }}
        title="Потяните, чтобы выставить север. Shift — шаг 15°, двойной клик — сброс"
        className={`relative rounded-full cursor-grab active:cursor-grabbing outline-none ${dragging ? 'ring-2 ring-sky-400/70' : 'ring-1 ring-white/10'}`}
        style={{
          width: size, height: size,
          background: 'radial-gradient(circle at 32% 28%, #2b3444 0%, #151b26 55%, #0b0f16 100%)',
          boxShadow: '0 6px 18px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.06)',
        }}
      >
        <svg viewBox="0 0 100 100" className="absolute inset-0 h-full w-full">
          {ticks.map((t) => {
            const major = t % 90 === 0;
            const rad = ((t - 90) * Math.PI) / 180;
            const r1 = major ? 34 : 39;
            return (
              <line key={t}
                x1={50 + r1 * Math.cos(rad)} y1={50 + r1 * Math.sin(rad)}
                x2={50 + 44 * Math.cos(rad)} y2={50 + 44 * Math.sin(rad)}
                stroke={major ? 'rgba(226,232,240,.75)' : 'rgba(148,163,184,.35)'}
                strokeWidth={major ? 1.6 : 0.9} strokeLinecap="round" />
            );
          })}
          <g transform={`rotate(${angle} 50 50)`}>
            {CARDINALS.map((c) => {
              const rad = ((c.deg - 90) * Math.PI) / 180;
              const x = 50 + 27 * Math.cos(rad);
              const y = 50 + 27 * Math.sin(rad);
              return (
                <text key={c.label} x={x} y={y} textAnchor="middle" dominantBaseline="central"
                  fontSize="9" fontWeight="700"
                  fill={c.label === 'С' ? '#f87171' : 'rgba(203,213,225,.8)'}
                  transform={`rotate(${-angle} ${x} ${y})`}>{c.label}</text>
              );
            })}
            <polygon points="50,10 45.5,50 54.5,50" fill="#ef4444" />
            <polygon points="50,90 45.5,50 54.5,50" fill="#e2e8f0" opacity=".85" />
          </g>
          <circle cx="50" cy="50" r="4.2" fill="#0b0f16" stroke="rgba(226,232,240,.6)" strokeWidth="1.2" />
        </svg>
      </div>
      <div className="mt-1 text-center font-mono text-[10px] tabular-nums text-slate-300/90">
        {String(Math.round(angle)).padStart(3, '0')}°
      </div>
    </div>
  );
}