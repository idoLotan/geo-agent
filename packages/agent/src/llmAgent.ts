import Anthropic from '@anthropic-ai/sdk';
import type { MapContext } from '@gis/shared';
import type { TurnExecutor } from './executor.js';
import type { McpToolInfo } from './mcpClient.js';
import { layerCatalog, mapContextBlock, SYSTEM_INSTRUCTIONS } from './prompts.js';
import { UI_TOOLS } from './uiTools.js';

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ToolParam = Anthropic.Beta.Messages.BetaTool;
type ToolResultParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type ToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock;

const MAX_STEPS = 16;
const MAX_TOOL_RESULT_CHARS = 16_000;

export interface LlmAgentOptions {
  model?: string;
  /** Server-side refusal fallbacks ("default" routing). Set ANTHROPIC_FALLBACKS=off to disable. */
  fallbacks?: boolean;
}

/**
 * Tool-calling agent loop on the Claude API. Tools = MCP GIS tools (listed from the
 * MCP server at runtime) + backend UI tools. The loop, not the model, executes tools.
 */
export class LlmAgent {
  private readonly client = new Anthropic();
  readonly model: string;
  private readonly fallbacks: boolean;

  constructor(opts: LlmAgentOptions = {}) {
    this.model = opts.model ?? process.env.ANTHROPIC_MODEL ?? 'claude-opus-5';
    this.fallbacks = opts.fallbacks ?? process.env.ANTHROPIC_FALLBACKS !== 'off';
  }

  static isConfigured(): boolean {
    return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  }

  async runTurn(ex: TurnExecutor, userMessage: string, mapContext: MapContext | undefined, mcpTools: McpToolInfo[], layers: unknown): Promise<string> {
    const tools: ToolParam[] = [
      ...mcpTools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema as ToolParam['input_schema'] })),
      ...UI_TOOLS,
    ];
    // Stable prefix first (tools -> system) so it is cached across turns.
    const system = `${SYSTEM_INSTRUCTIONS}\n\n${layerCatalog(layers)}`;
    const history = ex.session.history as MessageParam[];
    history.push({ role: 'user', content: `${userMessage}\n\n${mapContextBlock(mapContext)}` });

    let finalText = '';
    for (let step = 0; step < MAX_STEPS; step++) {
      const stream = this.client.beta.messages.stream({
        model: this.model,
        max_tokens: 16000,
        system,
        tools,
        messages: history,
        thinking: { type: 'adaptive' },
        cache_control: { type: 'ephemeral' },
        ...(this.fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      } as Anthropic.Beta.Messages.MessageCreateParamsStreaming);
      stream.on('text', (delta) => {
        finalText += delta;
        ex.emit({ type: 'text_delta', text: delta });
      });
      const message = await stream.finalMessage();
      history.push({ role: 'assistant', content: message.content as MessageParam['content'] });

      if (message.stop_reason === 'refusal') {
        const note = '\n\n(The model declined to continue this request.)';
        ex.emit({ type: 'text_delta', text: note });
        return finalText + note;
      }
      const toolUses = message.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
      if (message.stop_reason === 'pause_turn') continue;
      if (toolUses.length === 0 || message.stop_reason !== 'tool_use') return finalText;

      const results: ToolResultParam[] = [];
      for (const call of toolUses) {
        const outcome = await ex.call(call.name, (call.input ?? {}) as Record<string, unknown>);
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          is_error: !outcome.ok,
          content: outcome.text.length > MAX_TOOL_RESULT_CHARS ? `${outcome.text.slice(0, MAX_TOOL_RESULT_CHARS)}... [truncated]` : outcome.text,
        });
      }
      // all tool results of one assistant turn go back in a single user message
      history.push({ role: 'user', content: results });
      if (finalText && !finalText.endsWith('\n')) {
        finalText += '\n\n';
        ex.emit({ type: 'text_delta', text: '\n\n' });
      }
    }
    const note = '\n\n(Stopped after the maximum number of tool steps.)';
    ex.emit({ type: 'text_delta', text: note });
    return finalText + note;
  }
}
