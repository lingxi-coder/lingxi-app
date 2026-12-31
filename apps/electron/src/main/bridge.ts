import { chatAudioModel } from '../shared/realtimeAudio.js';
import { SessionInterruptedError } from '../shared/sessionIpc.js';
import { DecisionToolBridge } from './decisionToolBridge.js';
import { DataToolBridge } from './dataToolBridge.js';
import { providerAccountRenewFailureCode } from './provider-accounts.js';
import { SideChatStore } from './sideChatStore.js';
import { SideChatRecovery } from './sideChatRecovery.js';
import { replayCheckpointState, RuntimeEventReplay } from './runtimeEventReplay.js';
import { canResume } from './remoteControl/snapshot.js';
import { historyOverview, initialDisplayPage, initialHistory, recentTranscript } from '../shared/sessionHistory.js';
import type { TranscriptHistoryCursor } from '../shared/sessionHistory.js';
import { parseProviderAccountRouting, type ProviderAccountSnapshot } from '../shared/providerAccounts.js';
import { modelBinding, resolveSessionAccount, sameAccount, type SessionAccountRequest, type SessionAccountState, type SessionModelAccount } from '../shared/sessionModelAccount.js';
import type { ProviderAccountConfiguration } from './session-catalog.js';
import type { DesktopTelemetry } from './telemetry.js';
import type { ResponseReaction } from '../../../../packages/chat-ui/responseReaction.js';
import { protectBridgeTelemetryEnvironment, resolveDesktopTelemetry, telemetryPrivacyDisabled } from './telemetryPolicy.js';
import { assertComputerAccessSubset } from './computerAccessApproval.js';
import { isPermissionModeId } from '../shared/permission.js';
import {
  BridgeClient,
  BridgeEventValidationError,
  SessionMetadataUnconfirmedError,
  TurnFileUnconfirmedError,
  SessionEventCorrelator,
  buildNativeUiControlCommand,
  parseUiFrameEvent,
  parseUiInvalidateEvent,
  readLockfileAsync,
  validateNativeUiControlResponseJson,
  validateUiClientOperationResponseJson,
  validateUiControlMetadataJson,
} from '@lingxi/bridge-client';
import type {
  AskUserQuestionRequestDto,
  AudioOperationIdDto,
  AudioOperationRequestDto,
  AudioOperationResultDto,
  AudioOwnerDto,
  ClientCommand,
  ClientEvent,
  Lockfile,
  ProviderModelCatalogEntryDto,
  ComputerAccessRequestDto,
  CronJobDto,
  CronRequestDto,
  FusionStrategyRefDto,
  FusionStrategySelectionDto,
  ImageRefDto,
  MediaConnectionRequestDto,
  MediaConnectionResponseDto,
  MediaControlRequestDto,
  MediaControlResponseDto,
  MediaDeviceRequestEnvelopeDto,
  MediaDeviceResponseDto,
  MediaContentDto,
  MediaOperationDto,
  MediaOperationIdDto,
  MediaResultDto,
  MediaSessionModeDto,
  PermissionModeId,
  PermissionRequest,
  NativeUiControlResponse,
  UiClientOperationResponse,
  UiControlCallResultDto,
  VisualizationMountDto,
  VisualizationServeDto,
  VisualizationStateWriteDto,
  VisualizationThemeDto,
  SessionWorkspaceState,
  SessionUsageRevision,
  SetWorkingDirectoryRequest,
  SetWorkingDirectoryResult,
} from '@lingxi/bridge-client';
import type { SessionAttachParams } from '@lingxi/bridge-client/remote';
import type { WebContents } from 'electron';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fusionInvocation, pinFusionStrategy } from '../shared/fusionStrategy.js';
import { FUSION_AVAILABLE } from '../shared/fusionAvailability.js';
import { REMOTE_STATE_EVENT_TYPES } from '../shared/clientCommands.js';
import { watch, type FSWatcher } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  bridgeLaunchPrefix,
  discoverSessionBridge,
  ignorableLockfileError,
  lockfiles,
  processIsAlive,
  resolveServerBin,
} from './bridgeDiscovery.js';
import {
  SESSION_RUNTIME_DISPOSED_REASON,
  TRANSCRIPT_REPLAY_BASE_EVENTS,
  TRANSCRIPT_REPLAY_EVENTS,
  audioIdentityKey,
  audioOwnerKey,
  bridgeVersionDiagnostic,
  childExitDiagnostic,
  isTerminalModelError,
  isTurnOwnedEvent,
  slashRequestEchoes,
  urlOrigin,
} from './bridgeEvents.js';
import {
  CH_COMPUTER_ACCESS,
  CH_EVENT,
  CH_PROMPT_INCORPORATED,
  CH_MOD_UI_FRAME,
  CH_MOD_UI_INVALIDATE,
  CH_PERMISSION,
  CH_STATE_CHANGED,
} from './bridgeIpc.js';
import type {
  BridgeLaunchConfig,
  BridgeManagerOptions,
  BridgeRuntimeVersions,
  ConnectionState,
  HostPermissionRequest,
  HostTurnOptions,
  HostTurnResult,
  InteractionRecord,
  PromptAdmission,
  PromptJournalEntry,
  PromptSource,
  RemoteObservation,
  RemoteObserver,
  RemoteRuntimeView,
  SequencedRuntimeEventEnvelope,
  SessionRef,
  RuntimeSessionMode,
  SessionRuntimeSummary,
} from './bridgeTypes.js';
import {
  configuredCredentialProviderIds,
} from './credential-broker.js';
import type { TurnFileRequest, TurnFileStatesRequest } from '../shared/git.js';
import { GitActivityTracker } from './git-activity.js';
import { scheduledRunIdentity } from './scheduled-run-identity.js';
import { NativeMediaDevices } from './media/nativeMediaDevices.js';
import {
  DiagnosticBuffer,
  ENGINE_SANDBOX_REFUSAL,
  buildBridgeArguments,
  buildBridgeEnvironment,
  buildCredentialEnvelope,
  diagnosticEvent,
  resolveModBunExecutable,
  sanitizeDiagnostic,
} from './host-utils.js';
import { isSessionId } from './sessionIdentity.js';
import { observeMetadataDrain } from './sessionMetadataDrain.js';
import { parseVisualizationReference, type VisualizationReference } from '../shared/visualization.js';
import {
  assertCommandAllowedDuringTurn,
  validateAskUserQuestionAnswers,
  validateBridgeLockfile,
  validateClientCommand,
  validateModUiControlRequest,
  validateModUiOperation,
  validateComputerAccessResponse,
  validateImageRefs,
  validateOptionalTurnId,
  validatePermissionResponse,
  validatePrompt,
  validateRequestId,
} from './validation.js';

interface PendingAskUserQuestionRequest {
  request: AskUserQuestionRequestDto;
}

interface PendingSessionResume {
  sessionId: string;
  generation: number;
  client: BridgeClient;
  sessionResumed: boolean;
  responseReceived: boolean;
  historyBefore?: TranscriptHistoryCursor;
  historyOverview?: Extract<ClientEvent, { type: 'session_resumed' }>['messages'];
  replayAfterResponse?: () => void;
  controller: AbortController;
  activeTools: Set<string>;
  model?: string;
  hydrationStarted: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_PENDING_PERMISSIONS = 1_000;

const MAX_PENDING_COMPUTER_ACCESS = 1_000;

const MAX_PENDING_ASK_USER_QUESTION = 1_000;

const MAX_TRACKED_AUDIO_REQUESTS_PER_RUNTIME = 256;
// The manager can be shared by multiple runtimes; reserve before either waits.
const sharedMediaOpenReservations = new WeakMap<object, Map<string, object>>();

// Remote Control's memory of what the engine's event stream does not hold.
const MAX_PROMPT_JOURNAL = 500;
const MAX_JOURNAL_ENTRIES_WITH_IMAGES = 20;
const MAX_INTERACTION_RECORDS = 200;

const REMOTE_STATE_EVENTS: ReadonlySet<string> = new Set(REMOTE_STATE_EVENT_TYPES);

/** How long a host turn waits for the engine to end a cancelled turn before it is let go. */
const HOST_TURN_CANCEL_GRACE_MS = 10_000;

/** A random 53-bit turn id, never 0, so that the host's turn is told apart from the ones the window and devices number. */
function randomHostTurnId(): number {
  for (;;) {
    const bytes = randomBytes(8);
    const id = (bytes.readUInt32BE(0) & 0x1fffff) * 2 ** 32 + bytes.readUInt32BE(4);
    if (id > 0) return id;
  }
}

interface PendingSlashCommand {
  client: BridgeClient;
  generation: number;
  fusion: boolean;
  reloadSkills: boolean;
  snapshotInFlight?: boolean;
  handoffAttempts?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

const FUSION_HANDOFF_ATTEMPTS = 5;

// Mod UI requests share the runtime's ordinary command lane, and a transcript
// mounts a render site per tool row, so opening a long chat asks for well over
// a hundred renders at once. The Bridge closes a connection with 64 commands
// waiting behind one slow command, so only this many are outstanding at once.
const MAX_OUTSTANDING_MOD_UI_REQUESTS = 16;

export class SessionRuntime {
  readonly sessionId: string;
  readonly projectPath: string;
  private child: ChildProcess | null = null;
  /** The line of the engine's error output that says it will not run without the sandbox it was asked to require; of the launch under way. */
  private sandboxRefusal: string | undefined;
  private client: BridgeClient | null = null;
  private telemetry: DesktopTelemetry | undefined;
  private telemetryRevoked = false;
  private state: ConnectionState = { status: 'idle' };
  private disposed = false;
  private restartChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private usageRoute?: { generation: number; sessionId: string; selection: Pick<import('../shared/providerAccounts.js').ProviderAccountRouting, 'model' | 'selectedAccountId' | 'identityGeneration'> };
  private desiredRunning = false;
  private recoveryEpoch = 0;
  private recoveryTimer: NodeJS.Timeout | undefined;
  private automaticRecovery: Promise<void> | undefined;
  private recoveryKind: 'process' | 'transport' | undefined;
  private readonly recoveryAttempts: number[] = [];
  private launchDir: string | null = null;
  private connectionLockfilePath: string | null = null;
  private adoptedPid: number | null = null;
  private adoptedProcessOwned = false;
  private activeWorkspace: string | undefined;
  private ownedTranscriptPath: string | undefined;
  private remountControls: string | undefined;
  private activeWorkspaceTrusted = false;
  private credentialStorageEncrypted = false;
  private readonly pendingModUiRequests = new SessionEventCorrelator<Extract<ClientEvent, { type: 'ui_control_result' }>>();
  private outstandingModUiRequests = 0;
  private readonly queuedModUiRequests: Array<{ send(): void; reject(error: Error): void }> = [];
  private archiving = false;
  private changingWorkspace = false;
  private confirmedTranscript?: { generation: number; path: string };

  get liveHistoryPath(): string | undefined {
    const path = this.ownedTranscriptPath;
    return path && this.ownsLiveTranscript(path) ? path : undefined;
  }

