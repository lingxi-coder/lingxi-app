import type { SettingsSnapshot } from '../../src/renderer/components/settings/useEngineSettings';

// Keep all fields that rowState reads, even when a test only supplies one layer.
export function settingsSnapshot(overrides: Partial<SettingsSnapshot> = {}): SettingsSnapshot {
  return {
    files: [],
    effective: {},
    active: {},
    provenance: {},
    locked: [],
    layers: {},
    mergedKeys: [],
    ...overrides,
  };
}
