/** Human-readable progress lines streamed to the UI while tools run. */
const LAYER_NAMES: Record<string, string> = {
  population: 'population',
  kindergartens: 'existing kindergartens',
  schools: 'schools',
  parcels: 'parcels',
  public_land: 'public land',
  roads: 'local roads',
  major_roads: 'major roads',
  land_use: 'land use',
  neighborhoods: 'neighborhoods',
};
const nameOf = (id: unknown) => LAYER_NAMES[String(id)] ?? String(id).replace(/_/g, ' ');

export function progressText(tool: string, args: any): string {
  switch (tool) {
    case 'list_layers':
      return 'Discovering available GIS layers...';
    case 'describe_layer':
      return `Examining ${nameOf(args?.layerId)} layer...`;
    case 'query_features':
      return `Querying ${nameOf(args?.layerId)}...`;
    case 'features_within_distance':
      return `Finding ${nameOf(args?.sourceLayer)} ${args?.invert ? 'further than' : 'within'} ${args?.distanceMeters} m of ${nameOf(args?.targetLayer)}...`;
    case 'intersect_layers':
      return `Intersecting ${nameOf(args?.layerA)} with ${nameOf(args?.layerB)}...`;
    case 'buffer_features':
      return `Buffering ${nameOf(args?.layerId)} by ${args?.distanceMeters} m...`;
    case 'summarize_by_zone':
      return `Counting ${nameOf(args?.pointLayer)} per ${nameOf(args?.zoneLayer).replace(/s$/, '')}...`;
    case 'calculate_area':
      return 'Calculating areas...';
    case 'get_layer_statistics':
      return `Computing statistics for ${nameOf(args?.layerId)}...`;
    case 'create_analysis_layer':
      return `Creating analysis layer "${args?.title ?? args?.name}"...`;
    case 'get_analysis_template':
      return 'Loading analysis criteria and weights...';
    case 'run_suitability_analysis':
      return 'Running suitability analysis in PostGIS: constraints, distances, catchments, scoring... Creating candidate layer...';
    case 'show_on_map':
      return 'Adding result layer to the map...';
    case 'zoom_to':
      return 'Zooming to results...';
    case 'set_layer_visibility':
      return `${args?.visible === false ? 'Hiding' : 'Showing'} ${nameOf(args?.layerId)} layer...`;
    case 'highlight_features':
      return 'Highlighting features...';
    default:
      return `Running ${tool}...`;
  }
}

/** One-line summary of a tool result for the activity log. */
export function resultSummary(tool: string, ok: boolean, json: any, text: string): string {
  if (!ok) return `Error: ${text.slice(0, 200)}`;
  if (!json) return text.slice(0, 200);
  if (Array.isArray(json)) return `${json.length} items`;
  if (tool === 'run_suitability_analysis') {
    return `${json.provenance?.candidatesEvaluated} evaluated -> ${json.provenance?.candidatesAfterConstraints} after constraints -> ${json.candidates?.length} alternatives`;
  }
  if (tool === 'get_analysis_template') return `${json.criteria?.length} criteria, ${json.constraints?.length} constraints`;
  if (tool === 'summarize_by_zone') return `${json.zones?.length} zones`;
  if (typeof json.featureCount === 'number') return `${json.featureCount} features${json.analysisId ? ` (${json.analysisId})` : ''}`;
  if (typeof json.count === 'number') return `count ${json.count}`;
  if (typeof json.totalAreaSqm === 'number') return `${Math.round(json.totalAreaSqm).toLocaleString('en-US')} m²`;
  return 'ok';
}
