import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { isCrossSiteRequest } from '@/lib/brokers/requestGuard';
import { getProjectDb, InvalidChangeError, ProjectNotFoundError, type ProjectDb } from './projectDb';

// Two doors, no user accounts (docs/deployment.md):
// - Owner: the browser in the home network or VPN. Caddy serves only the local address.
// - Agents: /mcp with OPENFOLIO_AGENT_TOKEN. Only the portal proxy (behind Cloudflare Access)
//   knows the token; no agent ever sees it, and Caddy does not serve /mcp.

export const OWNER_HEADER = 'x-requested-with';
export const OWNER_VALUE = 'openfolio';

const error = (status: number, code: string) => NextResponse.json({ error: code }, { status });
const digest = (value: string) => createHash('sha256').update(value).digest();

/** Requests that came in through Cloudflare. The app itself must never be published through a tunnel. */
const viaCloudflare = (headers: Headers) => headers.has('cf-ray') || headers.has('cf-connecting-ip');

export const agentTokenProblem = (request: Request): Response | null => {
    const expected = process.env.OPENFOLIO_AGENT_TOKEN || '';
    if (!getProjectDb() || expected.length < 32) return error(404, 'agent_access_off');
    const header = request.headers.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!timingSafeEqual(digest(token), digest(expected))) {
        return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="openfolio"' } });
    }
    return null;
};

/** Runs an owner request against the database; maps the expected errors to status codes. */
export const withOwnerDb = async (request: Request, run: (db: ProjectDb) => Promise<Response> | Response): Promise<Response> => {
    const db = getProjectDb();
    if (!db) return error(404, 'server_storage_off');
    if (viaCloudflare(request.headers) || request.headers.has('authorization') || isCrossSiteRequest(request)) return error(403, 'forbidden');
    // A page on another site cannot set this header without a preflight, which nobody answers
    if (request.method !== 'GET' && request.headers.get(OWNER_HEADER) !== OWNER_VALUE) return error(403, 'forbidden');
    try {
        return await run(db);
    } catch (problem) {
        if (problem instanceof ProjectNotFoundError) return error(404, 'project_not_found');
        if (problem instanceof InvalidChangeError || problem instanceof SyntaxError) return error(400, 'invalid_request');
        if (problem instanceof Error && problem.name === 'ProjectFormatError') return NextResponse.json({ error: 'invalid_project', message: problem.message }, { status: 400 });
        throw problem;
    }
};
