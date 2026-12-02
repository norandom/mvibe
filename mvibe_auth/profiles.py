"""Encrypted Vibe account profiles: metadata, credential storage and validation.

Profiles are named snapshots of the native Vibe credential, one active at a
time. ``profiles.v1.json`` holds non-secret metadata; ``profiles.v1.enc`` holds
Fernet-encrypted credentials. The native Vibe keyring slot is never written.
"""
from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
from threading import RLock
from typing import Literal
import unicodedata

import keyring
from keyring.errors import KeyringError
from cryptography.fernet import Fernet, InvalidToken
from filelock import FileLock

from mvibe_auth._oidc_credentials import credential_path

_KEYRING_SERVICE = "ai.mistral.vibe.oidc"
_ENCRYPTION_KEY_ENTRY = "mvibe-auth:v1:fernet-key"

_PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
_RESERVED_ID = "native"
_MAX_CREDENTIAL_LENGTH = 16384


class ProfileError(Exception):
    """A profile store failure. ``code`` classifies it for callers; the message
    never carries credential material."""

    code: Literal["missing", "invalid", "transient"]

    def __init__(self, code: Literal["missing", "invalid", "transient"]) -> None:
        super().__init__(code)
        self.code = code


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


def profile_dir() -> Path:
    return credential_path().parent


def state_path() -> Path:
    return profile_dir() / "profiles.v1.json"


def credentials_path() -> Path:
    return profile_dir() / "profiles.v1.enc"


def lock_path() -> Path:
    return profile_dir() / "profiles.lock"


def validate_profile_id(value: str) -> str:
    if not isinstance(value, str) or value == _RESERVED_ID or not _PROFILE_ID_RE.fullmatch(value):
        raise ProfileError("invalid")
    return value


def validate_display_name(value: str) -> str:
    if not isinstance(value, str):
        raise ProfileError("invalid")
    name = value.strip()
    if not name or len(name) > 64:
        raise ProfileError("invalid")
    if any(_is_control(char) for char in name):
        raise ProfileError("invalid")
    return name


def _is_control(char: str) -> bool:
    return unicodedata.category(char) == "Cc"


def read_state() -> ProfileState:
    path = state_path()
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return ProfileState(active=None, profiles={})
    except OSError:
        # Unreadable metadata is an I/O failure, not a schema problem.
        raise ProfileError("transient") from None
    try:
        data = json.loads(raw)
    except (ValueError, json.JSONDecodeError):
        raise ProfileError("invalid") from None
    return _parse_state(data)


def _parse_state(data: object) -> ProfileState:
    if not isinstance(data, dict) or data.get("version") != 1:
        raise ProfileError("invalid")
    active = data.get("active")
    if active is not None and not isinstance(active, str):
        raise ProfileError("invalid")
    raw_profiles = data.get("profiles")
    if not isinstance(raw_profiles, dict):
        raise ProfileError("invalid")
    profiles: dict[str, ProfileRecord] = {}
    for pid, entry in raw_profiles.items():
        if not isinstance(pid, str):
            raise ProfileError("invalid")
        validate_profile_id(pid)
        if not isinstance(entry, dict):
            raise ProfileError("invalid")
        name = entry.get("name")
        revision = entry.get("revision")
        saved_at = entry.get("saved_at")
        if not isinstance(name, str) or not isinstance(revision, str) or not isinstance(saved_at, str):
            raise ProfileError("invalid")
        if not revision:
            raise ProfileError("invalid")
        profiles[pid] = ProfileRecord(
            id=pid, name=validate_display_name(name), revision=revision, saved_at=saved_at,
        )
    if active is not None and active not in profiles:
        raise ProfileError("invalid")
    return ProfileState(active=active, profiles=profiles)


def write_state(state: ProfileState) -> None:
    with _profile_lock():
        _write_metadata(state)


