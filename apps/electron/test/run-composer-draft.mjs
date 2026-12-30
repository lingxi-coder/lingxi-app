import { runRendererFixture } from './support/run-renderer-fixture.mjs';

export function runComposerDraft(driver) {
  return runRendererFixture('composer-draft', { driver, timeoutMs: 90_000, dedupe: [] });
}
