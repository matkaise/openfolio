import { z } from 'zod';
import { createLogger } from '@/lib/logger';
import { InvalidChangeError, ProjectNotFoundError } from '../projectDb';
import { ToolError } from './context';

const log = createLogger('Agent');

export const KINDS = ['buy', 'sell', 'dividend', 'withholding_tax', 'tax', 'fee', 'interest', 'deposit', 'withdrawal', 'fx', 'transfer', 'split', 'adjustment'] as const;

const isCalendarDate = (value: string) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate, 'not a calendar date').describe('YYYY-MM-DD');
export const currency = z.string().regex(/^[A-Z]{3}$/).describe('ISO code, e.g. EUR');
export const projectId = z.string().optional().describe('Only needed when there are several projects');

type ToolAnswer = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Runs a tool and turns the result, or an error the agent can act on, into an MCP answer. */
export const answer = <A>(run: (args: A) => unknown) => async (args: A): Promise<ToolAnswer> => {
    try {
        return { content: [{ type: 'text', text: JSON.stringify(await run(args)) }] };
    } catch (error) {
        const expected = error instanceof ToolError || error instanceof InvalidChangeError || error instanceof ProjectNotFoundError;
        if (!expected) log.error('Tool failed', error);
        return { isError: true, content: [{ type: 'text', text: expected ? error.message : 'Internal error; nothing was changed.' }] };
    }
};
