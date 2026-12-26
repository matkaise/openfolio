import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withOwnerDb } from '@/server/access';
import { InvalidChangeError } from '@/server/projectDb';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** What agents changed in this project, newest first. */
export async function GET(request: Request, { params }: Context) {
    const { id } = await params;
    return withOwnerDb(request, (db) => NextResponse.json({ entries: db.agentLog(id) }));
}

/** Undoes one agent call. */
export async function POST(request: Request, { params }: Context) {
    const { id } = await params;
    return withOwnerDb(request, async (db) => {
        const parsed = z.object({ undo: z.number().int().positive() }).safeParse(await request.json());
        if (!parsed.success) throw new InvalidChangeError('body');
        return NextResponse.json(db.undo(id, parsed.data.undo));
    });
}
