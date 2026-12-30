import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { searchForWorkspaceRoot } from 'vite';
import { signedDataBuild } from './test/fixtures/signed-data-build.js';

export default defineConfig(({ command, mode }) => {
  const internal = command === 'serve' || mode === 'internal';
  const define = { __LINGXI_INTERNAL_BUILD__: JSON.stringify(internal) };
  return {
    main: {
      define,
      // Keep node-side dependencies (`@lingxi/bridge-client`, its `ws` transitive
      // dep) external so they are resolved from node_modules at runtime rather than
      // bundled — `ws` reaches for optional native addons and node built-ins.
      plugins: [...signedDataBuild(__dirname), externalizeDepsPlugin()],
      build: {
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/main/index.ts'),
            diagnosticHistoryWorker: resolve(__dirname, 'src/main/diagnosticHistoryWorker.ts'),
            botSettingsWorker: resolve(__dirname, 'src/main/bots/botSettingsWorker.ts'),
            ...(process.platform === 'win32' ? { windowsStorageWorker: resolve(__dirname, 'src/main/bots/windowsStorageWorker.mjs') } : {}),
          },
        },
      },
    },
    preload: {
      define,
      // Sandboxed Electron preload scripts can only require Electron's small
      // built-in allowlist. Bundle the protocol constants reached through the
      // native-audio validators instead of leaving a package require behind.
      plugins: [externalizeDepsPlugin({ exclude: ['@lingxi/bridge-client'] })],
      build: {
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/preload/index.ts'),
            // Inline visualization guests: a minimal bridge for the shell frame.
            visualization: resolve(__dirname, 'src/preload/visualization.ts'),
            ...(internal ? { localApp: resolve(__dirname, 'src/preload/localApp.ts') } : {}),
            // The hidden WebRTC window of Remote Control: hands its page one MessagePort.
            remoteRtc: resolve(__dirname, 'src/preload/remoteRtc.ts'),
            teamsData: resolve(__dirname, 'src/preload/teamsData.ts'),
            voiceOverlay: resolve(__dirname, 'src/preload/voiceOverlay.ts'),
          },
          output: {
            format: 'cjs',
            entryFileNames: '[name].cjs',
          },
        },
      },
    },
    renderer: {
      define,
      root: resolve(__dirname, 'src/renderer'),
      server: { fs: { allow: [
        searchForWorkspaceRoot(resolve(__dirname, 'src/renderer')),
        resolve(__dirname, '../../assets/brand/provider-icons'),
        resolve(__dirname, '../../resources/extension-artwork/drawable-nodpi'),
      ] } },
      build: {
        rollupOptions: {
          input: {
            index: resolve(__dirname, 'src/renderer/index.html'),
            // Hidden page of Remote Control (WebRTC); never shown.
            remoteRtc: resolve(__dirname, 'src/renderer/remote-rtc.html'),
            teamsData: resolve(__dirname, 'src/renderer/teams-data.html'),
            // The voice conversation shown above every app.
            voiceOverlay: resolve(__dirname, 'src/renderer/voice-overlay.html'),
          },
        },
      },
      resolve: {
        dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'],
        alias: {
          '@renderer': resolve(__dirname, 'src/renderer'),
        },
      },
      plugins: [react(),{
        name:'livekit-signaling-origin',
        transformIndexHtml(html,ctx) {
          if(ctx.path!=='/index.html'||!process.env.LIVEKIT_URL)return html;
          const endpoint=new URL(process.env.LIVEKIT_URL);
          if(endpoint.protocol!=='wss:'||endpoint.username||endpoint.password||endpoint.pathname!=='/'||
            endpoint.search||endpoint.hash||!/^[a-z0-9.-]+$/.test(endpoint.hostname))throw Error('Invalid LiveKit origin');
          return html.replace("connect-src 'none'",'connect-src '+endpoint.origin+' '+endpoint.origin.replace(/^wss:/,'https:'));
        },
      }],
    },
  };
});
