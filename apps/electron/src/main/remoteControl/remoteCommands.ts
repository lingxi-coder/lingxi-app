import type { DecisionHost } from '../decision.js';
import { decisionPresets } from '../../shared/decision.js';
import type { DesktopProviderAccounts } from '../provider-accounts.js';
import type { ProviderAccountCommand } from '../../shared/providerAccounts.js';
/**
 * What a viewer may do to a session, one method per RPC. Every parameter is
 * checked here (the viewer is another computer's code), every refusal is a
 * `RemoteRpcError`, and nothing reaches the runtime that the desktop's own UI
 * could not also send, with these restrictions on top:
 *
 * - a permission or question is answered once: whoever comes second finds it
 *   no longer pending (`not_pending`), whether the first was the desktop or
 *   another viewer;
 * - no viewer switches a session to bypassPermissions, or approves a request
 *   that would (`forbidden`), and "always allow" needs an explicit host
 *   setting;
 * - the only slash commands are those in `REMOTE_SLASH_COMMANDS`;
 * - computer access is not here at all: it is granted on the desktop.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { LRUCache } from 'lru-cache';

import type { ImageRefDto, PermissionResponseDto, ReasoningSelectionDto } from '@lingxi/bridge-client';
import {
  RemoteRpcError,
  type Clock,
  type ImageGetResult,
  type ModelsListResult,
  type PromptSendResult,
  type SessionHistoryResult,
} from '@lingxi/bridge-client/remote';

import { REMOTE_SLASH_COMMANDS } from '../../shared/clientCommands.js';
import { isHistoryImageReference, type SessionImagePayload, type SessionImageSize, type TranscriptHistoryCursor, type TranscriptHistoryPage } from '../../shared/sessionHistory.js';
import type { RemoteRuntimeView } from '../bridgeTypes.js';
import { slashRequestEchoes } from '../bridgeEvents.js';
import { isPermissionModeId, sanitizeDiagnostic } from '../host-utils.js';
import { validateImageRefs, validatePrompt } from '../validation.js';
import type { RemoteViewer } from './gateway.js';
import type { RemoteRuntime } from './remoteRuntime.js';
import { baseImageRef, historyPage, mapMessage, parseDataUrl, parseImageRef, remoteBaseOffset, resolveImage } from './snapshot.js';

/** The renderer shows this as a user row, marked as sent from another device. */
export interface RemotePromptEcho {
  sessionId: string;
  turnId: number;
  text: string;
  images: ImageRefDto[];
  origin: 'device';
  deviceName: string;
}

/**
 * Decoding and scaling images, which Electron's `nativeImage` does in
 * production (`nativeImageCodec.ts`); tests supply a fake.
 */
export interface ImageCodec {
  /** The pixel size, or `undefined` if the bytes cannot be decoded. */
  size(bytes: Uint8Array): { width: number; height: number } | undefined;
  /** A copy scaled to the given size and encoded as asked; `undefined` if that is not possible. */
  scale(bytes: Uint8Array, width: number, height: number, encode: { type: 'png' } | { type: 'jpeg'; quality: number }): Uint8Array | undefined;
}

export interface RemoteCommandsDeps {
  providerAccounts?: DesktopProviderAccounts;
  decision?: Pick<DecisionHost, 'command'>;
  authorizeProviderAccounts?: (viewer: RemoteViewer) => boolean;
  /** Whether "always allow" may be given remotely. */
  allowAlwaysAllow(): boolean;
  /** Told after a viewer's prompt has been sent, so the renderer can show it. */
  echo(echo: RemotePromptEcho): void;
  codec?: ImageCodec;
  readHistoryImage?: (runtime: RemoteRuntime, reference: string, size: SessionImageSize, signal?: AbortSignal) => Promise<SessionImagePayload>;
  readHistory?: (runtime: RemoteRuntime, before: TranscriptHistoryCursor, limit: number) => Promise<TranscriptHistoryPage>;
  clock: Clock;
  /** A random integer in 1…2^53−1. */
  randomTurnId?: () => number;
}

