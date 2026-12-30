// The first-use guide: a language, a model connection, a project, and then a look at the page
// itself. Shown by itself once per installation (settings.guideDone), and again from Settings → About.
import { ArrowRight, Check, FolderOpen, Languages, Plug, Sparkles, X } from 'lucide-react';
import { type CSSProperties, type KeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { adoptLanguage, type Lang, lang, languageKept, tr, trx } from '../i18n';
import { chatProjectId, endGuide, type GuideStep, openModal, setGuide, toast, useStore } from '../store';
import { cx, shortPath } from '../utils';
import { keepTabInside, Logo, Modal } from './ui';
import { ConnectionSection } from './views/settings/ConnectionSection';

const SETUP: GuideStep[] = ['welcome', 'connect', 'project'];

/** The places of the page the guide points at, in order. One that is not on the page is passed over. */
const STOPS: { id: GuideStep; at: string; title: string; text: ReactNode }[] = [
  {
    id: 'chats',
    at: '.sidebar',
    title: tr('Who you talk to'),
    text: tr('The group chat is your whole team: the lead splits the work and hands it out. Talk to one bot alone in its own chat.'),
  },
  {
    id: 'composer',
    at: '.composer',
    title: tr('Say what you want'),
    text: trx('Plain words are enough. {at} calls a teammate, {slash} runs a skill, and you can paste a screenshot.', { at: <kbd>@</kbd>, slash: <kbd>/</kbd> }),
  },
  {
    id: 'permission',
    at: '.composer .switch-pill',
    title: tr('How much they may do alone'),
    text: tr('Bots edit files by themselves, and ask you before they run commands that could change something. You can make this stricter or looser here at any time.'),
  },
  {
    id: 'computer',
    at: '.computer',
    title: tr('See the result, and undo edits'),
    text: tr('The live page, the files, a terminal and every change are here. What bots edited directly can be put back with one click; what a command changed, not always.'),
  },
];

/** Asks again whether the user is signed in, every few seconds while the guide waits for it. */
function useConnectionWatch(on: boolean) {
  useEffect(() => {
    if (!on) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      timer = setTimeout(async () => {
        if (!document.hidden) {
          const auth = await api.auth('signed-in').catch(() => null);
          // (Another check may have been answered meanwhile: the later one counts.)
          if (auth && !stopped && auth.checkedAt >= useStore.getState().auth.checkedAt) useStore.setState({ auth });
        }
        if (!stopped) again();
      }, 5000);
    };
    again();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [on]);
}

export function Guide() {
  const step = useStore((s) => s.guide);
  const modal = useStore((s) => s.modal);
  const ready = useStore((s) => s.auth.ready);
  const installed = useStore((s) => s.auth.cliFound);
  const terminal = useStore((s) => s.terminalRequest?.nonce);
  // While the user signs in in the terminal, the guide steps aside to a small card.
  const [aside, setAside] = useState(false);
  const asked = useRef(terminal);
  useEffect(() => {
    if (terminal === asked.current) return;
    asked.current = terminal;
    if (step === 'connect') setAside(true);
  }, [terminal, step]);
  // (Without Claude Code there is nothing to sign in with yet: "Check again" looks for it.)
  useConnectionWatch(step === 'connect' && !ready && installed);

  // A dialog the guide opened (a new project) takes its place until it is closed.
  if (!step || modal) return null;
  const stop = STOPS.findIndex((s) => s.id === step);
  if (stop >= 0) return <Tour index={stop} />;
  if (aside && step === 'connect')
    return (
      <div className="guide-card" role="status">
        <div className="guide-card-title">{ready ? tr('The model is connected') : tr('Finish signing in in the terminal')}</div>
        {!ready && <div className="hint">{tr('Crew notices by itself when you are signed in.')}</div>}
        <div className="row">
          <button type="button" className={cx('btn sm', ready && 'primary')} onClick={() => setAside(false)}>
            {tr('Back to the guide')}
          </button>
          <button type="button" className="btn sm ghost" onClick={endGuide}>
            {tr('Skip the guide')}
          </button>
        </div>
      </div>
    );
  return <Setup step={step} />;
}

function Setup({ step }: { step: GuideStep }) {
  const ready = useStore((s) => s.auth.ready);
  const index = SETUP.indexOf(step);
  const next = () => (step === 'project' ? startTour() : setGuide(SETUP[index + 1]));
  return (
    <Modal
      title={step === 'welcome' ? tr('Welcome to Crew') : step === 'connect' ? tr('Connect a model') : tr('Choose a project')}
      icon={step === 'welcome' ? <Logo size={26} /> : step === 'connect' ? <Plug size={18} /> : <FolderOpen size={18} />}
      onClose={endGuide}
      wide={step === 'connect' && !ready}
      keepOpen
      footer={
        <>
          <span className="guide-dots" role="img" aria-label={tr('Step {n} of {total}', { n: index + 1, total: SETUP.length })}>
            {SETUP.map((s, i) => (
              <i key={s} className={cx(i === index && 'on')} />
            ))}
          </span>
          <span className="spacer" />
          <button type="button" className="btn ghost" onClick={endGuide}>
            {tr('Skip the guide')}
          </button>
          {index > 0 && (
            <button type="button" className="btn" onClick={() => setGuide(SETUP[index - 1])}>
              {tr('Back')}
            </button>
          )}
          <button type="button" className="btn primary" onClick={next}>
            {step === 'connect' && !ready ? tr('Do it later') : tr('Next')} <ArrowRight size={14} />
          </button>
        </>
      }
    >
      {step === 'welcome' && <Welcome />}
      {step === 'connect' && <Connect />}
      {step === 'project' && <ChooseProject />}
    </Modal>
  );
}

function Welcome() {
  const choose = async (to: Lang) => {
    try {
      const r = await api.updateSettings({ language: to });
      // The page is loaded again in the other language, and the guide goes on from here.
      if (adoptLanguage(to)) return;
      useStore.setState({ settings: r.settings });
      if (!languageKept(to)) toast(tr('This browser did not keep the choice'), tr('Its storage is full or blocked, so the page stays in this language.'), 'error');
    } catch (e) {
      toast(tr('Could not change the language'), (e as Error).message, 'error');
    }
  };
  return (
    <>
      <p className="guide-lead">{tr('A team of AI bots that build web pages with you, on your own computer. You say what you want; they split the work, do it, and show you the result.')}</p>
      <div className="field">
        <label id="guide-language">
          <Languages size={13} /> 界面语言 · Language
        </label>
        <div className="guide-choices" role="radiogroup" aria-labelledby="guide-language">
          {(
            [
              ['zh', '中文'],
              ['en', 'English'],
            ] as const
          ).map(([id, name]) => (
            <button key={id} type="button" role="radio" aria-checked={lang() === id} className={cx('choice-card', lang() === id && 'on')} onClick={() => void choose(id)}>
              <span className="cc-title">{name}</span>
              <span className="cc-radio">{lang() === id && <Check size={12} />}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="hint">{tr('Setting up takes about two minutes: connect a model, choose a project, and have a look around.')}</p>
    </>
  );
}

function Connect() {
  const ready = useStore((s) => s.auth.ready);
  const [change, setChange] = useState(false);
  if (ready && !change)
    return (
      <>
        <div className="callout ok guide-project">
          <Check size={14} /> {tr('A model is connected. Your bots can start working.')}
        </div>
        <button type="button" className="link-btn" onClick={() => setChange(true)}>
          {tr('Use another account or model provider')}
        </button>
      </>
    );
  return (
    <>
      <p className="guide-lead">{tr('Bots need a model to think with. Use the Claude subscription you already have, an API key, or another provider.')}</p>
      <ConnectionSection />
    </>
  );
}

function ChooseProject() {
  const project = useStore((s) => {
    const chat = s.activeChatId ? s.chats[s.activeChatId] : null;
    const id = chatProjectId(chat, s.projects);
    return id ? s.projects[id] : undefined;
  });
  return (
    <>
      <p className="guide-lead">{tr('A project is a folder on your computer. Bots do their work in it, and the page on the right shows it live.')}</p>
      {project && (
        <div className="callout ok guide-project">
          <Check size={14} />
          <span>{trx('This chat works in <b>{name}</b> now.', { b: () => <b>{project.name}</b> })}</span>
          <span className="mono muted ellipsis" title={project.path}>
            {shortPath(project.path)}
          </span>
        </div>
      )}
      <button type="button" className="btn" onClick={() => openModal({ kind: 'newProject' })}>
        <FolderOpen size={14} /> {tr('Open my own folder, or create a project')}
      </button>
      <p className="hint">{tr('Not sure? Go on with the sample project. You can add your own at any time.')}</p>
    </>
  );
}

const onPage = (at: string) => {
  const r = document.querySelector(at)?.getBoundingClientRect();
  return !!r && r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth;
};
const nextStop = (from: number, by: 1 | -1) => {
  for (let i = from + by; i >= 0 && i < STOPS.length; i += by) if (onPage(STOPS[i].at)) return i;
  return -1;
};

/** Goes to the first place on the page; on a phone, where the places are not side by side, the guide is over. */
function startTour() {
  useStore.setState((s) => ({ view: 'chat', computer: { ...s.computer, open: true, maximized: false }, mobilePane: 'chat' }));
  requestAnimationFrame(() => {
    const first = window.innerWidth > 760 ? nextStop(-1, 1) : -1;
    if (first < 0) endGuide();
    else setGuide(STOPS[first].id);
  });
}

const GAP = 14;
const BUBBLE_W = 320;

/** One place of the page, lit up, with a few words next to it. */
function Tour({ index }: { index: number }) {
  const { at, title, text } = STOPS[index];
  const [box, setBox] = useState<DOMRect | null>(null);
  const [size, setSize] = useState({ w: BUBBLE_W, h: 160 });
  const bubble = useRef<HTMLDivElement>(null);
  const measure = useCallback(() => {
    const r = onPage(at) ? document.querySelector(at)!.getBoundingClientRect() : null;
    setBox((b) => (b && r && b.x === r.x && b.y === r.y && b.width === r.width && b.height === r.height ? b : r));
  }, [at]);
  // The page moves under the guide (a pane opens, the window is resized): the light follows.
  useLayoutEffect(() => {
    measure();
    const timer = setInterval(measure, 200);
    window.addEventListener('resize', measure);
    return () => {
      clearInterval(timer);
      window.removeEventListener('resize', measure);
    };
  }, [measure]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new place has other words, and so another size
  useLayoutEffect(() => {
    const el = bubble.current;
    if (el) setSize({ w: el.offsetWidth, h: el.offsetHeight });
    el?.focus();
  }, [index, !!box]);

  const next = nextStop(index, 1);
  const back = nextStop(index, -1);
  const go = (i: number) => (i < 0 ? endGuide() : setGuide(STOPS[i].id));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') endGuide();
    else if (e.key === 'ArrowRight' && next >= 0) go(next);
    else if (e.key === 'ArrowLeft' && back >= 0) go(back);
    else keepTabInside(e, bubble.current);
  };
  // The page behind takes no key either while its places are shown: focus that goes there comes back.
  useEffect(() => {
    const back = (e: FocusEvent) => {
      if (bubble.current && !bubble.current.contains(e.target as Node)) bubble.current.focus();
    };
    document.addEventListener('focusin', back);
    return () => document.removeEventListener('focusin', back);
  }, []);
  // Its place has gone from the page (the window became narrow, a pane was closed): on to the next, or that was it.
  const gone = !box;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the place goes, not for every new `go`
  useEffect(() => {
    if (!gone) return;
    const timer = setTimeout(() => go(window.innerWidth > 760 ? nextStop(index, 1) : -1), 600);
    return () => clearTimeout(timer);
  }, [gone, index]);
  if (!box) return null;

  // Beside the place where there is room, else above it, else below; and always inside the window.
  const { innerWidth: W, innerHeight: H } = window;
  const inside = (v: number, max: number) => Math.max(GAP, Math.min(v, max - GAP));
  const spot: CSSProperties =
    box.right + GAP + size.w + GAP <= W
      ? { left: box.right + GAP, top: inside(box.top + 24, H - size.h) }
      : box.left - GAP - size.w >= GAP
        ? { left: box.left - GAP - size.w, top: inside(box.top + 24, H - size.h) }
        : { left: inside(box.left, W - size.w), top: box.top - GAP - size.h >= GAP ? box.top - GAP - size.h : inside(box.bottom + GAP, H - size.h) };
  return (
    // (A press beside the bubble does not take the keyboard from it.)
    <div className="guide-tour" onMouseDown={(e) => !bubble.current?.contains(e.target as Node) && e.preventDefault()}>
      <div className="guide-light" style={{ left: box.left - 4, top: box.top - 4, width: box.width + 8, height: box.height + 8 }} />
      <div className="guide-bubble" style={spot} ref={bubble} role="dialog" aria-modal="true" aria-labelledby="guide-title" aria-describedby="guide-text" tabIndex={-1} onKeyDown={onKey}>
        <div className="guide-bubble-head">
          <Sparkles size={14} />
          <b id="guide-title">{title}</b>
          <span className="spacer" />
          <button type="button" className="icon-btn sm" aria-label={tr('Skip the guide')} onClick={endGuide}>
            <X size={15} />
          </button>
        </div>
        <div id="guide-text">{text}</div>
        <div className="guide-bubble-foot">
          <span className="muted">
            {index + 1} / {STOPS.length}
          </span>
          <span className="spacer" />
          {back >= 0 && (
            <button type="button" className="btn sm" onClick={() => go(back)}>
              {tr('Back')}
            </button>
          )}
          <button type="button" className="btn primary sm" onClick={() => go(next)}>
            {next < 0 ? tr('Start working') : tr('Next')}
          </button>
        </div>
      </div>
    </div>
  );
}
