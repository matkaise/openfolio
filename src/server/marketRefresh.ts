import { setApiBase } from '@/lib/apiBase';
import { CurrencyService } from '@/lib/currencyService';
import { createLogger } from '@/lib/logger';
import { applySecurityPatches, repairProjectSecurities, syncSecurityPatches } from '@/lib/marketDataService';
import { diffProject } from '@/lib/sync/entities';
import type { ProjectData } from '@/types/domain';
import type { ProjectDb } from './projectDb';

// Prices and exchange rates without a browser, so agents see current figures. Uses the same
// sync as the app, over this process' own API routes.

const log = createLogger('MarketRefresh');

const EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_AFTER_MS = 60 * 1000;

const shared = globalThis as typeof globalThis & { __openfolioRefresh?: Map<string, Promise<RefreshResult>> };
const running = (shared.__openfolioRefresh ??= new Map());

export interface RefreshResult {
    updatedSecurities: number;
    failed: string[]; // securities without usable market data
    fxUpdated: boolean;
}

const run = async (db: ProjectDb, id: string, force: boolean): Promise<RefreshResult> => {
    setApiBase(`http://127.0.0.1:${process.env.PORT || 3000}`);
    const started = repairProjectSecurities(db.load(id).project);
    const [fxData, patches] = await Promise.all([
        CurrencyService.syncRates(started.fxData).catch(() => started.fxData),
        syncSecurityPatches(started, force, undefined, { maxPerRun: 0, maxTimeMs: 0 })
    ]);

    // Loaded again: the owner or an agent may have edited the project meanwhile
    const current = db.load(id).project;
    let next: ProjectData = applySecurityPatches(repairProjectSecurities(current), patches, started.securities);
    const fxUpdated = fxData.lastUpdated > current.fxData.lastUpdated;
    if (fxUpdated) next = { ...next, fxData };
    db.commit(id, diffProject(current, next));
    return {
        updatedSecurities: Object.values(patches).filter((patch) => patch.lastSync).length,
        failed: Object.values(next.securities).filter((security) => security.symbolStatus === 'unresolved').map((security) => security.isin),
        fxUpdated
    };
};

/** Refreshes one project. A second call while one is running waits for that one. */
export const refreshMarketData = (db: ProjectDb, id: string, force = false): Promise<RefreshResult> => {
    const existing = running.get(id);
    if (existing) return existing;
    const promise = run(db, id, force).finally(() => running.delete(id));
    running.set(id, promise);
    return promise;
};

/** For edits that add securities: fetches what is missing without making the caller wait. */
export const refreshInBackground = (db: ProjectDb, id: string): void => {
    refreshMarketData(db, id).catch((error) => log.error('Refresh failed', error));
};

export const scheduleMarketRefresh = (db: ProjectDb): void => {
    const refreshAll = async () => {
        for (const { id } of db.list()) {
            await refreshMarketData(db, id).catch((error) => log.error('Refresh failed', error));
        }
    };
    setTimeout(() => void refreshAll(), FIRST_AFTER_MS).unref();
    setInterval(() => void refreshAll(), EVERY_MS).unref();
};
