import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getTransactions } from '@/lib/domain/ledger/store';
import { entryFromTransaction, entryToTransaction } from '@/lib/domain/ledger/ledger';
import { FileImportError, type ImportFile } from '@/lib/importers/fileImport';
import { readImportFiles } from '@/lib/importers/fileImporters';
import { applyImportBatch } from '@/lib/importers/importBatch';
import { readImportFile } from '@/lib/importers/readImportFile';
import { securityNeedsSync } from '@/lib/marketDataService';
import { assignTicker, bookTransaction, deletePortfolio, ignoreMarketData, replaceTransaction, unbookTransaction } from '@/lib/projectEdits';
import { createEmptyProject, type LedgerEntry, type ProjectData, type Security, type Transaction } from '@/types/domain';
import { refreshInBackground, refreshMarketData } from '../marketRefresh';
import { loadServerPdfjs } from '../serverPdfjs';
import { ToolError, type AgentContext } from './context';
import { answer, currency, isoDate, projectId } from './shared';

const UNDO = 'Every change is logged; undo_change with the returned changeId takes it back.';
const REFRESH_WAIT_MS = 40_000; // the portal gives up after 55 s

const TYPES = ['Buy', 'SavingsPlanBuy', 'Sell', 'Dividend', 'Interest', 'Deposit', 'Withdrawal', 'Tax', 'Fee'] as const;
type InputType = (typeof TYPES)[number];
const MONEY_OUT: InputType[] = ['Buy', 'SavingsPlanBuy', 'Withdrawal', 'Tax', 'Fee'];
const isTrade = (type: InputType) => type === 'Buy' || type === 'SavingsPlanBuy' || type === 'Sell';

const positive = z.number().finite().positive();
const portfolio = z.string().describe('Depot by id or exact name');
const bookingFields = {
    portfolio,
    date: isoDate,
    type: z.enum(TYPES),
    isin: z.string().trim().min(1).optional().describe('ISIN; the ticker if there is none. Required for trades, useful for dividends and withholding tax'),
    name: z.string().optional(),
    quantity: positive.optional().describe('Units, always positive. Required for trades'),
    price: positive.optional().describe('Price per unit. For trades give price or amount'),
    amount: positive.optional().describe('Total without fees, always positive; the type decides the direction'),
    currency,
    fee: z.number().finite().min(0).optional().describe('Trade fees as a positive cost'),
    feeCurrency: currency.optional().describe('Defaults to currency'),
    reversal: z.boolean().optional().describe('Reverses the direction of a dividend, interest, tax or fee (cancellation, refund)')
};
const bookingSchema = z.object(bookingFields).strict();
type Booking = z.infer<typeof bookingSchema>;

const toTransaction = (booking: Booking, id: string, portfolioId: string): Transaction => {
    const trade = isTrade(booking.type);
    if (trade && (!booking.isin || !booking.quantity || (!booking.price && !booking.amount))) throw new ToolError(`${booking.type} on ${booking.date}: isin, quantity and price or amount are required.`);
    if (!trade && !booking.amount) throw new ToolError(`${booking.type} on ${booking.date}: amount is required.`);
    if (booking.reversal && !['Dividend', 'Interest', 'Tax', 'Fee'].includes(booking.type)) throw new ToolError('reversal is only possible for Dividend, Interest, Tax and Fee.');
    const size = booking.amount ?? Math.round(booking.quantity! * booking.price! * 100) / 100;
    const sign = (MONEY_OUT.includes(booking.type) ? -1 : 1) * (booking.reversal ? -1 : 1);
    return {
        id,
        date: booking.date,
        type: booking.type === 'SavingsPlanBuy' ? 'Sparplan_Buy' : booking.type,
        ...(booking.isin ? { isin: booking.isin.toUpperCase() } : {}),
        ...(booking.name ? { name: booking.name } : {}),
        ...(trade ? { shares: booking.type === 'Sell' ? -booking.quantity! : booking.quantity } : {}),
        amount: sign * size,
        currency: booking.currency,
        ...(booking.fee ? { fee: -booking.fee } : {}),
        ...(booking.feeCurrency ? { feeCurrency: booking.feeCurrency } : {}),
        broker: 'Manual',
        portfolioId,
        originalData: { manualEntry: true, ...(booking.price ? { pricePerShare: booking.price } : {}) }
    };
};

/** Cash bookings without a security move a reported balance, like the manual entry in the app. */
const asCashEntry = (project: ProjectData, tx: Transaction): Transaction => {
    const reported = (project.cashAccounts ?? []).some((account) => (
        account.portfolioId === tx.portfolioId && account.currency === tx.currency && Object.keys(account.balanceHistory ?? {}).length > 0
    ));
    if (tx.isin || !reported) return tx;
    return { ...tx, originalData: { manualEntry: true, manualCashEntry: true } };
};

