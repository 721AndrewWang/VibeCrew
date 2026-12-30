import { Monitor, Moon, Palette, Sun } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { LOGOS, type LogoId } from '../../../../../shared/logos';
import { api } from '../../../api';
import { adoptLanguage, builtIn, type LangChoice, lang, languageKept, resolveLang, tr } from '../../../i18n';
import { keepView, toast, useStore } from '../../../store';
import { cx } from '../../../utils';
import { LanguageChoice } from '../../LanguageChoice';
import { confirmDialog, Logo } from '../../ui';
import { Section } from './Section';

type Theme = 'system' | 'light' | 'dark';

/** Accent presets; the colours match the [data-accent] blocks in styles/base.css. 'mono' is none. */
const ACCENTS = [
  { id: 'mono', name: tr('Mono'), from: '#111111', to: '#8c8c8c' },
  { id: 'glacier', name: tr('Glacier'), from: '#2f6ff0', to: '#13aee0' },
  { id: 'ocean', name: tr('Ocean'), from: '#2d5be3', to: '#5a4ff0' },
  { id: 'teal', name: tr('Teal'), from: '#0c93a3', to: '#22c3b0' },
  { id: 'indigo', name: tr('Indigo'), from: '#5b5ff0', to: '#9068f2' },
] as const;

function readAccent(): string {
  try {
    return localStorage.getItem('vc-accent') || 'mono';
  } catch {
    return 'mono';
  }
}

function readTheme(): Theme {
  try {
    const t = localStorage.getItem('vc-theme');
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

export function AppearanceSection() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [accent, setAccent] = useState(readAccent);
  const logo = useStore((s) => s.settings.logo);
  // Saved on the server: the desktop app's window, tray and Dock icons follow it too.
  const chooseLogo = async (id: LogoId) => {
    if (id === logo) return;
    useStore.setState((s) => ({ settings: { ...s.settings, logo: id } }));
    try {
      const r = await api.updateSettings({ logo: id });
      useStore.setState({ settings: r.settings });
    } catch (e) {
      useStore.setState((s) => ({ settings: { ...s.settings, logo } }));
      toast(tr('Could not change icon'), (e as Error).message, 'error');
    }
  };
  const applyAccent = (id: string) => {
    setAccent(id);
    try {
      if (id === 'mono') localStorage.removeItem('vc-accent');
      else localStorage.setItem('vc-accent', id);
    } catch {
      /* storage blocked: still apply for this session */
    }
    if (id === 'mono') delete document.documentElement.dataset.accent;
    else document.documentElement.dataset.accent = id;
  };
  const apply = (v: Theme) => {
    setTheme(v);
    try {
      if (v === 'system') localStorage.removeItem('vc-theme');
      else localStorage.setItem('vc-theme', v);
    } catch {
      /* storage blocked: still apply for this session */
    }
    if (v === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = v;
  };
  const language = useStore((s) => s.settings.language);
  // Saved on the server: a phone, and the desktop app's menus, follow it too. The page is loaded again for it.
  const chooseLanguage = async (v: LangChoice) => {
    // (It may be the choice already, made on another device since this page was opened.)
    const reloads = resolveLang(v) !== lang();
    if (v === language && !reloads) return;
    if (
      reloads &&
      !(await confirmDialog({ title: tr('Change the language?'), body: tr('The page loads again for it. Save changes on this page first: the ones not saved are lost.'), ok: tr('Change') }))
    )
      return;
    try {
      const r = await api.updateSettings({ language: v });
      if (reloads) keepView();
      if (adoptLanguage(v)) return;
      useStore.setState({ settings: r.settings });
      if (!languageKept(v)) toast(tr('This browser did not keep the choice'), tr('Its storage is full or blocked, so the page stays in this language.'), 'error');
    } catch (e) {
      toast(tr('Could not change the language'), (e as Error).message, 'error');
    }
  };
  const options: { id: Theme; label: string; icon: ReactNode }[] = [
    { id: 'system', label: tr('System'), icon: <Monitor size={13} /> },
    { id: 'light', label: tr('Light'), icon: <Sun size={13} /> },
    { id: 'dark', label: tr('Dark'), icon: <Moon size={13} /> },
  ];
  return (
    <Section icon={<Palette size={18} />} title={tr('Appearance')}>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Language')}</div>
          <div className="hint">{tr('Shared across all devices. Bots answer in the language you write to them in')}</div>
        </div>
        <LanguageChoice value={language} onChange={(v) => void chooseLanguage(v)} />
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Theme')}</div>
          <div className="hint">{tr('Only affects the browser on this device')}</div>
        </div>
        <div className="segmented">
          {options.map((o) => (
            <button key={o.id} className={cx(theme === o.id && 'on')} onClick={() => apply(o.id)}>
              {o.icon} {o.label}
            </button>
          ))}
        </div>
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('Accent color')}</div>
          <div className="hint">{tr('Used for buttons, selections and your messages. With a color accent, bot avatars also show their own color and emoji')}</div>
        </div>
        <div className="accent-swatches" role="radiogroup" aria-label={tr('Accent color')}>
          {ACCENTS.map((a) => (
            <button key={a.id} role="radio" aria-checked={accent === a.id} className={cx('accent-swatch', accent === a.id && 'on')} onClick={() => applyAccent(a.id)}>
              <i style={{ background: `linear-gradient(135deg, ${a.from}, ${a.to})` }} />
              <span>{a.name}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="setting-row">
        <div>
          <div className="sr-title">{tr('App icon')}</div>
          <div className="hint">{tr('Changes the desktop Dock, tray and window icons and the browser tab icon. Shared across all devices')}</div>
        </div>
        <div className="logo-choices" role="radiogroup" aria-label={tr('App icon')}>
          {LOGOS.map((l) => (
            <button key={l.id} role="radio" aria-checked={logo === l.id} className={cx('logo-choice', logo === l.id && 'on')} onClick={() => void chooseLogo(l.id)}>
              <Logo id={l.id} size={32} />
              <span>{builtIn('logos', l.name)}</span>
            </button>
          ))}
        </div>
      </div>
    </Section>
  );
}
