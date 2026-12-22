import { startService } from './service.js';

try {
  const service = await startService();
  const stop = () => {
    void service.stop().catch(() => {
      console.error('Voice room shutdown not confirmed');
      process.exitCode = 1;
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  console.log(JSON.stringify({ ready: true, roomPort: service.roomPort, hostPort: service.hostPort }));
} catch {
  // Credentials, model paths and provider messages must not enter service logs.
  console.error('Voice room startup failed. Check the project, listeners, origins, LiveKit and installed speech model.');
  process.exitCode = 1;
}