const withSecurityFor = (project: ProjectData, tx: Transaction): ProjectData => {
    if (!tx.isin || !tx.shares || project.securities[tx.isin]) return project;
    // Like an import: the ticker is resolved by the next market refresh
    const security: Security = { isin: tx.isin, symbol: tx.isin, name: tx.name || tx.isin, currency: tx.currency, quoteType: 'Stock', priceHistory: {} };
    return { ...project, securities: { ...project.securities, [tx.isin]: security } };
};

const sameBooking = (a: LedgerEntry, b: LedgerEntry) => (
    a.portfolioId === b.portfolioId && a.date === b.date && a.kind === b.kind && (a.isin ?? '') === (b.isin ?? '')
    && (a.quantity ?? 0) === (b.quantity ?? 0) && Math.abs(a.amount - b.amount) < 0.005 && a.currency === b.currency
);

const describe = (entry: Pick<LedgerEntry, 'date' | 'kind' | 'name' | 'isin' | 'amount' | 'currency'>) => (
    `${entry.date} ${entry.kind} ${entry.name || entry.isin || ''} ${entry.amount.toFixed(2)} ${entry.currency}`.replace(/\s+/g, ' ')
);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export const registerWriteTools = (server: McpServer, context: AgentContext) => {
    const write = <S extends z.ZodRawShape>(
        name: string, title: string, description: string, inputSchema: S,
        run: (args: z.infer<z.ZodObject<S>>) => unknown,
        hints: { destructive?: boolean; idempotent?: boolean } = {}
    ) => {
        server.registerTool(name, {
            title,
            description,
            inputSchema: z.object(inputSchema).strict(),
            annotations: { readOnlyHint: false, destructiveHint: hints.destructive ?? false, idempotentHint: hints.idempotent ?? false, openWorldHint: false }
        }, answer(run));
    };
    const onePortfolio = (project: ProjectData, wanted: string) => context.portfolioIds(project, [wanted])[0];
    const refreshNew = (id: string | undefined) => {
        const now = new Date();
        const project = context.load(id);
        if (Object.values(project.securities).some((security) => !security.lastSync && securityNeedsSync(security, now))) refreshInBackground(context.db, project.id);
    };

    write('create_project', 'Create a project', 'Creates an empty project. Only when the user wants a separate one.', { name: z.string().trim().min(1).max(100), baseCurrency: currency.default('EUR') }, (args) => {
        const project = createEmptyProject(args.name);
        project.settings = { ...project.settings, baseCurrency: args.baseCurrency, wealthGoalCurrency: args.baseCurrency };
        return { projectId: context.db.create(project).id };
    });

    write('add_transactions', 'Add bookings',
        `Adds bookings to a depot, all or none. A booking that looks identical to an existing one is refused unless allowDuplicates is set. Fetches prices for new securities in the background. For broker exports use import_file. ${UNDO}`,
        { projectId, transactions: z.array(bookingSchema).min(1).max(500), allowDuplicates: z.boolean().default(false) }, (args) => {
            const result = context.mutate(args.projectId, 'add_transactions', (project) => {
                const known = project.ledger;
                const added: LedgerEntry[] = [];
                let next = project;
                args.transactions.forEach((booking) => {
                    const tx = asCashEntry(next, toTransaction(booking, crypto.randomUUID(), onePortfolio(project, booking.portfolio)));
                    const entry = entryFromTransaction(tx);
                    const twin = args.allowDuplicates ? undefined : known.find((other) => sameBooking(other, entry));
                    if (twin) throw new ToolError(`Already booked as ${twin.id}: ${describe(twin)}. Nothing was added. Set allowDuplicates if it really happened twice.`);
                    next = bookTransaction(withSecurityFor(next, tx), tx);
                    added.push(entry);
                });
                return {
                    project: next,
                    summary: added.length === 1 ? `Added ${describe(added[0])}` : `Added ${plural(added.length, 'booking')}`,
                    result: { ids: added.map((entry) => entry.id) }
                };
            });
            refreshNew(args.projectId);
            return result;
        });

    write('update_transaction', 'Change a booking',
        `Changes a booking; omitted fields stay. Internal moves and corporate actions cannot be edited. ${UNDO}`,
        { projectId, id: z.string(), ...bookingSchema.partial().shape }, ({ projectId: project_, id, ...patch }) => {
            const result = context.mutate(project_, 'update_transaction', (project) => {
                const existing = getTransactions(project).find((tx) => tx.id === id);
                if (!existing) throw new ToolError(`No editable booking "${id}". Use search_transactions.`);
                if (existing.type === 'Split') throw new ToolError('Splits cannot be edited.');
                const type = patch.type ?? (existing.type === 'Sparplan_Buy' ? 'SavingsPlanBuy' : existing.type);
                const quantity = patch.quantity ?? Math.abs(existing.shares ?? 0);
                const sizeGiven = patch.amount !== undefined || patch.price !== undefined || patch.quantity !== undefined;
                const oldPrice = existing.shares ? Math.abs(existing.amount / existing.shares) : undefined;
                const naturalSign = MONEY_OUT.includes(type) ? -1 : 1;
                const merged = toTransaction({
                    portfolio: '',
                    date: patch.date ?? existing.date.slice(0, 10),
                    type,
                    isin: patch.isin ?? existing.isin,
                    name: patch.name ?? existing.name,
                    quantity: quantity || undefined,
                    ...(isTrade(type) && sizeGiven && patch.amount === undefined
                        ? { price: patch.price ?? oldPrice }
                        : { amount: patch.amount ?? (Math.abs(existing.amount) || undefined), price: patch.price }),
                    currency: patch.currency ?? existing.currency,
                    fee: patch.fee ?? (existing.fee ? Math.abs(existing.fee) : undefined),
                    feeCurrency: patch.feeCurrency ?? existing.feeCurrency,
                    reversal: patch.reversal ?? (!patch.type && !isTrade(type) && Math.sign(existing.amount) === -naturalSign ? true : undefined)
                }, id, patch.portfolio ? onePortfolio(project, patch.portfolio) : existing.portfolioId ?? '');
                const updated: Transaction = {
                    ...existing,
                    ...merged,
                    // What identifies the booking at its source stays, so a repeated import recognises it
                    broker: existing.broker,
                    originalData: existing.originalData,
                    ...(patch.fee === 0 ? { fee: undefined } : {}),
                    ...(isTrade(type) ? {} : { shares: undefined })
                };
                const next = replaceTransaction(withSecurityFor(project, updated), updated);
                return { project: next, summary: `Changed ${describe(entryFromTransaction(updated))}`, result: { id } };
            });
            refreshNew(project_);
            return result;
        }, { idempotent: true });

    write('delete_transactions', 'Delete bookings', `Deletes bookings by id, all or none. ${UNDO}`, { projectId, ids: z.array(z.string()).min(1).max(500) }, (args) => (
        context.mutate(args.projectId, 'delete_transactions', (project) => {
            const ids = new Set(args.ids);
            const entries = project.ledger.filter((entry) => ids.has(entry.id));
            if (entries.length !== ids.size) throw new ToolError(`Unknown ids: ${args.ids.filter((id) => !entries.some((entry) => entry.id === id)).join(', ')}. Nothing was deleted.`);
            const next = entries.reduce((current, entry) => {
                const tx = entryToTransaction(entry);
                return tx ? unbookTransaction(current, tx) : { ...current, ledger: current.ledger.filter((other) => other.id !== entry.id) };
            }, project);
            return { project: next, summary: entries.length === 1 ? `Deleted ${describe(entries[0])}` : `Deleted ${plural(entries.length, 'booking')}`, result: { deleted: entries.length } };
        })
    ), { destructive: true });

    write('import_file', 'Import a broker export',
        `Imports files exported from a broker (see list_import_formats). The broker is recognised by content; bookings already present are skipped, so importing the same file twice is safe. dryRun shows what would be added. Report "unsupported" rows to the user: they affect cash or positions but are not booked. ${UNDO}`,
        {
            projectId,
            portfolio: portfolio.optional(),
            newPortfolio: z.string().trim().min(1).max(100).optional().describe('Name of a depot to create instead of using an existing one'),
            files: z.array(z.object({
                name: z.string().min(1),
                text: z.string().optional().describe('Content of a CSV or XML file'),
                base64: z.string().optional().describe('Content of a PDF, or of a text file whose encoding must be kept')
            }).strict()).min(1).max(50),
            dryRun: z.boolean().default(false)
        }, async (args) => {
            if (Boolean(args.portfolio) === Boolean(args.newPortfolio)) throw new ToolError('Pass either portfolio or newPortfolio.');
            let parsed;
            try {
                const files = await Promise.all(args.files.map(async ({ name, text, base64 }): Promise<ImportFile> => {
                    if ((text === undefined) === (base64 === undefined)) throw new ToolError(`${name}: pass either text or base64.`);
                    if (text !== undefined) return { name, kind: 'text', text };
                    return readImportFile(new File([Buffer.from(base64!, 'base64')], name), loadServerPdfjs);
                }));
                parsed = readImportFiles(files);
            } catch (error) {
                if (error instanceof FileImportError) throw new ToolError(`Cannot import (${error.message}). Nothing was changed.`);
                throw error;
            }
            const { importer, result: { batch, report } } = parsed;
            const targetOf = (project: ProjectData) => {
                if (args.newPortfolio) {
                    if (project.portfolios.some((item) => item.name.toLowerCase() === args.newPortfolio!.toLowerCase())) throw new ToolError(`A depot "${args.newPortfolio}" exists already; pass it as portfolio.`);
                    return { id: crypto.randomUUID(), name: args.newPortfolio, isNew: true };
                }
                const id = onePortfolio(project, args.portfolio!);
                return { id, name: project.portfolios.find((item) => item.id === id)!.name, isNew: false };
            };
            const notes = { ignored: report.ignored.length, unsupported: report.unsupported.slice(0, 50), unsupportedCount: report.unsupported.length };
            const info = { broker: importer.broker, variant: report.variant, period: report.period, rows: report.rows, ...notes };
            if (args.dryRun) {
                const project = context.load(args.projectId);
                return { dryRun: true, ...info, ...applyImportBatch(project, batch, targetOf(project)).summary };
            }
            const result = context.mutate(args.projectId, 'import_file', (project) => {
                const target = targetOf(project);
                const { project: next, summary } = applyImportBatch(project, batch, target);
                return {
                    project: next,
                    summary: `Imported ${plural(summary.addedTransactions + summary.addedMovements, 'booking')} from ${importer.broker} into ${target.name}`,
                    result: { portfolioId: target.id, ...info, ...summary }
                };
            });
            refreshNew(args.projectId);
            return result;
        });

    write('save_portfolio', 'Create or rename a depot', `Without id a new depot is created. ${UNDO}`, { projectId, id: z.string().optional(), name: z.string().trim().min(1).max(100) }, (args) => (
        context.mutate(args.projectId, 'save_portfolio', (project) => {
            if (args.id && !project.portfolios.some((item) => item.id === args.id)) throw new ToolError(`Unknown depot id "${args.id}".`);
            if (project.portfolios.some((item) => item.id !== args.id && item.name.toLowerCase() === args.name.toLowerCase())) throw new ToolError(`A depot "${args.name}" exists already.`);
            const id = args.id ?? crypto.randomUUID();
            const portfolios = args.id
                ? project.portfolios.map((item) => (item.id === id ? { ...item, name: args.name } : item))
                : [...project.portfolios, { id, name: args.name }];
            return { project: { ...project, portfolios }, summary: `${args.id ? 'Renamed' : 'Created'} depot ${args.name}`, result: { id } };
        })
    ));

    write('delete_portfolio', 'Delete a depot', `Deletes a depot with ALL its bookings and accounts. Ask the user first. ${UNDO}`, { projectId, portfolio }, (args) => (
        context.mutate(args.projectId, 'delete_portfolio', (project) => {
            const id = onePortfolio(project, args.portfolio);
            const next = deletePortfolio(project, id);
            const deleted = project.ledger.length - next.ledger.length;
            return { project: next, summary: `Deleted depot ${project.portfolios.find((item) => item.id === id)!.name} with ${plural(deleted, 'booking')}`, result: { deletedBookings: deleted } };
        })
    ), { destructive: true });

    write('save_security', 'Change a security',
        `Changes master data or the market data mapping of a security in the project. A new symbol discards the old prices and loads new ones. ignoreMarketData stops automatic prices; then prices can be given by hand. Name, sector and country are overwritten by the next refresh unless ignoreMarketData is set. ${UNDO}`,
        {
            projectId,
            isin: z.string(),
            symbol: z.string().trim().min(1).optional().describe('Yahoo Finance ticker, see search_ticker'),
            name: z.string().trim().min(1).optional(),
            currency: currency.optional().describe('Currency of the prices'),
            quoteType: z.enum(['ETF', 'Stock', 'Crypto', 'Fund', 'Bond']).optional(),
            sector: z.string().optional(),
            country: z.string().optional(),
            ignoreMarketData: z.boolean().optional(),
            prices: z.record(isoDate, positive).optional().describe('Closing prices by date, added to the history')
        }, ({ projectId: project_, isin, symbol, ignoreMarketData: ignore, prices, ...fields }) => {
            const result = context.mutate(project_, 'save_security', (project) => {
                if (!project.securities[isin]) throw new ToolError(`No security "${isin}" in this project.`);
                let next = symbol && symbol.toUpperCase() !== project.securities[isin].symbol
                    ? assignTicker(project, isin, symbol, { name: fields.name, currency: fields.currency })
                    : project;
                if (ignore) next = ignoreMarketData(next, isin);
                const current = next.securities[isin];
                const security: Security = {
                    ...current,
                    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
                    ...(ignore === false && current.ignoreMarketData ? { ignoreMarketData: false, symbolStatus: undefined, lastSync: undefined } : {}),
                    ...(prices ? { priceHistory: { ...current.priceHistory, ...prices } } : {})
                };
                return { project: { ...next, securities: { ...next.securities, [isin]: security } }, summary: `Changed security ${security.name}`, result: { isin, symbol: security.symbol ?? null } };
            });
            refreshNew(project_);
            return result;
        }, { idempotent: true });

    write('set_cash_balance', 'Set a cash balance',
        `Records the balance of a cash account at the end of a day, as reported by the broker. Creates the account if needed. Once a depot has reported balances, cash is taken from them instead of being derived from the bookings. ${UNDO}`,
        { projectId, portfolio, currency, date: isoDate, balance: z.number().finite() }, (args) => (
            context.mutate(args.projectId, 'set_cash_balance', (project) => {
                const portfolioId = onePortfolio(project, args.portfolio);
                const accounts = project.cashAccounts ?? [];
                const matches = accounts.filter((account) => account.portfolioId === portfolioId && account.currency === args.currency);
                if (matches.length > 1) throw new ToolError(`This depot has several ${args.currency} accounts from imports; import the statement instead.`);
                const portfolioName = project.portfolios.find((item) => item.id === portfolioId)!.name;
                const account = matches[0] ?? { id: crypto.randomUUID(), name: `${portfolioName} ${args.currency}`, portfolioId, currency: args.currency };
                const updated = { ...account, balanceHistory: { ...account.balanceHistory, [args.date]: args.balance } };
                return {
                    project: { ...project, cashAccounts: matches[0] ? accounts.map((item) => (item.id === account.id ? updated : item)) : [...accounts, updated] },
                    summary: `Set balance of ${account.name} on ${args.date} to ${args.balance.toFixed(2)} ${args.currency}`,
                    result: { accountId: account.id }
                };
            })
        ), { idempotent: true });

    write('update_settings', 'Change settings', `Changes the project name, base currency, wealth goal or how returns are shown. ${UNDO}`,
        {
            projectId,
            projectName: z.string().trim().min(1).max(100).optional(),
            baseCurrency: currency.optional(),
            wealthGoal: positive.optional(),
            wealthGoalCurrency: currency.optional().describe('Defaults to the base currency'),
            performanceMethod: z.enum(['MWR', 'TWR']).optional()
        }, (args) => (
            context.mutate(args.projectId, 'update_settings', (project) => {
                const baseCurrency = args.baseCurrency ?? project.settings.baseCurrency;
                const settings = {
                    ...project.settings,
                    // Pin the goal's currency before the base currency changes
                    wealthGoalCurrency: project.settings.wealthGoalCurrency ?? project.settings.baseCurrency,
                    baseCurrency,
                    ...(args.performanceMethod ? { performanceMethod: args.performanceMethod } : {}),
                    ...(args.wealthGoal ? { wealthGoal: args.wealthGoal, wealthGoalCurrency: args.wealthGoalCurrency ?? baseCurrency } : {})
                };
                const changed = Object.entries(args).filter(([key, value]) => key !== 'projectId' && value !== undefined).map(([key]) => key);
                return { project: { ...project, name: args.projectName ?? project.name, settings }, summary: `Changed settings: ${changed.join(', ')}`, result: { changed } };
            })
        ), { idempotent: true });

    write('refresh_market_data', 'Refresh prices', 'Fetches prices, dividends and exchange rates. Happens automatically every six hours; force also refreshes securities that are current.',
        { projectId, force: z.boolean().default(false) }, async (args) => {
            const refresh = refreshMarketData(context.db, context.projectId(args.projectId), args.force);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), REFRESH_WAIT_MS); });
            const result = await Promise.race([refresh, timeout]).finally(() => clearTimeout(timer));
            if (result) return { status: 'done', ...result };
            refresh.catch(() => undefined); // logged where it was started
            return { status: 'running', hint: 'Still loading in the background; ask again in a minute.' };
        }, { idempotent: true });

    write('undo_change', 'Undo a change', 'Takes back one change by an agent (changeId from the answer or list_changes). What was changed again since stays and is reported as a conflict.', { projectId, changeId: z.number().int().positive() }, (args) => (
        context.db.undo(context.projectId(args.projectId), args.changeId)
    ));
};

