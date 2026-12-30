# Cron and Fusion

Understand the live execution paths for schedules and evidence-based multi-model work.

<a id="execution-matrix"></a>

## Composition support

| Capability | Desktop | Mobile |
| --- | --- | --- |
| Cron | CronScheduler is built, loaded and started when host scheduler/trust policy and flags permit; child runtimes do not own another scheduler. | Persistent schedules and foreign-host-triggered firing. The Rust mobile composition does not run a continuous CronScheduler. |
| Fusion | Production services connect attempt admission, pricing, evidence, implementation and durable receipts. | Do not infer a full mobile executor from shared DTO/history projection. Verify the native host entrypoint before offering execution. |

<a id="cron-lifecycle"></a>

## Scheduled execution and OS constraints

Schedule persistence, due-occurrence selection and turn execution are separate phases. Cron run_due serializes storage read-modify-write with a process-wide lock and releases it before running the turn. Host scheduling/trust policy controls when autonomous turns may start, and persisted results retain the originating task identity.

Mobile firing returns session_id, result_text, terminal status and retryable. Its turn budget is 180 seconds beneath the OS worker lifecycle. Mobile recurring intervals must be at least 15 minutes; one-shot schedules are exempt. A schedule accepted by Rust does not guarantee an exact OS wake time or that iOS/Android grant background execution.

<a id="fusion-lifecycle"></a>

## Fusion evidence and durable results

Desktop Fusion composes model resolution, panel/attempt admission, pricing and budget ownership, evidence collection and optional implementation. Evidence from multiple models still needs synthesis and a recorded result; concurrent completion is not agreement. Attempts retain model/profile/account attribution for cost and recovery.

FusionRecorder and desktop lifecycle retain durable publication receipts. ShutdownReport.publications exposes receipts observed while draining. Handle incomplete publication through the owning coordinator and retry barrier; do not report success solely because an analyst or implementer model finished streaming.

<a id="automation-checks"></a>

## Acceptance scenarios

- Exercise schedule storage, a duplicate due occurrence, denied autonomous admission, a timed-out mobile turn and retryable versus terminal failure.
- Fusion checks cover pool admission, pricing and durable handoff. Real multi-model runs, native background delivery and post-crash publication require separate target acceptance records.

### Cron and Fusion checks

```bash
cargo test --locked -p cron --lib
cargo test --locked -p tasks --lib
cargo test --locked -p fusion --lib
cargo test --locked -p harness-runtime --features desktop --lib fusion_attempt
```

Verification method: Environment validation

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/harness-runtime)

- [harness-runtime/crates/runtime/src/desktop/assembly.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop/assembly.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop/cron_management.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop/cron_management.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/mobile/host/automation.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/mobile/host/automation.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/mobile/host/assembly.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/mobile/host/assembly.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/cron/src/run_due.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/cron/src/run_due.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop/fusion_services.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop/fusion_services.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop/fusion_attempts.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop/fusion_attempts.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop/fusion_recorder.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop/fusion_recorder.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop/fusion_implement.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop/fusion_implement.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/fusion/src/orchestrator.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/fusion/src/orchestrator.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)

- harness-runtime: HEAD 9ca485d48fd28ce33f31a64bfe6ebf273e814b18; Referenced input fingerprint sha256:e4b2c853abb2109e8d1b76cf85d94139da192de9a2998aa359bbddb90abf730b; Product pin 9ca485d48fd28ce33f31a64bfe6ebf273e814b18

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
