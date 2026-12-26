import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/mcp/route';
import { createEmptyProject, type ProjectData } from '@/types/domain';
import * as fidelity from '@/lib/importers/__tests__/pdf/fidelityDocuments';
import { pdfFromLines } from '@/lib/pdf/__tests__/syntheticPdf';
import { createAgentServer } from '../agent/server';
import { ProjectDb } from '../projectDb';

const refreshInBackground = vi.hoisted(() => vi.fn());
vi.mock('../marketRefresh', () => ({ refreshInBackground, refreshMarketData: vi.fn(async () => ({ updatedSecurities: 1, failed: [], fxUpdated: false })) }));

const ISIN = 'US0378331005';
const base = (): ProjectData => ({
    ...createEmptyProject('Test'),
    portfolios: [{ id: 'p1', name: 'Depot A' }, { id: 'p2', name: 'Depot B' }],
    fxData: { baseCurrency: 'EUR', lastUpdated: '2026-01-02', rates: { USD: { '2020-01-01': 2 } } }
});

describe('agent tools', () => {
    let db: ProjectDb;
    let id: string;
    let client: Client;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- answers are asserted field by field
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
        const result = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
        return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    };
    const project = () => db.load(id).project;
    const buy = { portfolio: 'Depot A', date: '2025-01-10', type: 'Buy', isin: ISIN, name: 'Apple', quantity: 10, price: 100, currency: 'USD', fee: 2 };

    beforeEach(async () => {
        refreshInBackground.mockClear();
        db = new ProjectDb(':memory:');
        id = db.create(base()).id;
        client = new Client({ name: 'test', version: '1' });
        const [near, far] = InMemoryTransport.createLinkedPair();
        await Promise.all([createAgentServer(db, 'test').connect(far), client.connect(near)]);
    });

    it('marks reading and deleting tools', async () => {
        const { tools } = await client.listTools();
        const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
        expect(hints.get_overview?.readOnlyHint).toBe(true);
        expect(hints.add_transactions).toMatchObject({ readOnlyHint: false, destructiveHint: false });
        expect(hints.delete_portfolio?.destructiveHint).toBe(true);
        expect(tools.every((tool) => tool.description)).toBe(true);
    });

    it('books with the right signs and loads prices for new securities', async () => {
        const { ids } = await call('add_transactions', { transactions: [
            buy,
            { ...buy, date: '2025-02-10', type: 'Sell', quantity: 4, price: 150, fee: undefined },
            { portfolio: 'p1', date: '2025-03-01', type: 'Dividend', isin: ISIN, amount: 5, currency: 'USD' },
            { portfolio: 'p1', date: '2025-03-02', type: 'Dividend', isin: ISIN, amount: 1, currency: 'USD', reversal: true },
            { portfolio: 'p1', date: '2025-03-03', type: 'Withdrawal', amount: 50, currency: 'EUR' }
        ] });
        expect(ids).toHaveLength(5);
        expect(project().ledger.map(({ kind, quantity, amount, fee }) => [kind, quantity, amount, fee])).toEqual([
            ['buy', 10, -1000, -2], ['sell', -4, 600, undefined], ['dividend', undefined, 5, undefined], ['dividend', undefined, -1, undefined], ['withdrawal', undefined, -50, undefined]
        ]);
        expect(project().securities[ISIN]).toMatchObject({ name: 'Apple', currency: 'USD' });
        expect(refreshInBackground).toHaveBeenCalledOnce();
    });

    it('reports holdings, allocation, dividends and overview in the base currency', async () => {
        await call('add_transactions', { transactions: [{ ...buy, fee: 0 }, { portfolio: 'p1', date: '2025-03-01', type: 'Dividend', isin: ISIN, amount: 5, currency: 'USD' }] });
        await call('save_security', { isin: ISIN, ignoreMarketData: true, sector: 'Technology', prices: { '2025-06-01': 200 } });
        const { holdings } = await call('list_holdings');
        expect(holdings).toMatchObject([{ isin: ISIN, quantity: 10, price: 200, value: 1000, gain: 500, gainPercent: 100, weightPercent: 100, sector: 'Technology', priceDate: '2025-06-01' }]);
        const overview = await call('get_overview');
        expect(overview).toMatchObject({ baseCurrency: 'EUR', holdingsValue: 1000, costBasis: 500, unrealizedGain: 500, positions: 1 });
        expect(overview.dataQuality.currenciesWithoutRate).toEqual([]);
        expect((await call('get_allocation', { by: 'sector' })).groups).toEqual([{ name: 'Technology', value: 1000, percent: 100 }]);
        expect(await call('get_dividends', { year: 2025 })).toMatchObject({ received: 2.5, byMonth: { '2025-03': 2.5 } });
        expect((await call('get_history', { range: 'MAX' })).points.length).toBeGreaterThan(5);
        expect(await call('get_risk_metrics')).toHaveProperty('yearlyReturnsPercent.2025');
        expect((await call('get_overview', { portfolios: ['Depot B'] })).positions).toBe(0);
    });

    it('refuses a booking that exists already, and books nothing of the call', async () => {
        await call('add_transactions', { transactions: [buy] });
        const again = await call('add_transactions', { transactions: [{ ...buy, date: '2025-05-05' }, buy] });
        expect(again.error).toContain('Already booked');
        expect(project().ledger).toHaveLength(1);
        await call('add_transactions', { transactions: [buy], allowDuplicates: true });
        expect(project().ledger).toHaveLength(2);
    });

    it('explains invalid input', async () => {
        expect((await call('add_transactions', { transactions: [{ ...buy, portfolio: 'Nope' }] })).error).toContain('Depot A (p1)');
        expect((await call('add_transactions', { transactions: [{ ...buy, isin: undefined }] })).error).toContain('isin');
        expect((await call('add_transactions', { transactions: [{ ...buy, date: '2025-02-31' }] })).error).toContain('calendar date');
        expect((await call('get_overview', { projectId: 'nope' })).error).toContain('list_projects');
    });

    it('changes only the given fields of a booking', async () => {
        const { ids: [booking] } = await call('add_transactions', { transactions: [buy] });
        await call('update_transaction', { id: booking, quantity: 5 });
        expect(project().ledger[0]).toMatchObject({ quantity: 5, amount: -500, fee: -2, isin: ISIN, date: '2025-01-10' });
        await call('update_transaction', { id: booking, date: '2025-01-11', fee: 0 });
        expect(project().ledger[0]).toMatchObject({ quantity: 5, amount: -500, date: '2025-01-11' });
        expect(project().ledger[0].fee).toBeUndefined();
    });

    it('keeps the direction of a cancelled dividend', async () => {
        const { ids: [booking] } = await call('add_transactions', { transactions: [{ portfolio: 'p1', date: '2025-03-02', type: 'Dividend', isin: ISIN, amount: 1, currency: 'USD', reversal: true }] });
        await call('update_transaction', { id: booking, amount: 3 });
        expect(project().ledger[0].amount).toBe(-3);
    });

    it('moves a reported cash balance with cash bookings, and back', async () => {
        await call('set_cash_balance', { portfolio: 'p1', currency: 'EUR', date: '2025-01-01', balance: 100 });
        const { ids } = await call('add_transactions', { transactions: [{ portfolio: 'p1', date: '2025-01-05', type: 'Deposit', amount: 50, currency: 'EUR' }] });
        expect((await call('list_accounts')).cashAccounts).toMatchObject([{ balance: 150, balanceDate: '2025-01-05' }]);
        await call('delete_transactions', { ids });
        expect((await call('list_accounts')).cashAccounts).toMatchObject([{ balance: 100 }]);
    });

    it('logs every change and undoes it', async () => {
        const { changeId } = await call('add_transactions', { transactions: [buy] });
        const { changeId: deletion, deletedBookings } = await call('delete_portfolio', { portfolio: 'Depot A' });
        expect(deletedBookings).toBe(1);
        expect((await call('list_changes')).changes.map((entry: { id: number; agent: string }) => [entry.id, entry.agent])).toEqual([[deletion, 'test'], [changeId, 'test']]);
        expect(await call('undo_change', { changeId: deletion })).toMatchObject({ status: 'undone' });
        expect(project().ledger).toHaveLength(1);
        expect(project().portfolios.map((item) => item.id).sort()).toEqual(['p1', 'p2']);
    });

    it('imports a broker file once', async () => {
        const text = 'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total,Currency (Total),ID\n'
            + `Market buy,2025-01-10 10:00:00,${ISIN},AAPL,Apple,2,100,USD,1,200,USD,EOF1\n`;
        const args = { portfolio: 'Depot B', files: [{ name: 'export.csv', text }] };
        expect(await call('import_file', { ...args, dryRun: true })).toMatchObject({ dryRun: true, addedTransactions: 1 });
        expect(project().ledger).toHaveLength(0);
        expect(await call('import_file', args)).toMatchObject({ broker: 'Trading 212', addedTransactions: 1 });
        expect(await call('import_file', args)).toMatchObject({ addedTransactions: 0, duplicateTransactions: 1, changeId: null });
        expect((await call('import_file', { ...args, files: [{ name: 'x.csv', text: 'hello' }] })).error).toContain('unknownFormat');
    });

    it('imports a PDF', async () => {
        const base64 = Buffer.from(pdfFromLines(fidelity.fidelityConfirmation())).toString('base64');
        expect(await call('import_file', { portfolio: 'Depot B', files: [{ name: 'trades.pdf', base64 }] })).toMatchObject({ addedTransactions: 4 });
    });

    it('assigns a ticker and drops the prices of the old one', async () => {
        await call('add_transactions', { transactions: [buy] });
        await call('save_security', { isin: ISIN, prices: { '2025-06-01': 200 } });
        await call('save_security', { isin: ISIN, symbol: 'aapl' });
        expect(project().securities[ISIN]).toMatchObject({ symbol: 'AAPL', symbolStatus: 'resolved', priceHistory: {} });
    });

    it('changes settings and keeps the currency of the wealth goal', async () => {
        await call('update_settings', { baseCurrency: 'CHF', projectName: 'Neu' });
        expect(project()).toMatchObject({ name: 'Neu', settings: { baseCurrency: 'CHF', wealthGoalCurrency: 'EUR' } });
        expect(db.list()[0].name).toBe('Neu');
    });

    it('asks for the project when there are several', async () => {
        const { projectId } = await call('create_project', { name: 'Second' });
        expect((await call('get_overview')).error).toContain('projectId');
        expect(await call('get_overview', { projectId })).toMatchObject({ positions: 0, totalValue: 0 });
    });
});

