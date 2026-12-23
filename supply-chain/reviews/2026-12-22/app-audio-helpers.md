# App audio and data helper review, 2026-12-22

Single review by Codex (AI). For each exact registry archive I verified SHA-256 against the App lock and matched its regular files and entire file list against the extracted source excluding Cargo's .cargo-ok. I inspected the manifests and library implementations. None has a build script, bundled native code, network, file or process launching behavior. My assessment for each is safe-to-deploy under the constraints below. Testing used rustc 1.98.1 on macOS ARM64 with offline consumers and direct compilation of the indicated upstream tests. These reviews do not cover separate dependencies, the compiler or downstream call sites.

## option-operations 0.6.1

Archive SHA-256 `aca39cf52b03268400c16eeb9b56382ea3c3353409309b63f5c8f0b1faf42754`.

I reviewed src/lib.rs, the operation, comparison and error modules and all eight files in src/macros. Unsafe code is forbidden. Generated implementations handle plain and optional operands, including borrowed options, and delegate to the inner operator. Missing operands short-circuit arithmetic, assignments with missing operands do nothing, two absent operands compare equal, and a single absent operand gives no comparison. Checked integer division and remainder classify zero before testing overflow. Unchecked variants retain ordinary panic or wrap behavior, including panics on integer division by zero in wrapping methods. Time operations use Duration and optional std time types. The Display strings for DivisionByZero and Overflow are reversed. Callers should inspect the variants instead of parsing diagnostic text.

All 52 upstream std unit tests passed. I compared checked add, subtract, multiply, divide and remainder on every i8 pair to primitive checked results, with zero classified separately. I also checked wrapping, overflowing and saturating examples across those pairs, absent operands and assignment, comparison and NaN behavior, Duration multiplication, and the reversed messages.

## sonora-common-audio 0.2.0

Archive SHA-256 `6635bc61b24807ceac93ad0807b1292b6b0620caa6cd360d3be89fc616b833cc`.

I read src/lib.rs, audio_util.rs, cascaded_biquad_filter.rs, channel_buffer.rs, push_resampler.rs, push_sinc_resampler.rs and sinc_resampler.rs. The library denies unsafe code. Sample conversion scales, clamps and rounds. Interleaving and downmixing index caller buffers using frame and channel counts. Biquad stages retain two input and two output samples per stage. ChannelBuffer stores contiguous per-channel bands and distinguishes active channels from allocation size. Shrinking the active count does not erase stored samples. The push resampler limits channel count to eight and frame sizes to 3,840, bypasses conversion at equal sizes after construction and otherwise processes planar buffers with independent sinc state. The first pass primes with zeros. The lower-level resampler precomputes 33 kernels of 32 taps and delegates interpolation to sonora-simd using checked slices.

Use validated audio dimensions, ordinary positive rate ratios, finite inputs and coefficients, correct slice lengths and trusted callbacks. The low-level functions do not universally enforce these constraints. The initial block is request_frames minus 16 and must exceed 32, so use at least 49 source frames. Invalid dimensions can panic or overflow products, excess channel counts can overflow integer accumulation, and extreme floating-point ratios can impede progress. Some index and size contracts are debug assertions only. There was no device capture or cross-architecture SIMD validation.

All 51 upstream unit tests passed. I checked all signed 16-bit samples through normalized round trip, clipping, multiband addressing, stereo downmix and two delay stages before and after reset. For 80 to 480, 480 to 160, 441 to 480, 480 to 441 and 160 to 160 frame conversions, I checked independent stereo channels over 32 blocks, finite output, an approximate steady level, mono integer silence and untouched tail sentinels.

## atomic_refcell 0.1.14

Archive SHA-256 `21e4227379beff4205943696e6c3e0cd809bacdf3f0edd6e3dd153e2269571a4`.

I inspected src/lib.rs including its optional serde and portable-atomic branches. The no_std cell holds an UnsafeCell and a borrow word. A mutable guard requires an acquire compare-exchange from zero to the high bit. A shared guard requires an acquire increment that leaves the high bit clear. A failed shared attempt during mutation has no data access and its increment is cleared by the writer's release store of zero. Reader drops release-decrement and the writer cannot acquire before the last reader leaves. A shared-count overflow into the high bit rolls back and panics. The high failed-borrow threshold triggers a deliberate double panic to abort before wrap. Avoid leaking guards, reusing completed borrows or relying on recovery at counter exhaustion.

NonNull guard pointers originate from the live cell or references returned by mapping callbacks. Projection transfers the borrow token and filtering releases it on failure. Mutable projection retains the invariant mutable-reference marker. Dereference depends on live tokens, and direct mutable cell access requires exclusive access. Cell Send requires a Send payload and cell Sync requires both Send and Sync. Guard Send and Sync track the corresponding reference types. Raw pointer access still requires the consumer to uphold aliasing and lifetime rules. Formatting may show the contents when readable and serialization fails on an active writer.

The upstream basic and async suites passed 19 and 2 tests respectively. My consumer checked projected and cloned guards, filter failures, conflicts, formatting under mutation, serde failure and round trip, and four writers each performing 1,000 increments with two concurrent readers. Three negative type checks rejected sharing a cell containing Cell, sending its shared guard and sending a mutable guard over Rc. I did not run Miri, model-check atomics, simulate exhaustion or execute the portable-atomic branch.
