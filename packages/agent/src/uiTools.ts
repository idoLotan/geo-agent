import type { BBox, MapAction } from '@gis/shared';
import type { ToolCallOutcome } from './mcpClient.js';
import type { TurnExecutor } from './executor.js';

/**
 * Backend "UI tools". The LLM never drives MapLibre directly: it asks the backend
 * to show / zoom / toggle, and the backend emits declarative mapActions that the
 * React app executes. These are not MCP tools - they are not GIS operations.
 */
export const UI_TOOLS = [
  {
    name: 'show_on_map',
    description: 'Display a result layer (analysisId returned by a GIS tool) on the map.',
    input_schema: {
      type: 'object' as const,
      properties: {
        analysisId: { type: 'string' },
        title: { type: 'string', description: 'Legend title' },
        zoom: { type: 'boolean', description: 'Also zoom to it (default true)' },
      },
      required: ['analysisId'],
    },
  },
  {
    name: 'zoom_to',
    description: 'Zoom the map to a result (analysisId), a registered layer (layerId) or a bbox [minLon,minLat,maxLon,maxLat]. With no argument, zooms to the latest result.',
    input_schema: {
      type: 'object' as const,
      properties: {
        analysisId: { type: 'string' },
        layerId: { type: 'string' },
        bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
      },
    },
  },
  {
    name: 'set_layer_visibility',
    description: 'Turn a registered layer on or off on the map.',
    input_schema: {
      type: 'object' as const,
      properties: { layerId: { type: 'string' }, visible: { type: 'boolean' } },
      required: ['layerId', 'visible'],
    },
  },
  {
    name: 'highlight_features',
    description: 'Highlight specific features (by id) of a registered layer.',
    input_schema: {
      type: 'object' as const,
      properties: { layerId: { type: 'string' }, featureIds: { type: 'array', items: { type: ['string', 'number'] } } },
      required: ['layerId', 'featureIds'],
    },
  },
];

const UI_NAMES = new Set(UI_TOOLS.map((t) => t.name));
export const isUiTool = (name: string) => UI_NAMES.has(name);

const ok = (json: unknown): ToolCallOutcome => ({ ok: true, text: JSON.stringify(json), json });
const fail = (text: string): ToolCallOutcome => ({ ok: false, text, json: null });

export async function runUiTool(ex: TurnExecutor, name: string, args: any): Promise<ToolCallOutcome> {
  const { session } = ex;
  switch (name) {
    case 'show_on_map': {
      const ref = session.results.get(args.analysisId);
      if (!ref) return fail(`Unknown analysisId ${args.analysisId}. Use an analysisId returned by a GIS tool in this session.`);
      const actions: MapAction[] = [{ type: 'ADD_LAYER', layerId: ref.analysisId, source: 'analysis', title: args.title ?? ref.title }];
      if (args.zoom !== false && ref.bbox) actions.push({ type: 'FIT_BOUNDS', bounds: ref.bbox });
      ex.pushMapActions(actions);
      return ok({ shown: ref.analysisId, zoomed: args.zoom !== false && !!ref.bbox });
    }
    case 'zoom_to': {
      let bbox: BBox | null = null;
      if (Array.isArray(args.bbox) && args.bbox.length === 4) bbox = args.bbox as BBox;
      else if (args.layerId) {
        const d = await ex.tools.callTool('describe_layer', { layerId: args.layerId });
        if (!d.ok) return d;
        bbox = d.json.bbox;
      } else {
        const id = args.analysisId ?? session.lastResultId;
        const ref = id ? session.results.get(id) : undefined;
        if (!ref) return fail('Nothing to zoom to yet - no result in this session.');
        bbox = ref.bbox;
      }
      if (!bbox) return fail('The target has no extent (empty result).');
      ex.pushMapActions([{ type: 'FIT_BOUNDS', bounds: bbox }]);
      return ok({ bounds: bbox });
    }
    case 'set_layer_visibility':
      ex.pushMapActions([{ type: args.visible ? 'SHOW_LAYER' : 'HIDE_LAYER', layerId: String(args.layerId) }]);
      return ok({ layerId: args.layerId, visible: !!args.visible });
    case 'highlight_features':
      ex.pushMapActions([{ type: 'HIGHLIGHT_FEATURES', layerId: String(args.layerId), featureIds: args.featureIds ?? [] }]);
      return ok({ highlighted: (args.featureIds ?? []).length });
    default:
      return fail(`Unknown UI tool ${name}`);
  }
}
