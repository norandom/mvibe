from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, contextmanager
import errno
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from enum import Enum
from threading import RLock
from typing import AsyncIterator, Iterator, Literal, cast

import keyring
from keyring.errors import KeyringError
from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel, ConfigDict, SecretStr, field_serializer
from mvibe_auth._coordination import MutationCoordinator
from mvibe_auth._oidc_config import OidcError

_KEYRING_SERVICE = "ai.mistral.vibe.oidc"
_KEYRING_ENTRY = "cli-oidc:v1:tokens"
_ENCRYPTION_KEY_ENTRY = "mvibe-auth:v1:fernet-key"
_DISABLE_KEYRING_ENV_VAR = "VIBE_TEST_DISABLE_KEYRING"
# Read-only view of the Vibe CLI's keyring-less token store (oidc_tokens.json).
# The CLI owns renewal and replaces the file atomically, so a container bind
# mount of its parent directory stays fresh without snapshot re-exports.
_CLI_TOKENS_FILE_ENV = "MVIBE_OIDC_TOKENS_FILE"
# The Vibe CLI's file-store document format and its cross-process refresh
# lock budget (both mirrored from the CLI so both processes interoperate).
_CLI_FILE_FORMAT_VERSION = 1
_CLI_REFRESH_LOCK_TIMEOUT_S = 30.0
# One credential slot is shared by service instances and worker event loops.
_slot_lock = RLock()
_UNLOADED = object()
# Process-wide copy of the slot, so hot paths do not read the keyring each time.
_cached: OidcTokens | None | object = _UNLOADED
# Which backend produced the cached copy: 'encrypted', 'cli-file' or 'keyring'.
# The backend decides where refreshed tokens persist: a load from the live CLI
# store commits back to that store (rotation like the CLI), never to a
# divergent encrypted copy that would strand the CLI's session.
_source: str | None = None
# The CLI store file the last 'cli-file' load actually read: the configured
# container mount, or the keyring-less CLI's default store discovered on a
# host without an OS keyring backend. Writes and refresh locks use this path.
_cli_store_path: Path | None = None


def _keyring_backend_available() -> bool:
    """Whether keyring resolves a usable OS backend (the CLI's own rule).

    The fail and null backends are not usable, and neither are the third-party
    ``keyrings.*`` file backends (keyrings.alt's PlaintextKeyring and friends):
    they persist to plain files rather than an OS credential store, and the CLI
    ignores them in favor of its keyring-less file store. Without a usable OS
    backend the Vibe CLI keeps its OIDC tokens in that file store instead, and
    this library mirrors that discovery so host-side consumers (the OpenCode
    helper) share the CLI's session without any environment configuration.
    """
    from keyring.backends.fail import Keyring as FailKeyring
    from keyring.backends.null import Keyring as NullKeyring
    try:
        backend = keyring.get_keyring()
    except Exception:
        return False
    if isinstance(backend, (FailKeyring, NullKeyring)):
        return False
    # keyrings.alt and similar packages resolve when no OS store exists; their
    # backends live outside the keyring package's own namespace and write plain
    # files, so they must not divert this library from the CLI's file store.
    return type(backend).__module__.partition(".")[0] != "keyrings"


def _configured_cli_store_file() -> Path | None:
    """The explicitly configured CLI token-store path (container mounts)."""
    value = os.environ.get(_CLI_TOKENS_FILE_ENV, "").strip()
    return Path(value) if value else None


def _default_cli_store_file() -> Path:
    """The CLI's keyring-less token store on this host (VIBE_HOME honored)."""
    home = os.environ.get("VIBE_HOME", "").strip()
    root = Path(home).expanduser() if home else Path.home() / ".vibe"
    return root / "oidc_tokens.json"


def _effective_cli_store_file() -> Path | None:
    """The CLI store this process uses: the configured mount, else the CLI's
    default keyring-less store when no OS keyring backend exists."""
    configured = _configured_cli_store_file()
    if configured is not None:
        return configured
    if not _keyring_backend_available():
        return _default_cli_store_file()
    return None


def _cli_lock_path(path: Path) -> Path:
    """The CLI's hidden sibling lock for store mutations."""
    return path.with_name(f".{path.name}.lock")


