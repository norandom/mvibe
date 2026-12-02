# Multi-account Vibe profiles with instant switching

- **Date:** 2026-12-02
- **Status:** Proposed
- **Area:** `mvibe_auth`, `packages/opencode-vibe-oidc`, installer docs

## Intent

Today a mvibe installation has one credential source: the credential that normal
Vibe stores in the OS keyring. Changing accounts means signing in to Vibe again.
The user wants an unlimited number of named accounts, one active at a time, and
fast switching without a browser sign-in or a full OpenCode restart. They chose
saved credential copies over re-login.

The provider display name is chosen by the user. Each profile has a short ASCII
ID for commands and storage, and a free-form display name that may contain
Cyrillic. The ID is the key everywhere; the display name is presentation only.

## Goals

1. Save the current native Vibe credential as a named profile. Any number of
   profiles may exist.
2. Keep exactly one active profile. `profile use <id>` switches to it.
3. The next inference request uses the newly active profile. No browser
   sign-in, no `opencode service restart`.
4. A running OpenCode provider notices the switch, updates its display name and
   refreshes the authenticated model catalog without a restart.
5. Keep the existing native-keyring mode, which follows live Vibe credentials.
6. Keep profiles encrypted at rest and never print credentials.
7. Preserve the native Vibe keyring as read-only. mvibe must not write it.
8. Keep one provider ID (`vibe-oidc`); only its display name changes.

## Non-goals

- Registering several providers at once, or using several accounts in parallel.
- Auto-refreshing saved snapshots after Vibe renews the native credential.
- Multi-account support for the experimental OIDC auth source.
- Sharing profiles across machines, OS users, or the Docker container.
- Changing, migrating or repairing the native Vibe keyring.

## Anti-goals

- Silently falling back to the native credential when an active profile is
  configured but unreadable. That could send requests from the wrong account.
- Writing copies of credentials to the native Vibe keyring.
- Falling back to plaintext or environment API keys.
- Changing the stable provider ID or the existing bridge `hello`/`status`
  result shapes.

## Constraints and current facts

- `ExistingVibeSession` reads `ai.mistral.vibe` / `MISTRAL_API_KEY` freshly on
  every request. Native Vibe owns sign-in and renewal.
- The normal Vibe browser sign-in returns an opaque `api_key`-style credential.
  The container export already snapshots it, so snapshot reuse is an accepted
  operation.
- `pyproject.toml` is at `3.2.0`; the bridge accepts helper API major `3`.
  `tests/test_version_coupling.py` keeps the release major and
  `HELPER_API_MAJOR` in lockstep.
- The NDJSON bridge protocol is v1. Existing result models use
  `extra="forbid"`, so adding fields to `hello`, `status` or `resolve` would
  break older plugins. Adding a new optional method is safe for old plugins.
- The plugin registers provider ID `vibe-oidc` with display name
  `Mistral-Vibe`. The provider transform runs on every `ctx.provider.reload()`,
  so a cached display name can change on reload.
- The proxy also constructs `ExistingVibeSession`; profile selection will apply
  there automatically. The proxy is not a separate implementation target.

## Approaches considered

### A. Named credential profiles with a single active profile (chosen)

Save snapshots in mvibe's encrypted store, switch the active pointer, and let
the helper read the active profile on every request. The plugin reads the active
profile at startup and polls the helper for changes.

- Fast: the next request uses the new credential; UI catches up within the poll
  interval.
- Unlimited profiles, ASCII IDs, free-form display names.
- No browser, no restart.
- Trade-off: saved copies do not follow Vibe's renewal; re-save after a Vibe
  credential change.

### B. Profiles in config with restart

The same storage, but the active profile is an `opencode.json` option and a
restart applies it.

- Simpler plugin, no polling.
- Not fast; rejected because the user asked for quick switching.

### C. One provider per account

Each profile registers its own provider ID and name.

- Shows all accounts at once; contradicts the one-active choice.
- Requires dynamic provider IDs and per-profile helper instances; much larger
  change. Rejected.

## Design

### Vocabulary

- **Native mode**: no active profile; read the live Vibe keyring entry on every
  request, exactly as today.
