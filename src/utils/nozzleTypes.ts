export interface NozzleType {
  id: string;
  name: string;
  group: 'water' | 'foam' | 'monitor';
  water: number;
  foam: number | null;
  range: number;
  note: string;
}

export const NOZZLE_TYPES: NozzleType[] = [
  { id: 'rs-50', name: 'РС-50', group: 'water', water: 3.6, foam: null, range: 28, note: 'водяной' },
  { id: 'rs-70', name: 'РС-70', group: 'water', water: 7.4, foam: null, range: 32, note: 'водяной' },
  { id: 'rsk-50', name: 'РСК-50', group: 'water', water: 2.7, foam: null, range: 28, note: 'водяной, комбинированный' },
  { id: 'rsp-50', name: 'РСП-50', group: 'water', water: 2.7, foam: null, range: 28, note: 'водяной' },
  { id: 'rsp-70', name: 'РСП-70', group: 'water', water: 7.4, foam: null, range: 32, note: 'водяной' },
  { id: 'rskz-70', name: 'РСКЗ-70', group: 'water', water: 7.4, foam: null, range: 32, note: 'с завесой' },
  { id: 'svp', name: 'СВП', group: 'foam', water: 4.7, foam: 0.3, range: 28, note: 'пена низкой кратности' },
  { id: 'svpp-8', name: 'СВПП-8', group: 'foam', water: 13.16, foam: 0.84, range: 28, note: 'с перекрывным устройством' },
  { id: 'svpe-2', name: 'СВПЭ-2', group: 'foam', water: 4.0, foam: 0.17, range: 15, note: 'с эжектором' },
  { id: 'svpe-4', name: 'СВПЭ-4', group: 'foam', water: 7.9, foam: 0.33, range: 18, note: 'с эжектором' },
  { id: 'svpe-8', name: 'СВПЭ-8', group: 'foam', water: 16.0, foam: 0.66, range: 20, note: 'с эжектором' },
  { id: 'gps-200', name: 'ГПС-200', group: 'foam', water: 1.88, foam: 0.12, range: 10, note: 'пеногенератор' },
  { id: 'gps-600', name: 'ГПС-600', group: 'foam', water: 5.64, foam: 0.36, range: 10, note: 'пеногенератор' },
  { id: 'gps-2000', name: 'ГПС-2000', group: 'foam', water: 18.8, foam: 1.2, range: 13, note: 'пеногенератор' },
  { id: 'ls-p20', name: 'ЛС-П20', group: 'monitor', water: 20, foam: null, range: 60, note: 'лафетный' },
  { id: 'ls-s40', name: 'ЛС-С40', group: 'monitor', water: 40, foam: null, range: 60, note: 'лафетный' },
  { id: 'ls-s60', name: 'ЛС-С60', group: 'monitor', water: 60, foam: null, range: 70, note: 'лафетный' },
];

export const DEFAULT_NOZZLE_TYPE = 'rs-70';

export const nozzleTypeById = (id: string): NozzleType =>
  NOZZLE_TYPES.find(t => t.id === id) ?? NOZZLE_TYPES[1];

export const nozzleTooltip = (t: NozzleType): string =>
  `${t.name} (${t.note})\nРасход воды: ${t.water} л/с\nПенообразователь: ${t.foam === null ? '—' : t.foam + ' л/с'}\nДальность струи: ${t.range} м`;