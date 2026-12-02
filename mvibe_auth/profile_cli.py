"""User-facing Vibe profile CLI: argparse subcommands and credential-free output.

This module owns parsing and presentation only; ``mvibe_auth.profiles`` owns
storage. Profiles are printed by ID and display name only — never the
credential.
"""
from __future__ import annotations

import argparse
from collections.abc import Sequence
import sys

from mvibe_auth import profiles
from mvibe_auth.profiles import ProfileError


def _reconfigure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mvibe_auth profile",
        description="Manage encrypted Vibe account profiles.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    save = subparsers.add_parser("save", help="Snapshot the native credential as a profile.")
    save.add_argument("id", help="Profile ID (lowercase ASCII, 'native' reserved).")
    save.add_argument("--name", help="Display name (defaults to the ID).")
    save.add_argument("--replace", action="store_true", help="Overwrite an existing profile.")

    subparsers.add_parser("list", help="List profiles; '*' marks the active one.")

    use = subparsers.add_parser("use", help="Switch the active profile.")
    use_target = use.add_mutually_exclusive_group()
    use_target.add_argument("id", nargs="?", help="Profile ID to activate.")
    use_target.add_argument("--native", action="store_true", help="Use the native Vibe credential.")

    rename = subparsers.add_parser("rename", help="Change a profile's display name.")
    rename.add_argument("id", help="Profile ID.")
    rename.add_argument("--name", required=True, help="New display name.")

    remove = subparsers.add_parser("remove", help="Delete a profile.")
    remove.add_argument("id", help="Profile ID.")
    remove.add_argument("--force", action="store_true", help="Remove even the active profile.")

    return parser


def _exit_code(error: ProfileError) -> int:
    return 2 if error.code == "invalid" else 1


def _list() -> None:
    state = profiles.read_state()
    if state.active is None:
        print("* native")
    for pid in sorted(state.profiles):
        record = state.profiles[pid]
        marker = "*" if pid == state.active else " "
        print(f"{marker} {pid}  {record.name}")


def _dispatch(args: argparse.Namespace) -> int:
    command = args.command
    if command == "save":
        profiles.save_profile(args.id, name=args.name, replace=args.replace)
    elif command == "use":
        profiles.use_profile(None if args.native else args.id)
    elif command == "rename":
        profiles.rename_profile(args.id, args.name)
    elif command == "remove":
        profiles.remove_profile(args.id, force=args.force)
    elif command == "list":
        _list()
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    _reconfigure_stdio()
    parser = _build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if exc.code is not None else 0
    try:
        return _dispatch(args)
    except ProfileError as error:
        sys.stderr.write(f"profile: {error.code}\n")
        return _exit_code(error)


__all__ = ["main"]
