# Pinned WASI artifacts

`generate.mjs` downloads the exact URLs in `shiro/wasi-packages.ts` and reads their
named atoms, filesystem mappings, package annotations and resource files with
upstream `webc` 10.0.1. `Cargo.lock` pins the inspector's dependencies. Rust is a
development tool for this audit; no Rust or WebC decoder ships in the browser.

Run from the repository root with a stable Rust toolchain:

```bash
npx tsx scripts/wasi-artifacts/generate.mjs /tmp/reviewed-pins.ts
diff -u shiro/wasi-artifact-pins.ts /tmp/reviewed-pins.ts
```

Review the atom names, aliases, resources, imports and licenses before adopting
an updated pin file. Runtime offsets are trusted only after both the complete
container length and SHA-256 match. Individual atoms are also hashed and
validated before compilation. Cache keys include package version and container
hash; aliases share a compiled entry only when they select the same atom.

Name-only legacy caches contain guessed atoms without provenance or resource
volumes. They are not reused or advertised as current installations. Removal
discards those records as well as all current compiled entries for the artifact.

`upstream` records the package's own license/source annotations, without guessing
missing information. Packages with missing or vague license annotations still
need a source/license audit before new distribution or migration acceptance.

## Raw uutils artifact

The explicit coreutils package is the raw multicall build upstream publishes at
`https://uutils.org/wasm/uutils.wasm`, copied into `public/shiro/wasm/` and served
by FreeGent: upstream rebuilds that URL in place, which broke the pin more than
once. The manifest version is the source commit published with it (`version.js`;
copied 2026-12-22, `11692a47e0042858490b274bbd38f5b48770b896`), 13,441,353 bytes,
SHA-256 `22270238b6591141479bc693ca41b1c6043f65bacac0253cc9863a02117e576d`.
The pin records the MIT source/license (`COREUTILS-LICENSE`), `wasm32-wasip1`
target and `feat_wasm` build feature from the upstream publication metadata. This
is an audited download, not a claim that FreeGent has reproduced that build
locally. To update, download the file and `version.js`, save it under a name with
the new commit, and change the manifest and pin together.

`generate.mjs` verifies raw modules against their existing reviewed pins;
WebC inspection applies only to containers. Review updated upstream source,
publication metadata, imports, applet coverage and distribution requirements
before adopting a new raw pin. Changes to the URL alone never update the
accepted hash. Explicit applet argv mappings live in the package manifest;
passing those alternatives does not activate normal command family migrations.

## Reproducible CLI builds and executable loader integrity

`build-jq.sh`, `build-zstd.sh`, `build-lua.sh`, `build-bc.sh`, `build-cal.sh`
and `build-cowsay.sh` check pinned source/toolchain downloads and their resulting
artifact hashes before replacing public assets. Their compiler/platform notes,
source hashes and limitations are recorded in `ARTIFACT_PINS`. License notices
are shipped beside raw artifacts. The recipes require native development tools;
those tools are not browser command dependencies.

jq selects 1.8.2 after auditing the upstream 1.6 security issues. Compiler names
in its embedded build-configuration string are stable, with the verified SDK
first on PATH throughout configure and make. GNU feature declarations select
real WASI secure entropy rather than a time/PID fallback. The native fixture
binary is independently pinned by the native-tools manifest of the byte-comparison corpus;
its `native-tools.py --prepare` fetches it, and `FG_NATIVE_TOOLS` hands that helper to `scripts/exec-diff.sh`.
References bind that binary read-only at `/usr/bin/jq` inside bubblewrap;
the host installation is untouched. Prior 1.6 measurements are retained.

`SEVENZIP_ASSET_PINS` also records both Emscripten JS loaders and WASM for
7z-wasm 1.2.0. The browser verifies JS and WASM before importing a Blob module
inside the opaque frame. Node parity helpers verify the corresponding UMD
loader before loading it. No executable loader is imported before integrity
validation. Source/dependency audits, licensing provenance, full cancellation
and resource limits are separate gates; hashing is not a security proof.

## util-linux rev and hexdump

`build-util-linux.sh` builds the upstream 2.37.2 sources with the same GNU getopt
semantics as the native reference, using the pinned GNU sed 4.8 source and SDK 27.
Two independent builds and a third finalized recipe reproduce the rev and hexdump
hashes. Shared libc adapters handle descriptors and C-locale diagnostics; algorithms
remain upstream. Both active command routes use generic catalog package adapters.
The permanent corpus includes Unicode, invalid encoding, binary input, offsets,
formats, multiple files and failures, comparing raw bytes against two native runs.

The source archive and license notices are served alongside the WASM files;
[UTIL-LINUX-SOURCE.md](../../public/shiro/wasm/UTIL-LINUX-SOURCE.md) records build
changes, dependencies and distribution information. No complete security audit
or resource-quota acceptance is claimed.
