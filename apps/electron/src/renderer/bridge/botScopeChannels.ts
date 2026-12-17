import type { DesktopTeamsApi } from '../../../../../packages/teams';
import { effectiveBotScope } from '../../../../../packages/teams/bot-scope';
import { executionCommand, type SharedBotCard, type TriageTarget } from '../../../../../packages/teams/execution';
import type { MessageSnapshot } from '../../../../../packages/teams/messages';
import { maintainsBot } from '../../../../../packages/teams/triage-log';

/** A projection of the member's directory and the publication, never an access grant or a draft field. */
export interface ScopeChannel {
  id: string;
  title: string;
  team: string;
  paused: boolean;
  publishedDatasets: string[];
}

export interface ScopeChannels {
  status: 'loading' | 'unpublished' | 'ready' | 'unavailable';
  rows: ScopeChannel[];
  limited?: boolean;
}

type Teams = Pick<DesktopTeamsApi, 'triageTargets' | 'list' | 'messages' | 'watchMessages'>;
const loading: ScopeChannels = { status: 'loading', rows: [] };
const unavailable: ScopeChannels = { status: 'unavailable', rows: [] };

/**
 * Use the host's existing per-instance publication bindings. A binding can outlive a handover,
 * so verify the current maintainer, membership generation and deployed instance as well.
 * The empty conversation ID subscribes only to the member directory, never to a thread.
 */
export function watchBotChannels(teams: Teams | undefined, uid: string, botId: string, show: (value: ScopeChannels) => void): () => void {
  if (!teams?.triageTargets || !teams.list || !teams.messages || !teams.watchMessages) {
    show(unavailable);
    return () => {};
  }
  let closed = false;
  const stops: Array<() => void> = [];
  const sections = new Map<TriageTarget, ScopeChannels>();
  const update = (target: TriageTarget, value: ScopeChannels) => {
    if (closed) return;
    sections.set(target, value);
    const all = [...sections.values()];
    const status = all.some(s => s.status === 'unavailable') ? 'unavailable'
      : all.some(s => s.status === 'loading') ? 'loading'
      : all.every(s => s.status === 'unpublished') ? 'unpublished' : 'ready';
    show({ status, rows: all.flatMap(s => s.rows), limited: all.some(s => s.limited) });
  };

  const watch = (target: TriageTarget, generation: number) => {
    const { teamId, sharedBotId, teamName } = target;
    const scope = { teamId, generation };
    let revision = 0;
    let publication: SharedBotCard | undefined;
    let directory: Extract<MessageSnapshot, { kind: 'directory' }> | undefined;
    const project = () => {
      if (!publication || !directory) return;
      const bot = publication;
      const rows = directory.conversations.flatMap(channel => {
        if (channel.kind !== 'channel' || !channel.participants.includes('user:' + uid)
          || !channel.participants.includes('shared_bot:' + sharedBotId)) return [];
        const published = effectiveBotScope(bot.scope, channel.botScopes?.[sharedBotId]);
        return [{
          id: [teamId, sharedBotId, channel.id].join('/'), title: channel.title, team: teamName,
          paused: bot.state === 'paused', publishedDatasets: published.datasets.map(row => row.dataset),
        }];
      });
      // watchFirestoreMessages projects at most 50 conversations per Team.
      update(target, { status: 'ready', rows, limited: directory.conversations.length >= 50 });
    };

    const verify = async () => {
      const request = ++revision;
      publication = undefined;
      update(target, loading);
      try {
        const page = await teams.messages<{ bots: SharedBotCard[] }>(uid, executionCommand(scope, 'listSharedBots', { sharedBotId }));
        if (closed || request !== revision) return;
        publication = page.bots.find(b => b.sharedBotId === sharedBotId && b.instanceId === botId && maintainsBot(b, uid, generation)
          && (b.state === 'published' || b.state === 'paused'));
        if (!publication) return update(target, { status: 'unpublished', rows: [] });
        project();
      } catch {
        if (request === revision) update(target, unavailable);
      }
    };
    void verify();
    try {
      stops.push(teams.watchMessages(uid, scope, '', snapshot => {
        if (closed || snapshot.uid !== uid || snapshot.teamId !== teamId || snapshot.generation !== generation) return;
        if (snapshot.kind === 'error' || (snapshot.kind === 'directory' && snapshot.fromCache)) {
          directory = undefined;
          update(target, unavailable);
        } else if (snapshot.kind === 'directory') {
          directory = snapshot;
          project();
        } else if (snapshot.kind === 'signal' && snapshot.signal?.bots && !snapshot.fromCache) {
          void verify();
        }
      }));
    } catch { update(target, unavailable); }
  };

  show(loading);
  void Promise.all([teams.triageTargets(uid, botId), teams.list(uid)]).then(([targets, { teams: memberships }]) => {
    if (closed) return;
    if (!targets.length) return show({ status: 'unpublished', rows: [] });
    for (const target of targets) sections.set(target, loading);
    for (const target of targets) {
      const membership = memberships.find(team => team.id === target.teamId);
      if (membership) watch(target, membership.generation);
      else update(target, unavailable);
    }
  }).catch(() => { if (!closed) show(unavailable); });
  return () => { closed = true; for (const stop of stops) stop(); };
}