  ownsLiveTranscript(path: string): boolean {
    return this.remoteActionReady && !this.archiving && this.ownedTranscriptPath === path
      && this.confirmedTranscript?.generation === this.generation && this.confirmedTranscript.path === path;
  }
  private audioOperations = 0;
  private decisionToolBridge?: DecisionToolBridge;
  private dataToolBridge?: DataToolBridge;
  private disposeDecisionBridge(): void {
    this.decisionToolBridge?.dispose();
    this.decisionToolBridge = undefined;
    this.dataToolBridge?.dispose();
    this.dataToolBridge = undefined;
  }
  private metadataOperations = 0;
  private metadataAdmissionBlocked = false;
  private readonly metadataDrainWaiters = new Set<() => void>();
  private disposing = false;
  private disposePromise: Promise<void> | undefined;
  private activeCronExecutions = 0;
  private readonly pendingCron = new Map<string, { resolve: (jobs: CronJobDto[]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; creating: boolean }>();
  private readonly pendingScheduledTurns = new Map<string, { resolve: (summary: string) => void; reject: (error: Error) => void }>();
  private activeTurn = false;
  /** A command owns its session before the engine's first lifecycle event. */
  private readonly pendingSlashCommands = new Map<number, PendingSlashCommand>();
  private computerAccessInTurn = false;
  private sessionFullAccess = false;

  /** A Bot's permission mode belongs to this session, independently of project preferences. */
  get desktopAssistanceBlocked(): boolean {
    return this.sessionFullAccess || this.pendingPermissionSwitch !== undefined;
  }
  private activeTurnGeneration: number | undefined;
  private disconnectedForegroundPending = false;
  private liveConnectionRecovered = false;
  private lastKnownCost: Extract<ClientEvent, { type: 'turn_ended' }>['cost'] | undefined;
  private oauthPersistence: Promise<void> = Promise.resolve();
  private activeTurnId: number | undefined;
  private desktopTurn?: { id: number; client: BridgeClient; started?: boolean; update: NonNullable<PromptAdmission['desktopUpdate']> };

  private desktopClient(id: number) {
    if (this.desktopTurn?.id !== id || this.activeTurnId !== id || this.cancellingTurn
        || this.desktopTurn.client !== this.requireClient()) throw new Error('Desktop turn is no longer active');
    return this.desktopTurn.client;
  }

  renewDesktop(id: number) { return this.desktopClient(id).renewDesktop(id); }

  private releaseDesktop(id: number) {
    if (this.desktopTurn?.id !== id) return;
    this.desktopTurn = undefined;
    // A late ID-bound receipt releases only its own slot and interactions.
    if (this.activeTurnId === id) {
      this.activeTurn = false;
      this.activeTurnGeneration = undefined;
      this.activeTurnId = undefined;
      this.cancellingTurn = false;
      this.clearTurnInteractions();
    }
    this.notifyActivityChanged();
  }

  async stopDesktop(id: number): Promise<boolean> {
    const owner = this.desktopTurn;
    if (!owner || owner.id !== id || owner.client !== this.client) return false;
    // When another foreground turn has appeared, target only the original ID.
    // Never mark the new turn cancelling or clear its pending interactions.
    try {
      if (this.activeTurnId === id) this.cancelTurn(id);
      else owner.client.cancel(id);
    } catch { /* the private stop request is independently scoped */ }
    const inactive = await owner.client.stopDesktop(id);
    if (inactive && this.desktopTurn === owner) this.releaseDesktop(id);
    return inactive;
  }
  decideDesktop(turn: number, request: number, allow: boolean) {
    return this.desktopClient(turn).decideDesktop(turn, request, allow);
  }
  /** The turn that ended last. `turn_ended` does not say which, and the active one is let go of by the time the notifier hears of it. */
  private endedTurnId: number | undefined;
  /** The turn the host ran last, by the id it gave it; the ones the window and devices number are small and their own. */
  private hostTurnId: number | undefined;
  private cancellingTurn = false;
  private sessionEnded = false;
  private lastRuntimeVersions: BridgeRuntimeVersions | undefined;
  /** Permission requests remain replayable until the engine reports a terminal resolution. */
  private readonly pendingPermissionIds = new Map<number, HostPermissionRequest>();
  private readonly backgroundPermissionIds = new Set<number>();
  private readonly permissionScopeChecks = new Map<number, PermissionRequest>();
  private foregroundInteractionEpoch = 0;
  /** Prevent a delayed duplicate permission frame from resurrecting a terminal request. */
  private readonly resolvedPermissionIds = new Set<number>();
  /** Computer-access requests wait here as whole objects, so that a viewer can be shown them. */
  private readonly pendingComputerAccessIds = new Map<number, ComputerAccessRequestDto>();
  private readonly pendingAskUserQuestionIds = new Set<number>();
  private readonly pendingAskUserQuestionRequests = new Map<number, PendingAskUserQuestionRequest>();
  private pendingSessionResume: PendingSessionResume | null = null;
  private resumeOperationInProgress = false;
  private sessionHasHistory = false;
  private ownedSessionResumeRequired = false;
  private lastRemoteActionReady = false;
  private sessionIdentityCommitted = false;
  private eventSequence = 0;
  private replayCheckpointWanted = false;
  private replayCheckpointQueued = false;
  private replayCheckpointRequest: Promise<void> | undefined;
  private replayCheckpointAttempt: { client: BridgeClient; generation: number; sequence: number } | undefined;
  /** Only confirmed engine starts consume a journaled prompt, including queued sends. */
  private readonly unconsumedReplayPrompts = new Map<number, { turnId: number; composer: boolean }>();
  private replayPromptOverflow = false;
  private replayStartedTurn: { turnId: number | undefined } | undefined;
  /** Names this instance, so that a recreated runtime for the same session never reuses an epoch. */
  readonly runtimeId = randomBytes(6).toString('hex');
  private remoteBaseSequence = 0;
  private remotePromptRevision = 0;
  private readonly remoteObservers = new Set<RemoteObserver>();
  private promptJournal: PromptJournalEntry[] = [];
  private interactionRecords: InteractionRecord[] = [];
  /** The newest sequence the bounded journal and interaction lists have dropped. */
  private droppedThroughSequence = 0;
  private readonly latestState = new Map<string, SequencedRuntimeEventEnvelope<ClientEvent>>();
  private remotePendingNotified = false;
  private credentialRoutingSettings: unknown = undefined;
  private pendingModelSwitch: { model: string; sent: boolean; slash: boolean; turnId?: number; promise: Promise<void>; updateConfirmationTimeout(): void; complete(selected?: string): void; confirmAlias(): void; fail(error: Error): void } | undefined;
  private pendingCompaction: { done: Promise<void>; finish(): void } | undefined;

  private pendingPlanSwitch?: { enabled: boolean; finish(error?: Error): void };

  private applyPlanMode(enabled: boolean): Promise<void> {
    if (this.pendingPlanSwitch) return Promise.reject(new Error('A Plan change is already in progress.'));
    const client = this.requireClient();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Plan change timed out.')), 10_000);
      timer.unref();
      const finish = (error?: Error) => {
        if (this.pendingPlanSwitch?.finish !== finish) return;
        this.pendingPlanSwitch = undefined;
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      this.pendingPlanSwitch = { enabled, finish };
      try { client.sendCommand({ type: 'set_plan_mode', enabled }); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  private pendingPermissionSwitch: {
    mode: PermissionModeId;
    complete(): void;
    fail(error: Error): void;
  } | undefined;

  private pendingDraftModeSnapshot: {
    generation: number;
    complete(): void;
    fail(error: Error): void;
  } | undefined;

  private pendingFastModeSwitch: {
    enabled: boolean;
    complete(): void;
    fail(error: Error): void;
  } | undefined;

  private applyPermissionMode(mode: PermissionModeId, persist: boolean): Promise<void> {
    if (this.pendingPermissionSwitch) return Promise.reject(new Error('A permission mode change is already in progress.'));
    const client = this.requireClient();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => pending.fail(new Error('Permission mode change timed out.')), 10_000);
      timer.unref();
      const finish = (error?: Error) => {
        if (this.pendingPermissionSwitch !== pending) return;
        this.pendingPermissionSwitch = undefined;
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const pending = {
        mode,
        complete: () => {
          try {
            if (persist) this.opts.onPermissionModeSelected?.(mode);
            finish();
          } catch (error) {
            finish(new Error(`Could not save permission mode: ${sanitizeDiagnostic(error)}`));
          }
        },
        fail: (error: Error) => finish(error),
      };
      this.pendingPermissionSwitch = pending;
      try { client.sendCommand({ type: 'set_permission_mode', mode }); }
      catch (error) { pending.fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  private async restorePermissionMode(): Promise<void> {
    const mode = this.opts.getSavedPermissionMode?.();
    if (!mode) return;
    try {
      if (mode === 'bypassPermissions' && !(await this.opts.confirmBypassPermissions?.())) {
        throw new Error('Saved Bypass Permissions mode was not accepted.');
      }
      await this.applyPermissionMode(mode, false);
    } catch (error) {
      // A changed policy/provider may reject a previously valid preference.
      // Keep the engine usable so the user can select another mode.
      const message = `Could not restore permission mode: ${sanitizeDiagnostic(error)}`;
      this.diagnostics.add('warn', 'host', message);
      this.broadcastClientEvent({ type: 'error', kind: { type: 'rejected' }, message });
    }
  }

  private applyFastMode(enabled: boolean, persist: boolean): Promise<void> {
    if (this.pendingFastModeSwitch) return Promise.reject(new Error('A Fast mode change is already in progress.'));
    const client = this.requireClient();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => pending.fail(new Error('Fast mode change timed out.')), 10_000);
      timer.unref();
      const finish = (error?: Error) => {
        if (this.pendingFastModeSwitch !== pending) return;
        this.pendingFastModeSwitch = undefined;
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const pending = {
        enabled,
        complete: () => {
          try {
            if (persist) this.opts.onFastModeSelected?.(enabled);
            finish();
          } catch (error) {
            finish(new Error(`Could not save Fast mode: ${sanitizeDiagnostic(error)}`));
          }
        },
        fail: (error: Error) => finish(error),
      };
      this.pendingFastModeSwitch = pending;
      try { client.sendCommand({ type: 'set_fast_mode', enabled }); }
      catch (error) { pending.fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  private async restoreFastMode(): Promise<void> {
    const enabled = this.opts.getSavedFastMode?.();
    if (enabled === undefined) return;
    try {
      await this.applyFastMode(enabled, false);
    } catch (error) {
      // A changed provider/model policy may make Fast mode unavailable. Keep
      // the session usable and retain the saved preference for a later model
      // that supports it.
      const message = `Could not restore Fast mode: ${sanitizeDiagnostic(error)}`;
      this.diagnostics.add('warn', 'host', message);
      this.broadcastClientEvent({ type: 'error', kind: { type: 'rejected' }, message });
    }
  }

  private async restoreModel(): Promise<void> {
    const model = this.opts.getSavedModel?.();
    if (!model || model === this.selectedModelReference) return;
    try {
      await this.switchModel(model, { persist: false, hydrateCredentials: false });
    } catch (error) {
      const message = `Could not restore model: ${sanitizeDiagnostic(error)}`;
      this.diagnostics.add('warn', 'host', message);
      this.broadcastClientEvent({ type: 'error', kind: { type: 'rejected' }, message });
    }
  }

  private switchModel(model: string, {
    persist = true,
    slashCommand,
    authorize,
    hydrateCredentials = true,
    source,
  }: {
    persist?: boolean;
    slashCommand?: Extract<ClientCommand, { type: 'run_slash_command' }>;
    authorize?: () => void;
    hydrateCredentials?: boolean;
    source?: PromptSource;
  } = {}): Promise<void> {
    if (this.pendingModelSwitch) return Promise.reject(new Error('A model switch is already in progress.'));
    const generation = this.generation;
    const client = this.requireClient();
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let aliasFencePending = false;
    const current = (): boolean => this.pendingModelSwitch === pending && pending.sent
      && generation === this.generation && client === this.client && !this.disposed && !this.archiving;
    const aliasAckMatches = (): boolean => {
      const ack = this.latestModelAck;
      if (!ack || ack.client !== client || ack.generation !== generation || ack.source !== model || !ack.model) return false;
      const slash = model.indexOf('/');
      if (slash < 0) return true;
      const prefix = model.slice(0, slash);
      const knownProfile = this.configuredCustomProviderIds.includes(prefix) || this.accountBindings.has(prefix)
        || this.latestOfficialProviderCatalog.some(provider => provider.provider_id === prefix);
      if (ack.model.startsWith(`${prefix}/`)) return true;
      if (knownProfile) return false;
      // An unqualified provider wire id can itself contain '/'. Only remove
      // the server's one profile segment when comparing that complete wire id.
      const profileEnd = ack.model.indexOf('/');
      return profileEnd >= 0 && ack.model.slice(profileEnd + 1) === model;
    };
    const finish = (error?: Error): void => {
      if (this.pendingModelSwitch !== pending) return;
      clearTimeout(timer);
      this.pendingModelSwitch = undefined;
      if (error) reject(error); else resolve();
      this.notifyActivityChanged();
    };
    const pending = {
      model, sent: false, slash: !!slashCommand, turnId: slashCommand?.turn_id ?? undefined, promise,
      updateConfirmationTimeout: (): void => {
        clearTimeout(timer);
        // Manual compaction can hold the bridge's command lane. Give the
        // model acknowledgement its own budget once that lane is available.
        if (current() && !this.pendingCompaction) {
          timer = setTimeout(() => finish(new Error('Model switch confirmation timed out.')), 10_000);
        }
      },
      complete: (selected = model) => {
        try {
          if (persist) this.opts.onModelSelected?.(selected, source);
          finish();
        } catch (error) {
          finish(new Error(`Could not save model: ${sanitizeDiagnostic(error)}`));
        }
      },
      confirmAlias: (): void => {
        if (!current() || aliasFencePending || !aliasAckMatches()) return;
        aliasFencePending = true;
        void (async () => {
          try {
            // This correlated RPC shares SetModel's ordinary FIFO. It is a
            // barrier, not a model snapshot: its response follows this switch's
            // raw ACK, unlike an unsolicited model_list event.
            await client.getWorkspaceState();
            if (current() && aliasAckMatches()) pending.complete(this.latestModelAck!.model);
          } catch {
            if (current()) pending.fail(new Error('Model switch confirmation failed.'));
          } finally { aliasFencePending = false; }
        })();
      },
      fail: (error: Error) => finish(error),
    };
    this.pendingModelSwitch = pending;
    this.notifyActivityChanged();
    void (async () => {
      try {
        // Credential RPCs share the model command lane. Wait before starting
        // any of them so a blocked compact cannot exhaust their own budgets.
        while (this.pendingCompaction && this.pendingModelSwitch === pending) {
          await this.pendingCompaction.done;
        }
        if (this.pendingModelSwitch !== pending) return;
        if (hydrateCredentials) await this.ensureModelProviderCredential(model);
        if (this.pendingModelSwitch !== pending) return;
        if (generation !== this.generation || client !== this.client || this.archiving) {
          throw new Error('Model switch was interrupted.');
        }
        if (slashCommand) this.assertModeReadyForSlashCommand();
        authorize?.();
        pending.sent = true;
        // Credential hydration has its own I/O budget. Start the model ACK
        // budget only once dispatch is admitted, before any synchronous reply.
        pending.updateConfirmationTimeout();
        if (slashCommand) this.sendTrackedSlashCommand(client, slashCommand);
        else client.sendCommand({ type: 'set_model', model });
      } catch (error) {
        pending.fail(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    return promise;
  }

  private setCompactionActive(active: boolean): void {
    if (Boolean(this.pendingCompaction) === active) return;
    if (active) {
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      this.pendingCompaction = { done, finish };
    } else {
      this.pendingCompaction?.finish();
      this.pendingCompaction = undefined;
    }
    this.pendingModelSwitch?.updateConfirmationTimeout();
    this.notifyActivityChanged();
  }

  private readonly pendingPromptHydrations = new Map<symbol, number | undefined>();
  private readonly preparingTurns = new Set<{ id?: number; cancelled: boolean }>();

  private async prepareTurn<T>(id: number | undefined, dispatch: (check: () => void) => Promise<T>): Promise<T> {
    const request = { id, cancelled: false };
    this.preparingTurns.add(request);
    try {
      return await dispatch(() => {
        if (request.cancelled) throw new Error('Turn cancelled before dispatch.');
      });
    } finally {
      this.preparingTurns.delete(request);
    }
  }

  private readonly preparingComposerPrompts = new Map<number, { withdrawn: boolean }>();
  private verifiedRealtimeAudio = false;
  get realtimeAudioSupported(): boolean { return this.verifiedRealtimeAudio && this.connectionState.status === 'connected'; }
  private readonly realtimeAudioSubscribers = new Set<(eventJson: string) => void>();
  onRealtimeAudioEvent(callback: (eventJson: string) => void): () => void {
    this.realtimeAudioSubscribers.add(callback); return () => this.realtimeAudioSubscribers.delete(callback);
  }
  private activeRealtime?: { consentCurrent?: () => void; client: BridgeClient; generation: number; release(): void; disconnected?: () => void };
  private finishRealtime(interrupted = false): void {
    const active = this.activeRealtime;
    if (!active) return;
    // Clear ownership before notifying the controller. Its synchronous stop
    // must never reach a new client or send back into a closed transport.
    this.activeRealtime = undefined;
    try { if (interrupted) active.disconnected?.(); }
    finally { active.release(); }
  }
  startRealtimeAudio(requestJson: string, disconnected?: () => void): void {
    const client = this.requireClient();
    if (this.changingSessionAccount || this.pendingModelSwitch) throw new Error('Realtime audio context changed');
    if (this.activeRealtime) throw new Error('A realtime call is active.');
    const cloud = this.opts.consent && JSON.parse(requestJson).cloud;
    const model = cloud?.binding === 'explicit_profile' ? cloud.profileId : this.cachedAudioSessionContext?.profileId;
    this.assertTurnStartAllowed(model, 'Audio');
    const active = { client, generation: this.generation, consentCurrent: this.opts.consent?.captureOwner(),
      release: this.retainAudioOperation(), disconnected };
    this.activeRealtime = active;
    try { client.sendCommand({ type: 'start_realtime_audio', request_json: requestJson }); }
    catch (error) { if (this.activeRealtime === active) this.finishRealtime(); throw error; }
  }
  realtimeAudioInput(inputJson: string): void {
    if (this.opts.consent) {
      if (!this.activeRealtime?.consentCurrent) throw new Error('Realtime audio is inactive');
      this.activeRealtime.consentCurrent();
    }
    this.requireClient().sendCommand({ type: 'realtime_audio_input', input_json: inputJson });
  }
  stopRealtimeAudio(): void {
    const active = this.activeRealtime;
    if (!active) return;
    this.activeRealtime = undefined;
    try {
      if (active.client === this.client && active.generation === this.generation) {
        active.client.sendCommand({ type: 'stop_realtime_audio' });
      }
    } finally { active.release(); }
  }

  updateMediaAudioSettings(configurationJson: string): Promise<void> {
    return this.requireClient().updateMediaAudioSettings(configurationJson);
  }

  executeMedia(
    operation: MediaOperationDto,
    limits?: { timeout_budget_ms?: number; max_payload_bytes?: number },
  ): Promise<{ operation_id: MediaOperationIdDto; incarnation: string; result: MediaResultDto }> {
    return this.requireClient().executeMedia(operation, limits);
  }

  readMedia(mediaRef: string): Promise<MediaContentDto> {
    return this.requireClient().readMedia(mediaRef);
  }

  cancelMedia(operationId: MediaOperationIdDto, incarnation: string): Promise<void> {
    return this.requireClient().cancelMedia(operationId, incarnation);
  }

  registerMediaConnection(
    connectionId: string,
    label: string,
    supportedModes: readonly MediaSessionModeDto[],
    sourceKinds: readonly ('microphone' | 'camera' | 'screen')[],
  ): Promise<void> {
    return this.requireClient().registerMediaConnection(connectionId, label, supportedModes, sourceKinds);
  }

  unregisterMediaConnection(connectionId: string): Promise<void> {
    return this.requireClient().unregisterMediaConnection(connectionId);
  }

  onMediaConnectionRequest(listener: (request: MediaConnectionRequestDto) => void): () => void {
    this.mediaConnectionRequestListeners.add(listener);
    return () => this.mediaConnectionRequestListeners.delete(listener);
  }

  async respondToMediaConnection(response: MediaConnectionResponseDto): Promise<void> {
    this.requireClient().sendCommand({ type: 'media_connection_response', response });
  }

  onMediaControlRequest(listener: (request: MediaControlRequestDto) => void): () => void {
    this.mediaControlRequestListeners.add(listener);
    return () => this.mediaControlRequestListeners.delete(listener);
  }

  async respondToMediaControl(response: MediaControlResponseDto): Promise<void> {
    this.requireClient().sendCommand({ type: 'media_control_response', response });
  }

  private invalidateNativeMediaBinding(): void {
    const pending = this.pendingAudioSessionContext;
    this.pendingAudioSessionContext = undefined;
    if (pending) { clearTimeout(pending.timer); pending.controller.abort(); pending.resolve(); }
    this.cachedAudioSessionContext = undefined;
    this.audioContextLifetime.abort();
    this.audioContextLifetime = new AbortController();
    const audioOwner = this.attachedAudioBinding;
    this.attachedAudioBinding = undefined;
    if (audioOwner) this.retiringAttachedAudioOwners.set(audioOwnerKey(audioOwner), audioOwner);
    const previous = this.nativeMediaDevices;
    this.nativeMediaDevices = undefined;
    if (!previous) return;
    this.retiringNativeMediaDevices.add(previous);
    // dispose marks the old wrapper closed synchronously, before any await.
    this.startNativeMediaRetirement(previous);
  }

  private startNativeMediaRetirement(previous: NativeMediaDevices): void {
    if (this.nativeMediaRetirements.has(previous)) return;
    const cleanup = previous.dispose().then(() => {
      this.retiringNativeMediaDevices.delete(previous);
    }, (error: unknown) => {
      this.diagnostics.add('warn', 'bridge', `native media owner cleanup is still pending: ${sanitizeDiagnostic(error)}`);
    }).finally(() => { if (this.nativeMediaRetirements.get(previous) === cleanup) this.nativeMediaRetirements.delete(previous); });
    this.nativeMediaRetirements.set(previous, cleanup);
  }

  private requestAudioSessionContext(client: BridgeClient, generation: number): void {
    this.invalidateNativeMediaBinding();
    if (generation !== this.generation || client !== this.client || client !== this.nativeMediaClient || this.disposed) return;
    let resolve!: () => void;
    const done = new Promise<void>((finish) => { resolve = finish; });
    const requestId = randomUUID();
    const pending = { client, generation, requestId, done, resolve, received: false, controller: new AbortController(),
      timer: setTimeout(() => {
        if (this.pendingAudioSessionContext === pending) {
          this.pendingAudioSessionContext = undefined;
          pending.controller.abort();
          resolve();
        }
      }, 5_000),
    };
    pending.timer.unref();
    this.pendingAudioSessionContext = pending;
    try { client.sendCommand({ type: 'get_audio_session_context', request_id: requestId }); }
    catch (error) {
      if (this.pendingAudioSessionContext === pending) this.pendingAudioSessionContext = undefined;
      clearTimeout(pending.timer); pending.controller.abort(); resolve();
      this.diagnostics.add('warn', 'bridge', `audio session context request failed: ${sanitizeDiagnostic(error)}`);
    }
  }

  private installAudioSessionContext(client: BridgeClient, generation: number, event: Extract<ClientEvent, { type: 'audio_session_context' }>): void {
    const pending = this.pendingAudioSessionContext;
    if (!pending || pending.received || pending.client !== client || pending.generation !== generation
      || pending.requestId !== event.request_id || generation !== this.generation || client !== this.client
      || client !== this.nativeMediaClient || this.disposed) return;
    pending.received = true;
    if (event.session_id === this.sessionId && event.profile_id && event.account_scope) {
      this.cachedAudioSessionContext = { sessionId: event.session_id, profileId: event.profile_id, accountScope: event.account_scope };
      void this.opts.audioService?.refreshHostedCapabilities?.().catch(() => undefined);
    }
    const update = this.nativeMediaDeviceUpdate.then(async () => {
      for (const retired of this.retiringNativeMediaDevices) this.startNativeMediaRetirement(retired);
      while (this.retiringNativeMediaDevices.size > 0) {
        if (this.pendingAudioSessionContext !== pending
          || [...this.retiringNativeMediaDevices].some((retired) => !this.nativeMediaRetirements.has(retired))) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      const owner = event.media_owner;
      const service = this.opts.audioService;
      if (this.pendingAudioSessionContext !== pending || generation !== this.generation || client !== this.client
        || client !== this.nativeMediaClient || this.disposed || event.session_id !== this.sessionId
        || !owner || owner.type !== 'attached' || owner.logical_kind !== 'session'
        || owner.logical_owner_id !== this.sessionId || !service?.executeMediaDevice || !service.drainMediaOpenFlights) return;
      // Keep a same-owner refresh alive. A different attachment may only
      // replace it after every exact old audio owner is confirmed ended.
      const nextAudioKey = audioOwnerKey(owner);
      for (const [oldKey, oldOwner] of this.retiringAttachedAudioOwners) {
        if (oldKey === nextAudioKey) { this.retiringAttachedAudioOwners.delete(oldKey); continue; }
        for (const gate of this.waitingAttachedAudio.values()) {
          if (audioOwnerKey(gate.owner) === oldKey) {
            gate.cancelled = true;
            if (gate.token) gate.proved = service.cancelReservedAudioAdmission?.(gate.identity, gate.token) === true;
            gate.wake();
          }
        }
        try { await service.endAudioOwner(oldOwner); }
        catch { return; }
        if (this.retiringAttachedAudioOwners.get(oldKey) === oldOwner) this.retiringAttachedAudioOwners.delete(oldKey);
        if (this.pendingAudioSessionContext !== pending) return;
      }
      // A timed-out open can outlive the wrapper's promise. A manager must
      // confirm its exact native cleanup before another binding can be used.
      await Promise.race([service.drainMediaOpenFlights(pending.controller.signal), pending.done]);
      if (this.pendingAudioSessionContext !== pending || generation !== this.generation || client !== this.client
        || client !== this.nativeMediaClient || this.disposed) return;
      this.nativeMediaDevices = new NativeMediaDevices({
        audio: { executeMediaDevice: request => service.executeMediaDevice!(request) }, owner,
      });
      this.attachedAudioBinding = owner;
    });
    this.nativeMediaDeviceUpdate = update.catch((error: unknown) => {
      if (this.pendingAudioSessionContext === pending) this.diagnostics.add('warn', 'bridge', `native media owner install failed: ${sanitizeDiagnostic(error)}`);
    }).finally(() => {
      if (this.pendingAudioSessionContext === pending) this.pendingAudioSessionContext = undefined;
      clearTimeout(pending.timer); pending.controller.abort(); pending.resolve();
    });
  }

  private async dispatchMediaDeviceRequest(
    client: BridgeClient,
    generation: number,
    request: MediaDeviceRequestEnvelopeDto,
  ): Promise<void> {
    // Reserve before waiting on context: a duplicate must never manufacture
    // a no-resource proof for a request still held by an old wrapper/helper.
    const openId = request.request.type === 'open' ? request.request_id : undefined;
    if (generation !== this.generation || client !== this.client || client !== this.nativeMediaClient || this.disposed) return;
    const token = openId ? {} : undefined;
    const service = this.opts.audioService;
    if (openId && token) {
      if (this.unsettledMediaOpenIds.has(openId) || this.completedMediaOpenIds.has(openId)) return;
      const shared = service ? sharedMediaOpenReservations.get(service) ?? new Map<string, object>() : undefined;
      if (service?.hasMediaRequestId?.(openId) || shared?.has(openId)
        || this.unsettledMediaOpenIds.size >= 4096 || (shared?.size ?? 0) >= 4096) return;
      if (service && shared) { shared.set(openId, token); sharedMediaOpenReservations.set(service, shared); }
      this.unsettledMediaOpenIds.set(openId, token);
    }
    let forwarded = false;
    try {
    // Lifecycle events must remain ordered even if an old native lease is
    // still closing. Wait for the latest owner update here instead, and do not
    // dispatch against a superseded connection or owner transition.
    if (!this.nativeMediaDevices && !this.pendingAudioSessionContext && client === this.nativeMediaClient) {
      this.requestAudioSessionContext(client, generation);
    }
    while (generation === this.generation && client === this.client && client === this.nativeMediaClient && !this.disposed) {
      const context = this.pendingAudioSessionContext;
      if (context) { await context.done; continue; }
      const update = this.nativeMediaDeviceUpdate;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        update.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); timer.unref(); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled) break;
      if (update === this.nativeMediaDeviceUpdate && !this.pendingAudioSessionContext) break;
    }
    if (generation !== this.generation || client !== this.client || client !== this.nativeMediaClient || this.disposed) return;
    const devices = this.nativeMediaDevices;
    let response: MediaDeviceResponseDto;
    if (devices) {
      forwarded = true;
      response = await devices.request(request, openId && token ? () => this.finishMediaOpenRequest(openId, token) : undefined);
    } else {
      response = {
        request_id: request.request_id,
        result: { type: openId && (!service?.executeMediaDevice || (service.hasMediaRequestId && !service.hasMediaRequestId(openId))) ? 'open_failed_without_resource' : 'error', error: { kind: 'unavailable', message: 'The attached session has no native media device host' } },
      };
    }
    if (openId && token && response.result.type === 'open_failed_without_resource') this.finishMediaOpenRequest(openId, token);
    if (generation !== this.generation || client !== this.client || client !== this.nativeMediaClient || this.disposed) return;
    try {
      client.sendCommand({ type: 'media_device_response', response });
    } catch (error) {
      this.diagnostics.add('warn', 'bridge', `native media response could not be returned: ${sanitizeDiagnostic(error)}`);
    }
    } finally {
      if (openId && token && !forwarded) this.finishMediaOpenRequest(openId, token);
    }
  }

  private finishMediaOpenRequest(id: string, token: object): void {
    if (this.unsettledMediaOpenIds.get(id) !== token) return;
    this.unsettledMediaOpenIds.delete(id);
    const shared = this.opts.audioService && sharedMediaOpenReservations.get(this.opts.audioService);
    if (shared?.get(id) === token) shared.delete(id);
    this.completedMediaOpenIds.add(id);
    if (this.completedMediaOpenIds.size > 4096) this.completedMediaOpenIds.delete(this.completedMediaOpenIds.values().next().value!);
  }

  private cachedAudioSessionContext?: { sessionId: string; profileId: string; accountScope: string };

  private audioContextLifetime = new AbortController();
  get audioSessionSignal() { return this.audioContextLifetime.signal; }
  get audioSessionContext() { return this.cachedAudioSessionContext ? { ...this.cachedAudioSessionContext } : undefined; }

  private selectedModelReference: string | undefined;
  private latestModelAck: { client: BridgeClient; generation: number; model: string; source?: string } | undefined;
  private pendingCredentialSettings: { promise: Promise<void>; resolve(): void; reject(error: Error): void } | undefined;

  private ensureCredentialSettings(): Promise<void> {
    if (this.credentialRoutingSettings !== undefined) return Promise.resolve();
    if (this.pendingCredentialSettings) return this.pendingCredentialSettings.promise;
    const client = this.requireClient();
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const timer = setTimeout(() => reject(new Error('Provider settings loading timed out.')), 5_000);
    this.pendingCredentialSettings = { promise, resolve, reject };
    void promise.then(() => clearTimeout(timer), () => clearTimeout(timer)).finally(() => {
      if (this.pendingCredentialSettings?.promise === promise) this.pendingCredentialSettings = undefined;
    });
    try { client.sendCommand({ type: 'refresh_listings', which: [{ type: 'settings' }] }); }
    catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
    return promise;
  }

  private configuredCustomProviderIds: string[] = [];
  private readonly customProviderWaiters = new Map<string, Set<() => void>>();

  async ensureCustomProviderConfigured(providerId: string): Promise<void> {
    if (this.configuredCredentialIds.includes(providerId)) return;
    const client = this.requireClient();
    await new Promise<void>((resolve, reject) => {
      const waiters = this.customProviderWaiters.get(providerId) ?? new Set<() => void>();
      const finish = (): void => {
        clearTimeout(timer);
        waiters.delete(finish);
        if (waiters.size === 0) this.customProviderWaiters.delete(providerId);
        resolve();
      };
      const timer = setTimeout(() => {
        waiters.delete(finish);
        if (waiters.size === 0) this.customProviderWaiters.delete(providerId);
        reject(new Error('unsupported provider: settings did not confirm this profile'));
      }, 5_000);
      waiters.add(finish);
      this.customProviderWaiters.set(providerId, waiters);
      try {
        client.sendCommand({ type: 'refresh_listings', which: [{ type: 'settings' }] });
      } catch (error) {
        clearTimeout(timer);
        waiters.delete(finish);
        if (waiters.size === 0) this.customProviderWaiters.delete(providerId);
        reject(error);
      }
    });
  }


  private latestOfficialProviderCatalog: ProviderModelCatalogEntryDto[] = [];
  get officialProviderCatalog(): readonly ProviderModelCatalogEntryDto[] { return this.latestOfficialProviderCatalog; }

  async providerAccountConfiguration(): Promise<ProviderAccountConfiguration> {
    if (this.credentialRoutingSettings === undefined) await this.ensureCredentialSettings();
    const effective = this.credentialRoutingSettings;
    if (!effective || typeof effective !== 'object' || Array.isArray(effective)) throw new Error('Invalid provider settings.');
    const { providers, providerRegion = 'international' } = effective as Record<string, unknown>;
    if (providerRegion !== 'international' && providerRegion !== 'china_mainland') throw new Error('Invalid provider region.');
    if (providers !== undefined && providers !== null && (typeof providers !== 'object' || Array.isArray(providers))) throw new Error('Invalid provider profiles.');
    return { profilesJson: JSON.stringify(providers ?? {}), providerRegion };
  }

  get customProviderIds(): readonly string[] {
    return [...this.configuredCustomProviderIds];
  }

  get configuredCredentialIds(): readonly string[] {
    return [...new Set([...configuredCredentialProviderIds(this.credentialRoutingSettings), ...this.latestOfficialProviderCatalog.map((entry) => entry.provider_id)])];
  }

  private readonly replayEvents = new RuntimeEventReplay();
  private readonly targets = new Map<WebContents, Set<string>>();
  private readonly diagnostics: DiagnosticBuffer;
  private startPromise: Promise<void> | null = null;
  private lastAudioCapabilities = '';
  private lastMediaSessionModes = '';
  private readonly unsubscribeAudioService?: () => void;
  private readonly audioRequestsByGeneration = new Map<number, Map<string, AudioOperationRequestDto>>();
  private readonly audioStartsByGeneration = new Map<number, Map<string, AudioOperationRequestDto>>();
  private readonly audioUnconfirmedByGeneration = new Map<number, Map<string, AudioOperationRequestDto>>();
  private readonly audioCancelProofsByGeneration = new Map<number, Map<string, { responseSent: boolean; proved: boolean; delivered: boolean }>>();
  private readonly audioOwnersByGeneration = new Map<number, Map<string, AudioOwnerDto>>();
  private readonly audioCleanupGenerations = new Map<number, Promise<void>>();
  private readonly closedAudioGenerations = new Set<number>();
  private nativeMediaDevices?: NativeMediaDevices;
  private attachedAudioBinding?: Extract<AudioOwnerDto, { type: 'attached' }>;
  private readonly retiringAttachedAudioOwners = new Map<string, Extract<AudioOwnerDto, { type: 'attached' }>>();
  private readonly waitingAttachedAudio = new Map<string, { cancelled: boolean; proved: boolean; token?: object; owner: AudioOwnerDto; identity: AudioOperationIdDto; wake(): void }>();
  private readonly audioAdmissionTokens = new WeakMap<AudioOperationRequestDto, object>();
  // Persist unresolved IDs across wrapper and connection rotations.
  private readonly unsettledMediaOpenIds = new Map<string, object>();
  private readonly completedMediaOpenIds = new Set<string>();
  private nativeMediaClient?: BridgeClient;
  private nativeMediaDeviceUpdate: Promise<void> = Promise.resolve();
  private readonly retiringNativeMediaDevices = new Set<NativeMediaDevices>();
  private readonly nativeMediaRetirements = new Map<NativeMediaDevices, Promise<void>>();
  private pendingAudioSessionContext?: {
    client: BridgeClient; generation: number; requestId: string; done: Promise<void>;
    resolve(): void; received: boolean; controller: AbortController; timer: ReturnType<typeof setTimeout>;
  };
  private readonly pendingHandoffFailures = new Set<(error: Error) => void>();
  private readonly mediaConnectionRequestListeners = new Set<(request: MediaConnectionRequestDto) => void>();
  private readonly mediaControlRequestListeners = new Set<(request: MediaControlRequestDto) => void>();

  sessionMode?: RuntimeSessionMode;
  /** Drafts have no transcript to resume, so retain their confirmed profile across process starts. */
  private draftSessionMode?: RuntimeSessionMode;
  private draftModeRestorationRequired: boolean;
  private freshOwnedReplay?: { client: BridgeClient; generation: number };
  constructor(private readonly opts: BridgeManagerOptions, sessionMode?: RuntimeSessionMode,
    private readonly durableDraftTitle?: string, private readonly freshOwnedSession = false,
    private readonly metadataShutdown?: AbortSignal) {
    this.sessionMode = sessionMode ?? opts.expectedSessionMode;
    this.draftSessionMode = sessionMode;
    this.draftModeRestorationRequired = sessionMode !== undefined;
    this.sessionId = opts.sessionId ?? randomUUID();
    this.ownedTranscriptPath = opts.resumeTranscriptPath;
    this.remountControls = opts.remountControls;
    this.projectPath = opts.projectPath ?? '';
    this.diagnostics = opts.diagnostics ?? new DiagnosticBuffer();
    if (opts.audioService) {
      this.lastAudioCapabilities = JSON.stringify(opts.audioService.getCapabilities());
      this.lastMediaSessionModes = JSON.stringify(opts.audioService.getMediaSessionModes?.() ?? []);
      this.unsubscribeAudioService = opts.audioService.onEvent((event) => {
        if (event.type === 'capture_chunk' || event.type === 'input_level') return;
        const modes = event.snapshot?.mediaSessionModes;
        if (modes) {
          const serializedModes = JSON.stringify(modes);
          if (serializedModes !== this.lastMediaSessionModes) {
            this.lastMediaSessionModes = serializedModes;
            try {
              this.client?.sendCommand({ type: 'update_media_session_modes', modes });
            } catch (error) {
              this.diagnostics.add('warn', 'bridge', `failed to update media session modes: ${sanitizeDiagnostic(error)}`);
            }
          }
        }
        const capabilities = event.snapshot?.capabilities;
        if (!capabilities) return;
        const serialized = JSON.stringify(capabilities);
        if (serialized === this.lastAudioCapabilities) return;
        this.lastAudioCapabilities = serialized;
        try {
          this.client?.sendCommand({ type: 'update_audio_capabilities', capabilities });
        } catch (error) {
          this.diagnostics.add('warn', 'bridge', `failed to update audio capabilities: ${sanitizeDiagnostic(error)}`);
        }
      });
    }
  }

  private startupDiagnostic(event: string, details: Record<string, unknown> = {}): void {
    this.diagnostics.add('info', 'host', diagnosticEvent(event, {
      projectPath: this.projectPath,
      sessionId: this.sessionId,
      ...details,
    }));
  }

  beginArchive(): () => void {
    if (this.archiving || this.hasActiveWork || this.pendingCron.size > 0) throw new Error('Wait for active work and pending interactions before archiving this chat.');
    this.archiving = true;
    return () => { this.archiving = false; };
  }

  /** Keep an admitted audio operation attached to this runtime incarnation. */
  retainAudioOperation(): () => void {
    if (this.disposed || this.state.status !== 'connected' || this.isStarting || this.resumeOperationInProgress || this.ownedSessionResumeRequired
      || this.archiving || this.changingWorkspace) throw new Error('This chat is changing; audio cannot start yet.');
    this.audioOperations++;
    this.notifyActivityChanged();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.audioOperations--;
      this.notifyActivityChanged();
    };
  }

  /** Fence prompts, restarts, eviction and other controls throughout host migration. */
  beginWorkspaceChange(): () => void {
    if (this.ownedSessionResumeRequired && !this.resumeOperationInProgress) throw new Error('Resume this chat before changing its directory.');
    if (this.archiving || this.hasActiveWork || this.pendingCron.size > 0 || this.activeCronExecutions > 0 || this.isStarting) {
      throw new Error('Wait for active work and pending interactions before changing this chat’s directory.');
    }
    this.confirmedTranscript = undefined;
    this.changingWorkspace = true;
    this.notifyActivityChanged();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.changingWorkspace = false;
      this.notifyActivityChanged();
    };
  }

  setWorkingDirectory(request: SetWorkingDirectoryRequest): Promise<SetWorkingDirectoryResult> {
    if (!this.changingWorkspace) throw new Error('workspace operation is not fenced');
    return this.requireClient().setWorkingDirectory(request);
  }

  addWorkingDirectory(path: string): Promise<SessionWorkspaceState> {
    if (!this.changingWorkspace) throw new Error('workspace operation is not fenced');
    return this.requireClient().addWorkingDirectory(path);
  }

  getWorkspaceState(): Promise<SessionWorkspaceState> {
    const client = this.requireClient(), generation = this.generation;
    return client.getWorkspaceState().then(state => {
      if (client === this.client && generation === this.generation && !this.changingWorkspace) {
        this.confirmedTranscript = state.transcript_path ? { path: state.transcript_path, generation } : undefined;
      }
      return state;
    });
  }

  async getSessionUsageContext(revision: SessionUsageRevision) {
    const client = this.requireClient();
    const generation = this.generation;
    if (revision.sessionId !== this.sessionId) throw new Error('Session changed');
    const context = await client.getSessionUsageContext(revision);
    if (generation !== this.generation || this.client !== client || revision.sessionId !== this.sessionId) {
      throw new Error('Session changed');
    }
    return context;
  }

  completeWorkspaceRemount(): void { this.remountControls = undefined; }

  private async restoreRemountControls(): Promise<void> {
    if (!this.remountControls) return;
    // This private restore never updates shared defaults or replays opt-in transitions.
    await this.requireClient().restoreWorkspaceControls(this.remountControls);
  }

  get cronOperationPending(): boolean {
    return this.archiving || this.pendingCron.size > 0 || this.activeCronExecutions > 0;
  }

  manageCron(request: CronRequestDto): Promise<CronJobDto[]> {
    return this.sendCronCommand({ type: 'cron_manage', request_id: randomUUID(), request });
  }

  private readonly pendingRunBindings = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  markCronRunStarted(runId: string, sessionId: string, context: { transcriptPath: string; mode: 'chat' | 'code'; scopeKey: string }): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRunBindings.delete(runId); reject(new Error('Scheduled session binding timed out.')); }, 15_000);
      this.pendingRunBindings.set(runId, { resolve, reject, timer });
      try { this.requireClient().sendCommand({ type: 'cron_run_started', run_id: runId, session_id: sessionId, transcript_path: context.transcriptPath, session_mode: context.mode, session_scope_key: context.scopeKey }); }
      catch (error) { clearTimeout(timer); this.pendingRunBindings.delete(runId); reject(error); }
    });
  }

  private readonly modelCatalogWaiters = new Set<(event: Extract<ClientEvent, { type: 'model_list' }>) => void>();

  private pendingBotSkills?: { id: string; applying: boolean; generation: number; promise: Promise<string>; renew(): void; finish(json?: string): void };

  /** A detached Bot engine has no verified launch configuration in this host. */
  get needsBotReconciliation(): boolean {
    return !!this.adoptedPid && this.connectedBotLaunchKey === null && this.state.status === 'connected';
  }

  get externallyOwnedBotProcess(): boolean {
    return !!this.adoptedPid && !this.adoptedProcessOwned;
  }

  private reconcileBot?: () => Promise<void>;
  private checkingBot?: Promise<void>;

  setBotAdmissionCheck(check: () => Promise<void>): void { this.reconcileBot = check; }

  private async verifyBotAdmission(): Promise<void> {
    if (!this.reconcileBot || !this.needsBotReconciliation) return;
    const generation = this.generation;
    if (!this.checkingBot) {
      const run = this.reconcileBot().finally(() => {
        if (this.checkingBot === run) this.checkingBot = undefined;
      });
      this.checkingBot = run;
    }
    await this.checkingBot;
    if (generation !== this.generation || this.needsBotReconciliation)
      throw new Error('Wait for the Bot settings to finish updating.');
  }

  get canUpdateSideChatSkills(): boolean {
    return (this.liveSideChats.size > 0 || this.externallyOwnedBotProcess || this.needsBotReconciliation)
      && this.state.status === 'connected' && !this.turnActive && !this.isStarting && !this.hasWorkBeyondSideChats
      && !this.pendingBotSkills?.applying && !this.pendingSideWork.size && !this.runningSides.size
      && !this.compactingSides.size && !this.sideInteractions.size;
  }

  private pendingLaunch?: { generation: number; key: string };

  async applySideChatSkills(profile: import('../shared/bots.js').BotSkillProfile, key: string, reload: boolean,
    expected?: { base: string; directories: string[] }): Promise<boolean> {
    if (!this.canUpdateSideChatSkills) throw new Error('Side Chat settings are busy');
    const generation = this.generation;
    // A timed-out write may already have taken effect. Keep the launch key
    // unknown until this exact generation acknowledges the requested state.
    this.connectedBotLaunchKey = null;
    // Do not resend a profile or a reload on every timer tick while a
    // different host still owns an incompatible launch.
    if (expected && this.pendingLaunch?.generation === generation && this.pendingLaunch.key === key) return false;
    this.pendingLaunch = undefined;
    const catalog = await this.readBotSkills(profile, reload);
    if (expected) {
      const live = await this.getWorkspaceState();
      if (generation !== this.generation) throw new Error('The Bot session changed while saving');
      const actual = new Set(live.additional_directories);
      if (JSON.parse(catalog).launchBase !== expected.base || actual.size !== expected.directories.length ||
        expected.directories.some(path => !actual.has(path))) {
        this.pendingLaunch = { generation, key };
        this.refreshAccountSkills();
        return false;
      }
    }
    if (generation !== this.generation) throw new Error('The Bot session changed while saving');
    this.refreshAccountSkills();
    this.connectedBotLaunchKey = key;
    return true;
  }

  private refreshSideChatCommands(): void {
    for (const side_id of this.liveSideChats) {
      this.client?.sendCommand({ type: 'side_chat_submit', side_id, request_id: randomUUID(),
        command_json: JSON.stringify({ type: 'refresh_listings', which: [{ type: 'slash_commands' }] }) });
    }
  }

  /** Query this live registry without opening, resuming or activating a chat. */
  botSkillCatalog(): Promise<string> {
    if (this.pendingBotSkills?.generation === this.generation) return this.pendingBotSkills.promise;
    return this.readBotSkills();
  }

  private readBotSkills(profile?: import('../shared/bots.js').BotSkillProfile, reload = false): Promise<string> {
    const client = this.requireClient();
    const id = randomUUID();
    // A reload or a profile update supersedes the response, not the readers.
    // A mutation owns a fresh deadline. Late response IDs cannot satisfy it.
    const send = () => client.sendCommand({ type: 'skill_admin', command: profile
      ? { action: 'apply_bot_skill_profile', payload_json: JSON.stringify({ id, profile, reload }) }
      : { action: 'get_bot_skills', payload_json: id } });
    const pending = this.pendingBotSkills;
    if (pending?.generation === this.generation) {
      // A commands_changed notification emitted by the reload itself
      // must never replace the acknowledgement of a pending update.
      if (pending.applying) {
        if (profile) return Promise.reject(new Error('Bot skills are already updating'));
        return pending.promise;
      }
      if (profile) pending.renew();
      pending.applying = !!profile;
      pending.id = id;
      try { send(); } catch { pending.finish(); }
      return pending.promise;
    }
    pending?.finish();
    let finish!: (json?: string) => void;
    let renew!: () => void;
    const promise = new Promise<string>((resolve, reject) => {
      finish = (json?: string) => {
        clearTimeout(timer);
        if (this.pendingBotSkills?.promise === promise) this.pendingBotSkills = undefined;
        if (json !== undefined) resolve(json);
        else reject(new Error('Bot skill catalog unavailable'));
      };
      let timer = setTimeout(finish, 5000);
      renew = () => { clearTimeout(timer); timer = setTimeout(finish, 5000); };
    });
    this.pendingBotSkills = { id, applying: !!profile, generation: this.generation, promise, renew, finish };
    try { send(); } catch { finish(); }
    return promise;
  }

  scheduledModelCatalog(): Promise<Extract<ClientEvent, { type: 'model_list' }>> {
    return new Promise((resolve, reject) => {
      const done = (event: Extract<ClientEvent, { type: 'model_list' }>) => { clearTimeout(timer); this.modelCatalogWaiters.delete(done); resolve(event); };
      const timer = setTimeout(() => { this.modelCatalogWaiters.delete(done); reject(new Error('Model catalog timed out.')); }, 15_000);
      this.modelCatalogWaiters.add(done);
      try { this.requireClient().sendCommand({ type: 'list_models' }); }
      catch (error) { clearTimeout(timer); this.modelCatalogWaiters.delete(done); reject(error); }
    });
  }

  async runScheduledTurn(runId: string, task: CronJobDto, beforeStart?: () => Promise<void>): Promise<string> {
    if (this.resumeOperationInProgress) throw new Error('interrupted: The target chat is being resumed.');
    if (this.ownedSessionResumeRequired) throw new Error('interrupted: The target chat must be resumed.');
    if (this.changingWorkspace) throw new Error('interrupted: The target chat’s directory is being changed.');
    const config = task.automation;
    if (!config?.model) throw new Error('paused: Configure a model for this task.');
    const checkOwner = this.opts.consent?.captureOwner();
    const generation = this.generation;
    while (this.turnActive || this.pendingInteractions > 0) {
      if (this.resumeOperationInProgress) throw new Error('interrupted: The target chat is being resumed.');
      if (this.ownedSessionResumeRequired) throw new Error('interrupted: The target chat must be resumed.');
      if (this.changingWorkspace) throw new Error('interrupted: The target chat’s directory is being changed.');
      if (this.disposed || generation !== this.generation || this.state.status !== 'connected') throw new Error('interrupted: Scheduled execution interrupted.');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (this.changingWorkspace) throw new Error('interrupted: The target chat’s directory is being changed.');
    if (this.archiving) throw new Error('paused: The target chat is being archived.');
    if (this.resumeOperationInProgress) throw new Error('interrupted: The target chat is being resumed.');
    if (this.ownedSessionResumeRequired) throw new Error('interrupted: The target chat must be resumed.');
    const client = this.requireClient();
    await this.verifyBotAdmission();
    if (this.accountDeliveryPending) this.refreshAccountSkills();
    if (generation !== this.generation || client !== this.client || this.turnActive || this.pendingInteractions > 0)
      throw new Error('interrupted: Scheduled session changed during preparation.');
    const token = Symbol('scheduled hydration');
    this.pendingPromptHydrations.set(token, undefined);
    const assertPreparing = () => {
      if (this.resumeOperationInProgress) throw new Error('interrupted: The target chat is being resumed.');
      if (this.ownedSessionResumeRequired) throw new Error('interrupted: The target chat must be resumed.');
      if (this.changingWorkspace) throw new Error('interrupted: The target chat’s directory is being changed.');
      if (this.disposed || generation !== this.generation || client !== this.client) throw new Error('interrupted: Scheduled execution interrupted.');
      if (!this.pendingPromptHydrations.has(token)) throw new Error('cancelled: Scheduled execution was cancelled before starting.');
      if (this.archiving) throw new Error('paused: The target chat is being archived.');
    };
    try {
      if (this.credentialRoutingSettings === undefined) await this.ensureCredentialSettings();
      assertPreparing();
      try { await this.ensureModelProviderCredential(config.model); }
      catch (error) { assertPreparing(); throw new Error(`paused: ${error instanceof Error ? error.message : String(error)}`); }
      assertPreparing();
      const catalog = await this.scheduledModelCatalog();
      assertPreparing();
      const model = catalog.details?.find((item) => item.reference === config.model);
      if (!model) throw new Error('paused: The configured model is unavailable. Choose another model.');
      const selection = config.reasoning;
      const selectionKey = (value: typeof selection) => value.type === 'level' ? `level:${value.id}` : value.type === 'token_budget' ? `tokens:${value.tokens}` : value.type;
      const supported = selection.type === 'automatic'
        || model.reasoning.options.some((option) => option.persistable && selectionKey(option.selection) === selectionKey(selection))
        || selectionKey(model.reasoning.provider_default) === selectionKey(selection)
        || (selection.type === 'token_budget' && model.reasoning.budget_range && selection.tokens >= model.reasoning.budget_range.min_tokens && selection.tokens <= model.reasoning.budget_range.max_tokens);
      if (!supported) throw new Error('paused: The configured reasoning setting is unavailable. Choose another effort.');
      if (this.opts.consent) {
        try { checkOwner?.(); await this.prepareAiConsent(config.model); }
        catch { throw new Error('paused: AI consent required.'); }
        assertPreparing();
      }
      await beforeStart?.();
      if (this.accountDeliveryPending) this.refreshAccountSkills();
      assertPreparing();
      if (this.reconcileBot && this.needsBotReconciliation)
        throw new Error('interrupted: Bot settings changed during scheduled preparation.');
      return await new Promise<string>((resolve, reject) => {
        checkOwner?.();
        this.assertTurnStartAllowed(config.model);
        this.pendingScheduledTurns.set(runId, { resolve, reject });
        this.activeTurn = true;
        this.activeTurnGeneration = this.generation;
        try {
          client.sendCommand({ type: 'scheduled_run_turn', run_id: runId, prompt: task.prompt, model: config.model, reasoning: config.reasoning });
          this.sessionHasHistory = true;
          this.sessionIdentityCommitted = true;
          this.draftSessionMode = undefined;
          this.journalPrompt(task.prompt, [], 0, { origin: 'scheduled' });
          try { this.opts.onDurableSessionActivity?.(); }
          catch (error) { this.diagnostics.add('warn', 'bridge', `failed to schedule session source recording: ${sanitizeDiagnostic(error)}`); }
        } catch (error) {
          this.pendingScheduledTurns.delete(runId);
          this.activeTurn = false;
          reject(error);
        }
      });
    } finally {
      this.pendingPromptHydrations.delete(token);
      this.notifyActivityChanged();
    }
  }

  /**
   * Send a prompt as the host and wait for its turn to end: what the assistant
   * ended with, what the turn cost, how it ended. The prompt goes the ordinary
   * way, which queues behind a turn that is running, so a session that is not
   * idle is refused rather than joined. A turn that stops for a permission or a
   * question carries on once someone answers it in the chat; this just waits.
   * Rejects when the connection is lost or the session is closed first.
   */
  async runHostTurn(prompt: string, options: HostTurnOptions = {}): Promise<HostTurnResult> {
    if (this.reconcileBot && this.needsBotReconciliation) await this.verifyBotAdmission();
    if (this.disposed) throw new Error('The session was closed.');
    if (this.turnActive || this.pendingInteractions > 0) throw new Error('busy: The session is working on something else.');
    const { signal } = options;
    if (signal?.aborted) return { status: 'cancelled', text: '' };
    const turnId = randomHostTurnId();
    this.hostTurnId = turnId;
    const costBefore = this.lastKnownCost?.total_usd ?? 0;
    return new Promise<HostTurnResult>((resolve, reject) => {
      let started = false;
      let done = false;
      // The text of the message being written, and of the last one that was finished.
      let streaming = '';
      let finished = '';
      let failure: string | undefined;
      let modelFailed = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      // A terminal API diagnostic can arrive as ordinary assistant text.
      const said = (): string => modelFailed ? '' : (streaming.trim() !== '' ? streaming : finished);
      const settle = (outcome: HostTurnResult | Error): void => {
        if (done) return;
        done = true;
        stopObserving();
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        signal?.removeEventListener('abort', cancel);
        if (outcome instanceof Error) reject(outcome);
        else resolve(outcome);
      };
      const cancel = (): void => {
        if (done || graceTimer !== undefined) return;
        try { this.cancelTurn(turnId); } catch { settle({ status: 'cancelled', text: said() }); return; }
        graceTimer = setTimeout(() => settle({ status: 'cancelled', text: said() }), options.cancelGraceMs ?? HOST_TURN_CANCEL_GRACE_MS);
        graceTimer.unref?.();
      };
      const stopObserving = this.observeRemote((observation) => {
        if (observation.type === 'disposed') { settle(new Error('The session was closed.')); return; }
        if (observation.type === 'state') {
          // Closing a session says it is disconnected first, so what it was told is read off the flag.
          if (observation.state.status !== 'connected') settle(new Error(this.disposed ? 'The session was closed.' : 'interrupted: The connection to the session was lost.'));
          return;
        }
        if (observation.type !== 'event') return;
        const event = observation.envelope.event;
        if (event.type === 'turn_started') {
          if (event.turn_id === turnId) started = true;
          return;
        }
        if (!started) return;
        if (isTerminalModelError(event)) modelFailed = true;
        if (event.type === 'text_delta') streaming += event.text;
        else if (event.type === 'message_complete') {
          const complete = event.message === undefined
            ? streaming
            : event.message.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
          if (complete.trim() !== '') finished = complete;
          streaming = '';
        } else if (event.type === 'error') failure ??= event.message;
        else if (event.type === 'turn_ended') {
          const total = event.cost?.total_usd;
          const costUsd = typeof total === 'number' && Number.isFinite(total) ? Math.max(0, total - costBefore) : undefined;
          const result = { text: said(), ...(costUsd !== undefined ? { costUsd } : {}) };
          if (event.outcome.type === 'cancelled') settle({ status: 'cancelled', ...result });
          else if (modelFailed) settle({ status: 'failed', error: 'The model could not complete the turn.', ...result });
          else if (failure !== undefined) settle({ status: 'failed', error: failure, ...result });
          else if (event.stop_reason === 'error') settle({ status: 'failed', error: 'The turn ended with an error.', ...result });
          else if (event.outcome.type === 'max_turns') settle({ status: 'failed', error: 'The reply reached its length limit and was cut short.', ...result });
          else settle({ status: 'completed', ...result });
        }
      });
      signal?.addEventListener('abort', cancel, { once: true });
      const failed = (error: unknown): void => {
        settle(signal?.aborted ? { status: 'cancelled', text: '' } : error instanceof Error ? error : new Error(String(error)));
      };
      const sentToEngine = (): void => {
        if (done) return;
        try { options.onSent?.(); } catch { /* Whoever wanted to know cannot make the turn fail. */ }
      };
      try {
        const sent = this.sendPrompt(prompt, [], turnId, undefined, options.source ?? { origin: 'scheduled' },
          options.authorize ? { authorize: options.authorize } : undefined);
        if (sent) sent.then(sentToEngine, failed);
        else sentToEngine();
      } catch (error) { failed(error); }
    });
  }

  private sendCronCommand(command: Extract<ClientCommand, { type: 'cron_manage' }>): Promise<CronJobDto[]> {
    if (this.resumeOperationInProgress) return Promise.reject(new Error('This chat is being resumed.'));
    if (this.ownedSessionResumeRequired) return Promise.reject(new Error('Resume this chat before managing its scheduled tasks.'));
    if (this.changingWorkspace) return Promise.reject(new Error('This chat’s directory is being changed.'));
    const { request_id, request } = command;
    if (this.pendingCron.has(request_id)) return Promise.reject(new Error('Scheduled task request is already pending.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCron.delete(request_id);
        this.notifyActivityChanged();
        reject(new Error('Scheduled task operation timed out.'));
      }, 30_000);
      this.pendingCron.set(request_id, { resolve, reject, timer, creating: request.action === 'create' });
      this.notifyActivityChanged();
      try { this.requireClient().sendCommand(command); }
      catch (error) {
        clearTimeout(timer);
        this.pendingCron.delete(request_id);
        this.notifyActivityChanged();
        reject(error);
      }
    });
  }

  get connectionState(): ConnectionState {
    return this.state;
  }

  get turnActive(): boolean {
    return this.changingSessionAccount || this.foregroundTurnActive || this.pendingPromptHydrations.size > 0 || this.pendingModelSwitch !== undefined;
  }

  /** Local preparation can keep a session busy without an engine turn. */
  get foregroundTurnActive(): boolean { return this.activeTurn || !!this.desktopTurn; }

  get hasActiveAudio(): boolean { return this.audioOperations > 0; }
  get hasActiveMetadata(): boolean { return this.metadataOperations > 0; }

  waitForMetadataIdle(): Promise<boolean> {
    return this.hasActiveMetadata ? observeMetadataDrain(this.metadataDrainWaiters) : Promise.resolve(true);
  }

  private get hasNonTurnWork(): boolean {
    return this.liveSideChats.size > 0 || this.hasWorkBeyondSideChats;
  }

  private get hasWorkBeyondSideChats(): boolean {
    return this.hasActiveAudio || this.metadataOperations > 0 || this.resumeOperationInProgress || this.changingWorkspace
      || this.pendingSideCreates.size > 0 || this.pendingCompaction !== undefined
      || this.pendingSlashCommands.size > 0 || this.hasActiveAgents || this.pendingInteractions > 0;
  }

  get hasActiveWork(): boolean {
    return this.turnActive || this.hasNonTurnWork;
  }

  private currentResumeOwner(): PendingSessionResume | null {
    const pending = this.pendingSessionResume;
    return pending?.generation === this.generation && pending.client === this.client && !this.disposed ? pending : null;
  }

  get hasWorkspaceActivity(): boolean {
    if (this.turnActive || this.hasWorkBeyondSideChats || this.runningSides.size > 0
      || this.compactingSides.size > 0 || this.pendingSideWork.size > 0) return true;
    // A submitted prompt can start in the engine without another Desktop
    // admission between its predecessor's end and the next turn_started.
    for (const prompt of this.unconsumedReplayPrompts.values()) {
      if (prompt.composer) return true;
    }
    return false;
  }

  private aiEndpoint?: string;
  private aiRoute(model = this.remoteModel, service: 'Chat' | 'Audio' = 'Chat') {
    const selected = model ?? this.cachedAudioSessionContext?.profileId;
    const enabled = new Set(this.accountSnapshot?.accounts.filter(a => a.enabled).map(a => a.executionBindingId));
    if (selected) enabled.add(selected.split('/')[0]!);
    const profiles = this.latestOfficialProviderCatalog
      .filter(entry => enabled.has(entry.provider_id) || (selected && entry.models.some(m => m.reference === selected || m.model_id === selected)))
      .map(entry => ({ provider_id: entry.provider_id, base_url: entry.definition?.base_url }));
    return { service, model: selected, endpoint: this.aiEndpoint, profiles,
      settings: this.credentialRoutingSettings, directory: this.accountSnapshot };
  }

  async prepareAiConsent(model?: string, service: 'Chat' | 'Audio' = 'Chat') {
    if (!this.opts.consent) return;
    const checkOwner = this.opts.consent.captureOwner();
    const client = this.requireClient();
    const generation = this.generation;
    if (this.credentialRoutingSettings === undefined) await this.ensureCredentialSettings();
    if (client !== this.client || generation !== this.generation) throw new Error('Session changed before consent');
    checkOwner();
    await this.opts.consent.request(this.aiRoute(model, service));
    checkOwner();
    if (client !== this.client || generation !== this.generation) throw new Error('Session changed during consent');
  }

  private assertTurnStartAllowed(model?: string, service: 'Chat' | 'Audio' = 'Chat'): void {
    this.opts.consent?.assert(this.aiRoute(model, service));
    this.opts.assertTurnStartAllowed?.(this.engineWorkspacePath || this.projectPath);
  }

  turnFileStates(entries: TurnFileStatesRequest['entries']) {
    return this.requireClient().turnFileStates(this.sessionId, entries);
  }

  turnFiles({ snapshot, ids, action }: TurnFileRequest) {
    const client = this.requireClient();
    if (action === 'state') return client.turnFiles(this.sessionId, snapshot, ids, action);
    return this.withWriterLease(client, this.generation, 'file restore', () =>
      client.turnFiles(this.sessionId, snapshot, ids, action, () => {
        this.diagnostics.add('warn', 'bridge', 'File restore exceeded 30 seconds. Checking the original receipt.');
      }));
  }

  private readonly gitActivity = new GitActivityTracker();
  get hasActiveAgents(): boolean { return this.gitActivity.active; }

  /** A same-process reconnect retains its in-memory session and background scopes. */
  get recoveredLiveConnection(): boolean { return this.liveConnectionRecovered; }

  /** A connected transport alone does not prove that owned history restored. */
  get needsSessionResume(): boolean { return this.ownedSessionResumeRequired; }

  /** Restarting a chat with history requires its verified transcript path. */
  get needsTranscriptSelection(): boolean {
    return (this.sessionHasHistory || this.ownedSessionResumeRequired) && !this.ownedTranscriptPath;
  }

  get remoteActionReady(): boolean {
    return this.state.status === 'connected' && !this.isStarting && !this.resumeOperationInProgress
      && !this.ownedSessionResumeRequired && !this.draftModeRestorationRequired && !this.changingWorkspace
      && (!this.ownedTranscriptPath || this.sessionHasHistory || this.draftSessionMode !== undefined)
      && !this.disposed && !this.disposing;
  }

  private connectedBotLaunchKey: string | null = null;
  get appliedBotLaunchKey(): string | null { return this.connectedBotLaunchKey; }

  get isStarting(): boolean { return this.startPromise !== null || this.automaticRecovery !== undefined; }

  /** Wait for existing lifecycle work without starting a stopped runtime. */
  async waitForLifecycle(): Promise<void> {
    let lifecycle: Promise<void>;
    do {
      if (this.disposed) throw new Error('session runtime is no longer open');
      lifecycle = this.restartChain;
      // A refused restart can leave the current connection usable. Its caller
      // owns that failure; this fence only waits for lifecycle work to settle.
      await lifecycle.catch(() => undefined);
    } while (lifecycle !== this.restartChain);
    if (this.disposed) throw new Error('session runtime is no longer open');
  }

  get runtimeVersions(): BridgeRuntimeVersions | undefined {
    return this.lastRuntimeVersions ? { ...this.lastRuntimeVersions } : undefined;
  }

  /** The workspace passed to the running bridge as its current process cwd. */
  get engineWorkspacePath(): string | undefined {
    return this.activeWorkspace;
  }

  get pendingAskUserQuestions(): readonly AskUserQuestionRequestDto[] {
    return [...this.pendingAskUserQuestionRequests.values()].map((entry) => entry.request);
  }

  /**
   * Human descriptions for background tasks, so `agent_completed` can name the
   * task instead of printing a uuid. `task_row` is the only event that carries
   * one; `task_status_changed` carries just the id.
   */
  private readonly taskLabels = new Map<string, string>();

  /** `undefined` until both halves are real — `main/index.ts`'s notification
   * click handler restores a session from this, and half a ref restores
   * nothing. */
  private get notificationRef(): SessionRef | undefined {
    const projectPath = this.projectPath || this.activeWorkspace || '';
    if (!projectPath || !isSessionId(this.sessionId)) return undefined;
    return { projectPath, sessionId: this.sessionId };
  }

  /**
   * Drives `HostNotifier` off the same event stream the renderer sees.
   *
   * Note what is NOT here: a "turn finished" notification. Upstream has none —
   * `turn_ended` only ARMS the idle timer, which fires `idle_prompt` a minute
   * later and only if the user never came back.
   */
  private updateNotifier(event: ClientEvent): void {
    if (['turn_started', 'turn_ended', 'session_ended', 'assistant_transcript_row_uuids', 'assistant_block_identity'].includes(event.type)) {
      this.opts.onInboxActivity?.();
    }
    const notifier = this.opts.notifier;
    if (!notifier) return;
    const ref = this.notificationRef;
    switch (event.type) {
      case 'turn_started':
        notifier.turnStarted(this.sessionId, ref);
        break;
      case 'turn_ended':
        // A turn the host ran (a task handed to a Bot) is one nobody is waiting to come back to.
        notifier.turnEnded(this.sessionId, ref, { idle: this.endedTurnId === undefined || this.endedTurnId !== this.hostTurnId });
        break;
      case 'session_ended':
        notifier.sessionEnded(this.sessionId);
        this.taskLabels.clear();
        return;
      case 'ask_user_question':
        // Only for a request that actually got queued above; one rejected by
        // the pending-limit has no card for the user to answer.
        if (this.pendingAskUserQuestionIds.has(event.request.request_id)) {
          notifier.askUserQuestion(this.sessionId, event.request.request_id, ref);
        }
        break;
      case 'permission_request_resolved':
        notifier.permissionSettled(this.sessionId, event.request_id);
        break;
      case 'task_row':
        if (event.task.description) this.taskLabels.set(event.task.task_id, event.task.description);
        break;
      case 'task_status_changed': {
        const status = event.status.type;
        if (status !== 'completed' && status !== 'failed') break;
        notifier.taskFinished(
          this.sessionId, event.task_id, this.taskLabels.get(event.task_id),
          status === 'failed', ref,
        );
        this.taskLabels.delete(event.task_id);
        break;
      }
      default:
        break;
    }
    notifier.setDialogsOnScreen(this.sessionId, this.pendingInteractions, ref);
  }

  get pendingInteractions(): number {
    return this.pendingPermissionIds.size
      + [...this.permissionScopeChecks.keys()].filter((id) => !this.pendingPermissionIds.has(id)).length
      + this.pendingComputerAccessIds.size
      + this.pendingAskUserQuestionIds.size;
  }

  get summary(): SessionRuntimeSummary {
    return {
      projectPath: this.projectPath || this.activeWorkspace || '',
      sessionId: this.sessionId,
      connection: this.connectionState,
      turnActive: this.turnActive,
      pendingInteractions: this.pendingInteractions,
      pendingAskUserQuestions: this.pendingAskUserQuestionIds.size,
      ...(this.runtimeVersions ? { runtimeVersions: this.runtimeVersions } : {}),
    };
  }

  replaySnapshot(): readonly SequencedRuntimeEventEnvelope<ClientEvent>[] {
    return Object.freeze(this.replayEvents.snapshot().map((envelope) =>
      Object.freeze(structuredClone(this.desktopEvent(envelope)))));
  }

  private desktopEvent(envelope: SequencedRuntimeEventEnvelope<ClientEvent>): SequencedRuntimeEventEnvelope<ClientEvent> {
    if (envelope.event.type !== 'session_resumed' || !this.ownedTranscriptPath) return envelope;
    const { messages, before } = initialDisplayPage(envelope.event.messages);
    if (messages.length === envelope.event.messages.length) return envelope;
    const recent = recentTranscript(envelope.event.messages);
    const overview = [...(envelope.historyOverview ?? []), ...historyOverview(recent.slice(0, recent.length - messages.length))];
    return { ...envelope, event: { ...envelope.event, messages }, ...(before ? { historyBefore: before } : {}),
      ...(overview.length ? { historyOverview: overview } : {}) };
  }

  // ── Remote Control ──────────────────────────────────────────────────────────

  /**
   * Watch the runtime from outside the desktop window: every client event as it
   * is enveloped, prompts, permission and computer-access requests, changes to
   * what is pending, connection states and disposal, all in the order they
   * happen and synchronously. An observer that throws is ignored. Returns the
   * function that stops watching.
   */
  observeRemote(observer: RemoteObserver): () => void {
    this.remoteObservers.add(observer);
    return () => { this.remoteObservers.delete(observer); };
  }

  /** Whether anything is watching with {@link observeRemote}. */
  get remoteObserved(): boolean { return this.remoteObservers.size > 0; }

  /** Read the state a snapshot is built from. Synchronous, so it can be paired with {@link observeRemote} without a gap. */
  remoteView(resume?: SessionAttachParams['resume']): RemoteRuntimeView {
    const position = {
      epoch: `${this.runtimeId}:${Math.max(this.remoteBaseSequence, this.remotePromptRevision)}`,
      baseSequence: this.remoteBaseSequence,
      droppedThroughSequence: Math.max(this.droppedThroughSequence, this.replayEvents.compactedThroughSequence),
      lastSequence: this.eventSequence,
    };
    const controlsEvent = this.latestState.get('conversation_controls_changed')?.event;
    const base = this.replayEvents.baseEnvelope;
    const historyBefore = this.ownedTranscriptPath && base?.event.type === 'session_resumed'
      ? base.historyBefore ?? initialHistory(base.event.messages).before : undefined;
    return {
      sessionId: this.sessionId,
      ...(this.remoteActionReady && this.sessionMode ? { sessionMode: this.sessionMode } : {}),
      runtimeId: this.runtimeId,
      ...position,
      base,
      ...(historyBefore ? { historyBefore } : {}),
      events: this.replayEvents.snapshotEvents(canResume(position, resume) ? resume.after_seq : undefined),
      state: [...this.latestState.values()],
      prompts: this.promptJournal,
      interactions: this.interactionRecords,
      pending: this.remotePending(),
      turn: { running: this.turnActive, ...(this.activeTurnId !== undefined ? { turn_id: this.activeTurnId } : {}) },
      controls: controlsEvent?.type === 'conversation_controls_changed' ? controlsEvent.controls : undefined,
      model: this.remoteModel,
      connection: this.state,
    };
  }

  /** The model the session is using: the engine's latest word, else the one it was launched with. */
  get remoteModel(): string | undefined {
    const event = this.latestState.get('model_changed')?.event;
    return event?.type === 'model_changed' ? event.model : this.selectedModelReference;
  }

  /** Everything waiting for an answer, in full. */
  remotePending(): RemoteRuntimeView['pending'] {
    return {
      permissions: [...this.pendingPermissionIds.values()].map(({ backgroundOwned: _owned, ...request }) => structuredClone(request)),
      questions: this.pendingAskUserQuestions.map((request) => structuredClone(request)),
      computer_access: [...this.pendingComputerAccessIds.values()].map((request) => structuredClone(request)),
    };
  }

  /** The permission request with this id, if it is still waiting. */
  pendingPermission(requestId: number): HostPermissionRequest | undefined {
    return this.pendingPermissionIds.get(requestId);
  }

  pendingQuestion(requestId: number): AskUserQuestionRequestDto | undefined {
    return this.pendingAskUserQuestionRequests.get(requestId)?.request;
  }

  /** The bytes of an image attached to the prompt at `sequence`, while the journal still holds them. */
  promptImage(sequence: number, index: number): { media_type: string; base64: string } | undefined {
    const image = this.promptJournal.find((entry) => entry.sequence === sequence)?.images[index];
    return image?.base64 === undefined ? undefined : { media_type: image.media_type, base64: image.base64 };
  }

  private notifyRemote(observation: RemoteObservation): void {
    for (const observer of [...this.remoteObservers]) {
      try { observer(observation); } catch (error) {
        this.diagnostics.add('warn', 'host', `remote observer failed: ${sanitizeDiagnostic(error)}`);
      }
    }
  }

  private noteRemoteEvent(envelope: SequencedRuntimeEventEnvelope<ClientEvent>): void {
    if (REMOTE_STATE_EVENTS.has(envelope.event.type)) this.latestState.set(envelope.event.type, envelope);
    this.notifyRemote({ type: 'event', envelope });
  }

  /** Tell observers the pending set changed. Coalesced into one notification per tick; the set is read when they handle it. */
  private notifyRemotePending(): void {
    this.opts.onInboxActivity?.();
    this.queueReplayCheckpoint();
    if (this.remotePendingNotified || this.remoteObservers.size === 0) return;
    this.remotePendingNotified = true;
    queueMicrotask(() => {
      this.remotePendingNotified = false;
      this.notifyRemote({ type: 'pending' });
    });
  }

  private recordInteraction(record: InteractionRecord['record']): void {
    const interaction: InteractionRecord = { sequence: ++this.eventSequence, record };
    this.interactionRecords = [...this.interactionRecords, interaction];
    if (this.interactionRecords.length > MAX_INTERACTION_RECORDS) {
      const dropped = this.interactionRecords.slice(0, this.interactionRecords.length - MAX_INTERACTION_RECORDS);
      this.interactionRecords = this.interactionRecords.slice(-MAX_INTERACTION_RECORDS);
      this.droppedThroughSequence = Math.max(this.droppedThroughSequence, dropped[dropped.length - 1]!.sequence);
    }
    this.notifyRemote({ type: 'interaction', interaction });
  }

  /** Remember a prompt the renderer shows as a user row. */
  private journalPrompt(text: string, images: readonly ImageRefDto[], turnId: number, source: PromptSource | undefined, composer = false): void {
    const entry: PromptJournalEntry = {
      sequence: ++this.eventSequence,
      turnId,
      text,
      origin: source?.origin ?? 'desktop',
      ...(source?.deviceName !== undefined ? { deviceName: source.deviceName } : {}),
      ...(source?.fromBotName !== undefined ? { fromBotName: source.fromBotName } : {}),
      images: images.map((image) => ({ media_type: image.media_type, base64: image.base64 })),
    };
    const journal = [...this.promptJournal, entry];
    if (journal.length > MAX_PROMPT_JOURNAL) {
      this.droppedThroughSequence = Math.max(this.droppedThroughSequence, journal[journal.length - MAX_PROMPT_JOURNAL - 1]!.sequence);
    }
    let withBytes = 0;
    this.promptJournal = journal.slice(-MAX_PROMPT_JOURNAL).reverse().map((kept) => {
      if (!kept.images.some((image) => image.base64 !== undefined) || ++withBytes <= MAX_JOURNAL_ENTRIES_WITH_IMAGES) return kept;
      return { ...kept, images: kept.images.map((image) => ({ media_type: image.media_type })) };
    }).reverse();
    this.unconsumedReplayPrompts.set(entry.sequence, { turnId, composer });
    const firstKept = this.promptJournal[0]?.sequence ?? entry.sequence;
    for (const sequence of this.unconsumedReplayPrompts.keys()) {
      if (sequence < firstKept) {
        this.unconsumedReplayPrompts.delete(sequence);
        // An evicted queued prompt cannot be proven durable from this journal.
        this.replayPromptOverflow = true;
      }
    }
    this.notifyRemote({ type: 'prompt', entry: this.promptJournal[this.promptJournal.length - 1]! });
  }

  private removeJournalPrompts(sequences: ReadonlySet<number>): void {
    if (!sequences.size) return;
    for (const seq of sequences) this.unconsumedReplayPrompts.delete(seq);
    this.promptJournal = this.promptJournal.filter(prompt => !sequences.has(prompt.sequence));
    // Delta replay is append-only. Invalidate prior cursors without moving
    // the base past earlier messages that still belong in a fresh snapshot.
    this.remotePromptRevision = ++this.eventSequence;
    this.notifyRemote({ type: 'prompts_removed' });
    this.queueReplayCheckpoint();
  }

  /** The slash commands that make a user row in the renderer are journaled like prompts. */
  private journalSlashCommand(command: ClientCommand, source: PromptSource | undefined): void {
    if (command.type === 'run_slash_command' && slashRequestEchoes(command.raw)) this.journalPrompt(command.raw.trim(), command.images, command.turn_id ?? 0, source);
  }

  private eventEnvelope(event: ClientEvent, retain: boolean,
    history?: Pick<PendingSessionResume, 'historyBefore' | 'historyOverview'>): SequencedRuntimeEventEnvelope<ClientEvent> {
    const envelope = Object.freeze({
      sessionId: this.sessionId,
      sequence: ++this.eventSequence,
      event: structuredClone(event),
      ...(history?.historyBefore ? { historyBefore: history.historyBefore } : {}),
      ...(history?.historyOverview?.length ? { historyOverview: history.historyOverview } : {}),
    });
    if (TRANSCRIPT_REPLAY_BASE_EVENTS.has(event.type)) {
      this.replayEvents.reset(envelope);
      this.replayCheckpointWanted = false;
      this.replayCheckpointAttempt = undefined;
      this.unconsumedReplayPrompts.clear();
      this.replayPromptOverflow = false;
      this.replayStartedTurn = undefined;
      this.diagnostics.add('info', 'host', diagnosticEvent('session_recovery', {
        phase: 'native_base_cached', sessionId: this.sessionId, runtimeId: this.runtimeId,
        generation: this.generation, sequence: envelope.sequence, eventType: event.type,
        messageCount: event.type === 'session_resumed' ? event.messages.length : 0,
      }));
      // What came before the base is part of it (a resumed transcript holds the earlier prompts) or gone (`/clear`).
      this.remoteBaseSequence = envelope.sequence;
      this.promptJournal = [];
      this.interactionRecords = [];
      this.droppedThroughSequence = 0;
    } else if (retain && this.replayEvents.length > 0 && TRANSCRIPT_REPLAY_EVENTS.has(event.type)) {
      this.replayEvents.append(envelope);
    }
    return envelope;
  }

  private sendClientEvent(webContents: WebContents, event: ClientEvent, retain: boolean): void {
    const envelope = this.eventEnvelope(event, retain);
    webContents.send(CH_EVENT, this.opts.envelopeEvents ? this.desktopEvent(envelope) : event);
  }

  private broadcastClientEvent(event: ClientEvent,
    history?: Pick<PendingSessionResume, 'historyBefore' | 'historyOverview'>): void {
    // SideChat events use the sequenced renderer channel. On reconnect the
    // renderer reconciles child state through side_chat_list / side_chat_get;
    // useBridge filters these events before parent conversation reducers.
    const envelope = this.eventEnvelope(event, true, history);
    this.noteRemoteEvent(envelope);
    if (event.type === 'turn_started') {
      if (!this.replayStartedTurn || this.replayStartedTurn.turnId !== event.turn_id) {
        const prompt = [...this.unconsumedReplayPrompts].find(([, { turnId }]) =>
          event.turn_id === undefined ? turnId === 0 : turnId === event.turn_id);
        if (prompt) this.unconsumedReplayPrompts.delete(prompt[0]);
      }
      this.replayStartedTurn = { turnId: event.turn_id };
    }
    if (event.type === 'turn_ended' || event.type === 'session_ended') this.replayStartedTurn = undefined;
    if (event.type === 'compaction_completed' || event.type === 'compaction_status' && event.phase === 'complete') {
      this.replayCheckpointWanted = true;
    }
    this.queueReplayCheckpoint();
    if (!this.opts.envelopeEvents) {
      this.broadcast(CH_EVENT, event);
      return;
    }
    const desktop = this.desktopEvent(envelope);
    for (const webContents of this.targets.keys()) {
      if (webContents.isDestroyed()) this.targets.delete(webContents);
      else webContents.send(CH_EVENT, desktop);
    }
  }

  registerWindow(webContents: WebContents, rendererUrl: string): void {
    const origin = urlOrigin(rendererUrl);
    if (!origin) throw new Error('invalid renderer URL');
    const origins = this.targets.get(webContents) ?? new Set<string>();
    origins.add(origin);
    this.targets.set(webContents, origins);
    this.replayPendingInteractions(webContents);
  }

  /** Re-deliver interactions that may have arrived before a renderer reload. */
  replayPendingInteractions(webContents: WebContents): void {
    for (const request of this.pendingPermissionIds.values()) {
      this.sendToWindow(webContents, CH_PERMISSION, request);
    }
    for (const pending of this.pendingAskUserQuestionRequests.values()) {
      this.sendClientEvent(webContents, { type: 'ask_user_question', request: pending.request }, false);
    }
  }

  unregisterWindow(webContents: WebContents): void {
    this.targets.delete(webContents);
  }

  private clearPendingAskUserQuestion(requestId: number): void {
    this.opts.notifier?.questionSettled(this.sessionId, requestId);
    this.pendingAskUserQuestionRequests.delete(requestId);
    this.pendingAskUserQuestionIds.delete(requestId);
    this.notifyRemotePending();
  }

  private notifyActivityChanged(): void {
    const ready = this.remoteActionReady;
    if (ready !== this.lastRemoteActionReady) {
      this.lastRemoteActionReady = ready;
      this.notifyRemote({ type: 'action_readiness', ready });
    }
    this.opts.onActivityChanged?.();
    this.queueReplayCheckpoint();
  }

  private canCheckpointReplay(client: BridgeClient): boolean {
    return !this.disposed && !this.disposing && this.desiredRunning && !this.isStarting
      && !this.archiving && !this.sessionEnded
      && client === this.client && this.state.status === 'connected'
      && !this.hasActiveWork && !this.pendingSessionResume && !this.ownedSessionResumeRequired
      && this.pendingScheduledTurns.size === 0 && this.activeCronExecutions === 0
      && this.unconsumedReplayPrompts.size === 0 && !this.replayPromptOverflow;
  }

  private queueReplayCheckpoint(): void {
    if (!this.replayCheckpointWanted || this.replayCheckpointQueued || this.replayCheckpointRequest) return;
    this.replayCheckpointQueued = true;
    queueMicrotask(() => {
      this.replayCheckpointQueued = false;
      const client = this.client;
      const attempt = this.replayCheckpointAttempt;
      if (!this.replayCheckpointWanted || !client || typeof client.captureTranscriptCheckpoint !== 'function'
        || !this.canCheckpointReplay(client)
        || (attempt?.client === client && attempt.generation === this.generation && attempt.sequence === this.eventSequence)) return;
      const generation = this.generation;
      const sequence = this.eventSequence;
      this.replayCheckpointAttempt = { client, generation, sequence };
      this.replayCheckpointRequest = (async () => {
        try {
          const event = await client.captureTranscriptCheckpoint(this.sessionId);
          if (generation !== this.generation || sequence !== this.eventSequence || !this.canCheckpointReplay(client)
            || event.type !== 'session_resumed' || event.session_id !== this.sessionId
            || (this.sessionMode !== undefined && event.mode !== this.sessionMode)) return;
          const messages = [...recentTranscript(event.messages)];
          const boundary = messages[0];
          if (!boundary?.transcript_uuid || !boundary.blocks.some(block => block.type === 'compact_boundary')) return;
          const replay = this.replayEvents.snapshot();
          const oldBase = replay[0]?.event;
          const oldBoundary = oldBase?.type === 'session_resumed' ? recentTranscript(oldBase.messages)[0]?.transcript_uuid : undefined;
          if (oldBoundary === boundary.transcript_uuid) { this.replayCheckpointWanted = false; return; }
          const state = replayCheckpointState(replay);
          const base = Object.freeze({ sessionId: this.sessionId, sequence: ++this.eventSequence,
            event: structuredClone({ ...event, messages }) });
          this.replayEvents.reset(base);
          this.remoteBaseSequence = base.sequence;
          for (const retained of state) this.replayEvents.append(Object.freeze({
            sessionId: this.sessionId, sequence: ++this.eventSequence, event: structuredClone(retained),
          }));
          // This replaces future replay only. Existing renderers keep their
          // streaming row IDs; remote viewers use the ordinary epoch reset.
          // Journals survive, including image references and interaction IDs.
          this.replayCheckpointWanted = false;
          this.notifyRemote({ type: 'event', envelope: base });
          this.diagnostics.add('info', 'host', diagnosticEvent('session_recovery', {
            phase: 'transcript_checkpoint_cached', sessionId: this.sessionId, generation,
            sequence: base.sequence, messageCount: messages.length,
          }));
        } catch {
          // An unavailable or changing source leaves the equivalent spans in
          // place. Retry only after another event or ownership change.
        }
      })().finally(() => {
        this.replayCheckpointRequest = undefined;
        this.queueReplayCheckpoint();
      });
    });
  }

  private sendTrackedSlashCommand(client: BridgeClient, command: Extract<ClientCommand, { type: 'run_slash_command' }>): void {
    const turnId = command.turn_id;
    if (turnId == null) throw new Error('Slash command has no turn identity.');
    if (this.pendingSlashCommands.has(turnId) || this.activeTurnId === turnId) {
      throw new Error('A command with this turn identity is already active.');
    }
    const pending: PendingSlashCommand = {
      reloadSkills: /^\/reload-skills(?:\s|$)/i.test(command.raw.trim()),
      client, generation: this.generation, fusion: /^\/fusion(?:\s|$)/i.test(command.raw.trim()),
    };
    this.assertTurnStartAllowed();
    this.pendingSlashCommands.set(turnId, pending);
    this.notifyActivityChanged();
    try {
      const route = this.usageRoute;
      client.sendCommand(command.raw === '/usage --json' && route?.generation === this.generation && route.sessionId === this.sessionId
        ? { ...command, raw: command.raw + ' ' + JSON.stringify(route.selection) } : command);
    } catch (error) {
      this.finishPendingSlashCommand(turnId, pending);
      throw error;
    }
  }

  private finishPendingSlashCommand(turnId: number, pending: PendingSlashCommand): void {
    if (this.pendingSlashCommands.get(turnId) !== pending) return;
    if (pending.retryTimer) clearTimeout(pending.retryTimer);
    this.pendingSlashCommands.delete(turnId);
    this.notifyActivityChanged();
  }

  private clearPendingSlashCommands(beforeGeneration = Infinity): void {
    for (const [turnId, pending] of this.pendingSlashCommands) {
      if (pending.generation < beforeGeneration) this.finishPendingSlashCommand(turnId, pending);
    }
  }

  /** Fusion can start a background task before its independently sent task event arrives. */
  private reconcileFusionSlash(turnId: number, pending: PendingSlashCommand): void {
    if (pending.snapshotInFlight || this.pendingSlashCommands.get(turnId) !== pending) return;
    pending.snapshotInFlight = true;
    void (async () => {
      try {
        let installed = false;
        await pending.client.requestRuntimeSnapshot((events) => {
          if (this.disposed || pending.generation !== this.generation || pending.client !== this.client
            || this.pendingSlashCommands.get(turnId) !== pending) return;
          const roster = events.find((event) => event.type === 'session_agent_list');
          if (roster?.type !== 'session_agent_list' || roster.session_id !== this.sessionId) {
            throw new Error('Runtime background snapshot belongs to another session.');
          }
          this.gitActivity.replaceSnapshot(events);
          installed = true;
          this.finishPendingSlashCommand(turnId, pending);
        });
        if (!installed && this.pendingSlashCommands.get(turnId) === pending) {
          throw new Error('Runtime background snapshot was not installed.');
        }
      } catch (error) {
        if (this.pendingSlashCommands.get(turnId) !== pending || this.disposed
          || pending.generation !== this.generation || pending.client !== this.client) return;
        this.diagnostics.add('warn', 'bridge', `Fusion task handoff is unconfirmed: ${sanitizeDiagnostic(error)}`);
        pending.handoffAttempts = (pending.handoffAttempts ?? 0) + 1;
        if (pending.handoffAttempts >= FUSION_HANDOFF_ATTEMPTS) {
          this.finishPendingSlashCommand(turnId, pending);
          return;
        }
        pending.retryTimer = setTimeout(() => {
          pending.retryTimer = undefined;
          this.reconcileFusionSlash(turnId, pending);
        }, 1_000);
        pending.retryTimer.unref?.();
      } finally {
        pending.snapshotInFlight = false;
      }
    })();
  }

  /** A foreground terminal cannot settle independently owned interactions. */
  private clearTurnInteractions(all = false, questionScope: 'turn' | 'session' = all ? 'session' : 'turn'): void {
    ++this.foregroundInteractionEpoch;
    for (const id of this.pendingPermissionIds.keys()) {
      if (all || !this.backgroundPermissionIds.has(id)) this.clearPendingPermission(id);
    }
    if (all) {
      this.permissionScopeChecks.clear();
      this.backgroundPermissionIds.clear();
      this.resolvedPermissionIds.clear();
    }
    this.pendingComputerAccessIds.clear();
    for (const requestId of [...this.pendingAskUserQuestionIds]) {
      if (questionScope === 'session'
        || this.pendingAskUserQuestionRequests.get(requestId)?.request.sessionOwned !== true) {
        this.clearPendingAskUserQuestion(requestId);
      }
    }
    this.notifyRemotePending();
  }

  private clearPendingPermission(id: number): void {
    this.pendingPermissionIds.delete(id);
    this.backgroundPermissionIds.delete(id);
    this.permissionScopeChecks.delete(id);
    this.notifyRemotePending();
  }

  private replayBackgroundPermissions(): void {
    for (const id of this.backgroundPermissionIds) {
      const request = this.pendingPermissionIds.get(id);
      if (request) this.broadcast(CH_PERMISSION, request);
    }
  }

  private async receivePermissionRequest(client: BridgeClient, generation: number, request: PermissionRequest): Promise<void> {
    const id = request.request_id;
    if (generation !== this.generation || client !== this.client || this.disposed
      || !Number.isSafeInteger(id) || id < 0 || this.resolvedPermissionIds.has(id)) return;
    if (!this.pendingPermissionIds.has(id) && !this.permissionScopeChecks.has(id)
      && this.pendingPermissionIds.size + this.permissionScopeChecks.size >= MAX_PENDING_PERMISSIONS) {
      this.diagnostics.add('warn', 'bridge', 'permission request limit reached');
      return;
    }
    const foregroundEpoch = this.foregroundInteractionEpoch;
    const resumeOwner = this.currentResumeOwner();
    this.permissionScopeChecks.set(id, request);
    this.notifyActivityChanged();
    try {
      // Scope comes from the actual pending SDK broker entry. Named and unnamed
      // background runners have the same ownership; display labels confer none.
      const scope = await client.requestPermissionScope(id);
      if (this.permissionScopeChecks.get(id) !== request || generation !== this.generation
        || client !== this.client || this.disposed || this.resolvedPermissionIds.has(id)) return;
      if (!scope) return;
      if (!scope.background_owned && ((!this.activeTurn && this.pendingSlashCommands.size === 0 && (!resumeOwner || this.currentResumeOwner() !== resumeOwner)) || this.cancellingTurn
        || foregroundEpoch !== this.foregroundInteractionEpoch)) {
        this.diagnostics.add('warn', 'bridge', `dropped permission request ${id}: foreground owner ended or is cancelling`);
        return;
      }
      if (scope.background_owned) this.backgroundPermissionIds.add(id);
      else this.backgroundPermissionIds.delete(id);
      this.permissionScopeChecks.delete(id);
      const scopedRequest: HostPermissionRequest = { ...request, backgroundOwned: scope.background_owned };
      this.pendingPermissionIds.set(id, scopedRequest);
      this.recordInteraction({ type: 'permission_request', request: structuredClone(request) });
      this.notifyRemotePending();
      this.broadcast(CH_PERMISSION, scopedRequest);
      this.opts.notifier?.permissionRequested(this.sessionId, id,
        request.kind.type === 'tool_use_confirm' ? request.kind.tool_name : request.kind.type, this.notificationRef);
      this.opts.notifier?.setDialogsOnScreen(this.sessionId, this.pendingInteractions, this.notificationRef);
    } catch (error) {
      if (generation === this.generation && client === this.client && this.permissionScopeChecks.get(id) === request) {
        this.diagnostics.add('warn', 'bridge', `permission request ${id} scope unavailable: ${sanitizeDiagnostic(error)}`);
      }
    } finally {
      if (this.permissionScopeChecks.get(id) === request) this.permissionScopeChecks.delete(id);
      this.completePendingSessionResumeIfReady();
      this.notifyActivityChanged();
    }
  }

  async start(options?: { reconnectOnly?: boolean; metadataDrain?: boolean }): Promise<void> {
    if (this.disposed) throw new Error('SessionRuntime is disposed');
    if (this.disposing && !options?.metadataDrain) throw new Error('SessionRuntime is closing');
    if (!this.disposing) this.desiredRunning = true;
    const pendingStart = this.automaticRecovery ?? this.startPromise;
    if (pendingStart) {
      await pendingStart;
      if (options?.reconnectOnly && !this.liveConnectionRecovered) throw new Error('The session source is unavailable. Choose an exact transcript before opening it.');
      return;
    }
    if (this.recoveryTimer && !options?.reconnectOnly && !options?.metadataDrain) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      await this.beginAutomaticRecovery(this.recoveryEpoch);
      return;
    }
    if (!options?.reconnectOnly && !options?.metadataDrain) this.cancelAutomaticRecovery();
    if (this.state.status === 'connected') return;
    const startedAt = Date.now();
    const starting = this.restartChain.catch(() => undefined).then(async () => {
      try {
        if (this.disposed) throw new Error('SessionRuntime is disposed');
        if (this.disposing && !options?.metadataDrain) throw new Error('SessionRuntime is closing');
        // Explicit restart/stop operations and automatic connection recovery
        // share one lifecycle queue, so only one sidecar can be started.
        if (this.state.status === 'connected') return;
        if (this.child || this.client || this.adoptedPid) await this.recoverConnection(options?.reconnectOnly);
        else if (options?.reconnectOnly) throw new Error('The session source is unavailable. Choose an exact transcript before opening it.');
        else await this.startInternal();
        if (!this.disposing) await this.restoreDraftSessionModeIfNeeded();
      } catch (error) {
        this.startupDiagnostic('bridge_start_failed', {
          durationMs: Date.now() - startedAt,
          error: sanitizeDiagnostic(error),
        });
        if (!this.disposed && this.state.status !== 'error') this.fail(error);
        throw error;
      }
    });
    this.restartChain = starting;
    const completion = starting.finally(() => {
      if (this.startPromise === completion) {
        this.startPromise = null;
        this.notifyActivityChanged();
      }
    });
    this.startPromise = completion;
    // Account IO may involve Keychain, OAuth and other processes. It must
    // never hold the engine handshake or transcript replay open.
    void completion.then(() => this.refreshProviderAccounts()).catch((error: unknown) => {
      this.diagnostics.add('warn', 'host', `background account loading failed: ${sanitizeDiagnostic(error)}`);
    });
    return completion;
  }

  private recoveringSideList?: () => void;

  private readonly releasedSideIds = new Set<string>();
  private readonly releasedCreates = new Set<string>();
  private readonly failedSideRestores = new Set<string>();

  private readonly outstandingSideEnds = new Set<string>();
  private restoreOwner = false;
  private sendOutstandingSideEnds(client: BridgeClient): void {
    for (const side_id of this.outstandingSideEnds) {
      client.sendCommand({ type: 'side_chat_end', side_id });
      this.outstandingSideEnds.delete(side_id);
    }
  }
  private releasePreviousSideOwner(client?: BridgeClient): boolean {
    if (this.savedSidesOwner === undefined || this.opts.sideChatStorage?.account() === this.savedSidesOwner) return false;
    const ids = new Set([...this.liveSideChats, ...this.sideChatRecovery.ids]);
    // Flush to the original store before closing any engine-side children.
    this.clearSavedSides();
    this.liveSideChats.clear();
    for (const request_id of this.pendingSideCreates) {
      this.releasedCreates.add(request_id);
      this.broadcastClientEvent({ type: 'side_chat_error', request_id, message: 'Side Chat account changed.' });
    }
    this.pendingSideCreates.clear();
    for (const id of ids) {
      this.clearSideWork(id);
      this.sideCommands.delete(id);
      this.releasedSideIds.add(id);
      this.broadcastClientEvent({ type: 'side_chat_ended', side_id: id });
      this.outstandingSideEnds.add(id);
    }
    this.restoreOwner = true;
    this.notifyActivityChanged();
    if (client) this.sendOutstandingSideEnds(client);
    return true;
  }

  private async recoverSideChats(client: BridgeClient, generation: number, fresh = false): Promise<void> {
    if (!this.sideChatRecovery.size) return;
    await this.opts.sideChatStorage?.ready?.();
    if (generation !== this.generation || this.client !== client || this.disposing || this.disposed) return;
    if (this.releasePreviousSideOwner(client)) return;
    const send = (command: ClientCommand) => {
      if (this.disposed || this.disposing || generation !== this.generation || this.client !== client)
        throw new Error('Side Chat connection superseded');
      if (!this.releasePreviousSideOwner(client)) client.sendCommand(command);
    };
    const failed = (side_id: string, error: Error) => {
      this.clearSideWork(side_id);
      this.diagnostics.add('warn', 'host', 'One side chat could not be restored.');
      this.failedSideRestores.add(side_id);
      this.broadcastClientEvent({ type: 'side_chat_error', side_id, message: 'side_chat_restore_failed' });
    };
    if (fresh) {
      await this.sideChatRecovery.restoreMissing(new Set(), send, failed);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.recoveringSideList === complete) this.recoveringSideList = undefined;
        reject(new Error('Side Chat list timed out.'));
      }, 10_000);
      timer.unref();
      const complete = () => {
        clearTimeout(timer);
        this.recoveringSideList = undefined;
        resolve();
      };
      this.recoveringSideList = complete;
      try { send({ type: 'side_chat_list' }); }
      catch (error) { clearTimeout(timer); this.recoveringSideList = undefined; reject(error); }
    });
    if (this.releasePreviousSideOwner(client)) return;
    await this.sideChatRecovery.restoreMissing(this.liveSideChats, send, failed);
    send({ type: 'side_chat_list' });
  }

