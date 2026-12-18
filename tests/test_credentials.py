"""Credential mutation contracts with synthetic keyring and encrypted local storage."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from threading import Event

import keyring
from keyring.errors import KeyringError, PasswordDeleteError
from pydantic import SecretStr
import pytest

from mvibe_auth import _oidc_credentials as credentials
from mvibe_auth._oidc_credentials import (
    ABSENT, OidcCredentialStore, OidcStorageError, OidcTenant, OidcTokens,
)
from keyring.backends.fail import Keyring as FailKeyring
from keyring.backends.null import Keyring as NullKeyring

# The real backend rule, captured at collection time before the per-test cache
# reset replaces the module attribute with the desktop default (conftest).
_REAL_BACKEND_RULE = credentials._keyring_backend_available


class _SyntheticOSBackend:
    """Stands in for a native OS credential store (Secret Service & co.)."""


class _SyntheticAltFileBackend:
    """Stands in for a keyrings.alt file backend (PlaintextKeyring & co.)."""


_SyntheticAltFileBackend.__module__ = "keyrings.alt.file"


def tokens(**changes):
    return OidcTokens(
        issuer="https://synthetic.invalid", client_id="synthetic-client",
        audience="https://inference.invalid", subject="synthetic-person",
        access_token="synthetic-access", refresh_token="synthetic-refresh",
        id_token="synthetic-id", expires_at=1700000900,
        nonce="synthetic-nonce", id_token_expires_at=1700000900,
    ).model_copy(update=changes)


def tenant(selection=""):
    return OidcTenant(selection=selection, organization_id="synthetic-org", workspace_id="synthetic-workspace")


def write_cli_tokens_file(path, value, *, with_session_id=True):
    """The Vibe CLI's keyring-less file-store shape for ``oidc_tokens.json``."""
    entry = json.loads(value.model_dump_json())
    if with_session_id:
        entry["session_id"] = "synthetic-session"
    path.write_text(json.dumps({"version": 1, "entries": {
        credentials._KEYRING_ENTRY: json.dumps(entry)}}), encoding="utf-8")


@pytest.mark.anyio
async def test_cli_tokens_file_loads_live_entry_and_drops_session_id(slot, monkeypatch, tmp_path):
    path = tmp_path / "oidc_tokens.json"
    write_cli_tokens_file(path, tokens())
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(path))
    assert await OidcCredentialStore().reload() == tokens()


@pytest.mark.anyio
async def test_cli_tokens_file_outranks_stale_legacy_slot(slot, monkeypatch, tmp_path):
    slot.legacy = tokens(subject="stale-export").model_dump_json()
    path = tmp_path / "oidc_tokens.json"
    write_cli_tokens_file(path, tokens())
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(path))
    assert (await OidcCredentialStore().reload()).subject == "synthetic-person"


@pytest.mark.anyio
async def test_cli_tokens_file_unset_keeps_the_legacy_slot(slot, monkeypatch, tmp_path):
    write_cli_tokens_file(tmp_path / "oidc_tokens.json", tokens(subject="would-be-live"))
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    slot.legacy = tokens().model_dump_json()
    assert (await OidcCredentialStore().reload()).subject == "synthetic-person"


@pytest.mark.anyio
async def test_legacy_slot_with_cli_session_id_still_loads(slot, monkeypatch):
    """The headless-capable Vibe CLI also carries its ``session_id`` addition in
    the keyring slot; the documented legacy import must tolerate it like a CLI
    file-store entry instead of surfacing an unusable credential store."""
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    entry = json.loads(tokens().model_dump_json())
    entry["session_id"] = "synthetic-session"
    slot.legacy = json.dumps(entry)
    assert await OidcCredentialStore().reload() == tokens()


@pytest.mark.anyio
async def test_configured_but_unreadable_cli_tokens_file_is_never_signed_out(slot, monkeypatch, tmp_path):
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(tmp_path / "absent.json"))
    with pytest.raises(OidcStorageError) as error:
        await OidcCredentialStore().reload()
    assert "synthetic-access" not in str(error.value)
    assert error.value.__cause__ is None