def _cli_refresh_lock_path(path: Path) -> Path:
    """The CLI's dedicated sibling lock held across a whole token refresh."""
    return path.with_name(f".{path.name}.refresh.lock")


def _lock_file_byte(file: object) -> None:
    """Blocking exclusive lock on one byte, exactly like the CLI's FileLock."""
    if os.name == "nt":
        import msvcrt
        try:
            if os.fstat(file.fileno()).st_size == 0:
                os.write(file.fileno(), b"\0")
        except PermissionError:
            pass
        os.lseek(file.fileno(), 0, os.SEEK_SET)
        msvcrt.locking(file.fileno(), msvcrt.LK_LOCK, 1)
        return
    import fcntl
    fcntl.flock(file.fileno(), fcntl.LOCK_EX)


def _try_lock_file_byte(file: object) -> bool:
    """One non-blocking exclusive lock attempt; False when a peer holds it."""
    if os.name == "nt":
        import msvcrt
        try:
            if os.fstat(file.fileno()).st_size == 0:
                os.write(file.fileno(), b"\0")
        except PermissionError:
            pass
        os.lseek(file.fileno(), 0, os.SEEK_SET)
        try:
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return False
        return True
    import fcntl
    try:
        fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


def _unlock_file_byte(file: object) -> None:
    if os.name == "nt":
        import msvcrt
        os.lseek(file.fileno(), 0, os.SEEK_SET)
        msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
        return
    import fcntl
    fcntl.flock(file.fileno(), fcntl.LOCK_UN)


@contextmanager
def _cli_store_lock(path: Path) -> Iterator[None]:
    """The CLI's store-mutation protocol: blocking flock on the sibling lock."""
    lock_file = _cli_lock_path(path).open("a+b")
    try:
        _lock_file_byte(lock_file)
        try:
            yield
        finally:
            _unlock_file_byte(lock_file)
    finally:
        lock_file.close()


def _cli_read_store_unlocked(path: Path) -> dict:
    """The CLI store document; an absent store reads as empty."""
    try:
        store = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(store, dict):
        raise ValueError("unexpected CLI token store document")
    return store


def _cli_read_store(path: Path) -> dict:
    """The CLI store document under the sibling flock, like the CLI's own get.

    Atomic os.replace writes guarantee an unlocked reader sees a complete
    file, so a read-only mount (EROFS/EACCES on the lock file) falls back to
    an unlocked read — the CLI's rule for read-only $VIBE_HOME mounts.
    """
    try:
        with _cli_store_lock(path):
            return _cli_read_store_unlocked(path)
    except OSError as error:
        if error.errno in (errno.EROFS, errno.EACCES):
            return _cli_read_store_unlocked(path)
        raise


def _atomic_write_private(path: Path, data: bytes) -> None:
    """Same-directory temp, fsync, chmod 0600, os.replace — the CLI's commit."""
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except OSError:
                pass


def _strip_cli_session_id(raw: str) -> str:
    """The entry JSON without the CLI-only ``session_id`` extra field."""
    tokens = json.loads(raw)
    if not isinstance(tokens, dict):
        raise ValueError("unexpected CLI token entry")
    tokens.pop("session_id", None)
    return json.dumps(tokens)


def _cli_tokens_file_entry(path: Path | None, *, required: bool) -> str | None:
    """One CLI file-store entry; None when there is nothing to read.

    ``MVIBE_OIDC_TOKENS_FILE`` names the Vibe CLI's keyring-less token store
    (``oidc_tokens.json``), typically a container mount of the host CLI's
    directory; without a usable OS keyring backend the CLI's default store is
    discovered the same way. The CLI-only ``session_id`` field is dropped
    because ``OidcTokens`` forbids extra fields; the write path carries it
    forward separately. A configured (``required``) store that cannot be read
    surfaces as a storage error, never as signed-out; the discovered default
    reads as signed-out when the CLI never signed in.
    """
    if path is None:
        return None
    if not required and not path.exists():
        # The CLI never created its keyring-less store on this host: signed
        # out, not a storage error (its directory may not even exist).
        return None
    entry = _cli_read_store(path).get("entries", {}).get(_KEYRING_ENTRY)
    if not isinstance(entry, str):
        if required:
            raise ValueError("unexpected CLI token store entry")
        return None
    return _strip_cli_session_id(entry)


