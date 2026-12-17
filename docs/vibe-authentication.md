# Reuse normal Vibe authentication in OpenCode and the proxy

Use the credential from a normal Vibe browser sign-in. The user confirmed that
this path consumes the expected Vibe quota in both the official CLI and the
installed OpenCode provider. The proxy uses the same Python session by default.
Its shared implementation and offline checks establish parity; a separate live
proxy quota check has not been reported.

A proxy integration smoke used the actual native credential and account lookup,
returned lookup-derived `Pro`, and verified that the default session was
`ExistingVibeSession`. Inference was intercepted locally. This checks the proxy's
auth path without adding a model request or claiming a live quota result.

The earlier direct OIDC implementation authenticated successfully but consumed
API usage on the tested account. Adding Vibe's User-Agent, completion metadata
and account-derived `Pro` label did not change that result. The difference was
in the authentication path. A successful response alone does not identify the
budget charged by the server.

## Linux desktop and container reuse

On Linux, normal Vibe and the native plugin/helper use the same Python keyring
service `ai.mistral.vibe`, account `MISTRAL_API_KEY`. Run them as the same desktop
user with access to the unlocked Secret Service session (for example KDE Wallet
or GNOME Keyring). No second login is needed. This workstation's Secret Service
credential was successfully read by `ExistingVibeSession` on 2026-11-17.

A container has no access to the desktop Secret Service by default. Export only
the normal Vibe credential to a dedicated file keyring, then mount it read-only:

```bash
uv sync --locked --extra proxy --extra docker
export MVIBE_KEYRING_DATA="$HOME/.local/share/mvibe-container-keyring"
uv run --locked --extra docker python scripts/export-container-auth.py "$MVIBE_KEYRING_DATA"
docker compose up -d --build
```

For **rootless Podman** (including systems where `docker` invokes Podman), use:

```bash
docker compose -f docker-compose.yml -f compose.podman.yml up -d --build
```

The override preserves your UID so the container can read the private export and
write its statistics directory. It disables Podman's automatic pod because
per-container user namespaces cannot be combined with that pod. Docker Engine
does not use this override. The image runs as UID 1000; hosts with a different UID
must also set the service `user` to their UID/GID when using private bind mounts.

The export directory is mode `0700`, the file is `0600`, and updates atomically
replace only the Vibe entry. The file backend stores a reversible credential:
keep the directory private and outside version control. The host keyring is never
modified. Re-run the export after a normal Vibe sign-in changes the credential;
the running proxy reads the replacement on its next request because the directory
is mounted. This is snapshot reuse, not automatic Secret Service synchronization.
Missing native credentials leave the previous export intact and report an error.

`MVIBE_KEYRING_DATA` is no longer required: `--auth-source auto` fails fast
at startup when no credential is readable, so an empty default keyring mount
cannot silently appear configured. The optional OIDC mount defaults to
`.container-auth/` and is unused in the default `existing-vibe` mode.

The container runs `--auth-source auto` (`MVIBE_AUTH_SOURCE`): it prefers the
native keyring export above and falls back to the OIDC store below, so one
compose file serves both desktop and headless hosts. `existing-vibe` and
`oidc` remain explicit opt-ins for either mode.

## Headless Linux (no Secret Service)

A headless host has no OS keyring/Secret Service on the session bus, so the
normal keyring export above finds no `ai.mistral.vibe`/`MISTRAL_API_KEY`
entry. In that case the Vibe CLI signs in via OIDC and stores its tokens in
the keyring-less file store `$VIBE_HOME/oidc_tokens.json` (default
`~/.vibe/oidc_tokens.json`, entry `cli-oidc:v1:tokens`).

The container reads that file **directly and live**: `docker-compose.yml`
mounts the CLI home (`MVIBE_VIBE_DATA`, default `$HOME/.vibe`) and points
`MVIBE_OIDC_TOKENS_FILE` at the mounted store. The library rereads it on
every request, so a host CLI token refresh applies to the next proxy request
— no snapshot export and nothing to re-run after signing in again. The
library drops the CLI-only `session_id` field when loading (its `OidcTokens`
model forbids extras) and carries it forward on every write. The image runs
as uid 1000 and the store is mode 0600, so mount it from a uid 1000 host user
(rootless Podman: `compose.podman.yml`).

### Rotation: the proxy renews the store like the CLI does

The mount is writable, and when the mounted access or ID token expires the
proxy rotates it **exactly like the Vibe CLI** — one shared rotation chain,
not a divergent copy:

- The CLI's dedicated cross-process refresh lock (`.<store>.refresh.lock`
  beside `oidc_tokens.json`) is held across the whole issuer round trip and
  the commit, so a host CLI refresh and a proxy refresh serialize; after a
  30 s wait it proceeds unlocked like the CLI, with compare-and-swap and the
  peer-rotation reload still guarding correctness.
- The commit mirrors the CLI's `FileTokenStore.set`: under the sibling flock
  (`.<store>.lock`), re-read the document, carry the CLI-only `session_id`
  forward, preserve every other entry and the document version, then
  atomically replace the file (mode 0600, same-directory fsynced temp).
