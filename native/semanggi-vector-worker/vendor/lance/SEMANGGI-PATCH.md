# Lance 0.29.0 local patch

This directory is the `lance` 0.29.0 crates.io source, licensed under Apache-2.0.
The upstream crate archive SHA-256 is
`cc6acee7cab66a2fbb68238ba9dd83a8b4fea4bedad02e2ef2ebb8f35f0cdd09`.

The only source change is `#![recursion_limit = "256"]` in `src/lib.rs`, needed
to compile this pinned version with Rust 1.99.1. The Apache-2.0 license text is
included in `LICENSE-APACHE-2.0`. Reassess this patch when updating Lance or the
toolchain; the remaining dependency and redistribution review still applies.