- **Profile**: a saved credential snapshot plus a short ASCII ID and a display
  name.
- **Active profile**: the profile whose credential is used for new requests.
  `active` is a profile ID, or `null` for native mode.
- **Snapshot**: the credential value read from the native keyring at
  `profile save` time. It is not refreshed by mvibe.

### Storage

All files live in the existing per-user mvibe data directory:

- Windows: `%LOCALAPPDATA%\mvibe-auth\`
- macOS: `~/Library/Application Support/mvibe-auth/`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/mvibe-auth/`

This is the parent of the existing `credentials.v1.enc`, so reuse the existing
root calculation.

#### `profiles.v1.json` (non-secret metadata)

```json
{
  "version": 1,
  "active": "work",
  "profiles": {
    "work": {
      "name": "Рабочий Vibe",
      "revision": "7f4c2a9e6b1d4f0a8c3e5d7b9a1f2c4e",
      "saved_at": "2026-12-02T12:00:00Z"
    },
    "personal": {
      "name": "Личный Vibe",
      "revision": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      "saved_at": "2026-12-02T12:05:00Z"
    }
  }
}
```

- `active` is a profile ID or `null`.
- `name` is the user-chosen display name, UTF-8, 1-64 characters after
  trimming, no control characters.
- `revision` is a random non-secret token generated on every `profile save`.
  It changes when the credential snapshot is replaced, even if the ID, name and
  `saved_at` second are unchanged.
- `saved_at` is an ISO-8601 UTC timestamp for display.
- Missing file means native mode.
- A present but invalid file is an error, not a reason to use native mode.

#### `profiles.v1.enc` (encrypted credentials)

Fernet-encrypted JSON, using the existing keyring key:

- service `ai.mistral.vibe.oidc`
- entry `mvibe-auth:v1:fernet-key`

Payload:

```json
{
  "version": 1,
  "credentials": {
    "work": {
      "credential": "<opaque native credential>",
      "revision": "7f4c2a9e6b1d4f0a8c3e5d7b9a1f2c4e",
      "saved_at": "2026-12-02T12:00:00Z"
    }
  }
}
```

- The key is created on first write if absent. Key access is serialized.
- If the key is missing or the store cannot decrypt, fail closed with a safe
  `ProfileError`; never fall back to native credentials while a profile is
  active.
- Files are written with `mkstemp` in the same directory, `0600` where the OS
  supports it, then `os.replace` for an atomic replacement.
- Mutations take a cross-process `filelock` on `profiles.lock`. Readers do not
  need the lock because every replacement is atomic.

Write order for mutations:

- `save`: encrypted store first, then metadata. The same new `revision` is
  written to both; metadata is the change token the plugin compares.
- `remove`: metadata first, then encrypted store.
- `use` / `rename`: metadata only.

If a process dies between the two writes, the next successful mutation repairs
the orphan; readers use metadata as the active account and fail closed if the
encrypted entry for that ID is missing.

An orphaned credential or metadata entry is harmless but should be cleaned up by
the next successful mutation.

### Profile identifiers and display names

- ID: `^[a-z0-9][a-z0-9_-]{0,31}$`, lowercase ASCII, at most 32 characters.
  This is what appears in commands, JSON keys and logs. It avoids Cyrillic and
  shell-encoding problems.
- `native` is reserved and cannot be a profile ID.
- Display name: any non-empty UTF-8 string of at most 64 characters after
  trimming, with no Unicode control characters. Cyrillic is explicitly
  supported.
- IDs are unique. Display names do not have to be unique.
- Default display name for a new profile when `--name` is omitted: the ID
  itself. `--replace` preserves the existing name when `--name` is omitted.

### CLI

Add a `profile` command family to the installed Python entry point. The exact
interpreter is the one configured in `helperCommand`.

```text
<python> -m mvibe_auth profile list
<python> -m mvibe_auth profile save <id> [--name "<display>"] [--replace]
<python> -m mvibe_auth profile use <id>
<python> -m mvibe_auth profile use --native
<python> -m mvibe_auth profile rename <id> --name "<display>"
<python> -m mvibe_auth profile remove <id> [--force]
```

