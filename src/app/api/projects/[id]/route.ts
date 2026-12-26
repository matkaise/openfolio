import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ENTITY_KINDS, type EntityChange } from '@/lib/sync/entities';
import { withOwnerDb } from '@/server/access';
import { InvalidChangeError } from '@/server/projectDb';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

const patchSchema = z.object({
    baseRevision: z.number().int().nonnegative(),
    changes: z.array(z.object({ kind: z.enum(ENTITY_KINDS), id: z.string().min(1), value: z.unknown().refine((value) => value !== undefined) }))
});

/** What changed since a revision; without `since` the whole project. */
export async function GET(request: Request, { params }: Context) {
    const { id } = await params;
    return withOwnerDb(request, (db) => {
        const since = Number(new URL(request.url).searchParams.get('since') || 0);
        if (!Number.isInteger(since) || since < 0) throw new InvalidChangeError('since');
        return NextResponse.json({ revision: db.revision(id), changes: db.changesSince(id, since) });
    });
}

/** Stores the browser's changes and returns what others changed since its last known revision. */
export async function PATCH(request: Request, { params }: Context) {
    const { id } = await params;
    return withOwnerDb(request, async (db) => {
        const parsed = patchSchema.safeParse(await request.json());
        if (!parsed.success) throw new InvalidChangeError('body');
        const { baseRevision, changes } = parsed.data;
        const before = db.revision(id);
        const { revision } = db.commit(id, changes as EntityChange[]);
        // Everything up to `before` is from others; what this request overwrote now has `revision`
        return NextResponse.json({ revision, changes: db.changesSince(id, baseRevision, before + 1) });
    });
}

export async function DELETE(request: Request, { params }: Context) {
    const { id } = await params;
    return withOwnerDb(request, (db) => {
        db.remove(id);
        return NextResponse.json({ ok: true });
    });
}
