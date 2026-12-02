# Multi-account Vibe Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add unlimited named Vibe credential profiles with one active profile, fast switching, user-chosen provider display names, and fail-closed account boundaries.

**Architecture:** Python owns profile storage, encryption, the CLI and `ExistingVibeSession`; one optional `profile.status` bridge method exposes metadata to the provider. The TypeScript provider reads the metadata path at startup, refreshes its name and model catalog through a 1-second controller, and rejects requests whenever the plugin and helper disagree about the active account.

**Tech Stack:** Python 3.12, keyring 25.7.0, cryptography 50.0.2, filelock, pytest/anyio; TypeScript 5.9.3, Bun 1.4.4, `@opencode/plugin` 2.3.0, `@ai-sdk/openai-compatible` 2.0.88.

**Spec:** [2026-12-02-account-profiles-design.md](../specs/2026-12-02-account-profiles-design.md)

## Global Constraints

- Provider ID stays `vibe-oidc`; default display name stays `Mistral-Vibe`.
- Profile ID: `^[a-z0-9][a-z0-9_-]{0,31}$`; `native` is reserved.
- Display name: 1-64 Unicode code points after trimming, no control characters; Cyrillic is allowed.
- Files: `profiles.v1.json`, `profiles.v1.enc`, `profiles.lock` under the existing `mvibe-auth` data directory.
- Encryption: Fernet with the keyring key `ai.mistral.vibe.oidc` / `mvibe-auth:v1:fernet-key`.
- The native Vibe keyring `ai.mistral.vibe` / `MISTRAL_API_KEY` is read-only and is used only when no profile is active.
- Bridge wire version stays `1`; add only `profile.status`; do not change `hello`, `status` or `resolve` result shapes.
- Profile logic applies only to `authSource: "existing-vibe"`; OIDC mode keeps its current single-store behavior.
- Poll interval is 1000 ms. Account or revision changes clear the catalog before discovery; name-only changes do not.
- Any disagreement between the plugin's metadata claim and the helper's `profile.status` fails closed. Never fall back to native credentials while a profile is active.
- Release version is `3.3.0`; `HELPER_API_MAJOR` stays `3`.
- Tests are offline: no live inference, browser, real keyring, or network access.
- Never print or log credential values.

## Review Focus

1. **Stale or revoked saved credential.** A saved snapshot can stop working. Expect requests to fail with an actionable re-save hint and never use the native account instead. Tests: `test_missing_active_credential_fails_closed` (Python), `test_profile_hint_names_active_profile` (TypeScript), `test_missing_profile_credential_uses_profile_hint` (TypeScript).
2. **Account switch while OpenCode is running.** The old account's models must not remain selectable under the new name. Tests: `test_switch_clears_catalog_and_refreshes` (TypeScript), `test_revision_change_with_same_profile_clears_catalog` (TypeScript).
3. **Corrupt, partial or divergent profile state.** A bad metadata file, missing encrypted entry or data-directory mismatch must fail closed. Tests: `test_corrupt_metadata_and_missing_credential_fail_closed` (Python), `test_disagreement_guard_blocks_and_recovers_to_native` (TypeScript).
4. **Cyrillic names and encoding.** IDs stay ASCII; names survive save, list, provider display and reload without mojibake or command ambiguity. Tests: `test_profile_ids_are_ascii_and_display_names_allow_cyrillic` (Python), `test_active_profile_read_preserves_cyrillic_name` (TypeScript), `test_save_replace_without_name_preserves_cyrillic` (Python).
5. **Plugin/helper version mismatch.** An old helper with a new plugin must not silently use the native account when a profile is active. Tests: `test_unknown_method_in_native_mode_keeps_polling_and_fails_on_profile` (TypeScript), `test_active_profile_with_unsupported_helper_rejects_setup` (TypeScript).

---

## File Structure

- `mvibe_auth/profiles.py` — metadata and encrypted credential store, validation, mutations, active-credential read, `profile.status` metadata.
- `mvibe_auth/profile_cli.py` — argparse CLI and UTF-8 presentation.
- `mvibe_auth/__main__.py` — route `profile` subcommands.
- `mvibe_auth/existing_vibe.py` — read the active profile or native keyring, expose profile status and active ID.
- `mvibe_auth/_bridge_protocol.py` — add the `profile.status` wire method and result.
- `mvibe_auth/bridge.py` — dispatch `profile.status`, profile-specific missing message.
- `packages/opencode-vibe-oidc/src/profile.ts` — path resolution, metadata read, profile controller.
- `packages/opencode-vibe-oidc/src/index.ts` — wire the controller, `providerName`, guard and hint.
- `packages/opencode-vibe-oidc/src/provider.ts` — fail-closed guard and profile-aware authentication hint.
- `packages/opencode-vibe-oidc/src/models.ts` — catalog `invalidate()` for account boundaries.
- `packages/opencode-vibe-oidc/src/protocol.ts` and `protocol.schema.json` — TypeScript wire types and canonical schema.
- `tests/test_profiles.py`, `tests/test_profile_cli.py`, `tests/test_existing_vibe.py`, `tests/test_bridge_dispatch.py`, `tests/fixtures/bridge-v1.json` — Python and wire tests.
- `packages/opencode-vibe-oidc/test/profile.test.ts`, `registration.test.ts`, `provider.test.ts`, `models.test.ts` — TypeScript tests.
- `docs/account-profiles.md`, `README.md`, `docs/opencode-provider.md`, `docs/auth-library.md`, `docs/vibe-authentication.md`, `docs/release-notes.md` — user and operator documentation.
- `pyproject.toml`, `uv.lock`, `packages/opencode-vibe-oidc/package.json` — `3.3.0` version bump.

---

### Task 1: Profile storage and encryption

**Files:**
- Create: `mvibe_auth/profiles.py`
- Create: `tests/test_profiles.py`
- Modify: `tests/conftest.py` (add a reusable keyring fixture and reset the profile cache)

