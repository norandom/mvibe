# Several Vibe accounts with instant switching

mvibe can keep more than one Vibe account. You save the current native Vibe
credential as a named **profile**, keep exactly one profile **active**, and
switch between them without a browser sign-in or an OpenCode restart. Profiles
are an existing-login feature: they work only with `authSource:
"existing-vibe"` and are ignored by the experimental OIDC route.

## Concepts

- **Native mode** is the default. No profile is active, and every request reads
  the live Vibe keyring entry (`ai.mistral.vibe` / `MISTRAL_API_KEY`) freshly,
  exactly as before this feature. Native Vibe owns sign-in and renewal.
- A **profile** is a saved copy (a *snapshot*) of the native credential taken at
  `profile save` time, stored under a short ASCII ID with a free-form display
  name. The display name may contain Cyrillic.
- The **active profile** is the one profile whose credential is used for new
  requests. `active` is either a profile ID or `null` (native mode).

There is no simultaneous multi-account mode. One provider ID (`vibe-oidc`) is
registered, and only its display name changes. Registering several providers at
once, or using several accounts in parallel, is explicitly out of scope; one
active profile at a time is the whole model.

## Save a profile

Sign in through normal Vibe first, so the native keyring holds a current
credential. Then run the profile commands with the same Python interpreter that
`helperCommand` is configured to use (the absolute interpreter of the uv-created
environment):

```text
<python> -m mvibe_auth profile save work --name "Рабочий Vibe"
<python> -m mvibe_auth profile save personal --name "Личный Vibe"
```

A profile ID is lowercase ASCII, at most 32 characters, matching
`^[a-z0-9][a-z0-9_-]{0,31}$`; `native` is reserved. The display name is any non-empty
UTF-8 string of at most 64 characters after trimming, with no control
characters. When `--name` is omitted on a new profile, the ID is used as the
display name.

`save` reads the current native keyring credential, validates it, and stores it.
It does **not** switch to the new profile. If the ID already exists, `save`
refuses unless you pass `--replace`. `--replace` without `--name` preserves the
existing display name, so re-saving after a credential change never discards a
Cyrillic name.

## Switch the active profile

```text
<python> -m mvibe_auth profile use work
<python> -m mvibe_auth profile use --native
```

`use <id>` requires the profile to exist and to have a saved credential.
`use --native` clears the active profile and resumes live keyring reads. The
switch applies to the **next** request: a running OpenCode provider notices the
change, updates its display name and refreshes the authenticated model catalog,
typically within one second while OpenCode is connected. No `opencode service
restart` and no browser sign-in is needed.

## List, rename and remove

```text
<python> -m mvibe_auth profile list
<python> -m mvibe_auth profile rename work --name "Новое имя"
<python> -m mvibe_auth profile remove work
```

`list` prints each ID with its display name and an active marker (`*`), plus a
`* native` row when no profile is active. It never prints credentials.
`rename` changes only the display name; a running provider picks up the new
name. `remove` deletes a profile, but refuses to remove the active profile
unless you pass `--force`; `--force` switches to native first.

Exit codes are `0` for success, `2` for a usage or validation error (invalid ID
or display name, unknown profile, existing ID without `--replace`), and `1` for
a storage, keyring or runtime error.

## Snapshots do not follow Vibe's renewal

A profile is a point-in-time copy of the credential that was in the native
keyring at `save` time. mvibe never refreshes it. When normal Vibe later
renews or replaces the native credential, saved profiles are unchanged; you must
re-save the affected profile after a Vibe credential change:

```text
<python> -m mvibe_auth profile save work --replace
```

## Provider display name

The provider still registers as `vibe-oidc`; only its display name changes.
The effective name is, in order:

1. The `providerName` plugin option, when set — a non-empty trimmed string of at
   most 64 code points with no control characters. It always wins.
2. The active profile's display name.
3. `Mistral-Vibe` when no profile is active and `providerName` is not set.

For example, add `"providerName": "My Vibe"` next to `authSource` in the plugin
entry to pin the name regardless of the active profile.

## Security

- `profiles.v1.enc` holds Fernet-encrypted credential snapshots. The encryption
  key is a short key kept in the OS keyring (service `ai.mistral.vibe.oidc`,
  entry `mvibe-auth:v1:fernet-key`); the key is created on first write.
- `profiles.v1.json` holds only IDs, display names, revisions and timestamps —
  no secrets.
- Files are written with a temp file and `os.replace` for atomic replacement,
  with file mode `0600` where the OS supports it, and mutations take a
  cross-process lock.
- Logs and CLI output never include credential values.
- `profile save` reads the native keyring but never writes it.
- The data directory is per-user and must never be committed to version control.
  It is not portable: copying the encrypted file without the OS-keyring key does
  not transfer credentials.

A missing key, corrupt store or unreadable active profile fails closed. mvibe
never falls back to the native credential while a profile is active; native
fallback happens only when no profile is active.

## Troubleshooting

- **The provider and the helper disagree, or the provider refuses requests.**
  The provider re-reads `profiles.v1.json` every second and compares it with the
  helper's `profile.status` claim. A data-directory mismatch (for example
  `XDG_DATA_HOME` differs between the shell you used and the app that launched
  the helper) makes the two sides disagree, and the provider fails closed rather
  than silently using another account. Run the profile commands with the same
  interpreter and environment the provider uses.
- **Invalid profile metadata.** A corrupt or unparseable `profiles.v1.json` is
  treated as an error, never as native mode. Repair or remove the file (and
  re-create profiles) from the correct data directory.
- **Old helper.** Profiles require matching `mvibe-auth` 3.3 or newer. A newer
  plugin with an older helper reports the version requirement at startup, or
  sets a fatal guard if a profile becomes active at runtime.
- **Active profile has no saved credential.** If the active profile's encrypted
  credential is missing, requests fail closed with a hint to sign in through
  Vibe and run `profile save <id> --replace`; there is no silent fallback to the
  native credential.
