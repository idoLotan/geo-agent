import type { AgentEvent, MapContext } from '@gis/shared';
import { createSession, TurnExecutor, type AgentSession, type Emit } from './executor.js';
import { LlmAgent } from './llmAgent.js';
import type { GisToolClient, McpToolInfo } from './mcpClient.js';
import { ScriptedAgent } from './scriptedAgent.js';

export type AgentMode = 'llm' | 'scripted';

export interface GisAgentOptions {
  /** Creates the MCP client for a session (the session id is sent to the MCP server). */
  connect: (sessionId: string) => Promise<GisToolClient>;
  mode?: AgentMode;
  model?: string;
}

/**
 * Agent orchestration: owns sessions, picks the reasoning engine (Claude tool-calling
 * or the offline scripted planner), and runs one turn at a time per session.
 */
export class GisAgent {
  readonly mode: AgentMode;
  private readonly llm?: LlmAgent;
  private readonly scripted = new ScriptedAgent();
  private readonly sessions = new Map<string, { session: AgentSession; client: GisToolClient; busy: boolean }>();
  private toolsCache?: McpToolInfo[];
  private layersCache?: unknown;

  constructor(private readonly opts: GisAgentOptions) {
    const requested = opts.mode ?? (process.env.AGENT_MODE as AgentMode | undefined);
    this.mode = requested === 'scripted' || (!requested && !LlmAgent.isConfigured()) ? 'scripted' : 'llm';
    if (this.mode === 'llm') this.llm = new LlmAgent({ model: opts.model });
  }

  get model(): string | undefined {
    return this.llm?.model;
  }

  getSession(id: string): AgentSession | undefined {
    return this.sessions.get(id)?.session;
  }

  private async open(sessionId: string) {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { session: createSession(sessionId), client: await this.opts.connect(sessionId), busy: false };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  async runTurn(sessionId: string, message: string, mapContext: MapContext | undefined, emit: Emit): Promise<string> {
    const entry = await this.open(sessionId);
    if (entry.busy) throw new Error('This session is already processing a request');
    entry.busy = true;
    const { session, client } = entry;
    const ex = new TurnExecutor(session, client, emit, mapContext);
    const historyLength = session.history.length;
    emit({ type: 'session', sessionId, mode: this.mode, model: this.llm?.model } as AgentEvent);
    try {
      let text: string;
      if (this.llm) {
        this.toolsCache ??= await client.listTools();
        this.layersCache ??= (await client.callTool('list_layers', {})).json;
        text = await this.llm.runTurn(ex, message, mapContext, this.toolsCache, this.layersCache);
      } else {
        text = await this.scripted.runTurn(ex, message, mapContext);
      }
      session.turns.push({ user: message, assistant: text, at: new Date().toISOString() });
      return text;
    } catch (err) {
      // keep the LLM history valid: drop the partial turn
      session.history.length = historyLength;
      throw err;
    } finally {
      entry.busy = false;
    }
  }

  async close() {
    await Promise.all([...this.sessions.values()].map((e) => e.client.close().catch(() => undefined)));
  }
}
