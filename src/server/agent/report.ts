import { calculateAnalysisMetrics } from '@/lib/analysisService';
import { computeMaxHistory, createHistoryInput } from '@/lib/calculations/portfolioCalculations';
import { findMissingFxCurrencies } from '@/lib/domain/fx/rates';
import { annualizedReturnFromHistory } from '@/lib/domain/performance/xirr';
import { convertCurrency } from '@/lib/fxUtils';
import { buildMwrSeries, normalizeInvestedForExplicitCash } from '@/lib/performanceUtils';
import { assetClassOf, currentCashBalance, sliceHistoryByRange } from '@/lib/portfolioReport';
import { calculateProjectHoldings, filterCashAccountsByPortfolio, selectCalculationTransactions } from '@/lib/portfolioSelectors';
import { calculateTWRSeries } from '@/lib/portfolioUtils';
import { resolveWealthGoalSource } from '@/lib/wealthGoalUtils';
import type { LedgerEntry, ProjectData } from '@/types/domain';

// Answers for agents, from the same calculations the pages use. Money in the project's base
// currency unless a field names another one; percentages as numbers (12.5 = 12.5 %).

export const RANGES = ['1W', '1M', '6M', 'YTD', '1J', '3J', '5J', 'MAX'] as const;
export type Range = (typeof RANGES)[number];

const round = (value: number, digits = 2): number => {
    const factor = 10 ** digits;
    return Math.round((value + Number.EPSILON) * factor) / factor;
};
const roundOrNull = (value: number | null | undefined, digits = 2) => (typeof value === 'number' && Number.isFinite(value) ? round(value, digits) : null);
const lastDate = (history: Record<string, number> | undefined): string | null => (
    Object.keys(history ?? {}).reduce<string | null>((latest, date) => (!latest || date > latest ? date : latest), null)
);

interface Scope {
    baseCurrency: string;
    transactions: ReturnType<typeof selectCalculationTransactions>;
    cashAccounts: ReturnType<typeof filterCashAccountsByPortfolio>;
}

const scopeOf = (project: ProjectData, portfolioIds: string[]): Scope => ({
    baseCurrency: project.settings.baseCurrency || 'EUR',
    transactions: selectCalculationTransactions(project, portfolioIds),
    cashAccounts: filterCashAccountsByPortfolio(project, portfolioIds)
});

const historyOf = (project: ProjectData, scope: Scope) => {
    const history = computeMaxHistory(createHistoryInput(scope.transactions, Object.values(project.securities), project.fxData, scope.cashAccounts, scope.baseCurrency));
    return { history, normalized: normalizeInvestedForExplicitCash(history, scope.transactions, scope.cashAccounts, project.fxData, scope.baseCurrency) };
};

const returnsOf = (history: ReturnType<typeof historyOf>['normalized'], scope: Scope, range: Range) => {
    const part = sliceHistoryByRange(history, range);
    if (part.length < 2) return null;
    const last = part[part.length - 1];
    return {
        from: part[0].date,
        to: last.date,
        twrPercent: roundOrNull(calculateTWRSeries(part, true).at(-1)?.value),
        mwrPercent: roundOrNull(buildMwrSeries(part, part[0].date, last.date, { includeDividends: true, isFullRange: range === 'MAX', transactions: scope.transactions }).at(-1)?.value)
    };
};

/** What may make the figures incomplete; belongs into every answer built on them. */
const dataQuality = (project: ProjectData) => {
    const priceDates = Object.values(project.securities).map((security) => lastDate(security.priceHistory)).filter((date): date is string => date !== null);
    return {
        latestPriceDate: priceDates.sort().at(-1) ?? null,
        latestFxDate: project.fxData.lastUpdated || null,
        currenciesWithoutRate: findMissingFxCurrencies(project),
        securitiesWithoutPrices: Object.values(project.securities)
            .filter((security) => !lastDate(security.priceHistory))
            .map((security) => ({ isin: security.isin, name: security.name, symbolStatus: security.symbolStatus ?? null }))
    };
};

