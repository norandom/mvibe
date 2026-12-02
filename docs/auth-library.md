# Shared authentication library

## Recommended existing-login session

`ExistingVibeSession` reuses the credential stored by normal Vibe browser
sign-in. The direct provider and default proxy use it through the same Python
implementation. It reads the native keyring freshly, performs no credential
writes or refresh, and never falls back to an environment API key. Normal Vibe
owns renewal. `resolve` accepts only the supported HTTPS Mistral inference paths.
Its `vibe_credential` snapshot uses the native `/api/vibe/whoami` plan lookup.

The user confirmed correct Vibe quota usage in OpenCode after the integration.
This account-specific result supersedes the older pending statements below;
it does not establish quota equivalence for direct ID-token OIDC. See
[the technical writeup](vibe-authentication.md) for architecture and evidence.

Import `ExistingVibeSession` from `mvibe_auth`, await `resolve` with a supported
inference URL, and always await `close` when finished. Apply the snapshot headers
only to its validated target and never log them. Unlike the experimental session
below, this session delegates browser sign-in and renewal to normal Vibe.

### Vibe account profiles

`ExistingVibeSession` also reads the active Vibe profile when one is selected.
Profiles live in the same per-user data directory as the OIDC store, under
`profiles.v1.json` (non-secret metadata: IDs, display names, revisions and
timestamps) and `profiles.v1.enc` (Fernet-encrypted credential snapshots, keyed
by the same OS-keyring short key, service `ai.mistral.vibe.oidc`, entry
`mvibe-auth:v1:fernet-key`). The metadata file's `active` field holds either a
profile ID or `null`.

On every read the session checks `profiles.v1.json` first. When `active` is
`null` or the file is absent, it reads the live native keyring exactly as
before — this is native mode. When `active` names a profile, the session decrypts
that profile's credential from `profiles.v1.enc` and uses it; the native keyring
is not read. A credential is a snapshot taken at `profile save` time and is
never refreshed by mvibe, so re-save a profile after a Vibe credential change.

If the active profile or its credential is missing, the session raises a
`missing` auth failure and never falls back to the native credential. Native
fallback happens only when no profile is active. A present but invalid metadata
file is an error, not a reason to use native mode. `status()` reports
`signed_in` from the effective credential source, and a read-only
`profile_status()` exposes the active profile's ID, name and revision for the
bridge's `profile.status` method.

## Experimental OIDC session reference

`mvibe_auth` exposes `AuthConfig`, `AuthSession`, immutable `AuthSnapshot` and
typed login/error results. Both Python consumers and the provider's Python helper
use this implementation for login, validation, refresh, storage and tenant
selection. The library has no dependency on the proxy application or OpenCode.
The [provider guide](opencode-provider.md) covers the adapter and both consumer
routes; these examples exercise the Python API. Prepare the independent library
with `uv sync --locked --python 3.12 --no-dev --no-editable`. FastAPI/Uvicorn are
optional proxy dependencies. Distribution/API 0.1.0 and bridge protocol 1 are
independent of Vibe 3.0.4 source provenance; the adapter accepts API major 0.
Use a uv-managed environment and interpreter, never a bare Python/WindowsApps
alias. The [README](../README.md) separates online preparation from offline checks.

## Explicit sign-in

Pass an enabled `AuthConfig`, or use `AuthConfig.from_env()` after setting
`VIBE_CLI_OIDC_ENABLED=true` and the issuer/client/audience settings appropriate
to your registration. Configuration is immutable and captured at construction;
create a new session to change it. Python 3.12 or newer is required.

This function asks the caller to present a browser URL. `start_login` returns
only after the callback listener is ready. A matching stored identity returns
an empty URL and `reused_current`; `force=True` requests browser authorization.

```python
from mvibe_auth import AuthSession, AuthFailure, AuthError

async def sign_in(config, present_url, *, force=False):
    session = AuthSession(config)
    try:
        handle = await session.start_login(force=force)
        if handle.authorization_url:
            present_url(handle.authorization_url)
        outcome = await session.wait_login(handle.attempt_id)
        if isinstance(outcome, AuthFailure):
            raise AuthError(outcome)
        return outcome
    finally:
        await session.close()
```

