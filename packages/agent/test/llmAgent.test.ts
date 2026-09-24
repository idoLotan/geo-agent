/**
 * The Claude tool-calling loop, with a fake Messages client (no network / API key).
 * Verifies: tools are executed by the backend, all results of one turn go back in one
 * user message, UI tools become mapActions, and the loop stops on end_turn.
 */
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@gis/shared';
import { createSession, TurnExecutor } from '../src/executor.js';
import { LlmAgent } from '../src/llmAgent.js';
import type { GisToolClient } from '../src/mcpClient.js';

function fakeStream(message: any) {
  return {
    on(event: string, cb: (t: string) => void) {
      if (event === 'text') for (const b of message.content) if (b.type === 'text') cb(b.text);
      return this;
    },
    finalMessage: async () => message,
  };
}

describe('LlmAgent loop', () => {
  it('executes tool calls through the executor and returns the final text', async () => {
    const scripted = [
      {
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Looking at the data.' },
          { type: 'tool_use', id: 'tu1', name: 'query_features', input: { layerId: 'schools' } },
          { type: 'tool_use', id: 'tu2', name: 'get_layer_statistics', input: { layerId: 'schools' } },
        ],
      },
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu3', name: 'show_on_map', input: { analysisId: 'q_1' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'There are 15 schools.' }] },
    ];
    const requests: any[] = [];
    const agent = new LlmAgent({ model: 'test-model', fallbacks: false });
    (agent as any).client = {
      beta: {
        messages: {
          stream: (req: any) => {
            requests.push(structuredClone(req));
            return fakeStream(scripted[requests.length - 1]);
          },
        },
      },
    };
    const calls: string[] = [];
    const tools: GisToolClient = {
      listTools: async () => [],
      callTool: async (name) => {
        calls.push(name);
        const json = name === 'query_features' ? { analysisId: 'q_1', featureCount: 15, bbox: [34.8, 31.9, 34.9, 32], sample: [] } : { count: 15 };
        return { ok: true, text: JSON.stringify(json), json };
      },
      close: async () => undefined,
    };
    const events: AgentEvent[] = [];
    const session = createSession('s');
    const ex = new TurnExecutor(session, tools, (e) => events.push(e));
    const text = await agent.runTurn(ex, 'Show me all schools', { zoom: 13 }, [{ name: 'query_features', inputSchema: { type: 'object' } }], []);

    expect(calls).toEqual(['query_features', 'get_layer_statistics']); // show_on_map is a UI tool, not MCP
    expect(text).toContain('There are 15 schools.');
    // both tool results of the first assistant turn were sent back in ONE user message
    const second = requests[1].messages;
    const toolResultMsg = second[second.length - 1];
    expect(toolResultMsg.role).toBe('user');
    expect(toolResultMsg.content.map((c: any) => c.tool_use_id)).toEqual(['tu1', 'tu2']);
    // map context was attached to the user message, and tools include the UI tools
    expect(requests[0].messages[0].content).toContain('<map_context>');
    expect(requests[0].tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(['query_features', 'show_on_map', 'zoom_to']));
    expect(requests[0].model).toBe('test-model');
    const actions = events.filter((e) => e.type === 'map_actions').flatMap((e: any) => e.actions.map((a: any) => a.type));
    expect(actions).toEqual(['ADD_LAYER', 'FIT_BOUNDS']);
    expect(session.history).toHaveLength(6);
  });
});
