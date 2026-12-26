import { describe, expect, it } from 'vitest';
import type { Security, Transaction } from '@/types/domain';
import { calculateHoldings } from '../portfolioUtils';

const tx = (id: string, date: string, type: 'Buy' | 'Sell', shares: number, amount: number, fee?: number): Transaction => ({
    id, date, type, isin: 'A', shares, amount: type === 'Buy' ? -amount : amount, currency: 'EUR', broker: 'Flatex', ...(fee ? { fee } : {})
});
const run = (transactions: Transaction[], splits: Record<string, number> = {}) => {
    const security: Security = { isin: 'A', name: 'A', currency: 'EUR', splits };
    const { holdings: [holding], realizedPnL } = calculateHoldings(transactions, [security], { A: 5 }, { EUR: {} }, 'EUR');
    return { quantity: holding?.quantity, average: holding?.averageBuyPrice, realizedPnL };
};

describe('splits booked as sale and purchase', () => {
    const before = tx('1', '2024-01-01', 'Buy', 10, 1000);

    it('carries the cost basis over and realizes nothing', () => {
        const pair = [tx('2', '2026-11-23', 'Buy', 600, 2999.6), tx('3', '2026-11-23', 'Sell', 10, 3000)];
        const result = run([before, ...pair], { '2026-11-23': 60 });
        expect(result.quantity).toBe(600);
        expect(result.average).toBeCloseTo(1000 / 600, 8);
        expect(result.realizedPnL).toBe(0);
    });

    it('handles a reverse split and a real trade on the same day', () => {
        const pair = [tx('2', '2026-11-23', 'Sell', 10, 3000), tx('3', '2026-11-23', 'Buy', 1, 3000), tx('4', '2026-11-23', 'Buy', 1, 3000, -2)];
        const result = run([before, ...pair], { '2026-11-23': 0.1 });
        expect(result.quantity).toBe(2);
        expect(result.average).toBeCloseTo((1000 + 3002) / 2, 8);
    });

    it('carries the cost basis over a change of name or ISIN', () => {
        const result = run([before, tx('2', '2026-11-23', 'Buy', 10, 200), tx('3', '2026-11-23', 'Sell', 10, 200)]);
        expect(result).toEqual({ quantity: 10, average: 100, realizedPnL: 0 });
    });

    it('still realizes the gain of real trades', () => {
        const result = run([before, tx('2', '2026-11-23', 'Sell', 10, 3000, -1), tx('3', '2026-11-23', 'Buy', 20, 3000, -1)]);
        expect(result.realizedPnL).not.toBe(0);
    });

    it('keeps the new shares when the earlier purchases are missing', () => {
        const pair = [tx('2', '2026-11-23', 'Sell', 10, 3000), tx('3', '2026-11-23', 'Buy', 600, 3000)];
        expect(run(pair, { '2026-11-23': 60 })).toMatchObject({ quantity: 600, average: 5 });
    });
});
