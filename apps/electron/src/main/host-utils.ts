import { readSessionModelAccount, type SessionModelAccount } from '../shared/sessionModelAccount.js';
import { isAudioDuration } from '../shared/audioDuration.js';
import type { ProviderAccountSnapshot } from '../shared/providerAccounts.js';
import type { BotSkillProfile } from '../shared/bots.js';
import type { RuntimeProviderAccountCredential } from './provider-accounts.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { PermissionModeId } from '@lingxi/bridge-client';

import { parseTelemetryEndpoint } from './telemetryPolicy.js';
import { GLOBAL_SESSION_ORDER_KEYS, isPendingMessagePriority, SETTINGS_VERSION } from '../shared/settings.js';
import { MAX_PROJECT_ADDITIONAL_FOLDERS } from '../shared/projectCreation.js';
import type {
  ModelPickerVisibilitySettings,
  PinnedSessionRecord,
  ProviderModelPickerVisibility,
  PublicSettings,
  SidebarPreferences,
  SessionRef,
} from '../shared/settings.js';
import { parseVoicePreferences } from '../shared/voicePreferences.js';
import type { VoicePreferences } from '../shared/voicePreferences.js';
import { parseNotificationPreferences } from '../shared/notificationPreferences.js';
import type { NotificationPreferences } from '../shared/notificationPreferences.js';
import { isPermissionModeId } from '../shared/permission.js';
import type { SessionCatalogScope } from '../shared/sessionWorkspace.js';
import { DiagnosticFileWriter } from './diagnostic-writer.js';
import { diagnosticEvent, MAX_DIAGNOSTICS, sanitizeDiagnostic } from './diagnostic-format.js';
export { diagnosticEvent, MAX_DIAGNOSTICS, MAX_DIAGNOSTIC_LENGTH, sanitizeDiagnostic } from './diagnostic-format.js';

export { SETTINGS_VERSION } from '../shared/settings.js';
export type {
  PinnedSessionRecord,
  PublicSettings,
  SessionPinInput,
  SessionRef,
} from '../shared/settings.js';
export type { VoicePreferences } from '../shared/voicePreferences.js';
export { parseVoicePreferences } from '../shared/voicePreferences.js';
export type { NotificationPreferences } from '../shared/notificationPreferences.js';
export { parseNotificationPreferences } from '../shared/notificationPreferences.js';
export { isPermissionModeId } from '../shared/permission.js';

/**
 * What the engine says, last on its standard error, when it was told to require a sandbox and the computer has none
 * (its `BuildError::SandboxUnavailable`). It then exits, so this is all anyone gets to know of why.
 */
export const ENGINE_SANDBOX_REFUSAL = /sandbox required but unavailable/i;

export const MAX_PROJECTS = 50;
export const MAX_PINNED_SESSIONS = 100;
/** How many Bots the sidebar remembers as open; far above any list a person keeps. */
const MAX_EXPANDED_BOTS = 200;
/**
 * The widths the Teams details panel may be saved at. The panel keeps itself inside its own, narrower range when it
 * draws; this only turns away what cannot be a width at all (a string, NaN, a few pixels, a few screens).
 */
const MIN_TEAMS_DRAWER_WIDTH = 200;
const MAX_TEAMS_DRAWER_WIDTH = 1200;
export const MAX_REMOTE_SESSIONS = 256;
export const MAX_TRUST_FINGERPRINT_ENTRIES = 512;
export const MAX_TRUST_FINGERPRINT_BYTES = 512 * 1024;
export const MAX_TRUST_FINGERPRINT_DEPTH = 12;
export const MAX_MODEL_PICKER_PROVIDERS = 128;
export const MAX_MODEL_PICKER_MODELS_PER_PROVIDER = 512;
export const MAX_PROVIDER_ID_LENGTH = 256;
export const MAX_MODEL_ID_LENGTH = 512;

export const TRUST_CONFIG_PATHS = [
  '.mcp.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.lingxi/settings.json',
  '.lingxi/settings.local.json',
] as const;

export const TRUST_DIRECTORY_PATHS = [
  '.claude/agents',
  '.claude/commands',
  '.claude/plugins',
  '.lingxi/agents',
  '.lingxi/commands',
  '.lingxi/plugins',
] as const;

// Skills are on-demand instruction and reference content. They often contain
// bundled assets and documentation, so including them in the bounded trust
// fingerprint can make an otherwise trusted workspace unavailable merely
// because its skill library grew. Trust applies to the workspace, not to an
// arbitrary byte budget for its skills.

export const TRUST_MEMORY_PATHS = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'LINGXI.md',
  'LINGXI.local.md',
] as const;

export interface TrustRecord {
  fingerprint: string;
  trustedAt: string;
}

/** Host-private source selection; a UUID alone cannot distinguish transcript copies. */
export interface SessionTranscriptSelection extends SessionRef {
  catalogProjectPath: string;
  scope: SessionCatalogScope;
  transcriptPath: string;
}

