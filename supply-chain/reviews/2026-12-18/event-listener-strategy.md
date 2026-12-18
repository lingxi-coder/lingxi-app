# event-listener-strategy 0.5.4

Single source review by Codex (AI). Registry SHA-256 `8be9f3dfaaffdae2972880079a491a1a8bb7cbed0b8dd7a347f668b4150a3b93` matched the App lockfile.

Reviewed Cargo.toml, src/lib.rs and tests/easy_wrapper.rs. No build script. The synchronous wait method takes ownership, pins a local mutable reference once and reborrows the pinned value for each poll. It does not move the value after pinning, including on return and unwinding. Pin projections in the wrapper and generated types are delegated to pin-project-lite. The ordinary mutable accessor requires an unpinned mutable reference. The nonblocking strategy retains pending listeners and removes a ready listener. Blocking takes the listener and waits. Callers must supply a live listener, avoid blocking executor threads, and implement progress under the chosen strategy to avoid a busy loop.

An isolated macOS consumer ran the shipped generic wrapper test with and without the std feature, exercised pending and notified transitions, verified listener removal and polled a !Unpin inner value. With std it also exercised blocking completion and the pinned local wait. Three tests passed with std and two without default features. Assessed safe-to-deploy for the adapter. The listener library, projection macro, custom strategies and user futures need separate review.
