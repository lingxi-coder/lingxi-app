import { randomUUID } from 'node:crypto';
import type { PromptSource } from './bridgeTypes.js';
import type { FirebaseTelemetry, TelemetryUploads } from './firebaseTelemetry.js';
import type { ResponseReaction } from '../../../../packages/chat-ui/responseReaction.js';
import { ROOT_CONTEXT, SpanStatusCode, type Span } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, BatchSpanProcessor, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { createRequire } from 'node:module';
import type { BridgeTraceContext, ClientEvent } from '@lingxi/bridge-client';
import { traceHeadersBound, telemetryPrivacyDisabled, type DesktopTelemetryConfig } from './telemetryPolicy.js';

// Keep the optional protobuf exporter out of Firebase-only startup. The main
// process resolves this external package synchronously when constructing an OTLP provider.
function otlpExporter(config: DesktopTelemetryConfig): SpanExporter {
  const { OTLPTraceExporter } = createRequire(import.meta.url)('@opentelemetry/exporter-trace-otlp-proto') as
    typeof import('@opentelemetry/exporter-trace-otlp-proto');
  return new OTLPTraceExporter({
    url: `${config.endpoint}/v1/traces`, headers: config.headers,
    timeoutMillis: 1000, concurrencyLimit: 1,
  });
}

/** A real host root span, exported by the SDK and continued by the Rust bridge. */
export class DesktopTelemetry {
  private readonly provider: BasicTracerProvider | undefined;
  private firebase?: FirebaseTelemetry;
  private session = { id: randomUUID(), index: 0 };
  private allowed: boolean;
  private readonly turns = new Map<string, { span: Span; remote?: ReturnType<FirebaseTelemetry['begin']>; turnId?: number; firstText: boolean; failed: boolean }>();
  private activeSpanId: string | undefined;

  constructor(config: DesktopTelemetryConfig, appVersion?: string, exporter?: SpanExporter, private readonly uploads?: TelemetryUploads) {
    if (!config.firebaseEnabled) this.uploads = undefined;
    this.allowed = config.enabled && (config.otlpEnabled || !!this.uploads);
    if (!this.allowed) return;
    try {
      const output = !config.otlpEnabled ? undefined : exporter ?? (traceHeadersBound(config.endpoint, process.env) ? otlpExporter(config) : undefined);
      // Revocation is checked at export time too, including shutdown's queue drain.
      const guarded: SpanExporter = {
        export: (spans, callback) => {
          if (!output || !this.allowed || telemetryPrivacyDisabled(process.env)) { callback({ code: 0 }); return; }
          output.export(spans, callback);
        },
        shutdown: () => output?.shutdown() ?? Promise.resolve(),
      };
      this.provider = new BasicTracerProvider({
        resource: resourceFromAttributes({
          'service.name': 'lingxi-desktop',
          ...(appVersion && /^[0-9A-Za-z.+_-]{1,64}$/.test(appVersion) ? { 'service.version': appVersion } : {}),
          'os.type': process.platform,
        }),
        spanProcessors: !output ? [] : [new BatchSpanProcessor(guarded, {
          maxQueueSize: 128, maxExportBatchSize: 32,
          scheduledDelayMillis: 1000, exportTimeoutMillis: 1500,
        })],
      });
    } catch { this.allowed = false; }
  }

  private acquireFirebase() {
    const firebase = this.uploads?.acquire();
    if (firebase !== this.firebase) {
      this.firebase = firebase;
      this.session = { id: randomUUID(), index: 0 };
    }
    return firebase;
  }

  beginTurn(turnId?: number, promptLength?: number, origin?: PromptSource['origin']): BridgeTraceContext | undefined {
    if (!this.allowed || !this.provider || telemetryPrivacyDisabled(process.env) || this.turns.size >= 64) return undefined;
    const span = this.provider.getTracer('lingxi.desktop').startSpan('lingxi.desktop.request', {}, ROOT_CONTEXT);
    const context = span.spanContext();
    const firebase = this.acquireFirebase();
    const remote = promptLength === undefined ? undefined : firebase?.begin(promptLength, this.session, origin);
    this.turns.set(context.spanId, { span, turnId, remote, firstText: false, failed: false });
    // Submitted follow-ups may queue behind the foreground request. Their roots
    // remain open independently until their own turn becomes active and ends.
    this.activeSpanId ??= context.spanId;
    return { traceparent: `00-${context.traceId}-${context.spanId}-${context.traceFlags.toString(16).padStart(2, '0')}` };
  }

