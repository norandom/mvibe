import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { profileStatePath, readProfileState } from "../src/profile.js";

test("profile state path matches the Python data directory on every platform", () => {
  expect(profileStatePath({ platform: "win32", env: { LOCALAPPDATA: "C:/Data" }, home: "C:/Users/u" }))
    .toBe(join("C:/Data", "mvibe-auth", "profiles.v1.json"));
  expect(profileStatePath({ platform: "win32", env: {}, home: "C:/Users/u" }))
    .toBe(join("C:/Users/u", "AppData", "Local", "mvibe-auth", "profiles.v1.json"));
  expect(profileStatePath({ platform: "darwin", env: {}, home: "/Users/u" }))
    .toBe(join("/Users/u", "Library", "Application Support", "mvibe-auth", "profiles.v1.json"));
  expect(profileStatePath({ platform: "linux", env: { XDG_DATA_HOME: "/data" }, home: "/home/u" }))
    .toBe(join("/data", "mvibe-auth", "profiles.v1.json"));
});

test("missing metadata is native mode", () => {
  expect(readProfileState(join(tmpdir(), "definitely-missing-profiles.json"))).toEqual({ kind: "native" });
});

test("test_active_profile_read_preserves_cyrillic_name", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-profile-"));
  try {
    const path = join(root, "profiles.v1.json");
    writeFileSync(path, JSON.stringify({
      version: 1, active: "work",
      profiles: { work: { name: "Рабочий Vibe", revision: "rev-1", saved_at: "2026-12-02T00:00:00Z" } },
    }));
    expect(readProfileState(path)).toEqual({
      kind: "profile",
      claim: { active: "work", name: "Рабочий Vibe", revision: "rev-1" },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("invalid metadata is not treated as native", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-profile-"));
  try {
    const path = join(root, "profiles.v1.json");
    for (const value of [
      {},
      { version: 2, active: null, profiles: {} },
      { version: 1, active: "work", profiles: {} },
      { version: 1, active: "work", profiles: { work: { name: "bad\nname", revision: "r" } } },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      expect(readProfileState(path)).toEqual({ kind: "invalid" });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