export interface PersistedSettings {
  /** Device consent; absent means the trusted host environment may opt in. */
  telemetryEnabled?: boolean;
  /** Host-private destination; never writable over renderer IPC. */
  telemetryEndpoint?: string;
  archivedSessions?: import('../shared/settings.js').ArchivedSessionRecord[];
  version: typeof SETTINGS_VERSION;
  theme?: 'dark' | 'light' | 'system';
  /** Local host policy for the source-backed `/insights` command gate. */
  allowInsights?: boolean;
  /** Local host policy for the local `/team-onboarding` prompt. */
  allowTeamOnboarding?: boolean;
  collapseThoughtsByDefault?: boolean;
  pendingMessagePriority?: PublicSettings['pendingMessagePriority'];
  /** Keep the computer awake while Bots work; see `PublicSettings`. */
  botsKeepAwake?: boolean;
  voiceFlowUseNow?: boolean;
  audioDurationSeconds?: number;
  model?: string;
  /** Explicit model selections are scoped to their owning session. */
  sessionModels?: Array<SessionRef & { model: string; account?: SessionModelAccount }>;
  sessionTranscriptSelections?: SessionTranscriptSelection[];
  /** Last user-selected permission mode on this device. */
  lastPermissionMode?: PermissionModeId;
  /** Last user-selected fast-mode state on this device. */
  fastMode?: boolean;
  /** Whether this computer accepts Remote Control connections. Off until the user turns it on. */
  remoteControlEnabled?: boolean;
  /** The sessions viewers may see and drive (`/remote-control`, or the session menu's switch). */
  remoteSessions?: SessionRef[];
  /** Every new session starts with Remote Control on. */
  remoteControlAtStartup?: boolean;
  /** A viewer may answer a permission prompt with "always allow" (off unless this file says so). */
  remoteAllowAlwaysAllow?: boolean;
  apiBaseUrl?: string;
  activeProject?: string;
  activeSession?: SessionRef;
  projects: string[];
  projectAdditionalFolders?: Record<string, string[]>;
  pinnedSessions: PinnedSessionRecord[];
  trustedWorkspaces: Record<string, TrustRecord>;
  /** One-time acknowledgement that the user accepted Bypass Permissions mode
   * (oracle `bypassPermissionsModeAccepted`). Persisted so the blocking
   * acceptance dialog is shown ONCE, not on every activation. */
  bypassPermissionsModeAccepted?: boolean;
  /** Voice recognition/synthesis preferences — see `shared/voicePreferences.ts`.
   * Omitted (not defaulted) until the first `SettingsStore.update({ voice })` call. */
  voice?: VoicePreferences;
  /** Durable optimistic-concurrency revision for the device-local audio config. */
  audioConfigurationRevision?: number;
  /** OS-notification preferences — see `shared/notificationPreferences.ts`.
   * Omitted (not defaulted) until the first
   * `SettingsStore.update({ notifications })` call. */
  notifications?: NotificationPreferences;
  /** Device-local conversation model picker visibility by provider id. */
  modelPickerVisibility?: ModelPickerVisibilitySettings;
  /** Device-local sidebar organization and manual session order. */
  sidebar?: SidebarPreferences;
}

export interface DiagnosticEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  source: 'host' | 'bridge';
  message: string;
}

interface FingerprintBudget {
  remainingBytes: number;
  remainingEntries: number;
}