  private async recoverConnection(reconnectOnly = false): Promise<void> {
    this.liveConnectionRecovered = false;
    const interruptedForeground = this.disconnectedForegroundPending || this.activeTurn || this.pendingSlashCommands.size > 0 || this.pendingInteractions > 0 || this.pendingPromptHydrations.size > 0;
    const pid = this.child?.pid ?? this.adoptedPid;
    if (!pid || !this.processIsAlive(pid)) {
      if (reconnectOnly) throw new Error('The session source is unavailable. Choose an exact transcript before opening it.');
      await this.stopBridge();
      if (this.disposed) throw new Error('SessionRuntime is disposed');
      await this.startInternal();
      return;
    }
    // Reconnect only the endpoint already authenticated for this runtime.
    // A living managed or external sidecar must never be replaced merely
    // because its transport disconnected or a retry handshake failed.
    const lockfilePath = this.connectionLockfilePath;
    if (!lockfilePath) throw new Error('The running bridge has no known connection endpoint; no replacement was started.');
    const connectingGeneration = this.generation;
    const lockfile = await readLockfileAsync(lockfilePath, { ownerOnly: true });
    if (this.disposed || connectingGeneration !== this.generation) throw new Error('bridge connection superseded');
    validateBridgeLockfile(lockfile.body, pid, this.projectPath || this.activeWorkspace || '');
    const client = this.client;
    this.nativeMediaClient = undefined;
    this.invalidateNativeMediaBinding();
    this.disposeDecisionBridge();
    this.client = null;
    if (client) this.closeDetachedClient(client);
    const previousGeneration = this.generation++;
    const recoveredGeneration = this.generation;
    await this.teardownAudioGeneration(previousGeneration);
    await this.oauthPersistence;
    if (this.disposed || recoveredGeneration !== this.generation) throw new Error('bridge connection superseded');
    this.clearPendingConnectionOperations();
    try {
      await this.connectBridgeClient(lockfilePath, recoveredGeneration, false, false, lockfile);
      if (this.disposed || recoveredGeneration !== this.generation) throw new Error('bridge connection superseded');
      // During shutdown the authenticated hello itself is the server's drain
      // barrier. Do not restore Side Chats, audio, or publish new work merely
      // to prove that the old metadata writer has finished.
      if (this.disposing) {
        this.liveConnectionRecovered = true;
        this.setState({ status: 'connected' });
        return;
      }
      const recoveredClient = this.requireClient(true);
      await this.recoverSideChats(recoveredClient, recoveredGeneration);
      await recoveredClient.requestRuntimeSnapshot((events) => {
        // Apply at the response boundary, before later live frames. An old
        // connection response must never overwrite a newer runtime's roster.
        if (this.disposed || recoveredGeneration !== this.generation || recoveredClient !== this.client) {
          throw new Error('Runtime background snapshot was interrupted.');
        }
        const roster = events.find((event) => event.type === 'session_agent_list');
        if (roster?.type !== 'session_agent_list' || roster.session_id !== this.sessionId) {
          throw new Error('Runtime background snapshot belongs to another session.');
        }
        this.gitActivity.replaceSnapshot(events);
        // The accepted hello and installed roster transfer ownership of any
        // background work before the previous connection's leases go away.
        this.clearPendingSlashCommands(recoveredGeneration);
        for (const event of events) this.broadcastClientEvent(event);
        this.notifyActivityChanged();
      });
      if (this.disposed || recoveredGeneration !== this.generation || recoveredClient !== this.client) {
        throw new Error('bridge connection superseded');
      }
      // Accepted hello follows the Rust connection-close join barrier. The
      // previous foreground driver and its questions are gone; background
      // agents still belong to this living process and must stay pinned.
      const newForegroundStarted = this.activeTurnGeneration === this.generation;
      if (!newForegroundStarted) {
        this.activeTurn = false;
        this.activeTurnGeneration = undefined;
        this.activeTurnId = undefined;
        this.cancellingTurn = false;
        this.clearTurnInteractions(false, 'session');
      }
      this.liveConnectionRecovered = true;
      this.disconnectedForegroundPending = false;
      if (interruptedForeground && !newForegroundStarted) {
        this.broadcastClientEvent({
          type: 'turn_ended', outcome: { type: 'cancelled' },
          cost: { ...(this.lastKnownCost ?? { total_usd: 0, input_tokens: 0, output_tokens: 0, api_calls: 0, session_duration_secs: 0, by_account: [] }), formatted: '' },
        });
        this.broadcastClientEvent({ type: 'system_notice', message: 'The previous turn was interrupted when its engine connection closed.', is_error: true });
      }
      this.notifyActivityChanged();
      this.setState({ status: 'connected' });
    } catch (error) {
      if (recoveredGeneration === this.generation) {
        const failedClient = this.client as BridgeClient | null;
        this.disposeDecisionBridge();
        this.client = null;
        if (failedClient) this.closeDetachedClient(failedClient);
      }
      throw error;
    }
  }

