import { NextResponse } from 'next/server';
import { getProjectDb } from '@/server/projectDb';
import { withOwnerDb } from '@/server/access';
import type { ProjectData } from '@/types/domain';

export const dynamic = 'force-dynamic';

/** The projects in the server database; `storage: 'file'` when this app keeps projects as files. */
export async function GET(request: Request) {
    if (!getProjectDb()) return NextResponse.json({ storage: 'file', projects: [] });
    return withOwnerDb(request, (db) => NextResponse.json({ storage: 'server', projects: db.list() }));
}

/** Creates a project from complete project data (new, demo or taken over from a file). */
export async function POST(request: Request) {
    return withOwnerDb(request, async (db) => NextResponse.json(db.create(await request.json() as ProjectData), { status: 201 }));
}
