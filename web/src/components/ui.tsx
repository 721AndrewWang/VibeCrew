import {
  Accessibility,
  AlarmClock,
  Bandage,
  Bell,
  BookOpen,
  Bot as BotIcon,
  Brain,
  Brush,
  Bug,
  Camera,
  ChartColumn,
  CircleStop,
  ClipboardCheck,
  Cloud,
  CodeXml,
  Coffee,
  Compass,
  Database,
  Dices,
  Drama,
  Eye,
  Feather,
  FileText,
  Flag,
  Flame,
  FlaskConical,
  FolderOpen,
  FolderSearch,
  Gamepad2,
  GitBranch,
  Globe,
  Hammer,
  Hand,
  Heart,
  Image as ImageIcon,
  KeyRound,
  Laptop,
  LayoutDashboard,
  Leaf,
  Lightbulb,
  ListChecks,
  Lock,
  type LucideIcon,
  Map as MapIcon,
  Megaphone,
  MessageCircle,
  Microscope,
  Moon,
  MousePointerClick,
  Music,
  NotebookPen,
  Package,
  Palette,
  Pencil,
  PenLine,
  Puzzle,
  Rocket,
  Ruler,
  ScrollText,
  Search,
  Server,
  Settings2,
  Shield,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Star,
  Stethoscope,
  Tag,
  Target,
  Terminal,
  TriangleAlert,
  Users,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { type LogoId, logoOf } from '../../../shared/logos';
import type { Bot, BotStatus } from '../../../shared/types';
import { tr } from '../i18n';
import { dismissToast, openChat, useStore } from '../store';
import { cx } from '../utils';

// ---------------------------------------------------------------- avatars

/** Line icons standing in for emoji: the bots' avatars in the black / white / grey look, and the UI's own icons. */
const EMOJI_ICONS: Record<string, LucideIcon> = {
  '🤖': BotIcon,
  '🧭': Compass,
  '🎨': Palette,
  '🖌': Brush,
  '💅': Brush,
  '⚙': Settings2,
  '🧪': FlaskConical,
  '🔬': Microscope,
  '🔍': Search,
  '🔎': Search,
  '👀': Eye,
  '✨': Sparkles,
  '✍': PenLine,
  '🖊': PenLine,
  '✏': Pencil,
  '📝': NotebookPen,
  '📓': NotebookPen,
  '🪶': Feather,
  '🛠': Wrench,
  '🔧': Wrench,
  '🔨': Hammer,
  '🚀': Rocket,
  '🧠': Brain,
  '💭': Brain,
  '📊': ChartColumn,
  '📈': ChartColumn,
  '🐛': Bug,
  '🔒': Lock,
  '🔐': Lock,
  '🔑': KeyRound,
  '🛡': Shield,
  '⚡': Zap,
  '🌐': Globe,
  '🌍': Globe,
  '📱': Smartphone,
  '💡': Lightbulb,
  '🎯': Target,
  '📦': Package,
  '💬': MessageCircle,
  '💻': Laptop,
  '🧑‍💻': Laptop,
  '👨‍💻': Laptop,
  '👩‍💻': Laptop,
  '📐': Ruler,
  '🧩': Puzzle,
  '📚': BookOpen,
  '📖': BookOpen,
  '🗺': MapIcon,
  '☁': Cloud,
  '🔥': Flame,
  '⭐': Star,
  '🌟': Star,
  '🎮': Gamepad2,
  '👾': Gamepad2,
  '🗄': Database,
  '💾': Database,
  '🖥': Server,
  '⌨': Terminal,
  '▶': SquareTerminal,
  '📟': ScrollText,
  '⏹': CircleStop,
  '📋': ClipboardCheck,
  '✅': ListChecks,
  '📣': Megaphone,
  '📢': Megaphone,
  '❤': Heart,
  '☕': Coffee,
  '🌿': Leaf,
  '🍃': Leaf,
  '🎵': Music,
  '🎶': Music,
  '🧱': LayoutDashboard,
  '💠': CodeXml,
  '🗂': FolderSearch,
  '📁': FolderOpen,
  '📂': FolderOpen,
  '📄': FileText,
  '🧑‍🚀': Users,
  '👥': Users,
  '📸': Camera,
  '🩺': Stethoscope,
  '🖱': MousePointerClick,
  '🔔': Bell,
  '✋': Hand,
  '🌙': Moon,
  '♿': Accessibility,
  '🖼': ImageIcon,
  '🎭': Drama,
  '🐙': GitBranch,
  '⏰': AlarmClock,
  '⚠': TriangleAlert,
  '🏷': Tag,
  '🩹': Bandage,
  '🏁': Flag,
  '🎲': Dices,
};

const lineIcon = (emoji?: string): LucideIcon | undefined => EMOJI_ICONS[(emoji || '').replace(/\uFE0F/g, '')];

/** An emoji used as an icon, drawn as the matching line icon (or the emoji itself, greyed in the black / white / grey look). */
export function Glyph({ emoji, size = 15, className }: { emoji?: string; size?: number; className?: string }) {
  const Icon = lineIcon(emoji);
  if (Icon) return <Icon className={cx('glyph', className)} size={size} strokeWidth={1.75} aria-hidden />;
  return <span className={cx('glyph glyph-emoji', className)}>{emoji}</span>;
}

/** The line icon for an emoji, or the name's first letter. */
function MonoGlyph({ emoji, name, size }: { emoji?: string; name?: string; size: number }) {
  const Icon = lineIcon(emoji || '🤖');
  if (Icon) return <Icon size={Math.round(size * 0.5)} strokeWidth={1.75} />;
  return <span style={{ fontSize: Math.round(size * 0.44) }}>{[...(name || '?')][0].toUpperCase()}</span>;
}

export function Avatar({ bot, size = 36, status }: { bot?: Pick<Bot, 'emoji' | 'color' | 'name'> | null; size?: number; status?: BotStatus }) {
  const tone = !status || status.state === 'idle' ? null : status.state === 'waiting' ? 'orange' : status.state === 'error' ? 'red' : status.state === 'queued' ? 'blue' : 'green';
  const color = bot?.color || '#8e8e93';
  // Both looks are rendered; styles/base.css shows the emoji on the bot's colour, or (black / white /
  // grey, the default) a line icon on a neutral disc.
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.52, '--av': `linear-gradient(145deg, ${color}, ${shade(color)})` } as CSSProperties} title={bot?.name}>
      <span className="av-emoji">{bot?.emoji || '🤖'}</span>
      <span className="av-mono" aria-hidden>
        <MonoGlyph emoji={bot?.emoji} name={bot?.name} size={size} />
      </span>
      {tone && <span className={cx('status', 'dot', tone, status?.state !== 'error' && 'pulse')} />}
    </span>
  );
}

