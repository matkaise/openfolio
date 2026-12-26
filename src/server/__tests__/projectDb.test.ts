import { beforeEach, describe, expect, it } from 'vitest';
import { createDemoProject } from '@/lib/demoProject';
import { diffProject } from '@/lib/sync/entities';
import type { LedgerEntry } from '@/types/domain';
import { InvalidChangeError, ProjectDb, ProjectNotFoundError } from '../projectDb';

const deposit = (id: string, amount = 10): LedgerEntry => ({ id, source: 'Manual', portfolioId: 'demo-depot', date: '2024-01-01', kind: 'deposit', amount, currency: 'EUR' });
const action = { agent: 'test', tool: 'tool', summary: 'summary' };

describe('ProjectDb', () => {
    let db: ProjectDb;
    let id: string;
    beforeEach(() => {
        db = new ProjectDb(':memory:');
        id = db.create(createDemoProject(new Date('2026-06-15'))).id;
    });

    it('stores and loads a project', () => {
        const { project, revision } = db.load(id);
        expect(revision).toBe(1);
        expect(diffProject(createDemoProject(new Date('2026-06-15')), project).filter(({ kind }) => kind !== 'meta')).toEqual([]);
        expect(db.list()).toMatchObject([{ id, revision: 1, bookings: project.ledger.length }]);
    });

    it('gives a project that is taken over twice its own id', () => {
        const { project } = db.load(id);
        const copy = db.create(project);
        expect(copy.id).not.toBe(id);
        expect(db.load(copy.id).project.id).toBe(copy.id);
    });

    it('reports changes since a revision, including deletions', () => {
        db.commit(id, [{ kind: 'ledger', id: 'a', value: deposit('a') }]);
        db.commit(id, [{ kind: 'ledger', id: 'demo-1', value: null }]);
        expect(db.changesSince(id, 1).map(({ id: key, value }) => [key, value === null])).toEqual([['demo-1', true], ['a', false]]);
        expect(db.changesSince(id, 2).map(({ id: key }) => key)).toEqual(['demo-1']);
    });

    it('keeps the revision when nothing changes', () => {
        const { project } = db.load(id);
        expect(db.commit(id, [{ kind: 'ledger', id: 'demo-1', value: project.ledger.find((entry) => entry.id === 'demo-1') }]).revision).toBe(1);
    });

    it('stores all changes of a commit or none', () => {
        expect(() => db.commit(id, [
            { kind: 'ledger', id: 'a', value: deposit('a') },
            { kind: 'ledger', id: 'b', value: { ...deposit('b'), amount: 'ten' } }
        ])).toThrow(InvalidChangeError);
        expect(db.revision(id)).toBe(1);
        expect(db.load(id).project.ledger.some((entry) => entry.id === 'a')).toBe(false);
    });

    it('refuses changes that would make the project unreadable', () => {
        expect(() => db.commit(id, [{ kind: 'meta', id: 'project', value: null }])).toThrow(InvalidChangeError);
        expect(() => db.commit(id, [{ kind: 'ledger', id: 'x', value: deposit('y') }])).toThrow(InvalidChangeError);
        expect(() => db.commit(id, [{ kind: 'setting', id: 'baseCurrency', value: 5 }])).toThrow(InvalidChangeError);
    });

    it('never stores broker credentials', () => {
        db.commit(id, [{ kind: 'setting', id: 'brokerConnections', value: [{ id: 'c', kind: 'ibkr-flex', token: 'secret' }] }]);
        expect(JSON.stringify(db.changesSince(id, 0))).not.toContain('secret');
    });

    it('undoes an agent change', () => {
        const before = db.load(id).project.ledger;
        const { logId } = db.commit(id, [{ kind: 'ledger', id: 'a', value: deposit('a') }, { kind: 'ledger', id: 'demo-1', value: null }], action);
        expect(db.agentLog(id)).toMatchObject([{ id: logId, agent: 'test', summary: 'summary', entities: 2, undoneAt: null }]);
        expect(db.undo(id, logId!)).toEqual({ status: 'undone', restored: 2, conflicts: [] });
        expect(db.load(id).project.ledger).toEqual(before);
        expect(db.undo(id, logId!).status).toBe('already_undone');
    });

    it('keeps what was changed after the agent', () => {
        const { logId } = db.commit(id, [{ kind: 'ledger', id: 'a', value: deposit('a') }, { kind: 'ledger', id: 'b', value: deposit('b') }], action);
        db.commit(id, [{ kind: 'ledger', id: 'a', value: deposit('a', 99) }]);
        expect(db.undo(id, logId!)).toEqual({ status: 'partly', restored: 1, conflicts: ['ledger a'] });
        expect(db.load(id).project.ledger.find((entry) => entry.id === 'a')?.amount).toBe(99);
    });

    it('undoes a new security although its prices were loaded since', () => {
        const isin = 'CH0038863350';
        const booking = { ...deposit('a'), kind: 'buy', isin, quantity: 1, amount: -10 };
        const { logId } = db.commit(id, [{ kind: 'security', id: isin, value: { isin, currency: 'CHF' } }, { kind: 'ledger', id: 'a', value: booking }], action);
        db.commit(id, [{ kind: 'security', id: isin, value: { isin, currency: 'CHF', symbol: 'NESN.SW' } }, { kind: 'prices', id: isin, value: { '2026-01-02': 80 } }]);
        expect(db.undo(id, logId!)).toMatchObject({ status: 'undone', conflicts: [] });
        expect(db.load(id).project.securities[isin]).toBeUndefined();
    });

    it('keeps a new security that other bookings need', () => {
        const isin = 'CH0038863350';
        const { logId } = db.commit(id, [{ kind: 'security', id: isin, value: { isin, currency: 'CHF' } }, { kind: 'ledger', id: 'a', value: { ...deposit('a'), isin } }], action);
        db.commit(id, [{ kind: 'security', id: isin, value: { isin, currency: 'CHF', symbol: 'NESN.SW' } }, { kind: 'ledger', id: 'b', value: { ...deposit('b'), isin } }]);
        expect(db.undo(id, logId!)).toEqual({ status: 'undone', restored: 1, conflicts: [] });
        expect(db.load(id).project.securities[isin]).toBeDefined();
    });

    it('puts back only the security fields the agent changed', () => {
        const isin = 'US0378331005';
        const before = db.load(id).project.securities[isin];
        const core = { ...before, priceHistory: undefined };
        const { logId } = db.commit(id, [{ kind: 'security', id: isin, value: { ...core, sector: 'Fruit' } }], action);
        db.commit(id, [{ kind: 'security', id: isin, value: { ...core, sector: 'Fruit', country: 'United States' } }]);
        expect(db.undo(id, logId!)).toEqual({ status: 'undone', restored: 1, conflicts: [] });
        expect(db.load(id).project.securities[isin]).toEqual({ ...before, country: 'United States' });
    });

    it('does not undo a change of another project', () => {
        const other = db.create(createDemoProject()).id;
        const { logId } = db.commit(id, [{ kind: 'ledger', id: 'a', value: deposit('a') }], action);
        expect(db.undo(other, logId!).status).toBe('not_found');
    });

    it('hides a deleted project', () => {
        db.remove(id);
        expect(db.list()).toEqual([]);
        expect(() => db.load(id)).toThrow(ProjectNotFoundError);
    });
});
