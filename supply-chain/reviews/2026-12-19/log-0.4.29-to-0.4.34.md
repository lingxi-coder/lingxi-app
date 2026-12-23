# log 0.4.29 to 0.4.34

One delta review by Codex (AI), shared by App and Runtime. Existing Google and Mozilla audits cover the base through 0.4.29. I verified every extracted file against its registry archive and matched SHA-256 to the two project locks before unifying the versions.

- 0.4.29 5e5032e24019045c762d3c0f28f5b6b8bbf38563a65908389bf7978758920897
- 0.4.34 f9f8bd3e56ce4dfc153cf470fffbfa98c7620958b312ca5c3a4b8d5181fd13c6

I reviewed the manifest changes and code delta in src/lib.rs, __private_api.rs, kv/key.rs, kv/value.rs, macros.rs and tests/macros.rs. The MSRV rises to 1.71 and std implies alloc. The boxed logger can now be installed with alloc and pointer atomics. Its existing process-lifetime Box::leak remains inside the initialization closure. No new build hook, production dependency or unsafe block appears in the delta.

Key and the internal slice now preserve static versus borrowed provenance. Identifier and literal macro arms use a static string, expression keys borrow the supplied string, and only the static variant exposes a static reference. Equality, ordering and hashing all use string contents. Address value adapters use Display on supplied values without network calls. Treat logged IP addresses and ports as potentially sensitive and filter at the caller or sink. There is no automatic redaction.

With rustc 1.94.0 I built the unmodified library without features and with alloc alone. The std + alloc + kv unit suite passed 47 tests and I separately ran the debug-ignored static level test successfully. All 23 macro tests passed, including static keys and network types. Optional external serialization backends were not run. Assessment is safe-to-deploy for this delta.