**Interfaces:**
- Consumes: `mvibe_auth._oidc_credentials.credential_path()` parent directory; `mvibe_auth.existing_vibe._read_native_credential()`.
- Produces:
  ```python
  class ProfileError(Exception):
      code: Literal["missing", "invalid", "transient"]

  @dataclass(frozen=True, slots=True)
  class ProfileRecord:
      id: str
      name: str
      revision: str
      saved_at: str

  @dataclass(frozen=True, slots=True)
  class ProfileState:
      active: str | None
      profiles: Mapping[str, ProfileRecord]

  def profile_dir() -> Path
  def state_path() -> Path
  def credentials_path() -> Path
  def lock_path() -> Path
  def validate_profile_id(value: str) -> str
  def validate_display_name(value: str) -> str
  def read_state() -> ProfileState
  def write_state(state: ProfileState) -> None
  def capture_native_credential() -> str
  def save_profile(profile_id: str, *, name: str | None = None, replace: bool = False) -> ProfileRecord
  def use_profile(profile_id: str | None) -> None
  def rename_profile(profile_id: str, name: str) -> ProfileRecord
  def remove_profile(profile_id: str, *, force: bool = False) -> None
  def active_credential() -> tuple[str | None, ProfileRecord | None]
  def profile_status() -> dict[str, str]
  def reset_profile_cache() -> None
  ```

- [ ] **Step 1: Add the shared keyring fixture and cache reset**

In `tests/conftest.py`, add a `keyring_values` fixture that patches `keyring.get_password` and `keyring.set_password` to an in-memory dict. In `reset_caches()`, call `mvibe_auth.profiles.reset_profile_cache()` when that module is loaded.

- [ ] **Step 2: Write the failing storage tests**

Create `tests/test_profiles.py` with these tests (use `monkeypatch` for `profiles.capture_native_credential`):

```python
def test_profile_ids_are_ascii_and_display_names_allow_cyrillic():
    assert profiles.validate_profile_id("work_2") == "work_2"
    assert profiles.validate_display_name("Рабочий Vibe") == "Рабочий Vibe"
    for bad in ["native", "Work", "работа", "", "a" * 33, "a b"]:
        with pytest.raises(profiles.ProfileError) as error:
            profiles.validate_profile_id(bad)
        assert error.value.code == "invalid"
    for bad in ["", "   ", "a" * 65, "line\nbreak"]:
        with pytest.raises(profiles.ProfileError) as error:
            profiles.validate_display_name(bad)
        assert error.value.code == "invalid"

def test_native_mode_when_metadata_is_absent():
    assert profiles.read_state() == profiles.ProfileState(active=None, profiles={})
    assert profiles.active_credential() == (None, None)

def test_save_use_rename_remove_round_trip(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "credential-one")
    record = profiles.save_profile("work", name="Рабочий Vibe")
    assert record.revision
    assert profiles.use_profile("work") is None
    assert profiles.read_state().active == "work"
    renamed = profiles.rename_profile("work", "Новый Vibe")
    assert renamed.name == "Новый Vibe"
    assert profiles.profile_status() == {"active": "work", "name": "Новый Vibe", "revision": record.revision}
    profiles.remove_profile("work", force=True)
    assert profiles.read_state().active is None

def test_replace_preserves_name_and_changes_revision(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "first-secret")
    first = profiles.save_profile("work", name="Рабочий Vibe")
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "second-secret")
    second = profiles.save_profile("work", replace=True)
    assert second.name == "Рабочий Vibe"
    assert second.revision != first.revision
    credential, _ = profiles.active_credential()
    assert credential is None  # no active profile yet
    profiles.use_profile("work")
    credential, record = profiles.active_credential()
    assert (credential, record.revision) == ("second-secret", second.revision)

def test_replace_changes_revision_even_for_the_same_credential(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "same-secret")
    first = profiles.save_profile("work")
    second = profiles.save_profile("work", replace=True)
    assert first.revision != second.revision

def test_encrypted_store_contains_no_plaintext_credential(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "plain-secret-value")
    profiles.save_profile("work")
    assert b"plain-secret-value" not in profiles.credentials_path().read_bytes()

def test_save_never_writes_the_native_keyring_slot(keyring_values, monkeypatch):
    writes = []
    monkeypatch.setattr(keyring, "set_password", lambda service, entry, value: writes.append((service, entry)))
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "plain-secret-value")
    profiles.save_profile("work")
    assert writes == [("ai.mistral.vibe.oidc", "mvibe-auth:v1:fernet-key")]

def test_corrupt_metadata_and_missing_credential_fail_closed(keyring_values):
    profiles.state_path().parent.mkdir(parents=True, exist_ok=True)
    profiles.state_path().write_text("{not json", encoding="utf-8")
    with pytest.raises(profiles.ProfileError) as error:
        profiles.read_state()
    assert error.value.code == "invalid"
    profiles.state_path().write_text(json.dumps({"version": 1, "active": "work", "profiles": {"work": {"name": "Work", "revision": "r", "saved_at": "2026-12-02T00:00:00Z"}}}), encoding="utf-8")
    with pytest.raises(profiles.ProfileError) as error:
        profiles.active_credential()
    assert error.value.code == "missing"

def test_unlimited_profiles(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "credential")
    for index in range(50):
        profiles.save_profile(f"profile-{index}")
    assert len(profiles.read_state().profiles) == 50

def test_missing_encryption_key_with_existing_store_fails(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "credential")
    profiles.save_profile("work")
    profiles.use_profile("work")
    keyring_values.clear()
    with pytest.raises(profiles.ProfileError) as error:
        profiles.active_credential()
    assert error.value.code == "transient"

def test_atomic_writes_leave_no_temp_files(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "credential")
    profiles.save_profile("work")
    assert not list(profiles.profile_dir().glob(".profiles-*.tmp"))
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `uv run --locked --offline pytest tests/test_profiles.py -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'mvibe_auth.profiles'` or missing attributes.

- [ ] **Step 4: Implement `mvibe_auth/profiles.py`**

Requirements:
- Reuse `credential_path().parent` for `profile_dir()`.
- `read_state()` returns native for a missing file; invalid JSON/schema raises `ProfileError("invalid")`.
- `read_state()` validates version `1`, `active` is `str | None`, every profile ID/name/revision and that `active` names an existing profile.
- `save_profile()` acquires `filelock.FileLock(lock_path())`, reads the native credential via `capture_native_credential()`, validates the same printable/length rules as `ExistingVibeSession`, generates `secrets.token_hex(16)` for `revision`, writes `profiles.v1.enc` first, then `profiles.v1.json`. A missing native credential raises `ProfileError("missing")`; a keyring/OS failure raises `ProfileError("transient")`.
- `replace=False` with an existing ID raises `ProfileError("invalid")`; `replace=True` without `name` preserves the current name.
- `use_profile(None)` writes native; an unknown ID raises `ProfileError("invalid")`.
- `rename_profile()` changes only the name; `remove_profile()` refuses an active profile unless `force=True`, which first switches to native.
- `active_credential()` returns `(None, None)` for native, the stored credential and record for an active profile, and raises `ProfileError("missing")` when the active credential entry is absent.
- `profile_status()` returns empty strings for native and the record fields for a profile.
- Encrypt the JSON payload with `Fernet`; load or create the keyring key under the same file lock. If the store exists and the key is missing, raise `ProfileError("transient")`.
- Atomic writes: `mkstemp` in the same directory, write/fsync, `chmod 0o600` where available, `os.replace`.
- Cache decrypted credentials by `(mtime_ns, size)` under an `RLock`; `reset_profile_cache()` clears it.
- Do not import `ExistingVibeSession` at module import time; import `_read_native_credential` inside `capture_native_credential()` to avoid a cycle.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `uv run --locked --offline pytest tests/test_profiles.py -v`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add mvibe_auth/profiles.py tests/test_profiles.py tests/conftest.py
git commit -m "feat: add encrypted Vibe profile store"
```

