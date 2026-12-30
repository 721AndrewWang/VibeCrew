import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { tr } from '../../i18n';
import { closeDoc, openDoc, setComputer, useStore } from '../../store';
import { cx } from '../../utils';
import { confirmDialog } from '../ui';

const EMPTY: string[] = [];
const baseName = (p: string) => p.split('/').pop() || p;

/**
 * The files open in a project's editor, one tab each (the workbench's editor row, or the Files tab's
 * head when the pane is narrow): unsaved ones show a dot, a file a bot just changed flashes, and
 * closing one with unsaved edits asks first. `strip`: in the workbench's editor row, styled as its
 * other editors are; else the Files tab's own row.
 */
export function DocTabs({ projectId, current, strip }: { projectId: string; current: boolean; strip?: boolean }) {
  const docs = useStore((s) => s.openDocs[projectId]);
  const dirty = useStore((s) => s.dirtyDocs[projectId] ?? EMPTY);
  const filesVersion = useStore((s) => s.filesVersion[projectId] || 0);
  const lastChanged = useStore((s) => s.lastChanged[projectId]);
  const [changed, setChanged] = useState<Set<string>>(new Set());
  const seen = useRef(filesVersion);

  // A file changed on disk (a bot's edit): its tab flashes for a moment.
  useEffect(() => {
    if (filesVersion === seen.current) return;
    seen.current = filesVersion;
    const hit = (lastChanged ?? []).filter((p) => docs?.paths.includes(p));
    if (!hit.length) return;
    setChanged(new Set(hit));
    const t = setTimeout(() => setChanged(new Set()), 4000);
    return () => clearTimeout(t);
  }, [filesVersion, lastChanged, docs?.paths]);

  if (!docs?.paths.length) return null;
  const close = async (path: string) => {
    if (
      dirty.includes(path) &&
      !(await confirmDialog({ title: tr('Close {name}?', { name: baseName(path) }), body: tr('Its unsaved changes will be lost.'), ok: tr('Close without saving'), danger: true }))
    )
      return;
    closeDoc(projectId, path);
  };
  return (
    <>
      {docs.paths.map((p) => (
        <CloseableTab
          key={p}
          on={current && docs.active === p}
          title={p}
          name={baseName(p)}
          className={cx(strip && 'comp-tab wb-etab', changed.has(p) && 'changed')}
          labelClass={strip ? 'comp-tab-label' : 'doc-tab-name'}
          dirty={dirty.includes(p)}
          onSelect={() => {
            openDoc(projectId, p);
            setComputer({ tab: 'files' });
          }}
          onClose={() => void close(p)}
        >
          {baseName(p)}
        </CloseableTab>
      ))}
    </>
  );
}

/**
 * One closable tab in an editor row: a click or Enter/Space shows it, its × button or a middle
 * click closes it. Keys pressed on the × are the button's own (Enter there closes, not shows).
 */
export function CloseableTab({
  on,
  title,
  name,
  className,
  labelClass,
  dirty,
  onSelect,
  onClose,
  children,
}: {
  on: boolean;
  title: string;
  /** What the close button says it closes. */
  name: string;
  className?: string;
  labelClass: string;
  dirty?: boolean;
  onSelect: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={on}
      title={title}
      className={cx(className, 'doc-tab', on && 'on')}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      onAuxClick={(e) => {
        if (e.button === 1) onClose();
      }}
    >
      <span className={labelClass}>{children}</span>
      {dirty && <span className="dirty-dot" title={tr('Unsaved')} />}
      <button
        type="button"
        className="doc-tab-x"
        aria-label={tr('Close {name}', { name })}
        title={tr('Close')}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X size={12} />
      </button>
    </div>
  );
}
