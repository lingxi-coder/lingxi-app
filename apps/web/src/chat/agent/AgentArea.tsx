import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import type { TeamsApi } from '../../../../../packages/teams/index';
import type { ChatTarget } from '../../app/router';
import type { Locale } from '../../utils/locale';
import { AgentHost } from './AgentPane';
import type { ModelServices } from './modelServices';
import type { LlmClient } from './client';
import type { AgentChatSummary, AgentHistory } from './history';

interface AreaProps {
  agentHistory(): Promise<AgentHistory>;
  datasetApi: Pick<TeamsApi, 'datasets'>;
  user: User; name: string; locale: Locale; client: LlmClient; models: ModelServices; prompt?: string; onPromptTaken(): void;
  target: ChatTarget; onAgentChats(chats: AgentChatSummary[]): void; open(target: ChatTarget, replace?: boolean): void;
}

export default function AgentArea({ agentHistory, datasetApi, user, name, locale, client, models, prompt, onPromptTaken, target, onAgentChats, open }: AreaProps) {
  const [history, setHistory] = useState<AgentHistory>();
  useEffect(() => { let live = true; void agentHistory().then(opened => { if (live) setHistory(opened); }); return () => { live = false; }; }, [agentHistory]);
  if (!history) return <div className="chat-notice" role="status"><p>{locale === 'zh' ? '正在加载…' : 'Loading…'}</p></div>;
  return <AgentHost uid={user.uid} name={name} locale={locale} target={target} client={client} datasetApi={datasetApi} models={models} history={history}
    onAgentChats={onAgentChats} open={open} initialPrompt={prompt} onPromptTaken={onPromptTaken} />;
}
