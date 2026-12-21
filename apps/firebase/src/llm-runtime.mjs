import { createWebAudio } from './llm-audio.mjs';
import { info } from 'firebase-functions/logger';
import { createDatasetAgentTurn, firestoreDatasetTurns } from './dataset-agent-turn.mjs';
import { createLlmHandler } from './llm-api.mjs';
import { createChat } from './llm-chat.mjs';
import { upstreamTransport } from './llm-egress.mjs';
import { serveStreaming } from './llm-http.mjs';
import { LlmUsageStore } from './llm-usage.mjs';
import { VaultStore, parseKeyring } from './llm-vault.mjs';

export function createModelProxyHandler({ db, vaultKey, verifyToken, origins, datasetGateway }) {
  let vaultKeyring;
  const vault = new VaultStore(db, () => (vaultKeyring ??= parseKeyring(vaultKey.value())));
  const llmUsage = new LlmUsageStore(db);
  const transport = upstreamTransport();
  const llmChat = createChat({ vault, transport });
  const datasetTurn = datasetGateway ? createDatasetAgentTurn({
    turns: firestoreDatasetTurns(db),
    model: llmChat.start,
    data: (uid, token, body, signal) => datasetGateway.datasets(db, { uid }, token, body, signal)
  }) : undefined;
  const handler = createLlmHandler({
    vault, audio: createWebAudio({ vault, transport }), chat: llmChat.chat, test: llmChat.test, datasetTurn, usage: llmUsage,
    verifyToken, origins, observe: entry => info('llm.request', entry)
  });
  return (req, res) => serveStreaming(handler, req, res, 'https://llm.internal');
}
