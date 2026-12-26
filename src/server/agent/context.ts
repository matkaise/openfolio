import { diffProject } from '@/lib/sync/entities';
import type { ProjectData } from '@/types/domain';
import type { ProjectDb } from '../projectDb';

/** A request the agent can correct; the message is written for it. */
export class ToolError extends Error {}

export interface MutationResult {
    changeId: number | null;
    revision: number;
}

// The last loaded project: an agent usually asks several questions in a row
const cached = new WeakMap<ProjectDb, { id: string; revision: number; project: ProjectData }>();

/** What the tools of one request work with. */
export class AgentContext {
    constructor(readonly db: ProjectDb, private readonly agent: string) {}

    /** The project meant by an optional id; without one there must be exactly one project. */
    projectId(id: string | undefined): string {
        const projects = this.db.list();
        if (id) {
            if (!projects.some((project) => project.id === id)) throw new ToolError(`Unknown projectId "${id}". Use list_projects.`);
            return id;
        }
        if (projects.length === 1) return projects[0].id;
        throw new ToolError(projects.length === 0 ? 'There is no project yet. Create one with create_project.' : 'Several projects exist: pass projectId (see list_projects).');
    }

    load(id: string | undefined): ProjectData {
        const projectId = this.projectId(id);
        const revision = this.db.revision(projectId);
        const known = cached.get(this.db);
        if (known?.id === projectId && known.revision === revision) return known.project;
        const { project } = this.db.load(projectId);
        cached.set(this.db, { id: projectId, revision, project });
        return project;
    }

    /**
     * Applies an edit and logs it. Loading and storing happen without a pause in between, so
     * nothing another writer stores can be lost.
     */
    mutate<T extends object>(id: string | undefined, tool: string, edit: (project: ProjectData) => { project: ProjectData; summary: string; result: T }): T & MutationResult {
        const projectId = this.projectId(id);
        const before = this.load(projectId);
        const { project, summary, result } = edit(before);
        const { revision, logId } = this.db.commit(projectId, diffProject(before, project), { agent: this.agent, tool, summary });
        return { ...result, changeId: logId, revision };
    }

    /** Resolves depots given by id or exact name. */
    portfolioIds(project: ProjectData, wanted: string[] | undefined): string[] {
        return (wanted ?? []).map((value) => {
            const match = project.portfolios.find((portfolio) => portfolio.id === value) ?? project.portfolios.find((portfolio) => portfolio.name.toLowerCase() === value.toLowerCase());
            if (!match) throw new ToolError(`Unknown portfolio "${value}". Known: ${project.portfolios.map((portfolio) => `${portfolio.name} (${portfolio.id})`).join(', ') || 'none'}.`);
            return match.id;
        });
    }
}
