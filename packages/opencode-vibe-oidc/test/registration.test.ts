import { test, expect, spyOn } from "bun:test";
import { Plugin, Model, Provider } from "@opencode/plugin";
import plugin, { setupVibe } from "../src/index.js";
import type { RegistrationContext } from "../src/index.js";
import { BridgeError, StdioBridge } from "../src/bridge.js";
import { ControlledHTTP } from "./preload.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { profileStatePath } from "../src/profile.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

async function flushUntil(predicate: () => boolean, label: string, attempts = 1_000): Promise<void> {
  for (let i = 0; i < attempts && !predicate(); i++) await Promise.resolve();
  expect(predicate(), label).toBe(true);
}

async function waitFor<T>(promise: Promise<T>, label: string, attempts = 1_000): Promise<T> {
  let settled = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  void promise.then(
    value => { settled = true; outcome = { ok: true, value }; },
    error => { settled = true; outcome = { ok: false, error }; },
  );
  for (let i = 0; i < attempts && !settled; i++) await Promise.resolve();
  expect(settled, label).toBe(true);
  if (!outcome) throw new Error(label);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

test.each(["oidc", "existing-vibe"])("integration appears as Mistral-Vibe while retaining IDs and %s authentication", async authSource => {
  const f = fixture();
  Object.assign(f.ctx.options, { authSource });
  const cleanup = await setupVibe(f.ctx);
  try {
    expect([...f.integrations.values()]).toEqual([{ id: "vibe-oidc", name: "Mistral-Vibe" }]);
    expect(f.methods).toMatchObject([{ integrationID: "vibe-oidc", method: { id: "vibe-browser", type: "command", command: expect.arrayContaining([authSource === "existing-vibe" ? "login-vibe" : "login"]) } }]);
    expect(f.providers[0]).toMatchObject({ info: { id: "vibe-oidc" } });
  } finally { await cleanup(); }
});

test("direct provider appears as Mistral-Vibe while retaining the credential ID", async () => {
  const f = fixture();
  const cleanup = await setupVibe(f.ctx);
  try { expect(f.providers[0]).toMatchObject({ info: { id: "vibe-oidc", name: "Mistral-Vibe" } }); }
  finally { await cleanup(); }
});

function fixture(options: Plugin.Context["options"] = { audience: "https://inference.example.test", helperCommand: { executable: "uv", args: ["run", "--offline", "--no-sync", "--project", "C:/installed runtime", "-m", "mvibe_auth", "bridge"] } }, lazyProvider = false) {
  const providers: unknown[] = [], methods: unknown[] = [], disposed: string[] = [];
  const hostModels = new Map<string, Model.Info>();
  const hooks: Array<{ name: string; options: unknown; callback: unknown }> = [];
  let active: Awaited<ReturnType<RegistrationContext["integration"]["connection"]["active"]>>;
  let editorCallback: ((editor: ProviderEditor) => void) | undefined;
  let notify: (() => void) | undefined;
  const pending: string[] = [];
  const emit = (type: string) => { pending.push(type); notify?.(); };
  type ProviderEditor = Parameters<Parameters<RegistrationContext["provider"]["transform"]>[0]>[0];
  type IntegrationEditor = Parameters<Parameters<RegistrationContext["integration"]["transform"]>[0]>[0];
  const integrations = new Map<string, Parameters<Parameters<IntegrationEditor["update"]>[1]>[0]>();
  // Only methods touched by setup are supplied; their signatures come from SDK.
  const providerEditor: Pick<ProviderEditor, "add" | "get"> = {
    add: input => { providers.push(input); },
    get: id => id === "mistral" ? { provider: Provider.Info.empty(Provider.ID.make("mistral")), models: hostModels } : undefined,
  };
  const integrationEditor: Pick<IntegrationEditor, "method" | "update"> = {
    method: { update: input => { methods.push(input); if (!integrations.has(input.integrationID)) integrations.set(input.integrationID, { id: input.integrationID, name: input.integrationID }); }, list: () => [], remove: () => {} },
    update: (id, update) => { const integration = integrations.get(id); if (integration) update(integration); },
  };
  const ctx = {
    options,
    app: { version: "2.2.5" },
    session: { hook: async () => ({ dispose: async () => {} }) },
    event: { subscribe: async function* (options: { signal?: AbortSignal; types?: string[] }) { while (!options?.signal?.aborted) { if (!pending.length) await new Promise<void>(resolve => { notify = resolve; options?.signal?.addEventListener("abort", () => resolve(), { once: true }); }); if (options?.signal?.aborted) break; const type = pending.shift()!; if (!options.types || options.types.includes(type)) yield { type }; } } },
    aisdk: { hook: async (name: string, callback: unknown, options: unknown) => { hooks.push({ name, callback, options }); return { dispose: async () => { disposed.push("aisdk"); } }; } },
    provider: { reload: async () => { if (!lazyProvider) editorCallback?.(providerEditor as ProviderEditor); }, transform: async (edit: (editor: ProviderEditor) => void) => { editorCallback = edit; if (!lazyProvider) edit(providerEditor as ProviderEditor); return { dispose: async () => { disposed.push("provider"); } }; } },
    integration: { connection: { active: async () => active }, transform: async (edit: (editor: IntegrationEditor) => void) => { edit(integrationEditor as IntegrationEditor); return { dispose: async () => { disposed.push("integration"); } }; } },
  } as unknown as RegistrationContext;
  const connectAs = (id: string, event = "integration.updated") => { active = { type: "credential", id, label: "Vibe", method: "key" }; emit(event); };
  return { ctx, providers, methods, disposed, hooks, hostModels, integrations, readProvider: () => editorCallback?.(providerEditor as ProviderEditor), connect: (event = "integration.updated") => connectAs("connection-one", event), connectAs, disconnect: (event = "integration.updated") => { active = undefined; emit("credential.switched"); } };
}

/** Point every profile data-directory env var at a temp directory containing an
 * active "work" profile named Рабочий Vibe; returns a restore function. */
function tempProfileMetadata(): () => void {
  const root = mkdtempSync(join(tmpdir(), "vibe-profile-"));
  const saved: Record<string, string | undefined> = {};
  for (const key of ["LOCALAPPDATA", "HOME", "USERPROFILE", "XDG_DATA_HOME"]) saved[key] = process.env[key];
  process.env.LOCALAPPDATA = root;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.XDG_DATA_HOME = root;
  // Resolve the metadata path from the platform data-directory rules after the
  // env override, so the fixture also covers darwin's `~/Library/Application
  // Support` layout (and linux's XDG fallback), not just win32's LOCALAPPDATA.
  const path = profileStatePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1, active: "work",
    profiles: { work: { name: "Рабочий Vibe", revision: "r", saved_at: "2026-12-02T00:00:00Z" } },
  }));
  return () => {
    for (const key of ["LOCALAPPDATA", "HOME", "USERPROFILE", "XDG_DATA_HOME"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  };
}

test("providerName overrides the display name for provider and integration", async () => {
  const f = fixture();
  Object.assign(f.ctx.options, { providerName: "My Vibe" });
  const cleanup = await setupVibe(f.ctx);
  try {
    expect(f.providers[0]).toMatchObject({ info: { name: "My Vibe" } });
    expect([...f.integrations.values()]).toEqual([{ id: "vibe-oidc", name: "My Vibe" }]);
  } finally { await cleanup(); }
});

test("test_providerName_code_point_bound_is_surrogate_safe", async () => {
  const f = fixture();
  Object.assign(f.ctx.options, { providerName: "😀".repeat(64) });
  const cleanup = await setupVibe(f.ctx);
  try {
    expect(f.providers[0]).toMatchObject({ info: { name: "😀".repeat(64) } });
  } finally { await cleanup(); }
  const tooLong = fixture();
  Object.assign(tooLong.ctx.options, { providerName: "😀".repeat(65) });
  await expect(setupVibe(tooLong.ctx)).rejects.toThrow("providerName");
  expect(tooLong.providers).toEqual([]);
});

test.each(["", "   ", "x".repeat(65), "bad\nname"])("invalid providerName is rejected before registration %j", async providerName => {
  const f = fixture();
  Object.assign(f.ctx.options, { providerName });
  await expect(setupVibe(f.ctx)).rejects.toThrow("providerName");
  expect(f.providers).toEqual([]);
});

test("active profile supplies the display name from metadata", async () => {
  const restore = tempProfileMetadata();
  const f = fixture();
  Object.assign(f.ctx.options, { authSource: "existing-vibe" });
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => {
    if (method === "profile.status") return { active: "work", name: "Рабочий Vibe", revision: "r" };
    return { signed_in: true, config_match: true };
  }) as StdioBridge["request"]);
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await setupVibe(f.ctx);
    expect(f.providers[0]).toMatchObject({ info: { name: "Рабочий Vibe" } });
    expect([...f.integrations.values()]).toEqual([{ id: "vibe-oidc", name: "Рабочий Vibe" }]);
  } finally {
    await cleanup?.();
    request.mockRestore();
    restore();
  }
});

