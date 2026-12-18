# mvibe 3.5.0 — the headless CLI's session in the keyring OIDC slot

- **The OIDC helper now reads a Vibe CLI that carries its `session_id`
  addition in the keyring slot.** A headless-capable Vibe CLI writes its
  CLI-only `session_id` field into the legacy keyring slot
  (`ai.mistral.vibe.oidc`) as well as into its keyring-less file store. The
  strict token schema rejected that document, so the helper answered every
  status request with a retryable storage error and the provider registered
  an empty model list. The keyring-slot load now strips `session_id` exactly
  like a CLI file-store entry, so `authSource: "oidc"` shares the CLI's
  session on a desktop OS keyring instead of surfacing a transient error.
- The legacy keyring slot stays the documented one-time import; token
  rotations still commit to the separate encrypted store.
- A regression test loads a keyring-slot document that carries `session_id`.

# mvibe 3.4.1 — OpenCode 2.6.1 and portable release checks

- The provider now uses OpenCode CLI and plugin SDK 2.6.1 as its reference pair.
  Host preparation, registration and login tests share the same exact version check.
- Interrupting an OpenCode session now cancels its primary inference request even
  when the SDK omits the abort signal. Other sessions continue running.
- The read-only CLI store test now simulates a denied write on every platform and
  verifies that the helper never attempts token rotation. This fixes the Windows
  test without changing how the helper handles credentials.
- This build includes the CLI token rotation and store discovery changes described
  under 3.4.0 below.

# mvibe 3.4.0 — CLI-store rotation

- **The proxy rotates the headless CLI token store like the Vibe CLI does.**
  When `MVIBE_OIDC_TOKENS_FILE` (the mounted `$HOME/.vibe/oidc_tokens.json`)
  holds expired tokens, the proxy no longer fails with the curated `stale`
  401: it renews them through the CLI's own protocol — the dedicated
  `.<store>.refresh.lock` is held across the issuer refresh and the commit
  (30 s budget, then proceeding unlocked like the CLI), the commit takes the
  sibling `.<store>.lock`, carries the CLI-only `session_id` forward,
  preserves other entries and the document version, and atomically replaces
  the file (0600). Compare-and-swap persistence rejects a commit when a peer
  (host CLI) rotated first, and the fresher peer tokens are served. One
  rotation chain is shared with the host CLI; the CLI's session is never
  stranded by a divergent copy.
- **Read-only mounts keep refusing to rotate, before any issuer call.** A
  rotation that cannot persist the rotated refresh token would strand the
  CLI's session, so a read-only store directory fails fast with the existing
  curated 401; the `--auth-source auto` startup warning now fires only when
  the store is expired *and* cannot be rotated.
- **Compose mounts the CLI home writable** for rotation; make `MVIBE_VIBE_DATA`
  read-only to opt into the strict refusal. `mvibe_auth.api.cli_token_store_writable()`
  exposes the writability probe.
- **Host-side consumers discover the CLI's store like the CLI does.** Without
  an OS keyring backend, the OpenCode plugin helper (and a directly-run
  proxy) read the CLI's own keyring-less store (`$VIBE_HOME/oidc_tokens.json`)
  with no configuration, and rotate it under the same protocol — so the direct
  plugin's `authSource: "oidc"` works on headless hosts and shares the CLI's
  session instead of demanding a separate browser login.
- **Host-side discovery ignores third-party file keyring backends.** A host
  whose only resolvable keyring backend is a keyrings.alt file backend
  (`PlaintextKeyring` and friends) has no OS credential store: the Vibe CLI
  keeps its session in `$VIBE_HOME/oidc_tokens.json` there, and the helper now
  discovers that store too. Previously it read the empty keyring slot instead,
  reported signed out at OpenCode start, skipped model discovery and never
  refreshed the CLI's token.

# mvibe 3.3.0 — headless container auth and Responses API relay

For students, researchers and educators only. This is untested, experimental
software, not production software. Original mvibe contributions use the Beerware
license; upstream Vibe code retains Apache 2.0 licensing.

Use your normal native Vibe browser login from the **Mistral-Vibe** OpenCode
provider or a local OpenAI-compatible proxy. Both share the Python authentication
library and default to reading Vibe's existing keyring credential, without manual
API-key entry. Experimental direct ID-token OIDC remains a separate opt-in route;
it counted as API usage on the tested account. The existing-login route consumed
the expected Vibe allowance in user-confirmed OpenCode tests.