export const MAX_PROMPT_IMAGES = 4;
export const IMAGE_GET_MAX_SIDE = 1568;
export const IMAGE_GET_MAX_BYTES = 2 * 1024 * 1024;
const ORIGINAL_IMAGE_CHUNK = 1024 * 1024;
const MAX_ORIGINAL_BASE64 = 28 * 1024 * 1024;
const ORIGINAL_TRANSFER_BYTES = 64 * 1024 * 1024;
const ORIGINAL_TRANSFER_LIMIT = 12;
const ORIGINAL_TRANSFER_IDLE_MS = 15_000;
/** A retry of a prompt with the same `client_request_id` within this long gets the first answer. */
export const IDEMPOTENCY_WINDOW_MS = 5 * 60_000;
export const IDEMPOTENCY_MAX_ENTRIES = 512;
const MAX_HISTORY_LIMIT = 200;
const MAX_ID_CHARS = 128;
const SLASH_COMMAND = /^\/[^\s/]+(?:\s|$)/;
const JPEG_QUALITIES = [85, 70, 55, 40] as const;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function invalid(message: string): RemoteRpcError {
  return new RemoteRpcError('invalid_params', message);
}

function params(value: unknown): Json {
  if (!isObject(value)) throw invalid('params must be an object');
  return value;
}

function requestId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid('invalid request_id');
  return value;
}

function boundedString(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) throw invalid(`invalid ${name}`);
  return value;
}

/** What a runtime refused, in words a viewer can show. */
function refused(error: unknown): RemoteRpcError {
  if (error instanceof RemoteRpcError) return error;
  return invalid(sanitizeDiagnostic(error).slice(0, 300));
}

/** A random 53-bit turn id, never 0. */
function randomTurnIdFromCrypto(): number {
  for (;;) {
    const bytes = randomBytes(8);
    const id = (bytes.readUInt32BE(0) & 0x1fffff) * 2 ** 32 + bytes.readUInt32BE(4);
    if (id > 0) return id;
  }
}

/** Fit an image to the size `image.get` allows, or say it cannot be done. */
export function fitImage(
  codec: ImageCodec | undefined,
  image: { media_type: string; base64: string },
  maxSide = IMAGE_GET_MAX_SIDE,
): { media_type: string; base64: string } {
  const bytes = Buffer.from(image.base64, 'base64');
  const size = codec?.size(bytes);
  const longest = size === undefined ? 0 : Math.max(size.width, size.height);
  if (bytes.length <= IMAGE_GET_MAX_BYTES && (size === undefined || longest <= maxSide)) return image;
  if (codec === undefined || size === undefined) throw new RemoteRpcError('internal', 'the image is too large to send');
  const factor = longest > maxSide ? maxSide / longest : 1;
  const width = Math.max(1, Math.round(size.width * factor));
  const height = Math.max(1, Math.round(size.height * factor));
  const attempts: Array<{ type: 'png' } | { type: 'jpeg'; quality: number }> = [
    ...(image.media_type === 'image/png' ? [{ type: 'png' } as const] : []),
    ...JPEG_QUALITIES.map((quality) => ({ type: 'jpeg', quality }) as const),
  ];
  for (const encode of attempts) {
    const scaled = codec.scale(bytes, width, height, encode);
    if (scaled !== undefined && scaled.length <= IMAGE_GET_MAX_BYTES) {
      return { media_type: encode.type === 'png' ? 'image/png' : 'image/jpeg', base64: Buffer.from(scaled).toString('base64') };
    }
  }
  throw new RemoteRpcError('internal', 'the image is too large to send');
}

interface SentPrompt {
  at: number;
  result: Promise<PromptSendResult>;
}

interface OriginalImageTransfer {
  owner: object;
  sessionId: string;
  epoch: string;
  ref: string;
  controller: AbortController;
  data: Promise<{ media_type: string; base64: Buffer }>;
  bytes: number;
  timer?: unknown;
  readers: number;
}

export class RemoteCommands {
  private readonly sent = new Map<string, SentPrompt>();
  private readonly originalImages = new Set<OriginalImageTransfer>();
  private readonly archiveTokens = randomBytes(32);
  private readonly archives = new WeakMap<RemoteRuntime, { epoch: string; cursors: LRUCache<number, TranscriptHistoryCursor>; toolImages: LRUCache<string, string> }>();
  private readonly randomTurnId: () => number;

  constructor(private readonly deps: RemoteCommandsDeps) {
    this.randomTurnId = deps.randomTurnId ?? randomTurnIdFromCrypto;
  }

