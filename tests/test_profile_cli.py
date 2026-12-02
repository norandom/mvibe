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


def test_main_routes_profile_subcommand(keyring_values, monkeypatch):
    monkeypatch.setattr(profiles, "capture_native_credential", lambda: "secret")
    monkeypatch.setattr("sys.argv", ["mvibe_auth", "profile", "save", "work", "--name", "Рабочий Vibe"])
    assert __main__.main() == 0
    assert "work" in profiles.read_state().profiles
