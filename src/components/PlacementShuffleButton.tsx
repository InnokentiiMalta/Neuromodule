import { useCallback, useEffect, useRef, useState } from 'react';

interface PlacementShuffleButtonProps {
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
}

export default function PlacementShuffleButton({ onClick, disabled, active }: PlacementShuffleButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title="Случайный вариант расстановки свободных сил и средств с учетом требований"
      aria-label="Случайный вариант расстановки свободных сил и средств"
      className={`w-6 h-6 flex items-center justify-center rounded border transition-colors disabled:opacity-30 ${
        active
          ? 'border-amber-500/40 bg-amber-900/20 text-amber-300/80 hover:bg-amber-800/30'
          : 'border-gray-600/40 bg-gray-700/30 text-gray-400 hover:bg-gray-600/50 hover:text-gray-200'
      }`}
    >
      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor"
           strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M13.4 8a5.4 5.4 0 0 1-9.2 3.8" />
        <path d="M2.6 8a5.4 5.4 0 0 1 9.2-3.8" />
        <path d="M12.1 2.0v2.3h-2.3" />
        <path d="M3.9 14.0v-2.3h2.3" />
      </svg>
    </button>
  );
}