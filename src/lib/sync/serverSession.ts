import { parseProjectData } from '@/lib/schemas/project';
import type { ProjectData } from '@/types/domain';
import { applyChanges, diffProject, entityKey, projectFromEntities, withoutBrokerSecrets, type EntityChange } from './entities';

// The browser's side of the server storage: which revision it knows, and what it still has
// to send. Edits go out as changed entities; the answer carries what agents or other
// browser windows changed in the meantime.

export interface ServerProjectInfo {
    id: string;
    name: string;
    modified: string;
    bookings: number;
}

export interface AgentLogItem {
    id: number;
    created: string;
    agent: string;
    tool: string;
    summary: string;
    entities: number;
    undoneAt: string | null;
}

export type UndoStatus = 'undone' | 'partly' | 'conflict' | 'already_undone' | 'not_found';

const request = async <T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> => {
    const res = await fetch(path, {
        method: init.method ?? 'GET',
        cache: 'no-store',
        headers: { 'X-Requested-With': 'openfolio', ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
    });
    if (!res.ok) {
        const answer = await res.json().catch(() => null) as { message?: string } | null;
        throw new Error(answer?.message || `HTTP ${res.status}`);
    }
    return await res.json() as T;
};

const projectPath = (id: string) => `/api/projects/${encodeURIComponent(id)}`;

export const fetchServerStorage = () => request<{ storage: 'file' | 'server'; projects: ServerProjectInfo[] }>('/api/projects');
export const deleteServerProject = (id: string) => request<unknown>(projectPath(id), { method: 'DELETE' });
export const fetchAgentLog = (id: string) => request<{ entries: AgentLogItem[] }>(`${projectPath(id)}/agent-log`).then(({ entries }) => entries);
export const undoAgentCall = (id: string, logId: number) => request<{ status: UndoStatus }>(`${projectPath(id)}/agent-log`, { method: 'POST', body: { undo: logId } });

export class ServerSession {
    private constructor(readonly id: string, private revision: number, private base: ProjectData) {}

    static async open(id: string): Promise<{ session: ServerSession; project: ProjectData }> {
        const { revision, changes } = await request<{ revision: number; changes: EntityChange[] }>(projectPath(id));
        const project = parseProjectData(projectFromEntities(changes.filter((change) => change.value !== null), new Date().toISOString()));
        return { session: new ServerSession(id, revision, project), project };
    }

    /** Stores a new project. The server may give it another id (the file was taken over before). */
    static async create(data: ProjectData): Promise<{ session: ServerSession; project: ProjectData }> {
        const project = withoutBrokerSecrets(data);
        const { id, revision } = await request<{ id: string; revision: number }>('/api/projects', { method: 'POST', body: project });
        const stored = { ...project, id };
        return { session: new ServerSession(id, revision, stored), project: stored };
    }

    /**
     * Sends the edits of `current` and fetches those of others. Returns a function that brings
     * them into the project as it is by then: edits made during the request win.
     */
    async exchange(current: ProjectData): Promise<(latest: ProjectData) => ProjectData> {
        const own = diffProject(this.base, withoutBrokerSecrets(current));
        const { revision, changes } = own.length > 0
            ? await request<{ revision: number; changes: EntityChange[] }>(projectPath(this.id), { method: 'PATCH', body: { baseRevision: this.revision, changes: own } })
            : await request<{ revision: number; changes: EntityChange[] }>(`${projectPath(this.id)}?since=${this.revision}`);
        this.revision = revision;
        this.base = applyChanges(own.length > 0 ? withoutBrokerSecrets(current) : this.base, changes);
        return (latest) => {
            const edited = new Set(diffProject(current, latest).map(entityKey));
            return applyChanges(latest, changes.filter((change) => !edited.has(entityKey(change))));
        };
    }
}
