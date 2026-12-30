import { useState, useCallback, useRef, useMemo, useEffect } from 'react';
import { Wagon, FireSource, Obstacle, Deployment, ToolMode, ObstacleType, AvailableResources, FireUnit, WaterSource, FireTrain } from './types';
import { calculateDeployment, generateDefaultWagons, getIdealResources, getTrainCorridor, distanceToRectContour, HOSE_CORRIDOR_DIST, generatePersonnelPositions } from './utils/deployment';
import html2canvas from 'html2canvas';
import ServerStatus from './components/ServerStatus';
import RecommendationPanel from './components/RecommendationPanel';
import PredictionPanel, { DEFAULT_INITIAL_PARAMS } from './components/PredictionPanel';
import RetrainPanel from './components/RetrainPanel';
import MapCompass from './components/MapCompass';
import MapScaleBar from './components/MapScaleBar';
import PlacementShuffleButton from './components/PlacementShuffleButton';
import { recommendedPlacement, alternativePlacement, circleToPolygon, DEFAULT_CONSTRAINTS } from './utils/placement';
import type { PlacementContext, PlacementUnit, Placed, Footprint } from './utils/placement';
import { APP_VERSION } from './version';
import { Link } from 'react-router-dom';
import { useLocalStorageState } from './hooks/useLocalStorageState';
import { distributePersonnel } from './utils/personnel';
import { computeCrewComposition, seededRandom } from './utils/crew';
import { NOZZLE_TYPES, DEFAULT_NOZZLE_TYPE, nozzleTypeById, nozzleTooltip } from './utils/nozzleTypes';
import { AC_TANK_TYPES, DEFAULT_AC_TANK, TRAIN_WATER_MIN_L, TRAIN_WATER_MAX_L, tankTypeById, fmtDur } from './utils/tankTypes';

const PX_PER_M = 2;

const DEFAULT_ADDITIONAL_PARAMS = {
  Время_локализации_пожара_мин: 0,
  Время_ликвидации_открытого_горения_мин: 0,
  Время_ликвидации_последствий_пожара_мин: 0,
};

function scatterFreePerson(
  seed: string, fireX: number, fireY: number,
  zone: { left: number; right: number; top: number; bottom: number } | null
): { x: number; y: number } {
  const maxR = 150 * PX_PER_M;
  const minGap = 10 * PX_PER_M;
  for (let attempt = 0; attempt < 32; attempt++) {
    const a = seededRandom(`${seed}:${attempt}:a`) * Math.PI * 2;
    const r = Math.sqrt(seededRandom(`${seed}:${attempt}:r`)) * maxR;
    const x = fireX + Math.cos(a) * r;
    const y = fireY + Math.sin(a) * r;
    if (x < 12 || x > 988 || y < 12 || y > 588) continue;
    if (zone) {
      const dx = Math.max(zone.left - x, 0, x - zone.right);
      const dy = Math.max(zone.top - y, 0, y - zone.bottom);
      if (Math.hypot(dx, dy) < minGap) continue;
    } else if (Math.hypot(x - fireX, y - fireY) < minGap) continue;
    return { x, y };
  }
  const a = seededRandom(`${seed}:fallback`) * Math.PI * 2;
  return { x: fireX + Math.cos(a) * maxR * 0.85, y: fireY + Math.sin(a) * maxR * 0.85 };
}

const WAGON_GAP = 6;
const TRACK_Y = 300;
const HOSE_SEGMENT_LENGTH = 40;
const NOZZLE_DISTANCE_FROM_WAGON = 11;
const MIN_NOZZLE_DISTANCE_FROM_FIRE = 6;

const OBSTACLE_DEFAULTS: Record<ObstacleType, { width: number; height: number; label: string; icon: string }> = {
  building: { width: 80, height: 60, label: 'Здание', icon: '🏢' },
  fence: { width: 100, height: 15, label: 'Забор', icon: '🚧' },
  equipment: { width: 40, height: 30, label: 'Техника', icon: '🚜' },
  depot: { width: 90, height: 50, label: 'Депо', icon: '🏭' },
  tree_group: { width: 50, height: 50, label: 'Деревья', icon: '🌲' },
  road: { width: 120, height: 25, label: 'Дорога', icon: '🛤' },
};

const DEFAULT_RESOURCES: AvailableResources = { ac: 2, al: 0, asr: 0, personnel: 12, stvols: 0 };

type WagonType = 'passenger' | 'freight' | 'tank' | 'platform';
const WAGON_TYPE_INFO: Record<WagonType, { label: string; icon: string; color: string }> = {
  passenger: { label: 'Пассажирский', icon: '🚃', color: '#3a4a5a' },
  freight: { label: 'Грузовой', icon: '📦', color: '#5a4a3a' },
  tank: { label: 'Цистерна', icon: '🛢', color: '#3a5a35' },
  platform: { label: 'Платформа', icon: '🚛', color: '#4a4a4a' },
};

interface ManualUnit extends FireUnit {
  division: string;
  ptvDeployed: boolean;
  nozzles?: number;
}

interface DragState {
  type: 'unit' | 'nozzle' | 'obstacle' | 'branch' | 'firefighter' | 'personnel' | 'pump' | 'trainBranch' | 'trainBranchAbove' | 'trainBranchBelow' | 'trainFirefighter' | 'freePerson';
  id: string;
  unitId?: string;
  offsetX: number;
  offsetY: number;
}

interface CustomPositions {
  [unitId: string]: {
    branchPoint?: { x: number; y: number };
    nozzles?: Array<{ x: number; y: number }>;
    trainBranchAbove?: { x: number; y: number };
    trainBranchBelow?: { x: number; y: number };
    trainNozzles?: Array<{ x: number; y: number }>;
    freePersons?: Array<{ x: number; y: number }>;
  };
}

interface SelectedElement {
  type: 'unit' | 'obstacle' | 'firefighter' | 'branch';
  id: string;
  unitId?: string;
  startX: number;
  startY: number;
}

interface SelectionBox {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

function findShortestPath(
  fromX: number, fromY: number, toX: number, toY: number,
  wagons: Wagon[], obstacles: Obstacle[]
): Array<{ x: number; y: number }> {
  const directClear = !lineCrossesBlockingObstacle(fromX, fromY, toX, toY, obstacles, wagons, 3);
  if (directClear) {
    return [{ x: fromX, y: fromY }, { x: toX, y: toY }];
  }

  const dx = toX - fromX;
  const dy = toY - fromY;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len === 0) return [{ x: fromX, y: fromY }];

  const perpX = -dy / len;
  const perpY = dx / len;

  for (let offset = 20; offset <= 500; offset += 10) {
    for (const sign of [1, -1]) {
      const midX = (fromX + toX) / 2 + perpX * offset * sign;
      const midY = (fromY + toY) / 2 + perpY * offset * sign;

      if (midX < 5 || midX > 995 || midY < 5 || midY > 595) continue;
      if (isPointInBlockingObstacle(midX, midY, obstacles, wagons)) continue;

      if (!lineCrossesBlockingObstacle(fromX, fromY, midX, midY, obstacles, wagons, 3) &&
          !lineCrossesBlockingObstacle(midX, midY, toX, toY, obstacles, wagons, 3)) {
        return [{ x: fromX, y: fromY }, { x: midX, y: midY }, { x: toX, y: toY }];
      }
    }
  }

  return [{ x: fromX, y: fromY }, { x: toX, y: toY }];
}

function lineCrossesBlockingObstacle(
  x1: number, y1: number, x2: number, y2: number,
  obstacles: Obstacle[], wagons: Wagon[], margin: number = 0
): boolean {
  for (const obs of obstacles) {
    if (obs.type === 'road' || obs.type === 'tree_group') continue;
    if (lineIntersectsRect(x1, y1, x2, y2, obs.x, obs.y, obs.width, obs.height, margin)) {
      return true;
    }
  }
  for (const wagon of wagons) {
    if (lineIntersectsRect(x1, y1, x2, y2, wagon.x, wagon.y, wagon.width, wagon.height, margin)) {
      return true;
    }
  }
  return false;
}

function lineIntersectsRect(
  x1: number, y1: number, x2: number, y2: number,
  rx: number, ry: number, rw: number, rh: number, margin: number = 0
): boolean {
  // Расширенный прямоугольник
  const left = rx - margin;
  const right = rx + rw + margin;
  const top = ry - margin;
  const bottom = ry + rh + margin;

  // Если хотя бы один из концов отрезка внутри — пересекает
  const p1Inside = x1 >= left && x1 <= right && y1 >= top && y1 <= bottom;
  const p2Inside = x2 >= left && x2 <= right && y2 >= top && y2 <= bottom;
  if (p1Inside || p2Inside) return true;

  // Проверка пересечения двух отрезков (векторным произведением)
  const segmentsIntersect = (
    ax: number, ay: number, bx: number, by: number,
    cx: number, cy: number, dx: number, dy: number
  ): boolean => {
    const d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    const d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    const d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
           ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  };

  // Проверяем 4 стороны прямоугольника
  return (
    segmentsIntersect(x1, y1, x2, y2, left, top, right, top) ||
    segmentsIntersect(x1, y1, x2, y2, right, top, right, bottom) ||
    segmentsIntersect(x1, y1, x2, y2, right, bottom, left, bottom) ||
    segmentsIntersect(x1, y1, x2, y2, left, bottom, left, top)
  );
}
function isPointInBlockingObstacle(x: number, y: number, obstacles: Obstacle[], wagons: Wagon[]): boolean {
  for (const obs of obstacles) {
    if (obs.type === 'road' || obs.type === 'tree_group' || obs.type === 'equipment') continue;
    if (x >= obs.x && x <= obs.x + obs.width && y >= obs.y && y <= obs.y + obs.height) {
      return true;
    }
  }
  for (const wagon of wagons) {
    if (x >= wagon.x && x <= wagon.x + wagon.width && y >= wagon.y && y <= wagon.y + wagon.height) {
      return true;
    }
  }
  return false;
}

function getFireTruckPoints(x: number, y: number, angle: number): string {
  const truckLength = 16;
  const truckWidth = 5;

  const normalizedAngle = ((angle % 360) + 360) % 360;
  const isCabinRight = normalizedAngle < 90 || normalizedAngle > 270;

  let points: Array<{x: number, y: number}>;

  if (isCabinRight) {
    points = [
      { x: x - truckLength/2, y: y - truckWidth/2 },
      { x: x - truckLength/2, y: y + truckWidth/2 },
      { x: x + truckLength/2 - 2, y: y + truckWidth/2 },
      { x: x + truckLength/2 + 2, y: y },
      { x: x + truckLength/2 - 2, y: y - truckWidth/2 },
    ];
  } else {
    points = [
      { x: x - truckLength/2 - 2, y: y },
      { x: x - truckLength/2 + 2, y: y + truckWidth/2 },
      { x: x + truckLength/2, y: y + truckWidth/2 },
      { x: x + truckLength/2, y: y - truckWidth/2 },
      { x: x - truckLength/2 + 2, y: y - truckWidth/2 },
    ];
  }

  return points.map(p => `${p.x},${p.y}`).join(' ');
}

function getPumpPosition(unitX: number, unitY: number, unitWidth: number, unitHeight: number, angle: number): { x: number; y: number } {
  const truckLength = 16;

  const centerX = unitX + unitWidth / 2;
  const centerY = unitY + unitHeight / 2;

  const normalizedAngle = ((angle % 360) + 360) % 360;

  if (normalizedAngle >= 315 || normalizedAngle < 45) {
    return { x: centerX + truckLength / 2 - 1, y: centerY };
  } else if (normalizedAngle >= 45 && normalizedAngle < 135) {
    return { x: centerX, y: centerY + 2 };
  } else if (normalizedAngle >= 135 && normalizedAngle < 225) {
    return { x: centerX - truckLength / 2 + 1, y: centerY };
  } else {
    return { x: centerX, y: centerY - 2 };
  }
}

function routeHoseAlongCorridor(
  unitX: number, unitY: number, unitWidth: number, unitHeight: number,
  fireX: number, fireY: number,
  wagons: Wagon[], obstacles: Obstacle[],
  customBranchPoint?: { x: number; y: number },
  customNozzles?: Array<{ x: number; y: number }>,
  unitAngle?: number,
  customPumpPos?: { x: number; y: number },
  sideInfo?: { startIdx: number; total: number; nozzlesCount: number },
  overrideNozzles?: number,
  fireSpread?: { left: number; right: number; y: number; height: number } | null,
  nozzleIndexOffset: number = 0,
  totalNozzlesAcrossAllUnits: number = 0,
  mainLaid: boolean = true
): { path: Array<{ x: number; y: number }>; branchPoint: { x: number; y: number }; nozzles: Array<{ x: number; y: number }>; branchConnections: Array<{ x: number; y: number }>; branchPaths: Array<Array<{ x: number; y: number }>> } {
  const unitCenterX = unitX + unitWidth / 2;
  const unitCenterY = unitY + unitHeight / 2;

  // Если стволов нет, не рисуем рукава и разветвления
  const finalNozzlesCount = overrideNozzles ?? sideInfo?.nozzlesCount ?? 2;
  console.log('ROUTE HOSE', 'override:', overrideNozzles, 'sideInfo:', sideInfo?.nozzlesCount, 'nozzlesCount:', finalNozzlesCount, 'customNozzles:', customNozzles?.length);

  if (!mainLaid) {
    return { path: [], branchPoint: { x: unitX, y: unitY }, nozzles: [], branchConnections: [], branchPaths: [] };
  }

  const pumpPos = customPumpPos || (unitAngle !== undefined ? getPumpPosition(unitX, unitY, unitWidth, unitHeight, unitAngle) : { x: unitCenterX, y: unitCenterY });

  const angleToFire = Math.atan2(fireY - pumpPos.y, fireX - pumpPos.x);
  const distToFire = Math.sqrt((pumpPos.x - fireX) ** 2 + (pumpPos.y - fireY) ** 2);
  const TRACK_TOP = 298;
  const TRACK_BOTTOM = 302;
  const MIN_BRANCH_DISTANCE_FROM_TRACKS = 60;
  const MAX_BRANCH_DISTANCE_FROM_UNIT = 80;

  let branchX: number, branchY: number;
  if (customBranchPoint) {
    branchX = customBranchPoint.x;
    branchY = customBranchPoint.y;
  } else {
    const branchDist = Math.min(distToFire * 0.7, MAX_BRANCH_DISTANCE_FROM_UNIT);
    branchX = pumpPos.x + Math.cos(angleToFire) * branchDist;
    branchY = pumpPos.y + Math.sin(angleToFire) * branchDist;
    
    const unitAboveTracks = unitCenterY < TRACK_TOP;
    
    if (unitAboveTracks) {
      const minY = TRACK_TOP - MIN_BRANCH_DISTANCE_FROM_TRACKS;
      if (branchY > minY) {
        branchY = minY;
      }
    } else {
      const maxY = TRACK_BOTTOM + MIN_BRANCH_DISTANCE_FROM_TRACKS;
      if (branchY < maxY) {
        branchY = maxY;
      }
    }
    
    const distToPump = Math.sqrt((branchX - pumpPos.x) ** 2 + (branchY - pumpPos.y) ** 2);
    if (distToPump > MAX_BRANCH_DISTANCE_FROM_UNIT) {
      const scale = MAX_BRANCH_DISTANCE_FROM_UNIT / distToPump;
      branchX = pumpPos.x + (branchX - pumpPos.x) * scale;
      branchY = pumpPos.y + (branchY - pumpPos.y) * scale;
    }

    // Если branchPoint попал в препятствие или вагон — сдвигаем его в сторону вдоль перпендикуляра
    const isBranchBlocked = (bx: number, by: number): boolean => {
      for (const obs of obstacles) {
        if (obs.type === 'road' || obs.type === 'tree_group') continue;
        if (bx >= obs.x - 4 && bx <= obs.x + obs.width + 4 &&
            by >= obs.y - 4 && by <= obs.y + obs.height + 4) return true;
      }
      for (const w of wagons) {
        if (bx >= w.x - 4 && bx <= w.x + w.width + 4 &&
            by >= w.y - 4 && by <= w.y + w.height + 4) return true;
      }
      return false;
    };

    if (isBranchBlocked(branchX, branchY)) {
      // Пробуем сдвинуть перпендикулярно направлению к очагу
      const perpX = -Math.sin(angleToFire);
      const perpY = Math.cos(angleToFire);
      let found = false;
      for (let step = 15; step <= 300 && !found; step += 15) {
        for (const sign of [1, -1]) {
          const tryX = branchX + perpX * step * sign;
          const tryY = branchY + perpY * step * sign;
          if (tryX < 20 || tryX > 980 || tryY < 20 || tryY > 580) continue;
          if (!isBranchBlocked(tryX, tryY)) {
            branchX = tryX;
            branchY = tryY;
            found = true;
            break;
          }
        }
      }
    }
  }
  const path = findShortestPath(pumpPos.x, pumpPos.y, branchX, branchY, wagons, obstacles);

  if (finalNozzlesCount === 0) {
    return { path, branchPoint: { x: branchX, y: branchY }, nozzles: [], branchConnections: [], branchPaths: [] };
  }

  const MIN_DISTANCE_FROM_TRACKS = 6;
  const unitAboveTracks = unitCenterY < TRACK_TOP;

  const defaultNozzles: Array<{ x: number; y: number }> = [];

  const SPACING = 20;
  const startIdx = sideInfo?.startIdx ?? 0;
  const totalPositions = sideInfo?.total ?? 2;
  const nozzlesCount = overrideNozzles ?? sideInfo?.nozzlesCount ?? 2;

  const startOffset = -((totalPositions - 1) * SPACING) / 2;

  let baseY = fireY;
  if (unitAboveTracks) {
    const minY = TRACK_TOP - MIN_DISTANCE_FROM_TRACKS;
    baseY = Math.min(baseY, minY);
  } else {
    const maxY = TRACK_BOTTOM + MIN_DISTANCE_FROM_TRACKS;
    baseY = Math.max(baseY, maxY);
  }

  if (fireSpread) {
    console.log('HOSE_DEBUG', 'unit:', unitX, unitY, 'nozzlesCount:', nozzlesCount, 'offset:', nozzleIndexOffset, 'total:', totalNozzlesAcrossAllUnits);
    const isUnitAbove = unitY < fireSpread.y;
    const targetY = isUnitAbove
      ? fireSpread.y - 15
      : fireSpread.y + fireSpread.height + 15;

    const total = totalNozzlesAcrossAllUnits || nozzlesCount;
    const step = (fireSpread.right - fireSpread.left) / Math.max(1, total - 1);

    for (let i = 0; i < nozzlesCount; i++) {
      const globalIdx = (nozzleIndexOffset || 0) + i;
      const currentTargetX = fireSpread.left + step * globalIdx;
      defaultNozzles.push({ x: currentTargetX, y: targetY });
    }
  } else {
  // Старая логика (если нет зоны пожара)
  const targetStartX = fireX;
  const targetEndX = fireX;
  const targetStep = 0;
  for (let i = 0; i < nozzlesCount; i++) {
    defaultNozzles.push({ x: targetStartX + targetStep * i, y: baseY });
  }
}

  for (let i = 0; i < defaultNozzles.length; i++) {
    let nozzleX = defaultNozzles[i].x;
    let nozzleY = defaultNozzles[i].y;

    const distToFireCheck = Math.sqrt((nozzleX - fireX) ** 2 + (nozzleY - fireY) ** 2);
    if (distToFireCheck < MIN_NOZZLE_DISTANCE_FROM_FIRE) {
      const angle = Math.atan2(nozzleY - fireY, nozzleX - fireX);
      nozzleX = fireX + Math.cos(angle) * (MIN_NOZZLE_DISTANCE_FROM_FIRE + 2);
      nozzleY = fireY + Math.sin(angle) * (MIN_NOZZLE_DISTANCE_FROM_FIRE + 2);
    }

    for (let attempt = 0; attempt < 10; attempt++) {
      let tooClose = false;
      for (const wagon of wagons) {
        const dist = distanceToRectContour(nozzleX, nozzleY, wagon.x, wagon.y, wagon.width, wagon.height);
        if (dist < NOZZLE_DISTANCE_FROM_WAGON) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) break;
      const angle = Math.atan2(nozzleY - fireY, nozzleX - fireX);
      const currentDist = Math.sqrt((nozzleX - fireX) ** 2 + (nozzleY - fireY) ** 2);
      nozzleX = fireX + Math.cos(angle) * (currentDist + 3);
      nozzleY = fireY + Math.sin(angle) * (currentDist + 3);
    }

    defaultNozzles[i] = { x: nozzleX, y: nozzleY };
  }

  // Используем старые координаты, ТОЛЬКО если их количество совпадает с расчетным.
  // Если пользователь изменил экипаж (или мы расставили силы заново), берем новые расчетные координаты.
  const useCustomNozzles = customNozzles && customNozzles.length === nozzlesCount;
  const nozzles = useCustomNozzles ? customNozzles : defaultNozzles;

  const MIN_DISTANCE_BETWEEN_NOZZLES = 8;
  if (nozzles.length >= 2) {
    for (let iteration = 0; iteration < 5; iteration++) {
      for (let i = 0; i < nozzles.length; i++) {
        for (let j = i + 1; j < nozzles.length; j++) {
          const dist = Math.sqrt((nozzles[i].x - nozzles[j].x) ** 2 + (nozzles[i].y - nozzles[j].y) ** 2);
          if (dist < MIN_DISTANCE_BETWEEN_NOZZLES) {
            const angle = Math.atan2(nozzles[j].y - nozzles[i].y, nozzles[j].x - nozzles[i].x);
            const moveDist = (MIN_DISTANCE_BETWEEN_NOZZLES - dist) / 2 + 1;
            nozzles[i].x -= Math.cos(angle) * moveDist;
            nozzles[i].y -= Math.sin(angle) * moveDist;
            nozzles[j].x += Math.cos(angle) * moveDist;
            nozzles[j].y += Math.sin(angle) * moveDist;
          }
        }
      }
    }
  }

  const branchConnections: Array<{ x: number; y: number }> = [];
  const branchPaths: Array<Array<{ x: number; y: number }>> = [];
  const HOSE_SEGMENT_LENGTH = 40;
  
  for (const nozzle of nozzles) {
    // Строим путь с обходом препятствий от разветвления к ствольщику
    const bp = findShortestPath(branchX, branchY, nozzle.x, nozzle.y, wagons, obstacles);
    branchPaths.push(bp);
    
    // Считаем стыки рукавов вдоль этого пути
    let totalDist = 0;
    for (let i = 0; i < bp.length - 1; i++) {
      const p1 = bp[i];
      const p2 = bp[i + 1];
      const segLen = Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2);
      if (segLen === 0) continue;
      const segDx = (p2.x - p1.x) / segLen;
      const segDy = (p2.y - p1.y) / segLen;
      
      let segDist = 0;
      while (segDist < segLen) {
        const nextConnDist = Math.ceil((totalDist + segDist) / HOSE_SEGMENT_LENGTH) * HOSE_SEGMENT_LENGTH;
        const distInSeg = nextConnDist - totalDist;
        if (distInSeg > segLen) break;
        if (distInSeg > 0) {
          branchConnections.push({
            x: p1.x + segDx * distInSeg,
            y: p1.y + segDy * distInSeg
          }
          );
        }
        segDist = distInSeg + 1;
      }
      totalDist += segLen;
    }
  }
  
  return { path, branchPoint: { x: branchX, y: branchY }, nozzles, branchConnections, branchPaths };}

const METERS_PER_UNIT = 0.5;

const fmtFlow = (v: number) => Number(v.toFixed(2)).toString();

function SectionHeader({ title, collapsed, onToggle, right, hint }: {
  title: string; collapsed: boolean; onToggle: () => void; right?: React.ReactNode; hint?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-1">
      <button type="button" onClick={onToggle} aria-expanded={!collapsed} title={hint}
        className="flex-1 flex items-center gap-1.5 text-left group min-w-0">
        <span className={`text-[8px] text-sky-400/70 transition-transform duration-200 ${collapsed ? '' : 'rotate-90'}`}>▶</span>
        <span className="text-[10px] font-semibold text-gray-300 group-hover:text-white transition-colors truncate">{title}</span>
      </button>
      {right}
    </div>
  );
}

