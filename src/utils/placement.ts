export interface Pt { x: number; y: number }
export interface Footprint { w: number; h: number }

export interface PlacementUnit {
  id: string;
  kind: 'ac' | 'asa' | 'aso' | 'train' | 'other';
  footprint: Footprint;
  fixed?: boolean;
  position?: Pt;
  heading?: number;
}

export interface Constraints {
  metersPerUnit: number;
  minStandoffM: number;
  maxStandoffM: number;
  minGapM: number;
  preferredStandoffM: number;
  railClearanceM: number;
}

export interface PlacementContext {
  contour: Pt[];
  obstacles: Pt[][];
  railAxisY?: number;
  bounds: { w: number; h: number };
  reach?: (p: Pt) => boolean;
}

export interface Placed { id: string; position: Pt; heading: number }
export interface PlacementResult { placed: Placed[]; cost: number; unplaced: string[] }

export const DEFAULT_CONSTRAINTS: Constraints = {
  metersPerUnit: 0.5,
  minStandoffM: 30,
  maxStandoffM: 100,
  minGapM: 10,
  preferredStandoffM: 55,
  railClearanceM: 4,
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ptSeg(p: Pt, a: Pt, b: Pt): number {
  const vx = b.x - a.x, vy = b.y - a.y;
  const wx = p.x - a.x, wy = p.y - a.y;
  const len = vx * vx + vy * vy;
  const t = len > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / len)) : 0;
  return Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
}

function orient(a: Pt, b: Pt, c: Pt): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segsIntersect(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a, b, c), o2 = orient(a, b, d);
  const o3 = orient(c, d, a), o4 = orient(c, d, b);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

function segDist(a: Pt, b: Pt, c: Pt, d: Pt): number {
  if (segsIntersect(a, b, c, d)) return 0;
  return Math.min(ptSeg(a, c, d), ptSeg(b, c, d), ptSeg(c, a, b), ptSeg(d, a, b));
}

export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) &&
        p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y || 1e-9) + a.x) inside = !inside;
  }
  return inside;
}

export function distToPolygon(p: Pt, poly: Pt[]): number {
  if (poly.length === 0) return Infinity;
  if (poly.length === 1) return Math.hypot(p.x - poly[0].x, p.y - poly[0].y);
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) d = Math.min(d, ptSeg(p, poly[j], poly[i]));
  return pointInPolygon(p, poly) ? 0 : d;
}

export function circleToPolygon(c: Pt, r: number, n = 24): Pt[] {
  return Array.from({ length: n }, (_, i) => {
    const t = (i / n) * Math.PI * 2;
    return { x: c.x + r * Math.cos(t), y: c.y + r * Math.sin(t) };
  });
}
function corners(p: Pt, heading: number, f: Footprint): Pt[] {
  const c = Math.cos(heading), s = Math.sin(heading);
  const hw = f.w / 2, hh = f.h / 2;
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([dx, dy]) => ({
    x: p.x + dx * c - dy * s,
    y: p.y + dx * s + dy * c,
  }));
}

function rectGap(a: Pt[], b: Pt[]): number {
  if (pointInPolygon(a[0], b) || pointInPolygon(b[0], a)) return 0;
  let d = Infinity;
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++)
      d = Math.min(d, segDist(a[i], a[(i + 1) % 4], b[j], b[(j + 1) % 4]));
  return d;
}

function centroid(poly: Pt[]): Pt {
  const s = poly.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
  return { x: s.x / poly.length, y: s.y / poly.length };
}

const SECTORS = 12;

function sectorOf(p: Pt, c: Pt): number {
  const a = Math.atan2(p.y - c.y, p.x - c.x);
  return ((Math.floor(((a + Math.PI) / (2 * Math.PI)) * SECTORS) % SECTORS) + SECTORS) % SECTORS;
}

