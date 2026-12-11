"""Export the headless Vibe CLI OIDC login for a read-only container mount.

On a headless host there is no OS keyring/Secret Service, so the Vibe CLI
stores its OIDC tokens in the keyring-less file store at
``$VIBE_HOME/oidc_tokens.json`` (default ``~/.vibe/oidc_tokens.json``) under
entry ``cli-oidc:v1:tokens``. This script copies that entry into a dedicated
PlaintextKeyring file under service ``ai.mistral.vibe.oidc``, which is the
legacy keyring slot the proxy's ``--auth-source oidc`` reader falls back to
when no encrypted ``credentials.v1.enc`` exists. The CLI-only ``session_id``
field is dropped because the library's ``OidcTokens`` model forbids extras.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import tempfile

from keyrings.alt.file import PlaintextKeyring

_KEYRING_SERVICE = "ai.mistral.vibe.oidc"
_KEYRING_ENTRY = "cli-oidc:v1:tokens"


def _cli_token_store() -> Path:
    vibe_home = os.environ.get("VIBE_HOME")
    root = Path(vibe_home).expanduser() if vibe_home else Path.home() / ".vibe"
    return root / "oidc_tokens.json"


def export(directory: Path) -> None:
    store_path = _cli_token_store()
    try:
        store = json.loads(store_path.read_text(encoding="utf-8"))
        raw = store["entries"][_KEYRING_ENTRY]
    except (OSError, KeyError, json.JSONDecodeError) as exc:
        raise RuntimeError(
            f"No headless Vibe OIDC login found at {store_path}; sign in through Vibe first."
        ) from exc
    tokens = json.loads(raw)
    tokens.pop("session_id", None)  # CLI-only field; the library model forbids extras.
    raw = json.dumps(tokens)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory.chmod(0o700)
    fd, temporary = tempfile.mkstemp(prefix=".keyring-", dir=directory)
    os.close(fd)
    try:
        backend = PlaintextKeyring()
        backend.file_path = temporary
        backend.set_password(_KEYRING_SERVICE, _KEYRING_ENTRY, raw)
        Path(temporary).chmod(0o600)
        os.replace(temporary, directory / "keyring_pass.cfg")
    finally:
        Path(temporary).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Private container keyring directory")
    args = parser.parse_args()
    export(args.directory.expanduser().resolve())
    print("Exported headless OIDC login. Repeat after signing in again; never commit this directory.")
