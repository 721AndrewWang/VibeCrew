import { AtSign, ChartLine, ChevronRight, File, FileCode2, FileText, Folder, FolderOpen, Globe, PanelLeft, RefreshCw, Save, Table2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Chat, Project } from '../../../../shared/types';
import { ApiError, api, type FileContent, type TreeEntry } from '../../api';
import { tr } from '../../i18n';
import { addAttachment, attachmentId, closeDoc, docDraft, openDoc, setComputer, setDirtyDocs, setDocDraft, textHash, toast, updatePreview, useStore } from '../../store';
import { cx, fmtBytes } from '../../utils';
import { Glyph } from '../ui';
import type { PickedChart } from './ChartView';
import { CodeEditor } from './CodeEditor';
import { DocPreview } from './DocPreview';
import { DocTabs } from './DocTabs';
import { CsvTable, SheetPreview } from './SheetPreview';
import type { PickedCells } from './sheetSelection';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|ico|bmp)$/i;
/** Shown as page images by the server (server/docPreview), not as text. */
const DOC_EXT = /\.(docx|pptx|pdf)$/i;
const SHEET_EXT = /\.xlsx$/i;
/** Text, but shown as a table unless the user asks for the text. */
const CSV_EXT = /\.(csv|tsv)$/i;

function fileIcon(name: string) {
  if (/\.(html?|vue|svelte|astro)$/i.test(name)) return <Globe size={14} className="fi html" />;
  if (/\.(css|scss|less)$/i.test(name)) return <FileCode2 size={14} className="fi css" />;
  if (/\.(m?[jt]sx?)$/i.test(name)) return <FileCode2 size={14} className="fi js" />;
  if (/\.json$/i.test(name)) return <FileCode2 size={14} className="fi json" />;
  return <File size={14} className="fi" />;
}

type Doc = { file: FileContent | null; text: string; dirty: boolean };
const NO_PATHS: string[] = [];

