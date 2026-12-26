import { describe, expect, it } from 'vitest';
import { createDemoProject } from '@/lib/demoProject';
import { addTransactions, removeTransaction } from '@/lib/domain/ledger/store';
import type { ProjectData } from '@/types/domain';
import { applyChanges, diffProject, projectFromEntities, withoutBrokerSecrets } from '../entities';

const demo = (): ProjectData => {
    const project = createDemoProject(new Date('2026-06-15'));
    project.securities.US0378331005.priceHistory = { '2026-06-12': 200 };
    project.fxData = { baseCurrency: 'EUR', lastUpdated: '2026-06-12', rates: { USD: { '2026-06-12': 1.1 } } };
    return project;
};
const comparable = (project: ProjectData) => ({
    ...project,
    modified: '',
    securities: Object.fromEntries(Object.entries(project.securities).map(([isin, security]) => [isin, { priceHistory: {}, ...security }]))
});

describe('project entities', () => {
    it('rebuilds a project from its entities', () => {
        const project = demo();
        expect(comparable(projectFromEntities(diffProject(null, project), ''))).toEqual(comparable(project));
    });

    it('finds only what changed', () => {
        const before = demo();
        const added = addTransactions(before, [{ id: 'new', date: '2023-01-01', type: 'Deposit', amount: 5, currency: 'EUR', broker: 'Manual' }]);
        const after: ProjectData = {
            ...removeTransaction(added, 'demo-1'),
            settings: { ...before.settings, baseCurrency: 'CHF' },
            securities: { ...before.securities, US0378331005: { ...before.securities.US0378331005, priceHistory: { '2026-06-12': 201 } } }
        };
        const changes = diffProject(before, after);
        expect(changes.map(({ kind, id, value }) => `${kind} ${id} ${value === null ? 'deleted' : 'set'}`).sort()).toEqual([
            'ledger demo-1 deleted', 'ledger new set', 'prices US0378331005 set', 'setting baseCurrency set'
        ]);
        expect(comparable(applyChanges(before, changes))).toEqual(comparable(after));
    });

    it('ignores copies with the same content and the modified date', () => {
        const project = demo();
        expect(diffProject(project, { ...structuredClone(project), modified: 'later' })).toEqual([]);
    });

    it('removes a security with its prices and a setting that was cleared', () => {
        const before = demo();
        const securities = { ...before.securities };
        delete securities.US0378331005;
        const after = { ...before, securities, settings: { ...before.settings, wealthGoal: undefined } };
        const result = applyChanges(before, diffProject(before, after));
        expect(result.securities.US0378331005).toBeUndefined();
        expect('wealthGoal' in result.settings).toBe(false);
    });

    it('drops broker credentials', () => {
        const project = demo();
        project.settings.brokerConnections = [{ id: 'c', kind: 'trading212', label: 'T212', portfolioId: 'p', createdAt: '', apiKey: 'k', apiSecret: 's' }];
        expect(withoutBrokerSecrets(project).settings.brokerConnections).toEqual([{ id: 'c', kind: 'trading212', label: 'T212', portfolioId: 'p', createdAt: '' }]);
    });
});