  private cancelAutomaticRecovery(): void {
    ++this.recoveryEpoch;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryKind = undefined;
  }

  private managedChildExited(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, established: boolean): void {
    if (this.child !== child) return;
    this.diagnostics.add('info', 'host', childExitDiagnostic(code, signal, this.generation));
    this.child = null;
    this.nativeMediaClient = undefined;
    this.invalidateNativeMediaBinding();
    void this.teardownAudioGeneration(this.generation);
    if (this.disposed) return;
    this.setState({ status: 'disconnected', reason: `bridge-server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})` });
    this.managedProcessExited(established);
  }

  private managedProcessExited(established: boolean): void {
    if (!established || !this.desiredRunning) return;

    // RAM-only scopes died with this process. Never replay their work or an
    // interrupted foreground prompt against the replacement process.
    const interrupted = this.disconnectedForegroundPending;
    this.activeTurn = false;
    this.activeTurnGeneration = undefined;
    this.activeTurnId = undefined;
    this.disconnectedForegroundPending = false;
    this.ownedSessionResumeRequired ||= this.sessionHasHistory;
    const hadSideChats = this.liveSideChats.size > 0 || this.pendingSideCreates.size > 0;
    for (const requestId of this.pendingSideCreates) this.broadcastClientEvent({ type: 'side_chat_error', request_id: requestId, message: 'The engine exited before the Side Chat was created.' });

    this.pendingSideCreates.clear();
    if (interrupted) {
      this.broadcastClientEvent({ type: 'turn_ended', outcome: { type: 'cancelled' },
        cost: { ...(this.lastKnownCost ?? { total_usd: 0, input_tokens: 0, output_tokens: 0, api_calls: 0, session_duration_secs: 0, by_account: [] }), formatted: '' } });
    }
    const notice = interrupted
      ? 'The engine exited. The interrupted turn will not be replayed; restoring this chat automatically.'
      : 'The engine exited. Restoring this chat automatically.';
    this.broadcastClientEvent({ type: 'system_notice', message: notice
      + (hadSideChats ? ' Side Chats are being restored; interrupted requests will not be replayed.' : ''), is_error: false });
    this.scheduleAutomaticRecovery();
  }