Behavior:

- `save` reads the current native keyring credential, validates its shape, and
  stores it. `--name` is optional. A new profile without `--name` uses its ID
  as the display name. `--replace` without `--name` preserves the existing
  display name, so the recovery command never discards a Cyrillic name. If the
  ID already exists, `--replace` is required. It does not switch.
- `use <id>` requires the profile to exist and have a credential; writes
  `active`.
- `use --native` writes `active: null`; live keyring reads resume.
- `rename` changes only the display name. If the profile is active, the running
  provider must pick up the new name from `profile.status`.
- `remove` refuses to remove the active profile unless `--force` is given;
  `--force` switches to native first.
- `list` prints a table of ID, display name, active marker and `saved_at`.
  The native row is shown when `active` is `null`. It never prints credentials.
- All user-facing output is UTF-8. On Windows, reconfigure stdout/stderr with
  `encoding="utf-8", errors="replace"` where available.
- Exit codes: `0` success, `2` usage/validation, `1` storage/keyring/runtime.

Add `mvibe_auth/profile_cli.py` for argparse and presentation. The storage and
validation rules belong in `mvibe_auth/profiles.py`, not the CLI.

### Authentication helper

`ExistingVibeSession` becomes the reader of the active profile:

1. Read `profiles.v1.json` on each `_read` call.
2. If `active` is `null` or the file is absent, read the native keyring exactly
   as today.
3. If `active` is a profile ID, read and decrypt `profiles.v1.enc`, then use
   that profile's credential.
4. If the active profile or its credential is missing, raise
   `AuthError(AuthFailure("missing"))`; never fall back to native.
5. Compute the existing HMAC revision from the effective credential. The
   account-plan cache and request metadata continue to work unchanged.

Keep the read path bounded and asynchronous in the same style as the existing
keyring read. Cache the decrypted credential keyed by the two files'
`(mtime_ns, size)` so hot inference paths do not decrypt the whole store on every
request. Invalidate on any file replacement. The cached credential is never
logged or included in diagnostics.

`status()` reports `signed_in` based on the effective credential source.
`start_login` remains unsupported in existing-vibe mode.

Expose a small read-only property with the active profile ID, name and revision
for the bridge error path and `profile.status`. A missing active profile gets a
profile-specific message:

```text
Active Vibe profile '<id>' has no saved credential; sign in through Vibe and
run profile save '<id>' --replace.
```

The native-missing message remains `NATIVE_SIGN_IN_MESSAGE`.

`bridge.py` adds `profile.status` dispatch. For `AuthSession` (OIDC mode) it
returns the native sentinel, because profiles are an existing-vibe feature.

### Bridge protocol extension

Add one optional method; do not change `hello`, `status` or `resolve`:

```text
method: "profile.status"
params: {}
result: { "active": string, "name": string, "revision": string }
```

- `active` is the profile ID, or `""` for native mode.
- `name` is the display name, or `""` for native mode.
- `revision` is the active profile's change token, or `""` for native mode.
- It reads only metadata, never credentials or the network.
- Old plugins never call it, so old plugin + new helper remains compatible.
- New plugin + old helper gets `unknown_method`. In native mode the plugin keeps
  working and keeps reading the local metadata. When a profile is active, the
  plugin sets the fatal disagreement guard and refuses to serve requests rather
  than silently using the native credential.

Update the canonical schema, TypeScript protocol types and Python protocol
models. Keep the wire version at `1`; this is an additive method.

### OpenCode provider

Profile logic runs only when `authSource` is `existing-vibe`. The experimental
OIDC mode keeps its current single-store behavior and ignores the profile files.

#### Display name

Add an optional `providerName` plugin option:

- Non-empty trimmed string, at most 64 characters, no control characters.
- When set, it always wins.
- Otherwise use the active profile's display name.
- Otherwise use `Mistral-Vibe`.

The provider transform reads a cached `currentName` variable, so a
`ctx.provider.reload()` publishes the changed name. The provider ID remains
`vibe-oidc`.

#### Startup

