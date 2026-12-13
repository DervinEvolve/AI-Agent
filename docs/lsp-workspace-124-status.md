# LSP workspace 124: incomplete implementation

This change supplies bounded incremental stdio framing, lexical document/UTF-16 validation, and a bounded replacement-snapshot collector for push diagnostics. It does not register tools or enable the capability. Existing runtime behavior is unchanged.

The collector deliberately distinguishes no publication from an explicit empty publication. Both remain completeness=unproven. Its items are untrusted protocol values, not normalized runtime reports. Invoke it only on messages decoded by the bounded framing layer; enforce the call deadline externally.

Still required: inspected production runtime integration, workspace authorization and symlink-safe projection, generation locking, frozen configuration, pinned real server adapters and image, request/capability handling, output normalization, shared classification, authoritative container cleanup, and both language integration suites. Lexical validation alone does not authorize a path or prevent symlink escape. No host subprocess execution path is introduced.

Execution evidence: no workspace execution interface was available for this contribution. Baseline checks, typecheck, the seven added tests, full-suite execution, real-server measurements, and rootless-container integration have not been run here. There is no live semantic-navigation or production-execution claim. This is a protocol foundation, not delivery of the three requested tools.
