# cap_issue_verification_121 status

Implemented as a host-owned, opt-in sealed-test verifier for repository patches.

- `src/capabilities/cap_issue_verification_121.ts` contains the verifier, bounded reason enum, artifact-store/repository-access/runner seams, and a `createVerifyIssueTool` factory.
- The verifier is a fallback slice: it does not require `cap_repo_patch_delivery_119`.
- The host ingests the patch as a regular file in the principal-bound InputManifest, plus a sealed test bundle and a pinned base SHA.
- Verdicts are `resolved`, `unresolved`, or `blocked`, with a host-frozen reason enum that leaks no test names, counts, or indices.
- Integration with `export_repo_patch` is deferred until `cap_repo_patch_delivery_119` is merged on main.
