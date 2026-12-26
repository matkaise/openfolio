"use client";

import React, { useCallback, useRef, useState } from 'react';
import { Database, FolderOpen, Lock, Plus, ShieldCheck, Sparkles, Trash2, TrendingUp } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { Button, Field, IconButton, IconTile, TextInput } from '@/components/ui/primitives';
import { useFormatters } from '@/components/ui/useFormatters';
import { useProjectActions, useProjectStoreShallow } from '@/contexts/ProjectContext';
import type { ServerProjectInfo } from '@/lib/sync/serverSession';
import { createDemoProject } from '@/lib/demoProject';
import { useNotifications } from '@/components/ui/notifications';
import { useT } from '@/lib/i18n';

type PasswordReason = 'required' | 'invalid';

export const ProjectLauncher = () => {
  const { newProject, openProject, openServerProject, deleteServerProject } = useProjectActions();
  const { storage, serverProjects, storageReady } = useProjectStoreShallow((state) => ({
    storage: state.storage,
    serverProjects: state.serverProjects,
    storageReady: state.storageReady
  }));
  const { notify, confirm } = useNotifications();
  const formatters = useFormatters();
  const t = useT();
  const onServer = storage === 'server';
  const texts = onServer ? { ...t.launcher, ...t.launcher.server } : t.launcher;

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [projectPassword, setProjectPassword] = useState('');
  const [projectPasswordConfirm, setProjectPasswordConfirm] = useState('');

  const [passwordPromptReason, setPasswordPromptReason] = useState<PasswordReason | null>(null);
  const [openPasswordInput, setOpenPasswordInput] = useState('');
  const passwordResolverRef = useRef<((value: string | null) => void) | null>(null);

  const openCreateModal = () => {
    setNewProjectName(t.launcher.defaultName);
    setProjectPassword('');
    setProjectPasswordConfirm('');
    setIsCreateModalOpen(true);
  };

  const closeCreateModal = () => {
    setIsCreateModalOpen(false);
  };

  const submitCreateModal = () => {
    const trimmedName = newProjectName.trim() || t.launcher.defaultName;
    const password = projectPassword;
    const passwordConfirm = projectPasswordConfirm;

    if (password.length > 0 || passwordConfirm.length > 0) {
      if (!password) {
        notify({ tone: 'error', title: t.launcher.passwordMissing });
        return;
      }
      if (password !== passwordConfirm) {
        notify({ tone: 'error', title: t.launcher.passwordMismatch });
        return;
      }

      void newProject({ name: trimmedName, password });
      closeCreateModal();
      return;
    }

    void newProject({ name: trimmedName });
    closeCreateModal();
  };

  const requestPassword = useCallback((reason: PasswordReason): Promise<string | null> => {
    setPasswordPromptReason(reason);
    setOpenPasswordInput('');

    return new Promise((resolve) => {
      passwordResolverRef.current = resolve;
    });
  }, []);

  const resolvePasswordPrompt = (value: string | null) => {
    const resolver = passwordResolverRef.current;
    passwordResolverRef.current = null;
    setPasswordPromptReason(null);
    setOpenPasswordInput('');
    if (resolver) {
      resolver(value);
    }
  };

  const handleOpenProject = () => {
    void openProject({ requestPassword });
  };

  const handleDelete = async ({ id, name }: ServerProjectInfo) => {
    const ok = await confirm({
      title: t.launcher.server.deleteTitle,
      message: t.launcher.server.deleteText(name),
      confirmLabel: t.launcher.server.deleteConfirm,
      tone: 'danger'
    });
    if (ok) await deleteServerProject(id);
  };

  // The storage mode decides what is offered; a remembered project opens without showing this page
  if (!storageReady) return <div className="theme-md3 md3-app ui-launcher" aria-busy="true" />;

  return (
    <div className="theme-md3 md3-app ui-launcher">
      <div className="app-glow app-glow-1" aria-hidden="true" />
      <div className="app-glow app-glow-2" aria-hidden="true" />

      <main className="ui-launcher-card glass">
        <div className="ui-launcher-brand">
          <span className="ui-launcher-mark" aria-hidden="true"><TrendingUp size={28} /></span>
          <h1 className="ui-launcher-title">Openfolio</h1>
          <p className="ui-launcher-sub">{texts.tagline}</p>
        </div>

        <div className="ui-options">
          {serverProjects.map((project) => (
            <div key={project.id} className="ui-option">
              <button type="button" className="ui-option-head" style={{ flex: 1, minWidth: 0 }} onClick={() => void openServerProject(project.id)}>
                <IconTile tone="gain" size={48}><Database size={22} /></IconTile>
                <span className="ui-option-text">
                  <span className="ui-row-title">{project.name}</span>
                  <span className="ui-row-meta">{t.launcher.server.projectMeta(project.bookings, formatters.date(project.modified))}</span>
                </span>
              </button>
              <IconButton label={t.launcher.server.delete(project.name)} onClick={() => void handleDelete(project)}><Trash2 size={18} /></IconButton>
            </div>
          ))}
          <button type="button" className="ui-option" onClick={openCreateModal}>
            <IconTile tone="accent" size={48}><Plus size={22} /></IconTile>
            <span className="ui-option-text">
              <span className="ui-row-title">{t.launcher.createTitle}</span>
              <span className="ui-row-meta">{texts.createText}</span>
            </span>
          </button>
          <button type="button" className="ui-option" onClick={handleOpenProject}>
            <IconTile tone="teal" size={48}><FolderOpen size={22} /></IconTile>
            <span className="ui-option-text">
              <span className="ui-row-title">{texts.openTitle}</span>
              <span className="ui-row-meta">{texts.openText}</span>
            </span>
          </button>
        </div>

        <Button variant="ghost" icon={<Sparkles size={16} />} onClick={() => void newProject({ data: createDemoProject(), fileName: 'Demo.openfolio' })}>
          {t.launcher.demo}
        </Button>

        <p className="ui-launcher-note">
          <ShieldCheck size={14} aria-hidden="true" />
          {texts.privacy}
        </p>
      </main>

      <Modal
        open={isCreateModalOpen}
        onClose={closeCreateModal}
        title={t.launcher.newPortfolio}
        icon={<Plus size={20} />}
        footer={(
          <>
            <Button variant="ghost" onClick={closeCreateModal}>{t.common.cancel}</Button>
            <Button type="submit" form="create-project" variant="primary">{t.common.create}</Button>
          </>
        )}
      >
        <form id="create-project" className="ui-stack" onSubmit={(e) => { e.preventDefault(); submitCreateModal(); }}>
          <Field label={t.launcher.projectName}>
            <TextInput value={newProjectName} onChange={(e) => setNewProjectName(e.target.value)} placeholder={t.launcher.defaultName} autoFocus />
          </Field>
          {!onServer && (
            <div className="ui-info-card">
              <div className="ui-row" style={{ padding: 0, marginBottom: 12 }}>
                <span className="ui-row-lead"><IconTile tone="accent" size={36}><Lock size={16} /></IconTile></span>
                <span className="ui-row-main">
                  <span className="ui-row-title">{t.launcher.encryptionTitle}</span>
                  <span className="ui-row-meta">{t.launcher.encryptionText}</span>
                </span>
              </div>
              <div className="ui-grid-2">
                <Field label={t.launcher.password}>
                  <TextInput type="password" autoComplete="new-password" value={projectPassword} onChange={(e) => setProjectPassword(e.target.value)} />
                </Field>
                <Field label={t.launcher.confirmPassword}>
                  <TextInput type="password" autoComplete="new-password" value={projectPasswordConfirm} onChange={(e) => setProjectPasswordConfirm(e.target.value)} />
                </Field>
              </div>
            </div>
          )}
        </form>
      </Modal>

      <Modal
        open={Boolean(passwordPromptReason)}
        onClose={() => resolvePasswordPrompt(null)}
        size="sm"
        title={t.launcher.enterPassword}
        subtitle={passwordPromptReason === 'invalid' ? t.launcher.wrongPassword : t.launcher.encrypted}
        icon={<Lock size={20} />}
        footer={(
          <>
            <Button variant="ghost" onClick={() => resolvePasswordPrompt(null)}>{t.common.cancel}</Button>
            <Button type="submit" form="open-password" variant="primary">{t.common.open}</Button>
          </>
        )}
      >
        <form id="open-password" onSubmit={(e) => { e.preventDefault(); resolvePasswordPrompt(openPasswordInput); }}>
          <Field label={t.launcher.password}>
            <TextInput type="password" autoComplete="current-password" value={openPasswordInput} onChange={(e) => setOpenPasswordInput(e.target.value)} autoFocus aria-invalid={passwordPromptReason === 'invalid'} />
          </Field>
        </form>
      </Modal>
    </div>
  );
};