Download `mvibe-3.3.0.zip` and `SHA256SUMS`, verify the checksum, then extract to a
permanent directory outside a development checkout. Complete normal Vibe browser
sign-in under the same native OS/user first. With uv, Bun 1.4.4 and OpenCode 2 installed:

- Linux/macOS: `bash ./install.sh --interactive`
- Windows PowerShell: `./install.ps1 -Interactive`

Installers preserve existing JSONC settings and create backups. They use prebuilt
Python/JavaScript artifacts; uv may download managed Python 3.12 and locked runtime
dependencies. Choose Desktop, CLI or both and the existing Vibe login. Unattended
flags are documented in the bundled README. Keep the extracted directory after
installation. Restart the OpenCode service and fully quit/reopen Desktop, connect
**Mistral-Vibe**, then select a model. Ctrl+C and `opencode -c` can reuse the same
service; after an upgrade use `opencode service restart`. Avoid editing/building the
loaded installation: host SDK caches can retain a disposed helper after reload.

The standalone wheel is also available for Python library consumers. The archive
includes the optional proxy with `/openapi.json`, Swagger `/docs`, and opt-in
`--log` diagnostics. Plugin diagnostics use `options.diagnostics: true`; the CLI
also needs `--print-logs` for visible events.

## New in 3.3.0

- **Headless container authentication.** The container defaults to
  `--auth-source auto` (`MVIBE_AUTH_SOURCE`): the exported native keyring
  credential when present, else the host Vibe CLI's live OIDC token file, so
  one compose file serves desktop and headless hosts. Startup fails fast,
  naming the credential docs, when neither is readable, and warns when the
  mounted token store is already expired.