@pytest.mark.anyio
async def test_cli_file_save_if_current_rotates_like_the_cli(slot, monkeypatch, tmp_path):
    path = tmp_path / "oidc_tokens.json"
    write_cli_tokens_file(path, tokens())
    document = json.loads(path.read_text(encoding="utf-8"))
    document["entries"]["unrelated-entry"] = "preserved"
    path.write_text(json.dumps(document), encoding="utf-8")
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(path))
    expected = await OidcCredentialStore().reload()
    rotated = expected.model_copy(update={"access_token": SecretStr("rotated-access")})
    assert await OidcCredentialStore().save_if_current(rotated, expected=expected) is True
    document = json.loads(path.read_text(encoding="utf-8"))
    assert document["entries"]["unrelated-entry"] == "preserved"
    entry = json.loads(document["entries"][credentials._KEYRING_ENTRY])
    assert entry["session_id"] == "synthetic-session"
    assert entry["access_token"] == "rotated-access"
    assert await OidcCredentialStore().reload() == rotated


@pytest.mark.anyio
async def test_cli_file_save_rejects_a_peer_rotation(slot, monkeypatch, tmp_path):
    path = tmp_path / "oidc_tokens.json"
    write_cli_tokens_file(path, tokens())
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(path))
    expected = await OidcCredentialStore().reload()
    rotated = expected.model_copy(update={"access_token": SecretStr("peer-rotated-access")})
    write_cli_tokens_file(path, rotated)
    assert await OidcCredentialStore().save_if_current(
        expected.model_copy(update={"access_token": SecretStr("rotated-access")}), expected=expected) is False
    assert await OidcCredentialStore().reload() == rotated


def test_cli_file_save_tenant_writes_the_cli_store(slot, monkeypatch, tmp_path):
    path = tmp_path / "oidc_tokens.json"
    write_cli_tokens_file(path, tokens())
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(path))
    store = OidcCredentialStore()
    current = store._load()
    assert current is not None
    assert store.save_tenant(current, tenant(selection="override")) is True
    entry = json.loads(json.loads(path.read_text(encoding="utf-8"))["entries"][credentials._KEYRING_ENTRY])
    assert entry["tenant"] == tenant(selection="override").model_dump()
    assert entry["session_id"] == "synthetic-session"


def test_cli_store_writable_reflects_the_mount(slot, monkeypatch, tmp_path):
    import os
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    assert credentials.cli_store_writable() is False
    store_dir = tmp_path / "cli-home"
    store_dir.mkdir()
    path = store_dir / "oidc_tokens.json"
    write_cli_tokens_file(path, tokens())
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(path))
    assert credentials.cli_store_writable() is True
    if hasattr(os, "getuid") and os.getuid() != 0:
        store_dir.chmod(0o555)
        try:
            assert credentials.cli_store_writable() is False
        finally:
            store_dir.chmod(0o755)


@pytest.mark.anyio
async def test_discovered_cli_store_loads_without_a_keyring_backend(slot, monkeypatch, tmp_path):
    """The OpenCode helper runs on the host: with no OS keyring backend it
    discovers the CLI's own keyring-less store, exactly like the CLI."""
    monkeypatch.setattr(credentials, "_keyring_backend_available", lambda: False)
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    vibe_home = tmp_path / "vibe-home"
    (vibe_home).mkdir()
    write_cli_tokens_file(vibe_home / "oidc_tokens.json", tokens())
    monkeypatch.setenv("VIBE_HOME", str(vibe_home))
    assert await OidcCredentialStore().reload() == tokens()
    assert credentials.loaded_from_cli_tokens_file()


@pytest.mark.anyio
async def test_discovered_cli_store_absent_reads_as_signed_out(slot, monkeypatch, tmp_path):
    monkeypatch.setattr(credentials, "_keyring_backend_available", lambda: False)
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    monkeypatch.setenv("VIBE_HOME", str(tmp_path / "no-cli"))
    assert await OidcCredentialStore().reload() is None


@pytest.mark.anyio
async def test_configured_mount_outranks_the_discovered_store(slot, monkeypatch, tmp_path):
    monkeypatch.setattr(credentials, "_keyring_backend_available", lambda: False)
    mount = tmp_path / "mount" / "oidc_tokens.json"
    mount.parent.mkdir()
    write_cli_tokens_file(mount, tokens(subject="mounted-person"))
    monkeypatch.setenv(credentials._CLI_TOKENS_FILE_ENV, str(mount))
    vibe_home = tmp_path / "vibe-home"
    vibe_home.mkdir()
    write_cli_tokens_file(vibe_home / "oidc_tokens.json", tokens())
    monkeypatch.setenv("VIBE_HOME", str(vibe_home))
    assert (await OidcCredentialStore().reload()).subject == "mounted-person"


