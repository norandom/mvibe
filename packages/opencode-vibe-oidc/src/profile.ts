import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BridgeError } from "./bridge.js";

/** Non-secret profile metadata. The active profile's ID, display name and
 * revision change token; each is `""` only in the native sentinel exposed by
 * the bridge, never in a claim produced by a profile read. */
export type ProfileClaim = { active: string; name: string; revision: string };

/** A profile read result. A missing file or `active: null` means native mode;
 * a present but unparseable or invalid file is an error, never native. */
export type ProfileRead =
  | { kind: "profile"; claim: ProfileClaim }
  | { kind: "native" }
  | { kind: "invalid" };

/** The native sentinel used when no profile is active. */
export const NATIVE_CLAIM: ProfileClaim = { active: "", name: "", revision: "" };

// Mirrors mvibe_auth.profiles: lowercase ASCII IDs, `native` reserved, at most
// 32 characters. Display names are 1-64 code points with no control characters.
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_ID = "native";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function validDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  if (name.length === 0 || [...name].length > 64) return undefined;
  if (/[\p{Cc}]/u.test(name)) return undefined;
  return name;
}

/** Resolve the profile metadata file for a platform, matching the Python
 * data-directory rules. Each input may be overridden for offline tests. */
export function profileStatePath(input?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): string {
  const platform = input?.platform ?? process.platform;
  const env = input?.env ?? process.env;
  const home = input?.home ?? homedir();
  let directory: string;
  if (platform === "win32") {
    directory = env.LOCALAPPDATA || join(home, "AppData", "Local");
  } else if (platform === "darwin") {
    directory = join(home, "Library", "Application Support");
  } else {
    directory = env.XDG_DATA_HOME || join(home, ".local", "share");
  }
  return join(directory, "mvibe-auth", "profiles.v1.json");
}

/** Read and validate `profiles.v1.json`; never reads credential files. */
export function readProfileState(path: string = profileStatePath()): ProfileRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    return isMissing(error) ? { kind: "native" } : { kind: "invalid" };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { kind: "invalid" };
  }
  if (!isRecord(data) || data.version !== 1) return { kind: "invalid" };
  const active = data.active;
  if (active !== null && typeof active !== "string") return { kind: "invalid" };
  const profiles = data.profiles;
  if (!isRecord(profiles)) return { kind: "invalid" };
  const records = new Map<string, { name: string; revision: string }>();
  for (const [id, entry] of Object.entries(profiles)) {
    if (id === RESERVED_ID || !PROFILE_ID_RE.test(id) || !isRecord(entry)) return { kind: "invalid" };
    const name = validDisplayName(entry.name);
    const revision = entry.revision;
    const savedAt = entry.saved_at;
    if (name === undefined || typeof revision !== "string" || revision.length === 0 || typeof savedAt !== "string") return { kind: "invalid" };
    records.set(id, { name, revision });
  }
  if (active === null) return { kind: "native" };
  const record = records.get(active);
  if (record === undefined) return { kind: "invalid" };
  return { kind: "profile", claim: { active, name: record.name, revision: record.revision } };
}