  /** Dedicated owner RPC; credentials never enter generic command routing. */
  async providerAccounts(viewer: RemoteViewer, raw: unknown): Promise<{ snapshot_json: string }> {
    const authorize = () => {
      if (!viewer.account_uid || !viewer.host_id || !viewer.device_id || !this.deps.authorizeProviderAccounts?.(viewer))
        throw new RemoteRpcError('not_approved', 'Provider account management requires the authenticated Host owner.');
    };
    authorize();
    if (!this.deps.providerAccounts) throw new RemoteRpcError('forbidden', 'Secure provider account management is unavailable on this Host.');
    const input = params(raw);
    if (Object.keys(input).some(key => !['request_json', 'credential'].includes(key))) throw invalid('Invalid provider account parameters.');
    const requestJson = boundedString(input['request_json'], 'request_json', 64 * 1024);
    const credential = input['credential'];
    if (credential !== undefined && (typeof credential !== 'string' || credential.length > 16_384 || credential.includes('\0'))) throw invalid('Invalid provider account credential.');
    let request: Record<string, unknown>;
    try { request = JSON.parse(requestJson); } catch { throw invalid('Invalid provider account request.'); }
    if (!isObject(request) || !Number.isSafeInteger(request.expectedRevision) || (request.expectedRevision as number) < 0) throw invalid('Invalid account revision.');
    if (Object.keys(request).some(key => !['action', 'expectedRevision', 'operationId', 'accountId', 'providerId', 'displayName', 'authKind', 'executionBindingId', 'accountIds', 'enabled', 'allowSubscriptionToMetered'].includes(key))) throw invalid('Invalid provider account request fields.');
    const action = request.action;
    if (['begin_oauth', 'complete_oauth', 'cancel_oauth', 'reconnect'].includes(String(action)) || (action === 'add' && request.authKind === 'oauth'))
      throw new RemoteRpcError('forbidden', 'OAuth browser authorization must be completed on the execution Host.');
    if (!['list', 'add', 'update', 'reorder', 'set_enabled', 'set_credential', 'clear_credential', 'remove', 'logout', 'test', 'set_policy', 'set_additional_openai_models'].includes(String(action))) throw invalid('Unsupported provider account operation.');
    const normalized = { ...request, action: action === 'set_enabled' ? 'enable' : action === 'set_credential' ? 'reconnect' : action === 'clear_credential' ? 'logout' : action } as unknown as ProviderAccountCommand;
    if (normalized.action === 'add' && normalized.authKind !== 'api_key') throw invalid('Unsupported account authentication method.');
    if (action === 'set_credential') {
      const snapshot = await this.deps.providerAccounts.snapshot();
      const target = snapshot.accounts.find(account => account.accountId === normalized.accountId);
      if (!target || target.authKind !== 'api_key') throw new RemoteRpcError('forbidden', 'OAuth browser authorization must be completed on the execution Host.');
      authorize();
    }
    try {
      const snapshot = await this.deps.providerAccounts.command(normalized, credential as string | undefined);
      authorize();
      return { snapshot_json: JSON.stringify(snapshot) };
    } catch (error) {
      if (error instanceof RemoteRpcError) throw error;
      // Native helper errors must not echo request JSON or credential material.
      throw new RemoteRpcError('invalid_params', 'Provider account operation failed. Refresh account status and retry.');
    }
  }

