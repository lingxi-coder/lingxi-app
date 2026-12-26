// Defer service construction until the first invocation in this Functions instance.
// Concurrent invocations share initialization. An unsuccessful attempt is never cached.
export function lazyRuntime(initialize) {
  let loading;
  return () => loading ??= Promise.resolve().then(initialize).catch(error => {
    loading = undefined;
    throw error;
  });
}
