"use client";

import React, { useCallback, useEffect, useState } from 'react';
import { Bot, Download } from 'lucide-react';
import { useProjectActions, useProjectStore } from '@/contexts/ProjectContext';
import { NUMBER_LOCALES, type NumberLocale } from '@/lib/format';
import { setLanguagePreference, useLanguagePreference, useT, type LanguagePreference } from '@/lib/i18n';
import { resolveThemePreference, type ThemePreference } from '@/lib/theme';
import { fetchAgentLog, undoAgentCall, type AgentLogItem } from '@/lib/sync/serverSession';
import type { ProjectSettings } from '@/types/domain';
import { useNotifications } from '@/components/ui/notifications';
import { useFormatters } from '@/components/ui/useFormatters';
import { Button, CardHeader, EmptyState, Field, GlassCard, ListRow, Pill, Segmented, SelectInput } from '@/components/ui/primitives';

const THEMES: ThemePreference[] = ['dark', 'light', 'system'];

/** Server storage only: what agents changed, with undo, and a copy of the project as a file. */
const ServerSettings = ({ projectId }: { projectId: string }) => {
    const t = useT();
    const formatters = useFormatters();
    const { notify } = useNotifications();
    const { exportProject, saveProject } = useProjectActions();
    const [entries, setEntries] = useState<AgentLogItem[]>([]);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    // The ledger or a setting changed, maybe by an agent: read the log again
    const project = useProjectStore((state) => state.project);

    const load = useCallback(() => fetchAgentLog(projectId).then((items) => {
        setEntries(items);
        setFailed(false);
    }).catch(() => setFailed(true)), [projectId]);

    useEffect(() => {
        void load();
    }, [load, project]);

    const undo = async (id: number) => {
        setBusy(true);
        try {
            await saveProject(); // own unsent edits first, so they count as newer
            const { status } = await undoAgentCall(projectId, id);
            notify({ tone: status === 'undone' ? 'success' : 'info', title: t.settings.agents.results[status] });
            await saveProject(); // fetches the restored values
            await load();
        } catch (error) {
            notify({ tone: 'error', title: t.services.project.saveFailed, message: error instanceof Error ? error.message : '' });
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <GlassCard>
                <CardHeader title={t.settings.agents.title} />
                <p className="ui-sub">{t.settings.agents.text}</p>
                {entries.length === 0
                    ? <EmptyState icon={<Bot size={22} />} title={failed ? t.settings.agents.loadFailed : t.settings.agents.empty} />
                    : entries.map((entry) => (
                        <ListRow
                            key={entry.id}
                            title={entry.summary}
                            meta={`${entry.agent} · ${formatters.date(entry.created)} · ${formatters.time(entry.created)}`}
                            trailing={entry.undoneAt
                                ? <Pill>{t.settings.agents.undone}</Pill>
                                : <Button size="sm" variant="tonal" disabled={busy} onClick={() => void undo(entry.id)}>{t.settings.agents.undo}</Button>}
                        />
                    ))}
            </GlassCard>
            <GlassCard>
                <CardHeader title={t.settings.export.title} />
                <div className="ui-stack">
                    <p className="ui-sub">{t.settings.export.text}</p>
                    <div><Button icon={<Download size={16} />} onClick={() => void exportProject()}>{t.settings.export.button}</Button></div>
                </div>
            </GlassCard>
        </>
    );
};

/** Settings page: appearance (theme, language, number format) and how returns are calculated. */
export const SettingsContent = () => {
    const t = useT();
    const { updateProject } = useProjectActions();
    const settings = useProjectStore((state) => state.project?.settings);
    const serverProjectId = useProjectStore((state) => (state.storage === 'server' ? state.project?.id : undefined));
    const languagePreference = useLanguagePreference();
    const set = (patch: Partial<ProjectSettings>) => updateProject((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } }));

    // Language names stay in their own language, so they can be found in either
    const languageOptions: { value: LanguagePreference; label: string }[] = [
        { value: 'system', label: t.language.system },
        { value: 'de', label: 'Deutsch' },
        { value: 'en', label: 'English' }
    ];

    return (
        <div className="ui-grid-2" style={{ alignItems: 'start' }}>
            <GlassCard>
                <CardHeader title={t.settings.appearance} />
                <div className="ui-stack">
                    <Field group label={t.language.label} hint={t.language.hint}>
                        <Segmented options={languageOptions} value={languagePreference} onChange={setLanguagePreference} ariaLabel={t.language.label} />
                    </Field>
                    <Field group label={t.theme.label} hint={t.theme.hint}>
                        <Segmented
                            options={THEMES.map((value) => ({ value, label: t.theme[value] }))}
                            value={resolveThemePreference(settings)}
                            onChange={(theme) => set({ theme })}
                            ariaLabel={t.theme.label}
                        />
                    </Field>
                    <Field label={t.settings.numberFormat} hint={t.settings.numberFormatHint}>
                        <SelectInput
                            value={settings?.numberLocale || ''}
                            onChange={(e) => set({ numberLocale: (e.target.value || undefined) as NumberLocale | undefined })}
                        >
                            <option value="">{t.settings.numberFormatAuto}</option>
                            {NUMBER_LOCALES.map((locale) => (
                                <option key={locale} value={locale}>{t.numberLocales[locale]}</option>
                            ))}
                        </SelectInput>
                    </Field>
                </div>
            </GlassCard>

            <GlassCard>
                <CardHeader title={t.settings.performance} />
                <div className="ui-stack">
                    <Field group label={t.settings.method} hint={t.settings.methodHint}>
                        <Segmented
                            options={(['MWR', 'TWR'] as const).map((value) => ({ value, label: t.settings.methods[value] }))}
                            value={settings?.performanceMethod || 'MWR'}
                            onChange={(performanceMethod) => set({ performanceMethod })}
                            ariaLabel={t.settings.method}
                        />
                    </Field>
                    <Field group label={t.settings.smoothing} hint={t.settings.smoothingHint}>
                        <Segmented
                            options={(['1d', '7d', '1m'] as const).map((value) => ({ value, label: t.settings.smoothings[value] }))}
                            value={settings?.performanceSmoothing || '1d'}
                            onChange={(performanceSmoothing) => set({ performanceSmoothing })}
                            ariaLabel={t.settings.smoothing}
                        />
                    </Field>
                </div>
            </GlassCard>

            {serverProjectId && <ServerSettings projectId={serverProjectId} />}
        </div>
    );
};
