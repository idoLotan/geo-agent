import type { AgentEvent, BBox, MapAction, MapContext, SuitabilityResult } from '@gis/shared';
import type { GisToolClient, ToolCallOutcome } from './mcpClient.js';
import { progressText, resultSummary } from './progress.js';
import { isUiTool, runUiTool } from './uiTools.js';

export interface ResultRef {
  analysisId: string;
  title: string;
  bbox: [number, number, number, number] | null;
  kind: 'query' | 'analysis' | 'suitability';
  featureCount?: number;
  geometryType?: string;
}

/** Per-conversation state kept by the backend (not by the LLM). */
export interface AgentSession {
  id: string;
  /** Opaque LLM conversation history (provider-specific message params). */
  history: unknown[];
  results: Map<string, ResultRef>;
  lastResultId?: string;
  lastAnalysis?: SuitabilityResult;
  /** layers and PostGIS operations touched in this session (transparency panel) */
  layersUsed: Set<string>;
  operations: Set<string>;
  turns: { user: string; assistant: string; at: string }[];
}

export function createSession(id: string): AgentSession {
  return { id, history: [], results: new Map(), layersUsed: new Set(), operations: new Set(), turns: [] };
}

export type Emit = (event: AgentEvent) => void;

/**
 * Executes tool calls for one agent turn - MCP GIS tools or backend UI tools -
 * and turns their results into UI events (progress, criteria, analysis, map actions).
 */
export class TurnExecutor {
  private seq = 0;
  readonly mapActions: MapAction[] = [];

  constructor(
    readonly session: AgentSession,
    readonly tools: GisToolClient,
    readonly emit: Emit,
    readonly mapContext: MapContext = {},
  ) {}

  async call(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
    const id = `t${++this.seq}`;
    const started = Date.now();
    this.emit({ type: 'status', text: progressText(name, args) });
    const ui = isUiTool(name);
    this.emit({ type: 'tool_call', id, name, args, server: ui ? 'ui' : 'mcp' });

    if (name === 'run_suitability_analysis') {
      const a = args as any;
      this.emit({ type: 'criteria', useCase: a.useCase, title: a.title, criteria: a.criteria ?? [], constraints: a.constraints ?? [] });
    }

    let outcome: ToolCallOutcome;
    try {
      outcome = ui ? await runUiTool(this, name, args) : await this.tools.callTool(name, args);
    } catch (err) {
      outcome = { ok: false, text: `Tool call failed: ${(err as Error).message}`, json: null };
    }
    this.emit({ type: 'tool_result', id, name, ok: outcome.ok, summary: resultSummary(name, outcome.ok, outcome.json, outcome.text), durationMs: Date.now() - started });
    if (outcome.ok && outcome.json) this.track(name, args, outcome.json);
    return outcome;
  }

  pushMapActions(actions: MapAction[]) {
    if (!actions.length) return;
    this.mapActions.push(...actions);
    this.emit({ type: 'map_actions', actions });
  }

  private track(name: string, args: any, json: any) {
    const prov = json.provenance;
    if (prov) {
      (prov.layers ?? prov.layersUsed ?? []).forEach((l: string) => this.session.layersUsed.add(l));
      (prov.operations ?? []).forEach((o: string) => this.session.operations.add(o));
    }
    if (typeof json.analysisId === 'string') {
      const kind = name === 'run_suitability_analysis' ? 'suitability' : name === 'create_analysis_layer' ? 'analysis' : 'query';
      const ref: ResultRef = {
        analysisId: json.analysisId,
        title: json.title ?? args.title ?? defaultTitle(name, args),
        bbox: (json.bbox as BBox) ?? null,
        kind,
        featureCount: json.featureCount ?? json.candidates?.length ?? json.zones?.length,
      };
      this.session.results.set(ref.analysisId, ref);
      this.session.lastResultId = ref.analysisId;
    }
    if (name === 'get_analysis_template') {
      this.emit({ type: 'criteria', useCase: json.useCase, title: json.title, criteria: json.criteria, constraints: json.constraints });
    }
    if (name === 'run_suitability_analysis') {
      const result = json as SuitabilityResult;
      this.session.lastAnalysis = result;
      this.emit({ type: 'analysis', result });
      // The analysis layer always lands on the map, independent of the LLM remembering to show it.
      const actions: MapAction[] = [
        { type: 'ADD_LAYER', layerId: result.analysisId, source: 'analysis', title: result.title, geometryType: 'Polygon' },
      ];
      if (result.bbox) actions.push({ type: 'FIT_BOUNDS', bounds: result.bbox });
      this.pushMapActions(actions);
    }
  }
}

function defaultTitle(name: string, args: any): string {
  switch (name) {
    case 'query_features':
      return `${args.layerId} (query)`;
    case 'features_within_distance':
      return `${args.sourceLayer} within ${args.distanceMeters} m of ${args.targetLayer}`;
    case 'summarize_by_zone':
      return `${args.pointLayer} by ${args.zoneLayer}`;
    default:
      return name;
  }
}