export const overview = (project: ProjectData, portfolioIds: string[]) => {
    const scope = scopeOf(project, portfolioIds);
    const { holdings, realizedPnL } = calculateProjectHoldings(project, scope.transactions);
    const { history, normalized } = historyOf(project, scope);
    const holdingsValue = holdings.reduce((sum, holding) => sum + holding.value, 0);
    const costBasis = holdings.reduce((sum, holding) => sum + holding.quantity * (holding.averageBuyPrice || 0), 0);
    const total = history.at(-1)?.value ?? holdingsValue;
    const previous = history.at(-2)?.value;
    const year = String(new Date().getUTCFullYear());
    const goal = resolveWealthGoalSource(project.settings);
    const annualized = annualizedReturnFromHistory(normalized);
    return {
        baseCurrency: scope.baseCurrency,
        asOf: history.at(-1)?.date ?? null,
        totalValue: round(total),
        holdingsValue: round(holdingsValue),
        cash: round(currentCashBalance(project.fxData, scope.transactions, scope.cashAccounts, scope.baseCurrency)),
        costBasis: round(costBasis),
        unrealizedGain: round(holdingsValue - costBasis),
        realizedGain: round(realizedPnL || 0),
        dayChange: previous === undefined ? null : round(total - previous),
        positions: holdings.length,
        dividendsThisYear: round(scope.transactions
            .filter((tx) => tx.type === 'Dividend' && tx.date.startsWith(year))
            .reduce((sum, tx) => sum + convertCurrency(project.fxData, tx.amount, tx.currency, scope.baseCurrency, tx.date), 0)),
        returns: Object.fromEntries(RANGES.map((range) => [range, returnsOf(normalized, scope, range)])),
        annualizedReturnPercent: annualized === null ? null : roundOrNull(annualized * 100),
        wealthGoal: goal.amount ? { amount: goal.amount, currency: goal.currency } : null,
        portfolios: project.portfolios,
        dataQuality: dataQuality(project)
    };
};

export const holdingsReport = (project: ProjectData, portfolioIds: string[]) => {
    const scope = scopeOf(project, portfolioIds);
    const { holdings } = calculateProjectHoldings(project, scope.transactions);
    const total = holdings.reduce((sum, holding) => sum + holding.value, 0);
    return {
        baseCurrency: scope.baseCurrency,
        totalValue: round(total),
        holdings: holdings
            .sort((a, b) => b.value - a.value)
            .map((holding) => {
                const security = project.securities[holding.security.isin];
                return {
                    isin: holding.security.isin,
                    name: holding.security.name,
                    symbol: security?.symbol ?? null,
                    assetClass: assetClassOf(holding.security.quoteType),
                    sector: holding.security.sector ?? null,
                    country: holding.security.country ?? null,
                    quantity: round(holding.quantity, 6),
                    currency: holding.currency,
                    price: round(holding.currentPriceInOriginalCurrency, 4),
                    priceDate: lastDate(security?.priceHistory),
                    averageBuyPrice: round(holding.averageBuyPriceInOriginalCurrency, 4),
                    value: round(holding.value),
                    weightPercent: total > 0 ? round((holding.value / total) * 100) : 0,
                    gain: round(holding.totalReturn),
                    gainPercent: roundOrNull(holding.totalReturnPercent),
                    ...(holding.fxMissing ? { fxMissing: true } : {})
                };
            }),
        dataQuality: dataQuality(project)
    };
};

export type AllocationBy = 'assetClass' | 'sector' | 'industry' | 'country' | 'currency' | 'portfolio';

export const allocation = (project: ProjectData, portfolioIds: string[], by: AllocationBy) => {
    const groups = new Map<string, number>();
    const add = (key: string | undefined, value: number) => groups.set(key || 'unknown', (groups.get(key || 'unknown') || 0) + value);
    const scope = scopeOf(project, portfolioIds);
    const cashOf = (ids: string[]) => {
        const part = scopeOf(project, ids);
        return currentCashBalance(project.fxData, part.transactions, part.cashAccounts, part.baseCurrency);
    };
    if (by === 'portfolio') {
        project.portfolios
            .filter((portfolio) => portfolioIds.length === 0 || portfolioIds.includes(portfolio.id))
            .forEach((portfolio) => {
                const value = calculateProjectHoldings(project, selectCalculationTransactions(project, [portfolio.id])).holdings.reduce((sum, holding) => sum + holding.value, 0);
                add(portfolio.name, value + cashOf([portfolio.id]));
            });
    } else {
        calculateProjectHoldings(project, scope.transactions).holdings.forEach((holding) => add(
            by === 'assetClass' ? assetClassOf(holding.security.quoteType)
                : by === 'currency' ? holding.currency
                    : holding.security[by],
            holding.value
        ));
        if (by === 'assetClass') add('cash', cashOf(portfolioIds));
    }
    const total = Array.from(groups.values()).reduce((sum, value) => sum + value, 0);
    return {
        baseCurrency: scope.baseCurrency,
        by,
        includesCash: by === 'assetClass' || by === 'portfolio',
        total: round(total),
        groups: Array.from(groups, ([name, value]) => ({ name, value: round(value), percent: total > 0 ? round((value / total) * 100) : 0 })).sort((a, b) => b.value - a.value)
    };
};