@pytest.mark.anyio
async def test_keyring_backend_keeps_the_discovered_store_unconsulted(slot, monkeypatch, tmp_path):
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    vibe_home = tmp_path / "vibe-home"
    vibe_home.mkdir()
    write_cli_tokens_file(vibe_home / "oidc_tokens.json", tokens(subject="file-person"))
    monkeypatch.setenv("VIBE_HOME", str(vibe_home))
    slot.legacy = tokens(subject="slot-person").model_dump_json()
    assert (await OidcCredentialStore().reload()).subject == "slot-person"
    assert not credentials.loaded_from_cli_tokens_file()


@pytest.mark.parametrize("backend,expected", [
    (FailKeyring(), False),
    (NullKeyring(), False),
    (_SyntheticAltFileBackend(), False),
    (_SyntheticOSBackend(), True),
    (None, False),
], ids=["fail", "null", "keyrings-alt-file", "native-os", "unresolvable"])
def test_keyring_backend_rule_counts_only_os_credential_stores(monkeypatch, backend, expected):
    """The real rule: fail/null and third-party keyrings.* file backends are not
    usable OS keyrings; a native OS backend is; an unresolvable keyring is not."""
    def resolve():
        if backend is None:
            raise RuntimeError("no backend")
        return backend
    monkeypatch.setattr(keyring, "get_keyring", resolve)
    assert _REAL_BACKEND_RULE() is expected


def test_keyring_backend_rule_rejects_plaintext_keyring(monkeypatch):
    """Regression: a host whose only resolvable backend is keyrings.alt's
    PlaintextKeyring has no OS keyring — the Vibe CLI keeps its session in the
    keyring-less file store there, and this library must look there too."""
    module = pytest.importorskip("keyrings.alt.file")
    monkeypatch.setattr(keyring, "get_keyring", lambda: module.PlaintextKeyring())
    assert _REAL_BACKEND_RULE() is False


@pytest.mark.anyio
async def test_file_backend_still_discovers_the_cli_store(monkeypatch, tmp_path):
    """The OpenCode helper on a host whose only keyring backend is a keyrings.alt
    file backend discovers the CLI's keyring-less store exactly like the CLI, so
    the shared session is visible and rotatable at OpenCode start."""
    monkeypatch.setattr(credentials, "_keyring_backend_available", _REAL_BACKEND_RULE)
    monkeypatch.setattr(keyring, "get_keyring", lambda: _SyntheticAltFileBackend())
    monkeypatch.delenv(credentials._CLI_TOKENS_FILE_ENV, raising=False)
    vibe_home = tmp_path / "vibe-home"
    vibe_home.mkdir()
    write_cli_tokens_file(vibe_home / "oidc_tokens.json", tokens())
    monkeypatch.setenv("VIBE_HOME", str(vibe_home))
    assert await OidcCredentialStore().reload() == tokens()
    assert credentials.loaded_from_cli_tokens_file()
    assert credentials.cli_store_writable() is True


@pytest.fixture
def slot(monkeypatch):
    from cryptography.fernet import Fernet
    original_write = OidcCredentialStore._write_encrypted

    class Slot:
        legacy = None
        key = None
        writes = 0
        deletes = 0
        read_error = None
        write_error = None
        delete_error = None

        @property
        def raw(self):
            path = credentials.credential_path()
            if path.exists():
                raw = Fernet(self.key.encode()).decrypt(path.read_bytes()).decode()
                return None if raw == '{"version":1,"signed_out":true}' else raw
            return self.legacy

        @raw.setter
        def raw(self, raw):
            path = credentials.credential_path()
            if path.exists():
                path.write_bytes(Fernet(self.key.encode()).encrypt((raw or '{"version":1,"signed_out":true}').encode()))
            else:
                self.legacy = raw

        def read(self, service, entry):
            assert service == "ai.mistral.vibe.oidc"
            if self.read_error:
                raise self.read_error
            return self.legacy if entry == credentials._KEYRING_ENTRY else self.key

        def key_write(self, service, entry, raw):
            assert entry == credentials._ENCRYPTION_KEY_ENTRY
            self.key = raw

        def write(self, raw):
            if self.write_error:
                raise self.write_error
            if self.delete_error and raw == b'{"version":1,"signed_out":true}':
                raise self.delete_error
            original_write(OidcCredentialStore(), raw)
            self.writes += 1

        def external(self, value):
            raw = value.model_dump_json() if value is not None else None
            path = credentials.credential_path()
            if path.exists():
                # Simulate a second participating library process, not Vibe.
                encrypted = Fernet(self.key.encode()).encrypt((raw or '{"version":1,"signed_out":true}').encode())
                path.write_bytes(encrypted)
            else:
                self.legacy = raw

    value = Slot()
    monkeypatch.setattr(keyring, "get_password", value.read)
    monkeypatch.setattr(keyring, "set_password", value.key_write)
    monkeypatch.setattr(keyring, "delete_password", lambda *args: pytest.fail("legacy slot mutated"))

    def write(self, raw):
        try:
            value.write(raw)
        except KeyringError:
            raise OidcStorageError("Could not save OIDC credentials to storage") from None
    monkeypatch.setattr(OidcCredentialStore, "_write_encrypted", write)
    return value