def capture_native_credential() -> str:
    # Imported lazily to avoid a cycle with existing_vibe at module import time.
    from mvibe_auth.existing_vibe import _read_native_credential
    try:
        credential = _read_native_credential()
    except Exception:
        raise ProfileError("transient") from None
    if credential is None:
        raise ProfileError("missing")
    return credential


def save_profile(profile_id: str, *, name: str | None = None, replace: bool = False) -> ProfileRecord:
    validate_profile_id(profile_id)
    display = validate_display_name(name) if name is not None else None
    with _profile_lock():
        state = read_state()
        entries = _read_entries()
        existing = state.profiles.get(profile_id)
        if existing is not None and not replace:
            raise ProfileError("invalid")
        if display is None:
            display = existing.name if existing is not None else profile_id
        credential = capture_native_credential()
        if (not isinstance(credential, str) or len(credential) > _MAX_CREDENTIAL_LENGTH
                or any(not 33 <= ord(char) <= 126 for char in credential)):
            raise ProfileError("invalid")
        revision = secrets.token_hex(16)
        saved_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        record = ProfileRecord(id=profile_id, name=display, revision=revision, saved_at=saved_at)
        profiles = {**state.profiles, profile_id: record}
        # Repair any credential orphaned by an interrupted mutation.
        entries = {pid: entry for pid, entry in entries.items() if pid in profiles}
        entries[profile_id] = {"credential": credential, "revision": revision, "saved_at": saved_at}
        _write_entries(entries)
        _write_metadata(ProfileState(active=state.active, profiles=profiles))
        return record


def use_profile(profile_id: str | None) -> None:
    if profile_id is not None:
        validate_profile_id(profile_id)
    with _profile_lock():
        state = read_state()
        if profile_id is not None:
            if profile_id not in state.profiles:
                raise ProfileError("invalid")
            # Switching to a profile without a saved snapshot would make every
            # request fail with `missing`; refuse the switch instead.
            if profile_id not in _read_entries():
                raise ProfileError("missing")
        _write_metadata(ProfileState(active=profile_id, profiles=state.profiles))


def rename_profile(profile_id: str, name: str) -> ProfileRecord:
    validate_profile_id(profile_id)
    display = validate_display_name(name)
    with _profile_lock():
        state = read_state()
        record = state.profiles.get(profile_id)
        if record is None:
            raise ProfileError("invalid")
        updated = ProfileRecord(id=profile_id, name=display, revision=record.revision, saved_at=record.saved_at)
        _write_metadata(ProfileState(active=state.active, profiles={**state.profiles, profile_id: updated}))
        return updated


def remove_profile(profile_id: str, *, force: bool = False) -> None:
    validate_profile_id(profile_id)
    with _profile_lock():
        state = read_state()
        if profile_id not in state.profiles:
            raise ProfileError("invalid")
        if state.active == profile_id and not force:
            raise ProfileError("invalid")
        # Metadata first, then the encrypted store; an active removal switches
        # to native before the credential snapshot is dropped.
        new_active = None if state.active == profile_id else state.active
        new_profiles = {pid: record for pid, record in state.profiles.items() if pid != profile_id}
        _write_metadata(ProfileState(active=new_active, profiles=new_profiles))
        # Rewriting from current metadata also drops credential orphans.
        _write_entries({pid: entry for pid, entry in _read_entries().items() if pid in new_profiles})


def active_credential() -> tuple[str | None, ProfileRecord | None]:
    state = read_state()
    if state.active is None:
        return (None, None)
    entries = _cached_entries()
    entry = entries.get(state.active)
    if entry is None:
        raise ProfileError("missing")
    return entry["credential"], state.profiles[state.active]


def profile_status() -> dict[str, str]:
    state = read_state()
    if state.active is None:
        return {"active": "", "name": "", "revision": ""}
    record = state.profiles[state.active]
    return {"active": record.id, "name": record.name, "revision": record.revision}


