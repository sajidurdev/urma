# Contributing

Bug fixes, documentation corrections, tests, and improvements within Urma's
[supported scope](../README.md#supported-sources-and-limitations) are welcome.
For vulnerabilities, use the [private reporting process](SECURITY.md#report-a-vulnerability).

## Development setup

Use Node.js 24 from [`.node-version`](../.node-version) and the exact pnpm version
in [`package.json`](../package.json). Install `ffmpeg`, `ffprobe`, and `yt-dlp`
on `PATH`; the FFmpeg build must include `libx264`. Packaged Urma installations
manage their own native tools and do not add them to your development shell.
Tests use isolated temporary data and local media; HTTP fixtures need loopback access.

From the repository root, install dependencies and run the checks:

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` type-checks and runs the unit and integration suites. To run one
suite, use `pnpm test:unit` or `pnpm test:integration`; each builds first.
For package metadata, CI, or release changes, also run:

```sh
node scripts/validate-metadata.mjs
node --test scripts/tests/*.test.mjs
```

For documentation changes, check links and examples against current behavior.
Keep setup in the README, tool contracts in the [tool reference](../docs/TOOLS.md),
and trust boundaries in the [security policy](SECURITY.md). Finish with
`git diff --check`.

## Prepare a change

Keep changes focused and follow nearby code and tests. Put coverage in
[`tests/unit`](../tests/unit) or [`tests/integration`](../tests/integration),
checking observable behavior and meaningful failure cases. Separate unrelated
refactors. Explain non-obvious constraints rather than narrating the implementation.

Tool arguments, public outputs, source references, timestamps, pagination,
configuration, and limits are client contracts. Update schemas, projections,
tests, and the tool reference together when changing them. Preserve existing
investigations and saved evidence when adding optional features.

## Engineering invariants

- Keep source identity, snapshot revision, and content hashes distinct. Cache
  keys include the snapshot and applicable timing/crop contract; equal request
  parameters alone do not prove equal content.
- Investigations stay pinned to their snapshots. Pin local video/sidecar bytes;
  pin remote captions on first successful acquisition. Repair must preserve
  pinned content rather than silently substitute changed provider data.
- Keep requested, nominal, and measured timestamps distinct. Verify that
  acquired media covers the requested times, and keep captions and frames
  aligned to the source timeline.
- Count only returned evidence as observed. Preserve crop coordinates and
  sampling gaps when presenting selected frames.
- Panels, rulers, hints, and grouping are presentations or analysis. Keep
  canonical frames and every original observation/resource available. Grouping
  must not change evidence counts, gaps, authorization, or source identity.
- Resource authorization belongs to an investigation's returned artifacts.
  Cache hits and guessed hashes never grant access. Resource reads validate
  saved bytes and do not reacquire missing evidence or add observations.
- Bound acquisition, analysis, memory allocations, output, and subprocess work.
  Cancellation must clean up process trees and temporary files. Shared work
  stops only when its last observer detaches. Failed work cannot be recorded
  as a successful acquisition; earlier independently validated outputs may remain.
- Preserve the meaning of saved data and the documented lifetime of continuation
  tokens when changing schemas or tool responses.
- Stage installations separately under one lock, verify them before activation,
  and replace the active selector atomically. Do not overwrite a running generation
  or add network acquisition to normal launcher startup.

All acquisition paths must preserve the [file, network, subprocess, and untrusted-content
boundaries](SECURITY.md#trust-boundaries). Follow existing validation paths when
adding a source, media format, or analysis option.

## Releases and pull requests

Use the [CI workflow](workflows/ci.yml) for supported runtimes and the
[release workflow](workflows/release.yml) for package qualification and
publication. When updating native tools, verify that the upstream artifacts
will be available for future installations. Maintainers coordinate version
changes and publication.

Pull requests should explain the problem, resulting behavior, and validation.
Include reproduction steps for fixes and state any check that failed or could
not run. Keep the final title and description aligned with the submitted change.

## License

Contributions are submitted under [Apache License 2.0](../LICENSE), subject to
its contribution terms. Submit only material you have the right to contribute,
and retain applicable third-party licenses and attribution notices.
