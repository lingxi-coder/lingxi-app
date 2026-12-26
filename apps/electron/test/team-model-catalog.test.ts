import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { TeamModelCatalog } from '../src/main/teams/modelCatalog.js';

test('the shared Bot catalog uses a models-only sidecar, selects an exact route and detects later settings changes',
  { skip: process.platform === 'win32' }, async t => {
    const configHome = mkdtempSync(join(tmpdir(), 'lingxi-team-models-'));
    t.after(() => rmSync(configHome, { recursive: true, force: true }));
    const root = join(configHome, 'team-model-catalog');
    const serverBin = join(configHome, 'bridge-server');
    const route = { model_provider: 'anthropic', model_protocol: 'anthropic_messages', model_id: 'synthetic',
      model_endpoint: 'https://api.anthropic.com', credential_id: 'anthropic', model_profile: { profile_name: 'anthropic' } };
    const model = { provider_id: 'anthropic', request_model: 'synthetic', canSelect: true, team_route: route };
    const response = { type: 'team_models', protocolVersion: 1, models: [model, { ...model, request_model: 'disabled', canSelect: false }] };
    writeFileSync(serverBin, '#!' + process.execPath + '\n' + `
      const request = JSON.parse(require("fs").readFileSync(0, "utf8"));
      if (process.argv[2] !== '--team-model-catalog' || request.type !== 'catalog'
        || Object.keys(request.credentials.provider_account_credentials).length || request.cwd !== ${JSON.stringify(root)}) process.exit(2);
      console.log(JSON.stringify(${JSON.stringify(response)}));
    `, { mode: 0o700 });
    // Even corrupt or unreadable app-owned state is outside the model lookup.
    mkdirSync(join(configHome, 'desktop-local-app-mcp.json'));
    const catalog = new TeamModelCatalog({ configHome, root, serverBin,
      catalogCredentials: async () => ({ providerAccounts: { accounts: [] } as never, providerAccountCredentials: { secret: true } }) });
    const selection = await catalog.teamModelRoute('anthropic/synthetic');
    assert.deepEqual(selection.route, route);
    assert.deepEqual(selection.profiles, [route.model_profile]);
    await selection.assertCurrent();
    await assert.rejects(catalog.teamModelRoute('disabled'), /TEAM_MODEL_UNAVAILABLE/);
    await assert.rejects(catalog.teamModelRoute('unknown'), /TEAM_MODEL_UNAVAILABLE/);
    writeFileSync(join(configHome, 'settings.json'), '{}');
    await assert.rejects(selection.assertCurrent(), /TEAM_MODEL_UNAVAILABLE/);
    assert.equal(existsSync(join(configHome, 'local-apps')), false);
  });
