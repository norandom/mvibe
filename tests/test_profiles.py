"""Encrypted Vibe profile storage: validation, mutations and fail-closed reads."""
from __future__ import annotations

import json

import keyring
import pytest

from mvibe_auth import profiles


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