@contextmanager
def _profile_lock():
    lock_path().parent.mkdir(parents=True, exist_ok=True)
    try:
        with FileLock(lock_path()):
            yield
    except TimeoutError:
        raise ProfileError("transient") from None


def _get_key() -> str | None:
    try:
        return keyring.get_password(_KEYRING_SERVICE, _ENCRYPTION_KEY_ENTRY)
    except KeyringError:
        raise ProfileError("transient") from None


def _set_key(key: str) -> None:
    try:
        keyring.set_password(_KEYRING_SERVICE, _ENCRYPTION_KEY_ENTRY, key)
    except KeyringError:
        raise ProfileError("transient") from None


def _decrypt_entries(encrypted: bytes, key: str) -> dict[str, dict[str, str]]:
    try:
        raw = Fernet(key.encode("ascii")).decrypt(encrypted)
    except (ValueError, InvalidToken):
        raise ProfileError("transient") from None
    try:
        data = json.loads(raw)
    except (ValueError, json.JSONDecodeError):
        raise ProfileError("transient") from None
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("credentials"), dict):
        raise ProfileError("transient")
    return data["credentials"]


def _read_entries() -> dict[str, dict[str, str]]:
    path = credentials_path()
    try:
        encrypted = path.read_bytes()
    except FileNotFoundError:
        return {}
    except OSError:
        raise ProfileError("transient") from None
    key = _get_key()
    if key is None:
        raise ProfileError("transient")
    return _decrypt_entries(encrypted, key)


def _write_entries(entries: dict[str, dict[str, str]]) -> None:
    path = credentials_path()
    key = _get_key()
    if key is None:
        # Never overwrite an existing store with a fresh, incompatible key.
        if path.exists():
            raise ProfileError("transient")
        key = Fernet.generate_key().decode("ascii")
        _set_key(key)
    payload = json.dumps({"version": 1, "credentials": entries}, ensure_ascii=False).encode("utf-8")
    _atomic_write(path, Fernet(key.encode("ascii")).encrypt(payload))


def _write_metadata(state: ProfileState) -> None:
    payload = json.dumps({
        "version": 1,
        "active": state.active,
        "profiles": {
            pid: {"name": record.name, "revision": record.revision, "saved_at": record.saved_at}
            for pid, record in state.profiles.items()
        },
    }, ensure_ascii=False).encode("utf-8")
    _atomic_write(state_path(), payload)


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = None
    try:
        descriptor, temporary = tempfile.mkstemp(prefix=".profiles-", suffix=".tmp", dir=path.parent)
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.chmod(temporary, 0o600)
        except OSError:
            pass
        os.replace(temporary, path)
        temporary = None
    except OSError:
        raise ProfileError("transient") from None
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except OSError:
                pass


_cache_lock = RLock()
_entries_cache: tuple[tuple[int, int], dict[str, dict[str, str]]] | None = None


def _cached_entries() -> dict[str, dict[str, str]]:
    global _entries_cache
    path = credentials_path()
    try:
        stat = path.stat()
    except FileNotFoundError:
        return {}
    except OSError:
        raise ProfileError("transient") from None
    signature = (stat.st_mtime_ns, stat.st_size)
    with _cache_lock:
        cached = _entries_cache
        if cached is not None and cached[0] == signature:
            return cached[1]
    entries = _read_entries()
    with _cache_lock:
        _entries_cache = (signature, entries)
    return entries


def reset_profile_cache() -> None:
    global _entries_cache
    with _cache_lock:
        _entries_cache = None


__all__ = [
    "ProfileError",
    "ProfileRecord",
    "ProfileState",
    "profile_dir",
    "state_path",
    "credentials_path",
    "lock_path",
    "validate_profile_id",
    "validate_display_name",
    "read_state",
    "write_state",
    "capture_native_credential",
    "save_profile",
    "use_profile",
    "rename_profile",
    "remove_profile",
    "active_credential",
    "profile_status",
    "reset_profile_cache",
]