---

### Task 2: Profile CLI

**Files:**
- Create: `mvibe_auth/profile_cli.py`
- Modify: `mvibe_auth/__main__.py`
- Create: `tests/test_profile_cli.py`

**Interfaces:**
- Consumes: `mvibe_auth.profiles` from Task 1.
- Produces: `main(argv: Sequence[str] | None = None) -> int`; `__main__.main()` routes `profile` subcommands.

- [ ] **Step 1: Write the failing CLI tests**

Create `tests/test_profile_cli.py` with these tests (patch `mvibe_auth.profiles.capture_native_credential` and use `keyring_values`):

```python
def test_profile_save_list_use_rename_remove(keyring_values, monkeypatch, capsys):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "cli-secret")
    assert profile_cli.main(["save", "work", "--name", "Рабочий Vibe"]) == 0
    assert profile_cli.main(["use", "work"]) == 0
    assert profile_cli.main(["list"]) == 0
    output = capsys.readouterr().out
    assert "work" in output and "Рабочий Vibe" in output and "cli-secret" not in output
    assert profile_cli.main(["rename", "work", "--name", "Новый Vibe"]) == 0
    assert profile_cli.main(["remove", "work"]) == 2
    assert profile_cli.main(["remove", "work", "--force"]) == 0
    assert profiles.read_state().active is None

def test_save_replace_without_name_preserves_cyrillic(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "one")
    assert profile_cli.main(["save", "work", "--name", "Рабочий Vibe"]) == 0
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "two")
    assert profile_cli.main(["save", "work", "--replace"]) == 0
    assert profiles.read_state().profiles["work"].name == "Рабочий Vibe"

def test_use_native_and_unknown_profile(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    assert profile_cli.main(["use", "work"]) == 0
    assert profile_cli.main(["use", "--native"]) == 0
    assert profiles.read_state().active is None
    assert profile_cli.main(["use", "missing"]) == 2

def test_invalid_id_and_duplicate_save(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "Work"]) == 2
    assert profile_cli.main(["save", "work"]) == 0
    assert profile_cli.main(["save", "work"]) == 2

def test_main_routes_profile_subcommand(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    monkeypatch.setattr("sys.argv", ["mvibe_auth", "profile", "save", "work", "--name", "Рабочий Vibe"])
    assert __main__.main() == 0
    assert "work" in profiles.read_state().profiles
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `uv run --locked --offline pytest tests/test_profile_cli.py -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'mvibe_auth.profile_cli'`.

- [ ] **Step 3: Implement the CLI and routing**

`profile_cli.py`:
- Reconfigure stdout/stderr to UTF-8 when `reconfigure` exists.
- argparse subcommands `save`, `list`, `use`, `rename`, `remove`.
- `save <id> [--name NAME] [--replace]`.
- `use <id>` or `use --native` (mutually exclusive).
- `rename <id> --name NAME` (required).
- `remove <id> [--force]`.
- Return `2` for `ProfileError("invalid")` and argparse errors, `1` for `ProfileError("missing"/"transient")`, `0` on success.
- `list` prints a `*` for the active profile, the native row when active is `None`, and never reads credentials.
- Print profile IDs and names only; never the credential.

`__main__.py`:
- Before the bridge branches, add:
  ```python
  if sys.argv[1:2] == ['profile']:
      from mvibe_auth.profile_cli import main as profile_main
      return profile_main(sys.argv[2:])
  ```
- Update the usage string to include `profile`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `uv run --locked --offline pytest tests/test_profile_cli.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mvibe_auth/profile_cli.py mvibe_auth/__main__.py tests/test_profile_cli.py
git commit -m "feat: add Vibe profile CLI"
```

---

### Task 3: Active-profile sessions and the `profile.status` bridge method

**Files:**
- Modify: `mvibe_auth/existing_vibe.py`
- Modify: `mvibe_auth/_bridge_protocol.py`
- Modify: `mvibe_auth/bridge.py`
- Modify: `tests/test_existing_vibe.py`
- Modify: `tests/test_bridge_dispatch.py`
- Modify: `tests/fixtures/bridge-v1.json`

**Interfaces:**
- Consumes: `mvibe_auth.profiles.active_credential()`, `read_state()`, `profile_status()`.
- Produces:
  - `ExistingVibeSession.profile_status() -> dict[str, str]` with `active`, `name`, `revision`.
  - `ExistingVibeSession.active_profile_id() -> str | None`.
  - Wire method `profile.status` with empty params and result `{active: str, name: str, revision: str}`.
  - Bridge missing message naming the active profile ID.

- [ ] **Step 1: Write the failing session tests**

Add to `tests/test_existing_vibe.py`:

```python
@pytest.mark.anyio
async def test_active_profile_credential_is_used_without_native_read(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "profile-secret")
    profiles.save_profile("work", name="Рабочий Vibe")
    profiles.use_profile("work")
    monkeypatch.setattr(existing_vibe, "_read_native_credential", lambda: pytest.fail("native read"))
    session = ExistingVibeSession()
    snapshot = await session.resolve("https://api.mistral.ai/v1/models")
    assert snapshot.headers["Authorization"] == "Bearer profile-secret"
    assert "profile-secret" not in snapshot.revision
    await session.close()

