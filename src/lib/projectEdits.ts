import { applyManualCashEntryToExplicitHistory } from '@/lib/cashAccountUtils';
import { addTransactions, getTransactions, hasTransaction, removePortfolioBookings, removeTransaction, updateTransaction } from '@/lib/domain/ledger/store';
import { buildManualPriceHistory } from '@/lib/marketDataService';
import type { ProjectData, Security, Transaction } from '@/types/domain';

// Edits with side effects on other parts of the project, as pure functions. The pages and
// the agent tools use the same ones, so both leave the same state behind.

const portfolioName = (project: ProjectData, id: string | undefined) => project.portfolios.find((portfolio) => portfolio.id === id)?.name;

const withCashEntry = (project: ProjectData, tx: Transaction, multiplier: 1 | -1) => (
    applyManualCashEntryToExplicitHistory(project.cashAccounts, tx.portfolioId, tx, { multiplier, portfolioName: portfolioName(project, tx.portfolioId) })
);

/** Adds a booking; a manual cash entry also moves the stored account balance. No-op for a known id. */
export const bookTransaction = (project: ProjectData, tx: Transaction): ProjectData => (
    hasTransaction(project, tx.id) ? project : {
        ...addTransactions(project, [tx]),
        cashAccounts: withCashEntry(project, tx, 1),
        modified: new Date().toISOString()
    }
);

export const unbookTransaction = (project: ProjectData, tx: Transaction): ProjectData => ({
    ...removeTransaction(project, tx.id),
    cashAccounts: withCashEntry(project, tx, -1),
    modified: new Date().toISOString()
});

export const replaceTransaction = (project: ProjectData, updated: Transaction): ProjectData => {
    const existing = getTransactions(project).find((tx) => tx.id === updated.id);
    const reversed = existing ? { ...project, cashAccounts: withCashEntry(project, existing, -1) } : project;
    return {
        ...updateTransaction(project, updated),
        cashAccounts: withCashEntry(reversed, updated, 1),
        modified: new Date().toISOString()
    };
};

/** Deletes a depot with its bookings and accounts. */
export const deletePortfolio = (project: ProjectData, portfolioId: string): ProjectData => ({
    ...removePortfolioBookings(project, portfolioId),
    portfolios: project.portfolios.filter((portfolio) => portfolio.id !== portfolioId),
    cashAccounts: (project.cashAccounts || []).filter((account) => account.portfolioId !== portfolioId),
    modified: new Date().toISOString()
});

const withSecurity = (project: ProjectData, security: Security): ProjectData => ({
    ...project,
    securities: { ...project.securities, [security.isin]: security },
    modified: new Date().toISOString()
});

/** Maps a security to another ticker. Its market data belonged to the old one and is dropped. */
export const assignTicker = (
    project: ProjectData,
    isin: string,
    symbol: string,
    options?: { name?: string; currency?: string; source?: Security['symbolSource'] }
): ProjectData => {
    const current = project.securities[isin];
    const next = symbol.trim().toUpperCase();
    if (!current || !next) return project;
    return withSecurity(project, {
        isin: current.isin,
        symbol: next,
        name: options?.name || current.name,
        currency: options?.currency || current.currency,
        symbolStatus: 'resolved',
        symbolSource: options?.source || 'manual',
        symbolLastTried: new Date().toISOString(),
        ignoreMarketData: false,
        region: current.region,
        priceHistory: {},
        splits: {},
        dividendHistory: [],
        upcomingDividends: [],
        dividendHistorySynced: false
    });
};

/** Stops the market sync for a security; its purchases provide the prices. */
export const ignoreMarketData = (project: ProjectData, isin: string): ProjectData => {
    const current = project.securities[isin];
    if (!current) return project;
    return withSecurity(project, {
        ...current,
        ignoreMarketData: true,
        symbolStatus: 'ignored',
        priceHistory: { ...(current.priceHistory || {}), ...buildManualPriceHistory(getTransactions(project), isin) },
        dividendHistory: current.dividendHistory || [],
        upcomingDividends: current.upcomingDividends || [],
        dividendHistorySynced: true
    });
};