export function defaultSettings(): PersistedSettings {
  return {
    version: SETTINGS_VERSION,
    allowInsights: true,
    allowTeamOnboarding: true,
    projects: [],
    pinnedSessions: [],
    trustedWorkspaces: {},
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function boundedStringArray(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    const path = boundedString(item, 32_768);
    if (path) unique.add(path);
    if (unique.size >= maxItems) break;
  }
  return [...unique];
}

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function archiveKey(ref: SessionRef): string {
  return ref.projectPath + '\0' + ref.sessionId;
}

export function parseSettings(value: unknown): PersistedSettings {
  if (!isPlainObject(value) || value['version'] !== SETTINGS_VERSION) {
    return defaultSettings();
  }

  const settings = defaultSettings();
  if ('telemetryEnabled' in value) settings.telemetryEnabled = value['telemetryEnabled'] === true;
  if ('telemetryEndpoint' in value) {
    settings.telemetryEndpoint = parseTelemetryEndpoint(value['telemetryEndpoint']);
    if (!settings.telemetryEndpoint) settings.telemetryEnabled = false;
  }
  settings.theme =
    value['theme'] === 'dark' || value['theme'] === 'light' || value['theme'] === 'system'
      ? value['theme']
      : undefined;
  if (typeof value['allowInsights'] === 'boolean') {
    settings.allowInsights = value['allowInsights'];
  }
  if (typeof value['allowTeamOnboarding'] === 'boolean') {
    settings.allowTeamOnboarding = value['allowTeamOnboarding'];
  }
  if (typeof value['collapseThoughtsByDefault'] === 'boolean') {
    settings.collapseThoughtsByDefault = value['collapseThoughtsByDefault'];
  }
  if (isPendingMessagePriority(value['pendingMessagePriority'])) settings.pendingMessagePriority = value['pendingMessagePriority'];
  if (typeof value['voiceFlowUseNow'] === 'boolean') settings.voiceFlowUseNow = value['voiceFlowUseNow'];
  if (isAudioDuration(value['audioDurationSeconds'])) settings.audioDurationSeconds = value['audioDurationSeconds'];
  if (typeof value['botsKeepAwake'] === 'boolean') {
    settings.botsKeepAwake = value['botsKeepAwake'];
  }
  settings.model = boundedString(value['model'], 256);
  if (Array.isArray(value['sessionModels'])) {
    settings.sessionModels = value['sessionModels'].flatMap((entry: unknown) => {
      if (!isPlainObject(entry)) return [];
      const projectPath = boundedString(entry['projectPath'], 4_096);
      const sessionId = boundedString(entry['sessionId'], 128);
      const model = boundedString(entry['model'], 256);
      return projectPath && sessionId && SESSION_ID_PATTERN.test(sessionId) && model
        ? [{ projectPath, sessionId, model, account: readSessionModelAccount(entry['account']) }] : [];
    });
  }
  if (isPermissionModeId(value['lastPermissionMode'])) {
    settings.lastPermissionMode = value['lastPermissionMode'];
  }
  if (typeof value['fastMode'] === 'boolean') {
    settings.fastMode = value['fastMode'];
  }
  if (typeof value['remoteControlEnabled'] === 'boolean') {
    settings.remoteControlEnabled = value['remoteControlEnabled'];
  }
  if (Array.isArray(value['remoteSessions'])) {
    const seen = new Set<string>();
    settings.remoteSessions = value['remoteSessions'].flatMap((entry: unknown) => {
      if (!isPlainObject(entry)) return [];
      const projectPath = boundedString(entry['projectPath'], 4_096);
      const sessionId = boundedString(entry['sessionId'], 128);
      if (!projectPath || !sessionId || !SESSION_ID_PATTERN.test(sessionId) || seen.has(sessionId)) return [];
      seen.add(sessionId);
      return [{ projectPath, sessionId }];
    }).slice(0, MAX_REMOTE_SESSIONS);
  }
  if (typeof value['remoteControlAtStartup'] === 'boolean') {
    settings.remoteControlAtStartup = value['remoteControlAtStartup'];
  }
  if (typeof value['remoteAllowAlwaysAllow'] === 'boolean') {
    settings.remoteAllowAlwaysAllow = value['remoteAllowAlwaysAllow'];
  }
  settings.apiBaseUrl = boundedString(value['apiBaseUrl'], 2_048);
  if (value['bypassPermissionsModeAccepted'] === true) {
    settings.bypassPermissionsModeAccepted = true;
  }
  if (value['voice'] !== undefined) {
    settings.voice = parseVoicePreferences(value['voice']);
    const revision = value['audioConfigurationRevision'];
    if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) {
      settings.audioConfigurationRevision = revision;
    }
  }
  if (value['notifications'] !== undefined) {
    settings.notifications = parseNotificationPreferences(value['notifications']);
  }
  if (value['modelPickerVisibility'] !== undefined) {
    settings.modelPickerVisibility = parseModelPickerVisibility(value['modelPickerVisibility']);
  }

  const persistedProjects = boundedStringArray(value['projects'], MAX_PROJECTS);
  settings.projects = persistedProjects;
  const additionalFolders = value['projectAdditionalFolders'];
  if (isPlainObject(additionalFolders)) {
    settings.projectAdditionalFolders = Object.fromEntries(persistedProjects.flatMap(project => {
      const folders = boundedStringArray(additionalFolders[project], MAX_PROJECT_ADDITIONAL_FOLDERS)
        .filter(folder => folder !== project && isAbsolute(folder) && !folder.includes('\0'));
      return folders.length ? [[project, folders]] : [];
    }));
  }
  const requestedActive = boundedString(value['activeProject'], 32_768);
  settings.activeProject = requestedActive && settings.projects.includes(requestedActive)
    ? requestedActive
    : settings.projects[0];
  if (value['sidebar'] !== undefined) {
    settings.sidebar = parseSidebarPreferences(value['sidebar'], settings.projects);
  }

  if (isPlainObject(value['activeSession'])) {
    const projectPath = boundedString(value['activeSession']['projectPath'], 32_768);
    const sessionId = boundedString(value['activeSession']['sessionId'], 64);
    if (projectPath && sessionId && settings.projects.includes(projectPath) && SESSION_ID_PATTERN.test(sessionId)) {
      settings.activeSession = { projectPath, sessionId };
    }
  }

  if (Array.isArray(value['sessionTranscriptSelections'])) {
    const selections = new Map<string, SessionTranscriptSelection>();
    for (const item of value['sessionTranscriptSelections']) {
      if (!isPlainObject(item)) continue;
      const projectPath = boundedString(item['projectPath'], 32_768);
      const sessionId = boundedString(item['sessionId'], 64)?.toLowerCase();
      const catalogProjectPath = boundedString(item['catalogProjectPath'], 32_768);
      const transcriptPath = boundedString(item['transcriptPath'], 32_768);
      const scope = item['scope'];
      if (!projectPath || !settings.projects.includes(projectPath) || !sessionId || !SESSION_ID_PATTERN.test(sessionId)
        || !catalogProjectPath || !isAbsolute(catalogProjectPath) || catalogProjectPath.includes('\0')
        || !transcriptPath || !isAbsolute(transcriptPath) || transcriptPath.includes('\0')
        || basename(transcriptPath).toLowerCase() !== `${sessionId}.jsonl`
        || (scope !== 'current' && scope !== 'repository' && scope !== 'all')) continue;
      selections.set(`${projectPath}\0${sessionId}`, { projectPath, sessionId, catalogProjectPath, scope, transcriptPath });
    }
    settings.sessionTranscriptSelections = [...selections.values()];
  }

  const archived = new Set<string>();
  if (Array.isArray(value['archivedSessions'])) {
    const knownProjects = new Set(settings.projects);
    settings.archivedSessions = [];
    for (const item of value['archivedSessions']) {
      if (!isPlainObject(item)) continue;
      const projectPath = boundedString(item['projectPath'], 32_768);
      const sessionId = boundedString(item['sessionId'], 64);
      if (!projectPath || !sessionId || !knownProjects.has(projectPath) || !SESSION_ID_PATTERN.test(sessionId)) continue;
      const key = archiveKey({ projectPath, sessionId });
      if (archived.has(key)) continue;
      archived.add(key);
      settings.archivedSessions.push({ projectPath, sessionId, title: boundedString(item['title'], 512), archivedAt: boundedString(item['archivedAt'], 64) });
    }
    if (settings.activeSession && archived.has(archiveKey(settings.activeSession))) delete settings.activeSession;
  }
  if (Array.isArray(value['pinnedSessions'])) {
    const seen = new Set<string>();
    for (const item of value['pinnedSessions']) {
      if (!isPlainObject(item)) continue;
      const projectPath = boundedString(item['projectPath'], 32_768);
      const sessionId = boundedString(item['sessionId'], 64);
      const title = boundedString(item['title'], 512);
      const pinnedAt = boundedString(item['pinnedAt'], 64);
      if (!projectPath || !settings.projects.includes(projectPath) || !sessionId
        || !SESSION_ID_PATTERN.test(sessionId) || !title || !pinnedAt
        || Number.isNaN(Date.parse(pinnedAt))) continue;
      const key = `${projectPath}\0${sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      settings.pinnedSessions.push({ projectPath, sessionId, title, pinnedAt });
      if (settings.pinnedSessions.length >= MAX_PINNED_SESSIONS) break;
    }
    settings.pinnedSessions.sort((left, right) => right.pinnedAt.localeCompare(left.pinnedAt));
  }
  if (isPlainObject(value['trustedWorkspaces'])) {
    for (const [workspace, record] of Object.entries(value['trustedWorkspaces'])) {
      if (workspace.length > 32_768 || !isPlainObject(record)) continue;
      const fingerprint = boundedString(record['fingerprint'], 128);
      const trustedAt = boundedString(record['trustedAt'], 64);
      if (fingerprint && trustedAt) settings.trustedWorkspaces[workspace] = { fingerprint, trustedAt };
    }
  }
  settings.pinnedSessions = settings.pinnedSessions.filter((pin) => !archived.has(archiveKey(pin)));
  return settings;
}

export function publicSettings(settings: PersistedSettings): PublicSettings {
  const {
    version, theme, model, apiBaseUrl, activeProject, activeSession, projects, pinnedSessions, telemetryEnabled,
    bypassPermissionsModeAccepted, voice, notifications, modelPickerVisibility, sidebar, collapseThoughtsByDefault, botsKeepAwake,
  } = settings;
  return {
    version,
    theme,
    model,
    apiBaseUrl,
    activeProject,
    activeSession: activeSession ? { ...activeSession } : undefined,
    projects: [...projects],
    ...(settings.archivedSessions ? { archivedSessions: settings.archivedSessions.map((item) => ({ ...item })) } : {}),
    pinnedSessions: pinnedSessions.map((session) => ({ ...session })),
    ...(typeof telemetryEnabled === 'boolean' ? { telemetryEnabled } : {}),
    ...(typeof collapseThoughtsByDefault === 'boolean' ? { collapseThoughtsByDefault } : {}),
    ...(settings.pendingMessagePriority ? { pendingMessagePriority: settings.pendingMessagePriority } : {}),
    ...(settings.voiceFlowUseNow !== undefined ? { voiceFlowUseNow: settings.voiceFlowUseNow } : {}),
    ...(settings.audioDurationSeconds !== undefined ? { audioDurationSeconds: settings.audioDurationSeconds } : {}),
    ...(typeof botsKeepAwake === 'boolean' ? { botsKeepAwake } : {}),
    ...(bypassPermissionsModeAccepted ? { bypassPermissionsModeAccepted: true } : {}),
    ...(voice ? { voice: parseVoicePreferences(voice) } : {}),
    ...(notifications ? { notifications: { ...notifications } } : {}),
    ...(modelPickerVisibility ? { modelPickerVisibility: cloneModelPickerVisibility(modelPickerVisibility) } : {}),
    ...(sidebar ? { sidebar: cloneSidebarPreferences(sidebar) } : {}),
  };
}

export function parseSidebarPreferences(value: unknown, projects: readonly string[]): SidebarPreferences {
  const input = isPlainObject(value) ? value : {};
  const organization = input['organization'] === 'list' ? 'list' : 'project';
  const chatSort = input['chatSort'] === 'priority' || input['chatSort'] === 'manual' ? input['chatSort'] : 'updated';
  const manualSessionOrder: Record<string, string[]> = {};
  if (isPlainObject(input['manualSessionOrder'])) {
    const groups = new Set([...projects, ...Object.values(GLOBAL_SESSION_ORDER_KEYS)]);
    for (const [group, rawOrder] of Object.entries(input['manualSessionOrder'])) {
      if (!groups.has(group) || !Array.isArray(rawOrder)) continue;
      const seen = new Set<string>();
      for (const sessionId of rawOrder) {
        if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId) || seen.has(sessionId)) continue;
        seen.add(sessionId);
        if (seen.size >= 200) break;
      }
      if (seen.size > 0) manualSessionOrder[group] = [...seen];
    }
  }
  // Like the organization and the sort, the mode is Home unless it is one of ours.
  const mode = input['mode'] === 'bots' || input['mode'] === 'teams' || input['mode'] === 'friends' || input['mode'] === 'apps' ? input['mode'] : 'home';
  const preferences: SidebarPreferences = { organization, chatSort, manualSessionOrder, mode };
  // `expandedBots` and `teamsDrawerWidth` stay unset until the owner first sets them, and a value that is not one of ours leaves them unset.
  if (Array.isArray(input['expandedBots'])) {
    const expanded = new Set<string>();
    for (const botId of input['expandedBots']) {
      const bounded = boundedString(botId, 128);
      if (bounded) expanded.add(bounded);
      if (expanded.size >= MAX_EXPANDED_BOTS) break;
    }
    preferences.expandedBots = [...expanded];
  }
  const drawerWidth = input['teamsDrawerWidth'];
  if (typeof drawerWidth === 'number' && Number.isFinite(drawerWidth)) {
    const width = Math.round(drawerWidth);
    if (width >= MIN_TEAMS_DRAWER_WIDTH && width <= MAX_TEAMS_DRAWER_WIDTH) preferences.teamsDrawerWidth = width;
  }
  return preferences;
}

/**
 * Apply a sidebar update over what is saved. The keys the update leaves out keep their saved value, so the part of the
 * app that saves the sidebar mode, the open Bots or the Teams panel width need not know the organization and sort, and the
 * reverse. Anything that is not an object resets the preferences to the defaults.
 */
export function patchSidebarPreferences(saved: SidebarPreferences | undefined, update: unknown, projects: readonly string[]): SidebarPreferences {
  return parseSidebarPreferences(isPlainObject(update) ? { ...saved, ...update } : update, projects);
}

function cloneSidebarPreferences(value: SidebarPreferences): SidebarPreferences {
  return {
    organization: value.organization,
    chatSort: value.chatSort,
    manualSessionOrder: Object.fromEntries(
      Object.entries(value.manualSessionOrder).map(([projectPath, sessionIds]) => [projectPath, [...sessionIds]]),
    ),
    mode: value.mode,
    ...(value.expandedBots ? { expandedBots: [...value.expandedBots] } : {}),
    ...(value.teamsDrawerWidth !== undefined ? { teamsDrawerWidth: value.teamsDrawerWidth } : {}),
  };
}

function parseProviderModelPickerVisibility(value: unknown): ProviderModelPickerVisibility | undefined {
  if (!isPlainObject(value)) return undefined;
  const parsed: ProviderModelPickerVisibility = {};
  if (value['showInModelPicker'] === true || value['showInModelPicker'] === false) {
    parsed.showInModelPicker = value['showInModelPicker'];
  }
  if (value['visibleModelIds'] === null) {
    parsed.visibleModelIds = undefined;
  } else if (Array.isArray(value['visibleModelIds'])) {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of value['visibleModelIds']) {
      const id = boundedString(item, MAX_MODEL_ID_LENGTH);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= MAX_MODEL_PICKER_MODELS_PER_PROVIDER) break;
    }
    parsed.visibleModelIds = ids;
  }
  return parsed;
}

export function parseModelPickerVisibility(value: unknown): ModelPickerVisibilitySettings {
  if (!isPlainObject(value)) return {};
  const out: ModelPickerVisibilitySettings = {};
  for (const [providerId, rawVisibility] of Object.entries(value)) {
    const boundedProviderId = boundedString(providerId, MAX_PROVIDER_ID_LENGTH);
    if (!boundedProviderId) continue;
    const parsed = parseProviderModelPickerVisibility(rawVisibility);
    if (!parsed) continue;
    out[boundedProviderId] = parsed;
    if (Object.keys(out).length >= MAX_MODEL_PICKER_PROVIDERS) break;
  }
  return out;
}

function cloneModelPickerVisibility(
  value: ModelPickerVisibilitySettings,
): ModelPickerVisibilitySettings {
  return Object.fromEntries(
    Object.entries(value).map(([providerId, visibility]) => [
      providerId,
      {
        ...(visibility.showInModelPicker !== undefined
          ? { showInModelPicker: visibility.showInModelPicker }
          : {}),
        ...(visibility.visibleModelIds !== undefined
          ? { visibleModelIds: [...visibility.visibleModelIds] }
          : {}),
      },
    ]),
  );
}

export function canonicalWorkspace(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 32_768 || input.includes('\0')) {
    throw new Error('invalid workspace path');
  }
  const absolute = isAbsolute(input) ? normalize(input) : resolve(input);
  const canonical = realpathSync.native(absolute);
  if (!lstatSync(canonical).isDirectory()) throw new Error('workspace path is not a directory');
  return canonical.normalize('NFC');
}

export function withAddedProject(settings: PersistedSettings, projectPath: string): PersistedSettings {
  const existing = settings.projects.includes(projectPath);
  if (!existing && settings.projects.length >= MAX_PROJECTS) {
    throw new Error(`Project limit reached (${MAX_PROJECTS}). Remove a project before adding another.`);
  }
  return {
    ...settings,
    activeProject: settings.activeProject ?? projectPath,
    activeSession: settings.activeSession ? { ...settings.activeSession } : undefined,
    projects: existing ? [...settings.projects] : [projectPath, ...settings.projects],
    pinnedSessions: settings.pinnedSessions.map((session) => ({ ...session })),
    trustedWorkspaces: { ...settings.trustedWorkspaces },
  };
}

export function withActiveProject(settings: PersistedSettings, projectPath: string): PersistedSettings {
  if (!settings.projects.includes(projectPath)) throw new Error('project is not in the project list');
  return {
    ...settings,
    activeProject: projectPath,
    activeSession: settings.activeSession ? { ...settings.activeSession } : undefined,
    projects: [...settings.projects],
    pinnedSessions: settings.pinnedSessions.map((session) => ({ ...session })),
    trustedWorkspaces: { ...settings.trustedWorkspaces },
  };
}

export function withoutProject(settings: PersistedSettings, projectPath: string): PersistedSettings {
  if (!settings.projects.includes(projectPath)) throw new Error('project is not in the project list');
  const projects = settings.projects.filter((path) => path !== projectPath);
  const trustedWorkspaces = { ...settings.trustedWorkspaces };
  delete trustedWorkspaces[projectPath];
  const projectAdditionalFolders = { ...settings.projectAdditionalFolders };
  delete projectAdditionalFolders[projectPath];
  const activeSession = settings.activeSession?.projectPath === projectPath
    ? undefined
    : settings.activeSession ? { ...settings.activeSession } : undefined;
  return {
    ...settings,
    activeProject: settings.activeProject === projectPath ? projects[0] : settings.activeProject,
    activeSession,
    projects,
    ...(settings.projectAdditionalFolders ? { projectAdditionalFolders } : {}),
    pinnedSessions: settings.pinnedSessions
      .filter((session) => session.projectPath !== projectPath)
      .map((session) => ({ ...session })),
    ...(settings.sessionTranscriptSelections ? {
      sessionTranscriptSelections: settings.sessionTranscriptSelections.filter((selection) => selection.projectPath !== projectPath),
    } : {}),
    ...(settings.sidebar ? {
      sidebar: {
        ...settings.sidebar,
        manualSessionOrder: Object.fromEntries(
          Object.entries(settings.sidebar.manualSessionOrder)
            .filter(([path]) => path !== projectPath)
            .map(([path, sessionIds]) => [path, [...sessionIds]]),
        ),
      },
    } : {}),
    trustedWorkspaces,
  };
}

export function withSessionPinned(
  settings: PersistedSettings,
  session: PinnedSessionRecord,
  pinned: boolean,
): PersistedSettings {
  if (!settings.projects.includes(session.projectPath)) throw new Error('project is not in the project list');
  const matches = (item: PinnedSessionRecord): boolean => (
    item.projectPath === session.projectPath && item.sessionId === session.sessionId
  );
  const existing = settings.pinnedSessions.filter((item) => !matches(item));
  if (pinned && existing.length >= MAX_PINNED_SESSIONS) {
    throw new Error(`Pinned session limit reached (${MAX_PINNED_SESSIONS}). Unpin a session before adding another.`);
  }
  return {
    ...settings,
    projects: [...settings.projects],
    activeSession: settings.activeSession ? { ...settings.activeSession } : undefined,
    pinnedSessions: pinned ? [{ ...session }, ...existing] : existing,
    trustedWorkspaces: { ...settings.trustedWorkspaces },
  };
}

function hashBuffer(hash: ReturnType<typeof createHash>, budget: FingerprintBudget, value: Buffer): void {
  if (value.byteLength > budget.remainingBytes) {
    throw new Error('workspace executable configuration exceeds the safe trust fingerprint limit');
  }
  hash.update(value);
  budget.remainingBytes -= value.byteLength;
}

function hashFile(hash: ReturnType<typeof createHash>, budget: FingerprintBudget, filePath: string, size: number): void {
  if (size > budget.remainingBytes) {
    throw new Error('workspace executable configuration exceeds the safe trust fingerprint limit');
  }
  hashBuffer(hash, budget, readFileSync(filePath));
}

function hashWorkspacePath(
  hash: ReturnType<typeof createHash>,
  root: string,
  relativePath: string,
  budget: FingerprintBudget,
  depth = 0,
): void {
  hash.update(relativePath);
  hash.update('\0');
  if (!existsSync(join(root, relativePath))) {
    hash.update('absent\0');
    return;
  }
  if (budget.remainingEntries <= 0) {
    throw new Error('workspace executable configuration exceeds the safe trust fingerprint entry limit');
  }
  budget.remainingEntries -= 1;

  const path = join(root, relativePath);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    hash.update('symlink\0');
    hash.update(readlinkSync(path));
    hash.update('\0');
    const target = statSync(path);
    if (target.isFile()) {
      hash.update(`target-file:${target.size}\0`);
      hashFile(hash, budget, path, target.size);
      hash.update('\0');
      return;
    }
    if (!target.isDirectory()) {
      hash.update(`target-non-file:${target.mode}\0`);
      return;
    }
    hash.update('target-dir\0');
    if (depth >= MAX_TRUST_FINGERPRINT_DEPTH) {
      throw new Error('workspace executable configuration exceeds the safe trust fingerprint depth');
    }
    for (const entry of readdirSync(path).sort((left, right) => left.localeCompare(right))) {
      hashWorkspacePath(hash, root, join(relativePath, entry), budget, depth + 1);
    }
    return;
  }
  if (stat.isDirectory()) {
    hash.update('dir\0');
    if (depth >= MAX_TRUST_FINGERPRINT_DEPTH) {
      throw new Error('workspace executable configuration exceeds the safe trust fingerprint depth');
    }
    const entries = readdirSync(path).sort((left, right) => left.localeCompare(right));
    for (const entry of entries) {
      if (budget.remainingEntries <= 0) {
        throw new Error('workspace executable configuration exceeds the safe trust fingerprint entry limit');
      }
      hashWorkspacePath(hash, root, join(relativePath, entry), budget, depth + 1);
    }
    return;
  }
  if (!stat.isFile()) {
    hash.update(`non-file:${stat.mode}\0`);
    return;
  }
  hash.update(`file:${stat.size}\0`);
  hashFile(hash, budget, path, stat.size);
  hash.update('\0');
}

/** Hash executable project configuration, agents/plugins, and project memory with explicit absence markers. */
export function workspaceFingerprint(workspace: string): string {
  const root = canonicalWorkspace(workspace);
  const hash = createHash('sha256');
  const budget: FingerprintBudget = {
    remainingBytes: MAX_TRUST_FINGERPRINT_BYTES,
    remainingEntries: MAX_TRUST_FINGERPRINT_ENTRIES,
  };
  hash.update('lingxi-workspace-trust-v1\0');
  for (const relativePath of [...TRUST_CONFIG_PATHS, ...TRUST_MEMORY_PATHS, ...TRUST_DIRECTORY_PATHS]) {
    hashWorkspacePath(hash, root, relativePath, budget);
  }
  return hash.digest('hex');
}

export function workspaceTrust(settings: PersistedSettings, workspace: string): {
  trusted: boolean;
  fingerprint: string;
} {
  const canonical = canonicalWorkspace(workspace);
  const fingerprint = workspaceFingerprint(canonical);
  return {
    trusted: settings.trustedWorkspaces[canonical]?.fingerprint === fingerprint,
    fingerprint,
  };
}

export function setWorkspaceTrust(
  settings: PersistedSettings,
  workspace: string,
  trusted: boolean,
  now = new Date(),
): PersistedSettings {
  const canonical = canonicalWorkspace(workspace);
  const records = { ...settings.trustedWorkspaces };
  if (trusted) {
    records[canonical] = { fingerprint: workspaceFingerprint(canonical), trustedAt: now.toISOString() };
  } else {
    delete records[canonical];
  }
  return { ...settings, trustedWorkspaces: records };
}

export const CONFIG_DIR_ENV = 'LINGXI_CONFIG_DIR';
export const ENV_ALLOWLIST = [
  'HOME', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SHELL',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NIX_SSL_CERT_FILE',
  CONFIG_DIR_ENV,
] as const;

export function buildBridgeEnvironment(source: NodeJS.ProcessEnv, apiBaseUrl?: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) result[name] = value;
  }
  if (apiBaseUrl) result['LINGXI_API_BASE_URL'] = apiBaseUrl;
  return result;
}

/** Packaged Mod compilation uses the app-owned Bun sidecar; development may opt into a path or use PATH. */
export function resolveModBunExecutable(options: {
  isPackaged: boolean;
  resourcesPath?: string;
  configuredPath?: string;
  platform?: NodeJS.Platform;
}): string | undefined {
  if (options.isPackaged) {
    if (!options.resourcesPath) throw new Error('packaged resources path is unavailable');
    const platform = options.platform ?? process.platform;
    return join(options.resourcesPath, 'bin', platform === 'win32' ? 'bun.exe' : 'bun');
  }
  const configured = options.configuredPath;
  return configured && configured.length > 0 && !configured.includes('\0') ? configured : undefined;
}

/** How long the engine waits for a remote device to answer a permission prompt, in seconds. */
export const REMOTE_PERMISSION_TIMEOUT_SECS = 1800;
/** The same for a Bot, whose owner may be away for a day; the most bridge-server accepts. */
export const BOT_PERMISSION_TIMEOUT_SECS = 86_400;

export function buildBridgeArguments(config: {
  appVersion?: string;
  workspace: string;
  bridgeDir: string;
  sessionId?: string;
  listSessionsJson?: boolean;
  sessionTranscriptPath?: string;
  restoreDraft?: boolean;
  durableDraftTitle?: string;
  /** Device default for a newly allocated draft, applied before startup hooks. */
  initialConversationMode?: 'chat' | 'code';
  expectedConversationMode?: 'chat' | 'code';
  sessionScope?: 'current' | 'repository' | 'all';
  additionalDirectories?: readonly string[];
  promptDirectories?: readonly string[];
  initialProjectRoot?: string;
  configHome?: string;
  globalConfigPath?: string;
  userSettingsOnly?: boolean;
  model?: string;
  hasCredentialStdin?: boolean;
  trusted: boolean;
  /** Private parent-to-bridge verdict for the local Insights command gate. */
  allowInsights?: boolean;
  /** Private parent-to-bridge verdict for the local team-onboarding command. */
  allowTeamOnboarding?: boolean;
  packagedCredentialBoundary?: boolean;
  scheduledController?: boolean;
  remoteControlEnabled?: boolean;
  /** How long a remote device has to answer a permission prompt; {@link REMOTE_PERMISSION_TIMEOUT_SECS} when absent. */
  permissionTimeoutSecs?: number;
}): string[] {
  if (config.listSessionsJson) {
    return ['--cwd', config.workspace, '--list-sessions-json',
      ...(config.sessionScope ? ['--session-scope', config.sessionScope] : []),
      ...(config.sessionId ? ['--session-id', config.sessionId] : []),
      ...(config.sessionTranscriptPath ? ['--session-transcript-path', config.sessionTranscriptPath] : [])];
  }
  const args = ['--cwd', config.workspace, '--bridge-dir', config.bridgeDir];
  if (config.appVersion) args.push('--app-version', config.appVersion);
  if (config.sessionId) args.push('--session-id', config.sessionId);
  if (config.sessionTranscriptPath) args.push('--session-transcript-path', config.sessionTranscriptPath);
  if (config.restoreDraft) args.push('--restore-draft');
  if (config.durableDraftTitle) args.push('--durable-draft-title', config.durableDraftTitle);
  if (config.initialConversationMode) args.push('--initial-conversation-mode', config.initialConversationMode);
  if (config.expectedConversationMode) args.push('--expected-conversation-mode', config.expectedConversationMode);
  if (config.initialProjectRoot) args.push('--session-project-root', config.initialProjectRoot);
  if (config.configHome) args.push('--session-config-home', config.configHome);
  if (config.globalConfigPath) args.push('--session-global-config-path', config.globalConfigPath);
  if (config.userSettingsOnly) args.push('--session-user-settings-only');
  for (const directory of config.additionalDirectories ?? []) args.push('--add-dir', directory);
  for (const directory of config.promptDirectories ?? []) args.push('--session-prompt-directory', directory);
  if (config.model) args.push('--model', config.model);
  if (config.hasCredentialStdin) args.push('--credential-stdin');
  if (config.trusted) args.push('--trusted-workspace');
  if (typeof config.allowInsights === 'boolean') {
    args.push('--host-insights-policy-gate', String(config.allowInsights));
  }
  if (typeof config.allowTeamOnboarding === 'boolean') {
    args.push('--host-team-onboarding-policy-gate', String(config.allowTeamOnboarding));
  }
  if (config.remoteControlEnabled) {
    args.push('--permission-timeout-secs', String(config.permissionTimeoutSecs ?? REMOTE_PERMISSION_TIMEOUT_SECS), '--ask-user-question-timeout', 'never');
  }
  if (config.scheduledController) args.push('--scheduled-controller');
  if (config.packagedCredentialBoundary) args.push('--packaged-credential-stdin-only');
  return args;
}

/** Serialize the one-shot credential payload consumed by bridge-server.
 *
 * Keep this boundary explicitly snake_case: it is a Rust serde contract, not
 * an Electron/JavaScript object passed over IPC.
 */
export function buildCredentialEnvelope(config: {
  botSkillProfile?: BotSkillProfile;
  botAccountSkills?: string;
  providerAccountHome?: string;
  providerAccountBackend?: 'desktop-broker:development' | 'desktop-broker:production';
  providerAccounts?: ProviderAccountSnapshot;
  providerAccountCredentials?: Record<string, RuntimeProviderAccountCredential>;
  pluginSecrets?: Record<string, Record<string, string>>;
}): string {
  return `${JSON.stringify({
    ...(config.providerAccountHome ? { provider_account_home: config.providerAccountHome } : {}),
    ...(config.providerAccountBackend ? { provider_account_backend: config.providerAccountBackend } : {}),
    ...(config.providerAccounts ? { provider_accounts: config.providerAccounts, provider_account_credentials: config.providerAccountCredentials ?? {} } : {}),
    plugin_secrets: config.pluginSecrets ?? {},
    ...(config.botSkillProfile ? { bot_skill_profile: config.botSkillProfile } : {}),
    ...(config.botSkillProfile && config.botAccountSkills ? { bot_account_skills: JSON.parse(config.botAccountSkills) } : {}),
  })}\n`;
}

interface DiagnosticHistory {
  entries: DiagnosticEntry[];
  lines: string[];
  needsNewline: boolean;
}

function restoreDiagnostics(filePath: string): Promise<DiagnosticHistory> {
  const empty: DiagnosticHistory = { entries: [], lines: [], needsNewline: false };
  return new Promise<DiagnosticHistory>((resolveHistory, reject) => {
    const source = fileURLToPath(import.meta.url);
    const folder = dirname(source);
    const root = basename(folder) === 'chunks' ? dirname(folder) : folder;
    const inSource = source.endsWith('.ts');
    const worker = new Worker(join(root, inSource ? 'diagnosticHistoryWorker.ts' : 'diagnosticHistoryWorker.js'), {
      workerData: { filePath },
      // --import expects a module specifier. A Windows drive is otherwise parsed as a URL scheme.
      execArgv: inSource ? ['--import', pathToFileURL(join(root, '../../../../packages/bridge-client/node_modules/tsx/dist/loader.mjs')).href] : [],
    });
    const timeout = setTimeout(() => { void worker.terminate(); resolveHistory(empty); }, 10_000);
    worker.once('message', (history: DiagnosticHistory) => { clearTimeout(timeout); resolveHistory(history); });
    worker.once('error', error => { clearTimeout(timeout); reject(error); });
    worker.once('exit', () => { clearTimeout(timeout); resolveHistory(empty); });
  }).catch(() => empty);
}

const ENGINE_LOG_SLICE = 32;
const ENGINE_LOG_ENTRIES = 1_024;
const ENGINE_LOG_CHARACTERS = 512 * 1024;
type PendingDiagnostic = {
  timestamp: string;
  level: DiagnosticEntry['level'];
  length: number;
} & (
  | { details: Record<string, unknown>; secrets: readonly string[] }
  | { source: DiagnosticEntry['source']; message: string }
);

export class DiagnosticBuffer {
  private readonly entries: DiagnosticEntry[] = [];
  private oldestEntry = 0;
  private readonly liveWriter: DiagnosticFileWriter | undefined;
  private readonly errorWriter: DiagnosticFileWriter | undefined;
  private readonly engineLogs = new Set<PendingDiagnostic>();
  private readonly engineInfo = new Set<PendingDiagnostic>();
  private engineCharacters = 0;
  private engineDropped = 0;
  private engineBudget = ENGINE_LOG_SLICE;
  private engineDrain?: Promise<void>;
  readonly ready: Promise<void>;

  constructor(filePath?: string) {
    if (!filePath) { this.ready = Promise.resolve(); return; }
    // No live appends until the worker has read the previous file. Both writer
    // queues and the public ring remain bounded while startup events arrive.
    const history = restoreDiagnostics(filePath);
    this.ready = history.then(({ entries }) => {
      const room = MAX_DIAGNOSTICS - this.entries.length;
      if (room > 0) this.entries.unshift(...entries.slice(-room));
    });
    this.liveWriter = new DiagnosticFileWriter(filePath, 'live', MAX_DIAGNOSTICS, history);
    this.errorWriter = new DiagnosticFileWriter(`${filePath}.errors`, 'errors');
  }

  get pendingCount(): number { return this.engineLogs.size; }

  add(level: DiagnosticEntry['level'], source: DiagnosticEntry['source'], input: unknown, secrets: readonly string[] = []): void {
    this.accept(level, source, sanitizeDiagnostic(input, secrets));
  }

  addEvent(level: DiagnosticEntry['level'], source: DiagnosticEntry['source'], event: string,
    details: Record<string, unknown>, secrets: readonly string[] = []): void {
    if (source === 'bridge' && event === 'engine_log') {
      this.scheduleEngineDrain();
      if (this.engineBudget <= 0) {
        this.defer({ timestamp: new Date().toISOString(), level, details, secrets, length: String(details['message']).length });
        return;
      }
      this.engineBudget--;
    }
    this.accept(level, source, diagnosticEvent(event, details, secrets));
  }

  private accept(level: DiagnosticEntry['level'], source: DiagnosticEntry['source'], message: string): void {
    const timestamp = new Date().toISOString();
    // Host events must not overtake already received engine lines. Keep one
    // insertion order for the public ring, persisted history and failure log.
    if (this.engineLogs.size) this.defer({ timestamp, level, source, message, length: message.length });
    else this.enqueue({ timestamp, level, source, message });
  }

  private defer(entry: PendingDiagnostic): void {
    if (entry.length > ENGINE_LOG_CHARACTERS) { this.engineDropped++; return; }
    // The Set orders even events received in the same millisecond. Discard
    // before costly redaction/encoding, evicting ordinary lines first.
    while (this.engineLogs.size >= ENGINE_LOG_ENTRIES || this.engineCharacters + entry.length > ENGINE_LOG_CHARACTERS) {
      const oldest = this.engineInfo.values().next().value ??
        (entry.level === 'info' ? undefined : this.engineLogs.values().next().value);
      this.engineDropped++;
      if (!oldest) return;
      this.removeEngineLog(oldest);
    }
    this.engineLogs.add(entry);
    if (entry.level === 'info') this.engineInfo.add(entry);
    this.engineCharacters += entry.length;
  }

  private removeEngineLog(entry: PendingDiagnostic): void {
    this.engineLogs.delete(entry);
    this.engineInfo.delete(entry);
    this.engineCharacters -= entry.length;
  }

  private scheduleEngineDrain(): void {
    if (this.engineDrain) return;
    this.engineDrain = new Promise<void>(resolve => {
      const drain = () => {
        this.engineBudget = ENGINE_LOG_SLICE;
        const end = performance.now() + 4;
        for (const entry of this.engineLogs) {
          this.removeEngineLog(entry);
          const { timestamp, level } = entry;
          this.enqueue('details' in entry
            ? { timestamp, level, source: 'bridge', message: diagnosticEvent('engine_log', entry.details, entry.secrets) }
            : { timestamp, level, source: entry.source, message: entry.message });
          if (--this.engineBudget === 0 || performance.now() >= end) { this.engineBudget = 0; break; }
        }
        if (this.engineLogs.size) { setImmediate(drain); return; }
        if (this.engineDropped) {
          this.addEvent('warn', 'host', 'diagnostic_backlog_dropped', { queue: 'engine', count: this.engineDropped });
          this.engineDropped = 0;
        }
        this.engineDrain = undefined;
        resolve();
      };
      setImmediate(drain);
    });
  }

  private enqueue(entry: DiagnosticEntry): void {
    if (this.entries.length < MAX_DIAGNOSTICS) this.entries.push(entry);
    else {
      this.entries[this.oldestEntry] = entry;
      this.oldestEntry = (this.oldestEntry + 1) % MAX_DIAGNOSTICS;
    }
    if (!this.liveWriter) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.liveWriter.add(line);
    // Keep failures independently of the busy 200-entry live diagnostics buffer.
    if (entry.level !== 'info') this.errorWriter?.add(line);
  }

  snapshot(): DiagnosticEntry[] {
    return Array.from({ length: this.entries.length }, (_, index) => ({
      ...this.entries[(this.oldestEntry + index) % this.entries.length]!,
    }));
  }

  /** Drain queued file writes after shutdown producers have stopped. */
  async flush(): Promise<void> {
    while (this.engineDrain) await this.engineDrain;
    await Promise.all([this.ready, this.liveWriter?.flush(), this.errorWriter?.flush()]);
  }
}