test("test_active_profile_with_unsupported_helper_rejects_setup", async () => {
  const restore = tempProfileMetadata();
  const f = fixture();
  Object.assign(f.ctx.options, { authSource: "existing-vibe" });
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => {
    if (method === "profile.status") throw new BridgeError("unknown_method");
    return { signed_in: true, config_match: true };
  }) as StdioBridge["request"]);
  try {
    await expect(setupVibe(f.ctx)).rejects.toThrow("matching mvibe-auth");
  } finally { request.mockRestore(); restore(); }
});

test("distinct production V2 provider registers only browser command, preserves argv", async () => {
  const f = fixture();
  expect(plugin.id).toBe("vibe-oidc");
  const cleanup = await setupVibe(f.ctx);
  expect(f.providers).toMatchObject([{ info: { id: "vibe-oidc", name: "Mistral-Vibe", package: "aisdk:@ai-sdk/openai-compatible" }, models: [] }]);
  expect(f.methods).toEqual([{ integrationID: "vibe-oidc", method: { id: "vibe-browser", type: "command", label: "Mistral-Vibe", command: ["uv", "run", "--offline", "--no-sync", "--project", "C:/installed runtime", "-m", "mvibe_auth", "login"] } }]);
  await cleanup();
  await cleanup();
  expect(f.disposed).toEqual(["aisdk", "integration", "provider"]);
});

