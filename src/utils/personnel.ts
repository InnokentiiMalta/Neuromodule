import { computeCrewComposition } from './crew';

export interface PersonnelDistribution {
  nozzles: number;        // ствольщики
  atVehicle: number;      // у автомобиля
  atBranch: number;       // на разветвлении
  free: number;           // свободные
}

export function distributePersonnel(
  vehicleType: 'ac' | 'asa' | 'aso' | 'train' | 'aux',
  total: number,
  overrideNozzles?: number,
  mainLaid: boolean = true,
  mainLines: number = 1
): PersonnelDistribution {
  const N = Math.max(0, Math.floor(total));

  if (vehicleType === 'train') {
    const capped = Math.min(N, 20);
    const c = computeCrewComposition(vehicleType, capped);
    const lines = Math.max(1, Math.min(4, Math.floor(mainLines)));
    const atBranchCap = mainLaid ? Math.min(lines, Math.max(0, capped - 1)) : 0;
    const maxNoz = Math.max(0, Math.min(3 * lines, capped - 1 - atBranchCap));
    const nozzles = mainLaid
      ? Math.max(0, Math.min(overrideNozzles !== undefined ? overrideNozzles : maxNoz, maxNoz))
      : 0;
    const atBranch = Math.min(lines, nozzles, Math.max(0, capped - 1));
    const atVehicle = c.driver;
    const free = Math.max(0, capped - atVehicle - atBranch - nozzles);
    return { nozzles, atVehicle, atBranch, free };
  }

  const capped = vehicleType === 'aso' || vehicleType === 'aux' ? N : Math.min(N, 6);
  const c = computeCrewComposition(vehicleType, capped);
  const atBranchCap = mainLaid && capped >= 4 ? 1 : 0;
  const maxNoz = Math.max(0, Math.min(c.nozzles, capped - 1 - atBranchCap));
  const nozzles = mainLaid
    ? Math.max(0, Math.min(overrideNozzles !== undefined ? overrideNozzles : maxNoz, maxNoz))
    : 0;
  const atVehicle = c.driver;
  const atBranch = nozzles > 0 ? atBranchCap : 0;
  const free = Math.max(0, capped - nozzles - atVehicle - atBranch) + Math.max(0, N - capped);
  return { nozzles, atVehicle, atBranch, free };
}