@pytest.mark.anyio
async def test_missing_active_credential_fails_closed(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "work-secret")
    profiles.save_profile("work")
    profiles.use_profile("work")
    profiles.credentials_path().unlink()
    monkeypatch.setattr(existing_vibe, "_read_native_credential", lambda: pytest.fail("native fallback"))
    session = ExistingVibeSession()
    with pytest.raises(AuthError) as error:
        await session.resolve("https://api.mistral.ai/v1/models")
    assert error.value.failure.code == "missing"
    await session.close()

def test_profile_status_reports_native_and_active(keyring_values, monkeypatch):
    session = ExistingVibeSession()
    assert session.profile_status() == {"active": "", "name": "", "revision": ""}
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    record = profiles.save_profile("work", name="Рабочий Vibe")
    profiles.use_profile("work")
    assert session.profile_status() == {"active": "work", "name": "Рабочий Vibe", "revision": record.revision}
```

Use `monkeypatch.setattr(profiles, "capture_native_credential", lambda: "work-secret")` before the first `save_profile` in each test that needs it.

- [ ] **Step 2: Write the failing bridge dispatch test**

In `tests/test_bridge_dispatch.py`, add a test using `Pipes` with a fake session that implements `profile_status`:

```python
@pytest.mark.anyio
async def test_profile_status_native_and_active():
    class ProfileSession(Session):
        def profile_status(self):
            return {"active": "work", "name": "Рабочий Vibe", "revision": "rev-1"}
    async with Pipes(ProfileSession()) as p:
        await p.send("profile.status")
        assert (await p.receive())["result"] == {"active": "work", "name": "Рабочий Vibe", "revision": "rev-1"}
    async with Pipes() as p:
        await p.send("profile.status")
        assert (await p.receive())["result"] == {"active": "", "name": "", "revision": ""}
```

Add a direct `ExistingVibeSession` bridge test for the profile-specific missing message:

```python
assert "Active Vibe profile 'work'" in response["error"]["message"]
assert "profile save 'work' --replace" in response["error"]["message"]
```

- [ ] **Step 3: Add the wire vectors**

In `tests/fixtures/bridge-v1.json`, add to `valid`:

```json
{"name": "profile.status request", "kind": "request", "method": "profile.status", "value": {"version": 1, "id": "synthetic-id", "method": "profile.status", "params": {}}},
{"name": "profile.status native", "kind": "response", "method": "profile.status", "value": {"version": 1, "id": "synthetic-id", "ok": true, "result": {"active": "", "name": "", "revision": ""}}},
{"name": "profile.status active", "kind": "response", "method": "profile.status", "value": {"version": 1, "id": "synthetic-id", "ok": true, "result": {"active": "work", "name": "Рабочий Vibe", "revision": "synthetic-revision"}}}
```

Add to `invalid` one request with an extra `refresh_token` and one result with an extra `access_token`, both containing `"synthetic-secret"`.

- [ ] **Step 4: Run the tests to verify they fail**

Run: `uv run --locked --offline pytest tests/test_existing_vibe.py tests/test_bridge_dispatch.py tests/test_bridge.py -v`
Expected: FAIL because `profiles` is not used by the session and `profile.status` is unknown.

- [ ] **Step 5: Implement the session and bridge changes**

`existing_vibe.py`:
- Import `profiles` and `ProfileError`.
- `_read()` asks `profiles.active_credential()` first. Native when it returns `(None, None)`; otherwise use the stored credential. Map `ProfileError("missing")` to `AuthError(AuthFailure("missing"))`, `"invalid"` to `"invalid"`, `"transient"` to `AuthFailure("transient", retryable=True)`. Never read the native keyring for an active profile.
- `status()` treats a missing active credential like a missing native credential: `signed_in` is `false` rather than an exception. Other profile errors still propagate.
- `profile_status()` returns empty strings for native or the active record fields.
- `active_profile_id()` returns the ID or `None`; swallow read errors so the bridge can still emit a safe message.

`_bridge_protocol.py`:
- Add `"profile.status"` to `Method`.
- Add `ProfileStatusResult(WireModel)` with `active: str`, `name: str`, `revision: str`.
- Register empty params and the result model.

`bridge.py`:
- Dispatch `profile.status` via `ExistingVibeSession.profile_status()`; for other sessions return `{"active": "", "name": "", "revision": ""}`.
- In the `AuthError` handler, when `session` is `ExistingVibeSession` and the code is `missing`, use `session.active_profile_id()` to choose `NATIVE_SIGN_IN_MESSAGE` or:
  ```text
  Active Vibe profile '<id>' has no saved credential; sign in through Vibe and run profile save '<id>' --replace.
  ```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `uv run --locked --offline pytest tests/test_existing_vibe.py tests/test_bridge_dispatch.py tests/test_bridge.py -v`
Expected: PASS, including all pre-existing native tests.

- [ ] **Step 7: Commit**

```bash
git add mvibe_auth/existing_vibe.py mvibe_auth/_bridge_protocol.py mvibe_auth/bridge.py tests/test_existing_vibe.py tests/test_bridge_dispatch.py tests/fixtures/bridge-v1.json
git commit -m "feat: read the active Vibe profile and expose profile status"
```

---

### Task 4: TypeScript protocol types and profile metadata reader

**Files:**
- Modify: `packages/opencode-vibe-oidc/src/protocol.ts`
- Modify: `packages/opencode-vibe-oidc/src/protocol.schema.json`
- Create: `packages/opencode-vibe-oidc/src/profile.ts`
- Create: `packages/opencode-vibe-oidc/test/profile.test.ts`

**Interfaces:**
- Consumes: the wire vectors and Python method from Task 3.
- Produces:
  ```ts
  export type ProfileClaim = { active: string; name: string; revision: string };
  export type ProfileRead =
    | { kind: "profile"; claim: ProfileClaim }
    | { kind: "native" }
    | { kind: "invalid" };
  export const NATIVE_CLAIM: ProfileClaim;
  export function profileStatePath(input?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    home?: string;
  }): string;
  export function readProfileState(path?: string): ProfileRead;
  ```

- [ ] **Step 1: Write the failing path and reader tests**

Create `packages/opencode-vibe-oidc/test/profile.test.ts`:

```ts
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { profileStatePath, readProfileState } from "../src/profile.js";

