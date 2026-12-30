import { ChevronLeft, Coins, Database, FolderGit2, MessageCircle, MoreHorizontal, Plus, Puzzle, Scissors, Settings, Trash2, UserPlus, Users } from 'lucide-react';
import { type ReactNode, useMemo } from 'react';
import type { Bot, BotUsage, ModelOption } from '../../../../shared/types';
import { api } from '../../api';
import { builtIn, tr, trn } from '../../i18n';
import { dmOf, openChat, openModal, toast, useStore } from '../../store';
import { cx, fmtTokens, fmtUsd, PERMISSION_INFO, statusLabel } from '../../utils';
import { Avatar, confirmDialog, Glyph, MenuButton } from '../ui';
import { ImprovementsPanel } from './ImprovementsPanel';

/** Shared header for the management pages. */
export function PageHead({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <button className="icon-btn mobile-back" aria-label={tr('Back')} onClick={() => useStore.setState({ mobilePane: 'list' })}>
        <ChevronLeft size={22} />
      </button>
      <div className="ph-text">
        <h1>{title}</h1>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {children && <div className="ph-actions">{children}</div>}
    </div>
  );
}

export function modelLabel(models: { id: string; label: string }[], id: string) {
  if (!id) return tr('Default model');
  const label = models.find((m) => m.id === id)?.label;
  return label ? builtIn('models', label) : id;
}

const TIER = {
  high: { mark: '$$$', title: tr('Premium model: strongest and priciest') },
  mid: { mark: '$$', title: tr('Mid-tier model: fine for everyday dev') },
  low: { mark: '$', title: tr('Cheap model: simple tasks') },
} as const;

export function tierMark(models: ModelOption[], id: string) {
  const t = models.find((m) => m.id === id)?.tier;
  return t ? <span className="tier">{TIER[t].mark}</span> : null;
}
export function tierTitle(models: ModelOption[], id: string) {
  const t = models.find((m) => m.id === id)?.tier;
  return t ? TIER[t].title : undefined;
}

export async function deleteBotFlow(bot: Bot): Promise<boolean> {
  const ok = await confirmDialog({
    title: tr('Delete bot "{name}"?', { name: bot.name }),
    body: tr('Its direct chat history, long-term memory and routines will be deleted too, and it will leave its group chats. Project files are not affected.'),
    ok: tr('Delete'),
    danger: true,
  });
  if (!ok) return false;
  try {
    await api.deleteBot(bot.id);
    toast(tr('Deleted {name}', { name: bot.name }), undefined, 'success');
    return true;
  } catch (e) {
    toast(tr('Delete failed'), (e as Error).message, 'error');
    return false;
  }
}

export function messageBot(botId: string) {
  const dm = dmOf(botId);
  if (dm) openChat(dm.id);
  else toast(tr('Direct chat not found'), tr('Try again later'), 'warn');
}

const TONE_DOT: Record<string, string> = { idle: '', busy: cx('green', 'pulse'), wait: cx('orange', 'pulse'), error: 'red', queued: cx('blue', 'pulse') };

/**
 * How much of what the bot read came from the cache, and how much a turn re-reads on average: a
 * long turn re-reads its whole context at every tool call. Click to open the turn that read most.
 */
function CacheBadge({ usage }: { usage: BotUsage }) {
  const t = usage.tokens;
  const read = t.input + t.cacheRead + t.cacheWrite;
  const hit = read ? Math.round((t.cacheRead / read) * 100) : 0;
  const perTurn = t.cacheRead / usage.tokenTurns;
  const peak = usage.peak;
  const title = [
    trn(
      usage.tokenTurns,
      'This month, 1 turn: read {read} (cache hit {hit}, cache write {write}, uncached {uncached}); output {output}.',
      'This month, {n} turns: read {read} (cache hit {hit}, cache write {write}, uncached {uncached}); output {output}.',
      { read: fmtTokens(read), hit: fmtTokens(t.cacheRead), write: fmtTokens(t.cacheWrite), uncached: fmtTokens(t.input), output: fmtTokens(t.output) },
    ),
    tr('Every tool call in a turn rereads the context, so rereads mostly depend on how many steps a turn takes and how long the context is.'),
    peak ? tr('Biggest reread in one turn: {tokens}. Click to open that chat.', { tokens: fmtTokens(peak.cacheRead) }) : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <button type="button" className="badge cache-badge" title={title} onClick={() => peak && openChat(peak.chatId)}>
      <Database size={11} /> {tr('Cache hit {hit}% · {tokens} reread/turn', { hit, tokens: fmtTokens(perTurn) })}
    </button>
  );
}

