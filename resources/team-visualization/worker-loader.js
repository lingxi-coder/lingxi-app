// WebView can defer fetching a worker's Blob until after the constructor
// returns. Keep the URL alive until the worker actually starts or fails.
export function loadCardWorker(script, WorkerType = Worker) {
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  let worker;
  try {
    worker = new WorkerType(url);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  const release = () => {
    worker.removeEventListener('message', release);
    worker.removeEventListener('error', release);
    URL.revokeObjectURL(url);
  };
  worker.addEventListener('message', release);
  worker.addEventListener('error', release);
  return worker;
}
