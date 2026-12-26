import { sortLedger } from '@/lib/domain/ledger/ledger';
import type { BrokerConnection, CashAccount, CurrencyHistory, FxData, LedgerEntry, Portfolio, ProjectData, ProjectSettings, Security } from '@/types/domain';

// A project as a set of small entities (one booking, one security, one setting, ...). The
// server database stores these, and browser and agents exchange only the entities that
// changed: two writers collide only when they edit the very same entity.

export const ENTITY_KINDS = ['meta', 'setting', 'portfolio', 'cashAccount', 'ledger', 'security', 'prices', 'fx', 'fxRates'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface EntityChange {
    kind: EntityKind;
    id: string;
    value: unknown; // null = deleted
}

/** The single entity of kinds that exist once per project. */
const SINGLE = 'project';

export const entityKey = (entity: Pick<EntityChange, 'kind' | 'id'>): string => `${entity.kind}|${entity.id}`;

/** Broker credentials. The server database is readable by agents, so they never go there. */
export const BROKER_SECRET_KEYS = ['token', 'apiKey', 'apiSecret', 'clientId', 'clientSecret', 'username'] as const satisfies readonly (keyof BrokerConnection)[];

export const withoutBrokerSecrets = (project: ProjectData): ProjectData => {
    const connections = project.settings.brokerConnections;
    if (!connections?.some((connection) => BROKER_SECRET_KEYS.some((key) => key in connection))) return project;
    return { ...project, settings: { ...project.settings, brokerConnections: stripConnections(connections) } };
};

export const stripConnections = (connections: BrokerConnection[]): BrokerConnection[] => connections.map((connection) => {
    const clean = { ...connection };
    BROKER_SECRET_KEYS.forEach((key) => delete clean[key]);
    return clean;
});

const metaOf = (project: ProjectData) => ({ version: project.version, id: project.id, name: project.name, created: project.created });
const without = <T extends object, K extends keyof T>(source: T, key: K): Omit<T, K> => {
    const copy = { ...source };
    delete copy[key];
    return copy;
};
const fxOf = (fxData: FxData) => without(fxData, 'rates');
const coreOf = (security: Security) => without(security, 'priceHistory');

/** Same content; validating a project reorders the keys of its objects, so their order does not count. */
const sameJson = (a: unknown, b: unknown) => a === b || canonical(a) === canonical(b);
const canonical = (value: unknown) => JSON.stringify(value, (_, item: unknown) => (item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
    : item));

/** Changes that turn `before` into `after` (`null`: everything is new). `modified` is no change of its own. */
export const diffProject = (before: ProjectData | null, after: ProjectData): EntityChange[] => {
    if (before === after) return [];
    const changes: EntityChange[] = [];
    const compare = (kind: EntityKind, id: string, prev: unknown, next: unknown) => {
        const value = next === undefined ? null : next;
        if (!sameJson(prev ?? null, value)) changes.push({ kind, id, value });
    };
    const compareMaps = <T>(kind: EntityKind, prev: Record<string, T> | undefined, next: Record<string, T> | undefined) => {
        if (prev === next) return;
        Object.entries(next ?? {}).forEach(([id, value]) => {
            if (prev?.[id] !== value) compare(kind, id, prev?.[id], value);
        });
        Object.keys(prev ?? {}).forEach((id) => {
            if (prev![id] !== undefined && next?.[id] === undefined) changes.push({ kind, id, value: null });
        });
    };
    const byId = <T extends { id: string }>(items: T[] | undefined) => Object.fromEntries((items ?? []).map((item) => [item.id, item]));
    const compareLists = <T extends { id: string }>(kind: EntityKind, prev: T[] | undefined, next: T[] | undefined) => {
        if (prev !== next) compareMaps(kind, byId(prev), byId(next));
    };

    compare('meta', SINGLE, before && metaOf(before), metaOf(after));
    compareMaps('setting', before?.settings as unknown as Record<string, unknown>, after.settings as unknown as Record<string, unknown>);
    compareLists('portfolio', before?.portfolios, after.portfolios);
    compareLists('cashAccount', before?.cashAccounts, after.cashAccounts);
    compareLists('ledger', before?.ledger, after.ledger);

    const prevSecurities = before?.securities ?? {};
    if (prevSecurities !== after.securities) {
        Object.entries(after.securities).forEach(([isin, security]) => {
            const prev = prevSecurities[isin];
            if (prev === security) return;
            compare('security', isin, prev && coreOf(prev), coreOf(security));
            if (prev?.priceHistory !== security.priceHistory) compare('prices', isin, prev?.priceHistory ?? {}, security.priceHistory ?? {});
        });
        Object.keys(prevSecurities).forEach((isin) => {
            if (after.securities[isin]) return;
            changes.push({ kind: 'security', id: isin, value: null }, { kind: 'prices', id: isin, value: null });
        });
    }

    if (before?.fxData !== after.fxData) {
        compare('fx', SINGLE, before && fxOf(before.fxData), fxOf(after.fxData));
        compareMaps('fxRates', before?.fxData.rates, after.fxData.rates);
    }
    return changes;
};

/** Applies changes; entities they do not mention keep their identity (no needless re-render). */
export const applyChanges = (project: ProjectData, changes: EntityChange[]): ProjectData => {
    if (changes.length === 0) return project;
    const next: ProjectData = { ...project };

    const applyList = <T extends { id: string }>(kind: EntityKind, items: T[]): T[] => {
        const pending = new Map(changes.filter((change) => change.kind === kind).map((change) => [change.id, change.value as T | null]));
        if (pending.size === 0) return items;
        const kept = items.flatMap((item) => {
            if (!pending.has(item.id)) return [item];
            const value = pending.get(item.id);
            pending.delete(item.id);
            return value ? [value] : [];
        });
        return [...kept, ...Array.from(pending.values()).filter((value): value is T => value !== null)];
    };

    next.portfolios = applyList<Portfolio>('portfolio', project.portfolios);
    next.cashAccounts = applyList<CashAccount>('cashAccount', project.cashAccounts ?? []);
    const ledger = applyList<LedgerEntry>('ledger', project.ledger);
    next.ledger = ledger === project.ledger ? ledger : sortLedger(ledger);

    const settings = { ...project.settings } as unknown as Record<string, unknown>;
    const securities = { ...project.securities };
    const rates = { ...project.fxData.rates };
    let fx: object = project.fxData;
    const touched = new Set<EntityKind>();
    changes.forEach(({ kind, id, value }) => {
        touched.add(kind);
        switch (kind) {
            case 'meta':
                if (value) Object.assign(next, value);
                break;
            case 'setting':
                if (value === null) delete settings[id]; else settings[id] = value;
                break;
            case 'security':
                if (value === null) delete securities[id];
                else securities[id] = { ...(value as Security), priceHistory: securities[id]?.priceHistory ?? {} };
                break;
            case 'fx':
                if (value) fx = value as object;
                break;
            case 'fxRates':
                if (value === null) delete rates[id]; else rates[id] = value as CurrencyHistory;
                break;
        }
    });
    // After the securities: a new security and its prices may arrive in any order
    changes.forEach(({ kind, id, value }) => {
        if (kind === 'prices' && value !== null && securities[id]) securities[id] = { ...securities[id], priceHistory: value as Record<string, number> };
    });

    if (touched.has('setting')) next.settings = settings as unknown as ProjectSettings;
    if (touched.has('security') || touched.has('prices')) next.securities = securities;
    if (touched.has('fx') || touched.has('fxRates')) next.fxData = { ...(fx as FxData), rates };
    return next;
};

/** Builds a project from all its entities (validate the result with parseProjectData). */
export const projectFromEntities = (entities: EntityChange[], modified: string): ProjectData => applyChanges({
    version: 0,
    id: '',
    name: '',
    created: '',
    modified,
    settings: { baseCurrency: 'EUR' },
    portfolios: [],
    ledger: [],
    securities: {},
    cashAccounts: [],
    fxData: { baseCurrency: 'EUR', rates: {}, lastUpdated: '' }
}, entities);
