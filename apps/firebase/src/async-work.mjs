export async function waitForWork(work) {
  const settled = await Promise.allSettled(work);
  const failed = settled.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export async function pooled(items, fn, concurrency = 8) {
  let index = 0;
  await waitForWork(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) await fn(items[index++]);
  }));
}