/** `treeSlot`: where the file tree goes instead of beside the editor (the workbench's Explorer). */
export function FilesTab({ chat, project, active, treeSlot }: { chat: Chat; project: Project; active: boolean; treeSlot?: HTMLElement | null }) {
  const filesVersion = useStore((s) => s.filesVersion[project.id] || 0);
  const lastChanged = useStore((s) => s.lastChanged[project.id]);
  const openReq = useStore((s) => s.openFile);
  const [children, setChildren] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['']));
  // The open files (tabs, kept in the store), each with its text and whether it has unsaved edits.
  const od = useStore((s) => s.openDocs[project.id]);
  const paths = od?.paths ?? NO_PATHS;
  const openPath = od?.active ?? null;
  const [docs, setDocs] = useState<Record<string, Doc>>({});
  const loading = useRef(new Set<string>());
  /** Each file's latest read: an older one coming back later is dropped. */
  const reads = useRef<Record<string, number>>({});
  const docsNow = useRef(docs);
  docsNow.current = docs;
  /** Files asked for by a link (a bot's message): one that isn't there says so. */
  const asked = useRef(new Set<string>());
  /** When each file was last saved here: the change on disk that follows is ours, not news. */
  const savedAt = useRef<Record<string, number>>({});
  const doc = openPath ? docs[openPath] : undefined;
  const file = doc?.file ?? null;
  const text = doc?.text ?? '';
  const dirty = !!doc?.dirty;
  const patchDoc = useCallback((path: string, patch: Partial<Doc>) => setDocs((d) => ({ ...d, [path]: { ...(d[path] ?? { file: null, text: '', dirty: false }), ...patch } })), []);
  const [saving, setSaving] = useState(false);
  const [treeOpen, setTreeOpen] = useState(true);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  /** Bumped when the open document changes on disk, so its preview loads again. */
  const [docVersion, setDocVersion] = useState(0);
  /** How a CSV file is shown; kept from one file to the next. */
  const [csvView, setCsvView] = useState<'table' | 'text' | 'chart'>('table');
  /** A line to show in the open file, from an "open at line" request (a stack frame in the Tests tab). */
  const [goto, setGoto] = useState<{ path: string; line: number; nonce: number } | undefined>();
  const loaded = useRef(false);

  const loadDir = useCallback(
    async (dir: string) => {
      try {
        const list = await api.tree(project.id, dir);
        setChildren((c) => ({ ...c, [dir]: list }));
      } catch (e) {
        if (dir === '') toast(tr('Failed to load file list'), (e as Error).message, 'error');
      }
    },
    [project.id],
  );

  /**
   * Reads a file from disk into its tab. First read: unsaved edits kept from before (another view,
   * a reload) come back over it. Read again (`again`, changed on disk): only while it has none.
   */
  const load = useCallback(
    async (path: string, again = false) => {
      if (IMAGE_EXT.test(path) || DOC_EXT.test(path) || SHEET_EXT.test(path)) {
        setDocs((d) => ({ ...d, [path]: { file: { path, binary: true, size: 0 }, text: '', dirty: false } }));
        return;
      }
      if (!again && loading.current.has(path)) return;
      loading.current.add(path);
      const n = (reads.current[path] ?? 0) + 1;
      reads.current[path] = n;
      try {
        const f = await api.file(project.id, path);
        if (reads.current[path] !== n) return;
        asked.current.delete(path);
        const body = f.content ?? '';
        // Unsaved edits kept from before come back over a file read for the first time (or after a
        // failed read), unless it can't be edited here now (grown too large, binary).
        const draft = f.content !== undefined ? docDraft(project.id, path) : undefined;
        const back = !docsNow.current[path]?.file && draft && draft.text !== body ? draft : undefined;
        // Typed into since the read began: the edits stay.
        setDocs((d) => (d[path]?.dirty ? d : { ...d, [path]: { file: f, text: back?.text ?? body, dirty: !!back } }));
        if (back && back.base !== textHash(body)) toast(tr('{path} changed since your unsaved edits', { path }), tr('Your edits are kept; saving them replaces what is on disk now.'), 'warn');
      } catch (e) {
        if (reads.current[path] !== n) return;
        const missing = e instanceof ApiError && e.status === 404 && /file not found/i.test(e.message);
        const draft = docDraft(project.id, path);
        if (missing && draft && !docsNow.current[path]?.file) {
          // Gone, with unsaved edits: they stay, as a new file saving puts back.
          setDocs((d) => ({ ...d, [path]: { file: { path, content: '', size: 0 }, text: draft.text, dirty: true } }));
          toast(tr("{path} isn't there any more", { path }), tr('Your unsaved edits are kept; saving puts the file back.'), 'warn');
        } else if (missing) {
          // Gone (renamed, deleted): its tab goes, quietly unless it was just asked for.
          if (asked.current.delete(path)) toast(tr("{path} isn't there", { path }), undefined, 'error');
          closeDoc(project.id, path);
        } else {
          toast(tr("Couldn't open {path}", { path }), (e as Error).message, 'error');
          setDocs((d) => (d[path] ? d : { ...d, [path]: { file: null, text: '', dirty: false } }));
        }
      } finally {
        if (reads.current[path] === n) loading.current.delete(path);
      }
    },
    [project.id],
  );
  const openFile = (path: string) => openDoc(project.id, path);

  // Each open file read once; a closed one forgotten (with its edits: closing asked first).
  useEffect(() => {
    for (const p of paths) if (!docs[p]) void load(p);
    if (Object.keys(docs).some((p) => !paths.includes(p))) setDocs((d) => Object.fromEntries(Object.entries(d).filter(([p]) => paths.includes(p))));
  }, [paths, docs, load]);

  // Which open files have unsaved edits: their tabs say so, and the edits are kept outside the editor.
  useEffect(() => {
    for (const p of paths) {
      const d = docs[p];
      if (d?.file) setDocDraft(project.id, p, d.dirty ? d.text : undefined, d.file.content ?? '');
    }
    setDirtyDocs(
      project.id,
      paths.filter((p) => docs[p]?.dirty),
    );
  }, [project.id, paths, docs]);

  // First load when the tab is shown.
  useEffect(() => {
    if (!active || loaded.current) return;
    loaded.current = true;
    void loadDir('');
  }, [active, loadDir]);

  // Files changed on disk: refresh listings and the open file.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload what is shown when files change on disk
  useEffect(() => {
    if (!loaded.current || !filesVersion) return;
    for (const dir of Object.keys(children)) if (dir === '' || expanded.has(dir)) void loadDir(dir);
    if (lastChanged?.length) {
      setFlash(new Set(lastChanged));
      const t = setTimeout(() => setFlash(new Set()), 2500);
      // Every open file changed on disk is read again, unless it has unsaved edits.
      for (const p of lastChanged.filter((c) => paths.includes(c))) {
        if (DOC_EXT.test(p) || SHEET_EXT.test(p)) setDocVersion((v) => v + 1);
        else if (CSV_EXT.test(p)) {
          // A CSV the server reads (large, or not UTF-8) loads again by version; one read here, by its text.
          setDocVersion((v) => v + 1);
          if (!docs[p]?.dirty) void load(p, true);
        } else if (!docs[p]?.dirty) void load(p, true);
        else if (Date.now() - (savedAt.current[p] ?? 0) > 3000) toast(tr('{path} changed on disk', { path: p }), tr('Your unsaved edits are kept; saving them replaces the change.'), 'warn');
      }
      return () => clearTimeout(t);
    }
  }, [filesVersion]);

  // "Open this file" requests from chat messages.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each request carries a new nonce
  useEffect(() => {
    if (!openReq || openReq.projectId !== project.id) return;
    const parts = openReq.path.split('/');
    const dirs = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
    loaded.current = true;
    void loadDir('');
    for (const d of dirs) void loadDir(d);
    setExpanded((e) => new Set([...e, ...dirs]));
    setGoto(openReq.line ? { path: openReq.path, line: openReq.line, nonce: openReq.nonce } : undefined);
    // Open already: its tab comes forward, edits and all.
    if (!paths.includes(openReq.path)) asked.current.add(openReq.path);
    openFile(openReq.path);
  }, [openReq?.nonce]);

  const toggle = (dir: string) => {
    const next = new Set(expanded);
    if (next.has(dir)) next.delete(dir);
    else {
      next.add(dir);
      if (!children[dir]) void loadDir(dir);
    }
    setExpanded(next);
  };

  const save = async (path = openPath) => {
    if (!path || !docs[path]?.dirty) return;
    setSaving(true);
    try {
      const body = docs[path]?.text ?? '';
      savedAt.current[path] = Date.now();
      await api.saveFile(project.id, path, body);
      savedAt.current[path] = Date.now();
      setDocs((d) => (d[path]?.file ? { ...d, [path]: { ...d[path], file: { ...(d[path].file as FileContent), content: body }, dirty: d[path].text !== body } } : d));
    } catch (e) {
      toast(tr('Save failed'), (e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const renderDir = (dir: string, depth: number) =>
    (children[dir] || []).map((e) => (
      <div key={e.path}>
        <button
          className={cx('tree-row', e.type, openPath === e.path && 'on', e.heavy && 'heavy', flash.has(e.path) && 'flash')}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => {
            if (e.type === 'dir') return toggle(e.path);
            openFile(e.path);
            // From the workbench's Explorer: the Files editor comes forward, as an editor's would.
            if (treeSlot) setComputer({ tab: 'files' });
          }}
          title={e.path}
        >
          {e.type === 'dir' ? (
            <>
              <ChevronRight size={12} className={cx('chev', expanded.has(e.path) && 'open')} />
              {expanded.has(e.path) ? <FolderOpen size={14} className="fi dir" /> : <Folder size={14} className="fi dir" />}
            </>
          ) : (
            <>
              <span style={{ width: 12 }} />
              {fileIcon(e.name)}
            </>
          )}
          <span className="tree-name">{e.name}</span>
        </button>
        {e.type === 'dir' && expanded.has(e.path) && renderDir(e.path, depth + 1)}
      </div>
    ));

  const isHtml = openPath && /\.html?$/i.test(openPath);
  const isCsv = !!openPath && CSV_EXT.test(openPath);
  const shownFile = openPath && file && file.path === openPath ? file : null;
  // The browser gets only UTF-8 text up to 2 MB; the server reads the rest for the table
  // (server/csvPreview). Text with characters the browser couldn't decode (a GB18030 or
  // Windows-1252 file) gets no text view: saving it would write the lost characters back as "�".
  const csvOnServer = isCsv && !!shownFile && (shownFile.content === undefined || shownFile.content.includes('\uFFFD'));
  const csvHasText = isCsv && !!shownFile && !csvOnServer;
  const csvTable = isCsv && !!shownFile && (csvView !== 'text' || !csvHasText);
  const asChart = csvView === 'chart';
  const pickChart = (path: string, c: PickedChart, sheet?: string) => {
    addAttachment(chat.id, { kind: 'chart', id: attachmentId(), path, ...(sheet && { sheet }), ...c });
    toast(tr('Chart attached'), `${path} · ${tr('{ys} by {x}', { ys: c.ys.join(', '), x: c.x })}`, 'success');
  };
  const pickCells = (path: string, { sheet, range, rows, cut }: PickedCells) => {
    addAttachment(chat.id, { kind: 'cells', id: attachmentId(), path, sheet, range, rows, ...(cut && { cut }) });
    const cells = `${path} · ${sheet}!${range}`;
    toast(tr('Cells attached'), cut ? tr('{cells} (first part only)', { cells }) : cells, 'success');
  };

  const tree = (
    <div className="tree">
      <div className="tree-head">
        <span className="tree-title" title={project.path}>
          {project.name}
        </span>
        <button className="icon-btn sm" title={tr('Refresh')} onClick={() => void loadDir('')}>
          <RefreshCw size={13} />
        </button>
      </div>
      <div className="tree-body">{renderDir('', 0)}</div>
    </div>
  );

  return (
    <div className={cx('files', (!treeOpen || treeSlot) && 'tree-hidden')}>
      {treeSlot ? createPortal(tree, treeSlot) : tree}
      <div
        className="editor-pane"
        onKeyDown={(e) => {
          // The editor saves on Ctrl/⌘+S itself; with a CSV shown as a table it is not there to.
          if (csvTable && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            void save();
          }
        }}
      >
        <div className="editor-head">
          {!treeSlot && (
            <button className="icon-btn sm" title={treeOpen ? tr('Hide file tree') : tr('Show file tree')} onClick={() => setTreeOpen(!treeOpen)}>
              <PanelLeft size={14} />
            </button>
          )}
          {/* Narrow, the open files are tabs here; in the workbench they are its editor tabs, and this names the file. */}
          {treeSlot ? (
            <span className="editor-path">{openPath || tr('Select a file')}</span>
          ) : paths.length ? (
            <div className="doc-tabs-row" role="tablist" aria-label={tr('Open files')}>
              <DocTabs projectId={project.id} current />
            </div>
          ) : (
            <span className="editor-path">{tr('Select a file')}</span>
          )}
          <span className="spacer" />
          {openPath && (
            <>
              {isHtml && (
                <button
                  className="btn sm ghost"
                  title={tr('Open this page in the browser')}
                  onClick={() => {
                    updatePreview(project.id, { navigate: { path: '/' + openPath, nonce: Date.now() } });
                    setComputer({ tab: 'browser' });
                  }}
                >
                  <Globe size={13} /> {tr('Preview')}
                </button>
              )}
              {(isCsv || (openPath && SHEET_EXT.test(openPath))) && (
                <div className="seg" role="group" aria-label={tr('Show as')}>
                  <button
                    type="button"
                    className={cx('btn sm ghost', (csvView === 'table' || (csvView === 'text' && !csvHasText)) && 'on')}
                    aria-pressed={csvView === 'table' || (csvView === 'text' && !csvHasText)}
                    onClick={() => setCsvView('table')}
                  >
                    <Table2 size={13} /> {tr('Table')}
                  </button>
                  <button type="button" className={cx('btn sm ghost', csvView === 'chart' && 'on')} aria-pressed={csvView === 'chart'} onClick={() => setCsvView('chart')}>
                    <ChartLine size={13} /> {tr('Chart')}
                  </button>
                  {csvHasText && (
                    <button type="button" className={cx('btn sm ghost', csvView === 'text' && 'on')} aria-pressed={csvView === 'text'} onClick={() => setCsvView('text')}>
                      <FileText size={13} /> {tr('Text')}
                    </button>
                  )}
                </div>
              )}
              <button
                className="btn sm ghost"
                title={tr('Attach this file to the input as context')}
                onClick={() => {
                  addAttachment(chat.id, { kind: 'file', id: attachmentId(), path: openPath });
                  toast(tr('File attached'), openPath, 'success');
                }}
              >
                <AtSign size={13} /> {tr('Mention')}
              </button>
              <button className="btn sm" disabled={!dirty || saving} onClick={() => void save()} title={tr('Save (Ctrl/⌘+S)')}>
                <Save size={13} /> {tr('Save')}
              </button>
            </>
          )}
        </div>
        <div className="editor-body">
          {!openPath && (
            <div className="empty">
              <div className="big">
                <Glyph emoji="📄" size={26} />
              </div>
              <p>{tr('Pick a file on the left to view or edit. This refreshes automatically when a bot changes the file.')}</p>
            </div>
          )}
          {openPath && file && file.path === openPath && IMAGE_EXT.test(openPath) && (
            <div className="image-view">
              <img src={`${api.rawUrl(project.id, openPath)}&v=${filesVersion}`} alt={openPath} />
            </div>
          )}
          {openPath && file && file.path === openPath && DOC_EXT.test(openPath) && (
            <DocPreview
              key={`${project.id}:${openPath}`}
              projectId={project.id}
              path={openPath}
              version={docVersion}
              onPick={(page, info) => {
                addAttachment(chat.id, { kind: 'docpage', id: attachmentId(), path: openPath, page, pages: info.totalPages, key: info.key });
                toast(tr('Page attached'), `${openPath} · ${tr('page {n}', { n: page })}`, 'success');
              }}
            />
          )}
          {openPath && file && file.path === openPath && SHEET_EXT.test(openPath) && (
            <SheetPreview
              key={`${project.id}:${openPath}`}
              projectId={project.id}
              path={openPath}
              version={docVersion}
              onPick={(cells) => pickCells(openPath, cells)}
              chart={asChart ? { onAttach: (c, sheet) => pickChart(openPath, c, sheet) } : undefined}
            />
          )}
          {openPath &&
            csvTable &&
            (csvOnServer ? (
              <SheetPreview
                key={`${project.id}:${openPath}`}
                projectId={project.id}
                path={openPath}
                version={docVersion}
                empty={tr('This file is empty.')}
                onPick={(cells) => pickCells(openPath, cells)}
                chart={asChart ? { onAttach: (c) => pickChart(openPath, c) } : undefined}
              />
            ) : (
              <CsvTable
                key={`${project.id}:${openPath}`}
                text={text}
                path={openPath}
                unsaved={dirty}
                onPick={(cells) => pickCells(openPath, cells)}
                chart={asChart ? { onAttach: (c) => pickChart(openPath, c) } : undefined}
              />
            ))}
          {openPath && file && file.path === openPath && !IMAGE_EXT.test(openPath) && !DOC_EXT.test(openPath) && !SHEET_EXT.test(openPath) && !isCsv && (file.binary || file.tooLarge) && (
            <div className="empty">
              <p>{file.tooLarge ? tr('File too large ({size}) to open here.', { size: fmtBytes(file.size) }) : tr('This is a binary file and cannot be shown as text.')}</p>
            </div>
          )}
          {openPath && doc && !doc.file && (
            <div className="empty">
              <p>{tr("Couldn't open this file.")}</p>
              <button className="btn sm" onClick={() => void load(openPath, true)}>
                {tr('Try again')}
              </button>
            </div>
          )}
          {/* One editor per open text file, kept while its tab is open: its undo history and place stay. */}
          {paths.map((p) => {
            const d = docs[p];
            if (!d?.file || d.file.path !== p || d.file.content === undefined) return null;
            if (CSV_EXT.test(p) && (p !== openPath || csvTable)) return null;
            return (
              <div key={p} className={cx('doc-editor', p !== openPath && 'hidden')} data-path={p}>
                <CodeEditor
                  path={p}
                  value={d.text}
                  onChange={(v) => patchDoc(p, { text: v, dirty: v !== d.file?.content })}
                  onSave={() => void save(p)}
                  goto={goto?.path === p ? goto : undefined}
                  onGoto={() => setGoto(undefined)}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
