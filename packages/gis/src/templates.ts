import type { Constraint, Criterion } from '@gis/shared';

/**
 * Analysis templates: explicit, reviewable default criteria for a use case.
 * The agent proposes a template to the user (criteria + weights are shown in the UI)
 * and may adjust weights or thresholds on request - it never invents hidden criteria.
 *
 * Only one use case is implemented end-to-end in the POC; new ones (EV charging,
 * public gardens, schools...) are added here as data, reusing the same engine.
 */
export interface AnalysisTemplate {
  useCase: string;
  title: string;
  description: string;
  candidateLayerId: string;
  candidateCount: number;
  minSeparationMeters: number;
  criteria: Criterion[];
  constraints: Constraint[];
}

export const ANALYSIS_TEMPLATES: Record<string, AnalysisTemplate> = {
  kindergarten: {
    useCase: 'kindergarten',
    title: 'Kindergarten site selection',
    description: 'Find vacant parcels suitable for a new kindergarten: high demand (young children), a gap in existing service, public ownership, local access and distance from major roads.',
    candidateLayerId: 'parcels',
    candidateCount: 3,
    minSeparationMeters: 700,
    criteria: [
      {
        id: 'children',
        label: 'Children population (0-6) within 500 m',
        weight: 0.35,
        spec: { kind: 'catchment_sum', layerId: 'population', field: 'children_0_6', radiusMeters: 500 },
        rationale: 'Demand: more young children within walking distance.',
      },
      {
        id: 'service_gap',
        label: 'Distance from existing kindergarten',
        weight: 0.25,
        spec: { kind: 'distance_to_nearest', layerId: 'kindergartens', prefer: 'far', minMeters: 500, maxMeters: 1200 },
        rationale: 'Service gap: areas far from existing kindergartens are under-served.',
      },
      {
        id: 'public_ownership',
        label: 'Public ownership',
        weight: 0.2,
        spec: { kind: 'overlaps_layer', layerId: 'public_land', minOverlapRatio: 0.5 },
        rationale: 'Vacant public land can be allocated without expropriation.',
      },
      {
        id: 'accessibility',
        label: 'Road accessibility',
        weight: 0.1,
        spec: { kind: 'distance_to_nearest', layerId: 'roads', prefer: 'near', minMeters: 30, maxMeters: 300 },
        rationale: 'Access for drop-off via a local street.',
      },
      {
        id: 'road_safety',
        label: 'Distance from major roads',
        weight: 0.1,
        spec: { kind: 'distance_to_nearest', layerId: 'major_roads', prefer: 'far', minMeters: 100, maxMeters: 600 },
        rationale: 'Safety, noise and air quality.',
      },
    ],
    constraints: [
      { id: 'land_use', label: 'Land use is residential, public institutions or open space', spec: { kind: 'attribute_in', field: 'land_use', values: ['residential', 'public_institutions', 'open_space'] } },
      { id: 'vacant', label: 'Parcel is not built', spec: { kind: 'attribute_in', field: 'built', values: ['false'] } },
      { id: 'min_area', label: 'Parcel area at least 1,000 m²', spec: { kind: 'min_area', squareMeters: 1000 } },
      { id: 'kg_distance', label: 'More than 500 m from an existing kindergarten', spec: { kind: 'min_distance', layerId: 'kindergartens', meters: 500 } },
      { id: 'major_road_distance', label: 'More than 100 m from a major road', spec: { kind: 'min_distance', layerId: 'major_roads', meters: 100 } },
    ],
  },
};

export function getTemplate(useCase: string): AnalysisTemplate | undefined {
  return ANALYSIS_TEMPLATES[useCase];
}
