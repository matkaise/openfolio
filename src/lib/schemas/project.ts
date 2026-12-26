import { z } from 'zod';
import { CURRENT_PROJECT_VERSION, type ProjectData } from '@/types/domain';
import { describeIssues, numberRecord, optionalNumber, optionalString } from './common';
import { getT } from '@/lib/i18n';
import type { EntityChange } from '@/lib/sync/entities';

// Lenient on purpose: unknown fields pass through (newer app versions, legacy fields) and
// missing collections get defaults. Strict only where a wrong type would break calculations.

const LEDGER_KINDS = [
    'buy', 'sell', 'dividend', 'withholding_tax', 'tax', 'fee', 'interest',
    'deposit', 'withdrawal', 'fx', 'transfer', 'split', 'adjustment'
] as const;

const ledgerEntrySchema = z.object({
    id: z.string().min(1),
    source: z.string().default(''),
    externalId: optionalString,
    orderId: optionalString,
    portfolioId: optionalString,
    date: z.string().min(1),
    kind: z.enum(LEDGER_KINDS),
    isin: optionalString,
    name: optionalString,
    quantity: optionalNumber,
    amount: z.number().finite(),
    currency: z.string().min(1),
    fee: optionalNumber,
    fxFee: optionalNumber,
    feeCurrency: optionalString,
    fxRate: optionalNumber
}).passthrough();

const securitySchema = z.object({
    isin: z.string().min(1),
    name: z.string().default(''),
    currency: z.string().default('EUR'),
    symbol: optionalString,
    priceHistory: numberRecord.optional(),
    splits: numberRecord.optional()
}).passthrough();

const cashAccountSchema = z.object({
    id: z.string().min(1),
    name: z.string().default(''),
    currency: z.string().min(1),
    portfolioId: optionalString,
    balanceHistory: numberRecord.optional()
}).passthrough();

const portfolioSchema = z.object({ id: z.string().min(1), name: z.string().default('') }).passthrough();

const projectSchema = z.object({
    version: z.literal(CURRENT_PROJECT_VERSION),
    id: z.string().min(1),
    name: z.string().default('Mein Portfolio'),
    created: z.string().default(''),
    modified: z.string().default(''),
    settings: z.object({ baseCurrency: z.string().min(1).default('EUR') }).passthrough().default({}),
    portfolios: z.array(portfolioSchema).default([]),
    ledger: z.array(ledgerEntrySchema).default([]),
    securities: z.record(securitySchema).default({}),
    cashAccounts: z.array(cashAccountSchema).default([]),
    fxData: z.object({
        baseCurrency: z.literal('EUR').default('EUR'),
        rates: z.record(numberRecord).default({}),
        lastUpdated: z.string().default('')
    }).passthrough().default({})
}).passthrough();

export class ProjectFormatError extends Error {
    constructor(detail: string, complete = false) {
        super(complete ? detail : getT().services.project.corrupt(detail));
        this.name = 'ProjectFormatError';
    }
}

/** Validates loaded project data before anything calculates with it. */
export const outdatedProjectMessage = () => getT().services.project.outdated;

export const parseProjectData = (value: unknown): ProjectData => {
    const version = (value as { version?: unknown } | null)?.version;
    if (typeof version === 'number' && version < CURRENT_PROJECT_VERSION) throw new ProjectFormatError(outdatedProjectMessage(), true);
    const result = projectSchema.safeParse(value);
    if (!result.success) throw new ProjectFormatError(describeIssues(result.error));
    return result.data as unknown as ProjectData;
};

/**
 * Cleans lazily loaded { key: { date: number } } sections. Checked per key: one broken entry
 * (e.g. null) drops only that entry, not every price or FX history of the project.
 */
export const parseNumberRecordMap = (value: unknown): Record<string, Record<string, number>> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const result: Record<string, Record<string, number>> = {};
    Object.entries(value as Record<string, unknown>).forEach(([key, entry]) => {
        const parsed = numberRecord.safeParse(entry);
        if (parsed.success) result[key] = parsed.data;
    });
    return result;
};

const ENTITY_SCHEMAS = { portfolio: portfolioSchema, cashAccount: cashAccountSchema, ledger: ledgerEntrySchema, security: securitySchema } as const;

/** Why a changed entity must not be stored, or null. Keeps the server database loadable. */
export const entityValueError = (projectId: string, { kind, id, value }: EntityChange): string | null => {
    if (value === null) return ['meta', 'fx'].includes(kind) || (kind === 'setting' && id === 'baseCurrency') ? 'cannot be deleted' : null;
    switch (kind) {
        case 'meta': {
            const meta = value as Partial<ProjectData>;
            return meta.id === projectId && meta.version === CURRENT_PROJECT_VERSION && typeof meta.name === 'string' ? null : 'invalid';
        }
        case 'setting':
            return id === 'baseCurrency' && (typeof value !== 'string' || !value) ? 'invalid' : null;
        case 'fx':
            return (value as { baseCurrency?: unknown }).baseCurrency === 'EUR' ? null : 'invalid';
        case 'prices':
        case 'fxRates':
            return typeof value === 'object' && !Array.isArray(value) ? null : 'invalid';
        default: {
            const result = ENTITY_SCHEMAS[kind].safeParse(value);
            if (!result.success) return describeIssues(result.error);
            const key = kind === 'security' ? (value as { isin: string }).isin : (value as { id: string }).id;
            return key === id ? null : 'id does not match';
        }
    }
};