  private scheduleAutomaticRecovery(kind: 'process' | 'transport' = 'process'): void {
    if (this.disposed || !this.desiredRunning) return;
    // Process exit supersedes a pending socket reconnect. Transport loss on
    // its own never authorizes replacing a living or externally owned peer.
    if (kind === 'process' || this.recoveryKind === undefined) this.recoveryKind = kind;
    if (this.recoveryTimer || this.automaticRecovery) return;
    const now = Date.now();
    while (this.recoveryAttempts.length && now - this.recoveryAttempts[0] >= 60_000) this.recoveryAttempts.shift();
    if (this.recoveryAttempts.length >= 3) {
      this.recoveryKind = undefined;
      this.fail('The engine could not recover after three attempts. Restart the engine to try again.');
      return;
    }
    const epoch = this.recoveryEpoch;
    const delay = 250 * 2 ** this.recoveryAttempts.length;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.beginAutomaticRecovery(epoch);
    }, delay);
    this.recoveryTimer.unref();
  }

  private beginAutomaticRecovery(epoch: number): Promise<void> {
    let kind: 'process' | 'transport' = 'process';
    const operation = this.restartChain.catch(() => undefined).then(async () => {
      if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
      kind = this.recoveryKind ?? 'process';
      this.recoveryKind = undefined;
      if (kind === 'transport' && this.state.status === 'connected') return;
      // A reconnect advances the client generation, retiring the old socket's
      // exit watcher. Recheck owned detached peers before every retry so an
      // exit during a failed handshake still gets exact-source restoration.
      if (kind === 'transport' && this.adoptedPid && this.adoptedProcessOwned && !this.processIsAlive(this.adoptedPid)) {
        this.adoptedPid = null;
        this.adoptedProcessOwned = false;
        this.managedProcessExited(true);
        kind = 'process';
        this.recoveryKind = undefined;
      }
      this.recoveryAttempts.push(Date.now());
      if (kind === 'transport') {
        await this.recoverConnection(true);
        if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
        await this.restoreDraftSessionModeIfNeeded();
        return;
      }
      if (this.needsTranscriptSelection) {
        throw new Error('Choose the exact transcript source before recovering this chat.');
      }
      this.setState({ status: 'restarting' });
      await this.stopBridge();
      if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
      await this.startInternal(false);
      if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
      await this.restoreOwnedSessionIfNeeded();
      if (this.sideChatRecovery.size) await this.recoverSideChats(this.requireClient(), this.generation, true);
      if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
      await this.restoreDraftSessionModeIfNeeded();
      if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
      if (!this.child && !this.adoptedPid) throw new Error('The replacement engine exited during recovery.');
      this.setState({ status: 'connected' });
      this.diagnostics.add('info', 'host', diagnosticEvent('bridge_auto_recovered', { sessionId: this.sessionId, generation: this.generation }));
    });
    this.automaticRecovery = operation;
    this.restartChain = operation;
    void operation.then(() => {
      this.automaticRecovery = undefined;
      this.notifyActivityChanged();
      if (epoch === this.recoveryEpoch && (this.recoveryKind !== undefined || this.state.status === 'disconnected')) {
        this.scheduleAutomaticRecovery(this.recoveryKind ?? kind);
      }
    }, (error) => {
      this.automaticRecovery = undefined;
      this.notifyActivityChanged();
      if (this.disposed || !this.desiredRunning || epoch !== this.recoveryEpoch) return;
      this.diagnostics.add('warn', 'host', `automatic engine recovery failed: ${sanitizeDiagnostic(error)}`);
      this.scheduleAutomaticRecovery(this.recoveryKind ?? kind);
    });
    return operation;
  }

  private closeDetachedClient(client: BridgeClient): void {
    client.removeAllListeners();
    client.on('error', (error) => {
      this.diagnostics.add('warn', 'bridge', `disconnected bridge transport: ${sanitizeDiagnostic(error)}`);
    });
    try { client.close(); } catch { /* a disconnected transport may already be closed */ }
  }

  private readonly sideChatRecovery = new SideChatRecovery();
  private sideOwnerEpoch = 0;
  private admittedSideOwner?: string;
  private savedSidesOwner?: string;
  private savedSidesFailed = false;
  private savedSidesLoading?: Promise<void>;

  private clearSavedSides(): void {
    this.sideOwnerEpoch++;
    this.savedSidesLoading = undefined;
    this.savedSidesOwner = undefined;
    this.savedSidesFailed = false;
    this.failedSideRestores.clear();
    this.sideChatRecovery.clear();
  }

  private async openSavedSides(): Promise<void> {
    const storage = this.opts.sideChatStorage;
    const client = this.client;
    const generation = this.generation;
    if (!storage || !client || !this.sessionMode || !this.projectPath) return;
    if (storage.ready) await storage.ready();
    if (this.disposing || this.disposed || this.client !== client || this.generation !== generation ||
      !this.opts.accessState?.().trusted) return;
    const account = storage.account();
    if (this.savedSidesOwner === account && this.savedSidesLoading) return this.savedSidesLoading;
    if (this.savedSidesOwner === account && !this.savedSidesFailed) return;
    this.releasePreviousSideOwner(client);
    this.savedSidesOwner = account;
    if (this.savedSidesFailed) this.broadcastClientEvent({ type: 'side_chat_error', message: 'side_chat_local_recovery_retrying' });
    this.savedSidesFailed = false;
    const warn = (phase = 'storage') => {
      this.diagnostics.add('warn', 'host', diagnosticEvent('side_chat_recovery_failed', { sessionId: this.sessionId, phase }));
      if (phase === 'save' || phase === 'remove') return;
      if (generation !== this.generation || client !== this.client || this.disposing || this.disposed || storage.account() !== account) return;
      this.savedSidesFailed = true;
      this.broadcastClientEvent({ type: 'side_chat_error', message: 'side_chat_local_recovery_failed' });
    };
    const store = new SideChatStore(storage, account, this.sessionId, this.projectPath, this.sessionMode, warn);
    this.sideChatRecovery.attach(store);
    // Wait for disk enumeration, never for engine acknowledgements inside dispatch.
    const loading = store.load().then(entries => {
      if (this.savedSidesLoading !== loading) return;
      if (this.disposing || this.disposed || this.client !== client || this.generation !== generation ||
        storage.account() !== account || !this.opts.accessState?.().trusted) {
        this.savedSidesFailed = true;
        return;
      }
      void this.sideChatRecovery.resumeSaved(command => {
        if (this.disposing || this.disposed || this.client !== client || this.generation !== generation ||
          !this.opts.accessState?.().trusted || storage.account() !== account) throw new Error('Side Chat owner changed');
        client.sendCommand(command);
      }, warn, entries, this.releasedSideIds).catch(() => warn('load'));
    }).finally(() => {
      if (this.savedSidesLoading === loading) this.savedSidesLoading = undefined;
    });
    this.savedSidesLoading = loading;
    return loading;
  }
  private readonly sideCommands = new Map<string, Set<string>>();
  private readonly liveSideChats = new Set<string>();
  private readonly pendingSideWork = new Map<string, { side: string; turn?: number }>();
  private readonly runningSides = new Set<string>();
  private readonly compactingSides = new Set<string>();
  private readonly sideInteractions = new Map<string, Set<number>>();

  private clearSideWork(id: string): void {
    this.runningSides.delete(id);
    this.compactingSides.delete(id);
    this.sideInteractions.delete(id);
    for (const [request, work] of this.pendingSideWork) if (work.side === id) this.pendingSideWork.delete(request);
  }

  private observeSideWork(id: string, event: ClientEvent, replay = false): void {
    if (event.type === 'side_chat_permission' || event.type === 'ask_user_question') {
      const requests = this.sideInteractions.get(id) ?? new Set<number>();
      requests.add(event.request.request_id);
      this.sideInteractions.set(id, requests);
    } else if (event.type === 'permission_request_resolved' || event.type === 'ask_user_question_resolved') {
      const requests = this.sideInteractions.get(id);
      requests?.delete(event.request_id);
      if (!requests?.size) this.sideInteractions.delete(id);
    } else if (event.type === 'turn_started' || event.type === 'slash_command_result') {
      if (!replay) {
        for (const [request, work] of this.pendingSideWork) {
          if (work.side === id && (work.turn === undefined || event.turn_id === undefined || work.turn === event.turn_id)) {
            this.pendingSideWork.delete(request);
            break;
          }
        }
      }
      if (event.type === 'turn_started') this.runningSides.add(id);
    } else if (event.type === 'turn_ended' || event.type === 'session_ended') {
      this.runningSides.delete(id);
      this.compactingSides.delete(id);
      this.sideInteractions.delete(id);
    } else if (event.type === 'compaction_status' && event.phase === 'preparing') {
      this.compactingSides.add(id);
    } else if (event.type === 'compaction_completed'
        || (event.type === 'compaction_status' && ['complete', 'error', 'cancelled', 'skipped'].includes(event.phase))) {
      this.compactingSides.delete(id);
    }
  }
  private readonly pendingSideCreates = new Set<string>();

  private assertNoLiveSideChats(): void {
    if (this.liveSideChats.size > 0 || this.pendingSideCreates.size > 0) throw new Error('End all Side Chats before stopping or restarting this chat.');
  }

  restart(beforeRestart?: () => void | Promise<void>): Promise<void> {
    this.restartChain = this.restartChain.catch(() => undefined).then(async () => {
      if (this.disposed) throw new Error('session runtime is no longer open');
      // This runs after any earlier queued lifecycle work and immediately
      // before stopping the child. Callers can re-check ownership/work here
      // to close the queueing race between IPC validation and restart.
      this.assertNoLiveSideChats();
      await beforeRestart?.();
      this.assertNoLiveSideChats();
      if (this.audioOperations > 0) throw new Error('Stop audio before restarting this chat.');
      if (this.metadataOperations > 0) throw new Error('Wait for the session metadata operation before restarting this chat.');
      this.recoveryAttempts.length = 0;
      this.desiredRunning = true;
      this.cancelAutomaticRecovery();
      if (this.draftSessionMode !== undefined) this.draftModeRestorationRequired = true;
      this.setState({ status: 'restarting' });
      try {
        await this.stopBridge();
        await this.startInternal();
        await this.restoreDraftSessionModeIfNeeded();
      } catch (error) {
        if (this.state.status !== 'error') this.fail(error);
        throw error;
      }
    });
    return this.restartChain;
  }

  recordAssistantFeedback(feedback: ResponseReaction): void {
    if (this.disposed || this.disposing || this.telemetryRevoked || !this.opts.getTelemetryConfig?.().firebaseEnabled) return;
    this.telemetry?.recordAssistantFeedback(feedback);
  }

  async disableTelemetry(): Promise<void> {
    this.telemetryRevoked = true;
    this.telemetry?.disable();
    // Wait for any already-dispatched SDK export/retry before acknowledging
    // consent revocation. The guarded shutdown drops all unsent queue entries.
    const hostSettled = this.telemetry?.shutdown();
    if (this.disposing || this.disposed) {
      // Disposal owns the lifecycle fence. Revoke a connected child now.
      // When it is already disconnecting, wait for teardown instead.
      const childSettled = this.client?.disableTelemetry()
        ?? this.bridgeStop
        ?? (this.isStarting || this.child || this.adoptedProcessOwned ? this.disposePromise : undefined);
      await Promise.all([hostSettled, childSettled]);
      return;
    }
    // A process can already be exporting while discovery/hello is in flight.
    // Do not acknowledge revocation until that lifecycle applies it too.
    if (this.state.status !== 'connected') await this.waitForLifecycle();
    await Promise.all([hostSettled, this.client?.disableTelemetry()]);
  }

  stop(): Promise<void> {
    this.restartChain = this.restartChain.catch(() => undefined).then(async () => {
      if (this.disposed) return;
      this.assertNoLiveSideChats();
      if (this.hasActiveMetadata) throw new Error('Wait for the session metadata operation before stopping this chat.');
      this.desiredRunning = false;
      this.cancelAutomaticRecovery();
      this.clearSavedSides();
      await this.stopBridge();
      this.setState({ status: 'idle' });
    });
    return this.restartChain;
  }

  /** Security revocation cannot wait for the user to close Side Chats. */
  stopForComputerPolicyFailure(): Promise<void> {
    this.clearSavedSides();
    this.desiredRunning = false;
    this.cancelAutomaticRecovery();
    try { this.revokeComputerAccess(); }
    catch (error) { this.diagnostics.add('warn', 'host', sanitizeDiagnostic(error)); }
    this.metadataAdmissionBlocked = true;
    // Do not occupy the lifecycle queue while waiting: an unconfirmed write
    // may need that queue to reconnect to its original process and drain.
    const drained = this.hasActiveMetadata
      ? new Promise<void>(resolve => this.metadataDrainWaiters.add(resolve)) : Promise.resolve();
    return drained.then(() => {
      this.restartChain = this.restartChain.catch(() => undefined).then(async () => {
        if (this.disposed) return;
        try { await this.stopBridge(); }
        finally {
          this.setState({ status: 'error', message: 'Computer permissions became unavailable. Restart this chat to continue.' });
          this.metadataAdmissionBlocked = false;
        }
      });
      return this.restartChain;
    });
  }

  private async createTelemetry(config: ReturnType<typeof resolveDesktopTelemetry>) {
    if (!config.otlpEnabled && !(config.firebaseEnabled && this.opts.telemetryUploads)) return;
    if (!config.enabled || this.telemetryRevoked || telemetryPrivacyDisabled(process.env)) return;
    try {
      const { DesktopTelemetry } = await import('./telemetry.js');
      if (this.telemetryRevoked || this.opts.getTelemetryConfig?.().enabled === false) return;
      return new DesktopTelemetry(config, this.opts.appVersion, undefined, this.opts.telemetryUploads);
    } catch { return undefined; }
  }

  private async startInternal(publishConnected = true): Promise<void> {
    if (this.draftSessionMode !== undefined) this.draftModeRestorationRequired = true;
    this.telemetryRevoked = false;
    this.liveConnectionRecovered = false;
    this.configuredCustomProviderIds = [];
    this.credentialRoutingSettings = undefined;
    this.selectedModelReference = undefined;
    this.aiEndpoint = undefined;
    this.accountSnapshot = undefined;
    this.appliedAccount = undefined;
    this.pendingCredentialSettings?.reject(new Error('Provider settings loading was interrupted.'));
    this.pendingCredentialSettings = undefined;
    let generation = ++this.generation;
    const startedAt = Date.now();
    this.startupDiagnostic('bridge_start_started', { generation });
    let audioCapabilitiesReady: Promise<void> | undefined;
    let launchConfigStartedAt = Date.now();
    let preparedLaunch = this.ownedTranscriptPath && this.draftSessionMode === undefined
      ? this.opts.prepareLaunchConfig?.() : undefined;
    // Reattaching to a live sidecar needs no new launch settings.
    void preparedLaunch?.catch(() => {});
    const bridgeRoot = this.opts.bridgeRoot;
    if (bridgeRoot && this.projectPath) {
      const ref = { projectPath: this.projectPath, sessionId: this.sessionId };
      const discoveryStartedAt = Date.now();
      const discovery = discoverSessionBridge(bridgeRoot, ref, this.opts);
      audioCapabilitiesReady = this.prepareAudioCapabilities();
      const reusable = await discovery;
      if (this.disposed || generation !== this.generation) throw new Error('bridge launch superseded');
      this.startupDiagnostic('bridge_start_phase', {
        durationMs: Date.now() - discoveryStartedAt,
        generation,
        phase: 'reusable_bridge_discovery',
        reused: Boolean(reusable),
      });
      if (reusable) {
        if (this.durableDraftTitle && this.draftSessionMode !== undefined) {
          throw new Error('The new durable draft UUID is already owned.');
        }
        this.launchDir = reusable.launchDir;
        this.connectedBotLaunchKey = null;
        this.adoptedPid = reusable.pid;
        this.adoptedProcessOwned = reusable.ownedProcess;
        this.activeWorkspace = this.projectPath;
        const access = this.opts.accessState?.();
        this.activeWorkspaceTrusted = Boolean(
          access?.trusted
          && (!access.workspace || access.workspace === this.projectPath),
        );
        try {
          const lockfile = await readLockfileAsync(reusable.lockfilePath, { ownerOnly: true });
          validateBridgeLockfile(lockfile.body, reusable.pid, this.projectPath);
          await this.connectBridgeClient(lockfile.path, generation, false, publishConnected, lockfile, audioCapabilitiesReady);
          const telemetryConfig = this.opts.getTelemetryConfig?.() ?? resolveDesktopTelemetry({}, { telemetryEnabled: false });
          this.telemetry = await this.createTelemetry(telemetryConfig);
          if (!telemetryConfig.enabled || this.telemetryRevoked) {
            this.telemetryRevoked = true;
            this.telemetry?.disable();
          }
          // An adopted child may have been started with OTLP enabled.
          if (!telemetryConfig.otlpEnabled || this.telemetryRevoked) await this.client?.disableTelemetry();
          this.startupDiagnostic('bridge_start_completed', {
            adopted: true,
            durationMs: Date.now() - startedAt,
            generation,
          });
          this.diagnostics.add('info', 'host', diagnosticEvent('bridge_adopted', {
            pid: reusable.pid,
            sessionId: this.sessionId,
          }));
          return;
        } catch (error) {
          this.diagnostics.add('warn', 'host', `failed to adopt existing session runtime: ${sanitizeDiagnostic(error)}`);
          await this.stopBridge();
          if (!reusable.ownedProcess) throw error;
          generation = ++this.generation;
          preparedLaunch = undefined;
        }
      }
    }

    const launchConfigWaitStartedAt = Date.now();
    if (!preparedLaunch) launchConfigStartedAt = launchConfigWaitStartedAt;
    if (this.disposed || generation !== this.generation) throw new Error('bridge launch superseded');
    const [settings, pluginSecrets] = await Promise.all([
      preparedLaunch ?? this.opts.launchConfig(),
      this.opts.loadPluginSecrets?.(),
      this.telemetry?.shutdown(),
    ]);
    if (this.disposed || generation !== this.generation) throw new Error('bridge launch superseded');
    const config = typeof settings === 'function' ? settings() : settings;
    const launch = pluginSecrets === undefined ? config : { ...config, pluginSecrets };
    const telemetryConfig = launch.telemetry ?? resolveDesktopTelemetry({}, { telemetryEnabled: false });
    this.telemetry = telemetryPrivacyDisabled(launch.settingsEnvironment ?? {})
      ? undefined : await this.createTelemetry(telemetryConfig);
    this.startupDiagnostic('bridge_start_phase', {
      durationMs: Date.now() - launchConfigStartedAt,
      waitMs: Date.now() - launchConfigWaitStartedAt,
      generation,
      phase: 'launch_config',
    });
    if (this.disposed || generation !== this.generation) throw new Error('bridge launch superseded');
    this.setUsageStoreScope(launch.providerAccounts?.storeScope);
    // Boot-owned drafts may never emit session_started.
    this.usageBaseline = Boolean(this.ownedTranscriptPath || this.sessionHasHistory || this.ownedSessionResumeRequired);
    this.accountBindings = new Set(launch.providerAccounts?.accounts.map(a => a.executionBindingId) ?? []);
    // An engine receives only the access token; this host refreshes the session.
    if (this.disposed) throw new Error('SessionRuntime is disposed');
    this.selectedModelReference = launch.model;
    this.aiEndpoint = launch.apiBaseUrl;
    this.activeWorkspace = launch.workspace;
    if (launch.sessionId && launch.sessionId !== this.sessionId) {
      throw new Error('bridge launch session id does not match the runtime');
    }
    this.activeWorkspaceTrusted = launch.trusted;
    const bridgeDir = await this.createLaunchDirectory();
    if (this.disposed || generation !== this.generation) {
      await this.removeLaunchDirectory();
      throw new Error('bridge launch superseded');
    }

    this.setState({ status: 'spawning' });
    this.sandboxRefusal = undefined;
    let child: ChildProcess;
    try {
      child = this.spawnServer(launch, bridgeDir);
    } catch (error) {
      this.fail(error);
      await this.removeLaunchDirectory();
      throw error;
    }
    this.child = child;
    this.startupDiagnostic('bridge_start_phase', {
      generation,
      phase: 'spawn',
      pid: child.pid,
    });
    const pluginSecretValues = Object.values(launch.pluginSecrets ?? {}).flatMap((values) => Object.values(values));
    this.captureLogs(child, [
      ...Object.values(launch.providerAccountCredentials ?? {}).flatMap(record => record.kind.kind === 'api_key' ? [record.kind.key] : [record.kind.access_token]),
      ...pluginSecretValues,
    ].filter((value): value is string => Boolean(value)));

    let established = false;
    child.once('exit', (code, signal) => {
      this.managedChildExited(child, code, signal, established);
    });
    child.once('error', (error) => {
      if (this.child !== child) return;
      this.nativeMediaClient = undefined;
      this.invalidateNativeMediaBinding();
      void this.teardownAudioGeneration(this.generation);
      if (!this.disposed) this.fail(`failed to spawn bridge-server: ${error.message}`);
    });

    try {
      const lockfileStartedAt = Date.now();
      const waitingForLockfile = this.waitForLockfile(bridgeDir, launch, generation);
      audioCapabilitiesReady ??= this.prepareAudioCapabilities();
      const lockfile = await waitingForLockfile;
      this.startupDiagnostic('bridge_start_phase', {
        durationMs: Date.now() - lockfileStartedAt,
        generation,
        phase: 'wait_for_lockfile',
      });
      if (this.disposed) throw new Error('SessionRuntime is disposed');
      const connectStartedAt = Date.now();
      await this.connectBridgeClient(lockfile.path, generation, true, publishConnected, lockfile, audioCapabilitiesReady);
      if (this.freshOwnedSession) this.freshOwnedReplay = { client: this.requireClient(), generation };
      // Only a newly spawned, connected process has applied this configuration.
      // Joining an existing start or reconnecting its socket cannot advance it.
      this.connectedBotLaunchKey = launch.botLaunchKey ?? null;
      established = true;
      this.startupDiagnostic('bridge_start_completed', {
        connectDurationMs: Date.now() - connectStartedAt,
        durationMs: Date.now() - startedAt,
        generation,
        lockfileWaitMs: connectStartedAt - lockfileStartedAt,
      });
    } catch (error) {
      if (generation === this.generation) {
        this.fail(error);
        await this.stopBridge();
      }
      throw error;
    }
  }

  private async prepareAudioCapabilities(): Promise<void> {
    try {
      await this.opts.audioService?.initializeCapabilities();
    } catch (error) {
      if (!this.disposed) this.diagnostics.add('warn', 'bridge', `audio capability initialization failed: ${sanitizeDiagnostic(error)}`);
    }
  }

  private async connectBridgeClient(lockfilePath: string, generation: number, restorePermission = true, publishConnected = true, capturedLockfile?: Lockfile, audioCapabilitiesReady?: Promise<void>): Promise<void> {
    if (generation !== this.generation || this.disposed) throw new Error('bridge connection superseded');
    this.connectionLockfilePath = lockfilePath;
    this.setState({ status: 'connecting' });
    const startedAt = Date.now();
    this.startupDiagnostic('bridge_connect_started', { generation, restorePermission });
    // Keep the initial hello complete while the optional helper starts alongside bridge discovery or boot.
    await (audioCapabilitiesReady ?? this.prepareAudioCapabilities());
    if (generation !== this.generation || this.disposed) throw new Error('bridge connection superseded');
    const initialAudioCapabilities = this.opts.audioService?.getCapabilities();
    const initialMediaSessionModes = this.opts.audioService?.getMediaSessionModes?.() ?? [];
    const client = new BridgeClient({
      lockfilePath,
      clientName: 'lingxi-electron/0.1.0',
      ...(initialAudioCapabilities ? { audioCapabilities: initialAudioCapabilities } : {}),
      mediaSessionModes: initialMediaSessionModes,
    });
    this.cachedAudioSessionContext = undefined;
    this.verifiedRealtimeAudio = false;
    this.wireClient(client, generation);
    this.invalidateNativeMediaBinding();
    const assertCurrentConnection = (): void => {
      if (generation !== this.generation || client !== this.client || this.disposed) {
        this.closeDetachedClient(client);
        throw new Error('bridge connection superseded');
      }
    };
    const handshakeStartedAt = Date.now();
    const hello = await client.connect(capturedLockfile);
    assertCurrentConnection();
    if (this.disposing) return;
    // Decision discovery may consult the global account store. Keep it off
    // the critical path of the handshake and transcript replay.
    void this.decisionToolBridge?.refreshConfiguration();
    if (this.telemetryRevoked || this.opts.getTelemetryConfig?.().enabled === false) {
      this.telemetryRevoked = true;
      this.telemetry?.disable();
      await Promise.all([this.telemetry?.shutdown(), client.disableTelemetry()]);
      assertCurrentConnection();
    }
    this.verifiedRealtimeAudio = hello.capabilities.realtime_audio === true;
    this.startupDiagnostic('bridge_connect_phase', {
      durationMs: Date.now() - handshakeStartedAt,
      generation,
      phase: 'websocket_handshake',
    });
    try {
      const configuration = this.opts.getMediaAudioConfigurationJson?.();
      if (configuration !== undefined) await client.updateMediaAudioSettings(configuration);
    } catch (error) {
      this.diagnostics.add('warn', 'bridge', `saved media audio settings were not applied: ${sanitizeDiagnostic(error)}`);
    }
    assertCurrentConnection();
    this.requestAudioSessionContext(client, generation);
    client.sendCommand({ type: 'get_context_manifest' });
    const currentAudioCapabilities = this.opts.audioService?.getCapabilities();
    if (
      currentAudioCapabilities
      && JSON.stringify(currentAudioCapabilities) !== JSON.stringify(initialAudioCapabilities)
    ) {
      client.sendCommand({ type: 'update_audio_capabilities', capabilities: currentAudioCapabilities });
      this.lastAudioCapabilities = JSON.stringify(currentAudioCapabilities);
    }
    const currentMediaSessionModes = this.opts.audioService?.getMediaSessionModes?.();
    if (
      currentMediaSessionModes
      && JSON.stringify(currentMediaSessionModes) !== JSON.stringify(initialMediaSessionModes)
    ) {
      client.sendCommand({ type: 'update_media_session_modes', modes: currentMediaSessionModes });
      this.lastMediaSessionModes = JSON.stringify(currentMediaSessionModes);
    }
    this.lastRuntimeVersions = {
      serverName: hello.server_name,
      serverProtocol: hello.protocol_version,
      clientProtocol: hello.capabilities.client_protocol_version,
    };
    this.diagnostics.add(
      'info',
      'bridge',
      bridgeVersionDiagnostic(hello.server_name, hello.protocol_version, hello.capabilities.client_protocol_version),
    );
    if (restorePermission) {
      const permissionStartedAt = Date.now();
      if (this.remountControls) await this.restoreRemountControls();
      else await this.restorePermissionMode();
      assertCurrentConnection();
      this.startupDiagnostic('bridge_connect_phase', {
        durationMs: Date.now() - permissionStartedAt,
        generation,
        phase: 'restore_permission_mode',
      });
      const fastStartedAt = Date.now();
      if (!this.remountControls) await this.restoreFastMode();
      assertCurrentConnection();
      this.startupDiagnostic('bridge_connect_phase', {
        durationMs: Date.now() - fastStartedAt,
        generation,
        phase: 'restore_fast_mode',
      });
    }
    assertCurrentConnection();
    assertCurrentConnection();
    if ((publishConnected || !this.sideChatRecovery.size) && (this.liveSideChats.size > 0 || this.pendingSideCreates.size > 0)) this.requireClient().sendCommand({ type: 'side_chat_list' });
    if (publishConnected) this.setState({ status: 'connected' });
    this.startupDiagnostic('bridge_connect_completed', {
      durationMs: Date.now() - startedAt,
      generation,
    });
  }

  private async createLaunchDirectory(): Promise<string> {
    const root = this.opts.bridgeRoot ?? join(tmpdir(), 'lingxi-electron-bridge');
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const directory = await mkdtemp(join(root, bridgeLaunchPrefix));
    await chmod(directory, 0o700);
    this.launchDir = directory;
    return directory;
  }

  private spawnServer(launch: BridgeLaunchConfig, bridgeDir: string): ChildProcess {
    const bin = resolveServerBin(this.opts);
    const args = buildBridgeArguments({
      appVersion: this.opts.appVersion,
      workspace: launch.workspace,
      sessionId: this.sessionId,
      bridgeDir,
      sessionTranscriptPath: this.ownedTranscriptPath,
      restoreDraft: this.draftSessionMode !== undefined,
      durableDraftTitle: this.draftSessionMode !== undefined ? this.durableDraftTitle : undefined,
      initialConversationMode: this.draftSessionMode,
      expectedConversationMode: this.draftSessionMode === undefined ? this.sessionMode : undefined,
      additionalDirectories: launch.additionalDirectories,
      promptDirectories: launch.promptDirectories,
      initialProjectRoot: launch.initialProjectRoot,
      configHome: launch.configHome,
      globalConfigPath: launch.globalConfigPath,
      userSettingsOnly: launch.userSettingsOnly,
      model: launch.model,
      hasCredentialStdin: true,
      trusted: launch.trusted,
      allowInsights: launch.allowInsights,
      allowTeamOnboarding: launch.allowTeamOnboarding,
      scheduledController: launch.scheduledController,
      remoteControlEnabled: launch.remoteControlEnabled,
      permissionTimeoutSecs: launch.permissionTimeoutSecs,
      packagedCredentialBoundary: Boolean(this.opts.isPackaged),
    });

    const telemetry = launch.telemetry ?? resolveDesktopTelemetry({}, { telemetryEnabled: false });
    const environment = protectBridgeTelemetryEnvironment(
      { ...buildBridgeEnvironment(process.env, launch.apiBaseUrl), ...launch.settingsEnvironment },
      process.env, this.telemetryRevoked ? { ...telemetry, enabled: false } : telemetry,
    );
    environment.LINGXI_DESKTOP_LAZY_DIFFS = '1';
    // Remote media ICE policy is a device-level Remote Control setting. Keep
    // it sourced from Electron's validated process configuration and prevent
    // project settings from replacing the product-owned resolver input.
    if (process.env.LINGXI_REMOTE_STUN !== undefined) {
      environment.LINGXI_REMOTE_STUN = process.env.LINGXI_REMOTE_STUN;
    } else {
      delete environment.LINGXI_REMOTE_STUN;
    }
    delete environment.LINGXI_GSTREAMER_PLUGIN_DIR;
    if (this.opts.isPackaged) {
      const resourcesPath = this.opts.resourcesPath ?? process.resourcesPath;
      if (process.platform === 'darwin') {
        environment.LINGXI_GSTREAMER_PLUGIN_DIR = resolve(
          resourcesPath,
          '..', 'Frameworks', 'GStreamerPlugins',
        );
      } else if (process.platform === 'win32') {
        const runtimeBin = resolve(resourcesPath, 'gstreamer', 'bin');
        environment.LINGXI_GSTREAMER_PLUGIN_DIR = resolve(
          resourcesPath,
          'gstreamer', 'lib', 'gstreamer-1.0',
        );
        environment.PATH = [runtimeBin, ...(environment.PATH ?? '').split(delimiter).filter(Boolean)]
          .filter((entry, index, entries) => entries.indexOf(entry) === index)
          .join(delimiter);
      } else if (process.platform === 'linux') {
        const runtimeLib = resolve(resourcesPath, 'gstreamer', 'lib');
        environment.LINGXI_GSTREAMER_PLUGIN_DIR = resolve(
          runtimeLib,
          'gstreamer-1.0',
        );
        environment.LD_LIBRARY_PATH = [runtimeLib, ...(environment.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean)]
          .filter((entry, index, entries) => entries.indexOf(entry) === index)
          .join(delimiter);
      }
    }
    // These paths belong to Desktop main, never a workspace or a remembered
    // environment snapshot. Absence must also clear inherited integration flags.
    delete environment.LINGXI_PERSONAL_DATASET_CREATE;
    if (launch.botSkillProfile && this.opts.dataHost) environment.LINGXI_PERSONAL_DATASET_CREATE = '1';
    delete environment.LINGXI_BOT_LAUNCH_BASE;
    if (launch.botLaunchBase) environment.LINGXI_BOT_LAUNCH_BASE = launch.botLaunchBase;
    delete environment.LINGXI_DESKTOP_COMPUTER_POLICY;
    delete environment.LINGXI_DESKTOP_BROWSER_DESCRIPTOR;
    if (launch.computerUseEnvironment) {
      environment.LINGXI_DESKTOP_COMPUTER_POLICY = launch.computerUseEnvironment.LINGXI_DESKTOP_COMPUTER_POLICY;
      environment.LINGXI_DESKTOP_BROWSER_DESCRIPTOR = launch.computerUseEnvironment.LINGXI_DESKTOP_BROWSER_DESCRIPTOR;
    }
    // The packaged Electron executable has Node mode, so Mod workers do not
    // depend on a separate system Node installation.
    environment.LINGXI_MOD_NODE_EXECUTABLE = process.execPath;
    // Mod UI source is compiled by Bun on the host side. Packaged builds use
    // the app-owned sidecar; development may pin an explicit Bun binary, and
    // otherwise leaves this unset so the engine resolves `bun` from PATH.
    const bunExecutable = resolveModBunExecutable({
      isPackaged: this.opts.isPackaged === true,
      resourcesPath: this.opts.resourcesPath ?? process.resourcesPath,
      configuredPath: process.env.LINGXI_MOD_BUN_EXECUTABLE,
    });
    if (bunExecutable) {
      environment.LINGXI_MOD_BUN_EXECUTABLE = bunExecutable;
    }
    const transport = launch.computerUseEnvironment && launch.openBrowserTransport?.();
    if (transport) environment.LINGXI_DESKTOP_BROWSER_DESCRIPTOR = transport.path;
    let child;
    try {
      child = spawn(bin, args, {
        cwd: launch.workspace,
        env: environment,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      transport?.dispose();
      throw error;
    }
    if (transport) child.once('close', transport.dispose);
    child.stdin?.end(buildCredentialEnvelope({
        ...launch,
        botAccountSkills: launch.botSkillProfile ? this.opts.accountSkills?.(this.projectPath, this.sessionId) : undefined,
      }));
    return child;
  }

  private captureLogs(child: ChildProcess, secrets: readonly string[] = []): void {
    const generation = this.generation;
    const record = (line: string, fallbackLevel: 'info' | 'error'): void => {
      const text = line.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').trim();
      if (!text) return;
      const refused = ENGINE_SANDBOX_REFUSAL.test(text);
      if (generation === this.generation && refused && !this.sandboxRefusal) this.sandboxRefusal = sanitizeDiagnostic(text, secrets);
      const level = refused || /\bERROR\b/.test(text) ? 'error' : /\bWARN\b/.test(text) ? 'warn' : fallbackLevel;
      this.diagnostics.addEvent(level, 'bridge', 'engine_log', {
        sessionId: this.opts.sessionId,
        projectPath: this.opts.projectPath,
        generation,
        message: text,
      }, secrets);
    };
    const attach = (stream: NodeJS.ReadableStream | null, level: 'info' | 'error'): void => {
      if (!stream) return;
      stream.setEncoding('utf8');
      let buffered = '';
      let discardContinuation = false;
      const flush = (): void => {
        record(buffered, level);
        buffered = '';
      };
      stream.on('data', (chunk: string) => {
        if (discardContinuation) {
          const newline = chunk.indexOf('\n');
          if (newline < 0) return;
          chunk = chunk.slice(newline + 1);
          discardContinuation = false;
        }
        buffered += chunk;
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          record(line, level);
        }
        if (buffered.length > 8_000) {
          // Do not emit the tail of a split credential as a fresh, unlabelled log entry.
          flush();
          discardContinuation = true;
        }
      });
      stream.on('end', flush);
    };
    attach(child.stdout, 'info');
    attach(child.stderr, 'error');
  }

  private waitForLockfile(dir: string, launch: BridgeLaunchConfig, generation: number): Promise<Lockfile> {
    const timeoutMs = this.opts.lockfileTimeoutMs ?? 15_000;
    const child = this.child;
    const invalidLaunch = (): Error | undefined => {
      if (this.disposed || generation !== this.generation) return new Error('bridge launch superseded');
      // An engine that would not start without a sandbox said so on its way out: that, and not a bare exit, is why it did not publish.
      if (!child || child !== this.child) return new Error(this.sandboxRefusal ?? 'bridge-server exited before publishing a lockfile');
      return undefined;
    };
    return new Promise<Lockfile>((resolve, reject) => {
      let watcher: FSWatcher | undefined;
      let poll: NodeJS.Timeout | undefined;
      let timeout: NodeJS.Timeout | undefined;
      let settled = false;
      let scanning = false;
      let changed = false;
      const finish = (result: Lockfile | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(poll);
        clearTimeout(timeout);
        watcher?.close();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const scan = async (): Promise<Lockfile | undefined> => {
        for (const name of (await lockfiles(dir)).sort((left, right) => left.localeCompare(right))) {
          if (settled) return undefined;
          const path = join(dir, name);
          try {
            const lockfile = await readLockfileAsync(path, { ownerOnly: true });
            validateBridgeLockfile(lockfile.body, child!.pid!, launch.workspace);
            return lockfile;
          } catch (error) {
            if (settled) return undefined;
            const failure = error instanceof Error ? error : new Error(String(error));
            if (!ignorableLockfileError(failure)) throw failure;
            this.diagnostics.add('warn', 'host', diagnosticEvent('lockfile_ignored', { file: path, reason: failure.message }));
          }
        }
        return undefined;
      };
      const tick = (): void => {
        if (settled) return;
        const invalid = invalidLaunch();
        if (invalid) return finish(invalid);
        // A watch event during a read requests one more scan. Polling and
        // watch bursts share the same in-flight read for this launch.
        if (scanning) { changed = true; return; }
        clearTimeout(poll);
        scanning = true;
        changed = false;
        void scan().then(lockfile => {
          scanning = false;
          if (settled) return;
          const stale = invalidLaunch();
          if (stale) return finish(stale);
          if (lockfile) return finish(lockfile);
          if (changed) tick();
          else poll = setTimeout(tick, 50);
        }, error => finish(error instanceof Error ? error : new Error(String(error))));
      };
      // Watch before scanning so creation cannot land between the two. Polling still
      // covers missing notifications, incomplete writes and unsupported watchers.
      try {
        watcher = watch(dir, { persistent: false }, (_event, name) => {
          if (name === null || name.endsWith('.lock')) tick();
        });
        watcher.on('error', () => {
          watcher?.close();
          watcher = undefined;
        });
      } catch { /* The bounded polling fallback handles unavailable file watching. */ }
      timeout = setTimeout(() => finish(invalidLaunch() ?? new Error('timed out waiting for bridge lockfile')), timeoutMs);
      tick();
    });
  }

  private wireClient(client: BridgeClient, generation: number): void {
    let connectedBeforeError = false;
    if (generation === this.generation && !this.disposed) {
      this.sessionFullAccess = false;
      if (this.activeRealtime && (this.activeRealtime.client !== client || this.activeRealtime.generation !== generation)) {
        this.finishRealtime(true);
      }
      this.client = client;
      this.decisionToolBridge?.dispose();
      this.decisionToolBridge = this.opts.decisionService ? new DecisionToolBridge(this.opts.decisionService, command => {
        if (generation !== this.generation || client !== this.client || this.disposed) throw new Error('Decision connection ended');
        client.sendCommand(command);
      }) : undefined;
      this.dataToolBridge?.dispose();
      this.dataToolBridge = this.opts.dataHost ? new DataToolBridge(this.opts.dataHost, command => {
        if (generation !== this.generation || client !== this.client || this.disposed) throw new Error('Data connection ended');
        client.sendCommand(command);
      }, this) : undefined;
      this.nativeMediaClient = client;
    }
    // Restored usage is explicitly marked by the engine and may be separated
    // from SessionResumed by other connection events. Live deltas still need a turn.
    // The router emits at most one account cost snapshot between the accepted
    // session base and its status. Live cost frames still need a turn owner.
    let awaitingResumeCost = false;
    let deferred: { owner: PendingSessionResume; events: ClientEvent[] } | undefined;
    const onEvent = (event: ClientEvent) => {
      if (generation !== this.generation || client !== this.client || this.disposed) return;
      if (event.type === 'decision_request' || event.type === 'decision_cancel') {
        this.decisionToolBridge?.handle(event);
        return;
      }
      if (event.type === 'data_request' || event.type === 'data_cancel') {
        this.dataToolBridge?.handle(event);
        return;
      }
      const pending = this.currentResumeOwner();
      if (deferred?.owner !== pending) deferred = undefined;
      // The selected response carries the native display cursor. Hold the
      // activation bundle together, including the controls that follow it.
      if (this.opts.envelopeEvents && pending && !pending.responseReceived
        && (event.type === 'session_resumed' || deferred)) {
        if (!deferred) {
          const events: ClientEvent[] = [];
          deferred = { owner: pending, events };
          pending.replayAfterResponse = () => {
            deferred = undefined;
            for (const queued of events) onEvent(queued);
          };
        }
        if (deferred.events.length === 128) {
          deferred = undefined;
          this.rejectPendingSessionResume(new Error('selected resume produced too many pending activation events'), pending);
        } else {
          deferred.events.push(event);
        }
        return;
      }
      // Attachment binding metadata is host-private and is not a renderer event.
      if (event.type === 'audio_session_context') {
        this.installAudioSessionContext(client, generation, event);
        return;
      }
      // A Bot settings probe must never replace the general Settings skill catalog.
      if (event.type === 'skill_catalog' && event.catalog_json.startsWith('{"botSkills":')) {
        const pending = this.pendingBotSkills;
        if (pending?.generation === generation) {
          try {
            const { requestId, reloadFailed } = JSON.parse(event.catalog_json);
            if (requestId === pending.id) pending.finish(reloadFailed ? undefined : event.catalog_json);
          } catch { pending.finish(); }
        }
        return;
      }
      if (event.type === 'session_started' || event.type === 'session_resumed' || event.type === 'session_ended') this.confirmedTranscript = undefined;
      if (event.type === 'session_started' || event.type === 'session_resumed' || event.type === 'session_ended' || event.type === 'model_changed') this.usageRoute = undefined;
      if (event.type === 'provider_account_routing') {
        try {
          const parsed = parseProviderAccountRouting(JSON.parse(event.event_json));
          const { model, selectedAccountId, identityGeneration } = parsed;
          this.usageRoute = { generation, sessionId: this.sessionId, selection: { model, selectedAccountId, identityGeneration } };
          this.opts.onProviderAccountRouting?.(parsed);
        }
        catch { this.diagnostics.add('warn', 'host', 'Invalid account routing event was ignored.'); }
        return;
      }
      if (event.type === 'provider_account_refresh_requested') {
        const accountId = /^[a-f0-9-]{36}$/.test(event.account_id) ? event.account_id : 'invalid';
        const identityGeneration = Number.isSafeInteger(event.identity_generation) ? event.identity_generation : 0;
        const rejectedRevision = Number.isSafeInteger(event.credential_revision) ? event.credential_revision : 0;
        void (async () => {
          try {
            if (!this.opts.renewProviderAccount) throw new Error('Authority unavailable');
            await this.opts.renewProviderAccount(event.account_id, event.identity_generation, event.credential_revision);
          } catch (error) {
            this.diagnostics.add('warn', 'host', diagnosticEvent('provider_account_refresh_failed', {
              accountId, identityGeneration, rejectedRevision, stage: 'renew', reason: providerAccountRenewFailureCode(error),
            }));
            return;
          }
          try { await this.refreshProviderAccounts(true); }
          catch {
            this.diagnostics.add('warn', 'host', diagnosticEvent('provider_account_refresh_failed', {
              accountId, identityGeneration, rejectedRevision, stage: 'inject', reason: 'injection_failed',
            }));
          }
        })();
        return;
      }
      if (event.type === 'commands_changed') {
        if (this.pendingBotSkills?.generation === generation) void this.readBotSkills();
        this.opts.onSkillCatalogChanged?.();
        this.refreshSideChatCommands();
      }
      // A checkpoint or snapshot can arrive after account change but before
      // the engine acknowledges closing the previous owner's children.
      if (event.type.startsWith('side_chat_')) {
        this.releasePreviousSideOwner(client);
        // Runtime sends the first checkpoint before side_chat_created. Its
        // creation IDs are the only owner information available at this point.
        if (event.type === 'side_chat_checkpoint' && this.releasedCreates.size && !this.liveSideChats.has(event.side_id)) {
          try {
            const ids: unknown = JSON.parse(event.checkpoint_json).creation_ids;
            if (!Array.isArray(ids)) return;
            if (ids.some(id => this.releasedCreates.has(id))) {
              this.releasedSideIds.add(event.side_id);
              return;
            }
          } catch { return; }
        }
        if (event.type === 'side_chat_created' && this.releasedCreates.delete(event.request_id)) {
          this.releasedSideIds.add(event.side_id);
          client.sendCommand({ type: 'side_chat_end', side_id: event.side_id });
          return;
        }
        if (event.type === 'side_chat_error' && event.request_id && this.releasedCreates.delete(event.request_id)) return;
        if ('side_id' in event && event.side_id && this.releasedSideIds.has(event.side_id)) return;
        if (event.type === 'side_chat_snapshot' || event.type === 'side_chat_ended')
          this.failedSideRestores.delete(event.side_id);
        if (event.type === 'side_chat_list' && this.releasedSideIds.size) {
          event = { ...event, side_ids: event.side_ids.filter(id => !this.releasedSideIds.has(id)) };
        }
      }
      if (this.sideChatRecovery.observe(event)) return;
      this.telemetry?.onEvent(event);
      if (event.type === 'side_chat_created') { this.pendingSideCreates.delete(event.request_id); this.liveSideChats.add(event.side_id); }
      if (event.type === 'side_chat_error' && event.request_id) this.pendingSideCreates.delete(event.request_id);
      if (event.type === 'side_chat_list') { this.pendingSideCreates.clear(); this.liveSideChats.clear(); for (const id of event.side_ids) this.liveSideChats.add(id); }
      if (event.type === 'side_chat_error' && event.request_id) this.pendingSideWork.delete(event.request_id);
      if (event.type === 'side_chat_permission') this.observeSideWork(event.side_id, event);
      if (event.type === 'side_chat_snapshot') {
        this.liveSideChats.add(event.side_id);
        try {
          const events = event.events_json.map(json => JSON.parse(json) as ClientEvent);
          this.runningSides.delete(event.side_id);
          this.compactingSides.delete(event.side_id);
          this.sideInteractions.delete(event.side_id);
          for (const inner of events) this.observeSideWork(event.side_id, inner, true);
        } catch { /* Retain the last known activity for a malformed snapshot. */ }
      }
      if (event.type === 'side_chat_event' && this.liveSideChats.has(event.side_id)) {
        // Only the child runtime can advertise additional commands. Never use the parent's catalog.
        try {
          const inner = JSON.parse(event.event_json) as ClientEvent;
          this.observeSideWork(event.side_id, inner);
          if (inner.type === 'slash_command_catalog' || inner.type === 'commands_changed') {
            this.sideCommands.set(event.side_id, new Set(inner.commands.flatMap(entry => [entry.name, ...(entry.aliases ?? [])])));
          }
        } catch { /* Ignore malformed child events. */ }
      }
      if (event.type === 'side_chat_list') {
        for (const id of this.sideCommands.keys()) if (!this.liveSideChats.has(id)) this.sideCommands.delete(id);
        for (const id of [...this.runningSides, ...this.compactingSides, ...this.sideInteractions.keys(), ...Array.from(this.pendingSideWork.values(), work => work.side)]) {
          if (!this.liveSideChats.has(id)) this.clearSideWork(id);
        }
      }
      if (event.type === 'side_chat_list' && this.recoveringSideList) {
        this.recoveringSideList();
        return;
      }
      if (event.type === 'side_chat_ended') {
        this.liveSideChats.delete(event.side_id);
        this.clearSideWork(event.side_id);
        this.sideCommands.delete(event.side_id);
      }
      if (event.type.startsWith('side_chat_')) {
        this.broadcastClientEvent(event);
        this.notifyActivityChanged();
        return;
      }
      if (event.type === 'ui_control_result') {
        this.pendingModUiRequests.resolve(this.sessionId, event.request_id, event);
        return;
      }
      if (event.type === 'ui_client_frame') {
        try {
          const { runtimeId, frame } = parseUiFrameEvent(this.sessionId, event.runtime_id, event.frame_json);
          this.broadcastModUiEvent(CH_MOD_UI_FRAME, { runtimeId, frame });
        } catch {
          this.diagnostics.add('warn', 'bridge', 'dropped invalid Mod UI frame');
        }
        return;
      }
      if (event.type === 'ui_invalidate') {
        try {
          const invalidation = parseUiInvalidateEvent(
            this.sessionId, event.session_id, event.uuid, event.instances_json,
          );
          this.broadcastModUiEvent(CH_MOD_UI_INVALIDATE, {
            uuid: invalidation.uuid,
            ...(invalidation.instances === undefined ? {} : { instances: invalidation.instances }),
          });
        } catch {
          this.diagnostics.add('warn', 'bridge', 'dropped invalid Mod UI invalidation');
        }
        return;
      }
      if (event.type === 'realtime_audio_event') {
        if (event.session_id === this.sessionId) for (const callback of this.realtimeAudioSubscribers) callback(event.event_json);
        return;
      }
      if (event.type === 'model_changed') {
        this.latestModelAck = { client, generation, model: event.model, source: event.model_source };
        this.requestAudioSessionContext(client, generation);
      }
      if (event.type === 'audio_request') {
        void this.dispatchAudioRequest(client, generation, event.request);
        return;
      }
      if (event.type === 'audio_cancel') {
        const identityKey = audioIdentityKey(event.identity);
        const waiting = this.waitingAttachedAudio.get(`${generation}:${identityKey}`);
        const tracked = this.audioRequestsByGeneration.get(generation)?.get(identityKey)
          ?? this.audioStartsByGeneration.get(generation)?.get(identityKey)
          ?? this.audioUnconfirmedByGeneration.get(generation)?.get(identityKey);
        if (!tracked) return;
        if (waiting) {
          waiting.cancelled = true;
          if (waiting.token) waiting.proved = this.opts.audioService?.cancelReservedAudioAdmission?.(event.identity, waiting.token) === true;
          waiting.wake();
        }
        if (!this.opts.audioService) return;
        const proofs = this.audioCancelProofsByGeneration.get(generation) ?? new Map();
        if (proofs.size >= MAX_TRACKED_AUDIO_REQUESTS_PER_RUNTIME && !proofs.has(identityKey)) {
          // The cancellation is still attempted, but no untracked proof may
          // be emitted for a result whose ordering cannot be coordinated.
          if (!waiting) void this.cancelTrackedAudioRequest(tracked)?.catch(() => undefined);
          return;
        }
        this.audioCancelProofsByGeneration.set(generation, proofs);
        const proof = proofs.get(identityKey) ?? { responseSent: !this.audioRequestsByGeneration.get(generation)?.has(identityKey), proved: false, delivered: false };
        proofs.set(identityKey, proof);
        const cancellation = waiting ? Promise.resolve(waiting.proved ? 'verified' as const : undefined)
          : this.cancelTrackedAudioRequest(tracked) ?? Promise.resolve(undefined);
        void cancellation.then((receipt) => {
          if (proofs.get(identityKey) !== proof) return;
          if (receipt !== 'verified') { proofs.delete(identityKey); return; }
          proof.proved = true;
          if (proof.responseSent) this.deliverAudioCleanupProof(client, generation, event.identity, proof);
        }).catch((error) => {
          if (proofs.get(identityKey) === proof) proofs.delete(identityKey);
          this.diagnostics.add('warn', 'bridge', `native audio cancellation failed: ${sanitizeDiagnostic(error)}`);
        });
        return;
      }
      if (event.type === 'session_resumed') this.usageBaseline = true;
      if (event.type === 'session_started') this.usageBaseline = false;
      if (this.usageStoreScope && (event.type === 'turn_ended' || event.type === 'cost_update')) {
        const cost = event.type === 'turn_ended' ? event.cost : event;
        this.opts.onDailyUsage?.(this.usageStoreScope, this.sessionId, cost.by_account ?? [], this.usageBaseline);
        this.usageBaseline = false;
      }
      const resumedUsage = event.type === 'usage_update' && event.is_snapshot === true;
      this.gitActivity.accept(event);
      if (event.type === 'cron_run_bound') {
        const pending = this.pendingRunBindings.get(event.run_id);
        if (pending) {
          clearTimeout(pending.timer); this.pendingRunBindings.delete(event.run_id);
          if (event.error) pending.reject(new Error(event.error)); else pending.resolve();
        }
        return;
      }
      if (event.type === 'provider_model_catalog') this.latestOfficialProviderCatalog = event.providers.filter((entry) => entry.definition);
      if (event.type === 'model_list') for (const waiter of this.modelCatalogWaiters) waiter(event);
      if (event.type === 'scheduled_run_finished') {
        const pending = this.pendingScheduledTurns.get(event.run_id);
        if (pending) {
          this.pendingScheduledTurns.delete(event.run_id);
          if (!event.error?.startsWith('busy:')) this.activeTurn = false;
          if (event.error) pending.reject(new Error(event.error));
          else pending.resolve(event.summary ?? '');
          this.notifyActivityChanged();
        }
        return;
      }
      if (event.type === 'cron_run_requested') {
        this.activeCronExecutions++;
        this.notifyActivityChanged();
        void (async () => {
          let response: Extract<ClientCommand, { type: 'cron_run_completed' }>;
          let runIdentity: ReturnType<typeof scheduledRunIdentity> | undefined;
          try {
            runIdentity = scheduledRunIdentity(event.run_id, event.task);
            if (!this.opts.onCronRunRequested) throw new Error('Scheduled execution is unavailable');
            const result = await this.opts.onCronRunRequested(this, event);
            response = { type: 'cron_run_completed', run_id: event.run_id, session_id: result.sessionId, summary: result.summary };
          } catch (error) {
            response = { type: 'cron_run_completed', run_id: event.run_id, error: error instanceof Error ? error.message : String(error) };
          }
          if (generation !== this.generation || client !== this.client) return;
          try {
            client.sendCommand(response);
            if (!runIdentity) return;
            // Keep the controller leased until the scheduler has committed the
            // result, including when the user paused the schedule mid-run.
            const deadline = Date.now() + 15_000;
            while (generation === this.generation && Date.now() < deadline) {
              const jobs = await this.manageCron({ action: 'history', id: event.task.id });
              const run = jobs.find((job) => job.id === event.task.id)?.automation?.runs?.find((item) => item.id === runIdentity.occurrenceId);
              if (!run || run.status !== 'running'
                || run.claimGeneration !== runIdentity.claimGeneration) break;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          } catch { this.diagnostics.add('warn', 'bridge', 'Scheduled result connection closed before acknowledgement.'); }
        })().finally(() => { this.activeCronExecutions--; this.notifyActivityChanged(); });
        return;
      }
      const resumeOwner = this.currentResumeOwner();
      const sessionQuestion = event.type === 'ask_user_question' && event.request.sessionOwned === true && !this.sessionEnded;
      const resumedCost = awaitingResumeCost && event.type === 'cost_update' && event.by_account.length > 0;
      if (event.type === 'cost_update' || event.type === 'status_snapshot' || event.type === 'turn_started'
        || event.type === 'session_started' || event.type === 'session_ended' || event.type === 'turn_ended') {
        awaitingResumeCost = false;
      }
      if (isTurnOwnedEvent(event) && !resumedCost && !sessionQuestion && !this.activeTurn && this.pendingSlashCommands.size === 0 && !resumeOwner && !resumedUsage) {
        this.diagnostics.add('warn', 'bridge', `dropped unowned turn event: ${event.type}`);
        return;
      }
      if (event.type === 'turn_ended') this.lastKnownCost = event.cost;
      else if (event.type === 'cost_update') {
        const { type: _type, ...cost } = event;
        this.lastKnownCost = cost;
      }
      if (resumeOwner) {
        if (event.type === 'tool_use_started') resumeOwner.activeTools.add(event.id);
        else if (event.type === 'tool_use_result') resumeOwner.activeTools.delete(event.id);
        if (event.type === 'tool_use_started' || event.type === 'tool_heartbeat' || event.type === 'tool_use_result') resumeOwner.timer.refresh();
      }
      if (event.type === 'cron_result') {
        const pending = this.pendingCron.get(event.request_id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCron.delete(event.request_id);
          if (event.error) pending.reject(new Error(event.error));
          else {
            // Successful creation also persists an empty transcript anchor in the engine.
            // The owning chat must no longer be reused as an unsent draft.
            if (pending.creating && !this.sessionIdentityCommitted && this.opts.onFirstPromptSent?.() !== false) {
              this.sessionIdentityCommitted = true;
              this.draftSessionMode = undefined;
            }
            pending.resolve(event.jobs);
          }
          this.notifyActivityChanged();
        }
      }
      if (event.type === 'settings_snapshot') {
        this.configuredCustomProviderIds = [];
        try {
          const effective: unknown = JSON.parse(event.effective_json);
          this.credentialRoutingSettings = effective;
          this.pendingCredentialSettings?.resolve();
          const providers = effective && typeof effective === 'object' && !Array.isArray(effective)
            ? (effective as Record<string, unknown>).providers : undefined;
          if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
            this.configuredCustomProviderIds = Object.entries(providers).filter(([id, profile]) =>
              /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)
              && profile !== null && typeof profile === 'object' && !Array.isArray(profile),
            ).map(([id]) => id);
          }
        } catch {
          this.credentialRoutingSettings = undefined;
          this.pendingCredentialSettings?.reject(new Error('Invalid provider settings snapshot.'));
          // An invalid snapshot must not keep stale credential authorization.
        }
        for (const providerId of this.configuredCredentialIds) {
          for (const resolve of this.customProviderWaiters.get(providerId) ?? []) resolve();
        }
      }
      if (event.type === 'context_manifest') {
        const pending = this.pendingDraftModeSnapshot;
        if (pending?.generation === generation) {
          try {
            const manifest: unknown = JSON.parse(event.manifest_json);
            const session = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
              ? (manifest as Record<string, unknown>)['session'] : undefined;
            if (!session || typeof session !== 'object' || Array.isArray(session)
              || (session as Record<string, unknown>)['session_id'] !== this.sessionId
              || (session as Record<string, unknown>)['mode'] !== this.draftSessionMode) {
              throw new Error('The restored draft conversation mode does not match its owner.');
            }
            pending.complete();
          } catch (error) {
            pending.fail(error instanceof Error ? error : new Error(String(error)));
          }
        }
        return;
      }
      if (event.type === 'session_resumed') {
        if (event.session_id !== this.sessionId) {
          this.rejectPendingSessionResume(new Error('engine resumed a different session id'));
          this.fail('engine resumed a different session id');
          return;
        }
        if (this.sessionMode !== undefined && event.mode !== this.sessionMode) {
          this.rejectPendingSessionResume(new Error('engine resumed a session in a different mode'));
          this.fail('engine resumed a session in a different mode');
          return;
        }
        awaitingResumeCost = true;
        this.sessionEnded = false;
        this.sessionMode = event.mode;
        this.requestAudioSessionContext(client, generation);
        this.sessionHasHistory = true;
        this.sessionIdentityCommitted = true;
        if (this.pendingSessionResume) {
          this.pendingSessionResume.sessionResumed = true;
          this.completePendingSessionResumeIfReady();
        }
      }
      if (event.type === 'session_started') {
        if (event.session_id !== this.sessionId) {
          this.pendingDraftModeSnapshot?.fail(new Error('engine started a different session id'));
          this.fail('engine started a different session id');
          return;
        }
        if (this.sessionMode !== undefined && event.mode !== this.sessionMode) {
          this.pendingDraftModeSnapshot?.fail(new Error('engine started a session in a different mode'));
          this.fail('engine started a session in a different mode');
          return;
        }
        this.sessionEnded = false;
        this.sessionMode = event.mode;
        this.requestAudioSessionContext(client, generation);
      }
      if (event.type === 'conversation_controls_changed' && this.pendingPlanSwitch
        && (event.controls.plan_active ?? false) === this.pendingPlanSwitch.enabled) {
        this.pendingPlanSwitch.finish();
      }
      if (event.type === 'error' && event.message.startsWith('set_plan_mode failed:')) {
        this.pendingPlanSwitch?.finish(new Error(sanitizeDiagnostic(event.message)));
      }
      const effectiveMode = event.type === 'conversation_controls_changed' ? event.controls.permission?.effective
        : event.type === 'permission_mode_changed' ? event.mode : undefined;
      if (isPermissionModeId(effectiveMode)) this.sessionFullAccess = effectiveMode === 'bypassPermissions';
      if (event.type === 'permission_mode_changed' && event.mode === this.pendingPermissionSwitch?.mode) {
        this.pendingPermissionSwitch.complete();
      }
      if (event.type === 'fast_mode_changed' && event.enabled === this.pendingFastModeSwitch?.enabled) {
        this.pendingFastModeSwitch.complete();
      }
      if (event.type === 'error' && event.message.startsWith('set_permission_mode failed:')) {
        this.pendingPermissionSwitch?.fail(new Error(sanitizeDiagnostic(event.message)));
      }
      if (event.type === 'error' && event.message.startsWith('set_fast_mode failed:')) {
        this.pendingFastModeSwitch?.fail(new Error(sanitizeDiagnostic(event.message)));
      }
      if (event.type === 'compaction_status' && event.phase === 'preparing') {
        this.setCompactionActive(true);
      } else if (event.type === 'compaction_completed'
        || event.type === 'compaction_status' && ['complete', 'error', 'cancelled', 'skipped'].includes(event.phase)
        || event.type === 'error' && /^(?:force_compact failed:|cannot compact the session while a turn is in flight)/i.test(event.message)
        || event.type === 'turn_ended' || event.type === 'session_ended' || event.type === 'session_started' || event.type === 'session_resumed') {
        this.setCompactionActive(false);
      }
      if (event.type === 'error') {
        this.diagnostics.add('error', 'bridge', diagnosticEvent('client_error', {
          sessionId: this.opts.sessionId,
          projectPath: this.opts.projectPath,
          generation,
          turnId: this.activeTurnId,
          kind: event.kind,
          message: event.message,
        }));
        this.pendingCredentialSettings?.reject(new Error('Provider settings loading failed.'));
        if (this.pendingModelSwitch?.sent && /^switch_model failed:/i.test(event.message)) {
          this.pendingModelSwitch?.fail(new Error('Model switch failed.'));
        }
      }
      if (event.type === 'slash_command_result' && event.is_error) {
        this.diagnostics.add('error', 'bridge', diagnosticEvent('slash_command_error', {
          sessionId: this.opts.sessionId,
          projectPath: this.opts.projectPath,
          generation,
          message: event.display,
        }));
      }
      if (event.type === 'error' && this.pendingSessionResume) {
        this.rejectPendingSessionResume(new Error(sanitizeDiagnostic(event.message)));
      }
      if (event.type === 'turn_started') {
        if (this.desktopTurn) this.desktopTurn.started = this.desktopTurn.id === event.turn_id;
        this.computerAccessInTurn = false;
        if (!this.activeTurn || this.desktopTurn?.started === false) this.cancellingTurn = false;
        this.activeTurn = true;
        this.activeTurnGeneration = generation;
        this.activeTurnId = event.turn_id;
        const pending = event.turn_id === undefined ? undefined : this.pendingSlashCommands.get(event.turn_id);
        if (pending) this.finishPendingSlashCommand(event.turn_id!, pending);
      }
      if (event.type === 'slash_command_result' && event.turn_id !== undefined) {
        const pending = this.pendingSlashCommands.get(event.turn_id);
        if (pending) {
          if (pending.reloadSkills && !event.is_error) {
            this.opts.onSkillCatalogChanged?.();
            this.refreshSideChatCommands();
          }
          if (pending.fusion && !event.is_error) this.reconcileFusionSlash(event.turn_id, pending);
          else this.finishPendingSlashCommand(event.turn_id, pending);
        }
      }
      if (event.type === 'tool_use_started' && (event.tool.startsWith('mcp__computer-use__')
        || event.tool.startsWith('mcp__claude-in-chrome__') || event.tool === 'computer' || event.tool === 'browser')) this.computerAccessInTurn = true;
      // An untagged end can settle the desktop owner only when its own
      // matching start is still the latest foreground start.
      const desktopForeground = this.desktopTurn && this.activeTurnId === this.desktopTurn.id;
      if (event.type === 'session_ended' ||
          (event.type === 'turn_ended' && (!desktopForeground || this.desktopTurn?.started))) {
        if (event.type === 'session_ended' || desktopForeground) this.desktopTurn = undefined;
        this.endedTurnId = this.activeTurnId;
        this.activeTurn = false;
        this.activeTurnGeneration = undefined;
        this.activeTurnId = undefined;
        this.cancellingTurn = false;
        if (event.type === 'session_ended') this.sessionEnded = true;
        this.clearTurnInteractions(event.type === 'session_ended');
      }
      if (event.type === 'session_ended') this.invalidateNativeMediaBinding();
      if (event.type === 'slash_command_result' && this.pendingModelSwitch?.slash && this.pendingModelSwitch.sent && event.turn_id === this.pendingModelSwitch.turnId) {
        const pending = this.pendingModelSwitch;
        if (event.is_error) pending.fail(new Error('Model switch failed.'));
        else void this.scheduledModelCatalog().then(catalog => {
          if (this.pendingModelSwitch !== pending) return;
          // Bare model ids may be returned qualified with their actual provider.
          if (catalog.current === pending.model || catalog.current.includes('/') && catalog.current.slice(catalog.current.indexOf('/') + 1) === pending.model) {
            pending.complete(catalog.current);
          } else pending.fail(new Error('Model switch was not confirmed.'));
        }, error => pending.fail(error instanceof Error ? error : new Error(String(error))));
      }
      if (event.type === 'model_changed') {
        this.selectedModelReference = event.model;
        const selection = this.pendingModelSwitch;
        if (selection?.sent && !selection.slash) {
          if (selection.model === event.model) selection.complete(event.model);
          else if (event.model_source === selection.model) selection.confirmAlias();
        }
        try { this.opts.onModelChanged?.(event.model); }
        catch (error) { this.diagnostics.add('warn', 'host', error); }
        const pending = this.pendingSessionResume;
        if (pending) {
          pending.model = event.model;
          this.completePendingSessionResumeIfReady();
        } else {
          void this.ensureModelProviderCredential(event.model).catch((error: unknown) => {
            this.diagnostics.add('warn', 'host', `failed to load model provider credential: ${sanitizeDiagnostic(error)}`);
          });
        }
      }
      if (event.type === 'ask_user_question') {
        if (event.request.sessionOwned === true ? this.sessionEnded : this.cancellingTurn) return;
        const requestId = event.request.request_id;
        if (
          !this.pendingAskUserQuestionIds.has(requestId)
          && this.pendingAskUserQuestionIds.size >= MAX_PENDING_ASK_USER_QUESTION
        ) {
          this.diagnostics.add('warn', 'bridge', 'AskUserQuestion request limit reached');
          return;
        }
        this.clearPendingAskUserQuestion(requestId);
        this.pendingAskUserQuestionIds.add(requestId);
        this.pendingAskUserQuestionRequests.set(requestId, {
          request: event.request,
        });
        this.notifyRemotePending();
      }
      if (event.type === 'ask_user_question_resolved') {
        this.clearPendingAskUserQuestion(event.request_id);
      }
      if (event.type === 'permission_request_resolved') {
        this.resolvedPermissionIds.add(event.request_id);
        this.clearPendingPermission(event.request_id);
      }
      // Plan tools can change the session overlay independently of the composer.
      if (event.type === 'tool_use_result' && (event.tool === 'EnterPlanMode' || event.tool === 'ExitPlanMode') && !event.is_error) {
        try { client.sendCommand({ type: 'get_conversation_controls' }); }
        catch (error) { this.diagnostics.add('warn', 'bridge', `failed to refresh permissions after Plan: ${sanitizeDiagnostic(error)}`); }
      }
      if (event.type === 'tool_use_result' || event.type === 'ask_user_question_resolved' || event.type === 'permission_request_resolved') {
        this.completePendingSessionResumeIfReady();
      }
      if (
        event.type === 'turn_started'
        || event.type === 'turn_ended'
        || event.type === 'session_ended'
        || event.type === 'ask_user_question'
        || event.type === 'ask_user_question_resolved'
        || event.type === 'permission_request_resolved'
        || event.type === 'task_row'
        || event.type === 'task_status_changed'
        || event.type === 'task_lifecycle'
        || event.type === 'session_agent_list'
        || event.type === 'session_agent_updated'
        || event.type === 'coordinator_worker'
        || event.type === 'coordinator_status'
      ) this.notifyActivityChanged();
      this.updateNotifier(event);
      this.broadcastClientEvent(event, event.type === 'session_resumed' ? pending ?? undefined : undefined);
      // Renderer terminal cleanup is foreground-scoped. Re-deliver retained
      // background gates after that boundary using the existing permission IPC.
      if (event.type === 'turn_ended') this.replayBackgroundPermissions();
    };
    client.on('promptIncorporated', turnId => {
      if (client !== this.client || this.generation !== generation) return;
      const prompt = [...this.unconsumedReplayPrompts].find(([, entry]) => entry.composer && entry.turnId === turnId);
      // A long turn can outlive the bounded replay journal. BridgeClient
      // already correlated the receipt with this socket, request and turn.
      if (prompt) this.unconsumedReplayPrompts.delete(prompt[0]);
      else if (!this.replayPromptOverflow) return;
      this.telemetry?.settleQueuedTurn(turnId, 'completed');
      this.broadcast(CH_PROMPT_INCORPORATED, { sessionId: this.sessionId, turnId });
      this.queueReplayCheckpoint();
    });
    client.on('desktopStatus', update => {
      const owner = this.desktopTurn;
      if (!owner || owner.client !== client || client !== this.client || this.generation !== generation
          || (update && update.turn_id !== owner.id)) return;
      if (update?.ended) this.releaseDesktop(owner.id);
      else if (this.activeTurnId !== owner.id || this.cancellingTurn) return;
      owner.update(update);
    });
    client.on('event', onEvent);
    client.on('mediaDeviceRequest', (request: MediaDeviceRequestEnvelopeDto) => {
      void this.dispatchMediaDeviceRequest(client, generation, request);
    });
    client.on('mediaConnectionRequest', (request: MediaConnectionRequestDto) => {
      if (generation !== this.generation || client !== this.client || this.disposed) return;
      for (const listener of [...this.mediaConnectionRequestListeners]) {
        try { listener(request); }
        catch (error) { this.diagnostics.add('warn', 'bridge', `media offer listener failed: ${sanitizeDiagnostic(error)}`); }
      }
    });
    client.on('mediaControlRequest', (request: MediaControlRequestDto) => {
      if (generation !== this.generation || client !== this.client || this.disposed) return;
      for (const listener of [...this.mediaControlRequestListeners]) {
        try { listener(request); }
        catch (error) { this.diagnostics.add('warn', 'bridge', `media control listener failed: ${sanitizeDiagnostic(error)}`); }
      }
    });
    client.on('permission', (request: PermissionRequest) => {
      void this.receivePermissionRequest(client, generation, request).catch((error) => {
        this.diagnostics.add('warn', 'bridge', `permission forwarding failed: ${sanitizeDiagnostic(error)}`);
      });
    });
    client.on('computerAccess', (request: ComputerAccessRequestDto) => {
      if (generation !== this.generation || client !== this.client || this.disposed) return;
      // Same reasoning as the permission handler above: the engine is parked on
      // an answer, so a discarded request is a stall, not a no-op.
      if ((!this.activeTurn && this.pendingSlashCommands.size === 0 && !this.currentResumeOwner()) || this.cancellingTurn) {
        this.diagnostics.add('warn', 'bridge', `dropped computer access request ${request.request_id}: ${this.cancellingTurn ? 'turn is cancelling' : 'no active turn'}`);
        return;
      }
      if (Number.isSafeInteger(request.request_id) && request.request_id >= 0) {
        if (
          !this.pendingComputerAccessIds.has(request.request_id)
          && this.pendingComputerAccessIds.size >= MAX_PENDING_COMPUTER_ACCESS
        ) {
          this.diagnostics.add('warn', 'bridge', 'computer access request limit reached');
          return;
        }
        this.pendingComputerAccessIds.set(request.request_id, structuredClone(request));
        this.recordInteraction({ type: 'computer_access_request', request: structuredClone(request) });
        this.notifyRemotePending();
        this.notifyActivityChanged();
        this.broadcast(CH_COMPUTER_ACCESS, request);
      }
    });
    client.on('close', (code, reason) => {
      if (generation === this.generation && client === this.client) { this.decisionToolBridge?.dispose(); this.dataToolBridge?.dispose(); }
      if (generation !== this.generation || client !== this.client || this.disposed) return;
      const wasConnected = this.state.status === 'connected' || connectedBeforeError;
      this.permissionScopeChecks.clear();
      this.nativeMediaClient = undefined;
      this.invalidateNativeMediaBinding();
      void this.teardownAudioGeneration(generation);
      this.setState({ status: 'disconnected', reason: reason || `ws closed (code=${code})` });
      if (wasConnected && this.connectionLockfilePath) this.scheduleAutomaticRecovery('transport');
      // A living peer is never replaced for a transport-only disconnect.
      const adoptedPid = this.adoptedPid;
      if (adoptedPid && this.adoptedProcessOwned && this.desiredRunning) {
        const checkExit = (): void => {
          if (this.disposed || !this.desiredRunning || generation !== this.generation || client !== this.client
            || adoptedPid !== this.adoptedPid || !this.adoptedProcessOwned) return;
          if (this.processIsAlive(adoptedPid)) {
            const timer = setTimeout(checkExit, 1000);
            timer.unref();
            return;
          }
          this.adoptedPid = null;
          this.adoptedProcessOwned = false;
          this.managedProcessExited(true);
        };
        const timer = setTimeout(checkExit, 250);
        timer.unref();
      }
    });
    client.on('error', (error) => {
      if (generation !== this.generation || client !== this.client || this.disposed) return;
      // A rejected transcript row or tool result leaves the socket open.
      // Keep the turn owned until its terminal event arrives.
      if (error instanceof BridgeEventValidationError
        && (error.eventType === 'session_agent_message' || error.eventType === 'tool_use_result')) {
        this.diagnostics.add('warn', 'bridge', diagnosticEvent(`${error.eventType}_rejected`, {
          sessionId: this.sessionId, generation, message: sanitizeDiagnostic(error),
        }));
        return;
      }
      // WebSocket errors can precede close. Preserve the established state so
      // the error notification cannot suppress the ensuing reconnect.
      connectedBeforeError ||= this.state.status === 'connected';
      this.permissionScopeChecks.clear();
      this.nativeMediaClient = undefined;
      this.invalidateNativeMediaBinding();
      void this.teardownAudioGeneration(generation);
      this.fail(error);
    });
  }

  private async dispatchAudioRequest(
    client: BridgeClient,
    generation: number,
    request: AudioOperationRequestDto,
  ): Promise<void> {
    const unavailable: AudioOperationResultDto = {
      type: 'failed_without_resource',
      error: { kind: 'unavailable', message: 'the desktop audio service is unavailable' },
    };
    const requestKey = audioIdentityKey(request.identity);
    const requests = this.audioRequestsByGeneration.get(generation) ?? new Map<string, AudioOperationRequestDto>();
    const starts = this.audioStartsByGeneration.get(generation) ?? new Map<string, AudioOperationRequestDto>();
    const unconfirmed = this.audioUnconfirmedByGeneration.get(generation) ?? new Map<string, AudioOperationRequestDto>();
    if (requests.has(requestKey) || starts.has(requestKey) || unconfirmed.has(requestKey)) {
      // A duplicate response would be indistinguishable from the active
      // incarnation, so leave the original request untouched.
      this.diagnostics.add('warn', 'bridge', 'ignored duplicate active audio operation identity');
      return;
    }
    if (requests.size + starts.size + unconfirmed.size >= MAX_TRACKED_AUDIO_REQUESTS_PER_RUNTIME) {
      const neverDispatched = this.rejectUnadmittedAudioRequest(request.identity);
      try {
        client.sendCommand({ type: 'audio_response', identity: request.identity, result: {
          type: neverDispatched ? 'failed_without_resource' : 'failed',
          error: { kind: 'busy', message: 'too many audio operations are pending for this runtime' },
        } });
      } catch { /* The connection is already gone. */ }
      return;
    }
    requests.set(requestKey, request);
    this.audioRequestsByGeneration.set(generation, requests);
    this.audioStartsByGeneration.set(generation, starts);
    this.audioUnconfirmedByGeneration.set(generation, unconfirmed);
    const owners = this.audioOwnersByGeneration.get(generation) ?? new Map<string, AudioOwnerDto>();
    this.audioOwnersByGeneration.set(generation, owners);
    let result: AudioOperationResultDto = unavailable;
    const audioService = this.opts.audioService;
    const waitKey = `${generation}:${requestKey}`;
    let wake!: () => void;
    const wakeup = new Promise<void>(resolve => { wake = resolve; });
    let gate: { cancelled: boolean; proved: boolean; token?: object; owner: AudioOwnerDto; identity: AudioOperationIdDto; wake(): void } | undefined;
    let reserving = request.owner.type === 'attached';
    try {
      if (reserving) {
        gate = { cancelled: false, proved: false, token: audioService?.reserveAudioAdmission?.(request), owner: request.owner, identity: request.identity, wake };
        if (gate.token) this.audioAdmissionTokens.set(request, gate.token);
        this.waitingAttachedAudio.set(waitKey, gate);
        reserving = false;
      }
      if (gate && (!audioService || gate.token)) {
        if (!this.attachedAudioBinding && !this.pendingAudioSessionContext && client === this.nativeMediaClient) this.requestAudioSessionContext(client, generation);
        const pending = this.pendingAudioSessionContext;
        if (pending) await Promise.race([pending.done, wakeup]);
      }
      const bound = !gate || (!gate.cancelled && (!audioService || gate.token) && generation === this.generation && client === this.client
        && client === this.nativeMediaClient && !this.disposed && this.attachedAudioBinding
        && audioOwnerKey(this.attachedAudioBinding) === audioOwnerKey(request.owner));
      if (!bound) {
        const fresh = !audioService || gate?.proved === true || (!!gate?.token && audioService.cancelReservedAudioAdmission?.(request.identity, gate.token) === true);
        result = { type: fresh ? 'failed_without_resource' : 'failed', error: { kind: 'cancelled', message: 'The audio attachment is not currently admitted' } };
      } else if (gate && audioService && (!gate.token || !audioService.executeAudioRequestWithCloseReceipt)) {
        result = { type: 'failed', error: { kind: 'unavailable', message: 'The audio attachment cannot be admitted' } };
      } else {
        if (gate && this.waitingAttachedAudio.get(waitKey) === gate) this.waitingAttachedAudio.delete(waitKey);
        if (audioService) owners.set(audioOwnerKey(request.owner), request.owner);
        result = audioService
          ? await (audioService.executeAudioRequestWithCloseReceipt
            ? audioService.executeAudioRequestWithCloseReceipt(request, () => this.observeAudioCleanupProof(client, generation, request.identity), gate?.token)
            : audioService.executeAudioRequest(request))
          : unavailable;
      }
    } catch (error) {
      const neverDispatched = reserving && this.rejectUnadmittedAudioRequest(request.identity);
      result = { type: neverDispatched ? 'failed_without_resource' : 'failed',
        error: { kind: reserving ? 'invalid_request' : 'native_failure', message: sanitizeDiagnostic(error) } };
    } finally {
      if (gate && this.waitingAttachedAudio.get(waitKey) === gate) this.waitingAttachedAudio.delete(waitKey);
      // If a service returned or threw before consuming this exact reservation,
      // it never reached native admission and the token can be retired safely.
      try {
        if (gate?.token && audioService?.cancelReservedAudioAdmission?.(request.identity, gate.token) === true && result.type === 'failed') {
          result = { type: 'failed_without_resource', error: result.error };
        }
      } catch { /* A failed reservation release remains unconfirmed. */ }
    }
    if (result.type === 'failed') unconfirmed.set(requestKey, request);
    else if (result.type === 'failed_without_resource') unconfirmed.delete(requestKey);
    requests.delete(requestKey);
    if (generation !== this.generation || client !== this.client || this.disposed || this.closedAudioGenerations.has(generation)) {
      if (!gate || (gate.token && !gate.cancelled && this.attachedAudioBinding && audioOwnerKey(this.attachedAudioBinding) === audioOwnerKey(request.owner))) {
        await this.cancelTrackedAudioRequest(request)?.catch(() => undefined);
      }
      if (request.operation.type === 'start_recording' && result.type === 'recording_started') {
        await this.opts.audioService?.endAudioOwner(request.owner).catch(() => undefined);
      }
      return;
    }
    if (
      result.type !== 'failed' && result.type !== 'failed_without_resource'
      && (request.operation.type === 'end_owner'
        || request.operation.type === 'stop_recording'
        || request.operation.type === 'listen')
    ) {
      const ownerKey = audioOwnerKey(request.owner);
      if (![...starts.values(), ...unconfirmed.values()].some((item) => audioOwnerKey(item.owner) === ownerKey)) owners.delete(ownerKey);
    }
    if (request.operation.type === 'start_recording' && result.type === 'recording_started') starts.set(requestKey, request);
    try {
      client.sendCommand({ type: 'audio_response', identity: request.identity, result });
      const proofs = this.audioCancelProofsByGeneration.get(generation);
      const proof = proofs?.get(requestKey);
      if (proof) {
        proof.responseSent = true;
        proof.delivered = result.type === 'failed_without_resource';
        if (proof.delivered) proofs!.delete(requestKey);
        else if (proof.proved) this.deliverAudioCleanupProof(client, generation, request.identity, proof);
      }
    } catch (error) {
      this.diagnostics.add('warn', 'bridge', `failed to return native audio result: ${sanitizeDiagnostic(error)}`);
      const rollbacks = [() => this.cancelTrackedAudioRequest(request)];
      if (request.operation.type === 'start_recording' && result.type === 'recording_started') {
        rollbacks.push(() => this.opts.audioService?.endAudioOwner(request.owner));
      }
      // A closed result transport still owes cleanup of admitted native work.
      // Observe every rollback and attempt them independently, even if one
      // throws before returning its promise.
      const cleanup = await Promise.allSettled(rollbacks.map(async (rollback) => rollback()));
      for (const [index, outcome] of cleanup.entries()) {
        if (outcome.status === 'rejected') {
          this.diagnostics.add('warn', 'bridge', `native audio ${index === 0 ? 'cancellation' : 'recording owner teardown'} rollback failed: ${sanitizeDiagnostic(outcome.reason)}`);
        }
      }
    }
  }

  private cancelTrackedAudioRequest(request: AudioOperationRequestDto): Promise<void | 'verified'> | undefined {
    const token = this.audioAdmissionTokens.get(request);
    if (request.owner.type === 'attached' && !token) return undefined;
    return this.opts.audioService?.cancelAudioRequest(request.identity, token);
  }

  private rejectUnadmittedAudioRequest(identity: AudioOperationIdDto): boolean {
    if (!this.opts.audioService) return true;
    try { return this.opts.audioService.rejectAudioRequestBeforeDispatch?.(identity) === true; }
    catch { return false; }
  }

  private observeAudioCleanupProof(client: BridgeClient, generation: number, identity: AudioOperationIdDto): void {
    const key = audioIdentityKey(identity);
    const requests = this.audioRequestsByGeneration.get(generation);
    const tracked = requests?.has(key) || this.audioStartsByGeneration.get(generation)?.has(key)
      || this.audioUnconfirmedByGeneration.get(generation)?.has(key);
    const proofs = this.audioCancelProofsByGeneration.get(generation) ?? new Map();
    const existing = proofs.get(key);
    if (!tracked && !existing) return;
    if (!existing && proofs.size >= MAX_TRACKED_AUDIO_REQUESTS_PER_RUNTIME) return;
    this.audioCancelProofsByGeneration.set(generation, proofs);
    const proof = existing ?? { responseSent: !requests?.has(key), proved: false, delivered: false };
    proofs.set(key, proof);
    proof.proved = true;
    if (proof.responseSent) this.deliverAudioCleanupProof(client, generation, identity, proof);
  }

  private deliverAudioCleanupProof(
    client: BridgeClient, generation: number, identity: AudioOperationIdDto,
    proof: { responseSent: boolean; proved: boolean; delivered: boolean },
  ): void {
    const key = audioIdentityKey(identity);
    const proofs = this.audioCancelProofsByGeneration.get(generation);
    if (proofs?.get(key) !== proof || !proof.proved || proof.delivered) return;
    if (generation !== this.generation || client !== this.client || this.disposed || this.closedAudioGenerations.has(generation)) {
      proofs.delete(key); return;
    }
    try {
      client.sendCommand({ type: 'audio_response', identity, result: { type: 'failed_without_resource',
        error: { kind: 'cancelled', message: 'the native audio operation has closed' } } });
      proof.delivered = true;
      this.audioStartsByGeneration.get(generation)?.delete(key);
      this.audioUnconfirmedByGeneration.get(generation)?.delete(key);
    } catch (error) {
      this.diagnostics.add('warn', 'bridge', `failed to return native audio cleanup proof: ${sanitizeDiagnostic(error)}`);
    }
    proofs.delete(key);
  }

  private async teardownAudioGeneration(generation: number): Promise<void> {
    if (this.activeRealtime?.generation === generation) this.finishRealtime(true);
    this.closedAudioGenerations.add(generation);
    if (this.closedAudioGenerations.size > 64) this.closedAudioGenerations.delete(this.closedAudioGenerations.values().next().value!);
    const existing = this.audioCleanupGenerations.get(generation);
    if (existing) return existing;
    const requests = this.audioRequestsByGeneration.get(generation);
    const starts = this.audioStartsByGeneration.get(generation);
    const unconfirmed = this.audioUnconfirmedByGeneration.get(generation);
    const owners = this.audioOwnersByGeneration.get(generation);
    for (const [key, gate] of this.waitingAttachedAudio) {
      if (!key.startsWith(`${generation}:`)) continue;
      gate.cancelled = true;
      if (gate.token) gate.proved = this.opts.audioService?.cancelReservedAudioAdmission?.(gate.identity, gate.token) === true;
      gate.wake();
    }
    this.audioRequestsByGeneration.delete(generation);
    this.audioStartsByGeneration.delete(generation);
    this.audioUnconfirmedByGeneration.delete(generation);
    this.audioCancelProofsByGeneration.delete(generation);
    this.audioOwnersByGeneration.delete(generation);
    const cleanup = Promise.allSettled([
      ...[...(requests?.values() ?? [])].map((request) => this.cancelTrackedAudioRequest(request)),
      ...[...(starts?.values() ?? [])].map((request) => this.cancelTrackedAudioRequest(request)),
      ...[...(unconfirmed?.values() ?? [])].map((request) => this.cancelTrackedAudioRequest(request)),
      ...[...(owners?.values() ?? [])].map((owner) => this.opts.audioService?.endAudioOwner(owner)),
    ]).then(() => undefined);
    this.audioCleanupGenerations.set(generation, cleanup);
    await cleanup;
    this.audioCleanupGenerations.delete(generation);
  }

  /** Keep the prompt withdrawable through session startup, compact and credential loading. */
  async sendComposerPrompt(ready: Promise<void>, text: unknown, images: unknown, turnId: unknown, context: unknown,
    flow?: { sender: WebContents; leaseId: string }): Promise<void | 'withdrawn'> {
    if (typeof turnId !== 'number' || !Number.isSafeInteger(turnId) || turnId <= 0) {
      await ready;
      return this.sendPrompt(text, images, turnId, context);
    }
    const queuePriority = this.opts.getPendingMessagePriority?.(this.sessionId, flow);
    const pending = { withdrawn: false };
    const release = () => {
      if (this.preparingComposerPrompts.get(turnId) === pending) this.preparingComposerPrompts.delete(turnId);
    };
    this.preparingComposerPrompts.set(turnId, pending);
    try {
      await ready;
      if (pending.withdrawn) return 'withdrawn';
      if (this.reconcileBot && this.needsBotReconciliation) await this.verifyBotAdmission();
      if (pending.withdrawn) return 'withdrawn';
      // authorize runs immediately before the synchronous bridge send. After
      // that point only the engine can confirm that this turn is still queued.
      await this.sendPrompt(text, images, turnId, context, undefined, { composer: true, queuePriority, authorize: () => {
        if (pending.withdrawn) throw new Error('Prompt was withdrawn.');
        release();
      } });
    } catch (error) {
      if (pending.withdrawn) return 'withdrawn';
      throw error;
    } finally {
      release();
    }
  }

  async withdrawPendingPrompt(turnId: unknown): Promise<boolean> {
    const id = validateOptionalTurnId(turnId);
    if (!id) return false;
    const pending = this.preparingComposerPrompts.get(id);
    if (pending) {
      this.preparingComposerPrompts.delete(id);
      pending.withdrawn = true;
      this.cancelPromptHydrations(id);
      return true;
    }
    const entry = this.promptJournal.find(prompt => prompt.turnId === id && prompt.origin === 'desktop'
      && this.unconsumedReplayPrompts.get(prompt.sequence)?.composer);
    if (!entry || !await this.requireClient().withdrawQueuedPrompt(id)) return false;
    // A display-only slash command may have owned the engine while this
    // prompt provisionally claimed the host slot. It will never start.
    if (this.activeTurnId === id) {
      this.activeTurn = false;
      this.activeTurnGeneration = undefined;
      this.activeTurnId = undefined;
      this.cancellingTurn = false;
      this.notifyActivityChanged();
    }
    this.removeJournalPrompts(new Set([entry.sequence]));
    this.telemetry?.settleQueuedTurn(id, 'cancelled');
    return true;
  }

  sendPrompt(text: unknown, images: unknown = [], turnId?: unknown, visualizationContext?: unknown, source?: PromptSource, admission?: PromptAdmission): void | Promise<void> {
    if (this.reconcileBot && this.needsBotReconciliation) {
      return this.prepareTurn(validateOptionalTurnId(turnId), async check => {
        await this.verifyBotAdmission();
        check();
        return this.sendPrompt(text, images, turnId, visualizationContext, source, admission);
      });
    }
    if (this.pendingPlanSwitch) throw new Error('Wait for the Plan change to finish.');
    if (this.accountDeliveryPending) this.refreshAccountSkills();
    const id = validateOptionalTurnId(turnId);
    if (this.changingWorkspace) throw new Error('This chat’s directory is being changed.');
    if (this.changingSessionAccount) throw new Error('Session account change in progress.');
    if (this.resumeOperationInProgress) throw new Error('This chat is being resumed.');
    if (this.ownedSessionResumeRequired) throw new Error('Resume this chat before sending another prompt.');
    if (this.draftModeRestorationRequired) throw new Error('Wait for the conversation mode to be ready before sending a prompt.');
    if (this.archiving) throw new Error('This chat is being archived.');
    if (admission?.requireIdleFor && this.turnActive) throw new Error(`${admission.requireIdleFor} cannot be sent while a turn is running`);
    const prompt = validatePrompt(text);
    const validatedImages = validateImageRefs(images);
    const context = visualizationContext === undefined || visualizationContext === null
      ? undefined
      : parseVisualizationReference(visualizationContext);
    const desktop = admission?.requireIdleFor === 'desktop';
    if (desktop && this.desktopAssistanceBlocked) throw new Error('Desktop assistance requires permission checks');
    if (desktop && this.hasNonTurnWork) throw new Error('Desktop session busy');
    if (desktop && (!id || validatedImages.length || admission.recording || context || typeof admission.observeOnly !== 'boolean'
        || !admission.authorize || !admission.desktopSent || !admission.desktopUpdate))
      throw new Error('Invalid desktop request');
    if (desktop || this.opts.consent || this.opts.resolveProviderAccounts || this.pendingModelSwitch || this.pendingCompaction) {
      const generation = this.generation;
      const client = this.requireClient();
      const checkOwner = this.opts.consent?.captureOwner();
      const token = Symbol('pending prompt');
      this.pendingPromptHydrations.set(token, id);
      this.notifyActivityChanged();
      return (async () => {
        try {
          // Unsupported bridges fail while the task is still local. Never
          // acquire a desktop owner that an older peer cannot release.
          if (desktop) await client.ensureDesktopSupport();
          // During a compact, leave the prompt pending locally so a model
          // selected after Send still takes effect before the prompt is sent.
          while (this.pendingCompaction && this.pendingPromptHydrations.has(token)) {
            await this.pendingCompaction.done;
          }
          if (!this.pendingPromptHydrations.has(token)) throw new Error('Pending prompt was interrupted.');
          if (this.pendingModelSwitch) await this.pendingModelSwitch.promise;
          if (this.opts.resolveProviderAccounts) {
            if (this.credentialRoutingSettings === undefined) await this.ensureCredentialSettings();
            if (this.selectedModelReference || this.sessionAccountState().choice) await this.refreshProviderAccounts();
          }
          checkOwner?.();
          if (this.opts.consent) await this.prepareAiConsent();
          checkOwner?.();
          if (this.archiving || !this.pendingPromptHydrations.has(token) || generation !== this.generation || client !== this.client) throw new Error('Prompt credential loading was interrupted.');
          await this.sendPreparedPrompt(prompt, validatedImages, id, context, source, admission, token);
        } finally {
          this.pendingPromptHydrations.delete(token);
          this.notifyActivityChanged();
        }
      })();
    }
    return this.sendPreparedPrompt(prompt, validatedImages, id, context, source, admission);
  }

  private sendPreparedPrompt(
    prompt: string,
    validatedImages: ReturnType<typeof validateImageRefs>,
    turnId?: number,
    visualizationContext?: VisualizationReference,
    source?: PromptSource,
    admission?: PromptAdmission,
    hydrationToken?: symbol,
  ): void | Promise<void> {
    if (this.desktopTurn && this.desktopTurn.client === this.client)
      throw new Error('Stop desktop assistance before sending another prompt');
    if (this.draftModeRestorationRequired) throw new Error('Wait for the conversation mode to be ready before sending a prompt.');
    if (this.reconcileBot && this.needsBotReconciliation) throw new Error('Bot settings changed while preparing the prompt.');
    // Credential hydration may yield after the gateway's admission check.
    // Verify the owner and competing turns immediately before the synchronous
    // bridge send, excluding only this prompt's own hydration lease.
    if (this.accountDeliveryPending) this.refreshAccountSkills();
    admission?.authorize?.();
    this.assertTurnStartAllowed();
    // Exclude only this admission's hydration token, never concurrent work
    // opened while awaiting the capabilities reply or provider credentials.
    if (admission?.requireIdleFor === 'desktop' && this.desktopAssistanceBlocked) throw new Error('Desktop assistance requires permission checks');
    if (admission?.requireIdleFor === 'desktop' && this.hasNonTurnWork) throw new Error('Desktop session busy');
    if (admission?.requireIdleFor && (this.activeTurn || this.pendingModelSwitch !== undefined
      || [...this.pendingPromptHydrations.keys()].some(token => token !== hydrationToken))) {
      throw new Error(`${admission.requireIdleFor} cannot be sent while a turn is running`);
    }
    const needsIdentityCommit = !this.sessionIdentityCommitted;
    const traceContext = this.telemetryRevoked ? undefined : this.telemetry?.beginTurn(turnId, prompt.length, source?.origin);
    // A rejected or unsupported private method must not create a phantom
    // chat, journal entry or remote prompt echo.
    const admitted = () => {
      if (!source || source.origin === 'desktop' || source.origin === 'device') {
        try { this.opts.onPromptAdmitted?.(); }
        catch (error) { this.diagnostics.add('warn', 'host', `prompt admission callback: ${sanitizeDiagnostic(error)}`); }
      }
      this.journalPrompt(prompt, validatedImages, turnId ?? 0, source, admission?.composer);
      this.sessionHasHistory = true;
      if (needsIdentityCommit && this.opts.onFirstPromptSent?.() !== false) {
        this.sessionIdentityCommitted = true;
        this.draftSessionMode = undefined;
      }
    };
    try {
      const recording = admission?.recording;
      if (admission?.requireIdleFor === 'desktop') {
        if (!turnId || validatedImages.length || recording || visualizationContext || typeof admission.observeOnly !== 'boolean'
            || !admission.authorize || !admission.desktopSent || !admission.desktopUpdate)
          throw new Error('Invalid desktop request');
        const client = this.requireClient();
        const owner = { id: turnId, client, update: admission.desktopUpdate };
        this.desktopTurn = owner;
        this.activeTurn = true;
        this.activeTurnGeneration = this.generation;
        this.activeTurnId = turnId;
        this.cancellingTurn = false;
        let receipt: Promise<void>;
        try {
          // Record admission in the response handler. A WebSocket batch may
          // deliver both TurnStarted and TurnEnded before the next microtask.
          receipt = client.startDesktopTurn(this.sessionId, turnId, prompt, admission.observeOnly, () => {
            if (client !== this.client || owner !== this.desktopTurn || this.activeTurnId !== turnId || this.cancellingTurn)
              throw new Error('Desktop session changed');
            admitted();
          }, traceContext);
        } catch (error) {
          // Only synchronous preflight errors are known not to have dispatched.
          this.releaseDesktop(turnId);
          throw error;
        }
        admission.desktopSent();
        this.notifyActivityChanged();
        return receipt.catch(error => {
          // An unknown Start outcome must retain ownership until a matching end or stop receipt.
          if (traceContext) this.telemetry?.endTurn('error', traceContext);
          throw error;
        });
      } else if (recording) {
        const target = this.audioSessionContext;
        if (!turnId || recording.sessionId !== this.sessionId || target?.sessionId !== recording.sessionId ||
            target.profileId !== recording.profileId ||
            target.accountScope !== recording.accountScope || chatAudioModel(this.selectedModelReference) !== recording.model) {
          throw new Error('Audio destination changed. Check the conversation and model.');
        }
        this.requireClient().sendCommand({
          type: 'send_audio_prompt', session_id: this.sessionId, profile_id: recording.profileId,
          model: recording.model, turn_id: turnId, text: recording.question,
          wav_base64: Buffer.from(recording.wav).toString('base64'),
        });
      } else this.requireClient().sendPrompt(prompt, {
        images: validatedImages,
        ...(admission?.composer && admission.queuePriority && !validatedImages.length && !visualizationContext
          ? { queuePriority: admission.queuePriority } : {}),
        ...(traceContext ? { traceContext } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
        ...(visualizationContext !== undefined ? { visualizationContext } : {}),
      });
    } catch (error) {
      if (traceContext) this.telemetry?.endTurn('error', traceContext);
      throw error;
    }
    admitted();
    // Claim the local slot as soon as the command crossed the authenticated
    // bridge boundary. `turn_started` may arrive on a later event-loop tick;
    // without this pending owner an immediate Cancel (or permission request)
    // can fall through the same gap fixed in the Rust connection.
    if (!this.activeTurn) {
      this.activeTurn = true;
      this.activeTurnGeneration = this.generation;
      this.activeTurnId = turnId;
      this.cancellingTurn = false;
      this.notifyActivityChanged();
    }
  }

  cancelTurn(turnId: unknown): void {
    const id = validateOptionalTurnId(turnId);
    for (const request of this.preparingTurns) {
      if (id === undefined || request.id === id) request.cancelled = true;
    }
    for (const [key, entry] of this.preparingComposerPrompts) {
      if (id === undefined || id === key) entry.withdrawn = true;
    }
    // Revoking workspace trust must never disable the stop button for the
    // already-bound desktop turn. No new work is authorized here.
    const bound = this.desktopTurn;
    if (bound && bound.client === this.client && bound.id === this.activeTurnId && (id === undefined || id === bound.id)) bound.client.cancel(bound.id);
    else this.requireClient().cancel(id);
    if (id === undefined || this.pendingModelSwitch?.turnId === id) this.pendingModelSwitch?.fail(new Error('Model switch was cancelled.'));
    this.cancelPromptHydrations(id);
    if (this.activeTurn && (id === undefined || id === this.activeTurnId)) {
      this.cancellingTurn = true;
      this.clearTurnInteractions();
      this.replayBackgroundPermissions();
      this.notifyActivityChanged();
    }
  }

  private cancelPromptHydrations(id: number | undefined): void {
    let cancelledHydration = false;
    for (const [token, owner] of this.pendingPromptHydrations) {
      if (id === undefined || owner === id) {
        this.pendingPromptHydrations.delete(token);
        cancelledHydration = true;
      }
    }
    if (cancelledHydration) this.notifyActivityChanged();
  }

  approvePermission(requestId: number, response?: unknown): void {
    const id = validateRequestId(requestId);
    const permissionResponse = validatePermissionResponse(response);
    if (!this.pendingPermissionIds.has(id)) throw new Error('permission request is not pending');
    if (permissionResponse.type !== 'deny') this.opts.consent?.assert(this.aiRoute());
    this.requireClient().approvePermission(id, permissionResponse);
    this.clearPendingPermission(id);
    this.completePendingSessionResumeIfReady();
    this.notifyActivityChanged();
  }

  denyPermission(requestId: number): void {
    const id = validateRequestId(requestId);
    if (!this.pendingPermissionIds.has(id)) throw new Error('permission request is not pending');
    this.requireClient().denyPermission(id);
    this.clearPendingPermission(id);
    this.completePendingSessionResumeIfReady();
    this.notifyActivityChanged();
  }

  approveComputerAccess(requestId: number, response: unknown): void {
    const id = validateRequestId(requestId);
    const computerAccessResponse = validateComputerAccessResponse(response);
    const pending = this.pendingComputerAccessIds.get(id);
    if (!pending) throw new Error('computer access request is not pending');
    assertComputerAccessSubset(pending, computerAccessResponse);
    this.opts.consent?.assert(this.aiRoute());
    this.requireClient().approveComputerAccess(id, computerAccessResponse);
    this.pendingComputerAccessIds.delete(id);
    this.notifyRemotePending();
    this.completePendingSessionResumeIfReady();
    this.notifyActivityChanged();
  }

  /** Policy mutation invalidates pending approvals and interrupts active native work. */
  revokeComputerAccess(): void {
    try {
      for (const id of [...this.pendingComputerAccessIds.keys()]) this.denyComputerAccess(id);
    } finally {
      // Even a refused reply after workspace trust changes must not skip stop.
      if (this.activeTurn && this.desktopTurn && this.desktopTurn.id === this.activeTurnId) this.cancelTurn(this.desktopTurn.id);
      else if (this.activeTurn && this.computerAccessInTurn) this.cancelTurn(undefined);
    }
  }

  denyComputerAccess(requestId: number): void {
    const id = validateRequestId(requestId);
    if (!this.pendingComputerAccessIds.has(id)) throw new Error('computer access request is not pending');
    this.requireClient().denyComputerAccess(id);
    this.pendingComputerAccessIds.delete(id);
    this.notifyRemotePending();
    this.completePendingSessionResumeIfReady();
    this.notifyActivityChanged();
  }

  answerAskUserQuestion(requestId: number, answers: unknown): void {
    const id = validateRequestId(requestId);
    const validatedAnswers = validateAskUserQuestionAnswers(answers);
    if (!this.pendingAskUserQuestionIds.has(id)) throw new Error('AskUserQuestion request is not pending');
    this.opts.consent?.assert(this.aiRoute());
    this.requireClient().answerAskUserQuestion(id, validatedAnswers);
    this.clearPendingAskUserQuestion(id);
    this.completePendingSessionResumeIfReady();
    this.notifyActivityChanged();
  }

  cancelAskUserQuestion(requestId: number): void {
    const id = validateRequestId(requestId);
    if (!this.pendingAskUserQuestionIds.has(id)) throw new Error('AskUserQuestion request is not pending');
    this.requireClient().cancelAskUserQuestion(id);
    this.clearPendingAskUserQuestion(id);
    this.completePendingSessionResumeIfReady();
    this.notifyActivityChanged();
  }

  /** Metadata stays with the captured runtime, socket and writer incarnation. */
  async captureSessionMetadataOwner(transcriptPath: string, mode: 'chat' | 'code'):
    Promise<Awaited<ReturnType<BridgeClient['captureSessionMetadataOwner']>>> {
    const client = this.requireClient();
    const generation = this.generation;
    if (this.sessionMode !== mode) throw new Error('The metadata owner mode changed.');
    const owner = await client.captureSessionMetadataOwner({ sessionId: this.sessionId, transcriptPath, sessionMode: mode });
    if (this.client !== client || this.generation !== generation || this.disposed || this.sessionMode !== mode) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await owner.release(); break; }
        catch (error) {
          if (attempt === 2) this.diagnostics.add('warn', 'bridge', `metadata release failed: ${sanitizeDiagnostic(error)}`);
        }
      }
      throw new Error('The metadata capture owner changed.');
    }
    return {
      apply: async (action, title) => {
        if (this.client !== client || this.generation !== generation || this.disposed || this.sessionMode !== mode) {
          throw new Error('The metadata runtime owner changed.');
        }
        return this.withWriterLease(client, generation, 'metadata', () => owner.apply(action, title));
      },
      release: () => owner.release(),
    };
  }

  /** The server joins both metadata and restore writers before admitting a new hello. */
  private async withWriterLease<T>(client: BridgeClient, generation: number, operation: 'metadata' | 'file restore',
    run: () => Promise<T>): Promise<T> {
    if (this.disposing || this.metadataShutdown?.aborted || this.metadataAdmissionBlocked
      || this.changingWorkspace || this.isStarting || this.state.status !== 'connected') {
      throw new Error(`The ${operation} runtime is changing.`);
    }
    const child = this.child;
    const pid = child?.pid ?? this.adoptedPid;
    if (!pid) throw new Error(`The ${operation} writer process is unavailable.`);
    this.metadataOperations++;
    this.notifyActivityChanged();
    try {
      const result = await run();
      if (this.client !== client || this.generation !== generation || this.disposed) {
        throw new Error(`The ${operation} result is unconfirmed after the runtime changed.`);
      }
      return result;
    } catch (error) {
      if (!(error instanceof SessionMetadataUnconfirmedError || error instanceof TurnFileUnconfirmedError)) throw error;
      await this.waitForMetadataDrain(pid, child, generation, client);
      throw new Error(`The ${operation} result is unknown after the connection changed.`, { cause: error });
    } finally {
      this.metadataOperations--;
      if (!this.hasActiveMetadata) {
        for (const resolve of this.metadataDrainWaiters) resolve();
        this.metadataDrainWaiters.clear();
      }
      this.notifyActivityChanged();
    }
  }

  /** Retain this sidecar until its old writes have a drain proof. */
  private async waitForMetadataDrain(pid: number, child: ChildProcess | null, generation: number, client: BridgeClient): Promise<void> {
    const alive = () => (child === null || (child.exitCode === null && child.signalCode === null)) && this.processIsAlive(pid);
    const recovered = () => (this.child?.pid ?? this.adoptedPid) === pid && this.client !== client && this.generation !== generation
      && this.state.status === 'connected' && this.liveConnectionRecovered;
    // Recovery outlives a cancelled quit. Back off on a persistently broken
    // endpoint, but do not release the lease on a retry count or a timeout.
    let delay = 250;
    while (!this.disposed && alive()) {
      const currentPid = this.child?.pid ?? this.adoptedPid;
      if (currentPid === pid) {
        if (recovered()) return;
        if (this.state.status !== 'connected') {
          try { await this.start({ reconnectOnly: true, metadataDrain: true }); }
          catch { /* The original process may still be draining. Keep its lease. */ }
          if (recovered()) return;
        }
      }
      if (!this.disposed && alive()) await new Promise<void>(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 2_000);
    }
  }

  /** Renderer UI control is a narrow typed lane, separate from generic `command()`. */
  async dispatchModUiControl(value: unknown): Promise<UiControlCallResultDto<NativeUiControlResponse>> {
    const request = validateModUiControlRequest(value);
    const result = await this.requestModUiResult((request_id) => buildNativeUiControlCommand(request, request_id));
    if (result.error !== undefined) {
      if (result.response_json !== undefined || result.metadata_json !== undefined) throw new Error('UI control result mixed error and response fields');
      this.diagnostics.add('warn', 'bridge', diagnosticEvent('mod_ui_control_failed', { subtype: request.subtype, reason: sanitizeDiagnostic(result.error).slice(0, 256) }));
      throw new Error(result.error);
    }
    if (result.response_json === undefined) throw new Error('UI control result is missing its response');
    const response = validateNativeUiControlResponseJson(request, result.response_json);
    let metadata: ReturnType<typeof validateUiControlMetadataJson> | undefined;
    if (result.metadata_json !== undefined) metadata = validateUiControlMetadataJson(result.metadata_json);
    const isNoHostRenderFallback = request.subtype === 'ui_render'
      && response !== null
      && 'tree' in response
      && response.tree === null
      && metadata === undefined;
    if (request.subtype === 'ui_render' && !isNoHostRenderFallback && metadata?.renderRevision === undefined) {
      throw new Error('UI render result is missing its render revision');
    }
    if (request.subtype !== 'ui_render' && metadata !== undefined) throw new Error('unexpected UI control metadata');
    return { response, ...(metadata === undefined ? {} : { metadata }) };
  }

  /** Renderer requests for Harness VM operations use the same session/request correlation. */
  async dispatchModUiOperation(value: unknown): Promise<UiClientOperationResponse> {
    const operation = validateModUiOperation(value);
    const result = await this.requestModUiResult((request_id) => ({
      type: 'ui_client_operation', request_id, operation_json: JSON.stringify(operation),
    }));
    if (result.error !== undefined) {
      if (result.response_json !== undefined || result.metadata_json !== undefined) throw new Error('UI operation result mixed error and response fields');
      throw new Error(result.error);
    }
    if (result.response_json === undefined || result.metadata_json !== undefined) throw new Error('invalid UI operation response envelope');
    return validateUiClientOperationResponseJson(operation, result.response_json);
  }

  private requestModUiResult(
    commandFor: (requestId: string) => ClientCommand,
  ): Promise<Extract<ClientEvent, { type: 'ui_control_result' }>> {
    if (this.outstandingModUiRequests < MAX_OUTSTANDING_MOD_UI_REQUESTS) return this.sendModUiRequest(commandFor);
    if (this.queuedModUiRequests.length >= 64) return Promise.reject(new Error('Mod UI request backlog is full.'));
    return new Promise((resolve, reject) => {
      this.queuedModUiRequests.push({ send: () => this.sendModUiRequest(commandFor).then(resolve, reject), reject });
    });
  }

  private sendModUiRequest(
    commandFor: (requestId: string) => ClientCommand,
  ): Promise<Extract<ClientEvent, { type: 'ui_control_result' }>> {
    this.outstandingModUiRequests += 1;
    const requestId = randomUUID();
    const response = this.pendingModUiRequests.request(this.sessionId, requestId, 30_000);
    try {
      this.requireClient().sendCommand(commandFor(requestId));
    } catch (error) {
      this.pendingModUiRequests.reject(
        this.sessionId,
        requestId,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    const settle = (): void => {
      this.outstandingModUiRequests -= 1;
      this.queuedModUiRequests.shift()?.send();
    };
    response.then(settle, settle);
    return response;
  }

  private assertModeReadyForSlashCommand(): void {
    if (this.draftModeRestorationRequired) {
      throw new Error('Wait for the conversation mode to be ready before sending a command.');
    }
  }

  async branchSession(messageUuid: string): Promise<{ sessionId: string; transcriptPath: string }> {
    const client = this.requireClient();
    const mode = this.sessionMode, generation = this.generation;
    if (!mode || !this.remoteActionReady || this.turnActive) throw new Error('Wait for the conversation to finish before branching.');
    const result = await client.branchSession(this.sessionId, messageUuid, mode);
    if (this.client !== client || this.generation !== generation || this.disposed || this.sessionMode !== mode) {
      throw new Error('The branch source changed.');
    }
    return result;
  }

  /** Capture one read-only summary from this runtime without interrupting its turn. */
  prepareSessionHandoff(requestId: string, targetMode: RuntimeSessionMode, signal: AbortSignal, retry = false): Promise<Extract<ClientEvent, { type: 'session_handoff_prepared' }>> {
    const client = this.requireClient();
    this.opts.consent?.assert(this.aiRoute());
    const generation = this.generation;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, result?: Extract<ClientEvent, { type: 'session_handoff_prepared' }>) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', cancel);
        this.pendingHandoffFailures.delete(onInterrupted);
        client.off('event', onEvent);
        client.off('close', onClose);
        if (error) reject(error); else resolve(result!);
      };
      const cancel = () => {
        try { client.sendCommand({ type: 'cancel_session_handoff', request_id: requestId }); } catch { /* already disconnected */ }
        finish(new Error('Handoff cancelled.'));
      };
      const onClose = () => finish(new Error('The source connection closed during handoff.'));
      const onInterrupted = (error: Error) => finish(error);
      const onEvent = (event: ClientEvent) => {
        if (client !== this.client || generation !== this.generation) return;
        if ((event.type !== 'session_handoff_prepared' && event.type !== 'session_handoff_failed') || event.request_id !== requestId) return;
        if (event.type === 'session_handoff_failed') finish(new Error(event.message));
        else if (event.source_session_id !== this.sessionId || event.source_mode !== this.sessionMode || event.target_mode !== targetMode) {
          finish(new Error('Handoff source or target did not match.'));
        } else finish(undefined, event);
      };
      client.on('event', onEvent);
      client.on('close', onClose);
      this.pendingHandoffFailures.add(onInterrupted);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) { cancel(); return; }
      void this.dispatchCommand(retry ? { type: 'retry_session_handoff', request_id: requestId }
        : { type: 'prepare_session_handoff', request_id: requestId, target_mode: targetMode }).catch((error: unknown) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /**
   * Validate a renderer command and forward it to the engine. SECURITY:
   * `set_permission_mode: bypassPermissions` is gated behind explicit,
   * persisted acceptance (a blocking main-process dialog, shown once) — it is
   * NEVER one-click. A decline (or no confirmer wired) throws and the command
   * never reaches the engine; the renderer's mode display reads the engine's
   * actual (unchanged) mode, so nothing to revert.
   */
  async dispatchCommand(command: unknown, source?: PromptSource, authorize?: () => void): Promise<void> {
    if (this.changingWorkspace) throw new Error('This chat’s directory is being changed.');
    if (this.changingSessionAccount) throw new Error('Session account change in progress.');
    if (this.resumeOperationInProgress) throw new Error('This chat is being resumed.');
    if (this.ownedSessionResumeRequired) throw new Error('Resume this chat before sending another command.');
    if (this.archiving) throw new Error('This chat is being archived.');
    const input = validateClientCommand(command, this.activeWorkspace, this.sideCommands);
    const usesSkills = ['run_slash_command', 'side_chat_create', 'side_chat_submit', 'task_message', 'send_prompt', 'send_audio_prompt', 'force_compact'].includes(input.type);
    if (this.opts.consent && usesSkills) {
      const side = input.type === 'side_chat_submit' ? JSON.parse(input.command_json) : undefined;
      const needsConsent = input.type === 'side_chat_create' ? !!input.initial_input :
        !side || ['send_prompt', 'run_slash_command', 'answer_ask_user_question', 'approve_permission', 'force_compact'].includes(side.type);
      if (needsConsent) {
        await this.prepareAiConsent();
        authorize?.();
        this.opts.consent.assert(this.aiRoute());
      }
    }
    if (usesSkills && this.reconcileBot && this.needsBotReconciliation) {
      return this.prepareTurn('turn_id' in input ? validateOptionalTurnId(input.turn_id) : undefined, check =>
        this.dispatchPreparedCommand(input, usesSkills, source, authorize, check));
    }
    return this.dispatchPreparedCommand(input, usesSkills, source, authorize);
  }

  private async dispatchPreparedCommand(input: ReturnType<typeof validateClientCommand>, usesSkills: boolean,
    source?: PromptSource, authorize?: () => void, checkCancellation?: () => void): Promise<void> {
    const sideRequest = input.type.startsWith('side_chat_') && input.type !== 'side_chat_list';
    const owner = sideRequest ? this.opts.sideChatStorage?.account() : undefined;
    if (sideRequest) this.admittedSideOwner = owner;
    const ownerEpoch = this.sideOwnerEpoch;
    const checkOwner = () => {
      if (sideRequest && (ownerEpoch !== this.sideOwnerEpoch || owner !== this.opts.sideChatStorage?.account())) {
        throw new Error('Side Chat account changed. Reopen this conversation.');
      }
    };
    const checkSkills = () => {
      checkCancellation?.();
      if (!usesSkills) return;
      if (this.accountDeliveryPending) this.refreshAccountSkills();
      if (this.reconcileBot && this.needsBotReconciliation) throw new Error('Bot settings changed while preparing the command.');
    };
    if (checkCancellation) await this.verifyBotAdmission();
    checkOwner();
    checkSkills();
    const checkDesktop = () => {
      if (this.desktopTurn && ['run_slash_command', 'set_permission_mode', 'side_chat_submit', 'side_chat_create', 'task_message', 'start_realtime_audio'].includes(input.type))
        throw new Error('Stop desktop assistance before changing this session');
    };
    checkDesktop();
    if (input.type === 'run_slash_command' && /^\/(?:clear|reset|new)(?:\s|$)/.test(input.raw)) {
      throw new Error('Start a new chat using the desktop session controls.');
    }
    // A slash result or subsequent turn must identify the command whose cache
    // lease it settles, including callers that omitted the optional turn id.
    const validated = input.type === 'run_slash_command' && input.turn_id == null
      ? { ...input, turn_id: randomHostTurnId() }
      : input;
    if (this.draftModeRestorationRequired) throw new Error('Wait for the conversation mode to be ready before sending a command.');
    if (validated.type === 'run_slash_command') this.assertModeReadyForSlashCommand();
    if (validated.type === 'side_chat_submit') {
      const child = JSON.parse(validated.command_json);
      if (child.type === 'set_permission_mode') {
        const mode = validateClientCommand(child);
        if (mode.type === 'set_permission_mode' && mode.mode === 'bypassPermissions') {
          if (!await this.opts.confirmBypassPermissions?.()) throw new Error('Bypass Permissions mode was not accepted');
          authorize?.();
        }
      }
    }
    if (validated.type.startsWith('side_chat_')) {
      if ((!this.ownedTranscriptPath || this.sessionHasHistory || this.recoveredLiveConnection) &&
        !this.needsSessionResume && !this.resumeOperationInProgress &&
        (validated.type === 'side_chat_create' || validated.type === 'side_chat_list')) await this.openSavedSides();
      checkOwner();
      checkDesktop();
      checkSkills();
      if (this.savedSidesOwner !== undefined && this.opts.sideChatStorage?.account() !== this.savedSidesOwner)
        throw new Error('Side Chat account changed. Reopen this conversation.');
      const client = this.requireClient();
      if ((validated.type === 'side_chat_get' || validated.type === 'side_chat_end')
          && this.failedSideRestores.has(validated.side_id)) {
        const id = validated.side_id;
        if (validated.type === 'side_chat_get') {
          await this.sideChatRecovery.retry(id, command => client.sendCommand(command));
        } else {
          this.sideChatRecovery.discard(id);
          this.failedSideRestores.delete(id);
          this.clearSideWork(id);
          this.broadcastClientEvent({ type: 'side_chat_ended', side_id: id });
        }
        this.notifyActivityChanged();
        return;
      }
      if (validated.type === 'side_chat_end') this.sideChatRecovery.requestEnd(validated.side_id);
      if (validated.type === 'side_chat_create') {
        if (validated.initial_input) this.opts.consent?.assert(this.aiRoute());
        this.pendingSideCreates.add(validated.request_id);
      }
      if (validated.type === 'side_chat_submit') {
        const child = JSON.parse(validated.command_json);
        if (['answer_ask_user_question', 'approve_permission', 'force_compact'].includes(child.type))
          this.opts.consent?.assert(this.aiRoute());
        if (child.type === 'send_prompt' || child.type === 'run_slash_command') {
          this.assertTurnStartAllowed();
          this.pendingSideWork.set(validated.request_id, { side: validated.side_id, turn: child.turn_id });
        }
      }
      try { client.sendCommand(validated); } catch (error) {
        if (validated.type === 'side_chat_end') this.sideChatRecovery.cancelEnd(validated.side_id);
        if (validated.type === 'side_chat_create') this.pendingSideCreates.delete(validated.request_id);
        if (validated.type === 'side_chat_submit') this.pendingSideWork.delete(validated.request_id);
        throw error;
      }
      this.notifyActivityChanged();
      return;
    }
    if (validated.type === 'cron_manage') {
      await this.sendCronCommand(validated);
      return;
    }
    if ((validated.type === 'set_model' || validated.type === 'run_slash_command') && this.pendingModelSwitch) throw new Error('A model switch is already in progress.');
    assertCommandAllowedDuringTurn(validated, this.turnActive);
    if (validated.type === 'set_plan_mode') {
      authorize?.();
      return this.applyPlanMode(validated.enabled);
    }
    if (this.pendingPlanSwitch && (validated.type === 'run_slash_command' || validated.type === 'send_audio_prompt')) {
      throw new Error('Wait for the Plan change to finish.');
    }
    let fusion: ReturnType<typeof fusionInvocation> = null;
    if (FUSION_AVAILABLE && validated.type === 'run_slash_command') {
      try { fusion = fusionInvocation(validated.raw); }
      catch (cause) {
        this.recordFusionPreparationFailure(validated, cause, source);
        return;
      }
    }
    if (validated.type === 'run_slash_command' && fusion
      && (this.opts.resolveProviderAccounts)) {
      const generation = this.generation;
      const client = this.requireClient();
      const token = Symbol('fusion credential hydration');
      let pinnedRaw = validated.raw;
      this.pendingPromptHydrations.set(token, undefined);
      this.notifyActivityChanged();
      try {
        try {
          const selection = await this.resolveFusionStrategy(fusion.strategy);
          if (!this.pendingPromptHydrations.has(token) || generation !== this.generation || client !== this.client) {
            throw new Error('Fusion credential loading was interrupted.');
          }
          // Bare --models entries belong to the conversation's actual profile.
          // Its qualified listing is authoritative even when the selected model
          // was supplied as an alias or an unqualified id.
          const parent = fusion.models?.some((model) => !model.includes(':'))
            ? await this.scheduledModelCatalog() : undefined;
          if (!this.pendingPromptHydrations.has(token) || generation !== this.generation || client !== this.client) {
            throw new Error('Fusion credential loading was interrupted.');
          }
          await this.refreshProviderAccounts();
          if (parent && (await this.scheduledModelCatalog()).current !== parent.current) {
            throw new Error('The conversation model changed while preparing Fusion; submit the command again.');
          }
          if (this.archiving || !this.pendingPromptHydrations.has(token) || generation !== this.generation || client !== this.client) {
            throw new Error('Fusion credential loading was interrupted.');
          }
          pinnedRaw = pinFusionStrategy(validated.raw, selection);
        } catch (cause) {
          // Keep failures in the originating session. Cancellation and external
          // restarts invalidate ownership; they must never publish into a new one.
          if (this.disposed || this.archiving || !this.pendingPromptHydrations.has(token)
            || generation !== this.generation || client !== this.client) throw cause;
          this.assertModeReadyForSlashCommand();
          this.recordFusionPreparationFailure(validated, cause, source);
          return;
        }
        this.assertModeReadyForSlashCommand();
        checkSkills();
        authorize?.();
        this.sendTrackedSlashCommand(client, { ...validated, raw: pinnedRaw });
        this.commitFusionHistory(validated);
        this.journalSlashCommand(validated, source);
      } finally {
        this.pendingPromptHydrations.delete(token);
        this.notifyActivityChanged();
      }
      return;
    }
    // Preserve slash hook provenance and confirm the actual model before saving.
    if (validated.type === 'run_slash_command' && this.opts.onModelSelected) {
      const model = /^\/model\s+([\s\S]+)$/.exec(validated.raw.trim())?.[1]?.trim();
      if (model) return this.switchModel(model, { slashCommand: validated, authorize, source });
    }
    if (validated.type === 'set_permission_mode' && validated.mode === 'bypassPermissions') {
      const accepted = (await this.opts.confirmBypassPermissions?.()) ?? false;
      checkDesktop();
      if (!accepted) {
        throw new Error('Bypass Permissions mode was not accepted');
      }
    }
    if (validated.type === 'set_model' && (this.opts.resolveProviderAccounts || this.opts.onModelSelected)) {
      return this.switchModel(validated.model, { source, authorize });
    }
    if (validated.type === 'set_permission_mode' && (this.opts.getSavedPermissionMode || this.opts.onPermissionModeSelected)) {
      return this.applyPermissionMode(validated.mode, true);
    }
    if (validated.type === 'set_fast_mode' && (this.opts.getSavedFastMode || this.opts.onFastModeSelected)) {
      return this.applyFastMode(validated.enabled, true);
    }
    if (validated.type === 'run_slash_command') this.assertModeReadyForSlashCommand();
    checkSkills();
    authorize?.();
    const client = this.requireClient();
    if (['force_compact', 'task_message', 'send_prompt', 'send_audio_prompt', 'start_realtime_audio'].includes(validated.type))
      this.assertTurnStartAllowed();
    if (validated.type === 'record_prompt_suggestion_submission') this.opts.consent?.assert(this.aiRoute());
    if (validated.type === 'force_compact') {
      if (this.pendingCompaction) return;
      this.setCompactionActive(true);
      try { client.sendCommand(validated); }
      catch (error) { this.setCompactionActive(false); throw error; }
    } else if (validated.type === 'run_slash_command') this.sendTrackedSlashCommand(client, validated);
    else client.sendCommand(validated);
    this.commitFusionHistory(validated);
    this.journalSlashCommand(validated, source);
  }

  private commitFusionHistory(command: ClientCommand): void {
    if (command.type !== 'run_slash_command' || !/^\/fusion(?:\s|$)/i.test(command.raw.trim())) return;
    this.sessionHasHistory = true;
    if (!this.sessionIdentityCommitted && this.opts.onFirstPromptSent?.() !== false) {
      this.sessionIdentityCommitted = true;
      this.draftSessionMode = undefined;
    }
  }

  private recordFusionPreparationFailure(command: Extract<ClientCommand, { type: 'run_slash_command' }>, cause: unknown, source?: PromptSource): void {
    const error = cause instanceof Error ? cause.message : String(cause);
    this.requireClient().sendCommand({ type: 'fusion_admin', command: {
      action: 'record_failure', payload_json: JSON.stringify({ raw: command.raw, error }),
    } });
    this.commitFusionHistory(command);
    this.journalSlashCommand(command, source);
  }

  private resolveFusionStrategy(strategy?: FusionStrategyRefDto): Promise<FusionStrategySelectionDto> {
    const client = this.requireClient();
    const generation = this.generation;
    const operationId = ++this.nextFusionResolutionId;
    return new Promise((resolveSelection, reject) => {
      const finish = (error?: Error, selection?: FusionStrategySelectionDto) => {
        clearTimeout(timer);
        client.off('event', onEvent);
        if (error) reject(error);
        else if (selection) resolveSelection(selection);
      };
      const onEvent = (event: ClientEvent) => {
        if (event.type !== 'fusion_strategy_resolved' || event.operation_id !== operationId) return;
        if (generation !== this.generation || client !== this.client || this.disposed || this.archiving) {
          finish(new Error('Fusion strategy resolution was interrupted.'));
          return;
        }
        if (event.error || !event.selection_json) {
          finish(new Error(event.error || 'Choose a Fusion strategy before running.'));
          return;
        }
        try {
          const selection = JSON.parse(event.selection_json) as FusionStrategySelectionDto;
          if (!selection.reference || !['user', 'project', 'local'].includes(selection.reference.scope)
            || typeof selection.reference.id !== 'string' || typeof selection.revision !== 'string'
            || !selection.config || typeof selection.config !== 'object' || Array.isArray(selection.config)) {
            throw new Error('Invalid resolved Fusion strategy.');
          }
          finish(undefined, selection);
        } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      };
      const timer = setTimeout(() => finish(new Error('Fusion strategy resolution timed out.')), 10_000);
      client.on('event', onEvent);
      try { client.sendCommand({ type: 'fusion_admin', command: {
        action: 'resolve_strategy', operation_id: operationId, payload_json: JSON.stringify({ strategy }),
      } }); } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  private nextFusionResolutionId = Date.now();

  private async ensureModelProviderCredential(_model: string): Promise<void> {
    if (this.opts.resolveProviderAccounts) await this.refreshProviderAccounts();
  }

  private changingSessionAccount = false;
  private accountSnapshot?: ProviderAccountSnapshot;
  private appliedAccount?: { client: BridgeClient; selection: string };

  sessionAccountState(): SessionAccountState {
    const choice = this.opts.sessionAccounts?.get({ projectPath: this.projectPath, sessionId: this.sessionId });
    const route = this.usageRoute;
    const latest = route?.generation === this.generation && route.sessionId === this.sessionId ? route.selection : undefined;
    const model = this.remoteModel;
    const lastUsed = latest?.selectedAccountId && latest.identityGeneration !== null && model &&
      (latest.model === model || latest.model === model.slice(model.indexOf('/') + 1))
      ? { accountId: latest.selectedAccountId, identityGeneration: latest.identityGeneration } : undefined;
    return { choice, lastUsed };
  }

  async changeSessionAccount(input: unknown, authorize: () => void): Promise<void> {
    const preferences = this.opts.sessionAccounts;
    const model = this.remoteModel;
    if (!model || !preferences || !this.opts.resolveProviderAccounts || this.state.status !== 'connected'
        || this.turnActive || this.pendingCompaction || this.archiving || this.resumeOperationInProgress) {
      throw new Error('Session is not ready to change accounts.');
    }
    const client = this.requireClient();
    const generation = this.generation;
    const assertCurrent = () => {
      authorize();
      if (generation !== this.generation || client !== this.client || this.disposed || this.archiving)
        throw new Error('Session account change interrupted.');
    };
    this.changingSessionAccount = true;
    // Invalidate pending checks immediately, even when switching between
    // two keys on the same model (there may be no model_changed event).
    this.audioContextLifetime.abort();
    this.notifyActivityChanged();
    try {
      // Reordering existing subscriptions changes no credentials. The runtime
      // checks the directory revision and validates the selection before ack.
      const cached = this.accountSnapshot;
      const request = input as Partial<SessionAccountRequest> | null;
      const reorder = cached && !this.providerAccountsRefresh && !this.sessionAccountState().choice?.pinned
        && request?.pinned === null && request.targetModel === undefined && request.model === model
        && request.storeScope === cached.storeScope && request.configRevision === cached.configRevision
        && Array.isArray(request.order) && request.order.length > 0
        && modelBinding(model) === 'openai-chatgpt'
        && resolveSessionAccount(model, cached, input).model === model;
      if (!reorder) await this.refreshProviderAccounts(true);
      assertCurrent();
      const snapshot = this.accountSnapshot;
      if (!snapshot || this.remoteModel !== model) throw new Error('Model or account directory changed.');
      const next = resolveSessionAccount(model, snapshot, input);
      const previous = this.sessionAccountState().choice;
      try {
        await this.applySessionAccount(client, generation, snapshot, next.choice);
        assertCurrent();
        if (this.remoteModel !== model) throw new Error('Session model changed.');
        if (model !== next.model) {
          await this.switchModel(next.model, { persist: false, hydrateCredentials: false, authorize: assertCurrent });
          assertCurrent();
        }
        preferences.save({ sessionId: this.sessionId, projectPath: this.projectPath }, next.model, next.choice);
        this.usageRoute = undefined;
      } catch (error) {
        if (client === this.client && generation === this.generation && !this.disposed && !this.archiving) {
          if (this.remoteModel === next.model && model !== next.model)
            await this.switchModel(model, { persist: false, hydrateCredentials: false });
          await this.applySessionAccount(client, generation, snapshot, previous);
        }
        throw error;
      }
    } finally {
      this.changingSessionAccount = false;
      if (client === this.nativeMediaClient && client === this.client && generation === this.generation && !this.disposed) {
        this.requestAudioSessionContext(client, generation);
      }
      this.notifyActivityChanged();
    }
  }

  private async applySessionAccount(client: BridgeClient, generation: number, snapshot: ProviderAccountSnapshot,
    choice?: SessionModelAccount): Promise<void> {
    // Only identities travel over the private command channel. The registry,
    // credential slots and global provider order are never edited here.
    const order = choice?.order.filter(item => snapshot.accounts.some(account =>
      account.enabled && sameAccount(account, item) && account.executionBindingId === choice.executionBindingId)) ?? [];
    const selection = choice && (choice.pinned || order.length) ? { ...choice, order } : null;
    const key = JSON.stringify(selection);
    const known = this.appliedAccount?.client === client ? this.appliedAccount.selection : 'null';
    if (known === key) return;
    this.appliedAccount = { client, selection: 'unknown' };
    await this.sendProviderAccountUpdate(client, generation, {
      action: 'set_session_account', request_json: JSON.stringify({ action: 'set_session_account', expectedRevision: snapshot.configRevision, selection }),
    });
    this.appliedAccount = { client, selection: key };
    if (!this.changingSessionAccount && client === this.nativeMediaClient && client === this.client &&
        generation === this.generation && !this.disposed) {
      this.requestAudioSessionContext(client, generation);
    }
  }

  private nextProviderAccountsOperation = Date.now();
  private usageStoreScope?: string;
  private releaseDailyUsage?: () => void;
  private setUsageStoreScope(scope?: string): void {
    if (this.usageStoreScope === scope) return;
    this.releaseDailyUsage?.();
    this.releaseDailyUsage = scope ? this.opts.retainDailyUsage?.(scope, this.sessionId) : undefined;
    this.usageStoreScope = scope;
  }
  private usageBaseline = false;
  private accountBindings = new Set<string>();
  private providerAccountsRefresh?: { client: BridgeClient; generation: number; promise: Promise<void> };
  refreshProviderAccounts(force = false): Promise<void> {
    if (this.state.status !== 'connected' || !this.opts.resolveProviderAccounts) return Promise.resolve();
    const client = this.requireClient();
    const generation = this.generation;
    const pending = this.providerAccountsRefresh;
    if (pending?.client === client && pending.generation === generation) {
      if (!force) return pending.promise;
      // A credential mutation must observe a read admitted after that change,
      // even when an earlier background warmup is still in flight.
      return pending.promise.catch(() => undefined).then(() => {
        if (generation !== this.generation || client !== this.client || this.disposed) throw new Error('Account update interrupted.');
        return this.refreshProviderAccounts();
      });
    }
    const promise = this.loadProviderAccounts(client, generation).finally(() => {
      if (this.providerAccountsRefresh?.promise === promise) this.providerAccountsRefresh = undefined;
    });
    this.providerAccountsRefresh = { client, generation, promise };
    return promise;
  }

  private async loadProviderAccounts(client: BridgeClient, generation: number): Promise<void> {
    const launch = await this.opts.resolveProviderAccounts?.();
    if (!launch) {
      if (this.changingSessionAccount || this.sessionAccountState().choice?.pinned) throw new Error('Account directory unavailable.');
      return;
    }
    if (generation !== this.generation || client !== this.client || this.disposed) throw new Error('Account update interrupted.');
    void this.decisionToolBridge?.refreshConfiguration(launch.providerAccounts);
    for (const account of launch.providerAccounts.accounts) this.accountBindings.add(account.executionBindingId);
    await this.sendProviderAccountUpdate(client, generation, { action: 'inject_credentials',
      request_json: JSON.stringify(launch.providerAccounts), credential: JSON.stringify(launch.providerAccountCredentials) });
    if (generation !== this.generation || client !== this.client || this.disposed) throw new Error('Account update interrupted.');
    const nextScope = launch.providerAccounts.storeScope;
    const previousScope = this.usageStoreScope;
    this.setUsageStoreScope(nextScope);
    // The engine retains cumulative costs across credential store changes.
    if (previousScope && previousScope !== nextScope && this.lastKnownCost?.by_account) {
      this.opts.onDailyUsage?.(nextScope, this.sessionId, this.lastKnownCost.by_account, 'seed');
    }
    this.accountSnapshot = launch.providerAccounts;
    if (!this.changingSessionAccount) {
      await this.applySessionAccount(client, generation, launch.providerAccounts, this.sessionAccountState().choice);
    }
  }

  private async sendProviderAccountUpdate(client: BridgeClient, generation: number,
    command: Pick<Extract<ClientCommand, { type: 'provider_accounts' }>, 'action' | 'request_json' | 'credential'>): Promise<void> {
    const operationId = ++this.nextProviderAccountsOperation;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); client.off('event', onEvent); error ? reject(error) : resolve(); };
      const onEvent = (event: ClientEvent) => {
        if (event.type !== 'provider_accounts_updated' || event.operation_id !== operationId) return;
        if (generation !== this.generation || client !== this.client) { finish(new Error('Account update interrupted.')); return; }
        finish(event.error ? new Error('Provider account runtime update failed.') : undefined);
      };
      const timer = setTimeout(() => finish(new Error('Provider account runtime update timed out.')), 30_000);
      client.on('event', onEvent);
      try { client.sendCommand({ type: 'provider_accounts', operation_id: operationId, ...command }); }
      catch { finish(new Error('Provider account runtime update failed.')); }
    });
  }

  /** Remember a host-verified selection when reusing a connected runtime. */
  rememberTranscriptSelection(transcriptPath: string | undefined): void {
    this.ownedTranscriptPath = transcriptPath;
  }

  /** Resume the one session owned by this runtime and wait for engine proof. */
  resumeOwnedSession(transcriptPath?: string, onPreview?: (event: Extract<ClientEvent, { type: 'session_resumed' }>) => void): Promise<void> {
    if (this.resumeOperationInProgress) return Promise.reject(new Error('session resume is already pending'));
    this.ownedSessionResumeRequired = true;
    const client = this.requireClient();
    const generation = this.generation;
    const selectedPath = transcriptPath ?? this.ownedTranscriptPath;
    let selectedResponse: ReturnType<BridgeClient['resumeSessionFromTranscript']> | undefined;
    this.resumeOperationInProgress = true;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.currentResumeOwner() === pending && (this.pendingInteractions > 0 || this.permissionScopeChecks.size > 0 || pending.activeTools.size > 0)) {
          timer.refresh();
          return;
        }
        this.rejectPendingSessionResume(new Error(`timed out resuming session ${this.sessionId}`), pending);
      }, this.opts.sessionResumeTimeoutMs ?? 15_000);
      timer.unref();
      const pending: PendingSessionResume = {
        sessionId: this.sessionId,
        generation,
        client,
        sessionResumed: false,
        responseReceived: !selectedPath,
        controller: new AbortController(),
        activeTools: new Set(),
        hydrationStarted: false,
        resolve,
        reject,
        timer,
      };
      this.pendingSessionResume = pending;
      this.notifyActivityChanged();
      try {
        if (selectedPath) {
          if (!this.sessionMode) throw new Error('The session mode is unavailable.');
          if (onPreview && typeof client.captureColdResumePreview === 'function') {
            // The private read is sent first so it can borrow the cold capture.
            // Neither its result nor its failure delays the selected resume.
            void client.captureColdResumePreview(this.sessionId, selectedPath, this.sessionMode, pending.controller.signal)
              .then(event => {
                if (this.currentResumeOwner() === pending && !pending.sessionResumed
                  && event.session_id === pending.sessionId && event.mode === this.sessionMode) onPreview(event);
              }).catch(() => undefined);
          }
          selectedResponse = client.resumeSessionFromTranscript(this.sessionId, selectedPath, this.sessionMode,
            pending.controller.signal, this.opts.envelopeEvents === true);
          void selectedResponse.then(result => {
            if (this.currentResumeOwner() !== pending) return;
            if (result?.historyBefore) pending.historyBefore = { uuid: result.historyBefore };
            if (result?.historyOverview) pending.historyOverview = historyOverview(result.historyOverview);
            pending.responseReceived = true;
            pending.replayAfterResponse?.();
            pending.replayAfterResponse = undefined;
            this.completePendingSessionResumeIfReady();
          }).catch((error: unknown) => {
            this.rejectPendingSessionResume(error instanceof Error ? error : new Error(String(error)), pending);
          });
        } else {
          if (!this.sessionMode) throw new Error('The session mode is unavailable.');
          client.sendCommand({ type: 'resume_session', session_id: this.sessionId, expected_mode: this.sessionMode,
            cwd: this.projectPath || this.activeWorkspace });
        }
      } catch (error) {
        this.rejectPendingSessionResume(error instanceof Error ? error : new Error(String(error)), pending);
      }
    }).then(async () => {
      if (selectedResponse) await selectedResponse;
      const assertCurrent = () => {
        if (generation !== this.generation || client !== this.client || this.disposed) throw new Error('session resume was interrupted');
      };
      assertCurrent();
      this.ownedTranscriptPath = selectedPath;
      await this.restoreModel();
      assertCurrent();
      if (this.remountControls) await this.restoreRemountControls();
      else {
        await this.restorePermissionMode();
        assertCurrent();
        await this.restoreFastMode();
      }
      assertCurrent();
      this.ownedSessionResumeRequired = false;
      this.confirmedTranscript = selectedPath ? { generation, path: selectedPath } : undefined;
      void this.openSavedSides().catch(() => this.diagnostics.add('warn', 'host', 'Side Chat owner unavailable'));
    }).finally(() => {
      this.resumeOperationInProgress = false;
      this.notifyActivityChanged();
    });
  }

  private completePendingSessionResumeIfReady(): void {
    const pending = this.pendingSessionResume;
    if (!pending?.sessionResumed || !pending.responseReceived || !pending.model || pending.hydrationStarted
      || pending.activeTools.size > 0 || this.pendingInteractions > 0 || this.permissionScopeChecks.size > 0) return;
    pending.hydrationStarted = true;
    // The engine has proved the selected transcript and model. Account
    // hydration runs independently and is awaited by credential consumers.
    this.resolvePendingSessionResume(pending);
  }

  async restoreOwnedSessionIfNeeded(): Promise<void> {
    if (this.sessionHasHistory || this.ownedSessionResumeRequired) {
      if (!this.ownedTranscriptPath) throw new Error('Choose the exact transcript source before recovering this chat.');
      await this.resumeOwnedSession(this.ownedTranscriptPath);
    }
  }

  private async restoreDraftSessionModeIfNeeded(): Promise<void> {
    if (!this.draftModeRestorationRequired || this.draftSessionMode === undefined) return;
    // Boot creates or restores the owner under the transcript writer lease.
    // The confirmation only reads it; a conversation never changes mode.
    const client = this.requireClient(), generation = this.generation, mode = this.draftSessionMode;
    await this.requestDraftModeSnapshot();
    if (client !== this.client || generation !== this.generation || mode !== this.draftSessionMode || this.disposed) {
      throw new Error('Draft mode restoration was interrupted.');
    }
    // A boot-owned new UUID has no native NewSession event. Publish its verified
    // empty base before prompt admission; reconnects and saved sources cannot
    // manufacture this baseline or replace an existing transcript.
    if (this.freshOwnedReplay?.client === client && this.freshOwnedReplay.generation === generation
      && this.state.status === 'connected' && this.replayEvents.length === 0 && this.promptJournal.length === 0
      && !this.sessionHasHistory && !this.sessionIdentityCommitted && !this.ownedSessionResumeRequired && !this.ownedTranscriptPath) {
      this.broadcastClientEvent({ type: 'session_started', session_id: this.sessionId, mode });
      this.freshOwnedReplay = undefined;
    }
    this.draftModeRestorationRequired = false;
    this.notifyActivityChanged();
  }

  private requestDraftModeSnapshot(): Promise<void> {
    if (this.pendingDraftModeSnapshot) return Promise.reject(new Error('A draft mode check is already in progress.'));
    const client = this.requireClient();
    const generation = this.generation;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => pending.fail(new Error('Timed out restoring the draft conversation mode.')), 10_000);
      timer.unref();
      const finish = (error?: Error): void => {
        if (this.pendingDraftModeSnapshot !== pending) return;
        this.pendingDraftModeSnapshot = undefined;
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const pending = { generation, complete: () => finish(), fail: (error: Error) => finish(error) };
      this.pendingDraftModeSnapshot = pending;
      try { client.sendCommand({ type: 'get_context_manifest' }); }
      catch (error) { pending.fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  private resolvePendingSessionResume(pending: PendingSessionResume): void {
    if (this.pendingSessionResume !== pending || pending.sessionId !== this.sessionId
      || pending.generation !== this.generation || pending.client !== this.client || this.disposed) return;
    this.pendingSessionResume = null;
    clearTimeout(pending.timer);
    pending.controller.abort();
    this.clearTurnInteractions(false, 'session');
    this.notifyActivityChanged();
    pending.resolve();
  }

  private rejectPendingSessionResume(error: Error, owner?: PendingSessionResume): void {
    const pending = this.pendingSessionResume;
    if (!pending || (owner && (owner !== pending || owner.generation !== this.generation || owner.client !== this.client))) return;
    this.pendingSessionResume = null;
    clearTimeout(pending.timer);
    pending.controller.abort();
    this.clearTurnInteractions(false, 'session');
    this.notifyActivityChanged();
    pending.reject(error);
  }

  // ── Inline visualizations (see `visualization.ts`) ─────────────────────────

  visualizationMount(
    reference: VisualizationReference,
    theme: VisualizationThemeDto,
    locale: string,
    expanded: boolean,
  ): Promise<VisualizationMountDto | null> {
    return this.requireClient().visualizationMount(this.sessionId, reference, theme, locale, expanded);
  }

  visualizationServe(path: string): Promise<VisualizationServeDto> {
    return this.requireClient().visualizationServe(path);
  }

  visualizationSource(reference: VisualizationReference): Promise<{ title: string; html: string } | null> {
    return this.requireClient().visualizationSource(this.sessionId, reference);
  }

  visualizationWriteState(
    token: string,
    generation: number,
    baseVersion: number,
    modelContent: string,
    privateContent: string,
  ): Promise<VisualizationStateWriteDto> {
    return this.requireClient().visualizationWriteState(token, generation, baseVersion, modelContent, privateContent);
  }

  visualizationUnmount(token: string): Promise<void> {
    return this.requireClient().visualizationUnmount(token);
  }

  /** Whether this runtime can answer visualization requests right now. */
  get visualizationReady(): boolean {
    return this.client !== null;
  }

  /** Serve one private page through this session's bridge. */
  pageServe(id: string, revision: number) {
    return this.requireClient().privatePageServe(id, revision);
  }

  pageSource(id: string, revision: number): Promise<{ title: string; html: string } | null> {
    return this.requireClient().privatePageSource(id, revision);
  }

  private requireClient(allowDisposing = false): BridgeClient {
    if (this.disposing && !allowDisposing) throw new Error('The session is closing.');
    this.refreshAccessState();
    if (!this.activeWorkspaceTrusted) throw new Error('workspace trust is required before using the engine');
    if (!this.client) throw new Error(`bridge client not connected (state=${this.state.status})`);
    return this.client;
  }

  private refreshAccessState(): void {
    const workspace = this.activeWorkspace;
    if (!workspace) {
      this.activeWorkspaceTrusted = false;
      return;
    }
    if (this.opts.accessState) {
      const snapshot = this.opts.accessState();
      const matchesWorkspace = snapshot.workspace === workspace;
      this.activeWorkspaceTrusted = matchesWorkspace && snapshot.trusted;
      return;
    }
    const launch = this.opts.launchConfig();
    if (launch instanceof Promise) return;
    const matchesWorkspace = launch.workspace === workspace;
    this.activeWorkspaceTrusted = matchesWorkspace && launch.trusted;
  }

  private broadcast(channel: string, payload: unknown): void {
    for (const webContents of this.targets.keys()) {
      if (webContents.isDestroyed()) this.targets.delete(webContents);
      else this.sendToWindow(webContents, channel, payload);
    }
  }

  /** Mod UI events always carry a session envelope. */
  private broadcastModUiEvent(channel: string, event: unknown): void {
    const envelope = { sessionId: this.sessionId, event };
    for (const webContents of this.targets.keys()) {
      if (webContents.isDestroyed()) this.targets.delete(webContents);
      else webContents.send(channel, envelope);
    }
  }

  private sendToWindow(webContents: WebContents, channel: string, payload: unknown): void {
    // Prompt receipts already carry sessionId. Preload forwards them directly
    // and the renderer matches the pending row by the top-level turnId.
    const value = this.opts.envelopeEvents && channel !== CH_PROMPT_INCORPORATED
      ? { sessionId: this.sessionId, event: payload }
      : payload;
    webContents.send(channel, value);
  }

  private accountRetry?: NodeJS.Timeout;
  private accountRetryDelay = 1000;
  private accountDeliveryPending = false;
  refreshAccountSkills(): void {
    const owner = this.opts.sideChatStorage?.account();
    if (this.admittedSideOwner !== owner) {
      this.sideOwnerEpoch++;
      this.admittedSideOwner = owner;
    }
    clearTimeout(this.accountRetry);
    const client = this.state.status === 'connected' ? this.client ?? undefined : undefined;
    try {
      this.releasePreviousSideOwner(client);
      if (!client || this.disposing || this.disposed) return;
      this.sendOutstandingSideEnds(client);
      const payload = this.opts.accountSkills?.(this.projectPath, this.sessionId);
      if (payload !== undefined) {
        client.sendCommand({ type: 'skill_admin', command: { action: 'replace_account_skills', payload_json: payload } });
        if (this.pendingBotSkills?.generation === this.generation) void this.readBotSkills();
        this.refreshSideChatCommands();
      }
      this.accountDeliveryPending = false;
      this.accountRetryDelay = 1000;
      if (this.restoreOwner) {
        this.restoreOwner = false;
        void this.openSavedSides().catch(() => this.diagnostics.add('warn', 'host', 'Side Chat owner unavailable'));
      }
    } catch (error) {
      this.accountDeliveryPending = true;
      if (client && !this.disposed && !this.disposing) {
        this.accountRetry = setTimeout(() => {
          if (client !== this.client || this.disposed || this.disposing) return;
          try { this.refreshAccountSkills(); } catch { /* retry uses the latest owner and payload */ }
        }, this.accountRetryDelay);
        this.accountRetry.unref();
        this.accountRetryDelay = Math.min(30_000, this.accountRetryDelay * 2);
      }
      throw error;
    }
  }

  private setState(next: ConnectionState): void {
    const availabilityChanged = (this.state.status === 'connected') !== (next.status === 'connected');
    this.state = next;
    if (availabilityChanged) this.opts.onSkillCatalogChanged?.();
    if (next.status === 'disconnected' || next.status === 'idle') {
      // The server drops its queue on socket close, even when the same
      // process reconnects. Already started turns have left this map.
      const lost = new Set<number>();
      for (const [sequence, prompt] of this.unconsumedReplayPrompts) {
        if (prompt.composer) lost.add(sequence);
      }
      this.removeJournalPrompts(lost);
    }
    if (next.status === 'connected') {
      try { this.refreshAccountSkills(); }
      catch { this.diagnostics.add('warn', 'bridge', 'Account skills could not be loaded.'); }
    }
    if (next.status === 'disconnected' || next.status === 'error' || next.status === 'idle') {
      clearTimeout(this.accountRetry);
      this.finishRealtime(true);
      this.telemetry?.interrupt(next.status === 'error' ? 'error' : 'interrupted');
      this.disconnectedForegroundPending ||= this.activeTurn || this.pendingSlashCommands.size > 0 || this.pendingInteractions > 0 || this.pendingPromptHydrations.size > 0;
      this.pendingDraftModeSnapshot?.fail(new Error('Draft mode restoration was interrupted.'));
      this.pendingPlanSwitch?.finish(new Error('Plan change was interrupted.'));
      this.pendingPermissionSwitch?.fail(new Error('Permission mode change was interrupted.'));
      this.pendingFastModeSwitch?.fail(new Error('Fast mode change was interrupted.'));
      this.pendingModelSwitch?.fail(new Error('Model switch was interrupted.'));
      this.setCompactionActive(false);
      // `runScheduledTurn` sets `activeTurn` by hand and only the
      // `scheduled_run_finished` handler clears it — and that handler needs the
      // pending entry this block is about to delete. Without this the latch
      // stays true forever, which blocks credential writes, Codex login, engine
      // restart and every rewriting git operation.
      if (this.pendingScheduledTurns.size > 0) {
        this.activeTurn = false;
        this.activeTurnGeneration = undefined;
        this.activeTurnId = undefined;
      }
      for (const pending of this.pendingScheduledTurns.values()) pending.reject(new Error('interrupted: Scheduled connection closed.'));
      this.pendingScheduledTurns.clear();
      for (const pending of this.pendingRunBindings.values()) { clearTimeout(pending.timer); pending.reject(new Error('interrupted: Scheduled connection closed.')); }
      this.pendingRunBindings.clear();
    }
    if (
      this.pendingSessionResume
      && (next.status === 'disconnected' || next.status === 'error' || next.status === 'idle')
    ) {
      this.rejectPendingSessionResume(new Error(
        next.status === 'error' ? next.message : `bridge became ${next.status} while resuming the session`,
      ));
    }
    this.diagnostics.add('info', 'host', diagnosticEvent('connection_state', {
      state: next, generation: this.generation, sessionId: this.sessionId, runtimeId: this.runtimeId,
    }));
    this.broadcast(CH_STATE_CHANGED, next);
    if (next.status !== 'connected') this.desktopTurn = undefined;
    this.notifyRemote({ type: 'state', state: next });
    this.notifyActivityChanged();
  }

  private fail(error: unknown): void {
    const message = sanitizeDiagnostic(error);
    this.diagnostics.add('error', 'host', message);
    this.setState({ status: 'error', message });
  }

  private clearPendingConnectionOperations(): void {
    for (const fail of [...this.pendingHandoffFailures]) fail(new Error('Handoff connection interrupted.'));
    const interrupted = new SessionInterruptedError('Mod UI request interrupted.');
    for (const queued of this.queuedModUiRequests.splice(0)) queued.reject(interrupted);
    this.pendingModUiRequests.rejectSession(this.sessionId, interrupted);
    for (const pending of this.pendingCron.values()) { clearTimeout(pending.timer); pending.reject(new Error('Scheduled task connection interrupted.')); }
    this.pendingCron.clear();
    for (const pending of this.pendingScheduledTurns.values()) pending.reject(new Error('Scheduled execution interrupted.'));
    this.pendingScheduledTurns.clear();
    for (const pending of this.pendingRunBindings.values()) { clearTimeout(pending.timer); pending.reject(new Error('Scheduled execution interrupted.')); }
    this.pendingRunBindings.clear();
    this.rejectPendingSessionResume(new Error('session resume was interrupted'));
    this.pendingDraftModeSnapshot?.fail(new Error('Draft mode restoration was interrupted.'));
    this.pendingPlanSwitch?.finish(new Error('Plan change was interrupted.'));
    this.pendingPermissionSwitch?.fail(new Error('Permission mode change was interrupted.'));
    this.pendingFastModeSwitch?.fail(new Error('Fast mode change was interrupted.'));
    this.pendingModelSwitch?.fail(new Error('Model switch was interrupted.'));
    this.setCompactionActive(false);
    this.pendingCredentialSettings?.reject(new Error('Provider settings loading was interrupted.'));
    this.pendingCredentialSettings = undefined;
    this.credentialRoutingSettings = undefined;
    this.pendingPromptHydrations.clear();
    this.clearTurnInteractions(true);

  }

  private bridgeStop?: Promise<void>;

  private stopBridge(): Promise<void> {
    return this.bridgeStop ??= this.teardownBridge().finally(() => { this.bridgeStop = undefined; });
  }

  private async teardownBridge(): Promise<void> {
    this.finishRealtime(true);
    this.replayCheckpointAttempt = undefined;
    this.nativeMediaClient = undefined;
    this.invalidateNativeMediaBinding();
    await this.telemetry?.shutdown();
    this.telemetry = undefined;
    const stoppingGeneration = this.generation;
    ++this.generation;
    await this.teardownAudioGeneration(stoppingGeneration);
    await this.nativeMediaDeviceUpdate;
    const cleanup = Promise.all([...this.retiringNativeMediaDevices].map(async (retired) => {
      try {
        await retired.dispose();
        this.retiringNativeMediaDevices.delete(retired);
      } catch (error) {
        this.diagnostics.add('warn', 'bridge', `native media cleanup remains unacknowledged: ${sanitizeDiagnostic(error)}`);
      }
    }));
    let mediaStopTimer: ReturnType<typeof setTimeout> | undefined;
    const mediaStopped = await Promise.race([
      cleanup.then(() => true),
      new Promise<false>((resolve) => { mediaStopTimer = setTimeout(() => resolve(false), 2_000); mediaStopTimer.unref(); }),
    ]);
    if (mediaStopTimer) clearTimeout(mediaStopTimer);
    if (!mediaStopped) this.diagnostics.add('warn', 'bridge', 'native media cleanup is still awaiting confirmation');
    await this.oauthPersistence;
    if (this.savedSidesLoading) {
      this.savedSidesLoading = undefined;
      this.savedSidesFailed = true;
    }
    this.sideChatRecovery.interrupt();
    this.releasedSideIds.clear();
    this.releasedCreates.clear();
    this.liveSideChats.clear();
    this.pendingSideWork.clear();
    this.runningSides.clear();
    this.compactingSides.clear();
    this.sideInteractions.clear();
    this.sideCommands.clear();
    this.pendingSideCreates.clear();
    this.connectionLockfilePath = null;
    this.clearPendingConnectionOperations();
    this.activeWorkspace = undefined;
    this.activeWorkspaceTrusted = false;
    this.credentialStorageEncrypted = false;
    this.gitActivity.reset();
    this.pendingBotSkills?.finish();
    this.disconnectedForegroundPending = false;
    this.activeTurn = false;
    this.activeTurnGeneration = undefined;
    this.activeTurnId = undefined;
    this.cancellingTurn = false;
    const client = this.client;
    this.disposeDecisionBridge();
    this.client = null;
    const closeClient = (): void => {
      try { client?.close(); } catch { /* a half-open channel can already be closed */ }
    };
    // Windows Node kill() forcibly terminates the process for every signal.
    // Keep the authenticated channel alive until a managed sidecar drains and
    // exits through its existing RequestExit command. External peers are only
    // disconnected; this runtime has no authority to shut them down.
    const ownsProcess = Boolean(this.child || (this.adoptedPid && this.adoptedProcessOwned));
    let requestedExit = false;
    if (client) {
      try {
        client.removeAllListeners();
        if (process.platform === 'win32' && ownsProcess) {
          client.on('error', (error) => this.diagnostics.add('warn', 'host', error));
          client.sendCommand({ type: 'request_exit' });
          requestedExit = true;
        } else closeClient();
      } catch (error) {
        this.diagnostics.add('warn', 'host', error);
        closeClient();
      }
    }

    const stopTimeoutMs = this.opts.stopTimeoutMs ?? (process.platform === 'win32' ? 30_000 : 8_000);
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      child.once('exit', finish);
      if (!requestedExit) {
        try { this.signalChildTree(child, 'SIGINT'); } catch { finish(); return; }
      }
      timer = setTimeout(() => {
        try { this.signalChildTree(child, 'SIGKILL'); } catch { /* already gone */ }
        finish();
      }, stopTimeoutMs);
      timer.unref();
    });
    const adoptedPid = this.adoptedPid;
    const adoptedProcessOwned = this.adoptedProcessOwned;
    this.adoptedPid = null;
    this.adoptedProcessOwned = false;
    if (adoptedPid && adoptedProcessOwned) await this.stopAdoptedBridge(adoptedPid, requestedExit);
    if (requestedExit) closeClient();
    if (!adoptedPid || adoptedProcessOwned) await this.removeLaunchDirectory();
    else this.launchDir = null;
    this.clearPendingSlashCommands();
  }

  private processIsAlive(pid: number): boolean {
    return processIsAlive(pid);
  }

  private async stopAdoptedBridge(pid: number, requestedExit = false): Promise<void> {
    const signal = (value: NodeJS.Signals): boolean => {
      try {
        if (process.platform !== 'win32') process.kill(-pid, value);
        else process.kill(pid, value);
        return true;
      } catch {
        return false;
      }
    };
    if (!requestedExit && !signal('SIGINT')) return;
    const deadline = Date.now() + (this.opts.stopTimeoutMs ?? (process.platform === 'win32' ? 30_000 : 8_000));
    while (this.processIsAlive(pid) && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        timer.unref();
      });
    }
    if (this.processIsAlive(pid)) signal('SIGKILL');
  }

  private signalChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  }

  private async removeLaunchDirectory(): Promise<void> {
    const launchDir = this.launchDir;
    this.launchDir = null;
    if (launchDir) {
      try { await rm(launchDir, { recursive: true, force: true }); } catch (error) { this.diagnostics.add('warn', 'host', error); }
    }
  }

  refreshProviderCatalog(trigger: string): void {
    if (this.disposed || !this.client) return;
    try { this.client.sendCommand({ type: 'refresh_provider_catalog', trigger }); }
    catch (error) { this.diagnostics.add('warn', 'bridge', `catalog refresh: ${sanitizeDiagnostic(error)}`); }
  }

  dispose(options?: { replacing?: boolean }): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposing = true;
    const operation = (async () => {
      if (this.hasActiveMetadata && !await this.waitForMetadataIdle()) {
        this.disposing = false;
        this.disposePromise = undefined;
        throw new Error('The session metadata writer is still active. Try closing again later.');
      }
      if (this.disposed) return;
      clearTimeout(this.accountRetry);
      this.finishRealtime(true);
      this.clearSavedSides();
      this.desiredRunning = false;
      this.cancelAutomaticRecovery();
      this.disposed = true;
      await this.restartChain.catch(() => undefined);
      if (this.opts.envelopeEvents) {
        this.setState({ status: 'disconnected', reason: options?.replacing ? 'session runtime replaced' : SESSION_RUNTIME_DISPOSED_REASON });
      }
      await this.stopBridge();
      this.unsubscribeAudioService?.();
      this.targets.clear();
      this.notifyRemote({ type: 'disposed' });
      this.remoteObservers.clear();
    })().finally(() => this.setUsageStoreScope(undefined));
    this.disposePromise = operation;
    return operation;
  }
}