/**
 * The Crew logo chosen in Settings → Appearance (or the one given), drawn in the theme's logo colours
 * (black / white by default, or the accent).
 */
export function Logo({ size = 26, className, id }: { size?: number; className?: string; id?: LogoId }) {
  const chosen = useStore((s) => s.settings.logo);
  return (
    <svg className={cx('logo', className)} width={size} height={size} viewBox="0 0 128 128" aria-hidden>
      <rect width="128" height="128" rx="28" style={{ fill: 'var(--logo-bg)' }} />
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the glyph is a constant from shared/logos */}
      <g style={{ color: 'var(--logo-fg)' }} dangerouslySetInnerHTML={{ __html: logoOf(id || chosen).glyph }} />
    </svg>
  );
}

function shade(hex: string) {
  const m = hex.match(/^#?([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const f = (v: number) => Math.max(0, Math.round(v * 0.72));
  return `rgb(${f(n >> 16)}, ${f((n >> 8) & 255)}, ${f(n & 255)})`;
}

export function GroupAvatar({ bots, size = 40 }: { bots: Bot[]; size?: number }) {
  const list = bots.slice(0, 3);
  if (list.length <= 1) return <Avatar bot={list[0]} size={size} />;
  const small = Math.round(size * 0.62);
  const pos =
    list.length === 2
      ? [
          { left: 0, top: 0 },
          { left: size - small, top: size - small },
        ]
      : [
          { left: (size - small) / 2, top: 0 },
          { left: 0, top: size - small },
          { left: size - small, top: size - small },
        ];
  return (
    <span className="avatar-stack" style={{ width: size, height: size }}>
      {list.map((b, i) => (
        <span key={b.id} style={{ position: 'absolute', ...pos[i] }}>
          <Avatar bot={b} size={small} />
        </span>
      ))}
    </span>
  );
}

// ---------------------------------------------------------------- modal

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

/** Tab cycles inside a dialog instead of wandering into the page behind it. */
export function keepTabInside(e: ReactKeyboardEvent, dialog: HTMLElement | null) {
  if (e.key !== 'Tab' || !dialog) return;
  const list = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
  if (!list.length) return;
  const first = list[0];
  const last = list[list.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

export function Modal({
  title,
  icon,
  onClose,
  children,
  footer,
  wide,
  keepOpen,
}: {
  title: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** A click beside the dialog does not close it. */
  keepOpen?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Where focus was when the dialog opened, read during the first render (before an autoFocus inside moves it).
  const opener = useRef<Element | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = document.activeElement;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // Keyboard users land in the dialog and go back where they were when it closes.
  useEffect(() => {
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) el.focus();
    return () => {
      const back = opener.current;
      if (back instanceof HTMLElement && back.isConnected) back.focus();
    };
  }, []);
  const trap = (e: ReactKeyboardEvent) => keepTabInside(e, ref.current);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => !keepOpen && e.target === e.currentTarget && onClose()}>
      <div className={cx('modal', wide && 'wide')} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1} onKeyDown={trap}>
        <div className="modal-head">
          {icon}
          <h2 id={titleId}>{title}</h2>
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose} aria-label={tr('Close')}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

/** Promise-based confirmation dialog. */
export function confirmDialog(opts: { title: string; body?: ReactNode; ok?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const done = (v: boolean) => {
      root.unmount();
      host.remove();
      resolve(v);
    };
    root.render(
      <Modal
        title={opts.title}
        onClose={() => done(false)}
        footer={
          <>
            <button className="btn" onClick={() => done(false)}>
              {tr('Cancel')}
            </button>
            <button className={cx('btn', opts.danger ? 'danger solid' : 'primary')} autoFocus onClick={() => done(true)}>
              {opts.ok || tr('OK')}
            </button>
          </>
        }
      >
        {opts.body && <div style={{ color: 'var(--text-2)', lineHeight: 1.6 }}>{opts.body}</div>}
      </Modal>,
    );
  });
}

