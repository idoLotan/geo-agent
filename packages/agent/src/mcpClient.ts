import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCallOutcome {
  ok: boolean;
  text: string;
  json: any;
}

/** The agent's only path to the database: GIS tools exposed by the MCP server. */
export interface GisToolClient {
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome>;
  close(): Promise<void>;
}

export class McpGisClient implements GisToolClient {
  private constructor(private readonly client: Client) {}

  /** Connect over Streamable HTTP. The session id travels as a header so results are stored per session. */
  static async connectHttp(url: string, sessionId: string): Promise<McpGisClient> {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { 'x-gis-session-id': sessionId } },
    });
    return McpGisClient.connect(transport);
  }

  static async connect(transport: Transport): Promise<McpGisClient> {
    const client = new Client({ name: 'gis-agent-backend', version: '0.1.0' });
    await client.connect(transport);
    return new McpGisClient(client);
  }

  async listTools(): Promise<McpToolInfo[]> {
    const { tools } = await this.client.listTools();
    return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
    const res = (await this.client.callTool({ name, arguments: args })) as { isError?: boolean; content?: { type: string; text?: string }[] };
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    let json: any = null;
    if (!res.isError) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { ok: !res.isError, text, json };
  }

  async close() {
    await this.client.close();
  }
}
