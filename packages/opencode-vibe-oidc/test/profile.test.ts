import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { profileStatePath, readProfileState, createProfileController } from "../src/profile.js";
import type { ProfileRead, ProfileClaim, ProfileTimer } from "../src/profile.js";
import { BridgeError } from "../src/bridge.js";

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

function controllerFixture(options: {
  initial?: ProfileRead;
  providerName?: string;
  connected?: boolean;
  status?: () => Promise<ProfileClaim>;
  report?: (message: string) => void;
} = {}) {
  const calls: string[] = [];
  let read: ProfileRead = options.initial ?? { kind: "native" };
  let statusCalls = 0;
  const timers: Array<() => void> = [];
  const timer: ProfileTimer = {
    set: callback => { timers.push(callback); return timers.length as unknown as ReturnType<typeof setTimeout>; },
    clear: () => {},
  };
  const controller = createProfileController({
    read: () => read,
    connected: async () => options.connected ?? true,
    status: options.status ?? (async () => { statusCalls++; return { active: "work", name: "Рабочий Vibe", revision: "rev-1" }; }),
    reload: async () => { calls.push("reload"); },
    invalidateCatalog: async () => { calls.push("invalidate"); },
    refreshCatalog: async () => { calls.push("refresh"); },
    ...(options.providerName === undefined ? {} : { providerName: options.providerName }),
    initial: options.initial ?? { kind: "native" },
    timer,
    report: message => { if (options.report) options.report(message); },
  });
  return { controller, calls, setRead: (value: ProfileRead) => { read = value; }, statusCalls: () => statusCalls, fire: () => timers.shift()?.() };
}

test("initial profile and providerName override supply the display name", () => {
  const profile = controllerFixture({ initial: { kind: "profile", claim: { active: "work", name: "Рабочий Vibe", revision: "r" } } });
  expect(profile.controller.name()).toBe("Рабочий Vibe");
  const native = controllerFixture({ providerName: "My Vibe" });
  expect(native.controller.name()).toBe("My Vibe");
});

test("test_switch_clears_catalog_and_refreshes", async () => {
  const profile = controllerFixture({ initial: { kind: "native" } });
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "rev-1" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
});

test("name-only change reloads without clearing the catalog", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Old", revision: "r" } },
    status: async () => ({ active: "work", name: ++status === 1 ? "Old" : "New", revision: "r" }),
  });
  await profile.controller.verify();
  profile.setRead({ kind: "profile", claim: { active: "work", name: "New", revision: "r" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["reload"]);
  expect(profile.controller.name()).toBe("New");
});

test("test_revision_change_with_same_profile_clears_catalog", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "old" } },
    status: async () => ({ active: "work", name: "Work", revision: ++status === 1 ? "old" : "new" }),
  });
  await profile.controller.verify();
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "new" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
});

test("test_native_to_profile_and_back_switch", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "native" },
    status: async () => ++status === 1
      ? { active: "work", name: "Work", revision: "r" }
      : { active: "", name: "", revision: "" },
  });
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "r" } });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
  profile.calls.length = 0;
  profile.setRead({ kind: "native" });
  await profile.controller.tick();
  expect(profile.calls).toEqual(["invalidate", "refresh"]);
  expect(profile.controller.name()).toBe("Mistral-Vibe");
});

test("test_disagreement_guard_blocks_and_recovers_to_native", async () => {
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "r" } },
    status: async () => ({ active: "", name: "", revision: "" }),
  });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("disagree");
  profile.setRead({ kind: "native" });
  await profile.controller.tick();
  expect(profile.controller.guard()).toBeUndefined();
});

test("test_unknown_method_in_native_mode_keeps_polling_and_fails_on_profile", async () => {
  const profile = controllerFixture({
    initial: { kind: "native" },
    status: async () => { throw new BridgeError("unknown_method"); },
  });
  await profile.controller.tick();
  expect(profile.controller.guard()).toBeUndefined();
  profile.setRead({ kind: "profile", claim: { active: "work", name: "Work", revision: "r" } });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("matching mvibe-auth");
});

test("invalid metadata sets the guard", async () => {
  const profile = controllerFixture({ initial: { kind: "invalid" } });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("invalid");
});

test("test_profile_hint_names_active_profile", () => {
  const profile = controllerFixture({ initial: { kind: "profile", claim: { active: "work", name: "Рабочий Vibe", revision: "r" } } });
  expect(profile.controller.hint()).toContain("profile save work --replace");
});

test("stop clears the timer and waits for an in-flight tick", async () => {
  const profile = controllerFixture({ initial: { kind: "native" } });
  profile.controller.start();
  await profile.controller.stop();
  expect(profile.statusCalls()).toBe(0);
});

test("test_revision_disagreement_guard", async () => {
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "r" } },
    status: async () => ({ active: "work", name: "Work", revision: "other" }),
  });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("disagree");
});

test("test_invalid_non_active_profile_entry_is_invalid_metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-profile-"));
  try {
    const path = join(root, "profiles.v1.json");
    writeFileSync(path, JSON.stringify({
      version: 1, active: "work",
      profiles: {
        work: { name: "Work", revision: "r", saved_at: "2026-12-02T00:00:00Z" },
        other: { name: "bad\nname", revision: "r", saved_at: "2026-12-02T00:00:00Z" },
      },
    }));
    expect(readProfileState(path)).toEqual({ kind: "invalid" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("test_verify_reports_transient_helper_errors_instead_of_aborting_setup", async () => {
  const messages: string[] = [];
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "r" } },
    status: async () => { throw new BridgeError("transient"); },
    report: message => messages.push(message),
  });
  await expect(profile.controller.verify()).resolves.toBeUndefined();
  expect(messages.join(" ")).toContain("unavailable during setup");
  expect(profile.controller.guard()).toBeUndefined();
});

test("test_verify_still_fails_setup_on_unknown_method", async () => {
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Work", revision: "r" } },
    status: async () => { throw new BridgeError("unknown_method"); },
  });
  await expect(profile.controller.verify()).rejects.toThrow("matching mvibe-auth");
});

test("native recovery clears a guard set while the file was invalid", async () => {
  const profile = controllerFixture({ initial: { kind: "native" } });
  profile.setRead({ kind: "invalid" });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("invalid");
  profile.calls.length = 0;
  profile.setRead({ kind: "native" });
  await profile.controller.tick();
  expect(profile.controller.guard()).toBeUndefined();
  expect(profile.calls).toEqual(["refresh"]);
});

test("rename clears an existing guard and refreshes the catalog", async () => {
  let status = 0;
  const profile = controllerFixture({
    initial: { kind: "profile", claim: { active: "work", name: "Old", revision: "r" } },
    status: async () => (++status === 1
      ? { active: "", name: "", revision: "" }
      : { active: "work", name: "New", revision: "r" }),
  });
  await profile.controller.tick();
  expect(profile.controller.guard()).toContain("disagree");
  profile.calls.length = 0;
  await profile.controller.tick();
  expect(profile.controller.guard()).toBeUndefined();
  expect(profile.calls).toEqual(["refresh", "reload"]);
  expect(profile.controller.name()).toBe("New");
});