`completed` means validated credentials were committed. `reused_current` means
the current stored identity was retained; it does not claim that a newly
browser-selected account was saved. A matching stored identity can still require
refresh or re-login when resolving a request. The library never opens a browser
from `status()` or `resolve()`. `status()` reports only `signed_in` and
`config_match` and does not validate freshness or entitlement.

## Resolve for every request

Keep one session for a consumer's lifetime and close it in the consumer's
`finally`/shutdown path. Call this function immediately before each approved
inference request. The caller owns its HTTP transport, disables redirects and
must avoid logging or persisting the returned headers.

```python
async def prepare_request(session, target_url):
    snapshot = await session.resolve(target_url)
    return snapshot.headers
```

The immutable snapshot contains inference ID-token and tenant headers plus a
exact native `User-Agent`: `mistral-client-python/Mistral-Vibe/3.0.4`.
Both consumers send this resolved header with the authoritative credentials.
Native completion-body attribution is built separately by
`mvibe_auth.request_metadata`, keeping AuthSession authentication-only. This adds
native request identification;
the expected Vibe quota attribution for this direct ID-token route failed on
the tested account despite HTTP success. Session context and account-derived
plan metadata belong to the separate request metadata builder.
The snapshot also contains
`expires_at`, an opaque `revision` and the validated `target`. It contains no
refresh token. Use the headers only for that target; do not forward them after
a redirect. Snapshot representations hide headers, but explicit access to
`snapshot.headers` yields secrets. Authorization URLs and callback values must
also be kept out of diagnostics. `AuthError.failure` has a safe code/message
and `retryable` flag; it does not expose raw issuer or keyring errors.

Both access and inference ID tokens need more than 30 seconds of remaining
lifetime. A resolution reloads authoritative storage, refreshes when necessary
and binds tenant selection to the current identity/revision. An explicit
organization bypasses discovery; otherwise selection uses the exact configured
workspace or the first accessible workspace. Cached tenant information is used
only for the corresponding identity and selection. No API key fallback exists.

## Cancellation and competing writers

`cancel_login(attempt_id)` cancels a login; `wait_login` returns its stable typed
terminal result while the session remains open. Cancelling only a wait does not
cancel the underlying login. `close()` stops admission, cancels owned activity,
closes callbacks and drains blocking storage workers. It is idempotent and can
be called concurrently. Repeated cancellation of the caller still drains work
before cancellation propagates; a later `close()` can observe completed cleanup.
After closure, other public operations fail with a `cancelled` AuthError.

Persistence can finish after cancellation was requested. A login commit that
finishes successfully is reported internally as completed; cancellation does
not undo a committed write. Do not assume that killing a process rolls back
its final write: a new session must reload the authoritative store.

Participating library sessions/processes use the same per-user native lock for
the encrypted credential store. They serialize reload/refresh/conditional writes;
the coordinator is acquired before the in-process slot lock and is not released
until an owned storage worker finishes. Native acquisition has a 90-second
deadline and returns a retryable transient failure if unavailable. Browser waits
hold no coordinator lock.

The portable store encrypts token JSON with Fernet and keeps only a short
encryption key in the OS keyring. An absent store can read the legacy Vibe slot;
the first mutation writes the new store without changing Vibe's slot. Subsequent
Vibe logins and refreshes are separate. A signed-out tombstone prevents old
credentials from being imported again after clear. Missing keys or corrupt
encrypted data fail closed, with no plaintext fallback. This is cross-platform
storage, not a portable backup: copying the encrypted file alone to another
machine does not transfer its OS-keyring key.

The encrypted file is `mvibe-auth/credentials.v1.enc` under `%LOCALAPPDATA%`
on Windows, `~/Library/Application Support` on macOS, or `$XDG_DATA_HOME`
(default `~/.local/share`) on Linux. The keyring service remains
`ai.mistral.vibe.oidc`; the short key uses entry `mvibe-auth:v1:fernet-key`.
Use the public library to sign out; deleting the file manually can re-enable
legacy import. Loss of the OS-keyring key makes an existing encrypted file
unreadable, so moving the file alone is not a recovery procedure.

