/**
 * The device-level (Electron store) settings shape, in ONE place.
 *
 * `PublicSettings` crosses all three processes — the main process persists
 * it (`main/host-utils.ts`), the preload bridge hands it over the context
 * bridge (`preload/index.ts`), and the renderer reads it off
 * `window.lingxi` (`renderer/bridge/lingxi.d.ts`) — and it used to be
 * declared independently in each of them. That is exactly the shape
 * `shared/clientCommands.ts` exists to prevent for the command surface, and
 * it drifted the same way: when `bypassPermissionsModeAccepted` was added
 * for the Permissions settings page, two of the three copies grew the field
 * and the preload one did not, so the value the main process really sends
 * was invisible to the type the renderer's own bridge declaration derives
 * from. Nothing broke, because both readers happened to go through the other
 * two copies — a third copy that silently disagrees is a bug waiting for its
 * first reader, not a harmless duplication.
 *
 * This module is TYPES plus the one version constant, with no imports
 * beyond the standard library and sibling `shared/` modules (never `main/`
 * or `renderer/`), so all three targets can take it without dragging a
 * process-specific dependency across a boundary.
 */

import type { VoicePreferences } from './voicePreferences.js';
export type { VoicePreferences } from './voicePreferences.js';
import type { NotificationPreferences } from './notificationPreferences.js';
export type { NotificationPreferences } from './notificationPreferences.js';
import type { ConversationSpace } from './conversationSpaces.js';

/** Schema version of the persisted device settings file. */
export const SETTINGS_VERSION = 1 as const;

/** A session identified by the project it belongs to. */
export interface SessionRef {
  /** The engine's real workspace, independent of logical project ownership. */
  projectPath: string;
  sessionId: string;
  /** Desktop-owned conversations carry their fixed logical owner explicitly. */
  projectId?: string | null;
  mode?: ConversationSpace;
}

/** Explicit workflows that must not reuse the current unsent chat. */
export type NewSessionPurpose = import('./localApps.js').LocalAppSessionPurpose | { kind: 'create-bot' };

/** A session the user pinned, as persisted (the pin time is assigned by the main process). */
export interface PinnedSessionRecord extends SessionRef {
  title: string;
  pinnedAt: string;
}

/** What a caller supplies to pin a session — `pinnedAt` is the main process's to assign. */
export type SessionPinInput = Omit<PinnedSessionRecord, 'pinnedAt'>;

export interface ProviderModelPickerVisibility {
  showInModelPicker?: boolean;
  visibleModelIds?: string[];
}

export type ModelPickerVisibilitySettings = Record<string, ProviderModelPickerVisibility>;

/** What the desktop sidebar lists; the rail selects Home, Bots, Teams, Friends or Apps. */
export type SidebarMode = 'home' | 'bots' | 'teams' | 'friends' | 'apps';

/** These groups have no project. Their keys cannot collide with absolute project paths. */
export const GLOBAL_SESSION_ORDER_KEYS = { chat: 'global:chat', code: 'global:code' } as const;

/** Preferences that govern how project chats are organized in the desktop sidebar. */
export interface SidebarPreferences {
  organization: 'project' | 'list';
  chatSort: 'priority' | 'updated' | 'manual';
  /** Session IDs in user-defined order, keyed by project path or GLOBAL_SESSION_ORDER_KEYS. */
  manualSessionOrder: Record<string, string[]>;
  /** The mode the owner last chose: Home until they first switch it. */
  mode: SidebarMode;
  /** The Bots whose chats the Bots sidebar lists open. Omitted until the owner first opens or closes one. */
  expandedBots?: string[];
  /** The width, in CSS pixels, the owner gave the Teams details panel. Omitted until they first resize it. */
  teamsDrawerWidth?: number;
}

export interface ArchivedSessionRecord extends SessionRef { title?: string; archivedAt?: string }

export type PendingMessagePriority = 'now' | 'next' | 'later';

export function isPendingMessagePriority(value: unknown): value is PendingMessagePriority {
  return value === 'now' || value === 'next' || value === 'later';
}

/** Device settings exposed to the renderer. Workspace trust remains private to the host. */
export interface PublicSettings {
  /** Applied by the Desktop host to new main-chat messages. Unset preserves Later. */
  pendingMessagePriority?: PendingMessagePriority;
  /** Consent for performance diagnostics; separate from crash reporting. */
  telemetryEnabled?: boolean;
  archivedSessions?: ArchivedSessionRecord[];
  version: typeof SETTINGS_VERSION;
  theme?: 'dark' | 'light' | 'system';
  collapseThoughtsByDefault?: boolean;
  /** Keep this computer awake while Bots work or a Bot's routine is about to run. Off, and omitted, until the owner turns it on. */
  botsKeepAwake?: boolean;
  voiceFlowUseNow?: boolean;
  audioDurationSeconds?: number;
  model?: string;
  apiBaseUrl?: string;
  activeProject?: string;
  activeSession?: SessionRef;
  projects: string[];
  pinnedSessions: PinnedSessionRecord[];
  /**
   * Read-only surface of `PersistedSettings.bypassPermissionsModeAccepted`
   * (Task 18: the Permissions settings page renders this as a fixed `设备`
   * row so a person can see whether the one-time Bypass Permissions
   * acceptance has already happened, without exposing a way to SET it from
   * here — the only writer stays the blocking acceptance dialog
   * (`src/main/index.ts`). Omitted (not `false`) when unset, matching every
   * other optional field here.
   */
  bypassPermissionsModeAccepted?: boolean;
  /**
   * Voice recognition/synthesis preferences (Task 4: mirrors the VALUE
   * vocabulary of iOS's `VoicePreferencesSnapshot` and Android's
   * `VoiceConfig`, normalized by `shared/voicePreferences.ts`). Omitted
   * (not defaulted) when never written, matching every other optional
   * field here.
  */
  voice?: VoicePreferences;
  /** Revision of the device-local audio configuration; advances after each successful save. */
  voiceRevision?: number;
  /** Present when the existing settings file cannot be read safely. */
  audioConfigurationError?: string;
  /**
   * OS-notification preferences (`shared/notificationPreferences.ts`). The
   * vocabulary is upstream Claude Code's (`inputNeededNotifEnabled`,
   * `taskCompleteNotifEnabled`, `messageIdleNotifThresholdMs`). Omitted (not
   * defaulted) when never written, matching every other optional field here —
   * readers take `defaultNotificationPreferences()` for the undefined case.
   */
  notifications?: NotificationPreferences;
  modelPickerVisibility?: ModelPickerVisibilitySettings;
  sidebar?: SidebarPreferences;
}