export const history = (project: ProjectData, portfolioIds: string[], range: Range, interval: 'day' | 'week' | 'month') => {
    const scope = scopeOf(project, portfolioIds);
    const { normalized } = historyOf(project, scope);
    const part = sliceHistoryByRange(normalized, range);
    const twr = calculateTWRSeries(part, true);
    const bucket = (date: string) => {
        if (interval === 'day') return date;
        if (interval === 'month') return date.slice(0, 7);
        return String(Math.floor((Date.parse(date) / 86_400_000 + 3) / 7)); // weeks start on Monday
    };
    return {
        baseCurrency: scope.baseCurrency,
        returns: returnsOf(normalized, scope, range),
        // The last day of every interval
        points: part.flatMap((point, index) => (
            index < part.length - 1 && bucket(part[index + 1].date) === bucket(point.date) ? [] : [{
                date: point.date,
                value: round(point.value),
                invested: round(point.invested),
                twrPercent: roundOrNull(twr[index]?.value)
            }]
        ))
    };
};

export const riskMetrics = (project: ProjectData, portfolioIds: string[], riskFreeRatePercent: number) => {
    const scope = scopeOf(project, portfolioIds);
    const { normalized } = historyOf(project, scope);
    const metrics = calculateAnalysisMetrics(normalized, riskFreeRatePercent / 100, { includeDividends: true });
    const annualized = annualizedReturnFromHistory(normalized);
    const monthly = metrics.monthlyReturnsMap ?? {};
    const yearly: Record<string, number> = {};
    Object.keys(monthly).sort().forEach((month) => {
        const year = month.slice(0, 4);
        yearly[year] = (1 + (yearly[year] ?? 0)) * (1 + monthly[month] / 100) - 1;
    });
    return {
        from: normalized[0]?.date ?? null,
        to: normalized.at(-1)?.date ?? null,
        volatilityPercent: roundOrNull(metrics.volatility),
        sharpeRatio: roundOrNull(metrics.sharpeRatio),
        maxDrawdownPercent: roundOrNull(metrics.maxDrawdown),
        maxDrawdownDate: metrics.maxDrawdownDate || null,
        annualizedReturnPercent: annualized === null ? null : roundOrNull(annualized * 100),
        yearlyReturnsPercent: Object.fromEntries(Object.entries(yearly).map(([year, value]) => [year, round(value * 100)])),
        monthlyReturnsPercent: Object.fromEntries(Object.entries(monthly).sort().map(([month, value]) => [month, round(value)]))
    };
};

export const dividends = (project: ProjectData, portfolioIds: string[], year?: number) => {
    const scope = scopeOf(project, portfolioIds);
    const inBase = (entry: LedgerEntry) => convertCurrency(project.fxData, entry.amount, entry.currency, scope.baseCurrency, entry.date);
    const entries = project.ledger.filter((entry) => (
        (portfolioIds.length === 0 || portfolioIds.includes(entry.portfolioId ?? '')) && (!year || entry.date.startsWith(String(year)))
    ));
    const received = entries.filter((entry) => entry.kind === 'dividend');
    const sumBy = (key: (entry: LedgerEntry) => string) => {
        const sums: Record<string, number> = {};
        received.forEach((entry) => { sums[key(entry)] = (sums[key(entry)] || 0) + inBase(entry); });
        return Object.fromEntries(Object.entries(sums).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => [name, round(value)]));
    };
    const today = new Date().toISOString().slice(0, 10);
    const { holdings } = calculateProjectHoldings(project, scope.transactions);
    return {
        baseCurrency: scope.baseCurrency,
        year: year ?? null,
        received: round(received.reduce((sum, entry) => sum + inBase(entry), 0)),
        withholdingTax: round(entries.filter((entry) => entry.kind === 'withholding_tax').reduce((sum, entry) => sum + inBase(entry), 0)),
        byYear: sumBy((entry) => entry.date.slice(0, 4)),
        byMonth: sumBy((entry) => entry.date.slice(0, 7)),
        bySecurity: Object.entries(sumBy((entry) => entry.isin || entry.name || 'unknown'))
            .map(([isin, amount]) => ({ isin, name: project.securities[isin]?.name ?? null, amount }))
            .sort((a, b) => b.amount - a.amount),
        // Announced by the market data source for the current quantity, gross
        announced: holdings.flatMap((holding) => (project.securities[holding.security.isin]?.upcomingDividends ?? [])
            .filter((item) => item.exDate.slice(0, 10) >= today)
            .map((item) => ({
                isin: holding.security.isin,
                name: holding.security.name,
                exDate: item.exDate.slice(0, 10),
                paymentDate: item.paymentDate?.slice(0, 10) ?? null,
                perShare: item.amount ?? null,
                currency: project.securities[holding.security.isin].currency
            }))).sort((a, b) => a.exDate.localeCompare(b.exDate)),
        projectedPerYear: round(holdings.reduce((sum, holding) => {
            const security = project.securities[holding.security.isin];
            return sum + convertCurrency(project.fxData, (security?.annualDividendRate || 0) * holding.quantity, security?.currency || scope.baseCurrency, scope.baseCurrency);
        }, 0))
    };
};