1. Resolve the profile metadata path with the same platform rules as Python.
2. Read `profiles.v1.json` synchronously at setup. Missing file means native
   mode. Invalid JSON gets a fixed diagnostic and a default name; the helper
   will fail closed on requests.
3. If an active profile exists, call `profile.status` once during setup to
   verify helper support. A successful call supplies the authoritative name.
   `unknown_method` fails setup with a message naming the version requirement.
   Other helper errors get a diagnostic and do not block registration; requests
   will report the auth failure.
4. If no active profile exists, do not start the helper and do not call
   `profile.status`; native mode keeps today's lazy startup.

#### Change detection and disagreement guard

The plugin re-reads `profiles.v1.json` on every poll tick; it does not stop
polling after one `unknown_method`. The file is the local claim about the
selected account, and `profile.status` is the helper's execution claim. They
must agree.

Start a profile poll after setup:

- Every 1000 ms, read `profiles.v1.json` first. This is a small local file and
  never starts the helper.
- If `ctx.integration.connection.active(providerID)` is empty, update the
  cached local claim and return. Do not spawn the helper while disconnected.
- If the local claim has an active profile, or the previous helper claim did,
  call `profile.status` through the existing `StdioBridge`. Skip a tick if the
  previous poll is still running.
- Compare `(active, name, revision)` from the file with the helper response:
  - If the plugin sees an active profile and the helper reports native, or the
    helper reports a different active ID or revision, set the fatal
    disagreement guard. This covers an old helper, a data-directory mismatch
    (`XDG_DATA_HOME` differs between the shell and the app), and a stale or
    corrupt metadata claim. Never fall back to native credentials.
  - If the plugin sees native and the helper reports an active profile, set the
    same guard: the app and helper disagree about which account is selected.
  - If one side cannot be read but the other can, set the guard. Fail closed.
- On an agreed change:
  - name-only change: update `currentName` (unless `providerName` is set) and
    call `ctx.provider.reload()`. Keep the catalog.
  - `active` or `revision` change: update `currentName`, clear the published
    catalog first, call `ctx.provider.reload()`, then call `catalog.refresh()`.
    Clearing is the account boundary; the previous account's models must not
    remain selectable under the new name during discovery. Expose this as a
    catalog method (for example `catalog.invalidate()`) that clears the
    committed snapshot and reloads the provider before discovery starts.
- If `profile.status` returns `unknown_method` while the local claim is native,
  keep polling the file, do not spawn further helper checks, and log one
  diagnostic. If the local claim later becomes an active profile, attempt
  `profile.status` again; `unknown_method` then sets the fatal guard. Switching
  back to native clears the guard on the next tick.
- If the local claim is native and the helper claim is native, clear the guard.
  A compatible helper that later appears may also clear it.
- Other helper errors: log at most once per failure class and retry on the next
  tick. Do not clear an existing fatal guard on a transport error.
- Cleanup aborts the poll and waits for an in-flight poll before closing the
  bridge.

#### Request path

`createProviderFetch` gains a small guard callback. When the fatal profile guard
is set, it throws a `BridgeError("incompatible", ...)` before resolving
credentials. This is the fail-closed boundary for an old helper, a data-directory
mismatch or a broken profile store.

The TS bridge intentionally replaces helper error messages with a fixed safe
message, so the profile-specific helper hint never reaches the plugin. The
plugin therefore builds the 401 hint from its own active-profile state:
replace the generic "sign in through Vibe" text with "active Vibe profile
`<id>` (<name>) was rejected or is missing; sign in through Vibe and run
`profile save <id> --replace`". The helper message remains useful for direct
library and CLI consumers.

### Proxy

`proxy.py` already constructs `ExistingVibeSession`, so it follows the active
profile on its next request. No proxy-specific switching code is added. The
Docker container has its own data directory and is explicitly out of scope.

### Compatibility matrix

| Plugin | Helper | Native mode | Profile mode |
|---|---|---|---|
| new | new | works | works |
| old | new | works | requests use the profile; no name/catalog refresh |
| new | old | works | setup error at startup; runtime switch sets the fatal disagreement guard |
| old | old | works | profiles cannot be created |

