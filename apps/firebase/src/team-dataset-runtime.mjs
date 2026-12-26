import { getStorage } from 'firebase-admin/storage';
import { createConversationData } from './conversation-data.mjs';
import { createBotReportData } from './bot-report-data.mjs';
import { createDatasetBrowserHttp } from './dataset-browser-bridge.mjs';
import { createPrivateDatasetFetch } from './dataset-cloud-run.mjs';
import { createDatasetPages } from './dataset-pages.mjs';
import { createDatasetGateway } from './dataset-product.mjs';
import { createDatasetRender } from './dataset-render.mjs';
import { createTeamVisualizations } from './team-visualizations.mjs';

export function createTeamDatasetRuntime({ app, db, renderOrigin, renderSecret }) {
  const origin = process.env.LINGXI_DATASET_ORIGIN;
  const gateway = createDatasetGateway(origin,
    origin && process.env.LINGXI_DATASET_PRIVATE_RUN === '1' ? createPrivateDatasetFetch(origin) : fetch);
  const bucketName = process.env.LINGXI_DATASET_PAGES_BUCKET;
  const bucket = bucketName ? getStorage(app).bucket(bucketName) : undefined;
  const pages = bucket ? createDatasetPages({ db, bucket, datasets: gateway?.datasets }) : undefined;
  const visualizations = createTeamVisualizations({
    db, bucket, core: gateway?.command, channels: process.env.LINGXI_TEAM_VISUALIZATION_CHANNELS,
    botEditChannels: process.env.TEAM_BOT_VISUALIZATION_EDIT_CHANNELS,
    enableAppActions: process.env.FUNCTIONS_EMULATOR === 'true' || process.env.LINGXI_INTERNAL_BUILD === '1',
    appActionPolicies: process.env.TEAM_VISUALIZATION_APP_ACTIONS
  });
  const browser = createDatasetBrowserHttp({ origin: process.env.LINGXI_DATASET_BROWSER_ORIGIN, call: gateway?.browser });
  let render;
  return {
    gateway, browser, visualizations,
    teams: {
      datasets: gateway?.datasets, datasetCommand: gateway?.command, datasetRuns: gateway?.run,
      datasetPages: pages?.execute, visualizations,
      datasetRender: renderOrigin && renderSecret && pages ? (...args) => (render ??= createDatasetRender({
        origin: renderOrigin, secret: renderSecret(), pages, db
      }))(...args) : undefined,
      conversationData: gateway && bucket ? createConversationData({ db, core: gateway.command, visualizations }) : undefined,
      botData: gateway ? createBotReportData({ db, core: gateway.command }) : undefined
    }
  };
}
