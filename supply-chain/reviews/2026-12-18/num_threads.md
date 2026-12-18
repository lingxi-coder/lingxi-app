# num_threads 0.1.7

Single AI review by Codex on 2026-12-18. SHA-256 `5c7398b9c8b70908f6371f47ed36737907c87c52af34c268fed0bf0ceb92ead9` matched the registry archive and App lock. Reviewed the archive inventory, Cargo manifest and all six Rust files. No build script. Cargo metadata includes the Unix dependency of time's local-offset feature.

The public count and predicate are fallible snapshots. Unsupported systems return None. Linux and Android read their own proc stat, split after the last closing parenthesis and parse the thread field as a nonzero count. AIX reads 16 bytes of the process status and reinterprets four initialized bytes as a native u32. FreeBSD checks sysctl success, returned and embedded record size and PID before reading the count.

Apple enumerates the current task's threads. On success it iterates the OS-provided array up to the returned count, releases each port right, then releases the array using the port size times count. This relies on the Mach contract and native pointer width. Release errors are ignored. The check is unsuitable as a synchronization primitive because threads can start or exit immediately after enumeration.

An independent consumer built offline on macOS observed one initial thread and correctly reported multiple threads for 1,000 count and predicate pairs with a live worker blocked on a channel. Other targets were inspected only. Assessment is safe-to-deploy for process introspection. This excludes libc and callers' synchronization logic.
