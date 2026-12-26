import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { agentTokenProblem } from '@/server/access';
import { createAgentServer } from '@/server/agent/server';
import { getProjectDb } from '@/server/projectDb';

export const dynamic = 'force-dynamic';

/** Name in the change log. The portal does not tell which of the owner's agents is calling. */
const AGENT = 'portal';

/** MCP over Streamable HTTP. Stateless: every request gets its own server and transport. */
export async function POST(request: Request) {
    const problem = agentTokenProblem(request);
    if (problem) return problem;
    const server = createAgentServer(getProjectDb()!, AGENT);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
        return await transport.handleRequest(request);
    } finally {
        await transport.close();
        await server.close();
    }
}

/** No server-initiated messages and no sessions to end. */
const notAllowed = () => new Response(null, { status: 405, headers: { Allow: 'POST' } });
export { notAllowed as GET, notAllowed as DELETE };
