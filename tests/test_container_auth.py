"""The container export copies only the native credential and rotates atomically."""
import importlib.util
import json
from pathlib import Path
import sys

import pytest

pytest.importorskip("keyrings.alt.file")
spec = importlib.util.spec_from_file_location(
    "container_auth", Path(__file__).resolve().parents[1] / "scripts/export-container-auth.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def test_export_and_rotation(tmp_path, monkeypatch):
    directory = tmp_path / "private"
    monkeypatch.setattr(module, "_read_native_credential", lambda: "synthetic-one")
    module.export(directory)
    backend = module.PlaintextKeyring()
    backend.file_path = str(directory / "keyring_pass.cfg")
    assert backend.get_password("ai.mistral.vibe", "MISTRAL_API_KEY") == "synthetic-one"
    monkeypatch.setattr(module, "_read_native_credential", lambda: "synthetic-two")
    module.export(directory)
    assert backend.get_password("ai.mistral.vibe", "MISTRAL_API_KEY") == "synthetic-two"
    assert list(directory.iterdir()) == [directory / "keyring_pass.cfg"]
    if sys.platform != "win32":
        assert directory.stat().st_mode & 0o777 == 0o700
        assert Path(backend.file_path).stat().st_mode & 0o777 == 0o600


def test_missing_login_preserves_export(tmp_path, monkeypatch):
    target = tmp_path / "keyring_pass.cfg"
    target.write_text("existing snapshot")
    monkeypatch.setattr(module, "_read_native_credential", lambda: None)
    with pytest.raises(RuntimeError, match="No native Vibe login"):
        module.export(tmp_path)
    assert target.read_text() == "existing snapshot"


oidc_spec = importlib.util.spec_from_file_location(
    "container_oidc", Path(__file__).resolve().parents[1] / "scripts/export-container-oidc.py")
oidc_module = importlib.util.module_from_spec(oidc_spec)
oidc_spec.loader.exec_module(oidc_module)


def _write_oidc_cli_store(path, subject):
    entry = {"version": 1, "issuer": "https://synthetic.invalid", "client_id": "synthetic-client",
             "audience": "https://inference.invalid", "subject": subject,
             "access_token": "synthetic-access", "refresh_token": "synthetic-refresh",
             "id_token": "synthetic-id", "expires_at": 1700000900, "session_id": "synthetic-session"}
    path.write_text(json.dumps({"version": 1, "entries": {
        oidc_module._KEYRING_ENTRY: json.dumps(entry)}}), encoding="utf-8")


def test_oidc_export_drops_session_id_and_rotates(tmp_path, monkeypatch):
    directory = tmp_path / "private"
    store = tmp_path / "oidc_tokens.json"
    monkeypatch.setattr(oidc_module, "_cli_token_store", lambda: store)
    _write_oidc_cli_store(store, "synthetic-one")
    oidc_module.export(directory)
    backend = oidc_module.PlaintextKeyring()
    backend.file_path = str(directory / "keyring_pass.cfg")
    exported = json.loads(backend.get_password(oidc_module._KEYRING_SERVICE, oidc_module._KEYRING_ENTRY))
    assert exported["subject"] == "synthetic-one" and "session_id" not in exported
    _write_oidc_cli_store(store, "synthetic-two")
    oidc_module.export(directory)
    exported = json.loads(backend.get_password(oidc_module._KEYRING_SERVICE, oidc_module._KEYRING_ENTRY))
    assert exported["subject"] == "synthetic-two"
    assert list(directory.iterdir()) == [directory / "keyring_pass.cfg"]
    if sys.platform != "win32":
        assert directory.stat().st_mode & 0o777 == 0o700
        assert Path(backend.file_path).stat().st_mode & 0o777 == 0o600


def test_oidc_export_missing_login_preserves_export(tmp_path, monkeypatch):
    directory = tmp_path / "private"
    directory.mkdir()
    target = directory / "keyring_pass.cfg"
    target.write_text("existing snapshot")
    monkeypatch.setattr(oidc_module, "_cli_token_store", lambda: tmp_path / "absent.json")
    with pytest.raises(RuntimeError, match="No headless Vibe OIDC login found"):
        oidc_module.export(directory)
    assert target.read_text() == "existing snapshot"