function sectorWeights(contour: Pt[], c: Pt): number[] {
  const w = new Array(SECTORS).fill(0);
  for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
    const m = { x: (contour[i].x + contour[j].x) / 2, y: (contour[i].y + contour[j].y) / 2 };
    w[sectorOf(m, c)] += Math.hypot(contour[i].x - contour[j].x, contour[i].y - contour[j].y);
  }
  const total = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((v) => v / total);
}
export function solvePlacement(
  units: PlacementUnit[],
  ctx: PlacementContext,
  cons: Constraints = DEFAULT_CONSTRAINTS,
  seed = 0,
): PlacementResult {
  const u = cons.metersPerUnit;
  const minD = cons.minStandoffM / u, maxD = cons.maxStandoffM / u;
  const gap = cons.minGapM / u, pref = cons.preferredStandoffM / u;
  const railClear = cons.railClearanceM / u;
  const rnd = mulberry32(seed || 1);
  const c = centroid(ctx.contour);
  const weights = sectorWeights(ctx.contour, c);

  const step = Math.max(6, gap * 0.6);
  const candidates: { p: Pt; d: number; sec: number; base: number }[] = [];
  for (let y = step / 2; y < ctx.bounds.h; y += step) {
    for (let x = step / 2; x < ctx.bounds.w; x += step) {
      const p = { x: x + (rnd() - 0.5) * step * 0.8, y: y + (rnd() - 0.5) * step * 0.8 };
      const d = distToPolygon(p, ctx.contour);
      if (d < minD || d > maxD) continue;
      if (ctx.obstacles.some((o) => distToPolygon(p, o) < gap * 0.5)) continue;
      if (ctx.railAxisY !== undefined && Math.abs(p.y - ctx.railAxisY) < railClear) continue;
      const sec = sectorOf(p, c);
      const base = Math.abs(d - pref) / Math.max(1, maxD - minD) + (d / maxD) * 0.6;
      candidates.push({ p, d, sec, base });
    }
  }
  candidates.sort((a, b) => a.base - b.base);
  const shortlist = candidates.slice(0, 400);
  const reachable = ctx.reach ? shortlist.filter((k) => ctx.reach!(k.p)) : shortlist;
  const pool = reachable.length > 0 ? reachable : shortlist;

  const free = units.filter((x) => !x.fixed);
  const quota = weights.map((w) => Math.max(0, Math.round(w * free.length)));
  const used = new Array(SECTORS).fill(0);

  const occupied: { rect: Pt[] }[] = units
    .filter((x) => x.fixed && x.position)
    .map((x) => ({ rect: corners(x.position!, x.heading ?? 0, x.footprint) }));

  const placed: Placed[] = [];
  const unplaced: string[] = [];
  let cost = 0;

  const order = [...free].sort((a, b) => b.footprint.w * b.footprint.h - a.footprint.w * a.footprint.h);

  for (const unit of order) {
    let best: { p: Pt; heading: number; score: number; sec: number } | null = null;
    for (const k of pool) {
      const heading = Math.atan2(k.p.y - c.y, k.p.x - c.x) + Math.PI + (seed ? (rnd() - 0.5) * 0.7 : 0.6);
      const rect = corners(k.p, heading, unit.footprint);
      if (rect.some((q) => q.x < 0 || q.y < 0 || q.x > ctx.bounds.w || q.y > ctx.bounds.h)) continue;
      if (ctx.obstacles.some((o) => rectGap(rect, o) < gap * 0.5)) continue;
      if (occupied.some((o) => rectGap(rect, o.rect) < gap)) continue;
      const deficit = quota[k.sec] - used[k.sec];
      const crowd = deficit > 0 ? 0 : 0.8 + used[k.sec] * 0.25;
      const jitter = seed ? rnd() * 0.12 : 0;
      const score = k.base + crowd + jitter;
      if (!best || score < best.score) best = { p: k.p, heading, score, sec: k.sec };
    }
    if (!best) { unplaced.push(unit.id); continue; }
    occupied.push({ rect: corners(best.p, best.heading, unit.footprint) });
    used[best.sec] += 1;
    cost += best.score;
    placed.push({ id: unit.id, position: best.p, heading: best.heading });
  }

  return { placed, cost: Number(cost.toFixed(4)), unplaced };
}

export function recommendedPlacement(units: PlacementUnit[], ctx: PlacementContext, cons?: Constraints) {
  return solvePlacement(units, ctx, cons, 0);
}

export function alternativePlacement(units: PlacementUnit[], ctx: PlacementContext, variant: number, cons?: Constraints) {
  return solvePlacement(units, ctx, cons, variant * 7919 + 13);
}