# App channels and utility review, 2026-12-22

Codex (AI), one reviewer. Each exact crates.io archive was checked against the App lock by SHA-256. I verified that the archives contained regular files with the same bytes and paths as the extracted crates except Cargo's .cargo-ok. I inspected the manifests and deployed Rust code. No build scripts, native code or unsafe blocks in these packages. My conclusion for each is safe-to-deploy under the API assumptions below. The tests used offline consumers with rustc 1.98.1 on macOS ARM64. The separate queue, arithmetic, listener, pinning and other dependencies require their own review. This is not exhaustive execution of all feature combinations or thread schedules.

## async-channel 2.5.0

Archive SHA-256 `924ed96dd52d1b75e9c1a3e6275715fd320f5f9439fb5a4a11fa51f4221158d2`.

The single src/lib.rs forbids unsafe code. Sender and Receiver share a concurrent queue and events through Arc. Producers notify waiting receivers and stream pollers. A successful pop notifies a sender. Send futures keep ownership of a full-queue message in an Option and recover it on closure. The send, receive and close wait loops retry the condition after subscribing to avoid a notification gap. Stream polling separately registers a listener, retries on empty and clears registration on success or closure. The last endpoint of either kind closes the queue and wakes the four listener groups. Cloning uses relaxed counter increments and dropping uses AcqRel decrements. A weak endpoint still holds the allocation, but upgrade checks queue closure and refuses to increment zero. Concurrent closure can still make a returned handle unusable. Extreme clone counts lead to an explicit abort or deliberate double panic without std.

Use positive bounded capacities for producers without external admission control. Unbounded queues can consume memory, forced sends can discard the oldest item, and blocking waits can deadlock an executor. Completed futures must not be repolled. I checked full and empty results, cancellation of a pending sender, force replacement, stream polling, closure and draining, weak upgrades and last-sender closure. Four blocking producer threads sent 2,000 distinct messages through capacity two and the collected set matched exactly. No wasm or portable-atomic execution.

## async-broadcast 0.7.2

Archive SHA-256 `435a87a52755b8f27fcf321ac4f04b2802e337c8c4872923137471ec39c37532`.

The single src/lib.rs forbids unsafe code. A mutex protects the deque, sequence number, listener events and endpoint counts. Each entry records its remaining active readers. The last reader moves the front value out while earlier readers clone it. Receiver clones add claims for unread entries, newly subscribed receivers start at the tail, and dropping a receiver drains its own claims. Inactive receivers hold the channel open without adding message claims. Polling retries after registering, and explicit closure wakes outstanding listeners. Enabling overflow or shrinking capacity can advance the head past a reader. Direct receive reports the skip count but the Stream implementation silently continues. Debug formatting can expose queued data.

Use positive, bounded capacities even for later resizing. The setter does not recheck the constructor's nonzero condition. At zero with overflow enabled the full test based on equality can allow the queue to grow. Do not rely on a policy change alone waking existing waiters. Payload cloning and destruction and some notifications occur under the mutex. Avoid panicking or reentrant payload operations or wakers that can poison or deadlock it. My consumer checked a cloned versus new receiver, full and overflow results, Stream skipping, capacity shrink and exact lag counts, receiver drop, deactivation, reactivation of a waiting broadcast and draining after close.

## approx 0.5.1

Archive SHA-256 `cab112f0a86d568ea0e627cc1d6be74a1e9cd55214684db5561995f6dad897c6`.

I read src/lib.rs, macros.rs, abs_diff_eq.rs, relative_eq.rs and ulps_eq.rs. The no_std library provides comparison traits, option builders and assertions. Unsigned differences subtract the smaller value from the larger. Signed subtraction and absolute value require representable results or they can panic in checked builds or wrap in optimized builds. Relative comparison accepts exact equality, checks infinities and compares absolute difference against epsilon and the larger magnitude times tolerance. ULP comparison first tries absolute tolerance, checks signum and compares ordered bit differences. It can accept the largest finite value and adjacent infinity. Explicitly validate finiteness if required. Slice comparisons check equal lengths, complex components are checked separately and RefCell access assumes compatible borrows. Assertion failures format values using Debug and panic.

I checked all 65,536 u8 pairs at tolerance three against u8::abs_diff, a representable signed difference, relative scales, NaNs and infinities, neighboring float encodings and the infinity boundary, unequal-length slices, the optional complex implementation and single evaluation of an assertion operand.

## quick-error 2.0.1

Archive SHA-256 `a993555f31e5a609f617c12db6250dedcac1b0a85076912c436e6fc9b2c8e6a3`.

The only library src/lib.rs implements a declarative macro plus Context and ResultExt without dependencies. I inspected the recursive token sorting, attribute and visibility handling, unit, tuple and struct patterns, optional wrappers and generated Display, Error, From and context conversions. Source and message logic executes supplied expressions. Without an explicit display rule the generated code uses Debug, potentially exposing data. Mapping a unit error can discard the input. Context uses map_err and leaves success untouched. Recursive macro invocations require the expected name in scope. There is no runtime initialization, file, process or network access of its own.

All 19 upstream unit tests passed. I verified a unit conversion, wrapped I/O error display and source, named fields with a borrowed string context and preserved success. A probe of the named-field generic AsRef<str> context form failed to compile because the generated method takes Context<str, _> where Context<T, _> is expected. The concrete borrowed-string form compiled and passed. This is a compile-time limitation on that syntax.