test.each(["bridge", "bridge-vibe"])("existing-vibe selects native helper from %s without mutating configured argv", async ending => {
  const f = fixture();
  Object.assign(f.ctx.options, { authSource: "existing-vibe" });
  const configured = f.ctx.options.helperCommand as { executable: string; args: string[] };
  configured.args[configured.args.length - 1] = ending;
  const commands: unknown[] = [];
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation(async function (this: StdioBridge) {
    commands.push((this as unknown as { options: { command: unknown } }).options.command);
    return { signed_in: false, config_match: true };
  } as StdioBridge["request"]);
  let cleanup: (() => Promise<void>) | undefined;
  try {
    f.connect("initial");
    cleanup = await setupVibe(f.ctx);
    // The active connection makes setup await the initial helper status
    // round-trip before the host can resolve a model from this provider.
    for (let i = 0; i < 100 && commands.length < 1; i++) await Promise.resolve();
    expect(commands).toEqual([{ executable: configured.executable, args: [...configured.args.slice(0, -1), "bridge-vibe"] }]);
    expect(f.methods).toEqual([{ integrationID: "vibe-oidc", method: { id: "vibe-browser", type: "command", label: "Use existing Vibe login", command: [configured.executable, ...configured.args.slice(0, -1), "login-vibe"] } }]);
    expect(configured.args.at(-1)).toBe(ending);
  } finally { await cleanup?.(); request.mockRestore(); }
});