/** Timing seam mirroring `CatalogTimer` so tests use fake timers. */
export type ProfileTimer = {
  set(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clear(handle: ReturnType<typeof setTimeout>): void;
};

/** Wiring for the poller: the local metadata file, the helper `profile.status`
 * claim it must agree with, and the catalog operations used on transitions. */
export type ProfileControllerInput = {
  read?: () => ProfileRead;
  connected: () => Promise<boolean>;
  status: () => Promise<ProfileClaim>;
  reload: () => Promise<void>;
  invalidateCatalog: () => Promise<void>;
  refreshCatalog: () => Promise<void>;
  providerName?: string;
  initial?: ProfileRead;
  report?: (message: string) => void;
  timer?: ProfileTimer;
  intervalMs?: number;
};

/** The provider display name used when no profile is active. */
const DEFAULT_NAME = "Mistral-Vibe";
/** Fixed diagnostics; never include profile display names or credentials. */
const INVALID_GUARD = "Vibe profile metadata is invalid; reinstall or reset profiles and restart OpenCode.";
const DISAGREE_GUARD = "Vibe profile metadata disagrees with the active helper; reconnect or restart OpenCode.";
const UNSUPPORTED_GUARD = "Vibe profiles require matching mvibe-auth 3.3 or newer; reinstall and restart OpenCode.";

function isUnknownMethod(error: unknown): boolean {
  return error instanceof BridgeError && error.code === "unknown_method";
}

/** Reconcile the local metadata file with the helper's live `profile.status`
 * claim every `intervalMs`, switching the catalog on account changes. The local
 * file and the helper must agree on the active profile; any disagreement is a
 * fail-closed guard, never a silent fallback to native. */
export function createProfileController(input: ProfileControllerInput) {
  const read = input.read ?? (() => readProfileState());
  const report = input.report ?? (() => {});
  const io: ProfileTimer = input.timer ?? {
    set: (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => clearTimeout(handle),
  };
  const intervalMs = input.intervalMs ?? 1000;

  let currentName: string;
  let currentProfileId: string;
  let currentRevision: string;
  let lastHelper: ProfileClaim | undefined;
  if (input.initial?.kind === "profile") {
    currentName = input.initial.claim.name;
    currentProfileId = input.initial.claim.active;
    currentRevision = input.initial.claim.revision;
    lastHelper = input.initial.claim;
  } else {
    currentName = DEFAULT_NAME;
    currentProfileId = "";
    currentRevision = "";
    lastHelper = input.initial?.kind === "native" ? NATIVE_CLAIM : undefined;
  }

  let guardMessage: string | undefined;
  let unsupported = false;
  let reportedUnsupported = false;
  let reportedError = false;

  // A guard transition repairs the published catalog exactly once: setting it
  // drops the (now suspect) catalog, clearing it re-discovers after recovery.
  const setGuard = async (message: string): Promise<void> => {
    if (guardMessage === undefined) await input.invalidateCatalog();
    guardMessage = message;
  };
  const clearGuard = async (): Promise<void> => {
    if (guardMessage !== undefined) await input.refreshCatalog();
    guardMessage = undefined;
  };

  const adopt = (claim: ProfileClaim): void => {
    currentName = claim.active === "" ? DEFAULT_NAME : claim.name;
    currentProfileId = claim.active;
    currentRevision = claim.revision;
    lastHelper = claim;
  };

  // An account switch (including native ↔ profile) invalidates then refreshes,
  // which itself repairs a poisoned catalog, so it clears any guard directly.
  // A same-account rename only reloads the display name and has no catalog repair
  // of its own, so it routes through clearGuard() to refresh if a guard was set.
  const applySwitch = async (claim: ProfileClaim): Promise<void> => {
    adopt(claim);
    guardMessage = undefined;
    await input.invalidateCatalog();
    await input.refreshCatalog();
  };
  const applyRename = async (claim: ProfileClaim): Promise<void> => {
    adopt(claim);
    await clearGuard();
    await input.reload();
  };

  async function verify(): Promise<void> {
    if (input.initial === undefined) return;
    if (input.initial.kind === "invalid") {
      await setGuard(INVALID_GUARD);
      return;
    }
    if (input.initial.kind !== "profile") return;
    let helper: ProfileClaim;
    try {
      helper = await input.status();
    } catch (error) {
      if (isUnknownMethod(error)) throw new BridgeError("setup", UNSUPPORTED_GUARD);
      // Protocol/version problems must stop setup; a transient helper failure
      // only gets a diagnostic so registration can complete and requests can
      // report the real authentication failure.
      if (error instanceof BridgeError && !["transient", "exit", "timeout", "closed", "busy", "transport"].includes(error.code)) throw error;
      report("Vibe profile status is unavailable during setup; registration continues.");
      return;
    }
    if (helper.active !== currentProfileId || helper.revision !== currentRevision) {
      await setGuard(DISAGREE_GUARD);
      return;
    }
    adopt(helper);
  }

  async function tick(): Promise<void> {
    const local = read();
    if (local.kind === "invalid") {
      await setGuard(INVALID_GUARD);
      return;
    }
    if (!(await input.connected())) {
      // Offline: defer reconciliation; the next tick re-reads the file and
      // reconciles once the connection returns.
      return;
    }
    const localClaim: ProfileClaim = local.kind === "profile" ? local.claim : NATIVE_CLAIM;
    // Native polling stays cheap once the helper and file agree on native, but a
    // guard raised earlier (e.g. a transiently invalid file) must still clear
    // and refresh here; no helper round-trip is needed to do so.
    if (local.kind === "native" && lastHelper !== undefined && lastHelper.active === "") {
      await clearGuard();
      return;
    }
    if (unsupported && local.kind === "native") {
      await clearGuard();
      return;
    }
    let helper: ProfileClaim;
    try {
      helper = await input.status();
    } catch (error) {
      if (isUnknownMethod(error)) {
        unsupported = true;
        if (local.kind === "profile") {
          await setGuard(UNSUPPORTED_GUARD);
        } else if (!reportedUnsupported) {
          reportedUnsupported = true;
          report(UNSUPPORTED_GUARD);
        }
        return;
      }
      if (!reportedError) {
        reportedError = true;
        report("Vibe profile status unavailable; retrying.");
      }
      return;
    }
    // The local file and the helper must agree on both the active profile and
    // its revision; a divergence in either is a fatal guard, never a switch.
    if (localClaim.active !== helper.active || localClaim.revision !== helper.revision) {
      await setGuard(DISAGREE_GUARD);
      return;
    }
    if (lastHelper === undefined || lastHelper.active !== helper.active || lastHelper.revision !== helper.revision) {
      await applySwitch(helper);
      return;
    }
    if (lastHelper.name !== helper.name) {
      await applyRename(helper);
      return;
    }
    await clearGuard();
  }

  let running = false;
  let timerHandle: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<void> | undefined;

  function schedule(): void {
    timerHandle = io.set(() => {
      inflight = tick().finally(() => { if (running) schedule(); });
    }, intervalMs);
  }

  function start(): void {
    if (running) return;
    running = true;
    schedule();
  }

  async function stop(): Promise<void> {
    running = false;
    if (timerHandle !== undefined) {
      io.clear(timerHandle);
      timerHandle = undefined;
    }
    if (inflight !== undefined) await inflight;
  }

  return {
    name: (): string => input.providerName ?? currentName,
    guard: (): string | undefined => guardMessage,
    hint: (): string | undefined => currentProfileId === "" ? undefined : `Active Vibe profile "${currentProfileId}"; update it with "profile save ${currentProfileId} --replace".`,
    verify,
    start,
    stop,
    tick,
  };
}
