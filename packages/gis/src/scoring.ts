/**
 * Deterministic multi-criteria scoring engine.
 *
 * The LLM never computes scores. It chooses criteria and weights (visible to the
 * user); PostGIS measures the raw values; this module turns raw values into
 * 0..100 sub-scores and a weighted total. Same inputs -> same ranking, always.
 */
import type { Criterion, CriterionSpec } from '@gis/shared';

export interface RawCandidate {
  id: string;
  /** criterionId -> raw measured value */
  raw: Record<string, number>;
  /** centroid in the analysis CRS (meters), used for separation between alternatives */
  x: number;
  y: number;
}

export interface ScoredCandidate extends RawCandidate {
  scores: Record<string, number>; // criterionId -> 0..100
  total: number; // 0..100
}

const clamp = (v: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Normalize weights so they sum to 1 (and reject negative / all-zero weights). */
export function normalizeWeights(criteria: Criterion[]): Criterion[] {
  if (criteria.length === 0) throw new Error('At least one criterion is required');
  if (criteria.some((c) => !(c.weight >= 0))) throw new Error('Weights must be non-negative numbers');
  const sum = criteria.reduce((s, c) => s + c.weight, 0);
  if (sum <= 0) throw new Error('At least one weight must be positive');
  return criteria.map((c) => ({ ...c, weight: Math.round((c.weight / sum) * 10000) / 10000 }));
}

/** Score a single raw value. `population` = all raw values of this criterion (for relative criteria). */
export function scoreValue(spec: CriterionSpec, value: number, population: number[]): number {
  switch (spec.kind) {
    case 'catchment_sum': {
      // relative: min-max across the evaluated candidates
      const min = Math.min(...population);
      const max = Math.max(...population);
      if (max === min) return 100;
      return clamp(((value - min) / (max - min)) * 100);
    }
    case 'distance_to_nearest': {
      const { minMeters, maxMeters } = spec;
      if (maxMeters <= minMeters) throw new Error('maxMeters must be greater than minMeters');
      const t = clamp(((value - minMeters) / (maxMeters - minMeters)) * 100);
      return spec.prefer === 'far' ? t : 100 - t;
    }
    case 'overlaps_layer':
      return value >= (spec.minOverlapRatio ?? 0.5) ? 100 : 0;
  }
}

export function scoreCandidates(criteria: Criterion[], candidates: RawCandidate[]): ScoredCandidate[] {
  const weighted = normalizeWeights(criteria);
  const populations = Object.fromEntries(weighted.map((c) => [c.id, candidates.map((k) => k.raw[c.id] ?? 0)]));
  return candidates.map((k) => {
    const scores: Record<string, number> = {};
    let total = 0;
    for (const c of weighted) {
      const s = scoreValue(c.spec, k.raw[c.id] ?? 0, populations[c.id]);
      scores[c.id] = round1(s);
      total += s * c.weight;
    }
    return { ...k, scores, total: round1(total) };
  });
}

/**
 * Pick the top N candidates, requiring a minimal distance between picks so the
 * alternatives are genuinely different locations (not three neighboring parcels).
 * Ties are broken by id for determinism.
 */
export function selectAlternatives(scored: ScoredCandidate[], count: number, minSeparationMeters: number): ScoredCandidate[] {
  const sorted = [...scored].sort((a, b) => b.total - a.total || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const picked: ScoredCandidate[] = [];
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (picked.every((p) => Math.hypot(p.x - c.x, p.y - c.y) >= minSeparationMeters)) picked.push(c);
  }
  return picked;
}

export const CANDIDATE_LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