test("profile state path matches the Python data directory on every platform", () => {
  expect(profileStatePath({ platform: "win32", env: { LOCALAPPDATA: "C:/Data" }, home: "C:/Users/u" }))
    .toBe(join("C:/Data", "mvibe-auth", "profiles.v1.json"));
  expect(profileStatePath({ platform: "win32", env: {}, home: "C:/Users/u" }))
    .toBe(join("C:/Users/u", "AppData", "Local", "mvibe-auth", "profiles.v1.json"));
  expect(profileStatePath({ platform: "darwin", env: {}, home: "/Users/u" }))
    .toBe(join("/Users/u", "Library", "Application Support", "mvibe-auth", "profiles.v1.json"));
  expect(profileStatePath({ platform: "linux", env: { XDG_DATA_HOME: "/data" }, home: "/home/u" }))
    .toBe(join("/data", "mvibe-auth", "profiles.v1.json"));
});

test("missing metadata is native mode", () => {
  expect(readProfileState(join(tmpdir(), "definitely-missing-profiles.json"))).toEqual({ kind: "native" });
});

test("test_active_profile_read_preserves_cyrillic_name", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-profile-"));
  try {
    const path = join(root, "profiles.v1.json");
    writeFileSync(path, JSON.stringify({
      version: 1, active: "work",
      profiles: { work: { name: "Рабочий Vibe", revision: "rev-1", saved_at: "2026-12-02T00:00:00Z" } },
    }));
    expect(readProfileState(path)).toEqual({
      kind: "profile",
      claim: { active: "work", name: "Рабочий Vibe", revision: "rev-1" },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("invalid metadata is not treated as native", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-profile-"));
  try {
    const path = join(root, "profiles.v1.json");
    for (const value of [
      {},
      { version: 2, active: null, profiles: {} },
      { version: 1, active: "work", profiles: {} },
      { version: 1, active: "work", profiles: { work: { name: "bad\nname", revision: "r" } } },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      expect(readProfileState(path)).toEqual({ kind: "invalid" });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run in `packages/opencode-vibe-oidc`: `bun test test/profile.test.ts`
Expected: FAIL because `../src/profile.js` does not exist.

- [ ] **Step 3: Add the TypeScript protocol method and schema**

`src/protocol.ts`:
- Add `"profile.status"` to `Method`, `Params` (`Record<string, never>`) and `Results` (`{ active: string; name: string; revision: string }`).

`src/protocol.schema.json`:
- Add `profile.status.params` and `profile.status.result` definitions.
- Add a request `oneOf` entry with `method: { const: "profile.status" }` and the params ref.
- Add a response `oneOf` entry with the result ref.
- Keep `additionalProperties: false` everywhere.

- [ ] **Step 4: Implement `src/profile.ts` state reading**

- `profileStatePath()` uses `process.platform`, `process.env`, and `homedir()` unless overridden.
- `readProfileState(path = profileStatePath())`:
  - Missing file → `{ kind: "native" }`.
  - Parse/read/validation failure → `{ kind: "invalid" }`.
  - `version === 1`, `active` is `null` or a string, `profiles` is an object.
  - Validate every profile entry, not only the active one: a non-empty trimmed name of at most 64 code points with no control characters, a non-empty string `revision`, and a string `saved_at`.
  - Active string must name one of those profiles.
  - Return `{ kind: "profile", claim }` with `active`, `name`, `revision`.
- Do not read encrypted files or credentials.

- [ ] **Step 5: Run the tests to verify they pass**

Run in `packages/opencode-vibe-oidc`: `bun test test/profile.test.ts test/protocol.test.ts`
Expected: PASS, including all added bridge vectors.

- [ ] **Step 6: Commit**

```bash
git add packages/opencode-vibe-oidc/src/protocol.ts packages/opencode-vibe-oidc/src/protocol.schema.json packages/opencode-vibe-oidc/src/profile.ts packages/opencode-vibe-oidc/test/profile.test.ts
git commit -m "feat: read Vibe profile metadata in the provider"
```

---

### Task 5: Profile controller

**Files:**
- Modify: `packages/opencode-vibe-oidc/src/profile.ts`
- Modify: `packages/opencode-vibe-oidc/test/profile.test.ts`

**Interfaces:**
- Consumes: `ProfileRead`, `ProfileClaim`, `readProfileState`, `BridgeError`.
- Produces:
  ```ts
  export type ProfileTimer = {
    set(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clear(handle: ReturnType<typeof setTimeout>): void;
  };
  export type ProfileControllerInput = {
    read?: () => ProfileRead;
    connected: () => Promise<boolean>;
    status: () => Promise<ProfileClaim>;
    reload: () => Promise<void>;
    invalidateCatalog: () => Promise<void>;
    refreshCatalog: () => Promise<void>;
    providerName?: string;
    initial?: ProfileRead;
    report?: (message: string) => void;
    timer?: ProfileTimer;
    intervalMs?: number;
  };
  export function createProfileController(input: ProfileControllerInput): {
    name(): string;
    guard(): string | undefined;
    hint(): string | undefined;
    verify(): Promise<void>;
    start(): void;
    stop(): Promise<void>;
    tick(): Promise<void>;
  };
  ```

- [ ] **Step 1: Write the failing controller tests**

Add a fixture and tests to `test/profile.test.ts`:

```ts
function controllerFixture(options: {
  initial?: ProfileRead;
  providerName?: string;
  connected?: boolean;
  status?: () => Promise<ProfileClaim>;
} = {}) {
  const calls: string[] = [];
  let read: ProfileRead = options.initial ?? { kind: "native" };
  let statusCalls = 0;
  const timers: Array<() => void> = [];
  const timer: ProfileTimer = {
    set: callback => { timers.push(callback); return timers.length as unknown as ReturnType<typeof setTimeout>; },
    clear: () => {},
  };
  const controller = createProfileController({
    read: () => read,
    connected: async () => options.connected ?? true,
    status: options.status ?? (async () => { statusCalls++; return { active: "work", name: "Рабочий Vibe", revision: "rev-1" }; }),
    reload: async () => { calls.push("reload"); },
    invalidateCatalog: async () => { calls.push("invalidate"); },
    refreshCatalog: async () => { calls.push("refresh"); },
    providerName: options.providerName,
    initial: options.initial ?? { kind: "native" },
    timer,
    report: () => {},
  });
  return { controller, calls, setRead: (value: ProfileRead) => { read = value; }, statusCalls: () => statusCalls, fire: () => timers.shift()?.() };
}
```

Tests:

```ts
test("initial profile and providerName override supply the display name", () => {
  const profile = controllerFixture({ initial: { kind: "profile", claim: { active: "work", name: "Рабочий Vibe", revision: "r" } } });
  expect(profile.controller.name()).toBe("Рабочий Vibe");
  const native = controllerFixture({ providerName: "My Vibe" });
  expect(native.controller.name()).toBe("My Vibe");
});

test("test_switch_clears_catalog_and_refreshes", async () => {
  const profile = controllerFixture({ initial: { kind: "native" } });
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "r" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
});

test("name-only change reloads without clearing the catalog", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Old", revision: "r" } },
    status: async () => ({ active: "work", name: ++status === 1 ? "Old" : "New", revision: "r" }),
  });
  await profile.controller.verify();
  profile.setRead({ kind: "profile", claim: { active: "work", name: "New", revision: "r" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["reload"]);
  expect(profile.controller.name()).toBe("New");
});

test("test_revision_change_with_same_profile_clears_catalog", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "old" } },
    status: async () => ({ active: "work", name: "Work", revision: ++status === 1 ? "old" : "new" }),
  });
  await profile.controller.verify();
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "new" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
});

test("test_native_to_profile_and_back_switch", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "native" },
    status: async () => ++status === 1
      ? { active: "work", name: "Work", revision: "r" }
      : { active: "", name: "", revision: "" },
  });
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "r" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
  profile.calls.length = 0;
  profile.setRead({ kind: "native" });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
  expect(profile.controller.name()).toBe("Mistral-Vibe");
});

test("test_disagreement_guard_blocks_and_recovers_to_native", async () => {
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "r" } },
    status: async () => ({ active: "", name: "", revision: "" }),
  });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("disagree");
  profile.setRead({ kind: "native" });
  await profile.controller.tick();
  expect(profile.controller.guard()).toBeUndefined();
});

test("test_unknown_method_in_native_mode_keeps_polling_and_fails_on_profile", async () => {
  const profile = controllerFixture({
    initial: { kind: "native" },
    status: async () => { throw new BridgeError("unknown_method"); },
  });
  await profile.controller.tick();
  expect(profile.controller.guard()).toBeUndefined();
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "r" } });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("matching mvibe-auth");
});

test("invalid metadata sets the guard", async () => {
  const profile = controllerFixture({ initial: { kind: "invalid" } });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("invalid");
});

test("test_profile_hint_names_active_profile", () => {
  const profile = controllerFixture({ initial: { kind: "profile", claim: { active: "work", name: "Рабочий Vibe", revision: "r" } } });
  expect(profile.controller.hint()).toContain("profile save work --replace");
});

test("stop clears the timer and waits for an in-flight tick", async () => {
  const profile = controllerFixture({ initial: { kind: "native" } });
  profile.controller.start();
  await profile.controller.stop();
  expect(profile.statusCalls()).toBe(0);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run in `packages/opencode-vibe-oidc`: `bun test test/profile.test.ts`
Expected: FAIL because `createProfileController` is not exported.

- [ ] **Step 3: Implement the controller**

Behavior:
- `name()` returns `providerName ?? currentName`, where `currentName` is the default `Mistral-Vibe` for native, the profile name for a profile, and never an empty string.
- The constructor seeds `currentName`, `currentProfileId`, `currentRevision` and `lastHelper` from `initial`.
- `verify()` sets the guard for invalid initial metadata; for an active initial profile calls `status()`, verifies the active ID and revision, adopts the helper name and seeds `lastHelper`, sets a disagreement guard on a mismatch, or throws `BridgeError("setup", "Vibe profiles require matching mvibe-auth 3.3 or newer; reinstall and restart OpenCode.")` on `unknown_method`.
- `tick()`:
  - Reads the local claim. Invalid → guard.
  - If not connected, remember the local claim and return without calling the helper.
  - If the local claim is native and `lastHelper` is already native, return without calling the helper; this keeps native polling cheap after the first agreement.
  - If the helper is known unsupported and local is native, clear any unsupported guard and return.
  - Calls `status()`. On success, first compare the local claim with the helper claim:
    - Different `active` or `revision` → disagreement guard.
    - Both native → clear any guard.
    - Otherwise they agree; compare against `lastHelper`:
      - No previous helper, or a different `active`/`revision`: update the name, `invalidateCatalog()`, then `refreshCatalog()` (an account switch, including native ↔ profile).
      - Same identity but a different `name`: `reload()` only.
      - Same identity, name and revision: clear any guard.
  - On `BridgeError("unknown_method")`: mark unsupported; active local profile → guard; native local → report once and keep polling.
  - On other errors: report once and retry next tick; do not clear an existing guard.
- Setting a new guard clears the published catalog via `invalidateCatalog()` once; clearing a guard triggers `refreshCatalog()` once. A successful switch or rename also clears any existing guard; a native recovery does too.
- `start()` schedules ticks every `intervalMs` (default 1000); `stop()` prevents new ticks, clears the timer and awaits the in-flight tick.
- `tick()` is public and does not schedule when `start()` has not been called, so tests can drive it directly.
- Do not log profile credentials. Report only fixed messages and ASCII profile IDs.

- [ ] **Step 4: Run the tests to verify they pass**

Run in `packages/opencode-vibe-oidc`: `bun test test/profile.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/opencode-vibe-oidc/src/profile.ts packages/opencode-vibe-oidc/test/profile.test.ts
git commit -m "feat: add Vibe profile controller"
```

---

### Task 6: Provider integration, catalog boundary and fail-closed guard

**Files:**
- Modify: `packages/opencode-vibe-oidc/src/index.ts`
- Modify: `packages/opencode-vibe-oidc/src/provider.ts`
- Modify: `packages/opencode-vibe-oidc/src/models.ts`
- Modify: `packages/opencode-vibe-oidc/test/registration.test.ts`
- Modify: `packages/opencode-vibe-oidc/test/provider.test.ts`
- Modify: `packages/opencode-vibe-oidc/test/models.test.ts`

**Interfaces:**
- Consumes: `createProfileController`, `readProfileState`, `profileStatePath`; `catalog.invalidate()`.
- Produces: `providerName` option; guard/hint provider fetch options; catalog `invalidate()`.

- [ ] **Step 1: Write the failing catalog test**

Add to `test/models.test.ts`:

```ts
test("invalidate clears published models and reloads before the next refresh", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toHaveLength(1);
  const reloads = f.reloads();
  await f.catalog.invalidate();
  expect(f.catalog.snapshot.models).toEqual([]);
  expect(f.reloads()).toBe(reloads + 1);
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toHaveLength(1);
  f.catalog.close();
});
```

- [ ] **Step 2: Write the failing provider guard and hint tests**

Extend the `fixture` in `test/provider.test.ts` to accept `profileGuard` and `profileHint` options. Add:

```ts
test("profile guard rejects before resolving or sending", async () => {
  const f = fixture({ profileGuard: () => "Active Vibe profile 'work' requires a matching mvibe-auth runtime." });
  await expect(f.fetch(url)).rejects.toThrow("Active Vibe profile 'work'");
  expect(f.resolved).toHaveLength(0);
  expect(f.sent).toHaveLength(0);
});

test("profile hint is used for authentication diagnostics", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  const f = fixture({ diagnostics: true, profileHint: () => "Active Vibe profile 'work' was rejected; run profile save work --replace." });
  try {
    await f.fetch(url);
    const line = JSON.parse(error.mock.calls[0]![0] as string);
    expect(line.hint).toContain("profile save work --replace");
  } finally { error.mockRestore(); }
});

test("missing profile credential uses the profile hint", async () => {
  const f = fixture({ profileHint: () => "Active Vibe profile 'work' is missing; run profile save work --replace." });
  f.snapshot(async () => { throw new BridgeError("missing"); });
  await expect(f.fetch(url)).rejects.toThrow("profile save work --replace");
});
```

- [ ] **Step 3: Write the failing registration tests**

In `test/registration.test.ts`, add:

```ts
test("providerName overrides the display name for provider and integration", async () => {
  const f = fixture();
  Object.assign(f.ctx.options, { providerName: "My Vibe" });
  const cleanup = await setupVibe(f.ctx);
  try {
    expect(f.providers[0]).toMatchObject({ info: { name: "My Vibe" } });
    expect([...f.integrations.values()]).toEqual([{ id: "vibe-oidc", name: "My Vibe" }]);
  } finally { await cleanup(); }
});

test.each(["", "   ", "x".repeat(65), "bad\nname"])("invalid providerName is rejected before registration %j", async providerName => {
  const f = fixture();
  Object.assign(f.ctx.options, { providerName });
  await expect(setupVibe(f.ctx)).rejects.toThrow("providerName");
  expect(f.providers).toEqual([]);
});
```

Add a profile metadata test using a temporary `LOCALAPPDATA`/`HOME` and a `profiles.v1.json` with active `work`, name `Рабочий Vibe`; mock `StdioBridge.prototype.request` to return `{active:"work",name:"Рабочий Vibe",revision:"r"}` for `profile.status` and `{signed_in:true,config_match:true}` for `status`; expect provider name `Рабочий Vibe`.

Add exactly this test:

```ts
test("test_active_profile_with_unsupported_helper_rejects_setup", async () => {
  const f = fixture();
  Object.assign(f.ctx.options, { authSource: "existing-vibe" });
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => {
    if (method === "profile.status") throw new BridgeError("unknown_method");
    return { signed_in: true, config_match: true };
  }) as StdioBridge["request"]);
  try {
    await expect(setupVibe(f.ctx)).rejects.toThrow("matching mvibe-auth");
  } finally { request.mockRestore(); }
});
```

Use the temporary metadata setup from the previous test so an active profile exists.

- [ ] **Step 4: Run the tests to verify they fail**

Run in `packages/opencode-vibe-oidc`: `bun test test/models.test.ts test/provider.test.ts test/registration.test.ts`
Expected: FAIL because `invalidate`, `profileGuard`, `profileHint` and `providerName` are not implemented.

- [ ] **Step 5: Implement the integration**

`models.ts`:
- Add to the returned catalog:
  ```ts
  async invalidate() {
    if (closed) return;
    generation++;
    clear();
    await input.reload();
  }
  ```

`provider.ts`:
- Extend `ProviderFetchOptions` with `profileGuard?: () => string | undefined` and `profileHint?: () => string | undefined`.
- At the start of `fetch`, throw `new BridgeError("incompatible", guardMessage)` when `profileGuard()` returns a message. This must happen before `resolve`.
- Replace the static `authenticationHint` string with a function that prefers `profileHint()` for existing-vibe mode, then `nativeSignInHint`. Use it for `diagnostic.hint` and the 401 mapping.
- In the catch block, when a `BridgeError` with code `missing` or `rejected` escapes and `profileHint()` returns a message, rethrow a `BridgeError` with the same code and the profile hint as its message. Never append the hint to arbitrary errors.

`index.ts`:
- `settings()` reads and validates `providerName`: optional string, non-empty after trim, at most 64 code points, no control characters. Return the trimmed value.
- Only when `authSource === "existing-vibe"`, read `readProfileState()` and create `createProfileController` with:
  - `read: () => readProfileState()`
  - `connected: async () => Boolean(await ctx.integration.connection.active(providerID))`
  - `status: () => bridge.request("profile.status", {})`
  - `reload: () => ctx.provider.reload()`
  - `invalidateCatalog: () => catalog.invalidate()`
  - `refreshCatalog: () => catalog.refresh()`
  - `providerName`, `initial`, `report: message => console.warn(message)`
- Use `profile?.name() ?? providerName ?? "Mistral-Vibe"` in the provider transform, integration transform and `createProviderFetch` guard/hint callbacks.
- Extend `RegistrationPhase` with `"profile"`. Set `phase = "profile"` before `await profile?.verify()` and reset it to `undefined` after, so an unsupported helper produces `registrationPhaseFailure("profile", error)` and preserves the `matching mvibe-auth` detail in the setup error.
- Call `profile?.start()` before the initial refresh wait.
- In cleanup, call `await profile?.stop()` before disposing the bridge; include it in the `Promise.allSettled` set.
- OIDC mode must not read profile metadata or poll.

- [ ] **Step 6: Run the tests to verify they pass**

Run in `packages/opencode-vibe-oidc`: `bun test test/models.test.ts test/provider.test.ts test/registration.test.ts test/profile.test.ts test/protocol.test.ts`
Expected: PASS.

- [ ] **Step 7: Run typecheck and lint**

Run in `packages/opencode-vibe-oidc`: `bun run typecheck` and `bun run lint`
Expected: both pass with no errors.

- [ ] **Step 8: Commit**

```bash
git add packages/opencode-vibe-oidc/src/index.ts packages/opencode-vibe-oidc/src/provider.ts packages/opencode-vibe-oidc/src/models.ts packages/opencode-vibe-oidc/test/registration.test.ts packages/opencode-vibe-oidc/test/provider.test.ts packages/opencode-vibe-oidc/test/models.test.ts
git commit -m "feat: wire Vibe profiles into the OpenCode provider"
```

---

### Task 7: Documentation, version bump and full verification

**Files:**
- Create: `docs/account-profiles.md`
- Modify: `README.md`
- Modify: `docs/opencode-provider.md`
- Modify: `docs/auth-library.md`
- Modify: `docs/vibe-authentication.md`
- Modify: `docs/release-notes.md`
- Modify: `pyproject.toml`
- Modify: `uv.lock`
- Modify: `packages/opencode-vibe-oidc/package.json`

**Interfaces:**
- Consumes: the completed feature from Tasks 1-6.
- Produces: user documentation and release metadata.

- [ ] **Step 1: Write `docs/account-profiles.md`**

Cover:
- One active profile, native mode, and why there is no simultaneous multi-provider mode.
- Commands with the configured Python:
  ```text
  <python> -m mvibe_auth profile save work --name "Рабочий Vibe"
  <python> -m mvibe_auth profile save personal --name "Личный Vibe"
  <python> -m mvibe_auth profile use work
  <python> -m mvibe_auth profile use --native
  <python> -m mvibe_auth profile list
  <python> -m mvibe_auth profile rename work --name "Новое имя"
  <python> -m mvibe_auth profile remove work
  ```
- `--replace` preserves the display name when `--name` is omitted.
- Snapshots do not follow Vibe's renewal; re-save after a Vibe credential change.
- Switching applies to the next request; the provider name and model list update within a second while OpenCode is connected.
- `providerName` option overrides the profile display name.
- Security: encrypted at rest, OS keyring key, never commit the data directory.
- Troubleshooting: data-directory mismatch, invalid metadata, old helper, active profile missing.

- [ ] **Step 2: Update the other docs**

- `README.md`: add a short "Several Vibe accounts" section with `profile save` / `profile use` and a link to `docs/account-profiles.md`.
- `docs/opencode-provider.md`: document `providerName`, `profile.status`, the 3.3.0 helper requirement in profile mode, and the fail-closed guard.
- `docs/auth-library.md`: document `profiles.v1.json` / `profiles.v1.enc`, snapshot semantics and native behavior.
- `docs/vibe-authentication.md`: replace the single-slot description with "live native credential plus optional encrypted snapshots", and state that native Vibe remains the owner of sign-in and renewal.
- `docs/release-notes.md`: add a `3.3.0` section describing profiles, `providerName`, and the optional `profile.status` bridge method.

- [ ] **Step 3: Bump the release version**

Set `3.3.0` in:
- `pyproject.toml` `[project].version`
- `packages/opencode-vibe-oidc/package.json` `version`
- `uv.lock` `mvibe-auth` `version`

Run `uv lock --offline` if available to refresh the lock deterministically.

- [ ] **Step 4: Run the full Python gates**

Run:
```bash
uv run --locked --offline ruff check .
uv run --locked --offline pytest
```
Expected: ruff clean; pytest passes, including `tests/test_version_coupling.py`.

- [ ] **Step 5: Run the full TypeScript gates**

Run in `packages/opencode-vibe-oidc`:
```bash
bun run lint
bun run typecheck
bun run build
bun test
```
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add docs/account-profiles.md README.md docs/opencode-provider.md docs/auth-library.md docs/vibe-authentication.md docs/release-notes.md pyproject.toml uv.lock packages/opencode-vibe-oidc/package.json
git commit -m "docs: document Vibe profiles and release 3.3.0"
```

---

## Self-Review Checklist

- Spec coverage: storage, CLI, helper, bridge method, provider name, polling, guard, native mode, proxy consequence, docs and version all have tasks.
- No task changes the native keyring or existing bridge result shapes.
- Every Review Focus item names its owning test.
- Type names match across tasks: `ProfileClaim`, `ProfileRead`, `ProfileRecord`, `ProfileError`, `profile.status`, `providerName`, `invalidateCatalog`.
- Offline gates are listed in Task 7; no live inference is required.