- Compare-and-swap persistence: if a peer rotated first, the commit is
  rejected and the fresher peer tokens are served instead.

A **read-only** mount refuses rotation before any issuer call (a rotation
that cannot persist the rotated refresh token would strand the CLI's
session); such requests fail with the curated 401 —

```json
{"error": {"message": "The mounted Vibe token store expired; run Vibe on the
host that owns it to renew it, then retry."}}
```

— and `--auth-source auto` prints a startup warning only when the store is
expired *and* its mount is read-only. Make the mount read-only yourself to
opt into that strict refusal; the default writable mount rotates on first
use, even when the host CLI has been idle.

```bash
docker compose up -d --build
docker compose logs -f proxy   # wait for "Application startup complete"
```

Startup fails fast, naming the credential docs, when neither the native
keyring export nor the live token file is readable. The precedence inside
the OIDC source mirrors the CLI's own backend selection: the encrypted
`credentials.v1.enc` store, then the configured CLI token file
(`MVIBE_OIDC_TOKENS_FILE`, container mounts), then the legacy keyring slot
whenever an OS keyring backend exists, and otherwise the CLI's own
keyring-less default store (`$VIBE_HOME/oidc_tokens.json`). Third-party
file backends such as keyrings.alt's `PlaintextKeyring` are not OS
credential stores — the CLI ignores them in favor of its file store, so
this library does too rather than reading an empty keyring slot and
reporting signed out. Host-side
consumers — the OpenCode plugin helper, a directly-run proxy — therefore
share the headless CLI's session with zero configuration, and rotate it
under the same protocol as the section below.

Without a mountable CLI home (for example a remote Docker host), snapshot
export remains available as a fallback — re-run it after each Vibe sign-in
and mount the directory as `MVIBE_KEYRING_DATA`:

```bash
export MVIBE_KEYRING_DATA="$HOME/.local/share/mvibe-container-keyring"
uv run --locked --extra docker python scripts/export-container-oidc.py "$MVIBE_KEYRING_DATA"
```

The snapshot export never prints the token. Same privacy rules as the keyring
export: directory `0700`, file `0600`, keep it out of version control. All
credential mounts are read-only, so an in-container token refresh cannot
persist; renewal happens on the host CLI, which the live mount then serves.

`MVIBE_KEYRING_DATA` defaults to an auto-created empty `./.container-keyring`:
unset is fine on a headless host (no native credential exists there anyway),
while desktop users point it at their native keyring export.

## Browser sign-in has two different outcomes

The normal CLI flow and the experimental CLI OIDC registration both involve a
browser. They do not produce interchangeable credentials.

| Detail | Normal Vibe sign-in | Experimental CLI OIDC |
|---|---|---|
| Browser completion | Vibe's gateway exchanges the sign-in for a credential | The dedicated CLI registration obtains an ID token |
| Source evidence | `/vibe/sign-in/{process_id}/exchange` returns an `api_key` field | Native `_oidc_client.py` and `_oidc_runtime.py` validate and forward an ID token |
| Reused credential | Native keyring service `ai.mistral.vibe`, entry `MISTRAL_API_KEY` | Separate OIDC token bundle and refresh lifecycle |
| Account metadata endpoint | `/api/vibe/whoami` on the trusted console origin | `/api/vibe/account-context` on the trusted console origin |
| Observed quota on this account | Vibe quota in normal CLI and integrated OpenCode | API usage in OpenCode and the forced-OIDC native launcher |

The normal gateway's response field is named `api_key`. That name does not make
the credential equivalent to an arbitrary API key supplied through an environment
variable. Conversely, its presence in the native keyring cannot prove how it was
issued. The recommendation rests on the user's working login and counter checks.
mvibe does not accept a general environment API key as a fallback for this mode.

The native reference was Vibe 3.0.4, source commit
`338ad4bf0f73c4dd879d667cf7ab011555ae1751`. Relevant source is
`vibe/setup/auth/http_browser_sign_in_gateway.py`, `vibe/utils/api_keys.py`,
`vibe/utils/keyring.py` and `vibe/setup/auth/whoami.py`. The
[investigation record](../.kiro/specs/vibe-oidc-proxy/quota-investigation.md)
separates failed experiments from the working baseline.

## Python owns authentication for both consumers

The direct provider and proxy call
[`ExistingVibeSession`](../mvibe_auth/existing_vibe.py). The TypeScript plugin
does not implement keyring access, browser login, credential refresh or storage.

```text
Normal Vibe browser sign-in -> native Vibe keyring credential
                                      |
                             ExistingVibeSession
                              /              \
                    Python stdio bridge    Python proxy
                              |              |
                       OpenCode provider   OpenAI-compatible client
                              \              /
                            Mistral inference
```

Each request reads the exact native keyring entry again. A credential replacement
made by normal Vibe is therefore visible to the next request. Native Vibe owns
sign-in and renewal; mvibe does not refresh this opaque credential itself. If it
is missing or rejected, sign in through normal Vibe and retry deliberately.