/** Promise-based single-line prompt. */
export function promptDialog(opts: { title: string; label?: string; value?: string; placeholder?: string; ok?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const done = (v: string | null) => {
      root.unmount();
      host.remove();
      resolve(v);
    };
    function Body() {
      const [v, setV] = useState(opts.value || '');
      return (
        <Modal
          title={opts.title}
          onClose={() => done(null)}
          footer={
            <>
              <button className="btn" onClick={() => done(null)}>
                {tr('Cancel')}
              </button>
              <button className="btn primary" onClick={() => done(v)}>
                {opts.ok || tr('OK')}
              </button>
            </>
          }
        >
          <div className="field">
            {opts.label && <label>{opts.label}</label>}
            <input className="input" autoFocus value={v} placeholder={opts.placeholder} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && done(v)} />
          </div>
        </Modal>
      );
    }
    root.render(<Body />);
  });
}

// ---------------------------------------------------------------- menus

export interface MenuItem {
  label?: ReactNode;
  icon?: ReactNode;
  hint?: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  separator?: boolean;
  heading?: string;
  disabled?: boolean;
}

export function Menu({ anchor, items, onClose, align = 'left' }: { anchor: DOMRect; items: MenuItem[]; onClose: () => void; align?: 'left' | 'right' }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = align === 'right' ? anchor.right - w : anchor.left;
    let top = anchor.bottom + 4;
    if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
    if (left < 8) left = 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, anchor.top - h - 4);
    setPos({ left, top });
  }, [anchor, align]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    setTimeout(() => window.addEventListener('mousedown', onDown), 0);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  // Rendered into <body>: a `position: fixed` menu inside an element with backdrop-filter (the chat
  // header) would be positioned relative to that element and painted under the computer pane.
  return createPortal(
    <div className="menu" ref={ref} style={pos}>
      {items.map((it, i) =>
        it.separator ? (
          <div key={i} className="menu-sep" />
        ) : it.heading ? (
          <div key={i} className="menu-label">
            {it.heading}
          </div>
        ) : (
          <button
            key={i}
            className={cx('menu-item', it.danger && 'danger')}
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
          >
            {it.icon}
            <span style={{ flex: 1 }}>{it.label}</span>
            {it.hint && (
              <span className="muted" style={{ fontSize: 12 }}>
                {it.hint}
              </span>
            )}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/** A button that opens a menu. */
export function MenuButton({
  items,
  children,
  className,
  title,
  align,
}: {
  items: MenuItem[] | (() => MenuItem[]);
  children: ReactNode;
  className?: string;
  title?: string;
  align?: 'left' | 'right';
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  return (
    <>
      <button className={className || 'icon-btn'} title={title} onClick={(e) => setAnchor(e.currentTarget.getBoundingClientRect())}>
        {children}
      </button>
      {anchor && <Menu anchor={anchor} align={align} items={typeof items === 'function' ? items() : items} onClose={() => setAnchor(null)} />}
    </>
  );
}

// ---------------------------------------------------------------- misc

/** An on/off switch. `label` is its accessible name: the switch draws no text of its own, so without one a screen reader says only "switch". */
export function Toggle({ on, onChange, disabled, title, label }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; title?: string; label?: string }) {
  return <button type="button" role="switch" className={cx('toggle', on && 'on')} disabled={disabled} title={title} aria-label={label} aria-checked={on} onClick={() => onChange(!on)} />;
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cx('toast', t.level, t.chatId && 'clickable')}
          onClick={() => {
            if (t.chatId) openChat(t.chatId);
            dismissToast(t.id);
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="t-title">{t.title}</div>
            {t.body && <div className="t-body">{t.body}</div>}
          </div>
          <button
            className="icon-btn sm"
            onClick={(e) => {
              e.stopPropagation();
              dismissToast(t.id);
            }}
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