def _cli_store_dir_writable(path: Path) -> bool:
    """Whether a rotation can be committed beside the store (create + rename).

    A directory write probe, not an append-open: opening an existing lock
    file for append succeeds even in a directory without write permission,
    while the rotation commit needs to create and rename in that directory.
    Read-only filesystems fail here with EROFS; 0o555 directories with EACCES.
    """
    descriptor, probe = tempfile.mkstemp(prefix=".mvibe-probe-", dir=path.parent)
    try:
        os.close(descriptor)
    finally:
        try:
            os.unlink(probe)
        except OSError:
            pass
    return True


def cli_store_writable() -> bool:
    """Whether this process can rotate the CLI token store it would use."""
    path = _effective_cli_store_file()
    if path is None:
        return False
    try:
        return _cli_store_dir_writable(path)
    except OSError:
        return False


@asynccontextmanager
async def cli_refresh_lock() -> AsyncIterator[None]:
    """The CLI's cross-process refresh lock, held across one refresh attempt.

    Mirrors the Vibe CLI: ``.<store>.refresh.lock`` beside ``oidc_tokens.json``
    (the configured mount, or the discovered keyring-less default), blocking
    with a 30 s budget, then proceeding unlocked (the caller's compare-and-swap
    persistence and peer-rotation reload still guard correctness). A store
    that cannot be opened for writing is a read-only mount: a rotation there
    could not persist the rotated refresh token and would strand the CLI's
    session, so fail before refreshing at all.
    """
    path = _cli_store_path if _cli_store_path is not None else _effective_cli_store_file()
    if path is None:
        yield
        return
    try:
        if not _cli_store_dir_writable(path):
            raise OSError("read-only store directory")
        lock_path = _cli_refresh_lock_path(path)
        handle = await asyncio.to_thread(lock_path.open, "a+b")
    except OSError:
        raise OidcError(
            "OIDC token store expired: the read-only Vibe CLI token store is "
            "only renewed by running Vibe on the host that owns it") from None
    locked = False
    deadline = time.monotonic() + _CLI_REFRESH_LOCK_TIMEOUT_S
    try:
        while not (locked := await asyncio.to_thread(_try_lock_file_byte, handle)):
            if time.monotonic() >= deadline:
                break  # Like the CLI: proceed unlocked; CAS still guards.
            await asyncio.sleep(0.1)
        yield
    finally:
        try:
            if locked:
                await asyncio.to_thread(_unlock_file_byte, handle)
        finally:
            await asyncio.to_thread(handle.close)


def credential_path() -> Path:
    """Per-user library data, independent of project, CLI and OpenCode profiles."""
    if sys.platform == "win32":
        root = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support"
    else:
        root = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return root / "mvibe-auth" / "credentials.v1.enc"


class OidcTenant(BaseModel):
    """The organization and workspace the signed-in identity acts in.

    Not secret. ``selection`` is the workspace override it was discovered for
    (``""`` for the default), so a changed override discovers again.
    """

    model_config = ConfigDict(extra="forbid")

    selection: str
    organization_id: str
    workspace_id: str


class OidcTokens(BaseModel):
    """Versioned OIDC credentials; JSON serialization exposes secrets for storage."""

    model_config = ConfigDict(extra="forbid")

    version: Literal[1] = 1
    issuer: str
    client_id: str
    audience: str
    subject: str
    access_token: SecretStr
    refresh_token: SecretStr | None
    id_token: SecretStr
    expires_at: float
    nonce: str | None = None
    id_token_expires_at: float | None = None
    tenant: OidcTenant | None = None

    @field_serializer("access_token", "refresh_token", "id_token", when_used="json")
    def _serialize_secret(self, value: SecretStr | None) -> str | None:
        return value.get_secret_value() if value is not None else None

    def same_identity(self, other: OidcTokens) -> bool:
        return (self.issuer, self.client_id, self.audience, self.subject) == (
            other.issuer,
            other.client_id,
            other.audience,
            other.subject,
        )