Release as `3.3.0`; keep `HELPER_API_MAJOR = 3`. Update `uv.lock` and the
provider package version together.

### Security and privacy

- `profiles.v1.enc` is a bearer-credential copy. Fernet encryption plus the
  OS-keyring key is the at-rest boundary. File mode `0600` where available.
- Metadata contains IDs and display names only; no secrets.
- Logs and CLI output never include credential values. Errors use fixed
  messages; profile IDs are ASCII and safe to name.
- A missing key, corrupt store or unreadable profile fails closed. Native
  fallback is allowed only when no profile is active.
- `profile save` reads the native keyring but never writes it.
- The profile store is not portable: copying the encrypted file without the OS
  keyring key does not transfer credentials.

### Error handling

- Invalid ID or display name: CLI exit `2`, fixed message.
- Unknown profile on `use`/`rename`/`remove`: exit `2`, list available IDs.
- Existing ID on `save` without `--replace`: exit `2`.
- Keyring unavailable, key missing, decrypt failure: exit `1`, safe message.
- Active profile missing at request time: `missing` auth failure with the
  profile-specific hint; no native fallback.
- Corrupt metadata file: metadata read error; the plugin treats the unknown
  local claim as a disagreement and fails closed; the helper fails closed too.
- Old helper with an active profile: setup error at startup, or the fatal
  disagreement guard if the profile becomes active at runtime.

### Testing

Python:

- Validation: ASCII IDs, reserved `native`, Cyrillic display names, control
  characters, length limits.
- Store: atomic save/load, file modes, encryption at rest (credential bytes are
  absent from the encrypted file), corrupt/truncated store fails safely,
  concurrent writers serialize, key creation reuse.
- CLI: list/save/use/rename/remove, `--replace` with and without `--name`,
  display-name preservation, `--force`, unknown IDs, UTF-8 output, no
  credential in output.
- Session: native mode unchanged; active profile credential used; missing
  profile fails closed; revision changes; `status` matches the effective source.
  A `--replace` with the same credential still changes the revision.
- Bridge: `profile.status` native and profile results; OIDC mode sentinel;
  protocol/schema fixtures.

TypeScript:

- Platform path resolution for Windows, macOS and Linux, including
  `LOCALAPPDATA` and `XDG_DATA_HOME`.
- Startup name: profile name, `providerName` override, native default, invalid
  metadata diagnostic.
- Poll: re-reads the file every tick; detects active, name and revision
  changes; name-only changes keep the catalog; account changes clear it before
  discovery; skips helper calls while disconnected; does not spawn the helper
  in native mode; keeps polling after `unknown_method` in native mode;
  fail-closed guard rejects requests on disagreement.
- Guard recovery: switching back to native clears the guard; a compatible
  helper claim matching the file clears it.
- Replacement: `profile save --replace` changes the revision and triggers a
  catalog refresh even when the ID and name are unchanged.
- Cleanup: timer and in-flight poll are stopped.
- Existing registration and catalog tests remain green.

Offline gates:

- `uv run --locked --offline ruff check .`
- `uv run --locked --offline pytest`
- `bun run lint`, `bun run typecheck`, `bun run build`, `bun test` in
  `packages/opencode-vibe-oidc`
- No live inference or real keyring access in the suite. A manual live check
  is documented but not claimed as automated evidence.

### Documentation

- Add `docs/account-profiles.md`: concepts, CLI examples, snapshot staleness,
  security, switching, and troubleshooting.
- Update `README.md` with the quick save/use workflow.
- Update `docs/opencode-provider.md` for `providerName`, the `profile.status`
  method and version matching.
- Update `docs/auth-library.md` and `docs/vibe-authentication.md` to describe
  snapshots alongside the live native keyring.
- Update `docs/release-notes.md` for `3.3.0`.

## Decisions left to the builder

These are implementation choices that do not change the product behavior:

- argparse layout and exact help text.
- Poll interval inside the stated 1000 ms behavior and timer injection style.
- Whether to extract the Fernet key accessor into a shared helper or duplicate
  the small existing accessor.
- Test file organization and fixture names.
- Whether to add an optional `profile check` command later; it is out of scope
  for this design.
