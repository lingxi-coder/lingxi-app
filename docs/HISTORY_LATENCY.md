# Measuring demand-only transcript paging

Use the same transcript prefix and physical file for each build in a batch. Keep the worker release flags, renderer production settings and viewport constant. Alternate A B B A A B and disable speculative requests for the demand cohort. Run separately from compilation and other CPU or disk intensive work.

From the repository root, compare the timing-only JSONL files produced by the Electron replay.

```sh
node apps/electron/scripts/history-latency.mjs samples.jsonl repeat-samples.jsonl
```

Each sweep records `variant` (before or after), `lead` in milliseconds, `requests` and `rows`. The six integer columns are message count, catalog time including the worker, elapsed time to receipt, reducer time, React commit time and elapsed time to the second frame after commit. Each file must finish with a `verifiedPages` count including preview and empty terminal response. The producer must compare actual payloads and cursors. Timing files can only check the completion marker and matching counts.

The analyzer excludes the terminal response, preview and nonzero leads. It computes nearest-rank P95 on pooled observations, reports each batch separately, and compares page medians. The post-response duration is calculated for each request before aggregation. Catalog time overlaps elapsed time to receipt. Do not sum or subtract percentile values to infer individual stage costs.

## Original two-batch investigation

Six sweeps per variant yielded 114 populated page observations each. Visible P95 was 44 to 43 ms in the first comparison and 47 to 51 ms in the second. Pooled P95 rose from 45 to 50 ms. Catalog P95 rose from 31 to 36 ms, while commit P95 stayed at 10 ms and post-response P95 stayed at 16 ms. The three candidate waits of at least 100 ms occurred on pages 5, 16 and 18. The 191 ms maximum included 181 ms in the catalog call.

The timing boundary includes path resolution, queueing, process communication and worker processing. It cannot distinguish these costs. A follow-up should record these boundaries separately and verify that any proposed change improves repeated matched runs without changing page contents, cursor ownership or cancellation.
