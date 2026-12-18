# ptr_meta_derive 0.3.2

Single source review by Codex (AI). Registry SHA-256 `1c8d9ca532f185d5d4db7a7c9d51420b452168ea1c2b913953281bd6fe1fcbd0` matches the App lock.

Reviewed the normalized manifest and both Rust files. No build script. The attribute parser accepts one crate selector, defaults to ::ptr_meta and rejects duplicate or unknown options. The compiler host only parses and emits tokens. Both expansions produce unsafe implementations. Checked the Pointee safety contract in ptr_meta 0.3.2 against each generated metadata type.

The derive rejects enums, unions and structs without fields. It forwards the last field's metadata under a Pointee bound, matching the trailing dynamically sized field rule. Generic parameters and predicates are preserved. The attribute emits the original trait and associates its dyn object with DynMetadata<Self>, matching the vtable representation expected by the trait. Neither expansion dereferences pointers or constructs values. Correctness requires the real ptr_meta contract at the selected path and sound implementations on trailing field types. Users must trust the Rust input and any explicit crate path.

An offline macOS host probe verified a generic struct with a trailing byte slice round-tripped length 3 through a raw pointer without dereferencing it. A dyn trait probe verified the reported size of the underlying usize. Assessed safe-to-deploy for this macro crate. The runtime pointer implementation and proc macro dependencies are outside the scope of this record.