Conditional comparison detects changes observed before a write, discards stale
candidates and allows one conflict retry shared across token and tenant
resolution. Repeated changes produce a safe retryable `conflict` failure.
All consumers must use the library's native coordinator for mutation.

## Offline evidence

The installed private helper runs as `uv run --offline --no-sync --project
<prepared-checkout> -m mvibe_auth bridge`, or with the absolute interpreter from
that uv-created environment and arguments `-m mvibe_auth bridge`. Its private
stdin/stdout are protocol-only NDJSON, with hello/status/login/resolve/shutdown
methods and a 1 MiB frame cap. Refresh tokens never cross the bridge. Missing
runtime/library or protocol/API/audience mismatch requires matching installation
and configuration; it never falls back to API-key authentication. Consumer code
should use the public API above rather than depending on this private protocol.

Run `uv run --locked --offline pytest tests/test_auth_api.py tests/test_auth_lifecycle.py -q`
from a prepared locked environment. The lifecycle suite executes both Python
blocks above through the public API with synthetic issuer, keyring, callback
and HTTP boundaries. It checks concurrent consumers, refresh/tenant races,
callback and refresh cancellation, repeated cancellation while persistence is
blocked, native lock retention and diagnostic secrecy. Default-deny fixtures
prevent real keyring, browser and remote-network use and reset caches between
cases. Offline results do not verify account login, subscription entitlement,
upstream compatibility or live inference.

## Native completion request metadata

The private bridge's `resolve` accepts an optional bounded `request_context`
object (session/message/parent IDs, known client/version/entrypoint fields,
purpose and iteration). Only that form returns a `metadata` string map, built
by the shared pure Python builder in the same resolution operation. Target-only
callers keep the original result shape. No prompt or tool body crosses stdio.

The provider reads the active history in the session `context` hook, then
snapshots its IDs, iteration and purpose into the `model.request` private header
`x-mvibe-request-context`. Authenticated fetch removes this header before
transport and merges resolved attribution after SDK body/reasoning serialization.
The proxy uses the same builder for chat JSON objects. Native owned output keys
win over caller metadata keys; unrelated fields and tool argument strings are
preserved semantically. Other endpoints and invalid/non-object JSON retain raw
bytes. Response streams remain unbuffered.

Unknown launch/session/account fields are omitted. OpenCode reports its actual
client version and name rather than claiming to be `vibe_cli`; unavailable plan
labels are never synthesized. Before chat forwarding, both adapters use the
shared optional account resolver on the trusted console origin. Snapshot kind
selects `/api/vibe/whoami` for the native Vibe credential, without external tenant
headers, or `/api/vibe/account-context` for an ID token with its resolved tenant
headers. Native Vibe's plan mapping derives
`user_plan` from the returned plan type/name; callers cannot supply that field
through private request context. Account attribution owns caller metadata's
`user_plan`: a known server result replaces it, and an unavailable result omits
it. Other metadata remains preserved.

The lookup has a three-second total deadline, a 64 KiB response limit, no
redirects and no retries. Its adapter-session memory cache holds at most 32
entries keyed by credential kind, revision and resolved organization/workspace,
for five minutes on success or 30 seconds on failure, capped by credential
lifetime. Concurrent lookups coalesce; cancellation of the final waiter cancels
the request. Shutdown drains lookups and closes the owned client. Unknown
registrations, endpoint failures and unknown plans omit the optional label.
Account response URLs never change destinations. No account data is persisted.

Main turn, continuation/compaction, classification
and title purposes use the native call-type mapping. The committed golden in
`tests/fixtures/native-request-metadata.json` was produced by executing the native
Vibe builder from commit `338ad4bf0f73c4dd879d667cf7ab011555ae1751` with synthetic
inputs; its source hashes allow provenance checks. Maintainers can refresh it
with `uv run scripts/capture_native_metadata.py ../mistral-vibe`; ordinary tests
never import the sibling checkout. Offline request parity does not establish
live subscription quota attribution. The later user confirmation concerns the
existing-login credential source, not this direct ID-token route.
