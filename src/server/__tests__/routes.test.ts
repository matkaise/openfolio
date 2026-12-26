import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoProject } from '@/lib/demoProject';
import { addTransactions, removeTransaction } from '@/lib/domain/ledger/store';
import { ServerSession } from '@/lib/sync/serverSession';
import type { ProjectData } from '@/types/domain';
import * as projects from '@/app/api/projects/route';
import * as single from '@/app/api/projects/[id]/route';
import { getProjectDb, type ProjectDb } from '../projectDb';

const ORIGIN = 'http://localhost:3000';
const deposit = (project: ProjectData, id: string, amount: number) => addTransactions(project, [{ id, date: '2024-01-01', type: 'Deposit', amount, currency: 'EUR', broker: 'Manual', portfolioId: 'demo-depot' }]);
const amountOf = (project: ProjectData, id: string) => project.ledger.find((entry) => entry.id === id)?.amount;

/** Sends the browser's requests straight to the route handlers. */
const route = async (path: string, init?: RequestInit) => {
    const request = new Request(`${ORIGIN}${path}`, init);
    const id = new URL(request.url).pathname.split('/')[3];
    const method = request.method as 'GET' | 'POST' | 'PATCH';
    if (!id) return method === 'POST' ? projects.POST(request) : projects.GET(request);
    return single[method as 'GET' | 'PATCH'](request, { params: Promise.resolve({ id: decodeURIComponent(id) }) });
};

describe('project routes', () => {
    let db: ProjectDb;
    beforeEach(() => {
        vi.stubEnv('OPENFOLIO_DB', ':memory:');
        db = getProjectDb()!;
        vi.stubGlobal('fetch', (path: string, init?: RequestInit) => route(path, init));
    });
    afterEach(() => {
        delete (globalThis as { __openfolioDb?: ProjectDb }).__openfolioDb;
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it('reports file storage without a database', async () => {
        vi.stubEnv('OPENFOLIO_DB', '');
        expect(await (await route('/api/projects')).json()).toEqual({ storage: 'file', projects: [] });
        expect((await route('/api/projects', { method: 'POST', body: '{}' })).status).toBe(404);
    });

    it('accepts writes only from the app itself', async () => {
        const body = JSON.stringify(createDemoProject());
        const post = (headers: Record<string, string>) => route('/api/projects', { method: 'POST', body, headers }).then((res) => res.status);
        expect(await post({})).toBe(403);
        expect(await post({ 'X-Requested-With': 'openfolio', 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
        expect(await post({ 'X-Requested-With': 'openfolio', 'Cf-Ray': 'x' })).toBe(403);
        expect(await post({ 'X-Requested-With': 'openfolio', Authorization: 'Bearer x' })).toBe(403);
        expect(await post({ 'X-Requested-With': 'openfolio' })).toBe(201);
    });

    it('answers broken input with 400', async () => {
        const headers = { 'X-Requested-With': 'openfolio' };
        expect((await route('/api/projects', { method: 'POST', body: '{', headers })).status).toBe(400);
        expect((await route('/api/projects', { method: 'POST', body: '{}', headers })).status).toBe(400);
        const { id } = db.create(createDemoProject());
        expect((await route(`/api/projects/${id}`, { method: 'PATCH', body: '{"baseRevision":1,"changes":[{"kind":"ledger","id":"a"}]}', headers })).status).toBe(400);
        expect((await route('/api/projects/unknown')).status).toBe(404);
    });

    it('merges the edits of two windows', async () => {
        const first = await ServerSession.create(createDemoProject());
        const second = await ServerSession.open(first.project.id);

        const a = deposit(first.project, 'a', 1);
        await first.session.exchange(a);
        let b = removeTransaction(deposit(second.project, 'b', 2), 'demo-1');
        b = (await second.session.exchange(b))(b);
        expect([amountOf(b, 'a'), amountOf(b, 'b'), amountOf(b, 'demo-1')]).toEqual([1, 2, undefined]);

        const merged = (await first.session.exchange(a))(a);
        expect([amountOf(merged, 'a'), amountOf(merged, 'b'), amountOf(merged, 'demo-1')]).toEqual([1, 2, undefined]);
        expect(db.load(first.project.id).project.ledger).toEqual(merged.ledger);
    });

    it('keeps edits made while a request was running, and sends them next', async () => {
        const { session, project } = await ServerSession.create(createDemoProject());
        db.commit(project.id, [{ kind: 'setting', id: 'taxRate', value: 20 }, { kind: 'setting', id: 'wealthGoal', value: 1 }]);
        const merge = await session.exchange(project);
        const latest = merge({ ...project, settings: { ...project.settings, wealthGoal: 2 } });
        expect(latest.settings).toMatchObject({ taxRate: 20, wealthGoal: 2 });
        await session.exchange(latest);
        expect(db.load(project.id).project.settings).toMatchObject({ taxRate: 20, wealthGoal: 2 });
    });
});