@pytest.mark.anyio
async def test_expected_absent_login_commits_only_missing_slot(slot):
    store = OidcCredentialStore()
    assert await store.reload() is None
    assert await store.save_if_current(tokens(), expected=ABSENT)
    newer = tokens(subject="newer-person")
    slot.external(newer)
    assert not await store.save_if_current(tokens(), expected=ABSENT)
    assert await store.reload() == newer
    assert slot.writes == 1


@pytest.mark.anyio
@pytest.mark.parametrize("field,value", [
    ("issuer", "https://changed.invalid"), ("client_id", "changed-client"),
    ("audience", "https://changed-audience.invalid"), ("subject", "changed-person"),
    ("access_token", "changed-access"), ("refresh_token", "changed-refresh"),
    ("id_token", "changed-id"), ("expires_at", 1700001000),
    ("nonce", "changed-nonce"), ("id_token_expires_at", 1700001000),
])
async def test_changed_revision_blocks_refresh_tenant_and_clear(slot, field, value):
    store = OidcCredentialStore()
    original = tokens()
    slot.external(original)
    assert await store.load() == original  # Seed a stale process cache.
    newer = OidcTokens.model_validate(original.model_dump() | {field: value})
    slot.external(newer)
    assert not await store.save_if_current(tokens(), expected=original)
    assert not store.save_tenant(original, tenant())
    assert not await store.clear_if_current(expected=original)
    assert await store.reload() == newer
    assert (slot.writes, slot.deletes) == (0, 0)


@pytest.mark.anyio
async def test_tenant_only_change_survives_refresh_commit(slot):
    original = tokens(tenant=tenant("old"))
    current = original.model_copy(update={"tenant": tenant("concurrent")})
    slot.external(current)
    store = OidcCredentialStore()
    replacement = OidcTokens.model_validate(
        original.model_dump() | {"access_token": "replacement-access", "refresh_token": "replacement-refresh",
                                 "id_token": "replacement-id", "expires_at": 1700002000, "tenant": tenant("candidate")}
    )
    assert await store.save_if_current(replacement, expected=original)
    assert await store.reload() == replacement.model_copy(update={"tenant": current.tenant})
    assert store.save_tenant(replacement, tenant("latest"))
    assert (await store.reload()).tenant == tenant("latest")


@pytest.mark.anyio
async def test_changed_identity_does_not_inherit_prior_tenant(slot):
    original = tokens(tenant=tenant())
    slot.external(original)
    replacement = tokens(subject="new-person")
    store = OidcCredentialStore()
    assert await store.save_if_current(replacement, expected=original)
    assert (await store.reload()).tenant is None


@pytest.mark.anyio
async def test_removed_slot_does_not_resurrect_stale_refresh_or_tenant(slot):
    store = OidcCredentialStore()
    original = tokens()
    assert not await store.save_if_current(original, expected=original)
    assert not store.save_tenant(original, tenant())
    assert not await store.clear_if_current(expected=original)
    assert slot.raw is None and slot.writes == 0


@pytest.mark.anyio
async def test_conditional_clear_and_compatibility_wrappers(slot):
    store = OidcCredentialStore()
    assert await store.clear_if_current(expected=ABSENT)
    assert await store.save(tokens(), expected=ABSENT)
    assert not await store.clear(expected=ABSENT)
    assert await store.clear(expected=tokens())
    assert await store.save(tokens())
    assert await store.clear()
    assert slot.raw is None


@pytest.mark.anyio
async def test_none_is_not_an_implicit_absent_snapshot(slot):
    store = OidcCredentialStore()
    with pytest.raises(TypeError, match="snapshot or ABSENT"):
        await store.save_if_current(tokens(), expected=None)
    assert slot.writes == 0


@pytest.mark.anyio
@pytest.mark.parametrize("method", ["save", "clear"])
async def test_legacy_wrappers_detect_update_after_captured_snapshot(slot, monkeypatch, method):
    store = OidcCredentialStore()
    original, newer = tokens(), tokens(subject="newer-person")
    slot.external(original)
    reload_original = store.reload

    async def reload_then_external_update():
        snapshot = await reload_original()
        slot.external(newer)
        return snapshot

    monkeypatch.setattr(store, "reload", reload_then_external_update)
    result = await store.save(tokens()) if method == "save" else await store.clear()
    assert not result
    assert await reload_original() == newer
    assert (slot.writes, slot.deletes) == (0, 0)