test("explicit oidc retains the original browser login", async () => {
  const f = fixture(); Object.assign(f.ctx.options, { authSource: "oidc" });
  const cleanup = await setupVibe(f.ctx);
  try { expect(f.methods).toMatchObject([{ method: { label: "Mistral-Vibe", command: expect.arrayContaining(["login"]) } }]); }
  finally { await cleanup(); }
});

test.each(["unknown", null, true])("rejects invalid authSource %j before registration", async authSource => {
  const f = fixture(); Object.assign(f.ctx.options, { authSource });
  await expect(setupVibe(f.ctx)).rejects.toThrow("authSource");
  expect(f.providers).toEqual([]);
});

test.each([undefined, "oidc"])("native helper requires explicit existing-vibe selection (%s)", async authSource => {
  const f = fixture(); Object.assign(f.ctx.options, { authSource });
  const args = (f.ctx.options.helperCommand as { args: string[] }).args;
  args[args.length - 1] = "bridge-vibe";
  await expect(setupVibe(f.ctx)).rejects.toThrow();
  expect(f.providers).toEqual([]);
});

test("existing-vibe rejects arbitrary helper suffixes", async () => {
  const f = fixture(); Object.assign(f.ctx.options, { authSource: "existing-vibe" });
  (f.ctx.options.helperCommand as { args: string[] }).args.push("--other");
  await expect(setupVibe(f.ctx)).rejects.toThrow();
  expect(f.providers).toEqual([]);
});

test("V2 SDK hook is provider-scoped and replaces host key options with V3 custom SDK", async () => {
  const f = fixture(); const cleanup = await setupVibe(f.ctx);
  expect(f.hooks).toHaveLength(1); const hook = f.hooks[0]!;
  expect(hook.name).toBe("sdk"); expect(hook.options).toEqual({ providerID: "vibe-oidc" });
  // The SDK event model is not read: metadata belongs to task 7.4.
  type SDKEvent = Extract<Parameters<Parameters<RegistrationContext["aisdk"]["hook"]>[1]>[0], { package: string }>;
  const event = { model: undefined, package: "@ai-sdk/openai-compatible", options: { apiKey: "connection-marker" }, sdk: undefined } as unknown as SDKEvent;
  await (hook.callback as (event: SDKEvent) => void | Promise<void>)(event);
  expect(event.options.maxRetries).toBe(0); expect(typeof event.options.fetch).toBe("function");
  const sdk: unknown = event.sdk;
  expect(typeof sdk).toBe("function");
  const model = (sdk as (id: string) => { specificationVersion: string; provider: string })("synthetic-model");
  expect(model.specificationVersion).toBe("v3"); expect(model.provider).toContain("vibe-oidc");
  await cleanup();
});

test("registered SDK rewrites Mistral reasoning history before authenticated transport", async () => {
  const f = fixture();
  Object.assign(f.ctx.options, { diagnostics: true });
  const diagnostic = spyOn(console, "error").mockImplementation(() => {});
  let cleanup: (() => Promise<void>) | undefined;
  type SDKEvent = Extract<Parameters<Parameters<RegistrationContext["aisdk"]["hook"]>[1]>[0], { package: string }>;
  const event = { model: undefined, package: "@ai-sdk/openai-compatible", options: {}, sdk: undefined } as unknown as SDKEvent;
  const http = new ControlledHTTP();
  const target = "https://inference.example.test/v1/chat/completions";
  http.queue("POST", target, Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Done" } }] }));
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async () => ({ target, revision: "synthetic", expires_at: Date.now() / 1000 + 60, metadata: { call_source: "vibe_code" }, headers: { authorization: "Bearer synthetic" } })) as StdioBridge["request"]);
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(http.fetch, { preconnect: () => {} }));
  try {
    cleanup = await setupVibe(f.ctx);
    await (f.hooks[0]!.callback as (event: SDKEvent) => Promise<void>)(event);
    const sdk = event.sdk as unknown as (id: string) => LanguageModelV3;
    await sdk("mistral-large-4").doGenerate({ prompt: [{ role: "assistant", content: [{ type: "reasoning", text: "Retain this reasoning" }, { type: "text", text: "Answer" }] }] });
    expect(http.requests).toHaveLength(1);
    expect((await http.requests[0]!.json()).messages).toEqual([{ role: "assistant", content: [{ type: "thinking", thinking: [{ type: "text", text: "Retain this reasoning" }] }, { type: "text", text: "Answer" }] }]);
    expect(http.requests[0]!.headers.get("authorization")).toBe("Bearer synthetic");
    expect(diagnostic).toHaveBeenCalledTimes(1);
    expect(JSON.parse(diagnostic.mock.calls[0]![0])).toMatchObject({ event: "provider_request", status: 200, outcome: "headers_received" });
  } finally { diagnostic.mockRestore(); request.mockRestore(); transport.mockRestore(); await cleanup?.(); }
});

