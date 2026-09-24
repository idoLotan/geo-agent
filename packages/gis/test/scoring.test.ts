import { describe, expect, it } from 'vitest';
import type { Criterion } from '@gis/shared';
import { normalizeWeights, scoreCandidates, scoreValue, selectAlternatives } from '../src/scoring.js';
import { Registry } from '../src/registry.js';

const criteria: Criterion[] = [
  { id: 'pop', label: 'Population', weight: 35, spec: { kind: 'catchment_sum', layerId: 'population', field: 'children_0_6', radiusMeters: 500 } },
  { id: 'gap', label: 'Gap', weight: 25, spec: { kind: 'distance_to_nearest', layerId: 'kindergartens', prefer: 'far', minMeters: 500, maxMeters: 1000 } },
  { id: 'own', label: 'Public', weight: 40, spec: { kind: 'overlaps_layer', layerId: 'public_land' } },
];

describe('scoring engine', () => {
  it('normalizes weights to sum to 1', () => {
    const w = normalizeWeights(criteria);
    expect(w.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1);
    expect(w[0].weight).toBeCloseTo(0.35);
    expect(() => normalizeWeights([{ ...criteria[0], weight: -1 }])).toThrow();
    expect(() => normalizeWeights([{ ...criteria[0], weight: 0 }])).toThrow();
  });

  it('scores distance criteria linearly and clamps', () => {
    const far = criteria[1].spec;
    expect(scoreValue(far, 400, [])).toBe(0);
    expect(scoreValue(far, 750, [])).toBe(50);
    expect(scoreValue(far, 5000, [])).toBe(100);
    const near = { ...far, prefer: 'near' as const };
    expect(scoreValue(near, 750, [])).toBe(50);
    expect(scoreValue(near, 400, [])).toBe(100);
  });

  it('scores catchment sums relative to the candidate set', () => {
    expect(scoreValue(criteria[0].spec, 10, [10, 20, 30])).toBe(0);
    expect(scoreValue(criteria[0].spec, 30, [10, 20, 30])).toBe(100);
    expect(scoreValue(criteria[0].spec, 5, [5, 5])).toBe(100);
  });

  it('computes a weighted total and selects separated alternatives deterministically', () => {
    const scored = scoreCandidates(criteria, [
      { id: '1', raw: { pop: 100, gap: 1000, own: 1 }, x: 0, y: 0 },
      { id: '2', raw: { pop: 100, gap: 1000, own: 1 }, x: 10, y: 0 }, // same score, too close to 1
      { id: '3', raw: { pop: 50, gap: 750, own: 0 }, x: 2000, y: 0 },
      { id: '4', raw: { pop: 0, gap: 500, own: 0 }, x: 4000, y: 0 },
    ]);
    expect(scored[0].total).toBe(100);
    expect(scored[2].total).toBeCloseTo(0.35 * 50 + 0.25 * 50, 1);
    const picked = selectAlternatives(scored, 3, 500);
    expect(picked.map((p) => p.id)).toEqual(['1', '3', '4']);
  });
});

describe('layer registry guardrails', () => {
  const registry = Registry.load();

  it('rejects unknown layers and fields', () => {
    expect(() => registry.get('pg_catalog.pg_authid')).toThrow(/Unknown layer/);
    const layer = registry.get('schools');
    expect(() => registry.field(layer, 'password')).toThrow(/not available/);
  });

  it('refuses invalid identifiers in the registry itself', () => {
    expect(
      () =>
        new Registry({
          analysisSrid: 2039,
          displaySrid: 4326,
          layers: [{ ...registry.get('schools'), id: 'x', table: 'public.schools; DROP TABLE x' }],
        }),
    ).toThrow(/Invalid SQL identifier/);
  });
});
