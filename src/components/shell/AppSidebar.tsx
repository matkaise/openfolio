"use client";

import React, { useCallback, useEffect, useState } from 'react';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useT } from '@/lib/i18n';

export type ShellNavItem = { key: string; label: string; icon?: React.ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean | 'true' }>; badge?: string | number };
export type ShellNavGroup = { key: string; label: string; items: ShellNavItem[] };

type Props = {
    groups: ShellNavGroup[];
    /** Items below the groups, separated from the pages (settings). */
    footerItems: ShellNavItem[];
    activeKey: string;
    onNavigate: (key: string) => void;
    /** File status; subscribes to the store itself so status changes do not re-render the shell. */
    renderFileStatus: (collapsed: boolean) => React.ReactNode;
};

const COLLAPSED_STORAGE_KEY = 'openfolio:sidebarCollapsed';

const readCollapsed = (): boolean => {
    try {
        return window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
};

const writeCollapsed = (collapsed: boolean) => {
    try {
        window.localStorage.setItem(COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {
        // Private mode or blocked storage: the choice only lasts for this visit.
    }
};

const hasBadge = (badge: ShellNavItem['badge']) => badge !== undefined && badge !== '' && badge !== 0;

const NavButton = ({ item, active, collapsed, onNavigate }: { item: ShellNavItem; active: boolean; collapsed: boolean; onNavigate: (key: string) => void }) => (
    <button
        type="button"
        onClick={() => onNavigate(item.key)}
        className={active ? 'app-nav-item is-active' : 'app-nav-item'}
        aria-current={active ? 'page' : undefined}
        aria-label={collapsed ? item.label : undefined}
        title={collapsed ? item.label : undefined}
    >
        {item.icon
            ? <item.icon size={19} aria-hidden="true" className="app-nav-icon" />
            : <span className="app-nav-dot" aria-hidden="true" />}
        {!collapsed && <span className="app-nav-label">{item.label}</span>}
        {!collapsed && hasBadge(item.badge) && <span className="app-nav-badge">{item.badge}</span>}
    </button>
);

/** Desktop navigation: logo, grouped pages, settings, file status. Can collapse to an icon rail. */
export const AppSidebar = ({ groups, footerItems, activeKey, onNavigate, renderFileStatus }: Props) => {
    const t = useT();
    const [collapsed, setCollapsed] = useState(false);

    // Read after mount so server and first client render match.
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of a browser-only preference
        setCollapsed(readCollapsed());
    }, []);

    const toggle = useCallback(() => {
        setCollapsed((current) => {
            writeCollapsed(!current);
            return !current;
        });
    }, []);

    const toggleLabel = collapsed ? t.shell.expandSidebar : t.shell.collapseSidebar;
    const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;

    return (
    <aside className={collapsed ? 'app-side is-collapsed' : 'app-side'} aria-label={t.shell.mainNavigation}>
        <div className="app-side-head">
            <div className="app-logo">
                <span className="app-logo-mark" aria-hidden="true">O</span>
                {!collapsed && <span className="app-logo-name">Openfolio</span>}
            </div>
            <button
                type="button"
                className="app-side-toggle"
                onClick={toggle}
                aria-label={toggleLabel}
                aria-expanded={!collapsed}
                title={toggleLabel}
            >
                <ToggleIcon size={19} aria-hidden="true" />
            </button>
        </div>

        <nav className="app-nav">
            {groups.map((group) => (
                <div className="app-nav-group" key={group.key} role="group" aria-label={group.label}>
                    {collapsed
                        ? <span className="app-nav-sep" aria-hidden="true" />
                        : <span className="app-nav-group-label" aria-hidden="true">{group.label}</span>}
                    {group.items.map((item) => (
                        <NavButton key={item.key} item={item} active={item.key === activeKey} collapsed={collapsed} onNavigate={onNavigate} />
                    ))}
                </div>
            ))}
        </nav>

        <div className="app-side-foot">
            <span className="app-side-sep" aria-hidden="true" />
            {footerItems.map((item) => (
                <NavButton key={item.key} item={item} active={item.key === activeKey} collapsed={collapsed} onNavigate={onNavigate} />
            ))}
            {renderFileStatus(collapsed)}
        </div>
    </aside>
    );
};
