import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { VisualizationBundle } from './visualization.js';

export type SurfaceValue = { type: string; [key: string]: unknown };
export interface SurfaceRequest extends SurfaceValue { type: 'request'; id: number; action: string }
const surfaceDocument = new URL('../../resources/team-visualization/assets/team-visualization.html', import.meta.url).href;

interface Props {
  bundle: VisualizationBundle;
  aliases: string[];
  locale: string;
  expanded?: boolean;
  initialState?: unknown;
  channel?: { current?: (message: SurfaceValue) => void };
  request(message: SurfaceRequest): Promise<unknown>;
  onFailure(code: string): void;
}

/** The iframe receives only our own shell. Author code runs inside its offline VM. */
export function VisualizationSurface({ bundle, aliases, locale, expanded = false, initialState, channel, request, onFailure }: Props) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const connection = useRef<MessagePort>();
  const updateLayout = useRef<() => void>();
  const latest = useRef({ request, onFailure, expanded });
  latest.current = { request, onFailure, expanded };
  const [height, setHeight] = useState(40);
  const [rendered, setRendered] = useState(false);
  useLayoutEffect(() => {
    let live = true;
    let ready = false;
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const theme = () => ({ mode: dark.matches ? 'dark' : 'light', tokens: {} });
    const layout = () => ({ width: iframe.current?.clientWidth ?? 0, theme: theme(), expanded: latest.current.expanded });
    let sent: ReturnType<typeof layout> | undefined;
    const updateTheme = () => {
      if (!ready) return;
      const value = layout();
      if (sent && sent.width === value.width && sent.theme.mode === value.theme.mode && sent.expanded === value.expanded) return;
      sent = value;
      connection.current?.postMessage({ type: 'layout', value });
    };
    updateLayout.current = updateTheme;
    const sourceSize = Object.values(bundle.assets ?? {}).reduce((size, asset) => size + asset.data.length, bundle.html.length);
    // A hidden surface can defer its first frame. Count only visible time
    // against the startup deadline and keep the port open for pending replies.
    let remaining = sourceSize > 2 * 1024 * 1024 ? 50_000 : 10_000;
    let started = 0;
    let timeout: number | undefined;
    let waitingForFrame = true;
    const visibility = () => {
      const hidden = document.hidden;
      if (ready) connection.current?.postMessage({ type: 'visibility', value: { hidden } });
      if (!waitingForFrame) return;
      if (hidden && timeout !== undefined) {
        window.clearTimeout(timeout);
        timeout = undefined;
        remaining = Math.max(0, remaining - (performance.now() - started));
      } else if (!hidden && timeout === undefined) {
        started = performance.now();
        timeout = window.setTimeout(() => latest.current.onFailure('VISUALIZATION_SCRIPT_FAILED'), remaining);
      }
    };
    const connect = (event: MessageEvent) => {
      const viewer = iframe.current?.contentWindow;
      if (!viewer || event.source !== viewer || event.origin !== 'null' || event.data?.type !== 'teamVisualizationReady' || connection.current) return;
      const { port1, port2 } = new MessageChannel();
      connection.current = port1;
      if (channel) channel.current = value => port1.postMessage(value);
      port1.onmessage = ({ data }: MessageEvent<SurfaceValue>) => {
        if (!live || !data || typeof data !== 'object') return;
        if (data.type === 'ready' && !ready) {
          ready = true;
          sent = layout();
          port1.postMessage({ type: 'initialize', value: { bundle, aliases, locale, state: initialState, ...sent } });
          if (document.hidden) visibility();
        } else if (data.type === 'height' && Number.isFinite(data.height)) {
          setHeight(Math.min(4096, Math.max(32, data.height as number)));
        } else if (data.type === 'rendered') {
          waitingForFrame = false;
          window.clearTimeout(timeout);
          setRendered(true);
        } else if (data.type === 'error') {
          latest.current.onFailure(String(data.code ?? 'VISUALIZATION_SCRIPT_FAILED'));
        } else if (ready && data.type === 'request' && Number.isSafeInteger(data.id) && typeof data.action === 'string') {
          const answer = (value: SurfaceValue) => { if (live) port1.postMessage({ type: 'result', value: { id: data.id, ...value } }); };
          void latest.current.request(data as SurfaceRequest).then(value => answer({ type: 'ok', value }),
            error => answer({ type: 'error', error: error instanceof Error ? error.message : 'DATA_UNAVAILABLE' }));
        }
      };
      // Only the port is transferred to the verified opaque frame. All other
      // communication goes over that port after the frame acknowledges it.
      viewer.postMessage({ type: 'connectTeamVisualization' }, '*', [port2]);
    };
    window.addEventListener('message', connect);
    document.addEventListener('visibilitychange', visibility);
    visibility();
    dark.addEventListener('change', updateTheme);
    const element = iframe.current;
    if (element) element.src = surfaceDocument;
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateTheme);
    if (resize && element) resize.observe(element);
    return () => {
      live = false;
      window.clearTimeout(timeout);
      dark.removeEventListener('change', updateTheme);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('message', connect);
      resize?.disconnect();
      updateLayout.current = undefined;
      connection.current?.postMessage({ type: 'suspend' });
      connection.current?.close();
      connection.current = undefined;
      if (channel) channel.current = undefined;
    };
  }, [bundle, aliases, locale, initialState, channel]);
  useEffect(() => {
    updateLayout.current?.();
  }, [expanded]);
  return <iframe ref={iframe} title={bundle.title} sandbox="allow-scripts"
    referrerPolicy="no-referrer" className="tw-visualization-frame" aria-busy={!rendered}
    style={{ height: Math.min(height, expanded ? 960 : 540) }} />;
}
