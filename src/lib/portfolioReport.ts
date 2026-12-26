import { replayCash } from '@/lib/cashModel';
import { parseDateOnlyUTC } from '@/lib/dateUtils';
import { convertCurrency } from '@/lib/fxUtils';
import type { CashAccount, FxData, Transaction } from '@/types/domain';
import type { Messages } from '@/lib/i18n';

// Figures shown on the dashboard and reported to agents: one source, so both agree.

export type AssetClass = keyof Messages['assetClasses'];

// Yahoo quote types and our own security types
const ASSET_CLASS_BY_TYPE: Record<string, AssetClass> = {
    EQUITY: 'stocks',
    STOCK: 'stocks',
    ETF: 'etfs',
    CRYPTOCURRENCY: 'crypto',
    CRYPTO: 'crypto',
    MUTUALFUND: 'funds',
    FUND: 'funds',
    FUTURE: 'derivatives',
    INDEX: 'indices',
    CURRENCY: 'currencies'
};

export const assetClassOf = (quoteType: string | undefined): AssetClass => ASSET_CLASS_BY_TYPE[(quoteType || '').toUpperCase()] || 'other';

/** The part of a daily history that a range code (1W, 1M, 6M, YTD, 1J, 3J, 5J, MAX) covers. */
export const sliceHistoryByRange = <P extends { date: string }>(history: P[], range: string): P[] => {
    if (!history.length || range === 'MAX') return history;
    const endDate = parseDateOnlyUTC(history[history.length - 1].date);
    let startDate = new Date(endDate);
    switch (range) {
        case '1W': startDate.setUTCDate(startDate.getUTCDate() - 7); break;
        case '1M': startDate.setUTCMonth(startDate.getUTCMonth() - 1); break;
        case '6M': startDate.setUTCMonth(startDate.getUTCMonth() - 6); break;
        case 'YTD': startDate = new Date(Date.UTC(endDate.getUTCFullYear(), 0, 1)); break;
        case '1J': startDate.setUTCFullYear(startDate.getUTCFullYear() - 1); break;
        case '3J': startDate.setUTCFullYear(startDate.getUTCFullYear() - 3); break;
        case '5J': startDate.setUTCFullYear(startDate.getUTCFullYear() - 5); break;
        default: return history;
    }
    const startMs = startDate.getTime();
    const startIndex = history.findIndex((point) => parseDateOnlyUTC(point.date).getTime() >= startMs);
    return startIndex <= 0 ? history : history.slice(startIndex);
};

/** Cash in the base currency: the reported account balances, or without any the cash the bookings leave. */
export const currentCashBalance = (fxData: FxData, transactions: Transaction[], cashAccounts: CashAccount[], baseCurrency: string): number => {
    const withHistory = cashAccounts.filter((account) => account.balanceHistory && Object.keys(account.balanceHistory).length > 0);
    if (withHistory.length > 0) {
        return withHistory.reduce((sum, account) => {
            const latestDate = Object.keys(account.balanceHistory || {}).sort().at(-1)!;
            return sum + convertCurrency(fxData, account.balanceHistory?.[latestDate] || 0, account.currency, baseCurrency, latestDate);
        }, 0);
    }
    // No account statements: cash from the bookings, incl. sale proceeds not reinvested yet
    const derived = replayCash(transactions, (amount, currency, date) => convertCurrency(fxData, amount, currency, baseCurrency, date), baseCurrency);
    return Object.entries(derived.byCurrency).reduce((sum, [currency, amount]) => sum + convertCurrency(fxData, amount, currency, baseCurrency), 0);
};
