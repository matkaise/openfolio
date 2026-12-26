import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { diffProject, projectFromEntities, stripConnections, withoutBrokerSecrets, type EntityChange, type EntityKind } from '@/lib/sync/entities';
import { entityValueError, parseProjectData } from '@/lib/schemas/project';
import type { BrokerConnection, ProjectData } from '@/types/domain';

// Server storage: one SQLite file with all projects, stored as entities (lib/sync/entities).
// Every commit gets the next revision of its project; "what changed since revision N" is
// all a browser needs to catch up. Changes by agents are logged with the values before and
// after, in the same transaction, so each call can be undone.

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created TEXT NOT NULL,
  modified TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE entities (
  seq INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT,
  revision INTEGER NOT NULL,
  UNIQUE (project_id, kind, id)
);
CREATE INDEX entities_revision ON entities (project_id, revision);
CREATE TABLE agent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  created TEXT NOT NULL,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  changes TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX agent_log_project ON agent_log (project_id, id);
`;

type Fields = Record<string, unknown>;

export interface ProjectInfo {
    id: string;
    name: string;
    revision: number;
    created: string;
    modified: string;
    bookings: number;
}

export interface AgentAction {
    agent: string;
    tool: string;
    summary: string;
}

interface LoggedChange {
    kind: EntityKind;
    id: string;
    before: unknown;
    after: unknown;
}

export interface AgentLogEntry {
    id: number;
    created: string;
    agent: string;
    tool: string;
    summary: string;
    entities: number;
    undoneAt: string | null;
}

export class ProjectNotFoundError extends Error {
    constructor(id: string) {
        super(`Project not found: ${id}`);
        this.name = 'ProjectNotFoundError';
    }
}

/** A change that does not fit the project format; nothing of the commit was stored. */
export class InvalidChangeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidChangeError';
    }
}

type ProjectRow = { id: string; name: string; revision: number; created: string; modified: string };
type EntityRow = { kind: EntityKind; id: string; value: string | null };

const toChange = (row: EntityRow): EntityChange => ({ kind: row.kind, id: row.id, value: row.value === null ? null : JSON.parse(row.value) });

const cleanValue = ({ kind, id, value }: EntityChange): unknown => (
    kind === 'setting' && id === 'brokerConnections' && Array.isArray(value) ? stripConnections(value as BrokerConnection[]) : value
);

export class ProjectDb {
    private readonly db: DatabaseSync;

    constructor(file: string) {
        if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
        this.db = new DatabaseSync(file);
        // Rollback journal instead of WAL: the nightly backup opens the file read-only from another
        // container, which WAL's shared memory does not allow reliably.
        this.db.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON;');
        const { user_version: version } = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
        if (version > SCHEMA_VERSION) throw new Error(`Database version ${version} is newer than this app (${SCHEMA_VERSION})`);
        if (version === 0) {
            this.transaction(() => {
                this.db.exec(SCHEMA);
                this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
            });
        }
    }

    close(): void {
        this.db.close();
    }

    private transaction<T>(run: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = run();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    private row(id: string): ProjectRow {
        const row = this.db.prepare('SELECT id, name, revision, created, modified FROM projects WHERE id = ? AND deleted_at IS NULL').get(id);
        if (!row) throw new ProjectNotFoundError(id);
        return row as unknown as ProjectRow;
    }

    list(): ProjectInfo[] {
        return this.db.prepare(`
            SELECT id, name, revision, created, modified,
              (SELECT COUNT(*) FROM entities e WHERE e.project_id = p.id AND e.kind = 'ledger' AND e.value IS NOT NULL) AS bookings
            FROM projects p WHERE deleted_at IS NULL ORDER BY modified DESC
        `).all().map((row) => ({ ...row }) as unknown as ProjectInfo);
    }

    /** Stores a whole project. An id that is taken (the same file taken over twice) gets a new one. */
    create(input: ProjectData): { id: string; revision: number } {
        const parsed = withoutBrokerSecrets(parseProjectData(input));
        return this.transaction(() => {
            const taken = this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(parsed.id);
            const project = taken ? { ...parsed, id: crypto.randomUUID() } : parsed;
            const now = new Date().toISOString();
            this.db.prepare('INSERT INTO projects (id, name, revision, created, modified) VALUES (?, ?, 0, ?, ?)')
                .run(project.id, project.name, project.created || now, now);
            return { id: project.id, revision: this.write(project.id, diffProject(null, project)).revision };
        });
    }

    load(id: string): { project: ProjectData; revision: number } {
        const row = this.row(id);
        const rows = this.db.prepare('SELECT kind, id, value FROM entities WHERE project_id = ? AND value IS NOT NULL ORDER BY seq').all(id);
        const project = projectFromEntities((rows as unknown as EntityRow[]).map(toChange), row.modified);
        return { project: parseProjectData(project), revision: row.revision };
    }

    revision(id: string): number {
        return this.row(id).revision;
    }

    /** Entities changed after `since`, optionally only up to a revision (exclusive). */
    changesSince(id: string, since: number, before = Number.MAX_SAFE_INTEGER): EntityChange[] {
        this.row(id);
        const rows = this.db.prepare('SELECT kind, id, value FROM entities WHERE project_id = ? AND revision > ? AND revision < ? ORDER BY seq').all(id, since, before);
        return (rows as unknown as EntityRow[]).map(toChange);
    }

    /** Stores changes as one revision. With `action` they are logged and can be undone. */
    commit(id: string, changes: EntityChange[], action?: AgentAction): { revision: number; logId: number | null } {
        return this.transaction(() => {
            this.row(id);
            return this.write(id, changes, action);
        });
    }

    /** Runs inside a transaction. */
    private write(projectId: string, changes: EntityChange[], action?: AgentAction): { revision: number; logId: number | null } {
        const select = this.db.prepare('SELECT value FROM entities WHERE project_id = ? AND kind = ? AND id = ?');
        const upsert = this.db.prepare(`
            INSERT INTO entities (project_id, kind, id, value, revision) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (project_id, kind, id) DO UPDATE SET value = excluded.value, revision = excluded.revision
        `);
        const { revision } = this.row(projectId);
        const next = revision + 1;
        const logged: LoggedChange[] = [];
        let written = 0;
        changes.forEach((change) => {
            const value = cleanValue(change);
            const problem = entityValueError(projectId, { ...change, value });
            if (problem) throw new InvalidChangeError(`${change.kind} ${change.id}: ${problem}`);
            const text = value === null ? null : JSON.stringify(value);
            const stored = (select.get(projectId, change.kind, change.id) as { value: string | null } | undefined)?.value ?? null;
            if (stored === text) return;
            upsert.run(projectId, change.kind, change.id, text, next);
            written += 1;
            if (action) logged.push({ kind: change.kind, id: change.id, before: stored === null ? null : JSON.parse(stored), after: value });
            if (change.kind === 'meta') this.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run((value as { name: string }).name, projectId);
        });
        if (written === 0) return { revision, logId: null };

        const now = new Date().toISOString();
        this.db.prepare('UPDATE projects SET revision = ?, modified = ? WHERE id = ?').run(next, now, projectId);
        if (!action) return { revision: next, logId: null };
        const { lastInsertRowid } = this.db
            .prepare('INSERT INTO agent_log (project_id, created, agent, tool, summary, changes) VALUES (?, ?, ?, ?, ?, ?)')
            .run(projectId, now, action.agent, action.tool, action.summary, JSON.stringify(logged));
        return { revision: next, logId: Number(lastInsertRowid) };
    }

    /** Hides the project; its data stays in the database file. */
    remove(id: string): void {
        this.row(id);
        this.db.prepare('UPDATE projects SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    }

    agentLog(id: string, limit = 50): AgentLogEntry[] {
        this.row(id);
        return this.db.prepare(`
            SELECT id, created, agent, tool, summary, json_array_length(changes) AS entities, undone_at AS undoneAt
            FROM agent_log WHERE project_id = ? ORDER BY id DESC LIMIT ?
        `).all(id, limit).map((row) => ({ ...row }) as unknown as AgentLogEntry);
    }

    /**
     * Puts back the values from before an agent call. Entities that were changed again since
     * stay as they are and are reported as conflicts.
     */
    undo(id: string, logId: number): { status: 'undone' | 'partly' | 'conflict' | 'already_undone' | 'not_found'; restored: number; conflicts: string[] } {
        return this.transaction(() => {
            this.row(id);
            const row = this.db.prepare('SELECT changes, undone_at FROM agent_log WHERE project_id = ? AND id = ?').get(id, logId) as { changes: string; undone_at: string | null } | undefined;
            if (!row) return { status: 'not_found' as const, restored: 0, conflicts: [] };
            if (row.undone_at) return { status: 'already_undone' as const, restored: 0, conflicts: [] };
            const select = this.db.prepare('SELECT value FROM entities WHERE project_id = ? AND kind = ? AND id = ?');
            const conflicts: string[] = [];
            const restore: EntityChange[] = [];
            const securities: { change: LoggedChange; stored: Fields }[] = [];
            (JSON.parse(row.changes) as LoggedChange[]).forEach((change) => {
                const stored = (select.get(id, change.kind, change.id) as { value: string | null } | undefined)?.value ?? null;
                const after = change.after === null ? null : JSON.stringify(change.after);
                if (stored === after) restore.push({ kind: change.kind, id: change.id, value: change.before });
                else if (change.kind === 'security' && change.after !== null && stored !== null) securities.push({ change, stored: JSON.parse(stored) as Fields });
                else conflicts.push(`${change.kind} ${change.id}`);
            });
            // Price updates keep writing to securities, which must not block an undo
            securities.forEach(({ change, stored }) => {
                const { id: isin, before } = change;
                if (before === null) {
                    const gone = new Set(restore.flatMap((entity) => (entity.kind === 'ledger' && entity.value === null ? [entity.id] : [])));
                    const booked = this.db.prepare("SELECT id FROM entities WHERE project_id = ? AND kind = 'ledger' AND value ->> 'isin' = ?").all(id, isin) as { id: string }[];
                    if (booked.every((entry) => gone.has(entry.id))) restore.push({ kind: 'security', id: isin, value: null }, { kind: 'prices', id: isin, value: null });
                    return; // still needed by other bookings: stays
                }
                const [old, set] = [before as Fields, change.after as Fields];
                const next = { ...stored };
                const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
                const changed = Object.keys({ ...old, ...set }).filter((key) => !same(old[key], set[key]));
                changed.forEach((key) => {
                    if (!same(stored[key], set[key])) conflicts.push(`security ${isin} ${key}`);
                    else if (old[key] === undefined) delete next[key];
                    else next[key] = old[key];
                });
                if (!same(next, stored)) restore.push({ kind: 'security', id: isin, value: next });
            });
            if (restore.length === 0) return { status: 'conflict' as const, restored: 0, conflicts };
            this.write(id, restore);
            this.db.prepare('UPDATE agent_log SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), logId);
            return { status: conflicts.length > 0 ? 'partly' as const : 'undone' as const, restored: restore.length, conflicts };
        });
    }
}

// One connection per process. Next bundles routes separately, so a module variable would not be shared.
const shared = globalThis as typeof globalThis & { __openfolioDb?: ProjectDb };

/** Path of the database, or null when projects are files on the user's device. */
export const databaseFile = (): string | null => process.env.OPENFOLIO_DB || null;

export const getProjectDb = (): ProjectDb | null => {
    const file = databaseFile();
    if (!file) return null;
    return (shared.__openfolioDb ??= new ProjectDb(file));
};