On macOS the reader uses `/usr/bin/security` with fixed service/account arguments
and a bounded timeout. Other platforms use Python keyring. The reader performs
no writes or legacy migration. It does not read the experimental OIDC store or
the diagnostic launcher's isolated portable store.

Before reading credentials, the session restricts targets to HTTPS
`api.mistral.ai` on the normal TLS port and the three supported inference paths:
`/v1/models`, `/v1/chat/completions` and `/v1/embeddings`. It emits bearer auth
and the Vibe User-Agent, without OIDC external organization/workspace headers.
Snapshots have a 60-second request lifetime and a process-local HMAC revision.
That lifetime bounds the snapshot; it is not a claim about token expiry.

The [account-plan resolver](../mvibe_auth/account_plan.py) chooses its endpoint
from the snapshot kind. It bounds response size, time and cache lifetime, and
isolates cached results by credential kind and revision. Unavailable or unknown
plans are omitted. `Pro` is an account response mapping, never a hardcoded user
assumption or a billing instruction.

Cancellation drains owned credential reads. Neither consumer automatically
replays a failed inference request. Clients continue to execute their own native
and MCP tools; the proxy only forwards their protocol payloads.

## Select the working source at the point of use

Complete normal Vibe browser sign-in first. For the direct OpenCode provider,
set this option on its plugin entry:

```json
"authSource": "existing-vibe"
```

New installer entries select it automatically. Re-running an installer preserves
existing choices, including absent options that retain older OIDC behavior.
Migrate those entries explicitly, then restart OpenCode. The connection method
is labelled `Use existing Vibe login`; the provider remains `Mistral-Vibe`, with
the stable internal ID `vibe-oidc`.

The helper uses `bridge-vibe` and `login-vibe` entry points. NDJSON protocol v1
is unchanged. The connection command verifies locally available credential
material and emits the existing non-secret connection marker. It neither starts
a second browser flow nor proves that the server will accept the credential.
See the [provider guide](opencode-provider.md) for complete configuration.

For the proxy, prepare its dependencies once from the checkout:

```powershell
uv sync --locked --python 3.12 --extra proxy
uv run --locked --offline -- python proxy.py --log
```

The default app and CLI both select `ExistingVibeSession`. An explicit
`--auth-source existing-vibe` states the same choice. `--login` checks the native
credential; it does not renew it or open a browser. The proxy listens on loopback
port 8765. Its `/health` endpoint checks liveness, `/v1/models` checks upstream
access, and `/docs` and `/openapi.json` describe the supported surface.
`--offline` prevents dependency downloads, not HTTP requests to Mistral.

Keep experimental OIDC deliberate:

```powershell
uv run --locked --offline -- python proxy.py --auth-source oidc
```

That mode retains its own login, encrypted persistence and refresh behavior.
It has not demonstrated the expected Vibe quota attribution on this account.

## Diagnose a request without changing its authentication

Ordinary diagnostics stay off by default. Proxy `--log` writes safe request
events to stdout; plugin `diagnostics: true` writes safe events to stderr. They
report status and guidance without request bodies, credentials or exception text.
These events do not establish which subscription budget the server used.

Payload inspection requires separate opt-in capture. The plugin's
`captureDirectory` and `captureBody` options record bounded, private, redacted
application requests and original response headers. Response bodies remain
unread by capture. See [capture configuration](opencode-provider.md#local-http-capture-for-quota-diagnosis).
Conversation and tool content can still contain secrets that redaction cannot
recognize, so review captures locally before sharing them.

The native comparison launcher is:

```powershell
& D:\Source\mvibe\scripts\trace-native-vibe.ps1
```

Its default preserves existing native authentication. Earlier versions forced
experimental OIDC and a separate credential store, invalidating the comparison
with normal Vibe. Experimental `-Oidc` and `-PortableStore` options remain
explicit; do not enable them when observing the working default login.

## What the evidence establishes

On 2026-11-01, the user confirmed correct Vibe quota attribution for normal Vibe,
the corrected native capture launcher, and OpenCode after the existing-login
integration at `6fd0853`. The pinned consumer test used actual OpenCode 2.2.5;
the user-reported 2.2.6 installation was not independently established by that
test. Native capture selected `mistral-large-4-0`, while earlier OpenCode captures
selected `mistral-large-4`. The implementation does not silently rewrite aliases.

Offline tests cover credential-source isolation, fresh reads, destination policy,
account lookup selection, cancellation, streaming, tool payloads and no replay.
An actual helper check read the native credential and looked up `Pro`, with
inference intercepted locally. These checks support the implementation; the
user's counter observations establish the live quota result.

This evidence is specific to the tested account and requests. It does not prove
a universal billing rule for all opaque credentials, models or plans. Revisit
the recommendation if the same existing-login route later consumes API usage.
Preserve the selected source, model and server trace IDs when investigating that
case. Do not start by changing User-Agent or plan metadata again.
