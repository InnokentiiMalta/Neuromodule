export interface TankType { id: string; name: string; water: number; foam: number; }
export const AC_TANK_TYPES: TankType[] = [
  { id: 'ac-10-40', name: 'АЦ-1,0-40', water: 1000, foam: 100 },
  { id: 'ac-20-40', name: 'АЦ-2,0-40', water: 2000, foam: 120 },
  { id: 'ac-25-40', name: 'АЦ-2,5-40', water: 2500, foam: 180 },
  { id: 'ac-40-131', name: 'АЦ-40 (131) мод. 137', water: 2400, foam: 170 },
  { id: 'ac-32-40', name: 'АЦ-3,2-40', water: 3200, foam: 200 },
  { id: 'ac-40-40', name: 'АЦ-4,0-40', water: 4000, foam: 240 },
  { id: 'ac-50-40', name: 'АЦ-5,0-40', water: 5000, foam: 300 },
  { id: 'ac-60-40', name: 'АЦ-6,0-40', water: 6000, foam: 360 },
  { id: 'ac-70-40', name: 'АЦ-7,0-40', water: 7000, foam: 420 },
  { id: 'ac-75-40', name: 'АЦ-7,5-40', water: 7500, foam: 500 },
];
export const DEFAULT_AC_TANK = 'ac-40-131';
export const TRAIN_WATER_MIN_L = 100000;
export const TRAIN_WATER_MAX_L = 200000;
export const tankTypeById = (id: string): TankType =>
  AC_TANK_TYPES.find(t => t.id === id) ?? AC_TANK_TYPES[3];
export const fmtDur = (sec: number): string =>
  !isFinite(sec) ? '∞' : sec < 60 ? `${Math.round(sec)} с` : `${(sec / 60).toFixed(1)} мин`;