  async decisionSettings(viewer: RemoteViewer, raw: unknown, checkConnection: () => void): Promise<{ snapshot_json: string }> {
    const authorize = () => {
      checkConnection();
      if (!viewer.account_uid || !viewer.host_id || !viewer.device_id || !this.deps.authorizeProviderAccounts?.(viewer)) {
        throw new RemoteRpcError('not_approved', 'Decision settings require the authenticated Desktop owner.');
      }
    };
    authorize();
    const decision = this.deps.decision;
    if (!decision) throw new RemoteRpcError('forbidden', 'Decision settings are unavailable on this Desktop.');
    const input = params(raw);
    if (Object.keys(input).some(key => key !== 'request_json' && key !== 'credential')) throw invalid('Invalid Decision settings parameters.');
    const requestJson = boundedString(input.request_json, 'request_json', 16 * 1024);
    let request: unknown;
    try { request = JSON.parse(requestJson); } catch { throw invalid('Invalid Decision settings request.'); }
    if (!isObject(request)) throw invalid('Invalid Decision settings request.');
    const { action, revision, providerId, configuration } = request;
    if (action !== 'get' && action !== 'save' && action !== 'activate' && action !== 'remove') throw invalid('Unsupported Decision settings operation.');
    if (Object.keys(request).some(key => !['action', 'revision', 'providerId', 'configuration'].includes(key))) throw invalid('Invalid Decision settings fields.');
    const credential = input.credential;
    if (credential !== undefined && (action !== 'save' || typeof credential !== 'string' || credential.length > 16_384 || /[\r\n\0]/.test(credential))) {
      throw invalid('Invalid Decision API key.');
    }
    if (action !== 'get') boundedString(revision, 'revision', MAX_ID_CHARS);
    try {
      const snapshot = await decision.command(0, { action, revision, providerId, configuration, credential }, authorize);
      const accountSnapshot = action === 'get' ? await this.deps.providerAccounts?.snapshot().catch(() => undefined) : undefined;
      authorize();
      const accounts = accountSnapshot?.accounts
        .filter(account => account.enabled && account.authKind === 'api_key' && account.providerId === 'openai' && account.executionBindingId === 'openai')
        .map(({ accountId, displayName }) => ({ accountId, displayName }));
      return { snapshot_json: JSON.stringify({ snapshot, accounts, presets: action === 'get' ? decisionPresets : undefined }) };
    } catch (error) {
      if (error instanceof RemoteRpcError) throw error;
      if (error instanceof Error && error.message.startsWith('Decision settings changed')) throw invalid('Decision settings changed. Refresh and try again.');
      throw invalid('Unable to update Decision settings. Check the configuration and refresh.');
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Prompts
  // ───────────────────────────────────────────────────────────────────────────

  /** `prompt.send`. A retry with the same `client_request_id` from the same device gets the first answer instead of a second turn. */
  promptSend(runtime: RemoteRuntime, viewer: RemoteViewer, value: unknown, prepare?: { resolve(input: Json): Promise<Json>; authorize(): void; authorizeOwner(): void }, authorizeOwner?: () => void): Promise<PromptSendResult> {
    const input = params(value);
    const clientRequestId = boundedString(input['client_request_id'], 'client_request_id', MAX_ID_CHARS);
    const key = `${viewer.device_id}\0${runtime.sessionId}\0${clientRequestId}`;
    const now = this.deps.clock.now();
    const earlier = this.sent.get(key);
    if (earlier !== undefined && now - earlier.at < IDEMPOTENCY_WINDOW_MS) return earlier.result;
    this.prune(now);
    // Resolve file working copies only for a new request, never an idempotent replay.
    const result = prepare
      ? Promise.resolve().then(() => { prepare.authorize(); return prepare.resolve(input); }).then(prepared => {
          prepare.authorize();
          return this.sendPrompt(runtime, viewer, prepared, prepare.authorizeOwner);
        })
      : this.sendPrompt(runtime, viewer, input, authorizeOwner);
    this.sent.set(key, { at: now, result });
    // A prompt that was refused or failed may be sent again.
    result.catch(() => { if (this.sent.get(key)?.result === result) this.sent.delete(key); });
    return result;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.sent) {
      if (now - entry.at >= IDEMPOTENCY_WINDOW_MS || this.sent.size >= IDEMPOTENCY_MAX_ENTRIES) this.sent.delete(key);
    }
  }

  private async sendPrompt(runtime: RemoteRuntime, viewer: RemoteViewer, input: Json, authorizeOwner?: () => void): Promise<PromptSendResult> {
    const text = input['text'];
    const rawImages = input['images'];
    if (typeof text !== 'string') throw invalid('invalid text');
    if (rawImages !== undefined && (!Array.isArray(rawImages) || rawImages.length > MAX_PROMPT_IMAGES)) {
      throw invalid(`at most ${MAX_PROMPT_IMAGES} images`);
    }
    this.requireConnected(runtime);
    const source = { origin: 'device', deviceName: viewer.device_name } as const;
    const turnId = this.randomTurnId();
    const trimmed = text.trimStart();

    if (SLASH_COMMAND.test(trimmed)) {
      const name = trimmed.split(/\s/, 1)[0]!.toLowerCase();
      if (!(REMOTE_SLASH_COMMANDS as readonly string[]).includes(name)) {
        throw new RemoteRpcError('forbidden', `${name} can only be run on the computer`);
      }
      if (rawImages !== undefined && rawImages.length > 0) throw invalid('a slash command takes no images');
      const raw = text.trim();
      try {
        await runtime.dispatchCommand({ type: 'run_slash_command', raw, images: [], turn_id: turnId }, source, authorizeOwner);
      } catch (error) {
        throw refused(error);
      }
      if (slashRequestEchoes(raw)) this.echo(runtime, viewer, turnId, raw, []);
      return { turn_id: turnId };
    }

    let prompt: string;
    let images: ImageRefDto[];
    try {
      prompt = validatePrompt(text);
      images = validateImageRefs(rawImages);
    } catch (error) {
      throw refused(error);
    }
    // File references are resolved into text before submission. Keep the
    // original references when enforcing the plain-text-only steering rule.
    const hasFiles = Array.isArray(input['file_refs']) && input['file_refs'].length > 0;
    if (runtime.turnActive && images.length > 0) throw invalid('images cannot be sent while a turn is running');
    if (runtime.turnActive && hasFiles) throw invalid('files cannot be sent while a turn is running');
    const requireIdleFor = hasFiles ? 'files' : images.length > 0 ? 'images' : undefined;
    try {
      await runtime.sendPrompt(prompt, images, turnId, undefined, source,
        requireIdleFor || authorizeOwner ? { requireIdleFor, authorize: authorizeOwner } : undefined);
    } catch (error) {
      throw refused(error);
    }
    this.echo(runtime, viewer, turnId, prompt, images);
    return { turn_id: turnId };
  }

  private echo(runtime: RemoteRuntime, viewer: RemoteViewer, turnId: number, text: string, images: ImageRefDto[]): void {
    try {
      this.deps.echo({ sessionId: runtime.sessionId, turnId, text, images, origin: 'device', deviceName: viewer.device_name });
    } catch { /* The prompt was sent; a renderer that cannot show it changes nothing. */ }
  }

  /** `turn.cancel`. */
  turnCancel(runtime: RemoteRuntime, value: unknown): Record<string, never> {
    const input = params(value);
    let turnId: number | undefined;
    if (input['turn_id'] !== undefined) {
      if (typeof input['turn_id'] !== 'number' || !Number.isSafeInteger(input['turn_id']) || input['turn_id'] < 0) throw invalid('invalid turn_id');
      turnId = input['turn_id'];
    }
    this.requireConnected(runtime);
    try {
      runtime.cancelTurn(turnId);
    } catch (error) {
      throw refused(error);
    }
    return {};
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Answers
  // ───────────────────────────────────────────────────────────────────────────

  /** `permission.respond`. */
  permissionRespond(runtime: RemoteRuntime, value: unknown): Record<string, never> {
    const input = params(value);
    const id = requestId(input['request_id']);
    const decision = this.decision(input['decision']);
    const pending = runtime.pendingPermission(id);
    if (pending === undefined) throw new RemoteRpcError('not_pending', 'that request has already been answered');
    if (decision.type !== 'deny') {
      // Approving this request is what switches the session to bypassPermissions.
      if (pending.kind.type === 'bypass_permissions_mode') {
        throw new RemoteRpcError('forbidden', 'bypass permissions can only be turned on at the computer');
      }
      if ((decision.type === 'allow_always' || decision.type === 'allow_auto') && !this.deps.allowAlwaysAllow()) {
        throw new RemoteRpcError('forbidden', 'always allow is not available from a remote device');
      }
    }
    this.requireConnected(runtime);
    try {
      if (decision.type === 'deny') runtime.denyPermission(id);
      else runtime.approvePermission(id, decision);
    } catch (error) {
      throw this.lost(error);
    }
    return {};
  }

  private decision(value: unknown): PermissionResponseDto {
    if (!isObject(value)) throw invalid('invalid decision');
    const type = value['type'];
    if (type !== 'allow_once' && type !== 'allow_always' && type !== 'allow_auto' && type !== 'deny') throw invalid('invalid decision');
    if (Object.keys(value).some((key) => key !== 'type')) throw invalid('invalid decision');
    return { type };
  }

  /** `question.answer`. */
  questionAnswer(runtime: RemoteRuntime, value: unknown): Record<string, never> {
    const input = params(value);
    const id = requestId(input['request_id']);
    const answers = input['answers'];
    if (!isObject(answers) || Object.keys(answers).length > 64 || !Object.values(answers).every((answer) => typeof answer === 'string')) {
      throw invalid('invalid answers');
    }
    if (runtime.pendingQuestion(id) === undefined) throw new RemoteRpcError('not_pending', 'that question has already been answered');
    this.requireConnected(runtime);
    try {
      runtime.answerAskUserQuestion(id, answers);
    } catch (error) {
      throw this.lost(error);
    }
    return {};
  }

  /** `question.cancel`. */
  questionCancel(runtime: RemoteRuntime, value: unknown): Record<string, never> {
    const input = params(value);
    const id = requestId(input['request_id']);
    if (runtime.pendingQuestion(id) === undefined) throw new RemoteRpcError('not_pending', 'that question has already been answered');
    this.requireConnected(runtime);
    try {
      runtime.cancelAskUserQuestion(id);
    } catch (error) {
      throw this.lost(error);
    }
    return {};
  }

  /** An approve/answer call that found the request gone after all: the other side won. */
  private lost(error: unknown): RemoteRpcError {
    return error instanceof Error && /not pending/.test(error.message)
      ? new RemoteRpcError('not_pending', 'that request has already been answered')
      : refused(error);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Controls
  // ───────────────────────────────────────────────────────────────────────────

  /** `controls.set_model`. */
  async setModel(runtime: RemoteRuntime, viewer: RemoteViewer, value: unknown): Promise<Record<string, never>> {
    const input = params(value);
    const model = boundedString(input['model'], 'model', 256);
    await this.dispatch(runtime, viewer, { type: 'set_model', model });
    return {};
  }

  /** `controls.set_reasoning`. The selection is validated by the same code as the desktop's. */
  async setReasoning(runtime: RemoteRuntime, viewer: RemoteViewer, value: unknown): Promise<Record<string, never>> {
    const input = params(value);
    if (!isObject(input['selection'])) throw invalid('invalid selection');
    await this.dispatch(runtime, viewer, { type: 'set_reasoning_selection', selection: input['selection'] as unknown as ReasoningSelectionDto });
    return {};
  }

  /** `controls.set_permission_mode`. Never to bypassPermissions. */
  async setPermissionMode(runtime: RemoteRuntime, viewer: RemoteViewer, value: unknown): Promise<Record<string, never>> {
    const input = params(value);
    const mode = input['mode'];
    if (!isPermissionModeId(mode)) throw invalid('invalid mode');
    if (mode === 'bypassPermissions') throw new RemoteRpcError('forbidden', 'bypass permissions can only be turned on at the computer');
    await this.dispatch(runtime, viewer, { type: 'set_permission_mode', mode });
    return {};
  }

  private async dispatch(runtime: RemoteRuntime, viewer: RemoteViewer, command: unknown): Promise<void> {
    this.requireConnected(runtime);
    try {
      await runtime.dispatchCommand(command, { origin: 'device', deviceName: viewer.device_name });
    } catch (error) {
      throw refused(error);
    }
  }

  /** `models.list`. */
  async modelsList(runtime: RemoteRuntime): Promise<ModelsListResult> {
    this.requireConnected(runtime);
    let catalog;
    try {
      catalog = await runtime.scheduledModelCatalog();
    } catch (error) {
      throw refused(error);
    }
    return { models: catalog.models, current: catalog.current, ...(catalog.details !== undefined ? { details: catalog.details } : {}) };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Reading
  // ───────────────────────────────────────────────────────────────────────────

  /** `session.history`. */
  async history(runtime: RemoteRuntime, value: unknown): Promise<SessionHistoryResult> {
    const input = params(value);
    const before = input['before_index'];
    const limit = input['limit'];
    if (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 0) throw invalid('invalid before_index');
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) throw invalid('invalid limit');
    if (before === 0) return { messages: [], first_index: 0, has_more: false };
    const view = runtime.remoteView();
    const baseOffset = remoteBaseOffset(view);
    if (!view.historyBefore || before > baseOffset) return historyPage(view, before, limit);
    if (!this.deps.readHistory) throw invalid('Older history is unavailable');
    let archive = this.archives.get(runtime);
    if (archive?.epoch !== view.epoch) {
      archive = {
        epoch: view.epoch, cursors: new LRUCache({ max: 512 }),
        // Disk pages fall outside the retained base. Keep inline captures in
        // memory only, bounded independently of the number of pages browsed.
        toolImages: new LRUCache({ maxSize: 32 * 1024 * 1024, sizeCalculation: url => url.length }),
      };
      this.archives.set(runtime, archive);
    }
    const cursor = before === baseOffset ? view.historyBefore : archive.cursors.get(before);
    if (!cursor) throw invalid('History cursor expired. Reopen this chat to reload it.');
    const page = await this.deps.readHistory(runtime, cursor, limit).catch(error => { throw refused(error); });
    if (runtime.remoteView().epoch !== view.epoch) throw new RemoteRpcError('closed', 'The transcript changed.');
    const next = page.before;
    const start = before - (next ? Math.max(1, page.messages.length) : page.messages.length);
    const messages = page.messages.map((message, row) => mapMessage(message, (index, toolUrl) => {
      if (toolUrl) {
        const ref = baseImageRef(view.sessionId, start + row, index);
        archive.toolImages.set(ref, toolUrl);
        return ref;
      }
      const reference = message.images?.[index]?.url;
      if (!isHistoryImageReference(reference)) return '';
      const token = Buffer.from(reference).toString('base64url');
      return [view.sessionId, 'h', token, this.archiveSignature(view, token)].join(':');
    }, { any: false }));
    if (next) archive.cursors.set(start, next);
    return { messages, first_index: start, has_more: next !== null };
  }

  private archiveSignature(view: RemoteRuntimeView, token: string): string {
    return createHmac('sha256', this.archiveTokens).update(JSON.stringify([view.sessionId, view.epoch, token]))
      .digest().subarray(0, 16).toString('base64url');
  }

  private archiveImage(view: RemoteRuntimeView, ref: string): { historyReference: string } | undefined {
    const parsed = parseImageRef(ref);
    if (parsed?.kind !== 'history' || parsed.sessionId !== view.sessionId
      || !timingSafeEqual(Buffer.from(parsed.signature), Buffer.from(this.archiveSignature(view, parsed.token)))) return undefined;
    const reference = Buffer.from(parsed.token, 'base64url').toString('utf8');
    return isHistoryImageReference(reference) ? { historyReference: reference } : undefined;
  }

  /** `image.get`, for a reference the session's records carried. */
  imageGet(runtime: RemoteRuntime | undefined, value: unknown, signal?: AbortSignal, owner?: object): ImageGetResult | Promise<ImageGetResult> {
    const input = params(value);
    const ref = boundedString(input['ref'], 'ref', 448);
    const size = input['size'];
    const offset = input['offset'] ?? 0;
    if (size !== undefined && size !== 'thumbnail' && size !== 'original') throw invalid('invalid image size');
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
      || offset >= MAX_ORIGINAL_BASE64 || offset % ORIGINAL_IMAGE_CHUNK !== 0
      || (size !== 'original' && offset !== 0)) throw invalid('invalid image offset');
    if (runtime === undefined) throw invalid('that image is no longer available');
    const view = runtime.remoteView();
    const archive = this.archives.get(runtime);
    const capture = archive?.epoch === view.epoch ? archive.toolImages.get(ref) : undefined;
    const image = capture ? parseDataUrl(capture)
      : resolveImage(view, ref, (sequence, index) => runtime.promptImage(sequence, index)) ?? this.archiveImage(view, ref);
    if (image === undefined) throw invalid('that image is no longer available');
    const result = (data: { media_type: string; base64: string }, alreadyThumbnail = false): ImageGetResult => {
      if (size !== 'original') return alreadyThumbnail ? data : fitImage(this.deps.codec, data, size === 'thumbnail' ? 320 : undefined);
      if (data.base64.length > MAX_ORIGINAL_BASE64 || offset >= data.base64.length) throw invalid('invalid original image range');
      const end = offset + ORIGINAL_IMAGE_CHUNK;
      return { media_type: data.media_type, base64: data.base64.slice(offset, end),
        ...(end < data.base64.length ? { next_offset: end } : {}) };
    };
    if ('historyReference' in image) {
      if (!this.deps.readHistoryImage) throw invalid('that image is no longer available');
      if (size === 'original') {
        const load = this.deps.readHistoryImage;
        return this.readOriginal(owner ?? runtime, view, ref, offset,
          transferSignal => load(runtime, image.historyReference, 'original', transferSignal), signal);
      }
      return this.deps.readHistoryImage(runtime, image.historyReference, size ?? 'original', signal)
        .then(({ mediaType, base64 }) => result({ media_type: mediaType, base64 }, size === 'thumbnail'), (error: unknown) => {
          signal?.throwIfAborted();
          throw refused(error);
        });
    }
    return result(image);
  }

  private async readOriginal(
    owner: object, { sessionId, epoch }: { sessionId: string; epoch: string }, ref: string, offset: number,
    load: (signal: AbortSignal) => Promise<SessionImagePayload>, signal?: AbortSignal,
  ): Promise<ImageGetResult> {
    signal?.throwIfAborted();
    let transfer: OriginalImageTransfer | undefined;
    for (const entry of this.originalImages) {
      if (entry.owner !== owner || entry.sessionId !== sessionId) continue;
      if (entry.epoch !== epoch) this.releaseOriginal(entry);
      else if (entry.ref === ref) transfer = entry;
    }
    if (!transfer) {
      // Account for the largest possible response until its size is known.
      const used = [...this.originalImages].reduce((sum, entry) => sum + entry.bytes, 0);
      if (this.originalImages.size >= ORIGINAL_TRANSFER_LIMIT || used + MAX_ORIGINAL_BASE64 > ORIGINAL_TRANSFER_BYTES)
        throw new RemoteRpcError('capacity', 'Too many original images are being opened. Try again shortly.');
      const controller = new AbortController();
      const entry: OriginalImageTransfer = {
        owner, sessionId, epoch, ref, controller, bytes: MAX_ORIGINAL_BASE64, readers: 0,
        data: Promise.resolve().then(() => load(controller.signal)).then(({ mediaType, base64 }) => {
          controller.signal.throwIfAborted();
          if (base64.length > MAX_ORIGINAL_BASE64 || !base64.length) throw invalid('invalid original image range');
          entry.bytes = base64.length;
          return { media_type: mediaType, base64: Buffer.from(base64, 'ascii') };
        }),
      };
      this.originalImages.add(entry);
      transfer = entry;
    }
    const entry = transfer;
    this.deps.clock.clearTimeout(entry.timer);
    entry.timer = this.deps.clock.setTimeout(() => this.releaseOriginal(entry), ORIGINAL_TRANSFER_IDLE_MS);
    entry.readers++;
    const cancel = () => {
      if (entry.readers === 1) this.releaseOriginal(entry);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const { media_type, base64 } = await entry.data;
      signal?.throwIfAborted();
      entry.controller.signal.throwIfAborted();
      if (offset >= base64.length) throw invalid('invalid original image range');
      const end = Math.min(offset + ORIGINAL_IMAGE_CHUNK, base64.length);
      // Keep only the compressed transfer source between requests. Each reply
      // owns its chunk, so it cannot hold the full image after the final read.
      const result = { media_type, base64: base64.toString('ascii', offset, end) };
      if (end < base64.length) return { ...result, next_offset: end };
      this.releaseOriginal(entry, false);
      return result;
    } catch (error) {
      if (!signal?.aborted) this.releaseOriginal(entry);
      signal?.throwIfAborted();
      throw refused(error);
    } finally {
      entry.readers--;
      signal?.removeEventListener('abort', cancel);
    }
  }

  clearImageTransfers(owner: object): void {
    for (const entry of this.originalImages)
      if (entry.owner === owner) this.releaseOriginal(entry);
  }

  private releaseOriginal(entry: OriginalImageTransfer, abort = true): void {
    if (!this.originalImages.delete(entry)) return;
    this.deps.clock.clearTimeout(entry.timer);
    if (abort) entry.controller.abort();
  }

  private requireConnected(runtime: RemoteRuntime): void {
    if (runtime.connectionState.status !== 'connected') throw new RemoteRpcError('internal', 'the session is not connected');
  }
}