export default function App() {
  const [wagons, setWagons] = useLocalStorageState<Wagon[]>('map_wagons', generateDefaultWagons());
  const [fireSource, setFireSource] = useLocalStorageState<FireSource | null>('map_fireSource', null);
  const [obstacles, setObstacles] = useLocalStorageState<Obstacle[]>('map_obstacles', []);
  const [toolMode, setToolMode] = useState<ToolMode>('none');
  const [obstacleType, setObstacleType] = useState<ObstacleType>('building');
  const [fireIntensity, setFireIntensity] = useState<'low' | 'medium' | 'high'>('medium');
  const [fireType, setFireType] = useState<'wagon_body' | 'tank' | 'undercarriage' | 'cargo'>('wagon_body');
  const [deployment, setDeployment] = useLocalStorageState<Deployment | null>('map_deployment', null);
  const [manualUnits, setManualUnits] = useLocalStorageState<ManualUnit[]>('map_manualUnits', []);
  const hasRolePlacement = manualUnits.some(u => u.role === 'Рекомендовано ML' || u.role === 'Фактические силы');
  const [mainLaidMap, setMainLaidMap] = useLocalStorageState<Record<string, boolean>>('map_mainLaid', {});
  const isMainLaid = (id: string) => mainLaidMap[id] !== false;
  const setMainLaid = (id: string, v: boolean) => setMainLaidMap(prev => ({ ...prev, [id]: v }));
  const [nozzleTypeMap, setNozzleTypeMap] = useLocalStorageState<Record<string, string>>('map_nozzleTypes', {});
  const nozzleTypeOf = (unitId: string, idx: number) =>
    nozzleTypeById(nozzleTypeMap[`${unitId}:${idx}`] ?? DEFAULT_NOZZLE_TYPE);
  const foamActive = (ownerId: string, idx: number) =>
    nozzleTypeOf(ownerId, idx).group === 'foam' &&
    tankOf(ownerId, fireTrains.some(t => t.id === ownerId)).foam > 0;
  const selectPersonOwner = (ownerId?: string) => {
    if (!ownerId) return;
    if (fireTrains.some(t => t.id === ownerId)) {
      setSelectedFireTrainId(ownerId);
      setSelectedUnitId(null);
    } else {
      setSelectedUnitId(ownerId);
      setSelectedFireTrainId(null);
    }
    setSelectedWagonId(null);
  };
  const unitsToRender = useMemo(() => {
    const laysHose = (u: { type: string }) => u.type !== 'aso' && u.type !== 'aux';
    const manualReady = manualUnits.filter(u => laysHose(u) && isMainLaid(u.id));
    const deployReady = (deployment?.units || [])
      .filter(laysHose)
      .map(u => ({ ...u, nozzles: u.nozzles ?? distributePersonnel(u.type as 'ac' | 'asa' | 'aso' | 'train' | 'aux', u.personnel, undefined, isMainLaid(u.id)).nozzles }))
      .filter(u => isMainLaid(u.id));
    const baseUnits = hasRolePlacement ? manualReady : [...deployReady, ...manualReady];
    const total = baseUnits.reduce((sum, u) => sum + ((u as any).nozzles || 0), 0);
    let offset = 0;
    return baseUnits.map(unit => {
      const currentOffset = offset;
      offset += ((unit as any).nozzles || 0);
      return { unit, offset: currentOffset, total };
    });
  }, [manualUnits, deployment, mainLaidMap]);
  const hasManualPlacement = manualUnits.length > 0;
  const [placingUnit, setPlacingUnit] = useState<FireUnit['type'] | null>(null);
  const [rightPanelTab, setRightPanelTab] = useState<'map' | 'training'>('map');
  const [resetCounter, setResetCounter] = useState(0);
  const [panelResetKey, setPanelResetKey] = useState(0);
  const [fireTrains, setFireTrains] = useLocalStorageState<FireTrain[]>('map_fireTrains', []);
  const [selectedFireTrainId, setSelectedFireTrainId] = useState<string | null>(null);
  const [fireTrainPTW, setFireTrainPTW] = useLocalStorageState<Record<string, boolean>>('map_fireTrainPTW', {});
  const [trainBranchPos, setTrainBranchPos] = useLocalStorageState<Record<string, { x: number; y: number }>>('map_trainBranchPos', {});
  const [trainMainLines, setTrainMainLines] = useLocalStorageState<Record<string, number>>('map_trainMainLines', {});
  const [trainNozzles, setTrainNozzles] = useLocalStorageState<Record<string, number>>('map_trainNozzles', {});
  const [unitTank, setUnitTank] = useLocalStorageState<Record<string, { typeId: string; water: number; foam: number }>>('map_unitTank', {});
  const [trainWarn, setTrainWarn] = useState<string | null>(null);
  const linesOf = (id: string) => Math.max(1, Math.min(4, trainMainLines[id] ?? 2));
  const tankOf = (id: string, isTrain: boolean) => {
    const s = unitTank[id];
    if (s) return s;
    if (isTrain) return { typeId: 'train', water: TRAIN_WATER_MIN_L, foam: 0 };
    const t = tankTypeById(DEFAULT_AC_TANK);
    return { typeId: t.id, water: t.water, foam: t.foam };
  };
  const setTank = (id: string, patch: Partial<{ typeId: string; water: number; foam: number }>) =>
    setUnitTank(prev => ({ ...prev, [id]: { ...tankOf(id, fireTrains.some(t => t.id === id)), ...patch } }));
  const nearSource = (u: { x: number; y: number }) =>
    waterSources.some(w => Math.hypot(u.x - w.x, u.y - w.y) <= 10 / metersPerUnit);
  const onSourceOf = (u: { id: string; x: number; y: number }) =>
    nearSource(u) && onSourceMap[u.id] !== false;
  const [predInitialParams, setPredInitialParams] = useLocalStorageState<any>('prediction_initialParams', DEFAULT_INITIAL_PARAMS);
  const [predCurrentActuals] = useLocalStorageState<{ stvols: number }>('prediction_currentActuals', { stvols: 0 });
  const totalStvols = predCurrentActuals?.stvols ?? 0;
  const [predAdditionalParams, setPredAdditionalParams] = useLocalStorageState<any>('prediction_additionalParams', DEFAULT_ADDITIONAL_PARAMS);
  const [predCurrentStage, setPredCurrentStage] = useLocalStorageState<number>('prediction_currentStage', 0);
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [selectedNozzle, setSelectedNozzle] = useState<{ unitId: string; idx: number } | null>(null);
  const [selectedFreePerson, setSelectedFreePerson] = useState<{ unitId: string; idx: number } | null>(null);
  const highlightedUnitId = selectedUnitId ?? selectedFreePerson?.unitId ?? selectedNozzle?.unitId ?? null;
  const unitRowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const nozzleRowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [selectedWagonId, setSelectedWagonId] = useState<number | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [customPumpPositions, setCustomPumpPositions] = useLocalStorageState<Record<string, { x: number; y: number }>>('map_customPumpPositions', {});
  const [showHelp, setShowHelp] = useState(false);
  const [showResources, setShowResources] = useState(false);
  const [showAddTechMenu, setShowAddTechMenu] = useState(false);
  const [resources, setResources] = useLocalStorageState<AvailableResources>('map_resources', DEFAULT_RESOURCES);
  const [useCustomResources, setUseCustomResources] = useLocalStorageState<boolean>('map_useCustomResources', false);
  const [customPositions, setCustomPositions] = useLocalStorageState<CustomPositions>('map_customPositions', {});
  const [waterSources, setWaterSources] = useLocalStorageState<WaterSource[]>('map_waterSources', []);
  const [waterSourceType, setWaterSourceType] = useState<'pond' | 'river'>('pond');
  const [selectedElements, setSelectedElements] = useState<SelectedElement[]>([]);
  const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
  const [isSelecting, setIsSelecting] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [scale, setScale] = useLocalStorageState<number>('map_scale', 1);
  const [northAngle, setNorthAngle] = useLocalStorageState<number>('map_northAngle', 0);
  const [metersPerUnit, setMetersPerUnit] = useLocalStorageState<number>('map_metersPerUnit_v2', METERS_PER_UNIT);
  const [onSourceMap, setOnSourceMap] = useLocalStorageState<Record<string, boolean>>('map_onSource', {});
  const [uiCollapsed, setUiCollapsed] = useLocalStorageState<Record<string, boolean>>('ui_collapsed', {});
  const isCollapsed = (k: string) => uiCollapsed[k] ?? (k === 'supply');
  const toggleSection = (k: string) => setUiCollapsed(prev => ({ ...prev, [k]: !isCollapsed(k) }));
  const [supplyOpen, setSupplyOpen] = useState(false);
  const [leftPanelWidth, setLeftPanelWidth] = useLocalStorageState<number>('ui_leftPanelWidth', 260);
  const [panelResizing, setPanelResizing] = useState(false);
  const [selectedPersonKey, setSelectedPersonKey] = useState<string | null>(null);
  const [mapPxWidth, setMapPxWidth] = useState(0);
  const [placementVariant, setPlacementVariant] = useState(0);
  const [placementDelta, setPlacementDelta] = useState(0);
  const [placementUnplaced, setPlacementUnplaced] = useState<string[]>([]);
  const baseCostRef = useRef<number>(0);
  const [panOffset, setPanOffset] = useLocalStorageState<{ x: number; y: number }>('map_panOffset', { x: 0, y: 0 });
  const [panStart, setPanStart] = useState<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const [rulerPoints, setRulerPoints] = useState<Array<{ x: number; y: number }>>([]);
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    if (!supplyOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSupplyOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [supplyOpen]);

  useEffect(() => {
    if (!panelResizing) return;
    const move = (e: MouseEvent) => setLeftPanelWidth(Math.max(220, Math.min(680, e.clientX)));
    const up = () => setPanelResizing(false);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    window.addEventListener('blur', up);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('blur', up);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [panelResizing]);

  const downloadTextFile = (name: string, mime: string, content: string) => {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const focusFromSupply = (id: string, isTrain: boolean) => {
    setSelectedNozzle(null);
    setSelectedFreePerson(null);
    setSelectedWagonId(null);
    if (isTrain) { setSelectedUnitId(null); setSelectedFireTrainId(id); }
    else { setSelectedFireTrainId(null); setSelectedUnitId(id); }
    setSupplyOpen(false);
    requestAnimationFrame(() => unitRowRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };
  const supplyStamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const csvNum = (v: number) => String(Number(v.toFixed(2))).replace('.', ',');
  const supplyTable = () => [
    ['Единица', 'Подразделение', 'Стволов', 'Типы стволов', 'Расход воды, л/с', 'Расход ПО, л/с', 'Запас воды, л', 'Запас ПО, л', 'Вода, мин', 'ПО, мин', 'Питание'],
    ...supplyReport.map(r => [
      r.name, r.sub || '—', String(r.nozzleCount), r.nozzleSummary,
      csvNum(r.waterFlow), csvNum(r.foamFlow), String(r.tankWater), String(r.tankFoam),
      isFinite(r.waterSec) ? csvNum(r.waterSec / 60) : 'не ограничено',
      isFinite(r.foamSec) ? csvNum(r.foamSec / 60) : 'не расходуется',
      r.unlimited ? 'водоисточник' : 'бак',
    ]),
  ];
  const exportSupplyCsv = () =>
    downloadTextFile(`водоснабжение_${supplyStamp()}.csv`, 'text/csv;charset=utf-8',
      '\uFEFF' + supplyTable().map(row => row.map(c => `"${c.replace(/"/g, '""')}"`).join(';')).join('\r\n'));
  const exportSupplyJson = () =>
    downloadTextFile(`водоснабжение_${supplyStamp()}.json`, 'application/json;charset=utf-8',
      JSON.stringify({ created: new Date().toISOString(), units: supplyReport }, null, 2));
  const copySupplyTsv = () =>
    navigator.clipboard?.writeText(supplyTable().map(r => r.join('\t')).join('\n'));

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const update = () => setMapPxWidth(el.getBoundingClientRect().width);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('resize', update);
    return () => { ro.disconnect(); window.removeEventListener('resize', update); };
  }, []);
  const dragNozzlesRef = useRef<Array<{ x: number; y: number }> | null>(null);
  const dragFreeRef = useRef<Array<{ x: number; y: number }> | null>(null);

  const idealResources = useMemo(() => fireSource ? getIdealResources(fireSource) : null, [fireSource]);

  const fireSpread = useMemo(() => {
    if (!fireSource || wagons.length === 0) return null;
    const speed = predInitialParams['Скорость_распространения_огня_м_мин'] || 2.5;
    let time = 0;

    if (predCurrentStage === 1) {
      time = (predInitialParams['Время_следования_мин'] || 0) + (predInitialParams['Время_подачи_первого_ствола_мин'] || 0);
    } else if (predCurrentStage >= 2) {
      time = (predInitialParams['Время_следования_мин'] || 0) +
         (predInitialParams['Время_подачи_первого_ствола_мин'] || 0) +
         (predAdditionalParams['Время_локализации_пожара_мин'] || 0);
    }

    const spreadMeters = speed * time;
    const PIXELS_PER_METER = 2;
    const spreadPixels = spreadMeters * PIXELS_PER_METER;

    const minWagonX = Math.min(...wagons.map(w => w.x));
    const maxWagonX = Math.max(...wagons.map(w => w.x + w.width));

    const left = Math.max(minWagonX, fireSource.x - spreadPixels);
    const right = Math.min(maxWagonX, fireSource.x + spreadPixels);
    console.log('FIRE_SPREAD', 'stage:', predCurrentStage, 'time:', time, 'speed:', speed, 'spreadPixels:', spreadPixels, 'left:', left, 'right:', right);

    const fireWagon = wagons.find(w => w.id === fireSource.wagonId);

    return {
      left: left,
      right: right,
      y: fireWagon ? fireWagon.y : fireSource.y - 10,
      height: fireWagon ? fireWagon.height : 20
    };
  }, [fireSource, predInitialParams, predAdditionalParams, predCurrentStage, wagons]);
    const unitSideInfo = useMemo(() => {
    const allUnits = [...(deployment?.units || []), ...manualUnits];
    const activeUnits = allUnits.filter(u => u.hoses > 0 || (u as any).ptvDeployed);

    // Для каждой машины определяем количество ствольщиков по её экипажу
    const withNozzles = activeUnits.map(u => ({
      id: u.id,
      type: u.type,
      personnel: u.personnel,
      nozzlesCount: distributePersonnel(u.type as 'ac' | 'asa' | 'aso' | 'train', u.personnel, (u as ManualUnit).nozzles, isMainLaid(u.id)).nozzles,
      centerY: u.y + 10,
    })).filter(u => u.nozzlesCount > 0);

    const above = withNozzles.filter(u => u.centerY < 300);
    const below = withNozzles.filter(u => u.centerY >= 300);

    const info: Record<string, { startIdx: number; total: number; nozzlesCount: number }> = {};

    let aboveCursor = 0;
    const aboveTotal = above.reduce((s, u) => s + u.nozzlesCount, 0);
    above.forEach(u => {
      info[u.id] = { startIdx: aboveCursor, total: aboveTotal, nozzlesCount: u.nozzlesCount };
      aboveCursor += u.nozzlesCount;
    });

    let belowCursor = 0;
    const belowTotal = below.reduce((s, u) => s + u.nozzlesCount, 0);
    below.forEach(u => {
      info[u.id] = { startIdx: belowCursor, total: belowTotal, nozzlesCount: u.nozzlesCount };
      belowCursor += u.nozzlesCount;
    });

    return info;
  }, [deployment, manualUnits, hasManualPlacement, mainLaidMap]);

  const freePersonsPositions = useMemo(() => {
    if (!fireSource) return [];
    const allUnits = hasRolePlacement ? manualUnits : [...(deployment?.units || []), ...manualUnits];
    const slots: Array<{ kind: 'fire' | 'aux'; unitId: string; freeIdx: number }> = [];
    for (const u of allUnits) {
      const isManual = manualUnits.some(m => m.id === u.id);
      const hasPTV = !isManual || (u as any).ptvDeployed;
      const freeN = !hasPTV
        ? Math.max(0, u.personnel - 1)
        : distributePersonnel(u.type as 'ac' | 'asa' | 'aso' | 'train' | 'aux', u.personnel, (u as ManualUnit).nozzles, isMainLaid(u.id)).free;
      const kind: 'fire' | 'aux' = u.type === 'aux' ? 'aux' : 'fire';
      for (let i = 0; i < freeN; i++) slots.push({ kind, unitId: u.id, freeIdx: i });
    }
    const activeTrains = fireTrains.filter(t => fireTrainPTW[t.id]);
    for (const t of activeTrains) {
      const n = distributePersonnel('train', t.personnel, trainNozzles[t.id], true, linesOf(t.id)).free;
      for (let i = 0; i < n; i++) slots.push({ kind: 'fire', unitId: t.id, freeIdx: i });
    }
    if (slots.length === 0) return [];
    const zone = fireSpread ? { left: fireSpread.left, right: fireSpread.right, top: fireSpread.y, bottom: fireSpread.y + fireSpread.height } : null;
    return slots.map(s => {
      const stored = (customPositions as any)[s.unitId]?.freePersons as Array<{ x: number; y: number }> | undefined;
      const p = stored && stored[s.freeIdx]
        ? stored[s.freeIdx]
        : scatterFreePerson(`${s.unitId}-free-${s.freeIdx}`, fireSource.x, fireSource.y, zone);
      return { x: p.x, y: p.y, kind: s.kind, unitId: s.unitId, freeIdx: s.freeIdx };
    });
   }, [fireSource, fireSpread, deployment, manualUnits, obstacles, wagons, fireTrains, fireTrainPTW, customPositions, mainLaidMap, trainNozzles, trainMainLines]);

  const selectionEntities = useMemo(() => {
    const list: { key: string; kind: string; id: string; x: number; y: number; label: string; ownerId?: string }[] = [];
    const push = (kind: string, id: string, x: number, y: number, label: string, ownerId?: string) =>
      list.push({ key: `${kind}:${id}`, kind, id, x, y, label, ownerId });
    for (const u of [...(deployment?.units || []), ...manualUnits]) push('unit', u.id, u.x, u.y, u.name);
    for (const u of [...(deployment?.units || []), ...manualUnits]) {
      const centerX = u.x + 8;
      const centerY = u.y + 2.5;
      const normalizedAngle = ((u.angle % 360) + 360) % 360;
      const isCabinRight = normalizedAngle < 90 || normalizedAngle > 270;
      const personX = isCabinRight ? centerX - 10 : centerX + 10;
      push('person', `${u.id}-driver`, personX, centerY + 4, 'Водитель', u.id);
    }
    for (const w of waterSources) push('water', w.id, w.x, w.y, 'Водоисточник');
    for (const o of obstacles) push('obstacle', o.id, o.x + o.width / 2, o.y + o.height / 2, 'Препятствие');
    for (const t of fireTrains) push('train', t.id, t.wagons[0]?.x ?? 0, t.wagons[0]?.y ?? 0, 'Пожарный поезд');
    for (const p of freePersonsPositions) push('person', `${p.unitId}-free-${p.freeIdx}`, p.x, p.y, 'Свободный', p.unitId);
    for (const t of fireTrains) {
      if (!fireSource || t.wagons.length === 0) continue;
      const trainCenterX = t.wagons[0].x + (t.wagons[t.wagons.length - 1].x + t.wagons[t.wagons.length - 1].width - t.wagons[0].x) / 2;
      const customTrainPos = customPositions[t.id];
      const lines = linesOf(t.id);
      const branchXOff = lines <= 2 ? [0, 0] : [-45, -45, 45, 45];
      const branchY = lines <= 2 ? [268, 332] : [268, 332, 268, 332];
      const branches: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < lines; i++) {
        const legacy = i === 0 ? customTrainPos?.trainBranchAbove : i === 1 ? customTrainPos?.trainBranchBelow : undefined;
        const stored = trainBranchPos[`${t.id}:${i}`] ?? legacy;
        branches.push(stored ?? { x: trainCenterX + branchXOff[i], y: branchY[i] });
      }

      const trainDist = distributePersonnel('train', t.personnel, trainNozzles[t.id], !!fireTrainPTW[t.id], lines);
      const nozzlesCount = trainDist.nozzles;

      const perLine = new Array(lines).fill(0);
      let left = nozzlesCount;
      for (let cap = 1; cap <= 3 && left > 0; cap++) {
        for (let li = 0; li < lines && left > 0; li++) {
          if (perLine[li] < cap) { perLine[li]++; left--; }
        }
      }
      const nozzlesByLine: Array<Array<{ x: number; y: number }>> = [];
      for (let li = 0; li < lines; li++) {
        const take = perLine[li];
        const lineNozzles: Array<{ x: number; y: number }> = [];
        for (let i = 0; i < take; i++) {
          const offset = take === 1 ? 0 : (i === 0 ? -15 : (i === 1 ? 0 : 15));
          lineNozzles.push({ x: fireSource.x + offset, y: branches[li].y + (branches[li].y < 300 ? 7 : -7) });
        }
        nozzlesByLine.push(lineNozzles);
      }
      const customTrainNozzles = customTrainPos?.trainNozzles;
      if (customTrainNozzles) {
        let flatIdx = 0;
        for (const lineNozzles of nozzlesByLine) {
          for (let j = 0; j < lineNozzles.length; j++) {
            const c = customTrainNozzles[flatIdx];
            if (c) lineNozzles[j] = c;
            flatIdx++;
          }
        }
      }
      const nozzles: Array<{ x: number; y: number }> = [];
      for (const lineNozzles of nozzlesByLine) {
        for (const n of lineNozzles) nozzles.push(n);
      }

      push('person', `${t.id}-driver`, trainCenterX, t.wagons[0].y + t.wagons[0].height + 12, 'Водитель', t.id);

      if (fireTrainPTW[t.id]) {
        branches.forEach((b, bi) => {
          push('branch', `${t.id}-branch-${bi}`, b.x, b.y, 'РТ-80', t.id);
          if (perLine[bi] > 0) {
            push('person', `${t.id}-branch-${bi}`, b.x, b.y - 12, 'Разветвленщик', t.id);
          }
        });

        nozzles.forEach((nozzle, i) => {
          push('nozzle', `${t.id}-train-nozzle-${i}`, nozzle.x, nozzle.y, 'Ствол', t.id);
          push('person', `${t.id}-train-op-${i}`, nozzle.x, nozzle.y, 'Ствольщик', t.id);
        });
      }
    }
    if (fireSource) for (const { unit, offset, total } of unitsToRender) {
      const unitWidth = unit.type === 'asa' ? 55 : 44;
      const d = distributePersonnel(unit.type as any, unit.personnel, ((unit as any).nozzles ?? unit.hoses) || 0, isMainLaid(unit.id));
      const cp = customPositions[unit.id];
      const routing = routeHoseAlongCorridor(unit.x, unit.y, unitWidth, 20, fireSource.x, fireSource.y, wagons, obstacles,
        cp?.branchPoint, cp?.nozzles, unit.angle, customPumpPositions[unit.id], unitSideInfo[unit.id],
        d.nozzles, fireSpread, offset, total, isMainLaid(unit.id));
      if (isMainLaid(unit.id) && routing.path.length > 0) {
        push('branch', unit.id, routing.branchPoint.x, routing.branchPoint.y, 'РТ-80', unit.id);
        if (d.atBranch > 0) push('person', `${unit.id}-branch`, routing.branchPoint.x, routing.branchPoint.y - 12, 'Разветвленщик', unit.id);
      }
      routing.nozzles.forEach((n, i) => {
        push('nozzle', `${unit.id}-n${i}`, n.x, n.y, 'Ствол', unit.id);
        push('person', `${unit.id}-op${i}`, n.x, n.y, 'Ствольщик', unit.id);
      });
    }
    return list;
  }, [deployment, manualUnits, waterSources, obstacles, fireTrains, freePersonsPositions, fireSource, unitsToRender, wagons, customPositions, customPumpPositions, unitSideInfo, fireSpread, mainLaidMap, trainNozzles, trainMainLines, trainBranchPos]);

  const consumption = useMemo(() => {
    const rows: { id: string; name: string; count: number; water: number; foam: number }[] = [];
    const byId = new Map<string, number>();
    const counters = new Map<string, number>();
    const all = [...(deployment?.units || []), ...manualUnits];
    for (const e of selectionEntities) {
      if (e.kind !== 'nozzle' || !e.ownerId) continue;
      const owner = e.ownerId;
      const idx = counters.get(owner) ?? 0;
      counters.set(owner, idx + 1);
      const t = nozzleTypeOf(owner, idx);
      let r = byId.get(owner);
      if (r === undefined) {
        const train = fireTrains.find(x => x.id === owner);
        const name = all.find(x => x.id === owner)?.name ?? (train ? 'Пожарный поезд' : owner);
        rows.push({ id: owner, name, count: 0, water: 0, foam: 0 });
        r = rows.length - 1;
        byId.set(owner, r);
      }
      rows[r].count += 1;
      rows[r].water += t.water;
      rows[r].foam += t.foam ?? 0;
    }
    return {
      rows,
      totalCount: rows.reduce((s, r) => s + r.count, 0),
      totalWater: rows.reduce((s, r) => s + r.water, 0),
      totalFoam: rows.reduce((s, r) => s + r.foam, 0),
    };
  }, [selectionEntities, nozzleTypeMap, deployment, manualUnits, fireTrains]);

  const enduranceByUnit = useMemo(() => {
    const map: Record<string, { waterSec: number; foamSec: number; unlimited: boolean; water: number; foam: number }> = {};
    const all = [...(deployment?.units || []), ...manualUnits];
    const consider = (id: string, isTrain: boolean, qW: number, qF: number) => {
      const u = all.find(x => x.id === id);
      const unlimited = !isTrain && !!u && onSourceOf(u);
      const tank = tankOf(id, isTrain);
      map[id] = {
        waterSec: unlimited ? Infinity : (qW > 0 ? tank.water / qW : Infinity),
        foamSec: qF > 0 ? tank.foam / qF : Infinity,
        unlimited, water: tank.water, foam: tank.foam,
      };
    };
    for (const r of consumption.rows) consider(r.id, fireTrains.some(t => t.id === r.id), r.water, r.foam);
    for (const u of all) if (!map[u.id]) consider(u.id, false, 0, 0);
    for (const t of fireTrains) if (!map[t.id]) consider(t.id, true, 0, 0);
    return map;
  }, [consumption, unitTank, deployment, manualUnits, fireTrains, waterSources, onSourceMap, metersPerUnit]);

  const supplyReport = useMemo(() => {
    const counters = new Map<string, number>();
    const typesByOwner = new Map<string, string[]>();
    for (const e of selectionEntities) {
      if (e.kind !== 'nozzle' || !e.ownerId) continue;
      const idx = counters.get(e.ownerId) ?? 0;
      counters.set(e.ownerId, idx + 1);
      const arr = typesByOwner.get(e.ownerId) ?? [];
      arr.push(nozzleTypeOf(e.ownerId, idx).name);
      typesByOwner.set(e.ownerId, arr);
    }
    const summarize = (names: string[]) => {
      const m = new Map<string, number>();
      for (const n of names) m.set(n, (m.get(n) ?? 0) + 1);
      return Array.from(m.entries()).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ');
    };
    return consumption.rows.map(r => {
      const e = enduranceByUnit[r.id];
      const isTrain = fireTrains.some(t => t.id === r.id);
      const u = !isTrain ? [...(deployment?.units || []), ...manualUnits].find(x => x.id === r.id) : undefined;
      const sub = u ? String((u as any)?.division ?? '').trim() : '';
      return {
        id: r.id, name: r.name, isTrain,
        sub,
        nozzleCount: r.count, nozzleSummary: summarize(typesByOwner.get(r.id) ?? []),
        waterFlow: r.water, foamFlow: r.foam,
        tankWater: e?.water ?? 0, tankFoam: e?.foam ?? 0,
        waterSec: e?.waterSec ?? Infinity, foamSec: e?.foamSec ?? Infinity,
        unlimited: !!e?.unlimited,
      };
    });
  }, [consumption, enduranceByUnit, selectionEntities, nozzleTypeMap, fireTrains, deployment, manualUnits]);

  const deleteSelected = () => {
    const sel = selectionEntities.filter(e => selectedKeys.includes(e.key));
    if (sel.length === 0) return;
    if (!window.confirm(`Удалить выделенное: ${sel.length} объектов?`)) return;
    const unitIds = new Set(sel.filter(e => e.kind === 'unit').map(e => e.id));
    const waterIds = new Set(sel.filter(e => e.kind === 'water').map(e => e.id));
    const obstacleIds = new Set(sel.filter(e => e.kind === 'obstacle').map(e => e.id));
    const trainIds = new Set(sel.filter(e => e.kind === 'train').map(e => e.id));
    const branchOwners = new Set(sel.filter(e => e.kind === 'branch').map(e => e.ownerId!));
    const nozzleCut = new Map<string, number>();
    for (const e of sel.filter(e => e.kind === 'nozzle' && e.ownerId)) nozzleCut.set(e.ownerId!, (nozzleCut.get(e.ownerId!) || 0) + 1);
    const personCut = new Map<string, number>();
    for (const e of sel.filter(e => e.kind === 'person' && e.ownerId)) personCut.set(e.ownerId!, (personCut.get(e.ownerId!) || 0) + 1);
    setManualUnits(prev => prev.filter(u => !unitIds.has(u.id)).map(u => {
      let p = u.personnel; const cut = personCut.get(u.id) || 0;
      if (cut) p = Math.max(1, p - cut);
      const cutN = nozzleCut.get(u.id) || 0;
      const nz = branchOwners.has(u.id) ? 0 : Math.max(0, Math.min((u as any).nozzles ?? 0, p - 1) - cutN);
      return { ...u, personnel: p, nozzles: nz, hoses: nz };
    }));
    setDeployment(prev => prev ? { ...prev, units: prev.units.filter(u => !unitIds.has(u.id)).map(u => {
      let p = u.personnel; const cut = personCut.get(u.id) || 0;
      if (cut) p = Math.max(1, p - cut);
      const cutN = nozzleCut.get(u.id) || 0;
      const nz = branchOwners.has(u.id) ? 0 : Math.max(0, Math.min(u.nozzles ?? 0, p - 1) - cutN);
      return { ...u, personnel: p, nozzles: nz, hoses: nz };
    }) } : prev);
    setWaterSources(prev => prev.filter(w => !waterIds.has(w.id)));
    setObstacles(prev => prev.filter(o => !obstacleIds.has(o.id)));
    const trainNozzleIdx = new Map<string, Set<number>>();
    const trainFreeCut = new Map<string, number>();
    const trainBranchAll = new Set<string>();
    for (const e of sel) {
      const owner = e.ownerId;
      if (!owner || !fireTrains.some(t => t.id === owner)) continue;
      if (e.kind === 'nozzle') {
        const i = Number(e.id.split('-train-nozzle-')[1]);
        if (!trainNozzleIdx.has(owner)) trainNozzleIdx.set(owner, new Set());
        if (Number.isFinite(i)) trainNozzleIdx.get(owner)!.add(i);
      } else if (e.kind === 'branch') {
        trainBranchAll.add(owner);
      } else if (e.kind === 'person' && !e.id.includes('-train-op-')) {
        trainFreeCut.set(owner, (trainFreeCut.get(owner) || 0) + 1);
      }
    }
    setFireTrains(prev => prev.filter(t => !trainIds.has(t.id)).map(t => {
      if (trainBranchAll.has(t.id)) return { ...t, personnel: 1 };
      const cut = (trainNozzleIdx.get(t.id)?.size ?? 0) + (trainFreeCut.get(t.id) ?? 0);
      return cut ? { ...t, personnel: Math.max(1, t.personnel - cut) } : t;
    }));
    for (const id of branchOwners) setMainLaid(id, false);
    setSelectedKeys([]);
  };

  const getSVGCoords = useCallback((e: React.MouseEvent) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const svgP = pt.matrixTransform(svg.getScreenCTM()?.inverse());
    return { x: svgP.x, y: svgP.y };
  }, []);

  const handleSVGClick = useCallback((e: React.MouseEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    if (dragState) return;
    const { x, y } = getSVGCoords(e);

    if (placingUnit) {
      // В Electron window.prompt не работает — используем дефолтный экипаж.
      // Точное число человек пользователь задаст в панели выбранной техники.
      const defaultPersonnel = placingUnit === 'asa' ? 3 : placingUnit === 'aso' ? 1 : 2;
      const newUnit: ManualUnit = {
        id: `manual-${Date.now()}`,
        type: placingUnit,
        name: placingUnit === 'asa' ? 'АСА' : placingUnit === 'aso' ? 'АСО' : 'АЦ-40',
        x: x,
        y: y,
        angle: 0,
        personnel: defaultPersonnel,
        nozzles: computeCrewComposition(placingUnit, defaultPersonnel).nozzles,
        hoses: computeCrewComposition(placingUnit, defaultPersonnel).nozzles,
        role: 'Добавлен вручную',
        safeDistance: 200,
        division: '',
        ptvDeployed: computeCrewComposition(placingUnit, defaultPersonnel).canDeployPTV,
      };
      setManualUnits(prev => [...prev, newUnit]);
      setDeployment(null);
      setPlacingUnit(null);
      return;
    }

    if (toolMode === 'fire') {
      const CLICK_MARGIN = 8;
      const clickedWagon = wagons.find(w =>
        x >= w.x - CLICK_MARGIN && x <= w.x + w.width + CLICK_MARGIN &&
        y >= w.y - CLICK_MARGIN && y <= w.y + w.height + CLICK_MARGIN
      );
      if (clickedWagon) {
        setFireSource({ wagonId: clickedWagon.id, x, y, intensity: fireIntensity, type: fireType });
        setDeployment(null);
      }
    } else if (toolMode === 'obstacle') {
      const defaults = OBSTACLE_DEFAULTS[obstacleType];
      setObstacles(prev => [...prev, {
        id: `obs-${Date.now()}`,
        x: x - defaults.width / 2,
        y: y - defaults.height / 2,
        width: defaults.width,
        height: defaults.height,
        type: obstacleType,
        label: defaults.label,
      }]);
      setDeployment(null);
    } else if (toolMode === 'water') {
      if (waterSources.length >= 4) {
        alert('Максимум 4 водоисточника');
        return;
      }
      const labels = { pond: 'Водоём', river: 'Река' };
      const newWaterSource: WaterSource = {
        id: `water-${Date.now()}`,
        x,
        y,
        type: waterSourceType,
        label: labels[waterSourceType],
      };
      setWaterSources(prev => [...prev, newWaterSource]);
      setDeployment(null);
      setToolMode('none');
    } else if (toolMode === 'ruler') {
      setRulerPoints(prev => {
        const newPoints = [...prev, { x, y }];
        if (newPoints.length > 2) {
          return newPoints.slice(-2);
        }
        return newPoints;
      });
      return;
    } else {
      const clickedWagon = wagons.find(w => x >= w.x && x <= w.x + w.width && y >= w.y && y <= w.y + w.height);
      if (clickedWagon) {
        setSelectedWagonId(clickedWagon.id);
        setSelectedUnitId(null);
        setSelectedPersonKey(null);
      } else {
        const allUnits = [...(deployment?.units || []), ...manualUnits];
        const clickedUnit = allUnits.find(u => {
          const w = u.type === 'asa' ? 55 : 44;
          return x >= u.x && x <= u.x + w && y >= u.y && y <= u.y + 20;
        });
        if (clickedUnit) {
          setSelectedUnitId(clickedUnit.id);
          setSelectedNozzle(null);
          setSelectedFreePerson(null);
          setSelectedFireTrainId(null);
          setSelectedWagonId(null);
          setSelectedPersonKey(null);
        } else {
          setSelectedWagonId(null);
          setSelectedUnitId(null);
          setSelectedFireTrainId(null);
          setSelectedNozzle(null);
          setSelectedFreePerson(null);
          setSelectedPersonKey(null);
        }
      }
    }
  }, [toolMode, wagons, fireIntensity, fireType, obstacleType, getSVGCoords, dragState, placingUnit, deployment, manualUnits, waterSourceType, rulerPoints, panStart]);

  const handleMouseDown = useCallback((e: React.MouseEvent, type: DragState['type'], id: string, unitId?: string) => {
    if (toolMode !== 'select' && toolMode !== 'none') {
      if (type !== 'firefighter' && type !== 'branch' && type !== 'trainFirefighter' && type !== 'trainBranchAbove' && type !== 'trainBranchBelow' && type !== 'trainBranch') return;
    }
    e.stopPropagation();
    if (e.button !== 0) return;
    setPanStart(null);
    const { x, y } = getSVGCoords(e);

    if (type === 'obstacle') {
      const obs = obstacles.find(o => o.id === id);
      if (obs) {
        setDragState({ type, id, offsetX: x - obs.x, offsetY: y - obs.y });
      }
    } else if (type === 'unit') {
      const allUnits = [...(deployment?.units || []), ...manualUnits];
      const unit = allUnits.find(u => u.id === id);
      if (unit) {
        setDragState({ type, id, offsetX: x - unit.x, offsetY: y - unit.y });
      }
    } else if (type === 'branch' || type === 'firefighter' || type === 'trainBranchAbove' || type === 'trainBranchBelow' || type === 'trainBranch' || type === 'trainFirefighter') {
      setDragState({ type, id, unitId, offsetX: x, offsetY: y });
    }
  }, [toolMode, obstacles, getSVGCoords, deployment, manualUnits, selectedElements, fireSource, customPositions, wagons]);

  const handleMouseMove = useCallback((e: React.MouseEvent<SVGSVGElement>) => {
    const { x, y } = getSVGCoords(e);

    if (panStart) {
      setPanOffset({
        x: panStart.panX - (x - panStart.x),
        y: panStart.panY - (y - panStart.y)
      });
      return;
    }

    if (isSelecting && selectionBox) {
      setSelectionBox({
        ...selectionBox,
        endX: x,
        endY: y
      });
      return;
    }

    if (dragState && selectedElements.length > 1) {
      const deltaX = x - dragState.offsetX;
      const deltaY = y - dragState.offsetY;

      selectedElements.forEach(elem => {
        let moveX = elem.startX + deltaX;
        let moveY = elem.startY + deltaY;

        if (fireSource) {
          const distFromFire = Math.sqrt((moveX - fireSource.x) ** 2 + (moveY - fireSource.y) ** 2);
          if (distFromFire > 700) {
            const angle = Math.atan2(moveY - fireSource.y, moveX - fireSource.x);
            moveX = fireSource.x + Math.cos(angle) * 700;
            moveY = fireSource.y + Math.sin(angle) * 700;
          }
        }

        moveX = Math.max(10, Math.min(990, moveX));
        moveY = Math.max(10, Math.min(590, moveY));

        if (elem.type === 'unit') {
          const isManualUnit = manualUnits.some(u => u.id === elem.id);
          const isDeploymentUnit = deployment?.units.some(u => u.id === elem.id);

          if (isManualUnit) {
            setManualUnits(prev => prev.map(u =>
              u.id === elem.id ? { ...u, x: moveX, y: moveY } : u
            ));
          }

          if (isDeploymentUnit && deployment) {
            setDeployment({
              ...deployment,
              units: deployment.units.map(u =>
                u.id === elem.id ? { ...u, x: moveX, y: moveY } : u
              ),
            });
          }
        } else if (elem.type === 'obstacle') {
          setObstacles(prev => prev.map(o =>
            o.id === elem.id ? { ...o, x: moveX, y: moveY } : o
          ));
        } else if (elem.type === 'firefighter' && elem.unitId) {
          const nozzleIndex = parseInt(elem.id.split('-').pop() || '0');
          setCustomPositions(prev => {
            const positions = prev[elem.unitId!] || {};
            const nozzles = positions.nozzles || [];
            const newNozzles = [...nozzles];
            if (nozzleIndex < newNozzles.length) {
              newNozzles[nozzleIndex] = { x: moveX, y: moveY };
            }
            return {
              ...prev,
              [elem.unitId!]: {
                ...positions,
                nozzles: newNozzles
              }
            };
          });
        } else if (elem.type === 'branch' && elem.unitId) {
          setCustomPositions(prev => ({
            ...prev,
            [elem.unitId!]: {
              ...prev[elem.unitId!],
              branchPoint: { x: moveX, y: moveY }
            }
          }));
        }
      });
      return;
    }

    if (!dragState) return;

    if (dragState.type === 'firefighter') {
  const parentUnitId = dragState.unitId ?? '';
  const dashAt = dragState.id.lastIndexOf('-');
  const nozzleIdx = Number(dragState.id.slice(dashAt + 1));
  const snapshot = dragNozzlesRef.current;
  if (!parentUnitId || !snapshot || !Number.isInteger(nozzleIdx) || nozzleIdx < 0 || nozzleIdx >= snapshot.length) return;
  const nextNozzles = snapshot.map((p, i) =>
    i === nozzleIdx ? { x: x, y: y } : { x: p.x, y: p.y }
  );
  setCustomPositions(prev => ({
    ...prev,
    [parentUnitId]: { ...prev[parentUnitId], nozzles: nextNozzles },
  }));
  return;
    }

    if (dragState.type === 'freePerson') {
      const parentUnitId = dragState.unitId ?? '';
      const dashAt = dragState.id.lastIndexOf('-');
      const freeIdx = Number(dragState.id.slice(dashAt + 1));
      const snapshot = dragFreeRef.current;
      if (!parentUnitId || !snapshot || !Number.isInteger(freeIdx) || freeIdx < 0 || freeIdx >= snapshot.length) return;
      const nx = x - dragState.offsetX;
      const ny = y - dragState.offsetY;
      const nextFree = snapshot.map((p, i) => (i === freeIdx ? { x: nx, y: ny } : { x: p.x, y: p.y }));
      setCustomPositions(prev => ({ ...prev, [parentUnitId]: { ...prev[parentUnitId], freePersons: nextFree } }));
      return;
    }

    if (dragState.type === 'obstacle') {
      let newX = x - dragState.offsetX;
      let newY = y - dragState.offsetY;

      newX = Math.max(10, Math.min(990, newX));
      newY = Math.max(10, Math.min(590, newY));

      setObstacles(prev => prev.map(o =>
        o.id === dragState.id ? { ...o, x: newX, y: newY } : o
      ));
    } else if (dragState.type === 'unit') {
      let newX = x - dragState.offsetX;
      let newY = y - dragState.offsetY;

      if (fireSource) {
        const distFromFire = Math.sqrt((newX - fireSource.x) ** 2 + (newY - fireSource.y) ** 2);
        if (distFromFire > 700) {
          const angle = Math.atan2(newY - fireSource.y, newX - fireSource.x);
          newX = fireSource.x + Math.cos(angle) * 700;
          newY = fireSource.y + Math.sin(angle) * 700;
        }
      }

      newX = Math.max(10, Math.min(990, newX));
      newY = Math.max(10, Math.min(590, newY));

      const isManualUnit = manualUnits.some(u => u.id === dragState.id);
      const isDeploymentUnit = deployment?.units.some(u => u.id === dragState.id);

      if (isManualUnit) {
        setManualUnits(prev => prev.map(u =>
          u.id === dragState.id ? { ...u, x: newX, y: newY } : u
        ));
      }

      if (isDeploymentUnit && deployment) {
        setDeployment({
          ...deployment,
          units: deployment.units.map(u =>
            u.id === dragState.id ? { ...u, x: newX, y: newY } : u
          ),
        });
      }
    } else if (dragState.type === 'branch' && dragState.unitId) {
      let branchX = x;
      let branchY = y;

      if (fireSource) {
        const distFromFire = Math.sqrt((branchX - fireSource.x) ** 2 + (branchY - fireSource.y) ** 2);
        if (distFromFire > 700) {
          const angle = Math.atan2(branchY - fireSource.y, branchX - fireSource.x);
          branchX = fireSource.x + Math.cos(angle) * 700;
          branchY = fireSource.y + Math.sin(angle) * 700;
        }
      }

      branchX = Math.max(10, Math.min(990, branchX));
      branchY = Math.max(10, Math.min(590, branchY));

      setCustomPositions(prev => ({
        ...prev,
        [dragState.unitId!]: {
          ...prev[dragState.unitId!],
          branchPoint: { x: branchX, y: branchY }
        }
      }));
    } else if (dragState.type === 'trainBranchAbove' && dragState.unitId) {
      let branchX = x;
      let branchY = y;
      if (fireSource) {
        const distFromFire = Math.sqrt((branchX - fireSource.x) ** 2 + (branchY - fireSource.y) ** 2);
        if (distFromFire > 700) {
          const angle = Math.atan2(branchY - fireSource.y, branchX - fireSource.x);
          branchX = fireSource.x + Math.cos(angle) * 700;
          branchY = fireSource.y + Math.sin(angle) * 700;
        }
      }
      branchX = Math.max(10, Math.min(990, branchX));
      branchY = Math.max(10, Math.min(590, branchY));
      setCustomPositions(prev => ({
        ...prev,
        [dragState.unitId!]: {
          ...prev[dragState.unitId!],
          trainBranchAbove: { x: branchX, y: branchY }
        }
      }));
    } else if (dragState.type === 'trainBranchBelow' && dragState.unitId) {
      let branchX = x;
      let branchY = y;
      if (fireSource) {
        const distFromFire = Math.sqrt((branchX - fireSource.x) ** 2 + (branchY - fireSource.y) ** 2);
        if (distFromFire > 700) {
          const angle = Math.atan2(branchY - fireSource.y, branchX - fireSource.x);
          branchX = fireSource.x + Math.cos(angle) * 700;
          branchY = fireSource.y + Math.sin(angle) * 700;
        }
      }
      branchX = Math.max(10, Math.min(990, branchX));
      branchY = Math.max(10, Math.min(590, branchY));
      setCustomPositions(prev => ({
        ...prev,
        [dragState.unitId!]: {
          ...prev[dragState.unitId!],
          trainBranchBelow: { x: branchX, y: branchY }
        }
      }));
    } else if (dragState.type === 'trainBranch' && dragState.unitId) {
      const bi = Number(dragState.id.split(':')[1]);
      if (Number.isFinite(bi)) {
        setTrainBranchPos(prev => ({ ...prev, [`${dragState.unitId}:${bi}`]: { x, y } }));
      }
      return;
    } else if (dragState.type === 'trainFirefighter' && dragState.unitId) {
      const nozzleIndex = parseInt(dragState.id.split('-').pop() || '0');
      let nozzleX = x;
      let nozzleY = y;
      if (fireSource) {
        const distFromFire = Math.sqrt((nozzleX - fireSource.x) ** 2 + (nozzleY - fireSource.y) ** 2);
        if (distFromFire > 700) {
          const angle = Math.atan2(nozzleY - fireSource.y, nozzleX - fireSource.x);
          nozzleX = fireSource.x + Math.cos(angle) * 700;
          nozzleY = fireSource.y + Math.sin(angle) * 700;
        }
      }
      nozzleX = Math.max(10, Math.min(990, nozzleX));
      nozzleY = Math.max(10, Math.min(590, nozzleY));
      setCustomPositions(prev => {
        const positions = prev[dragState.unitId!] || {};
        const trainNozzles = [...(positions.trainNozzles || [])];
        trainNozzles[nozzleIndex] = { x: nozzleX, y: nozzleY };
        return {
          ...prev,
          [dragState.unitId!]: { ...positions, trainNozzles }
        };
      });
    } else if (dragState.type === 'personnel') {
      const personnelIndex = parseInt(dragState.id.split('-')[1]);
      let newX = x - dragState.offsetX;
      let newY = y - dragState.offsetY;

      if (fireSource) {
        const distFromFire = Math.sqrt((newX - fireSource.x) ** 2 + (newY - fireSource.y) ** 2);
        if (distFromFire > 200) {
          const angle = Math.atan2(newY - fireSource.y, newX - fireSource.x);
          newX = fireSource.x + Math.cos(angle) * 200;
          newY = fireSource.y + Math.sin(angle) * 200;
        }
      }

      newX = Math.max(10, Math.min(990, newX));
      newY = Math.max(10, Math.min(590, newY));

      if (deployment) {
        const newPersonnelPositions = [...(deployment.personnelPositions || [])];
        if (personnelIndex < newPersonnelPositions.length) {
          newPersonnelPositions[personnelIndex] = { x: newX, y: newY };
          setDeployment({
            ...deployment,
            personnelPositions: newPersonnelPositions
          });
        }
      }
    } else if (dragState.type === 'pump' && dragState.unitId) {
      let newX = x - dragState.offsetX;
      let newY = y - dragState.offsetY;

      newX = Math.max(10, Math.min(990, newX));
      newY = Math.max(10, Math.min(590, newY));

      setCustomPumpPositions(prev => ({
        ...prev,
        [dragState.unitId!]: { x: newX, y: newY }
      }));
    }
  }, [dragState, getSVGCoords, deployment, customPositions, manualUnits, fireSource, isSelecting, selectionBox, selectedElements, customPumpPositions, panStart, setPanOffset]);

  const handleMouseUp = useCallback(() => {
    dragNozzlesRef.current = null;
    dragFreeRef.current = null;
    if (panStart) {
      setPanStart(null);
      return;
    }
    setDragState(null);

    if (isSelecting && selectionBox) {
      const rect = {
        x: Math.min(selectionBox.startX, selectionBox.endX),
        y: Math.min(selectionBox.startY, selectionBox.endY),
        w: Math.abs(selectionBox.endX - selectionBox.startX),
        h: Math.abs(selectionBox.endY - selectionBox.startY),
      };
      setSelectedKeys(selectionEntities.filter(e =>
        e.x >= rect.x && e.x <= rect.x + rect.w && e.y >= rect.y && e.y <= rect.y + rect.h
      ).map(e => e.key));
      setIsSelecting(false);
      setSelectionBox(null);
    }
  }, [isSelecting, selectionBox, selectionEntities]);

  const handleWheel = useCallback((e: React.WheelEvent<SVGSVGElement>) => {
    e.preventDefault();
    const svg = svgRef.current;
    if (!svg) return;

    const rect = svg.getBoundingClientRect();
    const viewBox = svg.viewBox.baseVal;

    const cursorSvgX = viewBox.x + ((e.clientX - rect.left) / rect.width) * viewBox.width;
    const cursorSvgY = viewBox.y + ((e.clientY - rect.top) / rect.height) * viewBox.height;

    const delta = e.deltaY > 0 ? 1.15 : 1 / 1.15;
    const newScale = Math.max(0.3, Math.min(3, scale * delta));
    if (newScale === scale) return;

    const cursorOffsetX = cursorSvgX - (500 + panOffset.x);
    const cursorOffsetY = cursorSvgY - (300 + panOffset.y);

    const scaleRatio = newScale / scale;
    const newPanX = panOffset.x + cursorOffsetX * (1 - 1 / scaleRatio);
    const newPanY = panOffset.y + cursorOffsetY * (1 - 1 / scaleRatio);

    setScale(newScale);
    setPanOffset({ x: newPanX, y: newPanY });
  }, [scale, panOffset]);

  const kindOf = (t: string): PlacementUnit['kind'] => {
    if (t === 'train') return 'train';
    if (t === 'ac' || t === 'asa' || t === 'aso') return t;
    return 'other';
  };

  // Явный маркер привязки к водоисточнику: у ManualUnit это поле ptvDeployed.
  // У FireUnit из calculateDeployment такого поля нет — role несет текстовое описание
  // ('Позиция N', 'Аварийно-спасательный', 'Связь и освещение'), а не флаг привязки.
  // Поэтому для deployment-units используем геометрическую проверку близости к источнику.
  const isSourceBound = (u: { x: number; y: number; role?: string }): boolean => {
    return waterSources.some((w) => Math.hypot(u.x - w.x, u.y - w.y) < 25);
  };

  const buildPlacementContext = (): PlacementContext => {
    const R = fireSource?.intensity === 'high' ? 35 : fireSource?.intensity === 'medium' ? 25 : 18;
    const contour = fireSource ? circleToPolygon({ x: fireSource.x, y: fireSource.y }, R) : [];
    const obsList: Array<{ x: number; y: number }[]> = (obstacles || []).map((o) => [
      { x: o.x, y: o.y },
      { x: o.x + o.width, y: o.y },
      { x: o.x + o.width, y: o.y + o.height },
      { x: o.x, y: o.y + o.height },
    ]);
    return {
      contour,
      obstacles: obsList,
      railAxisY: TRACK_Y,
      bounds: { w: 1000, h: 600 },
    };
  };

  const buildPlacementUnits = (depUnits: Deployment['units']): PlacementUnit[] => {
    const units: PlacementUnit[] = [];
    const footprintByKind: Record<string, Footprint> = {
      ac: { w: 16, h: 5 }, asa: { w: 16, h: 5 }, aso: { w: 16, h: 5 },
      train: { w: 160, h: 7 }, other: { w: 16, h: 5 },
    };
    for (const u of depUnits) {
      units.push({ id: u.id, kind: kindOf(u.type), footprint: footprintByKind[u.type] || footprintByKind.other, fixed: isSourceBound(u), position: { x: u.x, y: u.y }, heading: u.angle });
    }
    for (const u of manualUnits) {
      units.push({ id: u.id, kind: kindOf(u.type), footprint: footprintByKind[u.type] || footprintByKind.other, fixed: u.ptvDeployed, position: { x: u.x, y: u.y }, heading: u.angle });
    }
    for (const t of fireTrains) {
      units.push({ id: t.id, kind: 'train', footprint: footprintByKind.train, fixed: true, position: { x: t.wagons[0]?.x ?? 0, y: t.wagons[0]?.y ?? 0 }, heading: 0 });
    }
    const byId = new Map<string, PlacementUnit>();
    for (const u of units) {
      const prev = byId.get(u.id);
      if (!prev) { byId.set(u.id, u); continue; }
      byId.set(u.id, { ...prev, ...u, fixed: prev.fixed || u.fixed });
    }
    return Array.from(byId.values());
  };

  const PLACEMENT_CONS = { ...DEFAULT_CONSTRAINTS, metersPerUnit: METERS_PER_UNIT };

  const moveUnits = (placed: Placed[], src: Deployment['units']): Deployment['units'] =>
    src.map(u => {
      const p = placed.find(pl => pl.id === u.id);
      return p ? { ...u, x: p.position.x, y: p.position.y, angle: p.heading } : u;
    });

  const moveManual = (placed: Placed[]) =>
    setManualUnits(prev => prev.map(u => {
      const p = placed.find(pl => pl.id === u.id);
      return p ? { ...u, x: p.position.x, y: p.position.y, angle: p.heading } : u;
    }));

  const runShuffle = (next: number) => {
    if (!fireSource) return;
    const depUnits = deployment?.units ?? [];
    if (depUnits.length + manualUnits.length === 0) return;
    const units = buildPlacementUnits(depUnits);
    if (!units.some(u => !u.fixed)) return;
    const ctx = buildPlacementContext();
    const establishing = baseCostRef.current === 0;
    const res = establishing
      ? recommendedPlacement(units, ctx, PLACEMENT_CONS)
      : alternativePlacement(units, ctx, next, PLACEMENT_CONS);
    if (establishing) {
      baseCostRef.current = res.cost;
      setPlacementVariant(0);
      setPlacementDelta(0);
    } else {
      const base = baseCostRef.current || res.cost || 1;
      setPlacementDelta(Math.max(0, Math.round(((res.cost - base) / base) * 100)));
      setPlacementVariant(next);
    }
    setPlacementUnplaced(res.unplaced);
    if (deployment) setDeployment({ ...deployment, units: moveUnits(res.placed, deployment.units) });
    moveManual(res.placed);
  };

  const handleApplyRecommendations = useCallback(
    (rec: { ac: number; al: number; asr: number; personnel: number; stvols: number }) => {
      // Сбрасываем обстановку — оставляем только очаг, чтобы рекомендованная расстановка встала на чистое поле
      setManualUnits([]);
      setFireTrains([]);
      setFireTrainPTW({});
      setSelectedFireTrainId(null);
      setSelectedUnitId(null);
      setCustomPositions({});
      setCustomPumpPositions({});
      setDeployment(null);

      setResources({ ac: rec.ac, al: rec.al, asr: rec.asr, personnel: rec.personnel, stvols: rec.stvols });
      setUseCustomResources(true);

      if (fireSource) {
        const newDeployment = calculateDeployment(
          wagons,
          fireSource,
          obstacles,
          { ac: rec.ac, al: rec.al, asr: rec.asr, personnel: rec.personnel, stvols: rec.stvols },
          waterSources,
          []
        );
        setDeployment(newDeployment);
      }
    },
    [fireSource, wagons, obstacles, waterSources]
  );

  const handleReset = useCallback(() => {
    // НЕ трогаем fireSource — очаг пожара остаётся, чтобы можно было заново расставить технику
    setObstacles([]);
    setDeployment(null);
    setManualUnits([]);
    setWaterSources([]);
    setFireTrains([]);
    setFireTrainPTW({});
    setSelectedFireTrainId(null);
    setCustomPumpPositions({});
    setCustomPositions({});
    setToolMode('none');
    setPlacingUnit(null);
  }, []);

  const handleMapUpdate = useCallback(() => {
    // Перечитываем manualUnits (там новая техника)
    const freshUnits = JSON.parse(localStorage.getItem('map_manualUnits') || '[]');
    setManualUnits(freshUnits);

    setDeployment(JSON.parse(localStorage.getItem('map_deployment') || 'null'));
    setSelectedUnitId(null);
    setSelectedFireTrainId(null);

    // Синхронизируем пожарные поезда (появляются после расстановки сил на странице прогноза)
    setFireTrains(JSON.parse(localStorage.getItem('map_fireTrains') || '[]'));
    setFireTrainPTW(JSON.parse(localStorage.getItem('map_fireTrainPTW') || '{}'));

    // Очищаем старые позиции стволов (если они были)
    setCustomPositions({});
    setCustomPumpPositions({});

    // Перечитываем prediction-состояния (для огня)
    const freshInitial = JSON.parse(localStorage.getItem('prediction_initialParams') || 'null');
    const freshAdditional = JSON.parse(localStorage.getItem('prediction_additionalParams') || 'null');
    const freshStage = JSON.parse(localStorage.getItem('prediction_currentStage') || '0');
    setPredInitialParams(freshInitial && Object.keys(freshInitial).length > 0 ? freshInitial : DEFAULT_INITIAL_PARAMS);
    setPredAdditionalParams(freshAdditional && Object.keys(freshAdditional).length > 0 ? freshAdditional : DEFAULT_ADDITIONAL_PARAMS);
    setPredCurrentStage(freshStage);
  }, [setManualUnits, setCustomPositions, setCustomPumpPositions, setFireTrains, setFireTrainPTW, setPredInitialParams, setPredAdditionalParams, setPredCurrentStage, setDeployment, setSelectedUnitId, setSelectedFireTrainId]);

  const handleScreenshotScene = useCallback(() => {
    const svgElement = svgRef.current;
    if (!svgElement) {
      alert('Не удалось найти элемент карты');
      return;
    }

    try {
      const svgClone = svgElement.cloneNode(true) as SVGSVGElement;

      svgClone.setAttribute('width', '1000');
      svgClone.setAttribute('height', '600');

      const serializer = new XMLSerializer();
      const svgString = serializer.serializeToString(svgClone);

      const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(svgBlob);

      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 2000;
        canvas.height = 1200;
        const ctx = canvas.getContext('2d');

        if (!ctx) {
          alert('Не удалось создать контекст canvas');
          URL.revokeObjectURL(url);
          return;
        }

        ctx.fillStyle = '#1e2a1e';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        canvas.toBlob((blob) => {
          if (blob && navigator.clipboard && navigator.clipboard.write) {
            navigator.clipboard.write([
              new ClipboardItem({ 'image/png': blob })
            ]).then(() => {
              alert('Скриншот обстановки скопирован в буфер обмена');
            }).catch((err) => {
              console.error('Ошибка копирования в буфер:', err);
              const link = document.createElement('a');
              link.download = `пожарная-обстановка-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.png`;
              link.href = canvas.toDataURL('image/png');
              link.click();
              alert('Скриншот сохранён в файл');
            });
          } else {
            const link = document.createElement('a');
            link.download = `пожарная-обстановка-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.png`;
            link.href = canvas.toDataURL('image/png');
            link.click();
            alert('Скриншот сохранён в файл');
          }
          URL.revokeObjectURL(url);
        }, 'image/png');
      };

      img.onerror = () => {
        alert('Ошибка загрузки SVG изображения');
        URL.revokeObjectURL(url);
      };

      img.src = url;
    } catch (error) {
      console.error('Ошибка при создании скриншота:', error);
      alert('Не удалось создать скриншот обстановки');
    }
  }, []);

  const handleScreenshotFullScreen = useCallback(async () => {
    const appElement = document.querySelector('.min-h-screen') as HTMLElement;
    if (!appElement) {
      alert('Не удалось найти элемент приложения');
      return;
    }

    try {
      const canvas = await html2canvas(appElement, {
        backgroundColor: '#111827',
        scale: 2,
        useCORS: true,
        allowTaint: true,
        logging: false,
        onclone: (clonedDoc) => {
          const clonedElement = clonedDoc.querySelector('.min-h-screen') as HTMLElement;
          if (clonedElement) {
            clonedElement.style.overflow = 'visible';
          }
        }
      });

      canvas.toBlob((blob) => {
        if (blob && navigator.clipboard && navigator.clipboard.write) {
          navigator.clipboard.write([
            new ClipboardItem({ 'image/png': blob })
          ]).then(() => {
            alert('Скриншот экрана скопирован в буфер обмена');
          }).catch((err) => {
            console.error('Ошибка копирования в буфер:', err);
            const link = document.createElement('a');
            link.download = `полный-экран-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.png`;
            link.href = canvas.toDataURL('image/png');
            link.click();
            alert('Скриншот сохранён в файл');
          });
        } else {
          const link = document.createElement('a');
          link.download = `полный-экран-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.png`;
          link.href = canvas.toDataURL('image/png');
          link.click();
          alert('Скриншот сохранён в файл');
        }
      }, 'image/png');
    } catch (error) {
      console.error('Ошибка при создании скриншота:', error);
      alert('Не удалось создать скриншот экрана');
    }
  }, []);

  const changeWagonType = useCallback((wagonId: number, newType: WagonType) => {
    const newWagons = wagons.map(w => {
      if (w.id === wagonId) {
        const height = 7;
        return { ...w, type: newType, height, y: TRACK_Y - height / 2, label: `${WAGON_TYPE_INFO[newType].label} №${w.id}` };
      }
      return w;
    });
    setWagons(newWagons);
    setSelectedWagonId(null);

    if (fireSource) {
      const newDeployment = calculateDeployment(newWagons, fireSource, obstacles, resources, waterSources, manualUnits);
      setDeployment(newDeployment);
    } else {
      setDeployment(null);
    }
  }, [wagons, fireSource, obstacles, resources, waterSources, manualUnits]);

  const changeAllWagonsType = useCallback((newType: WagonType) => {
    const newWagons = wagons.map(w => {
      const height = 7;
      return { ...w, type: newType, height, y: TRACK_Y - height / 2, label: `${WAGON_TYPE_INFO[newType].label} №${w.id}` };
    });
    setWagons(newWagons);

    if (fireSource) {
      const newDeployment = calculateDeployment(newWagons, fireSource, obstacles, resources, waterSources, manualUnits);
      setDeployment(newDeployment);
    } else {
      setDeployment(null);
    }
  }, [wagons, fireSource, obstacles, resources, waterSources, manualUnits]);

  const changeUnitType = useCallback((unitId: string, newType: FireUnit['type']) => {
    const newName = newType === 'asa' ? 'АСА' : newType === 'aso' ? 'АСО' : newType === 'aux' ? 'Вспомогательная техника' : 'АЦ-40';
    const newPersonnel = newType === 'asa' ? 5 : newType === 'aso' ? 3 : newType === 'aux' ? 2 : 6;

    setManualUnits(prev => prev.map(u => {
      if (u.id !== unitId) return u;
      const crew = computeCrewComposition(newType, newPersonnel);
      return {
        ...u,
        type: newType,
        name: newName,
        personnel: newPersonnel,
        nozzles: crew.nozzles,
        hoses: crew.nozzles,
        ptvDeployed: crew.canDeployPTV,
      };
    }));

    setCustomPositions(prev => { const next = { ...prev }; delete next[unitId]; return next; });
    setCustomPumpPositions(prev => { const next = { ...prev }; delete next[unitId]; return next; });

    if (manualUnits.some(u => u.id === unitId)) setDeployment(null);
    setSelectedUnitId(null);
  }, [deployment]);

  const updateUnitDivision = useCallback((unitId: string, division: string) => {
    setManualUnits(prev => prev.map(u =>
      u.id === unitId ? { ...u, division } : u
    ));
  }, []);

  const deployPTV = useCallback((unitId: string) => {
    setManualUnits(prev => prev.map(u => {
      if (u.id === unitId) {
        if (u.personnel < 3) {
          alert('Для подачи ствола нужно минимум 3 человека (1 водитель + 2 ствольщика).');
          return { ...u, ptvDeployed: false, nozzles: 0, hoses: 0 };
        }
        return { ...u, ptvDeployed: true, hoses: u.nozzles ?? 2 };
      }
      return u;
    }));
  }, []);

  const fireWagonLabel = useMemo(() => {
    if (!fireSource) return '';
    const w = wagons.find(w => w.id === fireSource.wagonId);
    return w ? w.label : '';
  }, [fireSource, wagons]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const target = e.target as HTMLElement;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

      if (selectedFireTrainId) {
        e.preventDefault();
        setFireTrains(prev => prev.filter(t => t.id !== selectedFireTrainId));
        setFireTrainPTW(prev => {
          const copy = { ...prev };
          delete copy[selectedFireTrainId];
          return copy;
        });
        setSelectedFireTrainId(null);
        return;
      }

      if (selectedNozzle) {
        e.preventDefault();
        const { unitId, idx } = selectedNozzle;
        const decNozzle = (u: any) => {
          const cur = u.nozzles ?? distributePersonnel(u.type, u.personnel, undefined, isMainLaid(u.id)).nozzles;
          const n = Math.max(0, cur - 1);
          return { ...u, nozzles: n, hoses: n, personnel: Math.max(1, (u.personnel || 1) - 1), ptvDeployed: n > 0 };
        };
        setManualUnits(prev => prev.map(u => (u.id === unitId ? decNozzle(u) : u)));
        if (deployment) setDeployment({ ...deployment, units: deployment.units.map(u => (u.id === unitId ? decNozzle(u) : u)) });
        setCustomPositions(prev => {
          const entry = prev[unitId];
          if (!entry || !Array.isArray(entry.nozzles)) return prev;
          return { ...prev, [unitId]: { ...entry, nozzles: entry.nozzles.filter((_: any, i: number) => i !== idx) } };
        });
        setSelectedNozzle(null);
        return;
      }
      if (selectedFreePerson) {
        e.preventDefault();
        const { unitId, idx } = selectedFreePerson;
        const decPerson = (u: any) => ({ ...u, personnel: Math.max(1, (u.personnel || 1) - 1) });
        setManualUnits(prev => prev.map(u => (u.id === unitId ? decPerson(u) : u)));
        if (deployment) setDeployment({ ...deployment, units: deployment.units.map(u => (u.id === unitId ? decPerson(u) : u)) });
        setFireTrains(prev => prev.map(t => (t.id === unitId ? { ...t, personnel: Math.max(1, t.personnel - 1) } : t)));
        setCustomPositions(prev => {
          const entry = prev[unitId];
          if (!entry || !Array.isArray(entry.freePersons)) return prev;
          return { ...prev, [unitId]: { ...entry, freePersons: entry.freePersons.filter((_: any, i: number) => i !== idx) } };
        });
        setSelectedFreePerson(null);
        return;
      }

      if (selectedUnitId) {
        e.preventDefault();
        // Удаляем из deployment.units, если там есть
        if (deployment) {
          setDeployment({
            ...deployment,
            units: deployment.units.filter(u => u.id !== selectedUnitId),
          });
        }
        // Удаляем из manualUnits
        setManualUnits(prev => prev.filter(u => u.id !== selectedUnitId));
        // Убираем кастомные позиции
        setCustomPositions(prev => {
          const copy = { ...prev };
          delete copy[selectedUnitId];
          return copy;
        });
        setCustomPumpPositions(prev => {
          const copy = { ...prev };
          delete copy[selectedUnitId];
          return copy;
        });
        setSelectedUnitId(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedUnitId, selectedFireTrainId, deployment, selectedNozzle, selectedFreePerson, setDeployment, setFireTrains, setCustomPositions]);

  useEffect(() => {
    if (!highlightedUnitId) return;
    const el = unitRowRefs.current[highlightedUnitId];
    if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [highlightedUnitId]);
  useEffect(() => {
    if (!selectedPersonKey) return;
    const el = nozzleRowRefs.current[selectedPersonKey];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [selectedPersonKey]);

  useEffect(() => {
    const release = () => {
      setDragState(null);
      setPanStart(null);
      dragNozzlesRef.current = null;
      dragFreeRef.current = null;
      setIsSelecting(false);
      setSelectionBox(null);
    };
    window.addEventListener('mouseup', release);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('mouseup', release);
      window.removeEventListener('blur', release);
    };
  }, []);

  useEffect(() => {
    if (!panStart) return;
    const prev = document.body.style.cursor;
    document.body.style.cursor = 'move';
    return () => { document.body.style.cursor = prev; };
  }, [panStart]);

  return (
    <div className="h-screen bg-gray-900 text-white flex flex-col overflow-hidden">
      <header className="bg-gradient-to-r from-gray-800 to-gray-900 border-b border-gray-700 px-4 py-2 shadow-lg flex-shrink-0">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 bg-gradient-to-br from-red-600 to-red-800 rounded-lg flex items-center justify-center">
              <span className="text-lg">🚒</span>
            </div>
            <div>
              <h1 className="text-sm font-bold">Нейромодуль прогнозирования оперативных параметров тушения пассажирского ЖД состава</h1>
              <p className="text-[10px] text-gray-400">Версия {APP_VERSION}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <ServerStatus />
            <Link
              to="/prediction"
              className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-600 rounded-lg text-xs font-semibold"
              style={{ display: 'none' }}
            >
              📊 Прогнозирование
            </Link>
            {/* Кнопка "Имеющиеся силы" временно скрыта. Функционал сохранён — при необходимости вернуть из истории. */}
            {/* <button onClick={() => setShowResources(true)} className="px-3 py-1.5 bg-indigo-700 hover:bg-indigo-600 rounded-lg text-xs font-semibold">📋 Имеющиеся силы на пожаре</button> */}
            <div className="relative">
              <button
                onClick={() => setShowAddTechMenu(v => !v)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${placingUnit ? 'bg-red-600' : 'bg-gray-700 hover:bg-gray-600'}`}
              >
                {placingUnit
                  ? `👉 Кликните: ${placingUnit === 'ac' ? 'АЦ-40' : placingUnit === 'asa' ? 'АСА' : 'АСО'}`
                  : '+ Добавить технику ▾'}
              </button>
              {showAddTechMenu && (
                <div className="absolute top-full left-0 mt-1 bg-gray-800 border border-gray-600 rounded-lg shadow-xl z-50 min-w-[180px]">
                  <button
                    onClick={() => { setPlacingUnit('ac'); setShowAddTechMenu(false); }}
                    className="w-full text-left px-3 py-2 text-xs hover:bg-gray-700 rounded-t-lg"
                  >
                    🚒 АЦ-40 (автоцистерна)
                  </button>
                  <button
                    onClick={() => { setPlacingUnit('asa'); setShowAddTechMenu(false); }}
                    className="w-full text-left px-3 py-2 text-xs hover:bg-gray-700"
                  >
                    🚑 АСА (аварийно-спасательный)
                  </button>
                  <button
                    onClick={() => { setPlacingUnit('aso'); setShowAddTechMenu(false); }}
                    className="w-full text-left px-3 py-2 text-xs hover:bg-gray-700"
                  >
                    📡 АСО (связь и освещение)
                  </button>
                  <button
                    onClick={() => {
                      const trainId = `train-${Date.now()}`;
                      const mainTrainRightEdge = Math.max(...wagons.map(w => w.x + w.width));
                      const startX = mainTrainRightEdge + 100;
                      if (startX + 3 * 56 > 990) {
                        alert('Недостаточно места для пожарного поезда');
                        return;
                      }
                      const trainWagons: Wagon[] = [];
                      for (let i = 0; i < 3; i++) {
                        const isTank = i === 1;
                        trainWagons.push({
                          id: i + 1,
                          x: startX + i * 56,
                          y: TRACK_Y - 3.5,
                          width: 50,
                          height: 7,
                          type: isTank ? 'tank' : 'freight',
                          label: isTank ? `Цистерна ПП ${i + 1}` : `Вагон ПП ${i + 1}`,
                        });
                      }
                      setFireTrains(prev => [...prev, { id: trainId, wagons: trainWagons, personnel: 2 }]);
                      setShowAddTechMenu(false);
                    }}
                    className="w-full text-left px-3 py-2 text-xs hover:bg-gray-700 rounded-b-lg border-t border-gray-700"
                  >
                    🚂 Пожарный поезд
                  </button>
                </div>
              )}
            </div>

            <PlacementShuffleButton
              onClick={() => runShuffle(placementVariant + 1)}
              disabled={!fireSource || ((deployment?.units?.length ?? 0) + manualUnits.length) === 0}
              active={placementVariant > 0}
            />
            {placementVariant === 0 ? (
              <span className="text-[9px] text-emerald-300/70">рекомендованная</span>
            ) : (
              <span className="text-[9px] text-amber-300/80">вариант {placementVariant} · +{placementDelta}%</span>
            )}
            {placementUnplaced.length > 0 && (
              <span className="text-[9px] text-red-300">не размещено: {placementUnplaced.length}</span>
            )}
            <button onClick={() => setShowHelp(true)} className="px-2 py-1.5 bg-gray-700 rounded-lg text-xs">❓</button>
            <button onClick={handleReset} className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 rounded-lg text-xs font-semibold">🗑 Очистить расстановку</button>
            <button
              onClick={() => {
                if (!confirm('Начать новый пожар? Вся обстановка карты и данные прогноза будут очищены.')) return;
                setWagons(generateDefaultWagons());
                setFireSource(null);
                setObstacles([]);
                setDeployment(null);
                setManualUnits([]);
                setFireTrains([]);
                setWaterSources([]);
                setResources(DEFAULT_RESOURCES);
                setUseCustomResources(false);
                setCustomPositions({});
                setCustomPumpPositions({});
                setFireTrainPTW({});
                setScale(1);
                setNorthAngle(0);
                setPlacementVariant(0);
                setPlacementDelta(0);
                setPlacementUnplaced([]);
                baseCostRef.current = 0;
                setToolMode('none');
                ['prediction_initialParams', 'prediction_additionalParams', 'prediction_currentStage',
                 'prediction_stageResults', 'prediction_workDate', 'prediction_workTime',
                 'prediction_finalSubmitted',
                  'prediction_stageActuals', 'prediction_currentActuals',
                  'map_northAngle',
                  'prediction_stageSent', 'prediction_partialSentStage', 'prediction_fireId',
                  'map_wagons', 'map_fireSource', 'map_obstacles', 'map_deployment',
                 'map_manualUnits', 'map_fireTrains', 'map_waterSources', 'map_resources',
                 'map_useCustomResources', 'map_customPositions', 'map_customPumpPositions',
                 'map_fireTrainPTW', 'map_scale'].forEach(k => localStorage.removeItem(k));
                setPanelResetKey(k => k + 1);
                setPredInitialParams(DEFAULT_INITIAL_PARAMS);
                setPredAdditionalParams(DEFAULT_ADDITIONAL_PARAMS);
                setPredCurrentStage(0);
                setSelectedUnitId(null);
                setSelectedFireTrainId(null);
                setSelectedWagonId(null);
              }}
              className="px-3 py-1.5 bg-red-700 hover:bg-red-600 rounded-lg text-xs font-semibold"
            >
              🔄 Новый пожар
            </button>
              <button onClick={handleScreenshotScene} className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 rounded-lg text-xs font-semibold">📷 Скриншот обстановки</button>
            <button onClick={handleScreenshotFullScreen} className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 rounded-lg text-xs font-semibold">🖥 Скриншот экрана</button>
          </div>
        </div>
      </header>

      <div className="flex flex-1 overflow-hidden">
        <aside style={{ width: leftPanelWidth }} className="bg-gray-800/95 border-r border-gray-700 flex flex-col overflow-hidden relative shrink-0">
          <div className="p-3 overflow-y-auto flex-1 space-y-3 min-h-0 [scrollbar-width:thin] [scrollbar-color:rgba(56,189,248,.5)_rgba(15,23,42,.6)] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-slate-900/60 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-sky-500/45 [&::-webkit-scrollbar-thumb:hover]:bg-sky-400/80">
            <div>
              <SectionHeader title="🧰 Инструменты" collapsed={isCollapsed('tools')} onToggle={() => toggleSection('tools')} />
              {!isCollapsed('tools') && (
                <>
                  <div className="grid grid-cols-2 gap-1">
                    <button onClick={() => setToolMode(toolMode === 'fire' ? 'none' : 'fire')} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'fire' ? 'bg-orange-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>🔥 Очаг</button>
                    <button onClick={() => setToolMode(toolMode === 'obstacle' ? 'none' : 'obstacle')} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'obstacle' ? 'bg-yellow-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>🧱 Препятствия</button>
                    <button onClick={() => setToolMode(toolMode === 'water' ? 'none' : 'water')} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'water' ? 'bg-cyan-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>💧 Водоисточник</button>
                    <button onClick={() => setToolMode(toolMode === 'select' ? 'none' : 'select')} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'select' ? 'bg-blue-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>✋ Перемещение</button>
                    <button onClick={() => setToolMode(toolMode === 'selection' ? 'none' : 'selection')} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'selection' ? 'bg-purple-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>⬚ Выделение области</button>
                    <button onClick={() => { setToolMode(toolMode === 'ruler' ? 'none' : 'ruler'); setRulerPoints([]); }} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'ruler' ? 'bg-pink-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>📏 Линейка</button>
                    {toolMode === 'ruler' && rulerPoints.length > 0 && (
                      <button onClick={() => setRulerPoints([])} className="px-2 py-1.5 rounded text-[11px] font-medium bg-pink-700 hover:bg-pink-600">🗑 Сброс</button>
                    )}
                    <button onClick={() => setToolMode('none')} className={`px-2 py-1.5 rounded text-[11px] font-medium ${toolMode === 'none' ? 'bg-green-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>👁 Просмотр</button>
                  </div>

                  <div className="mt-2 pt-2 border-t border-gray-700/60">
                    <div className="text-[9px] text-gray-400 mb-1">Тип поезда</div>
                    <div className="grid grid-cols-2 gap-1">
                      {(Object.keys(WAGON_TYPE_INFO) as WagonType[]).map(type => (
                        <button key={type} onClick={() => changeAllWagonsType(type)} className="px-1.5 py-1 rounded text-[10px] font-medium flex items-center gap-1 bg-gray-700/80 hover:bg-gray-600">
                          <span className="text-xs">{WAGON_TYPE_INFO[type].icon}</span>
                          <span>{WAGON_TYPE_INFO[type].label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

            {toolMode === 'fire' && (
              <div className="p-2.5 bg-orange-900/20 rounded-lg border border-orange-500/30">
                <h3 className="text-[11px] font-semibold text-orange-400 mb-1.5">🔥 Параметры пожара</h3>
                <div className="space-y-2">
                  <div>
                    <label className="text-[10px] text-gray-400 block mb-0.5">Интенсивность</label>
                    <div className="flex gap-1">
                      {([['low', 'Слабая'], ['medium', 'Средняя'], ['high', 'Сильная']] as const).map(([val, label]) => (
                        <button key={val} onClick={() => setFireIntensity(val)} className={`flex-1 px-1 py-1 rounded text-[10px] font-medium ${fireIntensity === val ? val === 'low' ? 'bg-yellow-700' : val === 'medium' ? 'bg-orange-700' : 'bg-red-700' : 'bg-gray-700 hover:bg-gray-600'}`}>{label}</button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="text-[10px] text-gray-400 block mb-0.5">Характер</label>
                    <select value={fireType} onChange={e => setFireType(e.target.value as FireSource['type'])} className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600">
                      <option value="wagon_body">Корпус вагона</option>
                      <option value="tank">Цистерна (ГЖ/ЛЖ)</option>
                      <option value="undercarriage">Ходовая часть</option>
                      <option value="cargo">Груз на платформе</option>
                    </select>
                  </div>
                  <p className="text-[10px] text-orange-300/70 italic">👆 Кликните на вагон</p>
                </div>
              </div>
            )}

            {toolMode === 'obstacle' && (
              <div className="p-2.5 bg-yellow-900/20 rounded-lg border border-yellow-500/30">
                <h3 className="text-[11px] font-semibold text-yellow-400 mb-1.5">🧱 Тип препятствия</h3>
                <div className="grid grid-cols-2 gap-1">
                  {(Object.keys(OBSTACLE_DEFAULTS) as ObstacleType[]).map(type => (
                    <button key={type} onClick={() => setObstacleType(type)} className={`px-1.5 py-1 rounded text-[10px] font-medium flex items-center gap-1 ${obstacleType === type ? 'bg-yellow-600' : 'bg-gray-700 hover:bg-gray-600'}`}>
                      <span className="text-xs">{OBSTACLE_DEFAULTS[type].icon}</span>
                      <span>{OBSTACLE_DEFAULTS[type].label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {toolMode === 'water' && (
              <div className="p-2.5 bg-cyan-900/20 rounded-lg border border-cyan-500/30">
                <h3 className="text-[11px] font-semibold text-cyan-400 mb-1.5">💧 Тип водоисточника</h3>
                <div className="space-y-1">
                  <button onClick={() => setWaterSourceType('pond')} className={`w-full px-2 py-1.5 rounded text-[10px] font-medium flex items-center gap-2 ${waterSourceType === 'pond' ? 'bg-cyan-600' : 'bg-gray-700 hover:bg-gray-600'}`}>
                    <span className="text-sm">🏊</span>
                    <span>Водоём</span>
                  </button>
                  <button onClick={() => setWaterSourceType('river')} className={`w-full px-2 py-1.5 rounded text-[10px] font-medium flex items-center gap-2 ${waterSourceType === 'river' ? 'bg-cyan-600' : 'bg-gray-700 hover:bg-gray-600'}`}>
                    <span className="text-sm">🌊</span>
                    <span>Река</span>
                  </button>
                </div>
                <p className="text-[9px] text-cyan-300/70 italic mt-2">👆 Кликните на карту для размещения (макс. 4)</p>
              </div>
            )}
                </>
              )}
            </div>
            
            {selectedWagonId && (
              <div className="p-2.5 bg-purple-900/20 rounded-lg border border-purple-500/30">
                <div className="flex items-center justify-between mb-1.5">
                  <h3 className="text-[11px] font-semibold text-purple-400">Вагон №{selectedWagonId}</h3>
                  <button onClick={() => setSelectedWagonId(null)} className="text-[9px] text-purple-400">✕</button>
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {(Object.keys(WAGON_TYPE_INFO) as WagonType[]).map(type => (
                    <button key={type} onClick={() => changeWagonType(selectedWagonId, type)} className={`px-1.5 py-1 rounded text-[10px] font-medium flex items-center gap-1 ${wagons.find(w => w.id === selectedWagonId)?.type === type ? 'bg-purple-600' : 'bg-gray-700 hover:bg-gray-600'}`}>
                      <span className="text-xs">{WAGON_TYPE_INFO[type].icon}</span>
                      <span>{WAGON_TYPE_INFO[type].label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {fireSource && (
              <div className="p-2 bg-red-900/20 rounded-lg border border-red-500/30">
                <h3 className="text-[10px] font-semibold text-red-400 mb-1">🔥 Очаг: {fireWagonLabel}</h3>
                <div className="text-[10px] text-gray-300 space-y-0.5">
                  <p>Интенсивность: {fireSource.intensity === 'low' ? 'Слабая' : fireSource.intensity === 'medium' ? 'Средняя' : 'Сильная'}</p>
                  <p>Тип: {fireSource.type === 'wagon_body' ? 'Корпус' : fireSource.type === 'tank' ? 'Цистерна' : fireSource.type === 'undercarriage' ? 'Ходовая' : 'Груз'}</p>
                </div>
              </div>
            )}

            {waterSources.length > 0 && toolMode !== 'water' && (
              <div className="p-2 bg-cyan-900/20 rounded-lg border border-cyan-500/30">
                <div className="flex items-center justify-between mb-1">
                  <h3 className="text-[10px] font-semibold text-cyan-400">💧 Водоисточники ({waterSources.length}/4)</h3>
                  <button onClick={() => setWaterSources([])} className="text-[9px] text-cyan-400 hover:text-cyan-300">Очистить все</button>
                </div>
                <div className="space-y-1">
                  {waterSources.map(ws => (
                    <div key={ws.id} className="flex items-center justify-between text-[9px] text-gray-300">
                      <span>{ws.type === 'pond' ? '🏊' : '🌊'} {ws.label}</span>
                      <button onClick={() => setWaterSources(prev => prev.filter(w => w.id !== ws.id))} className="text-red-400 hover:text-red-300">✕</button>
                    </div>
                  ))}
                </div>
                <p className="text-[9px] text-gray-400 mt-1">Техника размещается со стороны ближайшего водоисточника</p>
              </div>
            )}

            {!deployment && manualUnits.length > 0 && (
              <div className="p-2.5 bg-blue-900/20 rounded-lg border border-blue-500/30">
                <h3 className="text-[11px] font-semibold text-blue-400 mb-1.5">📌 Добавленная техника</h3>
                <div className="space-y-1">
                  {manualUnits.map(unit => {
                    const isHi = unit.id === highlightedUnitId;
                    return (
                      <div
                        key={unit.id}
                        ref={el => { unitRowRefs.current[unit.id] = el; }}
                        onClick={() => {
                          setSelectedNozzle(null);
                          setSelectedFreePerson(null);
                          setSelectedFireTrainId(null);
                          setSelectedWagonId(null);
                          setSelectedUnitId(unit.id);
                        }}
                        className={`flex items-center justify-between rounded px-2 py-1 cursor-pointer border transition-colors ${isHi ? 'bg-cyan-600/30 border-cyan-400/70' : 'bg-gray-700/60 border-transparent hover:bg-gray-600/70'}`}
                      >
                        <span className={`text-[10px] ${isHi ? 'text-cyan-100 font-semibold' : 'text-gray-300'}`}>{unit.name}</span>
                        {unit.type === 'aux' ? (
                          <span className="text-amber-300 text-[9px]">👷 вспом.</span>
                        ) : (
                          <span className={`text-[9px] ${unit.ptvDeployed ? 'text-green-400' : 'text-yellow-400'}`}>
                            {unit.ptvDeployed ? '✓ ПТВ' : '⚠ Без ПТВ'}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="text-[9px] text-gray-400 mt-2 italic">Выберите машину для расстановки ПТВ</p>
              </div>
            )}

            {selectedUnitId && (
              <div className="p-2.5 bg-cyan-900/20 rounded-lg border border-cyan-500/30">
                <div className="flex items-center justify-between mb-1.5">
                  <h3 className="text-[11px] font-semibold text-cyan-400">
                    {[...(deployment?.units || []), ...manualUnits].find(u => u.id === selectedUnitId)?.name}
                  </h3>
                  {(() => {
                    const unit = [...(deployment?.units || []), ...manualUnits].find(u => u.id === selectedUnitId);
                    return unit?.type === 'aux' ? (
                      <span title="Экипаж вспомогательной машины: 1 водитель, остальные — свободные. Стволы и рукава не подаются." className="ml-2 text-amber-300 cursor-help">👷</span>
                    ) : null;
                  })()}
                  <button onClick={() => setSelectedUnitId(null)} className="text-[9px] text-cyan-400">✕</button>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="text-[9px] text-gray-400 block mb-0.5">Тип техники:</label>
                    <div className="grid grid-cols-2 gap-1">
                      {(['ac', 'asa', 'aso', 'aux'] as const).map(type => (
                        <button key={type} onClick={() => changeUnitType(selectedUnitId, type)} className={`px-1.5 py-1 rounded text-[9px] font-medium ${[...(deployment?.units || []), ...manualUnits].find(u => u.id === selectedUnitId)?.type === type ? 'bg-cyan-600' : 'bg-gray-700/80 hover:bg-gray-600'}`}>
                          {type === 'asa' ? 'АСА' : type === 'aso' ? 'АСО' : type === 'aux' ? 'Вспом.' : 'АЦ'}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="text-[9px] text-gray-400 block mb-0.5">Описание:</label>
                    <input
                      type="text"
                      placeholder="Описание техники"
                      value={[...(deployment?.units || []), ...manualUnits].find(u => u.id === selectedUnitId)?.name || ''}
                      onChange={e => {
                        const val = e.target.value;
                        const inDeployment = deployment?.units.some(u => u.id === selectedUnitId);
                        const inManual = manualUnits.some(u => u.id === selectedUnitId);
                        if (inDeployment && deployment) {
                          setDeployment({
                            ...deployment,
                            units: deployment.units.map(u =>
                              u.id === selectedUnitId ? { ...u, name: val } : u
                            ),
                          });
                        }
                        if (inManual) {
                          setManualUnits(prev => prev.map(u => {
                            if (u.id === selectedUnitId) return { ...u, name: val };
                            return u;
                          }));
                        }
                      }}
                      className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600"
                    />
                  </div>
                  <div>
                    <label className="text-[9px] text-gray-400 block mb-0.5">Подразделение:</label>
                    <input
                      type="text"
                      placeholder="Напр.: ПЧ-12"
                      value={(manualUnits.find(u => u.id === selectedUnitId) as ManualUnit | undefined)?.division || ''}
                      onChange={e => updateUnitDivision(selectedUnitId, e.target.value)}
                      className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600"
                    />
                  </div>
                  {(() => {
                    const allUnits = [...(deployment?.units || []), ...manualUnits];
                    const unit = allUnits.find(u => u.id === selectedUnitId);
                    if (!unit) return null;
                    const maxP = unit.type === 'aso' ? 10 : 6;
                    return (
                      <div>
                        <label className="text-[9px] text-gray-400 block mb-0.5">Экипаж (чел.):</label>
                        <input
                          type="number"
                          min="1"
                          max={maxP}
                          value={unit.personnel}
                          onChange={e => {
                            const val = Math.max(1, Math.min(maxP, parseInt(e.target.value, 10) || 1));
                            const inDeployment = deployment?.units.some(u => u.id === selectedUnitId);
                            const inManual = manualUnits.some(u => u.id === selectedUnitId);
                            if (inDeployment && deployment) {
                              setDeployment({
                                ...deployment,
                                units: deployment.units.map(u =>
                                  u.id === selectedUnitId ? { ...u, personnel: val } : u
                                ),
                              });
                            }
                            if (inManual) {
                              setManualUnits(prev => prev.map(u => {
                                if (u.id === selectedUnitId) {
                                  const newPersonnel = val;
                                  const crew = computeCrewComposition(u.type, newPersonnel);
                                  return {
                                    ...u,
                                    personnel: newPersonnel,
                                    nozzles: crew.nozzles,
                                    hoses: crew.nozzles,
                                    ptvDeployed: crew.canDeployPTV,
                                  };
                                }
                                return u;
                              }));
                              setCustomPositions(prev => { const next = { ...prev }; delete next[selectedUnitId!]; return next; });
                            }
                          }}
                          className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600"
                        />
                      </div>
                    );
                  })()}
                  {(() => {
                    const unit = [...(deployment?.units || []), ...manualUnits].find(u => u.id === selectedUnitId);
                    if (!unit || unit.type === 'aso' || unit.type === 'aux') return null;
                    const maxN = computeCrewComposition(unit.type, unit.personnel).nozzles;
                    const cur = unit.nozzles ?? maxN;
                    return (
                      <div>
                        <label className="flex items-center gap-1 text-[9px] text-gray-300 mb-1">
                          <input
                            type="checkbox"
                            checked={isMainLaid(unit.id)}
                            onChange={e => {
                              setMainLaid(unit.id, e.target.checked);
                              if (!e.target.checked) {
                                const v = 0;
                                const inManual = manualUnits.some(u => u.id === selectedUnitId);
                                if (inManual) {
                                  setManualUnits(prev => prev.map(u => u.id === selectedUnitId ? { ...u, nozzles: v } : u));
                                }
                                if (deployment && deployment.units.some(u => u.id === selectedUnitId)) {
                                  setDeployment({ ...deployment, units: deployment.units.map(u => u.id === selectedUnitId ? { ...u, nozzles: v } : u) });
                                }
                                setCustomPositions(prev => { const next = { ...prev }; delete next[selectedUnitId!]; return next; });
                              }
                            }}
                          />
                          Магистральная линия проложена (разветвление РТ-80)
                        </label>
                        <label className="text-[9px] text-gray-400 block mb-0.5">Рабочих линий от РТ-80 (стволов, макс. {maxN}):</label>
                        <input
                          type="number"
                          min={0}
                          max={maxN}
                          value={cur}
                          disabled={!isMainLaid(unit.id)}
                          onChange={e => {
                            const v = Math.max(0, Math.min(maxN, Math.floor(Number(e.target.value) || 0)));
                            const inManual = manualUnits.some(u => u.id === selectedUnitId);
                            if (inManual) {
                              setManualUnits(prev => prev.map(u => u.id === selectedUnitId ? { ...u, nozzles: v, hoses: v, ptvDeployed: v > 0 } : u));
                            }
                            if (deployment && deployment.units.some(u => u.id === selectedUnitId)) {
                              setDeployment({ ...deployment, units: deployment.units.map(u => u.id === selectedUnitId ? { ...u, nozzles: v, hoses: v } : u) });
                            }
                            setCustomPositions(prev => { const next = { ...prev }; delete next[selectedUnitId!]; return next; });
                          }}
                          className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600"
                        />
                        {cur === 0 && <div className="text-[9px] text-gray-500 mt-0.5">Магистраль до РТ-80, без рабочих линий и стволов.</div>}
                        {(() => {
                          const n = Math.max(0, Math.min(cur, maxN));
                          if (n === 0) return null;
                          return (
                            <div className="mt-2 space-y-1">
                              <div className="text-[9px] text-gray-400">Типы стволов:</div>
                              {Array.from({ length: n }, (_, i) => {
                                const t = nozzleTypeOf(unit.id, i);
                                return (
                                  <div key={i}
                                    className={`rounded px-1 py-0.5 ${selectedPersonKey === `person:${unit.id}-op${i}` ? 'bg-amber-500/20 ring-1 ring-amber-400/60' : ''}`}
                                    ref={el => { nozzleRowRefs.current[`person:${unit.id}-op${i}`] = el; }}
                                    onClick={() => {
                                      setSelectedPersonKey(`person:${unit.id}-op${i}`);
                                      setSelectedNozzle({ unitId: unit.id, idx: i });
                                    }}>
                                    <div className="flex items-center gap-1">
                                      <span className="text-[9px] text-gray-500 w-4">#{i + 1}</span>
                                      <select
                                        value={t.id}
                                        title={nozzleTooltip(t)}
                                        onClick={e => e.stopPropagation()}
                                        onChange={e => setNozzleTypeMap(prev => ({ ...prev, [`${unit.id}:${i}`]: e.target.value }))}
                                        className="flex-1 px-1 py-0.5 bg-gray-700 rounded text-[10px] border border-gray-600">
                                        <optgroup label="Водяные">{NOZZLE_TYPES.filter(x => x.group === 'water').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>
                                        <optgroup label="Пенные">{NOZZLE_TYPES.filter(x => x.group === 'foam').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>
                                        <optgroup label="Лафетные">{NOZZLE_TYPES.filter(x => x.group === 'monitor').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>
                                      </select>
                                      <span className="text-[9px] text-sky-300 whitespace-nowrap">{t.water} л/с</span>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })()}
                      {(() => {
                        const tank = tankOf(unit.id, false);
                        const e = enduranceByUnit[unit.id];
                        return (
                          <div className="mt-2 space-y-1">
                            <label className="text-[9px] text-gray-400 block">Тип АЦ:</label>
                            <select value={tank.typeId}
                              onChange={ev => { const t = tankTypeById(ev.target.value); setTank(unit.id, { typeId: t.id, water: t.water, foam: t.foam }); }}
                              className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600">
                              {AC_TANK_TYPES.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                            </select>
                            <label className={`flex items-center gap-1 text-[9px] ${nearSource(unit) ? 'text-gray-300' : 'text-gray-500'}`}>
                              <input type="checkbox" checked={onSourceOf(unit)} disabled={!nearSource(unit)}
                                onChange={ev => setOnSourceMap(prev => ({ ...prev, [unit.id]: ev.target.checked }))} />
                              Установлена на водоисточник
                            </label>
                            {!nearSource(unit) && (
                              <div className="text-[9px] text-gray-500">Нет водоисточника в радиусе 10 м — питание от бака.</div>
                            )}
                            <div className="flex gap-1">
                              <label className="flex-1 text-[9px] text-gray-400">Вода, л
                                <input type="number" min={0} value={tank.water} onChange={ev => setTank(unit.id, { water: Math.max(0, Number(ev.target.value) || 0) })} className="w-full px-1 py-0.5 bg-gray-700 rounded text-[10px] border border-gray-600" /></label>
                              <label className="flex-1 text-[9px] text-gray-400">ПО, л
                                <input type="number" min={0} value={tank.foam} onChange={ev => setTank(unit.id, { foam: Math.max(0, Number(ev.target.value) || 0) })} className="w-full px-1 py-0.5 bg-gray-700 rounded text-[10px] border border-gray-600" /></label>
                            </div>
                            <div className="text-[9px] mt-1">
                              Вода: <span className={e?.unlimited ? 'text-emerald-300' : 'text-amber-300'}>{e?.unlimited ? '∞ (водоисточник)' : fmtDur(e?.waterSec ?? Infinity)}</span>
                              {' · '}ПО: <span className="text-emerald-300">{fmtDur(e?.foamSec ?? Infinity)}</span>
                            </div>
                          {(() => {
                            const d = distributePersonnel(unit.type, unit.personnel, unit.nozzles ?? 0, isMainLaid(unit.id));
                            return (
                              <div className="mt-2 p-1.5 bg-gray-700/30 rounded border border-gray-600/30 text-[9px]">
                                <div className="text-gray-400 mb-0.5">Состав экипажа:</div>
                                <div className="flex justify-between text-gray-300"><span>Ствольщиков:</span><span className="text-sky-300">{d.nozzles}</span></div>
                                <div className="flex justify-between text-gray-300"><span>На разветвлении:</span><span className="text-sky-300">{d.atBranch}</span></div>
                                <div className="flex justify-between text-gray-300"><span>Водитель:</span><span className="text-sky-300">{d.atVehicle}</span></div>
                                <div className="flex justify-between text-gray-300"><span>Свободных:</span><span className="text-sky-300">{d.free}</span></div>
                                <div className="flex justify-between text-gray-200 font-semibold mt-0.5 pt-0.5 border-t border-gray-600/30"><span>Итого:</span><span>{d.nozzles + d.atBranch + d.atVehicle + d.free}</span></div>
                              </div>
                            );
                          })()}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })()}
                  {(() => {
                    const selectedManualUnit = manualUnits.find(u => u.id === selectedUnitId);
                    if (selectedManualUnit && !selectedManualUnit.ptvDeployed && selectedManualUnit.type !== 'aso') {
                      return (
                        <button onClick={() => deployPTV(selectedUnitId)} className="w-full py-1.5 bg-green-600 hover:bg-green-500 rounded text-[10px] font-semibold">
                          🔧 Расставить ПТВ
                        </button>
                      );
                    }
                    return null;
                  })()}
                </div>
              </div>
            )}
            
            {selectedFireTrainId && fireTrains.some(t => t.id === selectedFireTrainId) && (
              <div className="p-2.5 bg-red-900/20 rounded-lg border border-red-500/30">
                <div className="flex items-center justify-between mb-1.5">
                  <h3 className="text-[11px] font-semibold text-red-400">🚂 Пожарный поезд</h3>
                  <button onClick={() => setSelectedFireTrainId(null)} className="text-[9px] text-red-400">✕</button>
                </div>
                <div className="space-y-2">
                  <p className="text-[9px] text-gray-300">Выбран пожарный поезд</p>
                  {(() => {
                    const train = fireTrains.find(t => t.id === selectedFireTrainId);
                    if (!train) return null;
                    return (
                      <div>
                        <label className="text-[9px] text-gray-400 block mb-0.5">Экипаж (чел.):</label>
                        <input
                          type="number"
                          min="1"
                          max="20"
                          value={train.personnel}
                          onChange={e => {
                            const val = Math.max(1, Math.min(20, parseInt(e.target.value, 10) || 1));
                            setFireTrains(prev => prev.map(t =>
                              t.id === selectedFireTrainId ? { ...t, personnel: val } : t
                            ));
                          }}
                          className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600"
                        />
                      </div>
                    );
                  })()}
                    {(() => {
                      const t = fireTrains.find(x => x.id === selectedFireTrainId);
                      if (!t) return null;
                      const lines = linesOf(t.id);
                      const d = distributePersonnel('train', t.personnel, trainNozzles[t.id], true, lines);
                      const maxNoz = Math.max(0, Math.min(3 * lines, t.personnel - 1 - lines));
                      return (
                        <div className="mt-2 space-y-1">
                          <label className="text-[9px] text-gray-400 block">Магистральных линий (1–4):</label>
                          <input type="number" min={1} max={4} value={lines}
                            onChange={e => {
                              const v = Math.max(1, Math.min(4, Math.floor(Number(e.target.value) || 1)));
                              if (d.nozzles > 3 * v) { setTrainWarn('Разветвление не может обеспечить такое количество стволов'); return; }
                              setTrainWarn(null);
                              setTrainMainLines(prev => ({ ...prev, [t.id]: v }));
                            }}
                            className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600" />
                          <label className="text-[9px] text-gray-400 block mt-1">Стволов (макс. {maxNoz}):</label>
                          <input type="number" min={0} max={maxNoz} value={d.nozzles}
                            onChange={e => {
                              const v = Math.max(0, Math.floor(Number(e.target.value) || 0));
                              if (v > 3 * lines) { setTrainWarn('Разветвление не может обеспечить такое количество стволов'); return; }
                              if (v > maxNoz) { setTrainWarn('Не хватает экипажа: нужен 1 водитель и по 1 на каждое разветвление'); return; }
                              setTrainWarn(null);
                              setTrainNozzles(prev => ({ ...prev, [t.id]: v }));
                            }}
                            className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600" />
                          {trainWarn && <div className="text-[9px] text-red-300 mt-1">⚠️ {trainWarn}</div>}
                          <div className="text-[9px] text-gray-500 mt-1">
                            Водитель: {d.atVehicle} · На разветвлениях: {d.atBranch} · Ствольщиков: {d.nozzles} · Свободных: {d.free}
                          </div>
                          {lines > d.atBranch && (
                            <div className="text-[9px] text-amber-300/80 mt-0.5">
                              Экипажа хватает только на {d.atBranch} разветвлени{d.atBranch === 1 ? 'е' : 'я'} из {lines}
                            </div>
                          )}
                          {d.nozzles > 0 && (
                            <>
                              <div className="text-[9px] text-gray-400">Типы стволов:</div>
                              {Array.from({ length: d.nozzles }, (_, i) => {
                                const nt = nozzleTypeOf(t.id, i);
                                return (
                                  <div key={i}
                                    className={`rounded px-1 py-0.5 ${selectedPersonKey === `person:${t.id}-train-op-${i}` ? 'bg-amber-500/20 ring-1 ring-amber-400/60' : ''}`}
                                    ref={el => { nozzleRowRefs.current[`person:${t.id}-train-op-${i}`] = el; }}
                                    onClick={() => {
                                      setSelectedPersonKey(`person:${t.id}-train-op-${i}`);
                                      selectPersonOwner(t.id);
                                    }}>
                                    <div className="flex items-center gap-1">
                                      <span className="text-[9px] text-gray-500 w-4">#{i + 1}</span>
                                      <select value={nt.id} title={nozzleTooltip(nt)}
                                        onClick={e => e.stopPropagation()}
                                        onChange={e => setNozzleTypeMap(prev => ({ ...prev, [`${t.id}:${i}`]: e.target.value }))}
                                        className="flex-1 px-1 py-0.5 bg-gray-700 rounded text-[10px] border border-gray-600">
                                        <optgroup label="Водяные">{NOZZLE_TYPES.filter(x => x.group === 'water').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>
                                        <optgroup label="Пенные">{NOZZLE_TYPES.filter(x => x.group === 'foam').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>
                                        <optgroup label="Лафетные">{NOZZLE_TYPES.filter(x => x.group === 'monitor').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>
                                      </select>
                                      <span className="text-[9px] text-sky-300 whitespace-nowrap">{nt.water} л/с</span>
                                    </div>
                                  </div>
                                );
                              })}
                            </>
                          )}
                        </div>
                      );
                    })()}
                  {(() => {
                    const t = fireTrains.find(x => x.id === selectedFireTrainId);
                    if (!t) return null;
                    const tank = tankOf(t.id, true);
                    const e = enduranceByUnit[t.id];
                    return (
                      <div className="mt-2 space-y-1">
                        <label className="text-[9px] text-gray-400 block">Запас воды, м³ (100–200):</label>
                        <input type="number" min={100} max={200} value={Math.round(tank.water / 1000)}
                          onChange={ev => setTank(t.id, { water: Math.max(100, Math.min(200, Number(ev.target.value) || 100)) * 1000 })}
                          className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600" />
                        <label className="text-[9px] text-gray-400 block">ПО, л:</label>
                        <input type="number" min={0} value={tank.foam} onChange={ev => setTank(t.id, { foam: Math.max(0, Number(ev.target.value) || 0) })} className="w-full px-2 py-1 bg-gray-700 rounded text-[10px] border border-gray-600" />
                        <div className="text-[9px] mt-1">Вода: <span className="text-amber-300">{fmtDur(e?.waterSec ?? Infinity)}</span> · ПО: <span className="text-emerald-300">{fmtDur(e?.foamSec ?? Infinity)}</span></div>
                      {(() => {
                        const d = distributePersonnel('train', t.personnel, trainNozzles[t.id], !!fireTrainPTW[t.id], linesOf(t.id));
                        return (
                          <div className="mt-2 p-1.5 bg-gray-700/30 rounded border border-gray-600/30 text-[9px]">
                            <div className="text-gray-400 mb-0.5">Состав экипажа:</div>
                            <div className="flex justify-between text-gray-300"><span>Ствольщиков:</span><span className="text-sky-300">{d.nozzles}</span></div>
                            <div className="flex justify-between text-gray-300"><span>На разветвлении:</span><span className="text-sky-300">{d.atBranch}</span></div>
                            <div className="flex justify-between text-gray-300"><span>Водитель:</span><span className="text-sky-300">{d.atVehicle}</span></div>
                            <div className="flex justify-between text-gray-300"><span>Свободных:</span><span className="text-sky-300">{d.free}</span></div>
                            <div className="flex justify-between text-gray-200 font-semibold mt-0.5 pt-0.5 border-t border-gray-600/30"><span>Итого:</span><span>{d.nozzles + d.atBranch + d.atVehicle + d.free}</span></div>
                          </div>
                        );
                      })()}
                      </div>
                    );
                  })()
                  }
                  {(() => {
                    const isPTWDeployed = fireTrainPTW[selectedFireTrainId];
                    if (!isPTWDeployed && fireSource) {
                      return (
                        <button
                          onClick={() => {
                            setFireTrainPTW(prev => ({ ...prev, [selectedFireTrainId]: true }));
                          }}
                          className="w-full py-1.5 bg-green-600 hover:bg-green-500 rounded text-[10px] font-semibold"
                        >
                          🔧 Расставить ПТВ
                        </button>
                      );
                    } else if (isPTWDeployed) {
                      return (
                        <button
                          onClick={() => {
                            setFireTrainPTW(prev => ({ ...prev, [selectedFireTrainId]: false }));
                          }}
                          className="w-full py-1.5 bg-orange-600 hover:bg-orange-500 rounded text-[10px] font-semibold"
                        >
                          ❌ Убрать ПТВ
                        </button>
                      );
                    }
                    return null;
                  })()}
                </div>
              </div>
            )}
            
              <div className="p-2.5 bg-green-900/20 rounded-lg border border-green-500/30">
                <h3 className="text-[11px] font-semibold text-green-400 mb-1.5">✅ Расстановка</h3>
                <div className="grid grid-cols-3 gap-1 mb-2">
                  {(() => {
                    const allUnits = hasRolePlacement ? manualUnits : [...(deployment?.units || []), ...manualUnits];
                    let nozzles = 0, people = 0;
                    const manualOnlyCount = manualUnits.filter(u => u.role !== 'Рекомендовано ML' && u.role !== 'Фактические силы').length;
                    for (const u of allUnits) {
                      const isManual = manualUnits.some(m => m.id === u.id);
                      const hasPTV = !isManual || (u as any).ptvDeployed;
                      const laysHose = u.type !== 'aso' && u.type !== 'aux';
                      const full = hasPTV || (isMainLaid(u.id) && laysHose);
                      console.log('STATS', u.name, 'personnel:', u.personnel, 'nozzles:', (u as ManualUnit).nozzles, 'hoses:', u.hoses, 'hasManualPlacement:', hasManualPlacement);
                      const d = distributePersonnel(u.type as 'ac' | 'asa' | 'aso' | 'train', u.personnel, (u as ManualUnit).nozzles, isMainLaid(u.id));
                      if (full) {
                        nozzles += d.nozzles;
                        people += d.nozzles + d.atVehicle + d.atBranch + d.free;
                      } else {
                        // Не развёрнутая вручную техника — только экипаж у авто + свободные
                        people += u.personnel;
                      }
                    }
                    for (const t of fireTrains) {
                      const laid = !!fireTrainPTW[t.id];
                      const d = distributePersonnel('train', t.personnel, trainNozzles[t.id], laid, linesOf(t.id));
                      nozzles += d.nozzles;
                      people += d.nozzles + d.atVehicle + d.atBranch + d.free;
                    }
                    return (
                      <>
                        <div className="bg-gray-700/80 rounded p-1 text-center">
                          <div className="text-sm font-bold">{allUnits.length + fireTrains.length}</div>
                          <div className="text-[8px] text-gray-400">Техника</div>
                        </div>
                        <div className="bg-gray-700/80 rounded p-1 text-center">
                          <div className="text-sm font-bold">{people}</div>
                          <div className="text-[8px] text-gray-400">Л/с всего</div>
                        </div>
                        <div className="bg-gray-700/80 rounded p-1 text-center">
                          <div className="text-sm font-bold">{nozzles}</div>
                          <div className="text-[8px] text-gray-400">Стволов</div>
                        </div>
                      </>
                    );
                  })()}
                </div>
                            <div className="text-[9px] text-gray-400 text-center mb-1">
                                Добавлено вручную: <span className="text-white font-bold">{manualUnits.filter(u => u.role !== 'Рекомендовано ML' && u.role !== 'Фактические силы').length}</span> ед.
                            </div>

                <div className="mb-2 p-1.5 bg-gray-700/50 rounded border border-gray-600/30">
                  <p className="text-[9px] font-semibold text-gray-300 mb-1">👥 Личный состав:</p>
                  <div className="space-y-0.5 text-[8px] text-gray-400">
                    {(() => {
                      const allUnits = [...(deployment?.units || []), ...manualUnits];
                      let nozzles = 0, atVehicle = 0, atBranch = 0, freeFromUnits = 0;
                      for (const u of allUnits) {
                        const isManual = manualUnits.some(m => m.id === u.id);
                        const hasPTV = !isManual || (u as any).ptvDeployed;
                        const laysHose = u.type !== 'aso' && u.type !== 'aux';
                        const full = hasPTV || (isMainLaid(u.id) && laysHose);
                        if (!full) {
                          atVehicle += 1;
                          freeFromUnits += Math.max(0, u.personnel - 1);
                          continue;
                        }
                        const d = distributePersonnel(u.type as 'ac' | 'asa' | 'aso' | 'train', u.personnel, (u as ManualUnit).nozzles, isMainLaid(u.id));
                        nozzles += d.nozzles;
                        atVehicle += d.atVehicle;
                        atBranch += d.atBranch;
                        freeFromUnits += d.free;
                      }
                      for (const t of fireTrains) {
                        const laid = !!fireTrainPTW[t.id];
                        const d = distributePersonnel('train', t.personnel, trainNozzles[t.id], laid, linesOf(t.id));
                        nozzles += d.nozzles;
                        atVehicle += d.atVehicle;
                        atBranch += d.atBranch;
                        freeFromUnits += d.free;
                      }
                      return (
                        <>
                          <p>• Ствольщики: {nozzles} чел.</p>
                          <p>• У техники: {atVehicle} чел.</p>
                          <p>• На разветвлениях: {atBranch} чел.</p>
                          <p>• Свободные: {freeFromUnits} чел.</p>
                          <p className="border-t border-gray-600/40 mt-1 pt-1 text-gray-300">
                            Итого на карте: <span className="font-mono text-white">{nozzles + atVehicle + atBranch + freeFromUnits}</span> чел.
                          </p>
                        </>
                      );
                    })()}
                  </div>
                </div>

                <div className="mb-2 p-1.5 bg-gray-700/50 rounded border border-gray-600/30">
                  <p className="text-[9px] font-semibold text-gray-300 mb-1">🚒 Техника:</p>
                  <div className="space-y-0.5 max-h-32 overflow-y-auto">
                    {deployment?.units?.map((unit, idx) => (
                      <div key={unit.id} className="text-[8px] text-gray-400 flex justify-between">
                        <span>{idx + 1}. {unit.name}{(unit as any)?.division ? (
                          <span className="ml-1 text-gray-500">· {(unit as any).division}</span>
                        ) : null}</span>
                        <span className="text-gray-500">{unit.role}</span>
                      </div>
                    ))}
                    {manualUnits.map((unit, idx) => (
                      <div key={unit.id} className="text-[8px] text-blue-300 flex justify-between">
                        <span>{(deployment?.units?.length ?? 0) + idx + 1}. {unit.name}{(unit as any)?.division ? (
                          <span className="ml-1 text-gray-500">· {(unit as any).division}</span>
                        ) : null}</span>
                        <span className={unit.ptvDeployed ? "text-blue-400" : "text-gray-500"}>
                          {unit.role === 'Рекомендовано ML' ? 'Рекомендация' : unit.role === 'Фактические силы' ? 'Факт' : 'Вручную'}
                        </span>
                      </div>
                    ))}
                    {fireTrains.map((t, idx) => (
                      <div key={t.id} className="text-[8px] text-red-300 flex justify-between">
                        <span>{(deployment?.units?.length ?? 0) + manualUnits.length + idx + 1}. Пожарный поезд</span>
                        <span className={fireTrainPTW[t.id] ? "text-green-400" : "text-red-400"}>
                          {fireTrainPTW[t.id] ? '✓ ПТВ' : '⚠ Без ПТВ'}
                        </span>
                      </div>
                    ))}
                    <div className="mt-2 pt-2 border-t border-gray-700/60" hidden>
                      <div className="flex justify-end mb-1">
                        <button onClick={() => setSupplyOpen(true)}
                          title="Вывести подробную таблицу по водоснабжению на пожаре"
                          className="text-[10px] px-2 py-1 rounded border border-sky-500/40 bg-sky-900/30 text-sky-300 hover:bg-sky-800/50 transition-colors">
                          🔍 Подробнее (таблица)
                        </button>
                      </div>
                      <SectionHeader
                        title="💧 Фактический расход"
                        collapsed={isCollapsed('supply')}
                        onToggle={() => toggleSection('supply')}
                        hint="РАЗВЕРНУТЫ/СВЕРНУТЫ"
                      />
                      {!isCollapsed('supply') && (
                        consumption.totalCount === 0 ? (
                          <div className="text-[9px] text-gray-500 italic">Стволы не поданы — расход отсутствует.</div>
                        ) : (
                          <>
                            <div className="rounded border border-gray-700/60">
                              <table className="w-full text-[9px] tabular-nums">
                                <thead className="bg-gray-800/95 backdrop-blur-sm">
                                  <tr className="text-gray-400">
                                    <th className="text-left font-normal px-1 py-1">Единица</th>
                                    <th className="text-right font-normal px-0.5 py-1">Ств.</th>
                                    <th className="text-right font-normal px-1 py-1 text-sky-300/80" title="Расход воды, л/с">Вода</th>
                                    <th className="text-right font-normal px-0.5 py-1 text-emerald-300/80" title="Расход пенообразователя, л/с">ПО</th>
                                    <th className="text-right font-normal px-1 py-1 text-sky-300/80" title="Запас воды, мин">Вода, мин</th>
                                    <th className="text-right font-normal px-0.5 py-1 text-emerald-300/80" title="Запас ПО, мин">ПО, мин</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {consumption.rows.map(r => (
                                    <tr key={r.id} className="border-t border-gray-700/40">
                                      <td className="px-1 py-1 text-gray-300 truncate max-w-[90px]" title={r.name}>{r.name}</td>
                                      <td className="px-0.5 py-1 text-right text-gray-400">{r.count}</td>
                                      <td className="px-1 py-1 text-right text-sky-300">{fmtFlow(r.water)}</td>
                                      <td className="px-0.5 py-1 text-right text-emerald-300">{r.foam > 0 ? fmtFlow(r.foam) : '—'}</td>
                                      <td className="px-1 py-1 text-right">{(() => { const e = enduranceByUnit[r.id]; return e?.unlimited ? <span className="text-emerald-300">∞</span> : <span className={isFinite(e?.waterSec ?? Infinity) ? 'text-amber-300' : 'text-gray-400'}>{fmtDur(e?.waterSec ?? Infinity)}</span>; })()}</td>
                                      <td className="px-0.5 py-1 text-right text-emerald-300">{fmtDur(enduranceByUnit[r.id]?.foamSec ?? Infinity)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                                <tfoot className="bg-gray-800/95 backdrop-blur-sm">
                                  <tr className="border-t border-gray-600">
                                    <td className="px-1 py-1 font-semibold text-gray-200">ИТОГО</td>
                                    <td className="px-0.5 py-1 text-right font-semibold text-gray-200">{consumption.totalCount}</td>
                                    <td className="px-1 py-1 text-right font-semibold text-sky-300">{fmtFlow(consumption.totalWater)}</td>
                                    <td className="px-0.5 py-1 text-right font-semibold text-emerald-300">{consumption.totalFoam > 0 ? fmtFlow(consumption.totalFoam) : '—'}</td>
                                    <td className="px-1 py-1 text-right font-semibold text-gray-200">—</td>
                                    <td className="px-0.5 py-1 text-right font-semibold text-emerald-300">—</td>
                                  </tr>
                                </tfoot>
                              </table>
                            </div>
                            <div className="text-[9px] text-gray-500 mt-1">
                              л/с · вода ≈ <span className="text-sky-300/80">{fmtFlow(consumption.totalWater * 0.06)} м³/мин</span>
                              {consumption.totalFoam > 0 && <> · ПО ≈ <span className="text-emerald-300/80">{fmtFlow(consumption.totalFoam * 0.06)} м³/мин</span></>}
                            </div>
                          </>
                        )
                      )}
                    </div>
                  </div>
                </div>

                <p className="text-[9px] text-gray-400">{deployment?.strategy ?? ''}</p>
              </div>
          </div>

          <div className="shrink-0 border-t border-gray-700/60 bg-gray-800/95 p-2 space-y-1">
            <div className="flex justify-end mb-1">
              <button onClick={() => setSupplyOpen(true)}
                title="Вывести подробную таблицу по водоснабжению на пожаре"
                className="text-[10px] px-2 py-1 rounded border border-sky-500/40 bg-sky-900/30 text-sky-300 hover:bg-sky-800/50 transition-colors">
                🔍 Подробнее (таблица)
              </button>
            </div>
            <SectionHeader
              title="💧 Фактический расход"
              collapsed={isCollapsed('supply')}
              onToggle={() => toggleSection('supply')}
              hint="РАЗВЕРНУТЬ/СВЕРНУТЬ"
            />
            {!isCollapsed('supply') && (
              consumption.totalCount === 0 ? (
                <div className="text-[9px] text-gray-500 italic">Стволы не поданы — расход отсутствует.</div>
              ) : (
                <>
                  <div className="rounded border border-gray-700/60">
                    <table className="w-full text-[9px] tabular-nums">
                      <thead className="bg-gray-800/95 backdrop-blur-sm">
                        <tr className="text-gray-400">
                          <th className="text-left font-normal px-1 py-1">Единица</th>
                          <th className="text-right font-normal px-0.5 py-1">Ств.</th>
                          <th className="text-right font-normal px-1 py-1 text-sky-300/80" title="Расход воды, л/с">Вода</th>
                          <th className="text-right font-normal px-0.5 py-1 text-emerald-300/80" title="Расход пенообразователя, л/с">ПО</th>
                          <th className="text-right font-normal px-1 py-1 text-sky-300/80" title="Запас воды, мин">Вода, мин</th>
                          <th className="text-right font-normal px-0.5 py-1 text-emerald-300/80" title="Запас ПО, мин">ПО, мин</th>
                        </tr>
                      </thead>
                      <tbody>
                        {consumption.rows.map(r => (
                          <tr key={r.id} className="border-t border-gray-700/40">
                            <td className="px-1 py-1 text-gray-300 truncate max-w-[90px]" title={r.name}>{r.name}</td>
                            <td className="px-0.5 py-1 text-right text-gray-400">{r.count}</td>
                            <td className="px-1 py-1 text-right text-sky-300">{fmtFlow(r.water)}</td>
                            <td className="px-0.5 py-1 text-right text-emerald-300">{r.foam > 0 ? fmtFlow(r.foam) : '—'}</td>
                            <td className="px-1 py-1 text-right">{(() => { const e = enduranceByUnit[r.id]; return e?.unlimited ? <span className="text-emerald-300">∞</span> : <span className={isFinite(e?.waterSec ?? Infinity) ? 'text-amber-300' : 'text-gray-400'}>{fmtDur(e?.waterSec ?? Infinity)}</span>; })()}</td>
                            <td className="px-0.5 py-1 text-right text-emerald-300">{fmtDur(enduranceByUnit[r.id]?.foamSec ?? Infinity)}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="bg-gray-800/95 backdrop-blur-sm">
                        <tr className="border-t border-gray-600">
                          <td className="px-1 py-1 font-semibold text-gray-200">ИТОГО</td>
                          <td className="px-0.5 py-1 text-right font-semibold text-gray-200">{consumption.totalCount}</td>
                          <td className="px-1 py-1 text-right font-semibold text-sky-300">{fmtFlow(consumption.totalWater)}</td>
                          <td className="px-0.5 py-1 text-right font-semibold text-emerald-300">{consumption.totalFoam > 0 ? fmtFlow(consumption.totalFoam) : '—'}</td>
                          <td className="px-1 py-1 text-right font-semibold text-gray-200">—</td>
                          <td className="px-0.5 py-1 text-right font-semibold text-emerald-300">—</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                  <div className="text-[9px] text-gray-500 mt-1">
                    л/с · вода ≈ <span className="text-sky-300/80">{fmtFlow(consumption.totalWater * 0.06)} м³/мин</span>
                    {consumption.totalFoam > 0 && <> · ПО ≈ <span className="text-emerald-300/80">{fmtFlow(consumption.totalFoam * 0.06)} м³/мин</span></>}
                  </div>
                </>
              )
            )}
          </div>
          <div
            role="separator" aria-orientation="vertical" tabIndex={0}
            title="Потяните, чтобы изменить ширину панели. Двойной клик — сброс."
            onMouseDown={e => { e.preventDefault(); setPanelResizing(true); }}
            onDoubleClick={() => setLeftPanelWidth(260)}
            onKeyDown={e => {
              if (e.key === 'ArrowLeft') setLeftPanelWidth(w => Math.max(220, w - 10));
              if (e.key === 'ArrowRight') setLeftPanelWidth(w => Math.min(680, w + 10));
            }}
            className={`absolute top-0 right-0 h-full w-1.5 cursor-col-resize z-30 transition-colors ${panelResizing ? 'bg-sky-400/70' : 'bg-slate-600/40 hover:bg-sky-400/50'}`}
          />
        </aside>

        <main className="flex-1 p-2 flex flex-col overflow-hidden">
          <div className="flex-1 bg-gray-800 rounded-xl border border-gray-700 overflow-hidden relative">
            <svg
              ref={svgRef}
              viewBox={`${500 - 500/scale + panOffset.x} ${300 - 300/scale + panOffset.y} ${1000/scale} ${600/scale}`}
              className="w-full h-full"
              onClick={handleSVGClick}
              onClickCapture={() => { if (showAddTechMenu) setShowAddTechMenu(false); }}
              onMouseDown={(e) => {
                // Средняя (1) или правая (2) кнопка — панорамирование
                if (e.button === 1 || e.button === 2) {
                  e.preventDefault();
                  const { x, y } = getSVGCoords(e);
                  setPanStart({ x, y, panX: panOffset.x, panY: panOffset.y });
                  setDragState(null);
                  return;
                }
                if (toolMode === 'selection') {
                  e.preventDefault();
                  const { x, y } = getSVGCoords(e);
                  setIsSelecting(true);
                  setSelectionBox({
                    startX: x,
                    startY: y,
                    endX: x,
                    endY: y
                  });
                  setSelectedElements([]);
                  setSelectedKeys([]);
                }
              }}
              onMouseMove={handleMouseMove}
              onWheel={handleWheel}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
              onContextMenu={(e) => e.preventDefault()}
              onAuxClick={(e) => e.preventDefault()}
              style={{ cursor: panStart ? 'move' : placingUnit ? 'cell' : toolMode === 'fire' ? 'crosshair' : toolMode === 'obstacle' ? 'cell' : toolMode === 'water' ? 'cell' : toolMode === 'select' ? 'move' : toolMode === 'selection' ? 'crosshair' : toolMode === 'ruler' ? 'crosshair' : 'pointer' }}
            >
              <defs>
                <pattern id="grid" width="50" height="50" patternUnits="userSpaceOnUse">
                  <path d="M 50 0 L 0 0 0 50" fill="none" stroke="rgba(255,255,255,0.02)" strokeWidth="0.5" />
                </pattern>
                <radialGradient id="fireRadial">
                  <stop offset="0%" stopColor="#ffcc00" stopOpacity="0.9" />
                  <stop offset="30%" stopColor="#ff6600" stopOpacity="0.7" />
                  <stop offset="70%" stopColor="#ff3300" stopOpacity="0.4" />
                  <stop offset="100%" stopColor="#ff0000" stopOpacity="0" />
                </radialGradient>
                <filter id="glow">
                  <feGaussianBlur stdDeviation="3" result="coloredBlur" />
                  <feMerge><feMergeNode in="coloredBlur" /><feMergeNode in="SourceGraphic" /></feMerge>
                </filter>
              </defs>

              <rect width="1000" height="600" fill="#1e2a1e" />
              <rect width="1000" height="600" fill="url(#grid)" />

              <g>
                <rect x="55" y="294" width="890" height="12" fill="#3a3a3a" rx="2" />
                <rect x="55" y="295" width="890" height="10" fill="#444" rx="1" />
                {Array.from({ length: 50 }, (_, i) => (
                  <rect key={i} x={62 + i * 18} y="293" width="4" height="14" fill="#5a4a3a" rx="1" opacity="0.7" />
                ))}
                <line x1="60" y1="298" x2="940" y2="298" stroke="#aaa" strokeWidth="2" />
                <line x1="60" y1="302" x2="940" y2="302" stroke="#aaa" strokeWidth="2" />
              </g>

              {wagons.map(wagon => {
                const isOnFire = fireSource?.wagonId === wagon.id;
                const isSelected = selectedWagonId === wagon.id;
                return (
                  <g key={wagon.id}>
                    <rect x={wagon.x + 2} y={wagon.y + 2} width={wagon.width} height={wagon.height} fill="rgba(0,0,0,0.3)" rx="3" />
                    <rect x={wagon.x} y={wagon.y} width={wagon.width} height={wagon.height}
                      fill={WAGON_TYPE_INFO[wagon.type].color}
                      stroke={isOnFire ? '#a855f7' : isSelected ? '#a855f7' : '#666'}
                      strokeWidth={isOnFire ? 1.5 : isSelected ? 2 : 1} rx="3" />
                    {wagon.type === 'tank' && (
                      <ellipse cx={wagon.x + wagon.width / 2} cy={wagon.y + wagon.height / 2} rx={wagon.width / 2 - 6} ry={Math.max(0.5, wagon.height / 2 - 4)} fill="none" stroke="#5a7a55" strokeWidth="1.5" />
                    )}
                    {wagon.type === 'passenger' && (
                      <>
                        {Array.from({ length: 8 }, (_, i) => (
                          <rect key={i} x={wagon.x + 2 + i * 6} y={wagon.y + 2} width="4" height="3" fill="#5a8aaa" rx="0.5" opacity="0.7" />
                        ))}
                      </>
                    )}
                    <text x={wagon.x + wagon.width / 2} y={wagon.y - 8} textAnchor="middle" fill={isOnFire ? '#ff8800' : '#aaa'} fontSize="5" fontFamily="sans-serif" fontWeight={isOnFire ? 'bold' : 'normal'}>{wagon.label}</text>
                  </g>
                );
              })}

              {fireSpread && (
                <rect 
                  x={fireSpread.left} 
                  y={fireSpread.y} 
                  width={fireSpread.right - fireSpread.left} 
                  height={fireSpread.height} 
                  fill="rgba(255, 0, 0, 0.5)" 
                  stroke="#ff0000"
                  strokeWidth="2"
                  style={{ pointerEvents: 'none' }}
                  rx="3"
                />
              )}

              {fireTrains.map(train => {
                const isSelected = selectedFireTrainId === train.id;
                return (
                  <g
                    key={train.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedFireTrainId(isSelected ? null : train.id);
                      setSelectedUnitId(null);
                      setSelectedWagonId(null);
                      setSelectedPersonKey(null);
                    }}
                    style={{ cursor: 'pointer' }}
                  >
                    {train.wagons.map(wagon => (
                      <g key={wagon.id}>
                        <rect x={wagon.x} y={wagon.y} width={wagon.width} height={wagon.height}
                          fill="#c62828"
                          stroke={isSelected ? "#4fc3f7" : "#8b0000"}
                          strokeWidth={isSelected ? 2 : 1} rx="3" />
                        {wagon.type === 'tank' && (
                          <ellipse cx={wagon.x + wagon.width / 2} cy={wagon.y + wagon.height / 2} rx={wagon.width / 2 - 6} ry={Math.max(0.5, wagon.height / 2 - 2)} fill="none" stroke="#8b0000" strokeWidth="1" />
                        )}
                        <text x={wagon.x + wagon.width / 2} y={wagon.y - 8} textAnchor="middle" fill="#ff6666" fontSize="4" fontFamily="sans-serif" fontWeight="bold">{wagon.label}</text>
                      </g>
                    ))}
                    <text x={train.wagons[0].x + (train.wagons[train.wagons.length - 1].x + train.wagons[train.wagons.length - 1].width - train.wagons[0].x) / 2} y={train.wagons[0].y - 15} textAnchor="middle" fill="#ff4444" fontSize="8" fontFamily="sans-serif" fontWeight="bold">ПОЖАРНЫЙ ПОЕЗД</text>
                    {(() => {
                      const trainDist = distributePersonnel('train', train.personnel, trainNozzles[train.id], true, linesOf(train.id));
                      if (trainDist.atVehicle === 0) return null;
                      const cx = train.wagons[0].x + (train.wagons[train.wagons.length - 1].x + train.wagons[train.wagons.length - 1].width - train.wagons[0].x) / 2;
                      const cy = train.wagons[0].y + train.wagons[0].height + 12;
                      return (
                        <g>
                          <circle cx={cx} cy={cy} r="4" fill="#ffeb3b" opacity="0.6" />
                          <text x={cx} y={cy + 2} textAnchor="middle" fontSize="5">🧑‍🚒</text>
                        </g>
                      );
                    })()}
                  </g>
                );
              })}

              {fireSource && fireTrains.length > 0 && fireTrains.filter(train => fireTrainPTW[train.id]).map(train => {
                const trainCenterX = train.wagons[0].x + (train.wagons[train.wagons.length - 1].x + train.wagons[train.wagons.length - 1].width - train.wagons[0].x) / 2;
                const trainCenterY = train.wagons[0].y + train.wagons[0].height / 2;

                const customTrainPos = customPositions[train.id];
                const lines = linesOf(train.id);
                const branchXOff = lines <= 2 ? [0, 0] : [-45, -45, 45, 45];
                const branchY = lines <= 2 ? [268, 332] : [268, 332, 268, 332];
                const branches: Array<{ x: number; y: number }> = [];
                for (let i = 0; i < lines; i++) {
                  const legacy = i === 0 ? customTrainPos?.trainBranchAbove : i === 1 ? customTrainPos?.trainBranchBelow : undefined;
                  const stored = trainBranchPos[`${train.id}:${i}`] ?? legacy;
                  branches.push(stored ?? { x: trainCenterX + branchXOff[i], y: branchY[i] });
                }

                const trainDist = distributePersonnel('train', train.personnel, trainNozzles[train.id], true, lines);
                const nozzlesCount = trainDist.nozzles;

                // Распределяем ствольщиков по линиям, не более 3 на линию
                const perLine = new Array(lines).fill(0);
                let left = nozzlesCount;
                for (let cap = 1; cap <= 3 && left > 0; cap++) {
                  for (let li = 0; li < lines && left > 0; li++) {
                    if (perLine[li] < cap) { perLine[li]++; left--; }
                  }
                }
                const nozzlesByLine: Array<Array<{ x: number; y: number }>> = [];
                for (let li = 0; li < lines; li++) {
                  const take = perLine[li];
                  const lineNozzles: Array<{ x: number; y: number }> = [];
                  for (let i = 0; i < take; i++) {
                    const offset = take === 1 ? 0 : (i === 0 ? -15 : (i === 1 ? 0 : 15));
                    lineNozzles.push({ x: fireSource.x + offset, y: branches[li].y + (branches[li].y < 300 ? 7 : -7) });
                  }
                  nozzlesByLine.push(lineNozzles);
                }
                // Применяем кастомные позиции ствольщиков, если есть
                const customTrainNozzles = customTrainPos?.trainNozzles;
                if (customTrainNozzles) {
                  let flatIdx = 0;
                  for (const lineNozzles of nozzlesByLine) {
                    for (let j = 0; j < lineNozzles.length; j++) {
                      const c = customTrainNozzles[flatIdx];
                      if (c) lineNozzles[j] = c;
                      flatIdx++;
                    }
                  }
                }
                const nozzles = nozzlesByLine.flat();

                const HOSE_SEGMENT_LENGTH = 40;
                const calculateConnections = (x1: number, y1: number, x2: number, y2: number) => {
                  const dx = x2 - x1;
                  const dy = y2 - y1;
                  const dist = Math.sqrt(dx * dx + dy * dy);
                  const connections: Array<{ x: number; y: number }> = [];

                  if (dist > HOSE_SEGMENT_LENGTH) {
                    const numSegments = Math.floor(dist / HOSE_SEGMENT_LENGTH);
                    const segDx = dx / dist;
                    const segDy = dy / dist;

                    for (let i = 1; i <= numSegments; i++) {
                      connections.push({
                        x: x1 + segDx * (i * HOSE_SEGMENT_LENGTH),
                        y: y1 + segDy * (i * HOSE_SEGMENT_LENGTH)
                      });
                    }
                  }
                  return connections;
                };

                return (
                  <g key={`train-ptw-${train.id}`}>
                    {branches.map((b, bi) => (
                      <line key={`train-branch-line-${bi}`} x1={trainCenterX} y1={trainCenterY} x2={b.x} y2={b.y} stroke="#000" strokeWidth="3" />
                    ))}
                    {branches.map((b, bi) => {
                      const conns = calculateConnections(trainCenterX, trainCenterY, b.x, b.y);
                      return conns.map((conn, idx) => (
                        <g key={`train-branch-conn-${bi}-${idx}`}>
                          <circle cx={conn.x} cy={conn.y} r="3" fill="#333" stroke="#666" strokeWidth="1" />
                          <circle cx={conn.x} cy={conn.y} r="1.5" fill="#888" />
                        </g>
                      ));
                    })}

                    {branches.map((b, bi) => (
                      <g
                        onMouseDown={e => handleMouseDown(e, 'trainBranch', `${train.id}:${bi}`, train.id)}
                        style={{ cursor: 'move' }}
                      >
                        <rect x={b.x - 8} y={b.y - 6} width="16" height="12" fill="#1565c0" stroke="#fff" strokeWidth="1" rx="2" />
                        <text x={b.x} y={b.y + 2} textAnchor="middle" fill="#fff" fontSize="5" fontWeight="bold">РТ-80</text>
                      </g>
                    ))}

                    {branches.map((b, bi) => {
                      const lineNozzles = nozzlesByLine[bi] ?? [];
                      const hasBranchPerson = perLine[bi] > 0;
                      return (
                        <g key={`train-branch-person-${bi}`}>
                          {lineNozzles.map((nozzle, nidx) => (
                            <line key={`branch-nozzle-line-${bi}-${nidx}`} x1={b.x} y1={b.y} x2={nozzle.x} y2={nozzle.y} stroke="#000" strokeWidth="2.5" />
                          ))}
                          {lineNozzles.map((nozzle, nidx) => {
                            const conns = calculateConnections(b.x, b.y, nozzle.x, nozzle.y);
                            return conns.map((conn, cidx) => (
                              <g key={`branch-nozzle-conn-${bi}-${nidx}-${cidx}`}>
                                <circle cx={conn.x} cy={conn.y} r="3" fill="#333" stroke="#666" strokeWidth="1" />
                                <circle cx={conn.x} cy={conn.y} r="1.5" fill="#888" />
                              </g>
                            ));
                          })}
                          {hasBranchPerson && (
                            <g>
                              <circle cx={b.x} cy={b.y - 12} r="4" fill="#ffeb3b" opacity="0.6" />
                              <text x={b.x} y={b.y - 10} textAnchor="middle" fontSize="5">🧑‍🚒</text>
                            </g>
                          )}
                        </g>
                      );
                    })}

                    {nozzles.map((nozzle, idx) => {
                      const dx = fireSource.x - nozzle.x;
                      const dy = fireSource.y - nozzle.y;
                      const angle = Math.atan2(dy, dx);
                      const foam = foamActive(train.id, idx);
                      const dist = Math.sqrt(dx * dx + dy * dy);
                      const sprayLength = Math.min(dist * 0.3, 30);
                      const sprayX = nozzle.x + Math.cos(angle) * sprayLength;
                      const sprayY = nozzle.y + Math.sin(angle) * sprayLength;

                      return (
                        <g
                          key={`nozzle-${idx}`}
                          onClick={e => e.stopPropagation()}
                          onMouseDown={e => { e.stopPropagation(); setSelectedPersonKey(`person:${train.id}-train-op-${idx}`); selectPersonOwner(train.id); handleMouseDown(e, 'trainFirefighter', `${train.id}-${idx}`, train.id); }}
                          style={{ cursor: 'move' }}
                        >
                          <title>{nozzleTooltip(nozzleTypeOf(train.id, idx))}</title>
                          <circle cx={nozzle.x} cy={nozzle.y} r="12" fill="transparent" />
                          <line x1={nozzle.x} y1={nozzle.y} x2={fireSource.x} y2={fireSource.y}
                            stroke={foam ? '#ffffff' : '#4fc3f7'} strokeWidth={foam ? 2.8 : 2} opacity={foam ? 0.95 : 0.6} strokeDasharray="4,3">
                            <animate attributeName="stroke-dashoffset" values="0;-14" dur="0.5s" repeatCount="indefinite" />
                          </line>

                          <path
                            d={`M ${nozzle.x} ${nozzle.y} L ${sprayX - Math.sin(angle) * 8} ${sprayY + Math.cos(angle) * 8} L ${sprayX + Math.sin(angle) * 8} ${sprayY - Math.cos(angle) * 8} Z`}
                            fill={foam ? '#ffffff' : '#4fc3f7'}
                            opacity={foam ? 0.8 : 0.4}
                          >
                            <animate attributeName="opacity" values={foam ? '0.7;0.95;0.7' : '0.3;0.5;0.3'} dur="0.8s" repeatCount="indefinite" />
                          </path>

                          <circle cx={nozzle.x} cy={nozzle.y} r="5" fill="#e3f2fd" stroke="#1565c0" strokeWidth="1.5" />
                          <line
                            x1={nozzle.x}
                            y1={nozzle.y}
                            x2={nozzle.x + Math.cos(angle) * 8}
                            y2={nozzle.y + Math.sin(angle) * 8}
                            stroke="#1565c0"
                            strokeWidth="2"
                            strokeLinecap="round"
                          />
                          <text x={nozzle.x} y={nozzle.y - 14} textAnchor="middle" fill="#7dd3fc" fontSize="5" fontWeight="bold" style={{ pointerEvents: 'none' }}>
                            {nozzleTypeOf(train.id, idx).name}
                          </text>
                          <text x={nozzle.x} y={nozzle.y + 3} textAnchor="middle" fill="#fff" fontSize="7" fontWeight="bold">🧑‍🚒</text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {fireSource && (
                <g>
                  <circle cx={fireSource.x} cy={fireSource.y} r={fireSource.intensity === 'high' ? 35 : fireSource.intensity === 'medium' ? 25 : 18} fill="url(#fireRadial)" opacity="0.7">
                    <animate attributeName="r" values={fireSource.intensity === 'high' ? "33;40;33" : fireSource.intensity === 'medium' ? "23;28;23" : "16;20;16"} dur="0.8s" repeatCount="indefinite" />
                  </circle>
                  <circle cx={fireSource.x} cy={fireSource.y} r={fireSource.intensity === 'high' ? 12 : fireSource.intensity === 'medium' ? 9 : 6} fill="#ff4500" filter="url(#glow)" opacity="0.9">
                    <animate attributeName="r" values={fireSource.intensity === 'high' ? "10;14;10" : fireSource.intensity === 'medium' ? "7;11;7" : "5;8;5"} dur="0.5s" repeatCount="indefinite" />
                  </circle>
                  <text x={fireSource.x} y={fireSource.y + 3} textAnchor="middle" fill="#fff" fontSize="10" fontWeight="bold">🔥</text>
                </g>
              )}

              {obstacles.map(obs => (
                <g key={obs.id} onMouseDown={e => handleMouseDown(e, 'obstacle', obs.id)} style={{ cursor: toolMode === 'select' ? 'move' : 'default' }}>
                  <rect x={obs.x} y={obs.y} width={obs.width} height={obs.height}
                    fill={obs.type === 'building' ? '#3a3a5a' : obs.type === 'fence' ? '#5a4a3a' : obs.type === 'equipment' ? '#4a4a4a' : obs.type === 'depot' ? '#3a4a5a' : obs.type === 'tree_group' ? '#1a4a1a' : '#2a2a2a'}
                    fillOpacity="0.85" stroke={toolMode === 'select' ? '#4fc3f7' : '#777'}
                    strokeWidth={toolMode === 'select' ? 2 : 1} rx="3" />
                  <text x={obs.x + obs.width / 2} y={obs.y + obs.height / 2 + 4} textAnchor="middle" fontSize="14">{OBSTACLE_DEFAULTS[obs.type]?.icon}</text>
                </g>
              ))}

              {waterSources.map(ws => (
                <g key={ws.id}>
                  <circle cx={ws.x} cy={ws.y} r="15" fill="#0288d1" opacity="0.3">
                    <animate attributeName="r" values="15;18;15" dur="2s" repeatCount="indefinite" />
                  </circle>
                  <circle cx={ws.x} cy={ws.y} r="10" fill="#03a9f4" opacity="0.6" />
                  <text x={ws.x} y={ws.y + 4} textAnchor="middle" fontSize="12">
                    {ws.type === 'pond' ? '🏊' : '🌊'}
                  </text>
                  <text x={ws.x} y={ws.y - 18} textAnchor="middle" fill="#4fc3f7" fontSize="7" fontWeight="bold">{ws.label}</text>
                </g>
              ))}

              {/* ОТКЛЮЧЕНО: дубликат deployment-ветки unitsToRender (~стр. 3046) */}
{false && !hasManualPlacement && fireSource && deployment?.units.filter(u => u.hoses > 0 && u.personnel >= 2).map(unit => {
                const unitWidth = unit.type === 'asa' ? 55 : 44;
                const fs = fireSource!;
                const customPos = customPositions[unit.id];
                const routing = routeHoseAlongCorridor(
                  unit.x, unit.y, unitWidth, 20, fs.x, fs.y, wagons, obstacles,
                  customPos?.branchPoint,
                  customPos?.nozzles,
                  unit.angle,
                  customPumpPositions[unit.id],
                  unitSideInfo[unit.id],
                  (unit as any).nozzles ?? unit.hoses,
                  fireSpread,
                  0,
                  totalStvols,
                  isMainLaid(unit.id)
                );

                const connectionPoints: Array<{ x: number; y: number }> = [];
                let totalDist = 0;
                if (isMainLaid(unit.id) && routing.path.length > 0) {
                  for (let i = 0; i < routing.path.length - 1; i++) {
                  const p1 = routing.path[i];
                  const p2 = routing.path[i + 1];
                  const segLen = Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2);
                  if (segLen === 0) continue;
                  const segDx = (p2.x - p1.x) / segLen;
                  const segDy = (p2.y - p1.y) / segLen;

                  let segDist = 0;
                  while (segDist < segLen) {
                    const nextConnDist = Math.ceil((totalDist + segDist) / 40) * 40;
                    const distInSeg = nextConnDist - totalDist;
                    if (distInSeg > segLen) break;
                    if (distInSeg > 0) {
                      connectionPoints.push({
                        x: p1.x + segDx * distInSeg,
                        y: p1.y + segDy * distInSeg
                      });
                    }
                    segDist = distInSeg + 1;
                  }
                  totalDist += segLen;
                  }
                }

                return (
                  <g key={`hose-${unit.id}`}>
                    <g
                      onMouseDown={e => {
                        e.stopPropagation();
                        const { x, y } = getSVGCoords(e);
                        setDragState({
                          type: 'pump',
                          id: `pump-${unit.id}`,
                          unitId: unit.id,
                          offsetX: x - routing.path[0].x,
                          offsetY: y - routing.path[0].y
                        });
                      }}
                      style={{ cursor: 'move' }}
                    >
                      <circle cx={routing.path[0].x} cy={routing.path[0].y} r="5" fill="#ff6b00" stroke="#fff" strokeWidth="1.5" opacity="0.9" />
                      <circle cx={routing.path[0].x} cy={routing.path[0].y} r="2" fill="#fff" />
                    </g>

                    {routing.path.slice(0, -1).map((point, idx) => (
                      <line key={idx} x1={point.x} y1={point.y} x2={routing.path[idx + 1].x} y2={routing.path[idx + 1].y}
                        stroke="#000" strokeWidth="3.5" strokeLinecap="round" />
                    ))}

                    {connectionPoints.map((point, idx) => (
                      <g key={`conn-${idx}`}>
                        <circle cx={point.x} cy={point.y} r="3" fill="#333" stroke="#666" strokeWidth="1" />
                        <circle cx={point.x} cy={point.y} r="1.5" fill="#888" />
                      </g>
                    ))}

                    {routing.branchPaths.slice(0, (unit as any).nozzles ?? 0).map((branchPath, idx) =>
                      branchPath.slice(0, -1).map((p, i) => (
                        <line key={`${idx}-${i}`} x1={p.x} y1={p.y} x2={branchPath[i + 1].x} y2={branchPath[i + 1].y}
                          stroke="#000" strokeWidth="2.5" strokeLinecap="round" />
                      ))
                    )}

                    {routing.branchConnections.map((conn, idx) => (
                      <g key={`branch-conn-${idx}`}>
                        <circle cx={conn.x} cy={conn.y} r="3" fill="#333" stroke="#666" strokeWidth="1" />
                        <circle cx={conn.x} cy={conn.y} r="1.5" fill="#888" />
                      </g>
                    ))}

                    {isMainLaid(unit.id) && routing.path.length > 0 && (
                      <g
                        onMouseDown={e => handleMouseDown(e, 'branch', unit.id, unit.id)}
                        style={{ cursor: 'move' }}
                      >
                        <rect x={routing.branchPoint.x - 8} y={routing.branchPoint.y - 6} width="16" height="12" fill="#1565c0" stroke="#fff" strokeWidth="1" rx="2" />
                        <text x={routing.branchPoint.x} y={routing.branchPoint.y + 2} textAnchor="middle" fill="#fff" fontSize="5" fontWeight="bold">РТ-80</text>
                      </g>
                    )}

                    {distributePersonnel(unit.type as 'ac' | 'asa' | 'aso' | 'train', unit.personnel, (unit as ManualUnit).nozzles, isMainLaid(unit.id)).atBranch > 0 && (
                      <>
                        <circle cx={routing.branchPoint.x} cy={routing.branchPoint.y - 12} r="4" fill="#ffeb3b" opacity="0.6" />
                        <text x={routing.branchPoint.x} y={routing.branchPoint.y - 10} textAnchor="middle" fontSize="5">🧑‍🚒</text>
                      </>
                    )}

                    {routing.nozzles.map((nozzle, idx) => {
                      const dx = fs.x - nozzle.x;
                      const dy = fs.y - nozzle.y;
                      const angle = Math.atan2(dy, dx);
                      const dist = Math.sqrt(dx * dx + dy * dy);

                      if (isNaN(nozzle.x) || isNaN(nozzle.y) || isNaN(angle) || isNaN(dist)) {
                        return null;
                      }

                      const sprayLength = Math.min(dist * 0.3, 30);
                      const sprayWidth = 8;
                      const sprayX = nozzle.x + Math.cos(angle) * sprayLength;
                      const sprayY = nozzle.y + Math.sin(angle) * sprayLength;

                      return (
                        <g key={idx}>
                          <line x1={nozzle.x} y1={nozzle.y} x2={fs.x} y2={fs.y}
                            stroke={foamActive(unit.id, idx) ? '#ffffff' : '#4fc3f7'} strokeWidth="2" opacity="0.6" strokeDasharray="4,3">
                            <animate attributeName="stroke-dashoffset" values="0;-14" dur="0.5s" repeatCount="indefinite" />
                          </line>

                          <path
                            d={`M ${nozzle.x} ${nozzle.y} L ${sprayX - Math.sin(angle) * sprayWidth} ${sprayY + Math.cos(angle) * sprayWidth} L ${sprayX + Math.sin(angle) * sprayWidth} ${sprayY - Math.cos(angle) * sprayWidth} Z`}
                            fill={foamActive(unit.id, idx) ? '#ffffff' : '#4fc3f7'}
                            opacity="0.4"
                          >
                            <animate attributeName="opacity" values="0.3;0.5;0.3" dur="0.8s" repeatCount="indefinite" />
                          </path>
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* Слой рукавов: единый источник unitsToRender — offset/total как в верхнем слое ствольщиков */}
{fireSource && unitsToRender.map(({ unit, offset: nozzleOffset, total: nozzleTotal }) => {
                const unitWidth = unit.type === 'asa' ? 55 : 44;
                const fs = fireSource!;
                const customPos = customPositions[unit.id];
                const routing = routeHoseAlongCorridor(
                  unit.x, unit.y, unitWidth, 20, fs.x, fs.y, wagons, obstacles,
                  customPos?.branchPoint,
                  customPos?.nozzles,
                  unit.angle,
                  customPumpPositions[unit.id],
                  unitSideInfo[unit.id],
                  (unit as any).nozzles || 0,
                  fireSpread,
                  nozzleOffset,
                  nozzleTotal,
                  isMainLaid(unit.id)
                );

                const connectionPoints: Array<{ x: number; y: number }> = [];
                let totalDist = 0;
                if (isMainLaid(unit.id) && routing.path.length > 0) {
                  for (let i = 0; i < routing.path.length - 1; i++) {
                  const p1 = routing.path[i];
                  const p2 = routing.path[i + 1];
                  const segLen = Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2);
                  if (segLen === 0) continue;
                  const segDx = (p2.x - p1.x) / segLen;
                  const segDy = (p2.y - p1.y) / segLen;

                  let segDist = 0;
                  while (segDist < segLen) {
                    const nextConnDist = Math.ceil((totalDist + segDist) / 40) * 40;
                    const distInSeg = nextConnDist - totalDist;
                    if (distInSeg > segLen) break;
                    if (distInSeg > 0) {
                      connectionPoints.push({
                        x: p1.x + segDx * distInSeg,
                        y: p1.y + segDy * distInSeg
                      });
                    }
                    segDist = distInSeg + 1;
                  }
                  totalDist += segLen;
                  }
                }

                return (
                  <g key={`hose-${unit.id}`}>
                    {isMainLaid(unit.id) && routing.path.length > 0 && (
                      <>
                        <g
                          onMouseDown={e => {
                            e.stopPropagation();
                            const { x, y } = getSVGCoords(e);
                            setDragState({
                              type: 'pump',
                              id: `pump-${unit.id}`,
                              unitId: unit.id,
                              offsetX: x - routing.path[0].x,
                              offsetY: y - routing.path[0].y
                            });
                          }}
                          style={{ cursor: 'move' }}
                        >
                          <circle cx={routing.path[0].x} cy={routing.path[0].y} r="5" fill="#ff6b00" stroke="#fff" strokeWidth="1.5" opacity="0.9" />
                          <circle cx={routing.path[0].x} cy={routing.path[0].y} r="2" fill="#fff" />
                        </g>

                        {routing.path.slice(0, -1).map((point, idx) => (
                          <line key={idx} x1={point.x} y1={point.y} x2={routing.path[idx + 1].x} y2={routing.path[idx + 1].y}
                            stroke="#000" strokeWidth="3.5" strokeLinecap="round" />
                        ))}

                        {connectionPoints.map((point, idx) => (
                          <g key={`conn-${idx}`}>
                            <circle cx={point.x} cy={point.y} r="3" fill="#333" stroke="#666" strokeWidth="1" />
                            <circle cx={point.x} cy={point.y} r="1.5" fill="#888" />
                          </g>
                        ))}
                      </>
                    )}

                    {routing.branchPaths.slice(0, (unit as any).nozzles ?? 0).map((branchPath, idx) =>
                      branchPath.slice(0, -1).map((p, i) => (
                        <line key={`${idx}-${i}`} x1={p.x} y1={p.y} x2={branchPath[i + 1].x} y2={branchPath[i + 1].y}
                          stroke="#000" strokeWidth="2.5" strokeLinecap="round" />
                      ))
                    )}

                    {routing.branchConnections.map((conn, idx) => (
                      <g key={`branch-conn-${idx}`}>
                        <circle cx={conn.x} cy={conn.y} r="3" fill="#333" stroke="#666" strokeWidth="1" />
                        <circle cx={conn.x} cy={conn.y} r="1.5" fill="#888" />
                      </g>
                    ))}

                    <g
                      onMouseDown={e => handleMouseDown(e, 'branch', unit.id, unit.id)}
                      style={{ cursor: 'move' }}
                    >
                      <rect x={routing.branchPoint.x - 8} y={routing.branchPoint.y - 6} width="16" height="12" fill="#1565c0" stroke="#fff" strokeWidth="1" rx="2" />
                      <text x={routing.branchPoint.x} y={routing.branchPoint.y + 2} textAnchor="middle" fill="#fff" fontSize="5" fontWeight="bold">РТ-80</text>
                    </g>

                    {distributePersonnel(unit.type as 'ac' | 'asa' | 'aso' | 'train', unit.personnel, (unit as ManualUnit).nozzles, isMainLaid(unit.id)).atBranch > 0 && (
                      <>
                        <circle cx={routing.branchPoint.x} cy={routing.branchPoint.y - 12} r="4" fill="#ffeb3b" opacity="0.6" />
                        <text x={routing.branchPoint.x} y={routing.branchPoint.y - 10} textAnchor="middle" fontSize="5">🧑‍🚒</text>
                      </>
                    )}

                    {routing.nozzles.map((nozzle, idx) => {
                      const dx = fs.x - nozzle.x;
                      const dy = fs.y - nozzle.y;
                      const angle = Math.atan2(dy, dx);
                      const foam = foamActive(unit.id, idx);
                      const dist = Math.sqrt(dx * dx + dy * dy);

                      const sprayLength = Math.min(dist * 0.3, 30);
                      const sprayWidth = 8;
                      const sprayX = nozzle.x + Math.cos(angle) * sprayLength;
                      const sprayY = nozzle.y + Math.sin(angle) * sprayLength;

                      return (
                        <g key={idx}>
                          <line x1={nozzle.x} y1={nozzle.y} x2={fs.x} y2={fs.y}
                            stroke={foam ? '#ffffff' : '#4fc3f7'} strokeWidth={foam ? 2.8 : 2} opacity={foam ? 0.95 : 0.6} strokeDasharray="4,3">
                            <animate attributeName="stroke-dashoffset" values="0;-14" dur="0.5s" repeatCount="indefinite" />
                          </line>

                          <path
                            d={`M ${nozzle.x} ${nozzle.y} L ${sprayX - Math.sin(angle) * sprayWidth} ${sprayY + Math.cos(angle) * sprayWidth} L ${sprayX + Math.sin(angle) * sprayWidth} ${sprayY - Math.cos(angle) * sprayWidth} Z`}
                            fill={foam ? '#ffffff' : '#4fc3f7'}
                            opacity={foam ? 0.8 : 0.4}
                          >
                            <animate attributeName="opacity" values={foam ? '0.7;0.95;0.7' : '0.3;0.5;0.3'} dur="0.8s" repeatCount="indefinite" />
                          </path>
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {!hasManualPlacement && deployment?.units.map(unit => {
                const isSelected = selectedUnitId === unit.id;
                const centerX = unit.x + 8;
                const centerY = unit.y + 2.5;
                const truckColor = unit.type === 'ac' ? '#b71c1c' : unit.type === 'asa' ? '#d32f2f' : '#4a148c';

                return (
                  <g
                    key={unit.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedNozzle(null);
                      setSelectedFreePerson(null);
                      setSelectedFireTrainId(null);
                      setSelectedWagonId(null);
                      setSelectedUnitId(isSelected ? null : unit.id);
                      setSelectedPersonKey(null);
                    }}
                    onMouseDown={e => {
                      if (isSelected) {
                        handleMouseDown(e, 'unit', unit.id);
                      }
                    }}
                    style={{ cursor: isSelected ? 'move' : 'pointer' }}
                  >
                    {highlightedUnitId === unit.id && (
                      <rect
                        x={unit.x - 6}
                        y={unit.y - 6}
                        width={28}
                        height={17}
                        rx={6}
                        fill="none"
                        stroke="#22d3ee"
                        strokeWidth="1.5"
                        strokeDasharray="4 3"
                      />
                    )}
                    {unit.type === 'aso' && fireSource && (() => {
                      const angleToFire = Math.atan2(fireSource.y - centerY, fireSource.x - centerX);
                      const radius = 150;
                      const startAngle = angleToFire - (Math.PI / 3);
                      const endAngle = angleToFire + (Math.PI / 3);

                      const x1 = centerX + radius * Math.cos(startAngle);
                      const y1 = centerY + radius * Math.sin(startAngle);
                      const x2 = centerX + radius * Math.cos(endAngle);
                      const y2 = centerY + radius * Math.sin(endAngle);

                      return (
                        <path 
                          d={`M ${centerX} ${centerY} L ${x1} ${y1} A ${radius} ${radius} 0 0 1 ${x2} ${y2} Z`} 
                          fill="rgba(255, 235, 59, 0.15)" 
                          stroke="rgba(255, 235, 59, 0.3)" 
                          strokeWidth="1"
                          style={{ pointerEvents: 'none' }}
                        />
                      );
                    })()}
                    <polygon points={getFireTruckPoints(centerX + 0.5, centerY + 0.5, unit.angle)} fill="rgba(0,0,0,0.3)" />

                    <polygon
                      points={getFireTruckPoints(centerX, centerY, unit.angle)}
                      fill={truckColor}
                      stroke={isSelected ? '#4fc3f7' : '#fff'}
                      strokeWidth={isSelected ? 1.5 : 0.8}
                    />

                    {(() => {
                      const normalizedAngle = ((unit.angle % 360) + 360) % 360;
                      const isCabinRight = normalizedAngle < 90 || normalizedAngle > 270;
                      return isCabinRight ? (
                        <rect x={centerX - 7} y={centerY - 1.5} width="3" height="3" fill="#333" />
                      ) : (
                        <rect x={centerX + 4} y={centerY - 1.5} width="3" height="3" fill="#333" />
                      );
                    })()}

                    <text x={centerX} y={unit.y - 3} textAnchor="middle" fill="#fff" fontSize="6" fontWeight="bold" fontFamily="sans-serif">{unit.name}</text>
                    <text x={centerX} y={unit.y + 12} textAnchor="middle" fill="#aaa" fontSize="5" fontFamily="sans-serif">{unit.role}</text>

                    {(() => {
                      const normalizedAngle = ((unit.angle % 360) + 360) % 360;
                      const isCabinRight = normalizedAngle < 90 || normalizedAngle > 270;
                      const personX = isCabinRight ? centerX - 10 : centerX + 10;
                      return (
                        <>
                          <circle cx={personX} cy={centerY + 4} r="2" fill="#ffeb3b" opacity="0.6" />
                          <text x={personX} y={centerY + 5} textAnchor="middle" fontSize="3">🧑‍🚒</text>
                        </>
                      );
                    })()}
                  </g>
                );
              })}

              {manualUnits.map(unit => {
                const isSelected = selectedUnitId === unit.id;
                const centerX = unit.x + 8;
                const centerY = unit.y + 2.5;
                const truckColor = unit.type === 'ac' ? '#b71c1c' : unit.type === 'asa' ? '#d32f2f' : '#4a148c';

                return (
                  <g
                    key={unit.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedNozzle(null);
                      setSelectedFreePerson(null);
                      setSelectedFireTrainId(null);
                      setSelectedWagonId(null);
                      setSelectedUnitId(isSelected ? null : unit.id);
                      setSelectedPersonKey(null);
                    }}
                    onMouseDown={e => {
                      if (isSelected) {
                        handleMouseDown(e, 'unit', unit.id);
                      }
                    }}
                    style={{ cursor: isSelected ? 'move' : 'pointer' }}
                  >
                    {highlightedUnitId === unit.id && (
                      <rect
                        x={unit.x - 6}
                        y={unit.y - 6}
                        width={28}
                        height={17}
                        rx={6}
                        fill="none"
                        stroke="#22d3ee"
                        strokeWidth="1.5"
                        strokeDasharray="4 3"
                      />
                    )}
                    {unit.type === 'aso' && fireSource && (() => {
                      const angleToFire = Math.atan2(fireSource.y - centerY, fireSource.x - centerX);
                      const radius = 150;
                      const startAngle = angleToFire - (Math.PI / 3);
                      const endAngle = angleToFire + (Math.PI / 3);

                      const x1 = centerX + radius * Math.cos(startAngle);
                      const y1 = centerY + radius * Math.sin(startAngle);
                      const x2 = centerX + radius * Math.cos(endAngle);
                      const y2 = centerY + radius * Math.sin(endAngle);

                      return (
                        <path 
                          d={`M ${centerX} ${centerY} L ${x1} ${y1} A ${radius} ${radius} 0 0 1 ${x2} ${y2} Z`} 
                          fill="rgba(255, 235, 59, 0.15)" 
                          stroke="rgba(255, 235, 59, 0.3)" 
                          strokeWidth="1"
                          style={{ pointerEvents: 'none' }}
                        />
                      );
                    })()}
                    <polygon points={getFireTruckPoints(centerX + 0.5, centerY + 0.5, unit.angle)} fill="rgba(0,0,0,0.3)" />

                    <polygon
                      points={getFireTruckPoints(centerX, centerY, unit.angle)}
                      fill={truckColor}
                      stroke={isSelected ? '#4fc3f7' : '#fff'}
                      strokeWidth={isSelected ? 1.5 : 0.8}
                    />

                    {(() => {
                      const normalizedAngle = ((unit.angle % 360) + 360) % 360;
                      const isCabinRight = normalizedAngle < 90 || normalizedAngle > 270;
                      return isCabinRight ? (
                        <rect x={centerX - 7} y={centerY - 1.5} width="3" height="3" fill="#333" />
                      ) : (
                        <rect x={centerX + 4} y={centerY - 1.5} width="3" height="3" fill="#333" />
                      );
                    })()}

                    <text x={centerX} y={unit.y - 3} textAnchor="middle" fill="#fff" fontSize="6" fontWeight="bold" fontFamily="sans-serif">{unit.name}</text>
                    {unit.division && (
                      <text x={centerX} y={unit.y + 12} textAnchor="middle" fill="#81d4fa" fontSize="5" fontFamily="sans-serif">{unit.division}</text>
                    )}
                    {!unit.ptvDeployed && (
                      <text x={centerX} y={unit.y + 20} textAnchor="middle" fill="#ffeb3b" fontSize="5" fontFamily="sans-serif">Нажмите ПТВ</text>
                    )}

                    {(() => {
                      const normalizedAngle = ((unit.angle % 360) + 360) % 360;
                      const isCabinRight = normalizedAngle < 90 || normalizedAngle > 270;
                      const personX = isCabinRight ? centerX - 10 : centerX + 10;
                      return (
                        <>
                          <circle cx={personX} cy={centerY + 4} r="2" fill="#ffeb3b" opacity="0.6" />
                          <text x={personX} y={centerY + 5} textAnchor="middle" fontSize="3">🧑‍🚒</text>
                        </>
                      );
                    })()}
                  </g>
                );
              })}



              {selectionBox && isSelecting && (
                <rect
                  x={Math.min(selectionBox.startX, selectionBox.endX)}
                  y={Math.min(selectionBox.startY, selectionBox.endY)}
                  width={Math.abs(selectionBox.endX - selectionBox.startX)}
                  height={Math.abs(selectionBox.endY - selectionBox.startY)}
                  fill="rgba(59, 130, 246, 0.2)"
                  stroke="#3b82f6"
                  strokeWidth="1"
                  strokeDasharray="4,4"
                />
              )}

              {selectedKeys.map(key => {
                const e = selectionEntities.find(en => en.key === key);
                if (!e) return null;
                if (e.kind === 'unit') {
                  const allUnits = [...(deployment?.units || []), ...manualUnits];
                  const unit = allUnits.find(u => u.id === e.id);
                  if (unit) {
                    const unitWidth = unit.type === 'asa' ? 55 : 44;
                    return (
                      <rect key={e.key} x={e.x - 3} y={e.y - 3} width={unitWidth + 6} height={26}
                        fill="none" stroke="#3b82f6" strokeWidth="2" strokeDasharray="4,2" />
                    );
                  }
                } else if (e.kind === 'obstacle') {
                  const obs = obstacles.find(o => o.id === e.id);
                  if (obs) {
                    return (
                      <rect key={e.key} x={e.x - obs.width / 2 - 3} y={e.y - obs.height / 2 - 3} width={obs.width + 6} height={obs.height + 6}
                        fill="none" stroke="#3b82f6" strokeWidth="2" strokeDasharray="4,2" />
                    );
                  }
                } else if (e.kind === 'branch' || e.kind === 'nozzle' || e.kind === 'person') {
                  return (
                    <circle key={e.key} cx={e.x} cy={e.y} r="10" fill="none" stroke="#3b82f6" strokeWidth="2" strokeDasharray="4,2" />
                  );
                }
                return null;
              })}

              {toolMode === 'ruler' && rulerPoints.length >= 1 && (
                <g>
                  <circle cx={rulerPoints[0].x} cy={rulerPoints[0].y} r="4" fill="#ec4899" />

                  {rulerPoints.length === 2 && (
                    <>
                      <line
                        x1={rulerPoints[0].x}
                        y1={rulerPoints[0].y}
                        x2={rulerPoints[1].x}
                        y2={rulerPoints[1].y}
                        stroke="#ec4899"
                        strokeWidth="2"
                        strokeDasharray="5,5"
                      />
                      <circle cx={rulerPoints[1].x} cy={rulerPoints[1].y} r="4" fill="#ec4899" />
                      <text
                        x={(rulerPoints[0].x + rulerPoints[1].x) / 2}
                        y={(rulerPoints[0].y + rulerPoints[1].y) / 2 - 10}
                        textAnchor="middle"
                        fill="#ec4899"
                        fontSize="12"
                        fontWeight="bold"
                      >
                        {(() => {
                          const dx = rulerPoints[1].x - rulerPoints[0].x;
                          const dy = rulerPoints[1].y - rulerPoints[0].y;
                          const distance = Math.sqrt(dx * dx + dy * dy);
                          const meters = (distance * METERS_PER_UNIT).toFixed(1);
                          return `${meters} м`;
                        })()}
                      </text>
                    </>
                  )}
                </g>
              )}

              {(() => {
                const owner = selectedUnitId ?? selectedFireTrainId;
                if (!owner) return null;
                const mine = selectionEntities.filter(e =>
                  e.ownerId === owner || ((e.kind === 'unit' || e.kind === 'train') && e.id === owner));
                return (
                  <g style={{ pointerEvents: 'none' }}>
                    {mine.filter(e => e.kind === 'train').map(e => {
                      const t = fireTrains.find(x => x.id === e.id);
                      if (!t || t.wagons.length === 0) return null;
                      const x0 = Math.min(...t.wagons.map(w => w.x)) - 4;
                      const x1 = Math.max(...t.wagons.map(w => w.x + w.width)) + 4;
                      const y0 = Math.min(...t.wagons.map(w => w.y)) - 4;
                      const y1 = Math.max(...t.wagons.map(w => w.y + w.height)) + 4;
                      return <rect key={`sel-train-${e.id}`} x={x0} y={y0} width={x1 - x0} height={y1 - y0}
                        fill="none" stroke="#a855f7" strokeWidth="1.5" strokeDasharray="4,2" />;
                    })}
                    {mine.filter(e => e.kind === 'person').map(e => (
                        <circle key={`sel-person-${e.key}`} cx={e.x} cy={e.y}
                          r={e.label === 'Водитель' ? (fireTrains.some(t => t.id === e.ownerId) ? 7 : 5) : 9}
                        fill="none" stroke="#a855f7" strokeWidth="1.6" strokeDasharray="3,2" opacity="0.9">
                        <animate attributeName="stroke-dashoffset" values="0;-5" dur="1.2s" repeatCount="indefinite" />
                      </circle>
                    ))}
                  </g>
                );
              })()}

              {freePersonsPositions.map((pos, idx) => {
                const isAux = (pos as any).kind === 'aux';
                return (
                  <g
                    key={`personnel-${idx}`}
                    onClick={e => e.stopPropagation()}
                    onMouseDown={e => {
                    if (toolMode !== 'select' && toolMode !== 'none') return;
                    e.stopPropagation();
                    setSelectedNozzle(null);
                    selectPersonOwner(pos.unitId);
                    setSelectedFreePerson({ unitId: pos.unitId, idx: pos.freeIdx });
                    setSelectedPersonKey(`person:${pos.unitId}-free-${pos.freeIdx}`);
                    dragFreeRef.current = freePersonsPositions
                      .filter(p => p.unitId === pos.unitId)
                      .map(p => ({ x: p.x, y: p.y }));
                    const { x, y } = getSVGCoords(e);
                    setDragState({
                      type: 'freePerson',
                      id: `${pos.unitId}-${pos.freeIdx}`,
                      unitId: pos.unitId,
                      offsetX: x - pos.x,
                      offsetY: y - pos.y,
                    });
                  }}
                  style={{ cursor: toolMode === 'select' || toolMode === 'none' ? 'move' : 'default' }}
                >
                  <circle cx={pos.x} cy={pos.y} r="5" fill={isAux ? '#ffe0b2' : '#e3f2fd'} stroke={isAux ? '#e65100' : '#1565c0'} strokeWidth="1.5" />
                  <text x={pos.x} y={pos.y + 2} textAnchor="middle" fontSize="6" fontWeight="bold">{isAux ? '👷' : '🧑‍🚒'}</text>
                </g>
                );
              })}
              {(() => {
                const targets = selectionEntities.filter(e =>
                  e.kind === 'person' && (e.label === 'Водитель' || e.label === 'Разветвленщик'));
                const sel = selectedPersonKey
                  ? selectionEntities.find(e => e.key === selectedPersonKey && e.kind === 'person')
                  : null;
                return (
                  <g>
                    {targets.map(e => (
                      <circle key={`hit-${e.key}`} onClick={ev => ev.stopPropagation()} cx={e.x} cy={e.y}
                        r={e.label === 'Водитель' ? 6 : 7} fill="transparent"
                        style={{ cursor: 'pointer' }}
                        onMouseDown={ev => { ev.stopPropagation(); setSelectedPersonKey(e.key); selectPersonOwner(e.ownerId); }} />
                    ))}
                    {sel && (
                      <circle cx={sel.x} cy={sel.y}
                        r={sel.label === 'Водитель' ? (fireTrains.some(t => t.id === sel.ownerId) ? 7 : 5) : 9}
                        fill="none" stroke="#fbbf24" strokeWidth="1.8" style={{ pointerEvents: 'none' }} />
                    )}
                  </g>
                );
              })()}

              {fireSource && unitsToRender.map(({ unit, offset, total }) => {
                const unitWidth = unit.type === 'asa' ? 55 : 44;
                console.log('DEBUG RENDER', unit.name, 'type:', unit.type, 'nozzles:', (unit as any).nozzles, 'hoses:', unit.hoses, 'personnel:', unit.personnel);
                const fs = fireSource!;
                const customPos = customPositions[unit.id];
                const d = distributePersonnel(unit.type as any, unit.personnel, ((unit as any).nozzles ?? unit.hoses) || 0, isMainLaid(unit.id));
  const routing = routeHoseAlongCorridor(
                  unit.x, unit.y, unitWidth, 20, fs.x, fs.y, wagons, obstacles,
                  customPos?.branchPoint,
                  customPos?.nozzles,
                  unit.angle,
                  customPumpPositions[unit.id],
                  unitSideInfo[unit.id],
                  d.nozzles,
                  fireSpread,
                  offset,
                  total,
                  isMainLaid(unit.id)
                );
                console.log('ROUTING', unit.name, 'nozzles:', routing.nozzles.length, 'paths:', routing.branchPaths.length, 'connections:', routing.branchConnections.length, routing);

                return routing.nozzles.map((nozzle, idx) => {
                  const dx = fs.x - nozzle.x;
                  const dy = fs.y - nozzle.y;
                  const angle = Math.atan2(dy, dx);

                  if (isNaN(nozzle.x) || isNaN(nozzle.y) || isNaN(angle)) {
                    return null;
                  }

                  return (
                    <g
                      key={`firefighter-top-${unit.id}-${idx}`}
                      onMouseDown={e => {
                    selectPersonOwner(unit.id);
                    setSelectedFireTrainId(null);
                    setSelectedFreePerson(null);
                    setSelectedNozzle({ unitId: unit.id, idx });
                    setSelectedPersonKey(`person:${unit.id}-op${idx}`);
  dragNozzlesRef.current = routing.nozzles.map(p => ({ x: p.x, y: p.y }));
  handleMouseDown(e, 'firefighter', `${unit.id}-${idx}`, unit.id);
}}
                      onClick={(e) => { e.stopPropagation(); selectPersonOwner(unit.id); setSelectedNozzle({ unitId: unit.id, idx }); setSelectedPersonKey(`person:${unit.id}-op${idx}`); }}
                      style={{ cursor: 'move' }}
                    >
                    <title>{nozzleTooltip(nozzleTypeOf(unit.id, idx))}</title>
                    <circle cx={nozzle.x} cy={nozzle.y} r="12" fill="transparent" />

                      <circle cx={nozzle.x} cy={nozzle.y} r="5" fill="#e3f2fd" stroke="#1565c0" strokeWidth="1.5" />

                      <line
                        x1={nozzle.x}
                        y1={nozzle.y}
                        x2={nozzle.x + Math.cos(angle) * 8}
                        y2={nozzle.y + Math.sin(angle) * 8}
                        stroke="#1565c0"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />

                      <text x={nozzle.x} y={nozzle.y - 14} textAnchor="middle" fill="#7dd3fc" fontSize="5" fontWeight="bold" style={{ pointerEvents: 'none' }}>
                        {nozzleTypeOf(unit.id, idx).name}
                      </text>
                      <text x={nozzle.x} y={nozzle.y + 3} textAnchor="middle" fill="#fff" fontSize="7" fontWeight="bold">🧑‍🚒</text>
                    </g>
                  );
                });
              })}
            </svg>

            <div className="pointer-events-none absolute right-3 top-3 z-20">
              <div className="pointer-events-auto">
                <MapCompass angle={northAngle} onChange={setNorthAngle} />
              </div>
            </div>
            <div className="pointer-events-none absolute bottom-3 left-3 z-20 flex items-end gap-2">
              <div className="pointer-events-auto flex items-center gap-2 px-2 py-1 rounded-md border border-slate-600/40 bg-slate-900/60 backdrop-blur-sm opacity-60 hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <span className="text-[9px] tabular-nums text-slate-300 w-9 text-right">{Math.round(scale * 100)}%</span>
                <input type="range" min={50} max={200} step={1} value={Math.round(scale * 100)}
                  onChange={e => setScale(Number(e.target.value) / 100)}
                  title="Масштаб карты"
                  className="w-24 h-1 cursor-pointer [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-slate-600/60 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:mt-[-3px] [&::-webkit-slider-thumb]:h-2.5 [&::-webkit-slider-thumb]:w-2.5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-sky-400 [&::-webkit-slider-thumb:hover]:bg-sky-300 [&::-moz-range-track]:h-1 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-slate-600/60 [&::-moz-range-thumb]:h-2.5 [&::-moz-range-thumb]:w-2.5 [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-sky-400" />
                <button onClick={() => setScale(1)}
                  className="text-[9px] px-1.5 py-0.5 rounded border border-sky-500/40 bg-sky-900/30 text-sky-300 hover:bg-sky-800/50 transition-colors whitespace-nowrap">
                  Сбросить масштаб
                </button>
                <button onClick={() => { setScale(1); setPanOffset({ x: 0, y: 0 }); setNorthAngle(0); }}
                  title="Сбросить вид: панорама, масштаб, север"
                  className="text-[10px] px-1 py-0.5 rounded border border-slate-500/40 bg-slate-800/60 text-slate-300 hover:bg-slate-700/60 transition-colors">⟲</button>
              </div>
              <div className="pointer-events-none">
                <MapScaleBar
                  scale={scale}
                  svgWidthPx={mapPxWidth}
                  metersPerUnit={metersPerUnit}
                  onMetersPerUnitChange={setMetersPerUnit}
                  defaultMetersPerUnit={METERS_PER_UNIT}
                />
              </div>
            </div>

            {placingUnit && (
              <div className="absolute top-2 left-2 bg-red-600/90 backdrop-blur-sm rounded px-3 py-2 border border-red-400 pointer-events-none">
                <span className="text-xs text-white font-semibold">👆 Кликните на карту для размещения {placingUnit === 'asa' ? 'аварийно-спасательного (АСА)' : placingUnit === 'aso' ? 'машины связи и освещения (АСО)' : 'автоцистерны (АЦ)'}</span>
              </div>
            )}

            {!placingUnit && (
              <div className="absolute top-2 left-2 bg-black/70 backdrop-blur-sm rounded px-2 py-1 border border-gray-600/50 pointer-events-none">
                <span className="text-[10px] text-gray-200 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse"></span>
                  {toolMode === 'none' ? 'Просмотр (клик на объект для выбора)' :
                   toolMode === 'fire' ? 'Установка очага пожара' :
                   toolMode === 'obstacle' ? 'Размещение препятствий' :
                   toolMode === 'water' ? 'Размещение водоисточника' :
                   toolMode === 'selection' ? '⬚ Выделение области' :
                   toolMode === 'ruler' ? '📏 Линейка (кликните 2 точки)' :
                   'Перемещение объектов'}
                </span>
              </div>
            )}

            {selectedKeys.length > 0 && (
              <div className="absolute right-3 bottom-3 z-30 bg-blue-600/90 backdrop-blur-sm rounded px-3 py-2 border border-blue-400 max-h-[40vh] overflow-y-auto [scrollbar-width:thin] [scrollbar-color:rgba(96,165,250,.6)_rgba(30,58,138,.4)] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-blue-900/40 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-blue-400/60 [&::-webkit-scrollbar-thumb:hover]:bg-blue-300/80">
                <div className="text-xs text-white font-semibold mb-1">
                  Выделено: {selectedKeys.length}
                </div>
                <div className="text-[10px] text-blue-100 space-y-0.5">
                  {(() => {
                    const sel = selectionEntities.filter(e => selectedKeys.includes(e.key));
                    const byKind: Record<string, number> = {};
                    for (const e of sel) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
                    const labels: Record<string, string> = { unit: 'Техника', water: 'Водоисточники', obstacle: 'Препятствия', train: 'Поезда', branch: 'РТ-80', nozzle: 'Стволы', person: 'Люди' };
                    return Object.entries(byKind).map(([kind, count]) => (
                      <div key={kind}>{labels[kind] || kind}: {count}</div>
                    ));
                  })()}
                </div>
                <button
                  onClick={deleteSelected}
                  className="mt-1 text-[10px] text-red-200 hover:text-white underline"
                >
                  🗑 Удалить выделенное
                </button>
                <button
                  onClick={() => setSelectedKeys([])}
                  className="mt-1 text-[10px] text-blue-200 hover:text-white underline"
                >
                  Снять выделение
                </button>
              </div>
            )}
          </div>
        </main>

        <aside className="w-[clamp(380px,30vw,500px)] bg-gray-800/95 border-l border-gray-700 flex flex-col overflow-hidden flex-shrink-0">
          {/* Табы */}
          <div className="flex border-b border-gray-700 shrink-0">
            <button
              onClick={() => setRightPanelTab('map')}
              className={`flex-1 py-2 text-sm font-semibold transition ${rightPanelTab === 'map' ? 'bg-blue-700 text-white' : 'text-gray-400 hover:text-white'}`}
            >
              🗺 Карта
            </button>
            <button
              onClick={() => setRightPanelTab('training')}
              className={`flex-1 py-2 text-sm font-semibold transition ${rightPanelTab === 'training' ? 'bg-blue-700 text-white' : 'text-gray-400 hover:text-white'}`}
            >
              🧠 Дообучение
            </button>
          </div>

          {/* Содержимое вкладки */}
          <div className="flex-1 overflow-y-auto">
            {rightPanelTab === 'map' ? (
              <>
                <RecommendationPanel key={panelResetKey} />
                <PredictionPanel key={`${resetCounter}-${panelResetKey}`} onMapUpdate={handleMapUpdate} onReset={() => setPanelResetKey(prev => prev + 1)} />
              </>
            ) : (
              <div className="p-3 space-y-3">
                <RetrainPanel />
              </div>
            )}
          </div>
        </aside>
      </div>

      {showResources && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50" onClick={() => setShowResources(false)}>
          <div className="bg-gray-800 rounded-xl p-5 w-[400px] border border-gray-600" onClick={e => e.stopPropagation()}>
            <h2 className="text-base font-bold mb-3">📋 Задать количество сил</h2>
            <p className="text-[10px] text-gray-400 mb-3">
              💡 Рекомендации модели — в панели справа на карте.
            </p>
            <div className="grid grid-cols-2 gap-3 mb-3">
              <div>
                <label className="text-[11px] text-gray-300 block mb-1">🚒 АЦ</label>
                <input type="number" min="0" max="20" value={resources.ac} onChange={e => setResources(prev => ({ ...prev, ac: parseInt(e.target.value) || 0 }))} className="w-full px-3 py-1.5 bg-gray-700 rounded text-sm border border-gray-600" />
              </div>
              <div>
                <label className="text-[11px] text-gray-300 block mb-1">🚑 АСА</label>
                <input type="number" min="0" max="10" value={resources.al} onChange={e => setResources(prev => ({ ...prev, al: parseInt(e.target.value) || 0 }))} className="w-full px-3 py-1.5 bg-gray-700 rounded text-sm border border-gray-600" />
              </div>
              <div>
                <label className="text-[11px] text-gray-300 block mb-1">📡 АСО</label>
                <input type="number" min="0" max="5" value={resources.asr} onChange={e => setResources(prev => ({ ...prev, asr: parseInt(e.target.value) || 0 }))} className="w-full px-3 py-1.5 bg-gray-700 rounded text-sm border border-gray-600" />
              </div>
              <div>
                <label className="text-[11px] text-gray-300 block mb-1">👨‍🚒 Л/с (чел.)</label>
                <input type="number" min="0" max="200" value={resources.personnel} onChange={e => setResources(prev => ({ ...prev, personnel: parseInt(e.target.value) || 0 }))} className="w-full px-3 py-1.5 bg-gray-700 rounded text-sm border border-gray-600" />
              </div>
            </div>
            <div className="flex gap-2">
              <button onClick={() => { setUseCustomResources(true); if (fireSource) setDeployment(calculateDeployment(wagons, fireSource, obstacles, resources, waterSources, manualUnits)); setShowResources(false); }} className="flex-1 py-2 bg-indigo-600 rounded-lg text-sm font-semibold">✅ Применить</button>
              <button onClick={() => setShowResources(false)} className="px-4 py-2 bg-gray-700 rounded-lg text-sm">Отмена</button>
            </div>
          </div>
        </div>
      )}

      {showHelp && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50" onClick={() => setShowHelp(false)}>
          <div className="bg-gray-800 rounded-xl p-5 max-w-lg border border-gray-600" onClick={e => e.stopPropagation()}>
            <h2 className="text-base font-bold mb-3">📖 Справка</h2>
            <div className="space-y-2 text-[12px] text-gray-300">
              <p><strong className="text-purple-400">Типы вагонов:</strong> Клик на вагон для смены типа. Кнопки "Тип поезда" для изменения всех вагонов сразу.</p>
              <p><strong className="text-red-400">+АЦ/+АСА/+АСО:</strong> Ручное добавление пожарной техники. Выберите тип и кликните на карту. АСО не имеет воды и ПТВ.</p>
              <p><strong className="text-red-400">+Пожарный поезд:</strong> Добавление пожарного поезда (3 вагона, 1 цистерна). Размещается на тех же путях на расстоянии 50 м от основного поезда.</p>
              <p><strong className="text-green-400">Расставить ПТВ:</strong> Выберите добавленную машину и нажмите кнопку для автоматической прокладки рукавной линии к очагу пожара.</p>
              <p><strong className="text-cyan-400">Перемещение:</strong> Режим "Перемещение" позволяет двигать технику, разветвления РТ-80, ствольщиков и препятствия. Ствольщиков и разветвления можно перемещать в любом режиме. Рукава и струи пересчитываются автоматически.</p>
              <p><strong className="text-blue-400">Выделение:</strong> В режиме "Перемещение" или "Просмотр" можно выделить несколько элементов прямоугольной областью (кликните на пустое место и тяните). Все выделенные элементы можно перемещать одновременно.</p>
              <p><strong className="text-yellow-400">Подразделение:</strong> Выберите машину и укажите принадлежность к подразделению (например, "ПЧ-12").</p>
              <p><strong className="text-blue-400">Смена типа техники:</strong> Кликните на размещённую машину для изменения её типа (АЦ/АСА/АСО).</p>
              <p><strong className="text-red-400">Удаление:</strong> Выберите машину или пожарный поезд и нажмите <kbd className="px-1 bg-gray-700 rounded">Del</kbd> или <kbd className="px-1 bg-gray-700 rounded">Backspace</kbd> для удаления с карты. ПТВ и рукава удаляются вместе с техникой.</p>
              <div className="mt-3 pt-2 border-t border-gray-700 text-[11px] text-gray-400 space-y-1">
                <p>🔗 <strong>Рукавные линии:</strong> прокладываются вдоль вагонов на расстоянии 5м снаружи по кратчайшему пути.</p>
                <p>🧑‍🚒 <strong>Личный состав:</strong> отображается у каждой машины (1 чел.) и у каждого разветвления РТ-80.</p>
                <p>🎯 <strong>Ствольщики:</strong> размещаются на расстоянии 5-6м от вагона с очагом пожара с противоположных сторон.</p>
                <p>🛡 <strong>Безопасность:</strong> техника располагается не ближе 100м от очага пожара.</p>
                <p>⚙️ <strong>Рукава:</strong> каждый рукав длиной 20м, соединения отмечены кружками на схеме. Рукава прокладываются по кратчайшему пути от машины к очагу.</p>
              </div>
            </div>
            <button onClick={() => setShowHelp(false)} className="mt-4 w-full py-2 bg-gray-700 rounded-lg text-sm">Понятно</button>
          </div>
        </div>
      )}
      {supplyOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          onClick={() => setSupplyOpen(false)}>
          <div className="w-[94vw] max-w-6xl max-h-[88vh] flex flex-col rounded-xl border border-sky-500/30 bg-slate-900/95 shadow-2xl shadow-sky-950/50"
            onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-700/70 bg-gradient-to-r from-sky-950/80 to-slate-900/80 rounded-t-xl">
              <div>
                <div className="text-base font-semibold text-sky-200">💧 Водоснабжение и ресурс подачи</div>
                <div className="text-xs text-slate-400">Расход по типам стволов, запасы и время до исчерпания. Вода — критический ресурс.</div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button onClick={exportSupplyCsv} className="text-xs px-2.5 py-1.5 rounded border border-emerald-500/40 bg-emerald-900/30 text-emerald-300 hover:bg-emerald-800/50">⬇ CSV</button>
                <button onClick={exportSupplyJson} className="text-xs px-2.5 py-1.5 rounded border border-sky-500/40 bg-sky-900/30 text-sky-300 hover:bg-sky-800/50">⬇ JSON</button>
                <button onClick={copySupplyTsv} className="text-xs px-2.5 py-1.5 rounded border border-slate-500/40 bg-slate-800/60 text-slate-300 hover:bg-slate-700/60">⧉ Копировать</button>
                <button autoFocus onClick={() => setSupplyOpen(false)} className="text-sm px-2.5 py-1.5 rounded border border-red-500/40 bg-red-900/30 text-red-300 hover:bg-red-800/50">✕</button>
              </div>
            </div>
            <div className="flex-1 overflow-auto [scrollbar-width:thin] [scrollbar-color:rgba(56,189,248,.55)_rgba(15,23,42,.7)] [&::-webkit-scrollbar]:w-2.5 [&::-webkit-scrollbar]:h-2.5 [&::-webkit-scrollbar-track]:bg-slate-900/70 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-sky-500/50 [&::-webkit-scrollbar-thumb:hover]:bg-sky-400/80">
              {supplyReport.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-400">Стволы не поданы — расход отсутствует.</div>
              ) : (
                <table className="w-full text-sm tabular-nums">
                  <thead className="sticky top-0 bg-slate-800/95 backdrop-blur-sm text-slate-300">
                    <tr>
                      <th className="text-left font-medium px-3 py-2">Единица</th>
                      <th className="text-left font-medium px-3 py-2">Подразделение</th>
                      <th className="text-right font-medium px-2 py-2">Ств.</th>
                      <th className="text-left font-medium px-3 py-2">Типы стволов</th>
                      <th className="text-right font-medium px-2 py-2 text-sky-300/90">Вода, л/с</th>
                      <th className="text-right font-medium px-2 py-2 text-emerald-300/90">ПО, л/с</th>
                      <th className="text-right font-medium px-2 py-2">Запас воды, л</th>
                      <th className="text-right font-medium px-2 py-2">Запас ПО, л</th>
                      <th className="text-right font-medium px-2 py-2 text-sky-300/90">Вода, мин</th>
                      <th className="text-right font-medium px-3 py-2 text-emerald-300/90">ПО, мин</th>
                    </tr>
                  </thead>
                  <tbody>
                    {supplyReport.map(r => (
                      <tr key={r.id} onClick={() => focusFromSupply(r.id, r.isTrain)}
                        role="button" tabIndex={0}
                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); focusFromSupply(r.id, r.isTrain); } }}
                        className="border-t border-slate-700/50 hover:bg-slate-800/40 cursor-pointer focus:bg-slate-800/40 focus:outline-none">
                        <td className="px-3 py-2 text-slate-200">{r.name}{r.isTrain && <span className="ml-1 text-xs text-red-300">поезд</span>}</td>
                        <td className="px-3 py-2 text-slate-400">{r.sub || '—'}</td>
                        <td className="px-2 py-2 text-right text-slate-400">{r.nozzleCount}</td>
                        <td className="px-3 py-2 text-slate-300">{r.nozzleSummary || '—'}</td>
                        <td className="px-2 py-2 text-right text-sky-300">{fmtFlow(r.waterFlow)}</td>
                        <td className="px-2 py-2 text-right text-emerald-300">{r.foamFlow > 0 ? fmtFlow(r.foamFlow) : '—'}</td>
                        <td className="px-2 py-2 text-right text-slate-300">{r.unlimited ? '∞' : r.tankWater}</td>
                        <td className="px-2 py-2 text-right text-slate-300">{r.tankFoam}</td>
                        <td className="px-2 py-2 text-right">
                          {r.unlimited
                            ? <span className="text-emerald-300">∞ водоисточник</span>
                            : <span className={!isFinite(r.waterSec) ? 'text-slate-500' : r.waterSec < 300 ? 'text-red-300 font-semibold' : 'text-amber-300'}>{fmtDur(r.waterSec)}</span>}
                        </td>
                        <td className="px-3 py-2 text-right text-emerald-300">{fmtDur(r.foamSec)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="sticky bottom-0 bg-slate-800/95 backdrop-blur-sm border-t border-slate-600">
                    <tr className="font-semibold">
                      <td className="px-3 py-2 text-slate-100">ИТОГО</td>
                      <td className="px-3 py-2"></td>
                      <td className="px-2 py-2 text-right text-slate-100">{consumption.totalCount}</td>
                      <td className="px-3 py-2"></td>
                      <td className="px-2 py-2 text-right text-sky-300">{fmtFlow(consumption.totalWater)}</td>
                      <td className="px-2 py-2 text-right text-emerald-300">{consumption.totalFoam > 0 ? fmtFlow(consumption.totalFoam) : '—'}</td>
                      <td className="px-2 py-2 text-right text-slate-400" colSpan={2}>вода ≈ {fmtFlow(consumption.totalWater * 0.06)} м³/мин</td>
                      <td className="px-2 py-2"></td>
                      <td className="px-3 py-2"></td>
                    </tr>
                  </tfoot>
                </table>
              )}
            </div>
            <div className="px-4 py-2 border-t border-slate-700/70 text-xs text-slate-400 rounded-b-xl">
              Красным — воды менее 5 мин: АЦ без заправки не функциональна. Esc или клик вне окна — закрыть.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
