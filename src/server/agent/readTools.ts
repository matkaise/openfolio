import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { setApiBase } from '@/lib/apiBase';
import { calculateClosedPositions } from '@/lib/closedPositions';
import { selectCalculationTransactions } from '@/lib/portfolioSelectors';
import { FILE_IMPORTERS } from '@/lib/importers/fileImporters';
import { resolveTicker, searchCompanyMatches } from '@/lib/tickerSearch';
import type { LedgerEntry } from '@/types/domain';
import { ToolError, type AgentContext } from './context';
import { allocation, dividends, history, holdingsReport, overview, RANGES, riskMetrics } from './report';
import { answer, isoDate, KINDS, projectId } from './shared';

const portfolios = z.array(z.string()).optional().describe('Depots by id or exact name. Omit for all.');
const range = z.enum(RANGES).describe('1J/3J/5J = 1/3/5 years, YTD = since January 1, MAX = since the first booking');

/** A booking without the raw source row (large, and it repeats what the fields say). */
const publicEntry = (entry: LedgerEntry) => {
    const { raw, externalId, ...rest } = entry;
    void raw;
    void externalId;
    return rest;
};

export const registerReadTools = (server: McpServer, context: AgentContext) => {
    const read = <S extends z.ZodRawShape>(name: string, title: string, description: string, inputSchema: S, run: (args: z.infer<z.ZodObject<S>>) => unknown) => {
        server.registerTool(name, { title, description, inputSchema: z.object(inputSchema).strict(), annotations: { readOnlyHint: true, openWorldHint: false } }, answer(run));
    };

    read('list_projects', 'List projects', 'Projects in the database. With a single project, projectId can be omitted everywhere.', {}, () => ({ projects: context.db.list() }));

    read('get_overview', 'Portfolio overview',
        'Total value, cash, cost basis, realized and unrealized gain, returns per period (TWR and MWR), dividends this year, depots and data quality. Start here. Mention dataQuality problems and the date of the latest prices when they affect an answer.',
        { projectId, portfolios }, (args) => {
            const project = context.load(args.projectId);
            return overview(project, context.portfolioIds(project, args.portfolios));
        });

    read('list_holdings', 'Open positions', 'Open positions with quantity, price, value, weight and gain. value and gain are in baseCurrency, prices in the currency of the position.',
        { projectId, portfolios }, (args) => {
            const project = context.load(args.projectId);
            return holdingsReport(project, context.portfolioIds(project, args.portfolios));
        });

    read('list_closed_positions', 'Closed positions', 'Fully sold positions with their realized result in the base currency.', { projectId, portfolios }, (args) => {
        const project = context.load(args.projectId);
        const transactions = selectCalculationTransactions(project, context.portfolioIds(project, args.portfolios));
        return { baseCurrency: project.settings.baseCurrency, positions: calculateClosedPositions(project, transactions) };
    });

    read('get_allocation', 'Allocation', 'Distribution of the value by asset class, sector, industry, country, currency or depot. Cash is included for assetClass and portfolio only.',
        { projectId, portfolios, by: z.enum(['assetClass', 'sector', 'industry', 'country', 'currency', 'portfolio']) }, (args) => {
            const project = context.load(args.projectId);
            return allocation(project, context.portfolioIds(project, args.portfolios), args.by);
        });

    read('get_history', 'Value history', 'Portfolio value, invested capital and time-weighted return over time.',
        { projectId, portfolios, range: range.default('1J'), interval: z.enum(['day', 'week', 'month']).default('month') }, (args) => {
            const project = context.load(args.projectId);
            return history(project, context.portfolioIds(project, args.portfolios), args.range, args.interval);
        });

    read('get_risk_metrics', 'Risk and return', 'Volatility, Sharpe ratio, maximum drawdown, yearly and monthly returns (time-weighted, dividends included).',
        { projectId, portfolios, riskFreeRatePercent: z.number().min(0).max(20).default(2) }, (args) => {
            const project = context.load(args.projectId);
            return riskMetrics(project, context.portfolioIds(project, args.portfolios), args.riskFreeRatePercent);
        });

    read('get_dividends', 'Dividends', 'Dividends received per year, month and security, withholding tax, announced payments and the projected yearly amount. Received amounts come from the bookings.',
        { projectId, portfolios, year: z.number().int().min(1970).max(2100).optional().describe('Omit for all years') }, (args) => {
            const project = context.load(args.projectId);
            return dividends(project, context.portfolioIds(project, args.portfolios), args.year);
        });

    read('search_transactions', 'Search bookings',
        'Bookings of the ledger, newest first. amount > 0 is money in, < 0 money out, in the currency of the booking. internal = moved within the broker, neither income nor deposit. For totals use the report tools instead of adding up pages.',
        {
            projectId,
            portfolios,
            text: z.string().optional().describe('Matches name, ISIN, ticker, description and source'),
            isin: z.string().optional(),
            kinds: z.array(z.enum(KINDS)).optional(),
            from: isoDate.optional(),
            to: isoDate.optional(),
            limit: z.number().int().min(1).max(500).default(100),
            offset: z.number().int().min(0).default(0)
        }, (args) => {
            const project = context.load(args.projectId);
            const ids = context.portfolioIds(project, args.portfolios);
            const text = args.text?.toLowerCase();
            const matches = project.ledger.filter((entry) => (
                (ids.length === 0 || ids.includes(entry.portfolioId ?? ''))
                && (!args.isin || entry.isin === args.isin)
                && (!args.kinds || args.kinds.includes(entry.kind))
                && (!args.from || entry.date >= args.from)
                && (!args.to || entry.date <= args.to)
                && (!text || [entry.name, entry.isin, entry.description, entry.source, project.securities[entry.isin ?? '']?.name, project.securities[entry.isin ?? '']?.symbol]
                    .some((value) => value?.toLowerCase().includes(text)))
            )).reverse();
            return { total: matches.length, offset: args.offset, transactions: matches.slice(args.offset, args.offset + args.limit).map(publicEntry) };
        });

    read('list_accounts', 'Depots and cash accounts', 'Depots with their number of bookings, and cash accounts with the latest reported balance.', { projectId }, (args) => {
        const project = context.load(args.projectId);
        return {
            portfolios: project.portfolios.map((portfolio) => ({ ...portfolio, bookings: project.ledger.filter((entry) => entry.portfolioId === portfolio.id).length })),
            cashAccounts: (project.cashAccounts ?? []).map(({ balanceHistory, ...account }) => {
                const date = Object.keys(balanceHistory ?? {}).sort().at(-1) ?? null;
                return { ...account, balance: date ? balanceHistory![date] : null, balanceDate: date };
            }),
            settings: { ...project.settings, brokerConnections: undefined }
        };
    });

    read('get_security', 'Security details', 'Master data, market data mapping, key figures, dividends and prices of one security.',
        { projectId, isin: z.string(), pricesFrom: isoDate.optional().describe('Also return daily prices from this date (at most 400 days)') }, (args) => {
            const security = context.load(args.projectId).securities[args.isin];
            if (!security) throw new ToolError(`No security "${args.isin}" in this project.`);
            const { priceHistory, ...rest } = security;
            const prices = Object.entries(priceHistory ?? {}).sort(([a], [b]) => a.localeCompare(b));
            return {
                ...rest,
                latestPrice: prices.at(-1) ? { date: prices.at(-1)![0], price: prices.at(-1)![1] } : null,
                ...(args.pricesFrom ? { prices: Object.fromEntries(prices.filter(([date]) => date >= args.pricesFrom!).slice(-400)) } : {})
            };
        });

    read('search_ticker', 'Search a ticker', 'Finds ticker symbols at the market data source by company name, ISIN or symbol, for save_security.', { query: z.string().min(1) }, async ({ query }) => {
        setApiBase(`http://127.0.0.1:${process.env.PORT || 3000}`);
        const [resolved, matches] = await Promise.all([resolveTicker(query), searchCompanyMatches(query)]);
        return { bestMatch: resolved?.status === 'resolved' ? resolved : null, matches };
    });

    read('list_import_formats', 'Supported broker files', 'Broker exports that import_file recognises. The format is detected from the content.', {}, () => ({
        formats: FILE_IMPORTERS.map(({ id, broker, formats, multiple }) => ({ id, broker, formats, severalFiles: Boolean(multiple) }))
    }));

    read('list_changes', 'Changes by agents', 'What agents changed, newest first. id is the changeId for undo_change.', { projectId, limit: z.number().int().min(1).max(200).default(30) }, (args) => ({
        changes: context.db.agentLog(context.projectId(args.projectId), args.limit)
    }));
};