@pytest.mark.anyio
async def test_disabled_storage_never_claims_successful_mutation(slot, monkeypatch):
    monkeypatch.setenv("VIBE_TEST_DISABLE_KEYRING", "1")
    store = OidcCredentialStore()
    for operation in [lambda: store.save_if_current(tokens(), expected=ABSENT),
                      lambda: store.clear_if_current(expected=ABSENT)]:
        with pytest.raises(OidcStorageError, match="disabled"):
            await operation()
    with pytest.raises(OidcStorageError, match="disabled"):
        store.save_tenant(tokens(), tenant())
    assert (slot.writes, slot.deletes) == (0, 0)


@pytest.mark.anyio
@pytest.mark.parametrize("unreadable", ["invalid-json synthetic-access", "{}", KeyringError("synthetic-access synthetic-refresh synthetic-id")])
async def test_unreadable_is_never_absent_or_mutated(slot, unreadable):
    if isinstance(unreadable, Exception):
        slot.read_error = unreadable
    else:
        slot.raw = unreadable
    store = OidcCredentialStore()
    operations = [store.reload, lambda: store.save_if_current(tokens(), expected=ABSENT),
                  lambda: store.clear_if_current(expected=ABSENT), lambda: store.save(tokens()), store.clear]
    for operation in operations:
        with pytest.raises(OidcStorageError) as error:
            await operation()
        assert "synthetic-access" not in str(error.value)
        assert error.value.__cause__ is None
    with pytest.raises(OidcStorageError):
        store.save_tenant(tokens(), tenant())
    assert (slot.writes, slot.deletes) == (0, 0)


@pytest.mark.anyio
async def test_storage_write_and_delete_failures_are_explicit_and_sanitized(slot):
    store = OidcCredentialStore()
    slot.write_error = KeyringError("synthetic-access synthetic-refresh synthetic-id")
    with pytest.raises(OidcStorageError) as error:
        await store.save_if_current(tokens(), expected=ABSENT)
    assert "synthetic-" not in str(error.value)
    slot.external(tokens())
    slot.delete_error = PasswordDeleteError("synthetic-access")
    with pytest.raises(OidcStorageError) as error:
        await store.clear_if_current(expected=tokens())
    assert "synthetic-access" not in str(error.value)
    assert await store.reload() == tokens()


@pytest.mark.anyio
async def test_tenant_write_failure_preserves_usable_request_values(slot):
    value, selected = tokens(), tenant()
    slot.external(value)
    slot.write_error = KeyringError("synthetic-access")
    store = OidcCredentialStore()
    with pytest.raises(OidcStorageError, match="Could not save"):
        store.save_tenant(value, selected)
    assert await store.reload() == value
    assert value.access_token.get_secret_value() == "synthetic-access"
    assert selected.workspace_id == "synthetic-workspace"


@pytest.mark.anyio
async def test_storage_roundtrip_and_displays_keep_existing_schema(slot):
    value = tokens(tenant=tenant())
    store = OidcCredentialStore()
    assert await store.save_if_current(value, expected=ABSENT)
    assert await store.reload() == value
    assert OidcTokens.model_validate_json(slot.raw) == value
    assert '"version":1' in slot.raw
    for secret in ("synthetic-access", "synthetic-refresh", "synthetic-id"):
        assert secret not in repr(value) and secret not in str(value)
        assert secret in slot.raw  # Secrets remain available only for storage serialization.


@pytest.mark.anyio
@pytest.mark.parametrize("complete", [False, True])
async def test_cancel_waits_for_mutating_worker_and_reports_commit_when_requested(slot, monkeypatch, owned_workers, complete):
    store = OidcCredentialStore()
    started, release = Event(), Event()
    owned_workers.own(release.set)
    original_write = slot.write

    def blocked_write(*args):
        started.set()
        assert release.wait(5), "test failed to release persistence worker"
        original_write(*args)

    monkeypatch.setattr(slot, "write", blocked_write)
    task = asyncio.create_task(store.save(tokens(), expected=ABSENT, complete_on_cancel=complete))
    try:
        async with asyncio.timeout(3):
            while not started.is_set():
                await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
        if complete:
            assert await task
        else:
            with pytest.raises(asyncio.CancelledError):
                await task
    assert await store.reload() == tokens()