describe('/mcp', () => {
    const TOKEN = 'x'.repeat(40);
    beforeEach(() => {
        vi.stubEnv('OPENFOLIO_DB', ':memory:');
        vi.stubEnv('OPENFOLIO_AGENT_TOKEN', TOKEN);
    });
    afterEach(() => {
        delete (globalThis as { __openfolioDb?: ProjectDb }).__openfolioDb;
        vi.unstubAllEnvs();
    });
    const post = (authorization?: string) => POST(new Request('http://web:3000/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(authorization ? { Authorization: authorization } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    }));

    it('needs the agent token', async () => {
        expect((await post()).status).toBe(401);
        expect((await post('Bearer wrong')).status).toBe(401);
        const res = await post(`Bearer ${TOKEN}`);
        expect(res.status).toBe(200);
        expect((await res.json()).result.tools.length).toBeGreaterThan(20);
    });

    it('stays off without a token or database', async () => {
        vi.stubEnv('OPENFOLIO_AGENT_TOKEN', '');
        expect((await post('Bearer ')).status).toBe(404);
        vi.stubEnv('OPENFOLIO_AGENT_TOKEN', TOKEN);
        vi.stubEnv('OPENFOLIO_DB', '');
        expect((await post(`Bearer ${TOKEN}`)).status).toBe(404);
    });
});