test.each([{}, { helperCommand: { executable: "python", args: [] }, audience: "x" }, { helperCommand: { executable: "uv", args: ["run", "-m", "mvibe_auth", "bridge"] }, audience: "x" }])("missing/unsafe runtime is actionable before registration %j", async options => {
  const f = fixture(options);
  await expect(setupVibe(f.ctx)).rejects.toThrow("installed uv-managed");
  expect(f.providers).toEqual([]);
});

test("registration failure rolls back earlier provider and sanitizes host errors", async () => {
  const f = fixture();
  Object.assign(f.ctx.integration, { transform: async () => { throw new Error("SECRET host detail"); } });
  await expect(setupVibe(f.ctx)).rejects.toThrow("compatible OpenCode V2");
  expect(f.disposed).toEqual(["provider"]);
});

test("setup waits for the latest credential-triggered catalog refresh before resolving", async () => {
  const f = fixture();
  f.connect("initial");
  Object.assign(f.ctx.options, { modelMetadata: { available: { name: "Synthetic", capabilities: { tools: false, input: ["text"], output: ["text"] }, limit: { context: 2048, output: 256 }, time: { released: 1 }, status: "active", cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }] } } });
  const base = "https://inference.example.test/v1/models";
  const releases: Array<() => void> = [];
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => method === "status" ? { signed_in: true, config_match: true } : { target: base, revision: "synthetic", expires_at: Date.now() / 1000 + 60, metadata: { call_source: "vibe_code" }, headers: { authorization: "Bearer synthetic" } }) as StdioBridge["request"]);
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => { await new Promise<void>(resolve => releases.push(resolve)); return Response.json({ data: [{ id: "available" }] }); }, { preconnect: () => {} }));
  let settled = false;
  const setup = setupVibe(f.ctx).then(cleanup => { settled = true; return cleanup; });
  try {
    await flushUntil(() => releases.length >= 1, "initial discovery starts");
    f.connect("credential.updated");
    await flushUntil(() => releases.length >= 2, "replacement discovery starts");
    releases[0]!();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    // The stale attempt cannot settle setup while the replacement catalog
    // refresh is still gated; model selection must wait for the latest one.
    expect(settled).toBe(false);
    releases[1]!();
    const cleanup = await waitFor(setup, "setup settles after replacement discovery");
    await flushUntil(() => f.providers.length >= 2, "replacement catalog publishes");
    expect(f.providers.at(-1)).toMatchObject({ models: [{ id: "available" }], sourceConnection: { id: "connection-one" } });
    await waitFor(cleanup(), "cleanup settles");
  } finally {
    for (const release of releases) release();
    const cleanup = await waitFor(setup, "setup settles during cleanup");
    await waitFor(cleanup(), "cleanup settles after setup");
    request.mockRestore(); transport.mockRestore();
  }
});

