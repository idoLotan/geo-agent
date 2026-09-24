/** Error whose message is safe and useful to return to the agent / LLM. */
export class GisToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GisToolError';
  }
}
