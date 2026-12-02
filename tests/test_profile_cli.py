"""User-facing profile CLI: routing, validation, and credential-free output."""
from __future__ import annotations

from mvibe_auth import __main__, profiles, profile_cli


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


def test_bare_use_requires_a_target(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    assert profile_cli.main(["use", "work"]) == 0
    assert profile_cli.main(["use"]) == 2
    assert profiles.read_state().active == "work"


def test_use_refuses_a_profile_without_a_saved_credential(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    profiles.credentials_path().unlink()
    assert profile_cli.main(["use", "work"]) == 1
    assert profiles.read_state().active is None


def test_errors_are_actionable_and_list_available_ids(keyring_values, monkeypatch, capsys):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    capsys.readouterr()
    assert profile_cli.main(["use", "personal"]) == 2
    error = capsys.readouterr().err
    assert "personal" in error and "work" in error and "secret" not in error
    assert profile_cli.main(["save", "work"]) == 2
    assert "--replace" in capsys.readouterr().err
    assert profile_cli.main(["use", "work"]) == 0
    capsys.readouterr()
    assert profile_cli.main(["remove", "work"]) == 2
    assert "--force" in capsys.readouterr().err


def test_validation_errors_are_not_reported_as_duplicates(keyring_values, monkeypatch, capsys):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    capsys.readouterr()
    assert profile_cli.main(["save", "Work"]) == 2
    error = capsys.readouterr().err
    assert "--replace" not in error and "invalid" in error
    assert profile_cli.main(["save", "work", "--name", "  "]) == 2
    assert "invalid" in capsys.readouterr().err
    assert profile_cli.main(["save", "work", "--name", "Work", "--replace"]) == 0


def test_rename_validation_error_is_not_reported_as_unknown(keyring_values, monkeypatch, capsys):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    capsys.readouterr()
    assert profile_cli.main(["rename", "work", "--name", "  "]) == 2
    error = capsys.readouterr().err
    assert "unknown" not in error and "invalid" in error
    assert profile_cli.main(["rename", "personal", "--name", "Personal"]) == 2
    assert "unknown profile 'personal'" in capsys.readouterr().err


def test_list_reports_saved_at(keyring_values, monkeypatch, capsys):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    record = profiles.save_profile("work")
    assert profile_cli.main(["list"]) == 0
    assert record.saved_at in capsys.readouterr().out


def test_remove_drops_credential_orphans(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    assert profile_cli.main(["save", "work"]) == 0
    assert profile_cli.main(["save", "personal"]) == 0
    # Simulate an interrupted save that left a credential without metadata.
    profiles.remove_profile("personal")
    entries = profiles._read_entries()
    entries["orphan"] = {"credential": "orphan-secret", "revision": "r", "saved_at": "2026-12-02T00:00:00Z"}
    profiles._write_entries(entries)
    profiles.remove_profile("work")
    assert set(profiles._read_entries()) == set()


def test_main_routes_profile_subcommand(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    monkeypatch.setattr("sys.argv", ["mvibe_auth", "profile", "save", "work", "--name", "Рабочий Vibe"])
    assert __main__.main() == 0
    assert "work" in profiles.read_state().profiles