class OidcStorageError(Exception):
    """OIDC persistence failed without exposing backend details or stored secrets."""


class _SnapshotMarker(Enum):
    ABSENT = "absent"
    CAPTURE_CURRENT = "capture_current"


# Only a successful authoritative read returning None can produce this snapshot.
ABSENT = _SnapshotMarker.ABSENT


class OidcCredentialStore:
    """Conditionally mutate the shared encrypted store under native coordination.

    Legacy Vibe credentials are imported only while the new store is absent.
    Installed Vibe does not participate in subsequent library writes.
    """

    def __init__(self, *, coordinator: MutationCoordinator | None = None) -> None:
        self.coordinator = coordinator if coordinator is not None else MutationCoordinator()

    async def load(self) -> OidcTokens | None:
        return await self._wait_for_worker(asyncio.create_task(self.coordinator.worker(self._load)))

    async def reload(self) -> OidcTokens | None:
        """Read authoritative storage before a refresh another process may have done."""
        return await self._wait_for_worker(asyncio.create_task(self.coordinator.worker(self._reload)))

    async def save(
        self, tokens: OidcTokens, *, complete_on_cancel: bool = False,
        expected: OidcTokens | _SnapshotMarker = _SnapshotMarker.CAPTURE_CURRENT,
    ) -> bool:
        """Save against a snapshot; legacy callers capture one at invocation.

        Long-running operations must supply their own pre-operation snapshot.
        False means storage changed; callers must not report a persisted login.
        """
        tokens = tokens.model_copy(deep=True)
        async with self.coordinator.hold_async():
            expected = await self._capture_expected(expected)
            return await self._wait_for_worker(
                asyncio.create_task(self.coordinator.worker(self._save_if_current, tokens, expected)),
                complete_on_cancel=complete_on_cancel,
            )

    async def save_if_current(
        self, tokens: OidcTokens, *, expected: OidcTokens | _SnapshotMarker
    ) -> bool:
        return await self.save(tokens, expected=expected)

    async def clear(
        self, *, expected: OidcTokens | _SnapshotMarker = _SnapshotMarker.CAPTURE_CURRENT
    ) -> bool:
        async with self.coordinator.hold_async():
            expected = await self._capture_expected(expected)
            return await self._wait_for_worker(
                asyncio.create_task(self.coordinator.worker(self._clear_if_current, expected))
            )

    async def clear_if_current(self, *, expected: OidcTokens | _SnapshotMarker) -> bool:
        return await self.clear(expected=expected)

    async def _capture_expected(
        self, expected: OidcTokens | _SnapshotMarker
    ) -> OidcTokens | _SnapshotMarker:
        if expected is _SnapshotMarker.CAPTURE_CURRENT:
            current = await self.reload()
            return current.model_copy(deep=True) if current is not None else ABSENT
        if isinstance(expected, OidcTokens):
            return expected.model_copy(deep=True)
        if expected is ABSENT:
            return expected
        raise TypeError("Expected an OIDC credential snapshot or ABSENT")

    def save_tenant(self, tokens: OidcTokens, tenant: OidcTenant) -> bool:
        """Record ``tenant`` on the stored session, if it is still ``tokens``'s
        token revision: sign-out, sign-in and refresh are not overwritten.
        """
        with self.coordinator.hold(), _slot_lock:
            current = self._mutation_current()
            if current is None or not self._matches(current, tokens):
                return False
            self._save(current.model_copy(update={"tenant": tenant}))
            return True

    @staticmethod
    def _matches(current: OidcTokens | None, expected: OidcTokens | _SnapshotMarker) -> bool:
        if expected is ABSENT:
            return current is None
        return (
            current is not None
            and isinstance(expected, OidcTokens)
            and current.model_copy(update={"tenant": None})
            == expected.model_copy(update={"tenant": None})
        )

    def _save_if_current(self, tokens: OidcTokens, expected: OidcTokens | _SnapshotMarker) -> bool:
        with self.coordinator.hold(), _slot_lock:
            current = self._mutation_current()
            # The tenant is not token material: a tenant recorded during the
            # refresh is kept rather than failing it.
            if not self._matches(current, expected):
                return False
            if current is not None and current.same_identity(tokens):
                tokens = tokens.model_copy(update={"tenant": current.tenant})
            self._save(tokens)
            return True

    def _clear_if_current(self, expected: OidcTokens | _SnapshotMarker) -> bool:
        with self.coordinator.hold(), _slot_lock:
            current = self._mutation_current()
            if not self._matches(current, expected):
                return False
            self._clear()
            return True

    def _mutation_current(self) -> OidcTokens | None:
        if os.environ.get(_DISABLE_KEYRING_ENV_VAR) == "1":
            raise OidcStorageError("OIDC credential storage is disabled")
        return self._reload()

    async def _wait_for_worker[T](
        self, task: asyncio.Task[T], *, complete_on_cancel: bool = False
    ) -> T:
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            # Keep the caller's lock held until the worker can no longer mutate storage.
            while not task.done():
                try:
                    await asyncio.shield(task)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if complete_on_cancel and not task.cancelled():
                # Persistence is the commit point: report the finished write outcome.
                return task.result()
            if not task.cancelled():
                task.exception()
            raise

    def _load(self) -> OidcTokens | None:
        if os.environ.get(_DISABLE_KEYRING_ENV_VAR) == "1":
            return None
        with _slot_lock:
            if _cached is not _UNLOADED:
                return cast(OidcTokens | None, _cached)
            tokens = self._read()
            _set_cached(tokens)
            return tokens

    def _reload(self) -> OidcTokens | None:
        with _slot_lock:
            _set_cached(_UNLOADED)
            return self._load()

    def _read(self) -> OidcTokens | None:
        global _source, _cli_store_path
        try:
            try:
                encrypted = credential_path().read_bytes()
            except FileNotFoundError:
                # Backend selection mirrors the Vibe CLI: a configured CLI
                # store (container mount) first, then the legacy keyring slot
                # whenever an OS keyring backend exists, and otherwise the
                # CLI's own keyring-less default store. A CLI-file load is a
                # live shared session (rotated in place like the CLI); the
                # keyring slot stays the documented one-time legacy import.
                _cli_store_path = _configured_cli_store_file()
                configured = _cli_store_path
                raw = _cli_tokens_file_entry(configured, required=True)
                source = "cli-file" if raw is not None else None
                if raw is None and configured is None:
                    if _keyring_backend_available():
                        raw = keyring.get_password(_KEYRING_SERVICE, _KEYRING_ENTRY)
                        if raw is not None:
                            # A headless-capable Vibe CLI carries its session_id
                            # addition in this slot too; strip it exactly like a
                            # CLI file-store entry before the strict validation.
                            raw = _strip_cli_session_id(raw)
                        source = "keyring" if raw is not None else None
                    else:
                        _cli_store_path = _default_cli_store_file()
                        raw = _cli_tokens_file_entry(_cli_store_path, required=False)
                        source = "cli-file" if raw is not None else None
                _source = source
                return OidcTokens.model_validate_json(raw) if raw is not None else None
            key = keyring.get_password(_KEYRING_SERVICE, _ENCRYPTION_KEY_ENTRY)
            if key is None:
                raise ValueError("missing encryption key")
            raw = Fernet(key.encode("ascii")).decrypt(encrypted)
            _source = 'encrypted'
            if raw == b'{"version":1,"signed_out":true}':
                return None
            return OidcTokens.model_validate_json(raw)
        except (OSError, KeyringError, ImportError, ValueError, InvalidToken):
            # Never fall back to legacy credentials for an existing unreadable file.
            raise OidcStorageError("Could not read OIDC credentials from storage") from None

    def _write_encrypted(self, raw: bytes) -> None:
        # Called only under coordinator -> slot lock. Key creation and first file
        # commit therefore share the same cross-process serialization as updates.
        temporary = None
        try:
            path = credential_path()
            key = keyring.get_password(_KEYRING_SERVICE, _ENCRYPTION_KEY_ENTRY)
            if key is None:
                # An existing file must never be overwritten using a replacement key.
                if path.exists():
                    raise ValueError("missing encryption key")
                key = Fernet.generate_key().decode("ascii")
                keyring.set_password(_KEYRING_SERVICE, _ENCRYPTION_KEY_ENTRY, key)
            encrypted = Fernet(key.encode("ascii")).encrypt(raw)
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            descriptor, temporary = tempfile.mkstemp(prefix=".credentials-", suffix=".tmp", dir=path.parent)
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(encrypted)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
            temporary = None
        except (OSError, KeyringError, ImportError, ValueError):
            raise OidcStorageError("Could not save OIDC credentials to storage") from None
        finally:
            if temporary is not None:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass

    def _save(self, tokens: OidcTokens) -> None:
        global _cli_store_path
        if os.environ.get(_DISABLE_KEYRING_ENV_VAR) == "1":
            raise OidcStorageError("OIDC credential storage is disabled")
        _set_cached(_UNLOADED)
        if _source == "cli-file" and _cli_store_path is not None:
            self._write_cli_tokens_file(_cli_store_path, tokens)
        else:
            self._write_encrypted(tokens.model_dump_json().encode("utf-8"))
        _set_cached(tokens)

    def _write_cli_tokens_file(self, path: Path, tokens: OidcTokens) -> None:
        """Commit ``tokens`` into the CLI's store, mirroring the CLI's own set.

        Rotation "like the Vibe CLI does it": under the sibling flock, re-read
        the document, carry the CLI-only ``session_id`` forward (it is unique
        per sign-in and survives refreshes), preserve any other entries and
        the document version, then atomically replace the file (0600). The
        caller owns the compare-and-swap against its pre-refresh snapshot.
        """
        try:
            with _cli_store_lock(path):
                store = _cli_read_store_unlocked(path)
                entries = store.get("entries")
                if not isinstance(entries, dict):
                    entries = {}
                    store["entries"] = entries
                if store.get("version") is None:
                    store["version"] = _CLI_FILE_FORMAT_VERSION
                entry = json.loads(tokens.model_dump_json())
                previous = entries.get(_KEYRING_ENTRY)
                if isinstance(previous, str):
                    try:
                        carried = json.loads(previous)
                    except json.JSONDecodeError:
                        carried = None
                    if isinstance(carried, dict) and isinstance(carried.get("session_id"), str):
                        entry["session_id"] = carried["session_id"]
                entries[_KEYRING_ENTRY] = json.dumps(entry)
                _atomic_write_private(path, json.dumps(store, sort_keys=True).encode("utf-8"))
        except (OSError, ValueError):
            raise OidcStorageError("Could not save OIDC credentials to storage") from None
        _set_cached(tokens)

    def _clear(self) -> None:
        if os.environ.get(_DISABLE_KEYRING_ENV_VAR) == "1":
            raise OidcStorageError("OIDC credential storage is disabled")
        _set_cached(_UNLOADED)
        # Keep an authenticated tombstone: deleting the file would resurrect Vibe.
        self._write_encrypted(b'{"version":1,"signed_out":true}')
        _set_cached(None)



def _set_cached(value: OidcTokens | None | object) -> None:
    global _cached
    _cached = value


def clear_oidc_token_cache() -> None:
    """Forget the in-memory copy; the next read goes to authoritative storage."""
    global _cli_store_path
    with _slot_lock:
        _set_cached(_UNLOADED)
        _cli_store_path = None


def loaded_from_cli_tokens_file() -> bool:
    """Whether the last authoritative read came from the live CLI token file.

    ``True`` means the credential belongs to a Vibe CLI that keeps renewing it:
    a reader (typically a container with the store mounted read-only) must use
    it as-is and never refresh it, because it cannot persist the rotated
    refresh token and would strand the CLI's own session. The answer refers to
    the most recent ``load``/``reload``/mutation read in this process."""
    with _slot_lock:
        return _source == 'cli-file'


__all__ = [
    "ABSENT",
    "OidcCredentialStore",
    "OidcStorageError",
    "OidcTenant",
    "OidcTokens",
    "clear_oidc_token_cache",
    "loaded_from_cli_tokens_file",
]