test("hung catalog publication does not block later credential events", async () => {
  const f = fixture();
  const base = "https://inference.example.test/v1/models";
  const metadata = (id: string) => ({ ...Model.Info.default(Provider.ID.make("mistral"), Model.ID.make(id)), name: id, capabilities: { tools: false, input: ["text"], output: ["text"] }, limit: { context: 2048, output: 256 }, time: { released: 1 }, status: "active" as const, cost: [{ input: 0 as Model.Cost["input"], output: 0 as Model.Cost["output"], cache: { read: 0 as Model.Cost["cache"]["read"], write: 0 as Model.Cost["cache"]["write"] } }] });
  f.hostModels.set("available", metadata("available"));
  f.hostModels.set("recovered", metadata("recovered"));
  const http = new ControlledHTTP();
  http.queue("GET", base, Response.json({ data: [{ id: "available" }] }));
  http.queue("GET", base, Response.json({ data: [{ id: "recovered" }] }));
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => method === "status" ? { signed_in: true, config_match: true } : { target: base, revision: "synthetic", expires_at: Date.now() / 1000 + 60, metadata: { call_source: "vibe_code" }, headers: { authorization: "Bearer synthetic" } }) as StdioBridge["request"]);
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(http.fetch, { preconnect: () => {} }));
  const originalReload = f.ctx.provider.reload;
  let reloadAttempts = 0;
  let releaseFirst!: () => void;
  let firstReloadStarted = false;
  Object.assign(f.ctx.provider, { reload: async () => {
    if (++reloadAttempts === 1) {
      firstReloadStarted = true;
      await new Promise<void>(resolve => { releaseFirst = resolve; });
    }
    await originalReload();
  } });
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await waitFor(setupVibe(f.ctx), "setup settles before credential events");
    f.connectAs("one", "credential.updated");
    await flushUntil(() => firstReloadStarted, "first account publication starts");
    f.connectAs("two", "credential.updated");
    await flushUntil(() => http.requests.length >= 2 && f.providers.length >= 3, "later credential event publishes while first reload is hung");
    expect(f.providers.at(-1)).toMatchObject({ models: [{ id: "recovered" }], sourceConnection: { id: "two" } });
    expect(http.requests).toHaveLength(2);
  } finally {
    releaseFirst?.();
    if (cleanup) await waitFor(cleanup(), "cleanup settles after hung publication");
    request.mockRestore(); transport.mockRestore();
  }
});

test("catalog refresh failure does not stop later credential events", async () => {
  const f = fixture();
  const base = "https://inference.example.test/v1/models";
  const metadata = (id: string) => ({ ...Model.Info.default(Provider.ID.make("mistral"), Model.ID.make(id)), name: id, capabilities: { tools: false, input: ["text"], output: ["text"] }, limit: { context: 2048, output: 256 }, time: { released: 1 }, status: "active" as const, cost: [{ input: 0 as Model.Cost["input"], output: 0 as Model.Cost["output"], cache: { read: 0 as Model.Cost["cache"]["read"], write: 0 as Model.Cost["cache"]["write"] } }] });
  f.hostModels.set("available", metadata("available"));
  f.hostModels.set("recovered", metadata("recovered"));
  const http = new ControlledHTTP();
  http.queue("GET", base, Response.json({ data: [{ id: "available" }] }));
  http.queue("GET", base, Response.json({ data: [{ id: "recovered" }] }));
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => method === "status" ? { signed_in: true, config_match: true } : { target: base, revision: "synthetic", expires_at: Date.now() / 1000 + 60, metadata: { call_source: "vibe_code" }, headers: { authorization: "Bearer synthetic" } }) as StdioBridge["request"]);
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(http.fetch, { preconnect: () => {} }));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const originalReload = f.ctx.provider.reload;
  const candidateError = new Error("candidate reload failed");
  const rollbackError = new Error("rollback reload failed");
  let reloadAttempts = 0;
  Object.assign(f.ctx.provider, { reload: async () => {
    if (++reloadAttempts === 1) throw candidateError;
    if (reloadAttempts === 2) throw rollbackError;
    await originalReload();
  } });
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await setupVibe(f.ctx);
    f.connectAs("one", "credential.updated");
    await flushUntil(() => reloadAttempts >= 2, "first credential refresh rejects");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    f.connectAs("two", "credential.updated");
    await flushUntil(() => http.requests.length >= 2 && f.providers.length >= 2, "later credential event publishes recovered catalog");
    expect(f.providers.at(-1)).toMatchObject({ models: [{ id: "recovered" }], sourceConnection: { id: "two" } });
    expect(http.requests).toHaveLength(2);
  } finally {
    await cleanup?.();
    request.mockRestore(); transport.mockRestore(); warn.mockRestore();
  }
});