function BotCard({ bot }: { bot: Bot }) {
  const status = useStore((s) => s.statuses[bot.id]);
  const models = useStore((s) => s.models);
  const usage = useStore((s) => s.usage[bot.id]);
  const project = useStore((s) => (bot.projectId ? s.projects[bot.projectId] : undefined));
  const st = statusLabel(status);
  const perm = PERMISSION_INFO[bot.permission];
  return (
    <div className="card bot-card">
      <div className="bc-top">
        <button className="bc-avatar" onClick={() => openModal({ kind: 'botEditor', botId: bot.id })} title={tr('Settings')}>
          <Avatar bot={bot} size={52} status={status} />
        </button>
        <div className="bc-id">
          <div className="bc-name">{bot.name}</div>
          <div className="bc-title">{builtIn('bots', bot.title)}</div>
        </div>
        <MenuButton
          title={tr('More')}
          align="right"
          items={[
            { label: tr('Settings'), icon: <Settings size={15} />, onClick: () => openModal({ kind: 'botEditor', botId: bot.id }) },
            { separator: true },
            { label: tr('Delete'), icon: <Trash2 size={15} />, danger: true, onClick: () => void deleteBotFlow(bot) },
          ]}
        >
          <MoreHorizontal size={18} />
        </MenuButton>
      </div>
      <div className={cx('bc-status', `tone-${st.tone}`)}>
        <span className={cx('dot', TONE_DOT[st.tone])} />
        <span className="bc-status-text">{st.text}</span>
      </div>
      <div className="bc-badges">
        <span className="badge" title={perm.desc}>
          <Glyph emoji={perm.icon} size={11} /> {perm.label}
        </span>
        <span className="badge" title={tierTitle(models, bot.model)}>
          {modelLabel(models, bot.model)}
          {tierMark(models, bot.model)}
        </span>
        {bot.editScope?.length ? (
          <span className="badge" title={tr('Can only edit: {paths}', { paths: bot.editScope.join(', ') })}>
            <Scissors size={11} />{' '}
            {bot.editScope.length > 1 ? tr('Only edits {path} +{n} more', { path: bot.editScope[0], n: bot.editScope.length - 1 }) : tr('Only edits {path}', { path: bot.editScope[0] })}
          </span>
        ) : null}
        {usage?.month.turns ? (
          <span className="badge" title={trn(usage.today.turns, 'Today {cost} · 1 turn', 'Today {cost} · {n} turns', { cost: fmtUsd(usage.today.costUsd) })}>
            <Coins size={11} />{' '}
            {trn(usage.month.turns, 'This month {cost} · 1 turn', 'This month {cost} · {n} turns', {
              cost: fmtUsd(usage.month.costUsd) + (bot.monthlyBudgetUsd ? ` / ${fmtUsd(bot.monthlyBudgetUsd)}` : ''),
            })}
          </span>
        ) : null}
        {usage?.month.tokenTurns ? <CacheBadge usage={usage.month} /> : null}
        {bot.plugins.length > 0 && (
          <span className="badge accent">
            <Puzzle size={11} /> {trn(bot.plugins.length, '1 plugin', '{n} plugins')}
          </span>
        )}
      </div>
      {project && (
        <div className="bc-project muted" title={project.path}>
          <FolderGit2 size={13} />
          <span>{project.name}</span>
        </div>
      )}
      <div className="bc-actions">
        <button className="btn primary sm" onClick={() => messageBot(bot.id)}>
          <MessageCircle size={14} /> {tr('Message')}
        </button>
        <button className="btn sm" onClick={() => openModal({ kind: 'botEditor', botId: bot.id })}>
          <Settings size={14} /> {tr('Settings')}
        </button>
      </div>
    </div>
  );
}

export function BotsView() {
  const bots = useStore((s) => s.bots);
  const list = useMemo(() => Object.values(bots).sort((a, b) => a.createdAt - b.createdAt), [bots]);

  return (
    <div className="page">
      <div className="page-inner">
        <PageHead title={tr('Bots')} sub={tr('Your AI teammates: each bot has its own role, permissions, plugins and long-term memory')}>
          <button className="btn" onClick={() => openModal({ kind: 'newGroup' })}>
            <Users size={15} /> {tr('New group chat')}
          </button>
          <button className="btn primary" onClick={() => openModal({ kind: 'newBot' })}>
            <UserPlus size={15} /> {tr('New bot')}
          </button>
        </PageHead>

        {list.length === 0 ? (
          <div className="card empty">
            <div className="big">
              <Glyph emoji="🤖" size={26} />
            </div>
            <h3>{tr('No bots yet')}</h3>
            <div>{tr('Add a frontend engineer, test engineer or code reviewer from a template to build your web dev team.')}</div>
            <button className="btn primary" onClick={() => openModal({ kind: 'newBot' })}>
              <Plus size={15} /> {tr('Add bot')}
            </button>
          </div>
        ) : (
          <>
            <ImprovementsPanel />
            <div className="bot-grid">
              {list.map((b) => (
                <BotCard key={b.id} bot={b} />
              ))}
              <button className="add-card" onClick={() => openModal({ kind: 'newBot' })}>
                <Plus size={22} />
                <span>{tr('Add bot')}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
