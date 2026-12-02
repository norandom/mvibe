import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