test.each(["integration.updated", "credential.updated", "credential.switched", "lazy-first-read"])("native V2 %s publishes authenticated models through synchronous transform and reload", async event => {
  const lazy = event === "lazy-first-read";
  const f = fixture(undefined, lazy); const http = new ControlledHTTP();
  const base = "https://inference.example.test/v1/models";
  f.hostModels.set("available", { ...Model.Info.default(Provider.ID.make("mistral"), Model.ID.make("available")), name: "Synthetic", capabilities: { tools: false, input: ["text"], output: ["text"] }, limit: { context: 2048, output: 256 }, time: { released: 1 }, status: "active", cost: [{ input: 1 as Model.Cost["input"], output: 2 as Model.Cost["output"], cache: { read: 0 as Model.Cost["cache"]["read"], write: 0 as Model.Cost["cache"]["write"] } }] });
  http.queue("GET", base, Response.json({ data: [{ id: "available" }, { id: "not-in-host-catalog" }] }));
  const request = spyOn(StdioBridge.prototype, "request").mockImplementation((async (method: string) => method === "status" ? { signed_in: true, config_match: true } : { target: base, revision: "synthetic", expires_at: Date.now() / 1000 + 60, metadata: { call_source: "vibe_code" }, headers: { authorization: "Bearer synthetic" } }) as StdioBridge["request"]);
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(http.fetch, { preconnect: () => {} }));
  let cleanup: (() => Promise<void>) | undefined;
  try {
    if (lazy) f.connect("initial");
    cleanup = await setupVibe(f.ctx);
    if (lazy) {
      expect(f.providers).toEqual([]);
      // Setup awaited discovery for the active connection; the lazy host
      // transform materializes the published inventory on its first read.
      for (let i = 0; i < 100 && http.requests.length < 1; i++) await Promise.resolve();
      for (let i = 0; i < 30; i++) await Promise.resolve();
      f.readProvider();
      expect(http.requests).toHaveLength(1);
    } else {
      expect(request).not.toHaveBeenCalled(); expect(http.requests).toEqual([]);
      f.connect(event);
    }
    for (let i = 0; i < 100 && f.providers.length < 2; i++) await Promise.resolve();
    expect(f.providers.at(-1)).toMatchObject({ models: [{ id: "available", capabilities: { tools: false }, limit: { context: 2048, output: 256 } }], sourceConnection: { id: "connection-one" } });
    expect(http.requests[0]!.headers.get("authorization")).toBe("Bearer synthetic");
    // Resolving an SDK for a selected model must not reload the provider or
    // temporarily erase that model. Fetch resolves fresh credentials itself.
    const providerCount = f.providers.length;
    const helperCount = request.mock.calls.length;
    const hook = f.hooks[0]!;
    type SDKEvent = Extract<Parameters<Parameters<RegistrationContext["aisdk"]["hook"]>[1]>[0], { package: string }>;
    const sdkEvent = { model: undefined, package: "@ai-sdk/openai-compatible", options: {}, sdk: undefined } as unknown as SDKEvent;
    await (hook.callback as (event: SDKEvent) => void | Promise<void>)(sdkEvent);
    expect(f.providers).toHaveLength(providerCount);
    expect(request.mock.calls).toHaveLength(helperCount);
    expect(http.requests).toHaveLength(1);
    // Let the watcher return to its next event before disconnection.
    await Promise.resolve(); f.disconnect();
    for (let i = 0; i < 100; i++) await Promise.resolve();
    if (lazy) f.readProvider();
    expect(f.providers.at(-1)).toMatchObject({ models: [] });
  } finally { await cleanup?.(); request.mockRestore(); transport.mockRestore(); }
});
