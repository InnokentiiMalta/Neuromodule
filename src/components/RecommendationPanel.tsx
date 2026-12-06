import { usePredictionSummary } from '../hooks/usePredictionSummary';

interface RecommendationPanelProps {
  onApply?: (resources: { ac: number; al: number; asr: number; personnel: number; stvols: number }) => void;
  resources?: { ac: number; al: number; asr: number; personnel: number };
}

export default function RecommendationPanel({ onApply, resources }: RecommendationPanelProps) {
  const summary = usePredictionSummary();
  const started = (summary.stage ?? 0) >= 1;
  const dash = '—';

  return (
    <div className="px-3 pt-2 pb-1.5 border-b border-gray-700/60 bg-gray-800/40">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-gray-300">
        <span>🕒 {started ? summary.seasonName : dash}</span>
        <span>старт <span className="font-mono">{started ? summary.workTime : dash}</span></span>
        <span>закат <span className="font-mono">{started ? summary.sunsetTime : dash}</span></span>
        <span>рассвет <span className="font-mono">{started ? summary.sunriseTime : dash}</span></span>
        {started ? (
          summary.needsAso
            ? <span className="text-amber-300">💡 Нужен АСО</span>
            : <span className="text-emerald-300/80">☀️ АСО не требуется</span>
        ) : (
          <span className="text-gray-500">АСО —</span>
        )}
      </div>
    </div>
  );
}