- **Live read-only CLI token store.** `MVIBE_VIBE_DATA` (default `$HOME/.vibe`)
  mounts the headless Vibe CLI home read-only; the proxy rereads
  `oidc_tokens.json` on every request, so host CLI sign-ins and refreshes
  apply without re-exporting anything. The proxy never refreshes that store —
  all credential mounts are read-only, and a reader that cannot persist a
  rotated refresh token would strand the CLI's stored session. An expired
  store serves a curated 401 telling you to run Vibe on the host that owns
  it; the next proxy request works again after the host CLI renews.
  `scripts/export-container-oidc.py` remains as the snapshot fallback for
  hosts without a mountable CLI home. See
  [Linux authentication setup](vibe-authentication.md#headless-linux-no-secret-service).
- **Compose.** `MVIBE_PROXY_BIND` (default `0.0.0.0`) replaces forced loopback
  publishing — set `127.0.0.1` to restrict, since the proxy has no caller
  authentication. `MVIBE_KEYRING_DATA` now defaults to an auto-created
  `./.container-keyring` instead of being required explicitly: `auto` fails
  fast instead of silently serving unauthenticated.
- **`POST /v1/responses`** relays raw to the upstream Responses API,
  byte-exact in both directions. `/models`, `/chat/completions`, `/responses`
  and `/embeddings` now also answer without the `/v1` prefix (same routes),
  so a client base URL with or without `/v1` both work; unknown paths answer
  a 404 naming the supported endpoints.
- Offline validation: 2,041 Python tests passed (5 optional checks skipped)
  and ruff lint passed. The provider package changed only its version line;
  its native tests, the container build and the cross-platform matrix were
  not revalidated locally — release CI remains the publication gate.

## New in 3.2.0

- Reuse normal Vibe login from Linux Secret Service in the direct provider.
  Export that same credential for a private, read-only container keyring with
  `scripts/export-container-auth.py`; repeat the export after signing in again.
- Add a rootless Podman Compose override with UID preservation and fix Compose
  interpolation compatibility. `MVIBE_KEYRING_DATA` must now be set explicitly.
  See [Linux authentication setup](vibe-authentication.md#linux-desktop-and-container-reuse).
- Roll the OpenCode CLI/SDK reference pair forward to 2.3.0 and record its reviewed
  contract snapshot. Native host integration, file queries/mutations, shell
  execution and MCP lifecycle checks pass on Linux x86_64.
- Fix Linux virtual-environment symlink checks, Python cache discovery, native
  shell fixtures/result validation and child cleanup. The shell proxy launcher
  resolves its project independently of the caller's working directory.
- Linux validation: 2,024 Python tests passed (5 optional checks skipped), 1,460
  provider tests passed, builds/lint/typechecks passed. The Python 3.12 container
  built and authenticated model discovery succeeded. Live inference/quota and
  Windows/macOS/ARM were not revalidated locally; native release CI remains the
  cross-platform publication gate. The image currently embeds x86_64 mmhmem.

## New in 3.1.1

- **First published release of the 3.1 line.** The `v3.1.0` tag was never
  published: its release checks failed in the native OpenCode host test.
- **Plugin: concurrent sessions overlap again.** In 3.1.0 the provider plugin
  sent one request per model at a time even without a configured rate, so two
  sessions on the same model could not run side by side. Models without a
  configured rate now send concurrently as before; an upstream 429 still holds
  the model and re-sends, and models with a configured rate still queue and
  are spaced by their interval. `maxQueue` (default 64) bounds the requests
  waiting or in flight. The proxy is unchanged: it still sends one request per
  model at a time until the previous response starts.
- **Proxy `/stats`:** a request counts as held only from 1 ms of queue time.
- **Docker Compose** passes `MVIBE_RATE_LIMIT_RPS` and
  `MVIBE_RATE_LIMIT_MODEL_RPS` through from an untracked `.env`.

## New in 3.1.0

- **No more rate-limit wall.** The proxy and the OpenCode provider plugin now
  detect an upstream 429 by status, hold the request and re-send it before any
  response byte reached the consumer, instead of failing. Each model has its
  own FIFO queue. A hold lasts for `Retry-After` when present, otherwise an
  exponential backoff with jitter (capped at 30 s); a request is given up after
  120 s of waiting or when 64 requests are already queued, and only then is
  the 429 passed on with `retry-after` and the `x-ratelimit-*` headers. This
  is on by default and needs no configuration.
- **Optional pacing per model.** To stay under a known limit ahead of time:
  - Proxy: `MVIBE_RATE_LIMIT_MODEL_RPS=model=rate[,model=rate]` (for example a
    large model at `0.5`) and `MVIBE_RATE_LIMIT_RPS` as the default for every
    other model; also `MVIBE_RATE_LIMIT_MAX_WAIT_S`, `MVIBE_RATE_LIMIT_MAX_QUEUE`
    and `MVIBE_RATE_LIMIT_BACKOFF_CAP_S`. Invalid values refuse to start. With
    Docker Compose put the two rate keys in an untracked `.env` next to
    `docker-compose.yml`; rates are account-specific and never hardcoded.
  - Plugin: `options.rateLimit` with `requestsPerSecond`,
    `modelRequestsPerSecond` (an object of model names to rates), `maxQueue`
    and `backoffCapMs`. The plugin talks to Mistral directly, so its rates are
    configured separately from the proxy's and the two do not share a budget.
  - Queues are keyed by the model name the client sends; an alias and its
    dated id are two queues. The proxy sends requests per model one at a time
    until the previous response starts, also without a configured rate; the
    plugin does so only for models with a configured rate (since 3.1.1).
- **Diagnostics.** Proxy and plugin events carry `queued_ms`,
  `rate_limit_rejections` and the outcome `rate_limited`; the proxy logs one
  warning per hold.
- **Proxy stats.** `GET /stats` returns the proxy's counters since start
  (requests by outcome and status, token usage overall and per model as
  reported by the upstream, economics and queueing aggregates) next to
  `mmhmem stats --json`. Startup prints the stats URL. Request diagnostics
  carry `usage_prompt_tokens` and `usage_completion_tokens`.
- **Persistent mmhmem state with Docker Compose.** `./mmhmem-data` next to the
  compose file is bind-mounted as the child's data directory, so summaries,
  caches and statistics survive container recreation.
- **Known limitations.**
  - The proxy's own token spend is not yet shown by `mmhmem stats`: mmhmem
    0.5.2 stores client-reported usage only together with a checkpoint save,
    which the proxy does not send. `GET /stats` shows the spend; savings and
    worker usage appear in `mmhmem stats` as before. `MVIBE_STATS_USAGE=0`
    turns the reports off.
  - `mistral-large-4` cannot serve as the mmhmem worker model (it rejects the
    worker's temperature 0 without `top_p` 1); use e.g. `mistral-small-latest`.
    `WORKER_API_URL` must be the full chat-completions URL.
  - Token-per-minute limits are not paced ahead of time; they are handled when
    a 429 arrives.
- Version metadata moved 3.0.2 → 3.1.0 in `pyproject.toml`,
  `packages/opencode-vibe-oidc/package.json` and `uv.lock`. The helper API
  major is unchanged (3); no protocol or installation-layout changes.

## New in 3.0.2

- **Provider registers immediately.** Plugin setup no longer waits on the auth
  helper, keyring or the upstream model endpoint: the Mistral-Vibe provider
  appears within moments of OpenCode startup with an empty model list plus a
  one-time "Model discovery pending" notice, and models publish as soon as the
  first authenticated discovery completes (typically seconds later). A slow,
  hung or failing upstream can no longer delay or prevent registration.
- **Bounded model discovery.** Every discovery attempt now has a 30-second
  wall-clock deadline. On timeout the attempt is abandoned, the last known
  model list is kept, and a timeout diagnostic names the deadline — without
  aborting the shared helper session, so in-flight chats are unaffected.
  Failed attempts retry on the next credential/connection event or reload.
- **Visible failure causes.** Discovery failures are classified
  (`unreachable`, `unauthorized`, `invalid`) with the underlying error text,
  and setup failures name the failing phase (`request-context`,
  `provider-transform`, `integration-transform`, `aisdk-hook`) with the
  original error attached as `cause`, replacing the previous generic-only
  message. Diagnostics stay single-line and secret-free; see them with
  `--print-logs` (CLI) or `options.diagnostics: true` (per-request JSONL).
- Version metadata moved 3.0.1 → 3.0.2 in `pyproject.toml`,
  `packages/opencode-vibe-oidc/package.json` and `uv.lock`. The helper API
  major is unchanged (3); v3.0.2 installs the v3 helper and provider together
  with no protocol or installation-layout changes.

## New in 3.0.1

- **Pre-built, checksum-verified `mmhmem` `0.5.2` release binary in Docker**:
  `Dockerfile` and `docker-compose.yml` now embed the published
  `mmhmem-v0.5.2-x86_64-unknown-linux-musl.tar.gz` binary verified against
  `SHA256SUMS` at image build time (`ARG MMHMEM_VERSION=0.5.2`), replacing the
  multi-stage `rust:1-slim` git-clone and source compile from `3.0.0`.
- **Single-pipeline Dagger container verification**: `.dagger/ci.py check` now
  builds the `Dockerfile` image, verifies `/usr/local/bin/mmhmem --version`
  matches the pinned `MMHMEM_VERSION`, and smoke-tests `.venv/bin/python
  proxy.py --help` in both local WSL and GitHub Actions, backed by an offline
  version/pipeline coupling test (`tests/test_version_coupling.py`).

## New in 3.0.0

- Optional **token economics** for the proxy: when `MVIBE_ECON_MMHMEM_BIN`
  selects the mmhmem binary embedded in the Docker image (built from the pinned
  `MMHMEM_REF`), the proxy replaces *historical* file-read tool results with
  deterministic, clearly marked summaries from a supervised `mmhmem stdio` child
  in the same container, cutting the prompt cost of resent history. Off by
  default and fail-open on every error; `--econ` makes incomplete configuration
  a startup error. Tool-result contents never traverse a network on this path,
  and the new allowlisted `econ`/`econ_warm` diagnostics report counts, bytes
  and a labelled token estimate — never content. See
  [token economics](token-economics.md).
- **Docker deployment** (user-directed amendment): the proxy image embeds the
  mmhmem child, speaks newline-delimited JSON-RPC over pipes to it, binds
  loopback-only ports and mounts credentials read-only. `docker compose config`
  validates and `mvibe-proxy:local` builds and runs `mmhmem 0.5.1` on the
  pinned `MMHMEM_REF` (see the spec's validation record).
- The offline acceptance gate passed end to end for the first time
  (`reports/verification/dfe9d546a3c44182bc7788d8ba5dbf05/`): 1,395 Python
  tests and 1,061 provider tests green with the full eleven-step suite. Two
  gate defects were fixed along the way (a stale document anchor and
  skip-treated-as-failure), and the bridge cleanup bounds now tolerate busy
  hosts while staying bounded.
- Version metadata moved 2.0.0 → 3.0.0 in `pyproject.toml`,
  `packages/opencode-vibe-oidc/package.json` and `uv.lock`. Because the
  helper reports its distribution version as the API version, the provider's
  expected helper API major moved 2 → 3 with the release: v3.0.0 installs
  the v3 helper and provider together from the same archive, and v2.x
  helpers are rejected as incompatible. The repository test keeps release
  major and helper API major in lockstep.

## New in 2.0.0

- Major version bump to 2.0.0. There are no breaking changes and no code changes
  since v1.1.0 beyond version metadata; this release carries the full v1.x
  feature set, including the curated thinking variants from v1.1.0 and the
  host binding, launchers, Docker packaging, observability and endpoint
  adapters from v1.0.0.
- Version metadata moved 1.1.0 → 2.0.0 in `pyproject.toml`,
  `packages/opencode-vibe-oidc/package.json` and `uv.lock`. Because the
  helper reports its distribution version as the API version, the provider's
  expected helper API major moved 1 → 2 with the release: v2.0.0 installs
  the v2 helper and provider together from the same archive, and v1.x
  helpers are rejected as incompatible. A repository test now enforces that
  the release major and the helper API major stay in lockstep.

## New in 1.1.0

- The OpenCode **Mistral-Vibe** provider exposes curated thinking variants:
  Large 4 offers `low`, `high`, `max`; Medium 3.5 aliases offer `high`, `off`;
  GLM 5.3's exact curated aliases offer `low`, `high`, `max`.
- Selected variants use the host's `settings.reasoningEffort` overlay, which
  reaches Mistral as `reasoning_effort`. Off maps to `none`. No selection keeps
  the server default. Models without a curated row gain no invented variants.
- Assistant reasoning history is replayed only for curated reasoning models
  when reasoning is not explicitly off; ordinary content and tool history survive.
- The proxy maps Anthropic `thinking` and Ollama `think` request options.
  Malformed options add no effort. OpenAI passthrough is unchanged. These are
  request mappings, not complete Anthropic/Ollama reasoning-output or history
  compatibility; see the support table in `docs/proxy-guide.md`.

The native Vibe login and quota policy are unchanged. Upgrade from the published
archive and restart the OpenCode service; v1.0.0 does not contain these variants.

## Verification status

The v3.0.0 offline acceptance run is green end to end: 1,395 Python tests /
5 documented conditional skips, 1,061 provider tests, typecheck and both
builds, both bridge process suites, synthetic and real OpenCode 2.2.5 host
integration, and the four-probe tool baseline
(`reports/verification/dfe9d546a3c44182bc7788d8ba5dbf05/acceptance.json`).
Token-economics latency stayed under the 5 ms budget in three-run measurement
(0.62 ms micro apply, +0.7 ms full-app, +1.5–2.3 ms under four-client
concurrency; MVIBE_ECON_PERF gates the benchmarks). The Docker image
`mvibe-proxy:local` builds from the pinned `MMHMEM_REF` and its embedded
mmhmem runs on the runtime stage.

The v2.0.0 tree is code-identical to the v1.1.0 candidate, which passed Windows source and extracted-bundle OpenCode 2.2.5
checks for model variants and outgoing `reasoning_effort` (`low`, `high`, `max`,
`off` to `none`, and no selection). Native archive installation, JSONC backup
and rerun checks passed in an isolated path with spaces. These checks use
synthetic accounts and requests; they do not establish live acceptance of each
model/level pair. Quoted paths, backslashes, newlines and Unicode survive the
reasoning/tool-history regression; the earlier reported shell issue has not
been reproduced as a provider escaping defect.

The release pipeline builds/checks with Dagger and gates publication on native Linux, Windows and macOS installation
plus the extracted provider in OpenCode 2.2.5 using synthetic accounts. Live
verification on 2026-11-02 through the local proxy passed for health, model lists
(both dialects), chat (stream and non-stream), Anthropic messages (SSE sequence),
Ollama chat, the adapter 404 shape, and embeddings (`mistral-embed`, 1024-dim).
Live Large 4 hello-world file-tool continuation was verified on Windows. Still
unverified: native/MCP tool exchange, token refresh, cancellation timing, search
execution, other models, OpenCode 2.2.6 (tested host: 2.2.5), direct-provider
embeddings, live proxy quota attribution, and live token-economics savings.
The checks below establish a limited baseline, not general reliability or
production readiness.
No signing/notarization or PyPI/npm publication is included.

See [installation](https://github.com/norandom/mvibe/blob/main/docs/release.md)
and [compatibility checks](https://github.com/norandom/mvibe/blob/main/docs/tool-compatibility.md).
