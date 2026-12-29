import type { PanelCommand, PanelState } from '../shared/browserPanel.js';
import type { BrowserId } from './browserCatalog.js';

export const CH_COMPUTER_SETTINGS = 'lingxi:computer-settings';
export const CH_COMPUTER_SETTINGS_CHANGED = 'lingxi:computer-settings:changed';
export type ComputerPermission = 'ask' | 'allow' | 'deny';
export interface ComputerApplicationPermission {
  bundleId: string;
  displayName: string;
  permission: ComputerPermission;
}
export interface BrowserSitePermission {
  origin: string;
  browsing: ComputerPermission;
  downloads: ComputerPermission;
}
export interface BrowserPermissionSettings {
  /** Chosen Desktop adapter. New installations require an explicit selection. */
  selectedBrowser: BrowserId | null;
  history: ComputerPermission;
  siteTools: boolean;
  fullCdp: boolean;
  defaultBrowsing: ComputerPermission;
  defaultDownloads: ComputerPermission;
  sites: BrowserSitePermission[];
}
export interface ComputerDevicePolicy {
  revision: string;
  enabled: boolean;
  apps: ComputerApplicationPermission[];
  browser: BrowserPermissionSettings;
}
export interface ComputerSettingsSnapshot extends ComputerDevicePolicy {
  resolvedApplication?: { bundleId: string; displayName: string };
  error?: string;
  browserStatus: { browserId: BrowserId | null; connected: boolean; installed: boolean; extensionDirectory: string; error?: string };
  capabilities: { computer: boolean; browser: boolean; lockedUse: boolean; excel: boolean };
}
export type ComputerSettingsCommand =
  | { action: 'get'; bundleId?: string }
  | { action: 'setEnabled'; revision: string; enabled: boolean }
  | { action: 'selectBrowser'; revision: string; browserId: BrowserId }
  | { action: 'setApplication'; revision: string; bundleId: string; permission: ComputerPermission }
  | { action: 'removeApplication'; revision: string; bundleId: string }
  | { action: 'setBrowser'; revision: string; key: 'history' | 'siteTools' | 'fullCdp' | 'defaultBrowsing' | 'defaultDownloads'; value: ComputerPermission | boolean }
  | { action: 'setSite'; revision: string; origin: string; browsing: ComputerPermission; downloads: ComputerPermission }
  | { action: 'removeSite'; revision: string; origin: string }
  | { action: 'retryBrowser' | 'installBrowser' | 'removeBrowser' | 'showExtension'; revision: string };
export const CH_BROWSER_PREVIEW = 'lingxi:browser-preview';
export interface BrowserFrame {
  browser: BrowserId;
  action: string;
  jpeg: string;
  cursor?: { x: number; y: number };
}
export interface ComputerSettingsApi {
  panel?(session: string, command: PanelCommand): Promise<PanelState | null>;
  watchBrowser?(session: string, listener: (frame: BrowserFrame | null) => void): () => void;
  execute(command: ComputerSettingsCommand): Promise<ComputerSettingsSnapshot>;
  onChanged(listener: (state: ComputerSettingsSnapshot) => void): () => void;
}
