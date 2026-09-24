import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GisContext } from '@gis/gis';
import { registerGisTools } from './tools.js';

export function createServer(deps: Omit<GisContext, 'sessionId'>) {
  const server = new McpServer({ name: 'gis-tools', version: '0.1.0' });
  registerGisTools(server, deps);
  return server;
}