  recordAssistantFeedback(feedback: ResponseReaction): void {
    if (!this.allowed || this.closing) return;
    this.acquireFirebase()?.recordAssistantFeedback(feedback);
  }

  onEvent(event: ClientEvent): void {
    if (event.type === 'turn_started') {
      if (event.turn_id === undefined) this.activeSpanId ??= this.turns.keys().next().value;
      else {
        this.activeSpanId = undefined;
        for (const [id, turn] of this.turns) {
          if (turn.turnId === event.turn_id) { this.activeSpanId = id; break; }
          if (turn.turnId === undefined) this.activeSpanId ??= id;
        }
      }
    }
    const turn = this.activeSpanId ? this.turns.get(this.activeSpanId) : undefined;
    if (event.type === 'session_ended') { this.endAll(); return; }
    if (!turn) return;
    if (event.type === 'error') turn.failed = true;
    if (event.type === 'text_delta' && !turn.firstText) {
      turn.firstText = true;
      turn.remote?.firstToken();
      turn.span.addEvent('lingxi.first_token');
    }
    if (event.type === 'turn_ended') {
      this.endTurn(event.outcome.type === 'cancelled' ? 'cancelled' : turn.failed ? 'error' : 'completed');
    }
  }

  endTurn(outcome: 'completed' | 'error' | 'cancelled' | 'interrupted', context?: BridgeTraceContext): void {
    const spanId = context?.traceparent.split('-')[2] ?? this.activeSpanId;
    if (spanId) this.finishSpan(spanId, outcome);
  }

  /** A withdrawn or incorporated prompt never emits its own turn_ended. */
  settleQueuedTurn(turnId: number, outcome: 'cancelled' | 'completed'): void {
    for (const [id, turn] of this.turns) {
      if (turn.turnId === turnId) return this.finishSpan(id, outcome);
    }
  }

  private finishSpan(spanId: string, outcome: 'completed' | 'error' | 'cancelled' | 'interrupted'): void {
    const turn = this.turns.get(spanId);
    if (!turn) return;
    this.turns.delete(spanId);
    if (this.activeSpanId === spanId) this.activeSpanId = undefined;
    turn.span.setAttribute('outcome', outcome);
    if (outcome === 'error') turn.span.setStatus({ code: SpanStatusCode.ERROR });
    turn.remote?.finish(outcome);
    turn.span.end();
  }

  /** A lost transport retires queued roots as well as the foreground owner. */
  interrupt(outcome: 'error' | 'interrupted' = 'interrupted'): void { this.endAll(outcome); }

  private endAll(outcome: 'error' | 'interrupted' = 'interrupted'): void {
    for (const [spanId, turn] of this.turns) {
      turn.span.setAttribute('outcome', outcome);
      if (outcome === 'error') turn.span.setStatus({ code: SpanStatusCode.ERROR });
      if (this.allowed) turn.remote?.finish(outcome);
      turn.span.end();
      this.turns.delete(spanId);
    }
    this.activeSpanId = undefined;
  }

  /** Drops queued spans before the SDK attempts a shutdown flush. */
  disable(): void {
    this.allowed = false;
    this.endAll();
  }

  async forceFlush(): Promise<void> { await Promise.all([this.provider?.forceFlush().catch(() => undefined), this.firebase?.flush()]); }

  private closing?: Promise<void>;
  shutdown(): Promise<void> {
    return this.closing ??= this.shutdownProvider();
  }

  private async shutdownProvider(): Promise<void> {
    this.endAll();
    // The app drains shared uploads on exit. Reconnects only retire this provider.
    await this.provider?.shutdown().catch(() => undefined);
  }
}
