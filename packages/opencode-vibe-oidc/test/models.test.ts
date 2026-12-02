import { expect, test } from "bun:test";
import { createModelCatalog, discoverModels, metadataFromHostCatalog } from "../src/models.js";
import type { CatalogTimer, ModelCatalogOptions } from "../src/models.js";
import { createProviderFetch } from "../src/provider.js";
import { ControlledHTTP } from "./preload.js";

const base = "https://inference.example.test/v1";
const metadata = {
  name: "Synthetic", capabilities: { tools: false, input: ["text"], output: ["text"] },
  limit: { context: 8192, output: 1024 }, time: { released: 1234 }, status: "active",
  cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
};

test("trusted Mistral catalog supplies metadata only, with explicit overrides taking precedence", async () => {
  const host = new Map([["available", { ...metadata, capabilities: { ...metadata.capabilities, headers: { authorization: "NESTED_PRIVATE" } }, id: "available", modelID: "available", providerID: "mistral", headers: { authorization: "PRIVATE" }, settings: { baseURL: "https://untrusted.invalid" } }]]);
  const combined = metadataFromHostCatalog(host, { available: { name: "Operator name" } });
  const result = await discoverModels(fixture({ data: [{ id: "available" }, { id: "unknown" }] }).fetch, base, combined);
  expect(result.models.map(model => String(model.id))).toEqual(["available"]);
  expect(result.models[0]).toMatchObject({ name: "Operator name", limit: metadata.limit });
  expect(JSON.stringify(combined)).not.toContain("PRIVATE");
  expect(JSON.stringify(combined)).not.toContain("untrusted.invalid");
});

test("catalog metadata rejects other providers and malformed operator configuration", async () => {
  const host = new Map([["available", { ...metadata, id: "available", modelID: "available", providerID: "other" }]]);
  expect(metadataFromHostCatalog(host, {})).toEqual({});
  expect(metadataFromHostCatalog(new Map(), "invalid")).toBe("invalid");
});
function fixture(body: unknown, status = 200) {
  const http = new ControlledHTTP(); let resolves = 0;
  http.queue("GET", base + "/models", Response.json(body, { status }));
  const fetch = createProviderFetch({ request: async (_method, params) => {
    resolves++; return { target: (params as { target_url: string }).target_url, headers: { Authorization: "Bearer synthetic" }, expires_at: Date.now() / 1000 + 60, revision: String(resolves) };
  } } as Parameters<typeof createProviderFetch>[0], "https://inference.example.test", http.fetch);
  return { fetch, http, resolves: () => resolves };
}
test("authenticated models use current snapshot and explicit metadata only for upstream IDs", async () => {
  const f = fixture({ data: [{ id: "available" }] });
  const result = await discoverModels(f.fetch, base, { available: metadata, invented: metadata });
  expect(result.models.map(model => String(model.id))).toEqual(["available"]);
  expect(result.models[0]).toMatchObject({ capabilities: { tools: false }, limit: metadata.limit, cost: metadata.cost, providerID: "vibe-oidc", modelID: "available" });
  expect(f.resolves()).toBe(1); expect(f.http.requests[0]!.headers.get("authorization")).toBe("Bearer synthetic");
  expect(f.http.requests[0]!.redirect).toBe("manual");
});
test("curated thinking variants attach to known models only and never from operator metadata", async () => {
  const f = fixture({ data: [{ id: "mistral-large-4" }, { id: "mistral-medium-latest" }, { id: "mistral-large-latest" }, { id: "available" }] });
  const result = await discoverModels(f.fetch, base, { "mistral-large-4": metadata, "mistral-medium-latest": metadata, "mistral-large-latest": metadata, available: metadata });
  const byId = new Map(result.models.map(model => [String(model.id), model]));
  expect(byId.get("mistral-large-4")!.variants.map(variant => String(variant.id))).toEqual(["low", "high", "max"]);
  expect(byId.get("mistral-large-4")!.variants.map(variant => variant.settings)).toEqual([{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "max" }]);
  expect(byId.get("mistral-medium-latest")!.variants.map(variant => String(variant.id))).toEqual(["high", "off"]);
  expect(byId.get("mistral-medium-latest")!.variants[1]!.settings).toEqual({ reasoningEffort: "none" });
  expect(byId.get("mistral-large-latest")!.variants).toEqual([]);
  expect(byId.get("available")!.variants).toEqual([]);
  const injected = await discoverModels(fixture({ data: [{ id: "mistral-large-4" }] }).fetch, base, { "mistral-large-4": { ...metadata, variants: [{ id: "invented", settings: { reasoningEffort: "max" } }] } });
  expect(injected.models[0]!.variants.map(variant => String(variant.id))).toEqual(["low", "high", "max"]);
});
test("verified upstream metadata maps without SDK defaults; partial inventory survives omissions", async () => {
  const f = fixture({ data: [{ id: "complete", ...metadata }, { id: "incomplete" }] });
  const result = await discoverModels(f.fetch, base);
  expect(result.models.map(model => String(model.id))).toEqual(["complete"]);
  expect(result.diagnostics.join(" ")).toContain("modelMetadata");
});
test("empty inventory remains empty", async () => {
  expect((await discoverModels(fixture({ data: [] }).fetch, base)).models).toEqual([]);
});
test("malformed upstream JSON is sanitized and never echoed", async () => {
  const result = await discoverModels(async () => new Response("SECRET malformed JSON"), base);
  expect(result.models).toEqual([]); expect(result.diagnostics.join()).toContain("uv-managed"); expect(result.diagnostics.join()).not.toContain("SECRET");
});
test.each([401, 403, 302, 500])("upstream %s produces actionable sanitized diagnostics without parsing body", async status => {
  const result = await discoverModels(fixture({ secret: "SECRET upstream" }, status).fetch, base);
  expect(result.models).toEqual([]); expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.diagnostics.join()).not.toContain("SECRET");
});
test.each([null, {}, { data: {} }, { data: [{ id: "m", ...metadata, limit: { context: 0, output: 4 } }] }, { data: [{ id: "m", ...metadata, cost: [] }] }])("malformed or insufficient metadata is safely omitted %j", async body => {
  const result = await discoverModels(fixture(body).fetch, base);
  expect(result.models).toEqual([]); expect(result.diagnostics.length).toBeGreaterThan(0);
});
test.each([{ limit: { context: Infinity, output: 20 } }, { capabilities: { tools: "yes", input: ["text"], output: ["text"] } }, { cost: [{ input: -1, output: 2, cache: { read: 0, write: 0 } }] }])("invalid explicit override cannot replace valid upstream values %j", async override => {
  const result = await discoverModels(fixture({ data: [{ id: "m", ...metadata }] }).fetch, base, { m: override });
  expect(result.models).toEqual([]); expect(result.diagnostics.length).toBeGreaterThan(0);
});
test("operator fields cannot inject destinations, IDs or credentials", async () => {
  const result = await discoverModels(fixture({ data: [{ id: "m" }] }).fetch, base, { m: { ...metadata, id: "invented", headers: { authorization: "SECRET" }, settings: { apiKey: "SECRET" } } });
  expect(result.models.map(model => String(model.id))).toEqual(["m"]);
  expect(JSON.stringify(result)).not.toContain("SECRET"); expect(result.models[0]).not.toHaveProperty("headers");
});

function catalogFixture(options: ModelCatalogOptions = {}) {
  type Input = Parameters<typeof createModelCatalog>[0];
  let connection: Awaited<ReturnType<Input["active"]>>;
  let signedIn = true, configMatch = true, statuses = 0, reloads = 0, activeCalls = 0, broken = false;
  let statusHook: (() => Promise<{ signed_in: boolean; config_match: boolean }>) | undefined;
  let reloadHook: (() => Promise<void>) | undefined;
  const messages: string[] = [], requests: Request[] = [], statusSignals: AbortSignal[] = [];
  let respond: Input["fetch"] = async request => { requests.push(new Request(request)); return Response.json({ data: [{ id: "m", ...metadata }] }); };
  const catalog = createModelCatalog({
    active: async () => { activeCalls++; return connection; }, reload: async () => { reloads++; await reloadHook?.(); }, baseURL: base, metadata: {}, report: message => messages.push(message),
    bridge: { request: async (_method: "status", _params: Record<string, never>, signal?: AbortSignal) => { statuses++; if (signal) statusSignals.push(signal); if (broken) throw new Error("SECRET helper failure"); return statusHook ? statusHook() : { signed_in: signedIn, config_match: configMatch }; } } as Input["bridge"],
    fetch: (request, init) => respond(request, init),
    ...options,
  });
  return { catalog, messages, requests, connect: (id = "one") => { connection = { type: "credential", id, method: "key", label: "Vibe" }; }, disconnect: () => { connection = undefined; }, signedOut: (value = true) => { signedIn = !value; }, mismatch: () => { configMatch = false; }, failHelper: (value = true) => { broken = value; }, respond: (fn: Input["fetch"]) => { respond = fn; }, status: (fn: () => Promise<{ signed_in: boolean; config_match: boolean }>) => { statusHook = fn; }, reload: (fn: () => Promise<void>) => { reloadHook = fn; }, statusSignals: () => statusSignals, statuses: () => statuses, reloads: () => reloads, activeCalls: () => activeCalls };
}

test("invalidate clears published models and reloads before the next refresh", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toHaveLength(1);
  const reloads = f.reloads();
  await f.catalog.invalidate();
  expect(f.catalog.snapshot.models).toEqual([]);
  expect(f.reloads()).toBe(reloads + 1);
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toHaveLength(1);
  f.catalog.close();
});

async function flushUntil(predicate: () => boolean, label: string, attempts = 1_000): Promise<void> {
  for (let i = 0; i < attempts && !predicate(); i++) await Promise.resolve();
  expect(predicate(), label).toBe(true);
}

/** Manual deadline clock mirroring the catalog timer seam; no real timer ever fires. */
type FakeClock = CatalogTimer & { fire: () => boolean; pending: () => number; clearedCount: () => number; delays: number[] };
function fakeClock(): FakeClock {
  const armed: Array<{ fire: () => void; handle: ReturnType<typeof setTimeout> }> = [];
  const delays: number[] = [];
  let cleared = 0, seq = 0;
  return {
    timer: (callback, ms) => { delays.push(ms); const handle = seq++ as unknown as ReturnType<typeof setTimeout>; armed.push({ fire: callback, handle }); return handle; },
    clearTimer: handle => { const index = armed.findIndex(entry => entry.handle === handle); if (index >= 0) armed.splice(index, 1); cleared++; },
    fire: () => { const entry = armed.shift(); if (entry === undefined) return false; entry.fire(); return true; },
    pending: () => armed.length,
    clearedCount: () => cleared,
    delays,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(count = 50): Promise<void> {
  for (let i = 0; i < count; i++) await Promise.resolve();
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

test("late metadata remaps only current authenticated inventory without refetch and clears on disconnect", async () => {
  type Input = Parameters<typeof createModelCatalog>[0];
  let connection: Awaited<ReturnType<Input["active"]>> = { type: "credential", id: "one", method: "key", label: "Vibe" };
  let configured: unknown = {};
  let requests = 0;
  const catalog = createModelCatalog({
    active: async () => connection, reload: async () => {}, baseURL: base,
    metadata: () => configured, report: () => {},
    bridge: { request: async () => ({ signed_in: true, config_match: true }) } as Input["bridge"],
    fetch: async () => { requests++; return Response.json({ data: [{ id: "available", headers: { authorization: "PRIVATE" } }] }); },
  });
  await catalog.refresh();
  expect(catalog.snapshot.models).toEqual([]);
  configured = { available: metadata, invented: metadata };
  expect(catalog.snapshot.models.map(model => String(model.id))).toEqual(["available"]);
  expect(catalog.snapshot.sourceConnection).toMatchObject({ id: "one" });
  expect(JSON.stringify(catalog.snapshot)).not.toContain("PRIVATE");
  configured = { available: { ...metadata, limit: { context: 0, output: 4 } } };
  expect(catalog.snapshot.models).toEqual([]);
  configured = { available: metadata };
  expect(catalog.snapshot.models).toHaveLength(1);
  expect(requests).toBe(1);
  connection = undefined;
  await catalog.refresh();
  expect(catalog.snapshot).toEqual({ models: [] });
  configured = { available: metadata, invented: metadata };
  expect(catalog.snapshot).toEqual({ models: [] });
  expect(requests).toBe(1);
  catalog.close();
});
test("completed refresh races do not retain superseded inventories", async () => {
  const f = catalogFixture();
  f.connect();
  const retained = new Set<WeakRef<object>>();
  for (const id of ["one", "two", "three"]) {
    let capabilities!: { tools: boolean; input: string[]; output: string[] };
    capabilities = { tools: false, input: ["text"], output: ["text"] };
    retained.add(new WeakRef(capabilities));
    f.respond(async () => ({
      ok: true,
      json: async () => ({ data: [{ id, name: id, capabilities, limit: { context: 8192, output: 1024 }, time: { released: 1 }, status: "active", cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }] }] }),
    }) as Response);
    await f.catalog.refresh();
  }
  try {
    for (let attempt = 0; attempt < 20 && [...retained].slice(0, -1).some(reference => reference.deref() !== undefined); attempt++) {
      Bun.gc(true);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    expect([...retained].slice(0, -1).every(reference => reference.deref() === undefined)).toBe(true);
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["three"]);
  } finally {
    f.catalog.close();
  }
});

test("disconnected registration never starts helper or fetch; connection enables bound catalog", async () => {
  const f = catalogFixture(); await f.catalog.refresh();
  expect(f.statuses()).toBe(0); expect(f.requests).toEqual([]); expect(f.catalog.snapshot.models).toEqual([]);
  f.connect(); await f.catalog.refresh();
  expect(f.catalog.snapshot.sourceConnection).toMatchObject({ id: "one" }); expect(f.catalog.snapshot.models).toHaveLength(1);
  expect(f.reloads()).toBe(1);
  f.disconnect(); await f.catalog.refresh(); expect(f.catalog.snapshot).toEqual({ models: [] });
});

test("initial discovery awaits a superseding refresh until the latest generation settles", async () => {
  const f = catalogFixture(); f.connect();
  const releases: Array<() => void> = [];
  f.respond(async () => { await new Promise<void>(resolve => releases.push(resolve)); return Response.json({ data: [{ id: "m", ...metadata }] }); });
  let settled = false;
  const initial = f.catalog.refresh().then(() => { settled = true; });
  await flushUntil(() => releases.length >= 1, "first discovery starts");
  const firstStatusSignal = f.statusSignals()[0];
  const replacement = f.catalog.refresh();
  await flushUntil(() => releases.length >= 2, "replacement discovery starts");
  expect(firstStatusSignal?.aborted).toBe(false);
  releases[0]!();
  for (let i = 0; i < 30; i++) await Promise.resolve();
  try { expect(settled).toBe(false); }
  finally { releases[1]!(); await waitFor(Promise.all([initial, replacement]), "superseding refreshes settle"); }
  expect(f.catalog.snapshot.models).toHaveLength(1);
});

test("same-connection refresh preserves inventory until atomic replacement", async () => {
  const f = catalogFixture(); f.connect(); await f.catalog.refresh();
  let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "replacement", ...metadata }] }); });
  const refresh = f.catalog.refresh();
  await flushUntil(() => Boolean(release), "gated operation starts");
  try {
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
    expect(f.reloads()).toBe(1);
  } finally { release(); await waitFor(refresh, "refresh settles"); }
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["replacement"]);
  expect(f.reloads()).toBe(2);
});

test.each(["signedOut", "mismatch", "failHelper", "fetchFailure", "switch"] as const)("existing inventory is invalidated by %s", async cause => {
  const f = catalogFixture(); f.connect(); await f.catalog.refresh();
  if (cause === "fetchFailure") f.respond(async () => new Response(null, { status: 401 }));
  else if (cause === "switch") {
    f.connect("two");
    f.respond(async () => new Response(null, { status: 401 }));
  } else f[cause]();
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toEqual([]);
  expect(f.reloads()).toBeGreaterThan(1);
});
test.each(["signedOut", "mismatch"] as const)("%s helper status never invokes model fetch or login", async method => {
  const f = catalogFixture(); f.connect(); f[method](); await f.catalog.refresh();
  expect(f.requests).toEqual([]); expect(f.messages.join()).toContain("connect using Vibe OIDC");
});
test("helper setup failure is actionable but does not prevent provider registration", async () => {
  const f = catalogFixture(); f.connect(); f.failHelper(); await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toEqual([]); expect(f.messages.join()).toContain("uv-managed"); expect(f.messages.join()).not.toContain("SECRET");
  expect(f.requests).toEqual([]); expect(f.statuses()).toBe(1);
});
test("connection changes while discovery waits cannot publish another account's inventory", async () => {
  const f = catalogFixture(); f.connect(); let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "m", ...metadata }] }); });
  const refresh = f.catalog.refresh(); await flushUntil(() => Boolean(release), "gated operation starts");
  f.connect("two"); release(); await waitFor(refresh, "refresh settles");
  expect(f.catalog.snapshot).toEqual({ models: [] });
});
test("cleanup aborts in-flight discovery and prevents late catalog publication", async () => {
  const f = catalogFixture(); f.connect(); let release!: () => void; let signal: AbortSignal | null | undefined;
  f.respond(async (_request, init) => { signal = init?.signal; await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "m", ...metadata }] }); });
  const refresh = f.catalog.refresh(); await flushUntil(() => Boolean(release), "gated operation starts");
  f.catalog.close(); expect(signal?.aborted).toBe(true); release(); await waitFor(refresh, "refresh settles");
  expect(f.catalog.snapshot).toEqual({ models: [] }); await f.catalog.refresh(); expect(f.statuses()).toBe(1);
});

test("deadline expiry abandons the attempt, keeps the last-good list and never aborts the session", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  await f.catalog.refresh();
  expect(clock.pending()).toBe(0);
  expect(clock.clearedCount()).toBe(1);
  let release!: () => void; let fetchSignal: AbortSignal | null | undefined;
  f.respond(async (_request, init) => { fetchSignal = init?.signal; await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "late", ...metadata }] }); });
  const refresh = f.catalog.refresh();
  await flushUntil(() => Boolean(release), "gated operation starts");
  expect(clock.pending()).toBe(1);
  expect(clock.fire()).toBe(true);
  expect(f.messages).toContain("Model discovery timed out after 1s; kept the last known model list.");
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
  expect(fetchSignal?.aborted).toBe(false);
  expect(f.statusSignals().at(-1)?.aborted).toBe(false);
  expect(clock.pending()).toBe(0);
  release();
  await waitFor(refresh, "refresh settles");
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
  expect(f.reloads()).toBe(1);
});

test("discovery deadline is cleared before catalog publication", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  await f.catalog.refresh();
  let release!: () => void;
  let reloadStarted = false;
  f.reload(async () => { reloadStarted = true; await new Promise<void>(resolve => { release = resolve; }); });
  f.respond(async () => Response.json({ data: [{ id: "replacement", ...metadata }] }));
  let settled = false;
  const refresh = f.catalog.refresh().then(() => { settled = true; });
  try {
    await flushUntil(() => reloadStarted, "catalog reload starts");
    expect(clock.pending()).toBe(0);
    expect(clock.fire()).toBe(false);
    expect(settled).toBe(false);
    release();
    await waitFor(refresh, "refresh settles");
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["replacement"]);
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
    f.catalog.close();
  }
});

test("candidate reload failure restores the last-good catalog", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  let fail = true;
  f.reload(async () => { if (fail) { fail = false; throw new Error("SECRET reload failure"); } });
  f.respond(async () => Response.json({ data: [{ id: "replacement", ...metadata }] }));
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
  expect(f.messages.join()).toContain("Model catalog unavailable");
  expect(f.messages.join()).not.toContain("SECRET");
  f.catalog.close();
});

test("failed replacement rolls back to the last committed catalog, not a hung candidate", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  const candidateError = new Error("candidate reload failed");
  const replacementError = new Error("replacement reload failed");
  const releaseCandidate = deferred();
  let candidateReloadStarted = false;
  let publicationAttempts = 0;
  f.reload(async () => {
    if (++publicationAttempts === 1) {
      candidateReloadStarted = true;
      await releaseCandidate.promise;
      throw candidateError;
    }
    if (publicationAttempts === 2) throw replacementError;
  });
  f.respond(async () => Response.json({ data: [{ id: "uncommitted-candidate", ...metadata }] }));
  const first = f.catalog.refresh();
  try {
    await flushUntil(() => candidateReloadStarted, "candidate publication starts");
    f.respond(async () => Response.json({ data: [{ id: "replacement", ...metadata }] }));
    const second = f.catalog.refresh();
    await waitFor(second, "replacement refresh settles");
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
    releaseCandidate.reject(candidateError);
    await waitFor(first, "superseded refresh settles");
    await flushMicrotasks();
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
  } finally {
    releaseCandidate.resolve();
    await waitFor(Promise.allSettled([first]), "superseded refresh settles during cleanup");
    f.catalog.close();
  }
});

test("deadline expiry settles refresh without waiting for late discovery", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "late", ...metadata }] }); });
  let settled = false;
  const refresh = f.catalog.refresh().then(() => { settled = true; });
  try {
    await flushUntil(() => Boolean(release), "gated operation starts");
    clock.fire();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(true);
    expect(f.catalog.snapshot.models).toEqual([]);
    const activeAtTimeout = f.activeCalls();
    release();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(f.activeCalls()).toBe(activeAtTimeout);
    await waitFor(refresh, "refresh settles");
  } finally {
    release();
    await waitFor(refresh, "refresh settles");
    f.catalog.close();
  }
});

test("timed-out status cannot start a late discovery request", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  let release!: () => void;
  let statusStarted = false;
  f.status(async () => { statusStarted = true; await new Promise<void>(resolve => { release = resolve; }); return { signed_in: true, config_match: true }; });
  const refresh = f.catalog.refresh();
  try {
    await flushUntil(() => statusStarted, "status request starts");
    clock.fire();
    await waitFor(refresh, "refresh settles");
    release();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(f.requests).toEqual([]);
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
    f.catalog.close();
  }
});

test("close settles refresh when discovery ignores abort", async () => {
  const f = catalogFixture();
  f.connect();
  let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "late", ...metadata }] }); });
  let settled = false;
  const refresh = f.catalog.refresh().then(() => { settled = true; });
  try {
    await flushUntil(() => Boolean(release), "gated operation starts");
    f.catalog.close();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(true);
    expect(f.catalog.snapshot).toEqual({ models: [] });
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
  }
});

test("close settles refresh when catalog publication ignores abort", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  let release!: () => void;
  let reloadStarted = false;
  f.reload(async () => { reloadStarted = true; await new Promise<void>(resolve => { release = resolve; }); });
  f.respond(async () => Response.json({ data: [{ id: "replacement", ...metadata }] }));
  let settled = false;
  const refresh = f.catalog.refresh().then(() => { settled = true; });
  try {
    await flushUntil(() => reloadStarted, "catalog reload starts");
    f.catalog.close();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(settled).toBe(true);
    expect(f.catalog.snapshot).toEqual({ models: [] });
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
  }
});

test("close aborts superseded discovery and settles overlapping refreshes", async () => {
  const f = catalogFixture();
  f.connect();
  let releaseDiscovery!: () => void;
  let staleSignal: AbortSignal | null | undefined;
  f.respond(async (_request, init) => {
    staleSignal = init?.signal;
    await new Promise<void>(resolve => { releaseDiscovery = resolve; });
    return Response.json({ data: [{ id: "stale", ...metadata }] });
  });
  const first = f.catalog.refresh();
  await flushUntil(() => Boolean(staleSignal), "superseded discovery starts");
  let releaseReload!: () => void;
  let reloadStarted = false;
  f.reload(async () => { reloadStarted = true; await new Promise<void>(resolve => { releaseReload = resolve; }); });
  f.respond(async () => Response.json({ data: [{ id: "fresh", ...metadata }] }));
  const second = f.catalog.refresh();
  try {
    await flushUntil(() => reloadStarted, "replacement publication starts");
    expect(staleSignal?.aborted).toBe(false);
    f.catalog.close();
    expect(staleSignal?.aborted).toBe(true);
    await waitFor(Promise.allSettled([first, second]), "overlapping refreshes settle on close");
    expect(f.catalog.snapshot).toEqual({ models: [] });
  } finally {
    releaseDiscovery();
    releaseReload();
    await waitFor(Promise.allSettled([first, second]), "overlapping refreshes settle during cleanup");
  }
});

test("superseded candidate reload failure rolls back before replacement timeout", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  await f.catalog.refresh();
  let rejectReload!: () => void;
  let releaseDiscovery!: () => void;
  let candidateReloadStarted = false;
  let publicationAttempts = 0;
  f.reload(async () => {
    if (++publicationAttempts === 1) {
      candidateReloadStarted = true;
      await new Promise<void>(resolve => { rejectReload = resolve; });
      throw new Error("SECRET candidate reload failure");
    }
  });
  f.respond(async () => Response.json({ data: [{ id: "candidate", ...metadata }] }));
  const first = f.catalog.refresh();
  try {
    await flushUntil(() => candidateReloadStarted, "candidate reload starts");
    let replacementDiscoveryStarted = false;
    f.respond(async () => {
      replacementDiscoveryStarted = true;
      await new Promise<void>(resolve => { releaseDiscovery = resolve; });
      return Response.json({ data: [{ id: "replacement", ...metadata }] });
    });
    const second = f.catalog.refresh();
    await flushUntil(() => replacementDiscoveryStarted, "replacement discovery starts");
    rejectReload();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    clock.fire();
    releaseDiscovery();
    await waitFor(Promise.all([first, second]), "overlapping refreshes settle");
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
    expect(f.messages.join()).not.toContain("SECRET");
  } finally {
    rejectReload?.();
    releaseDiscovery?.();
    await waitFor(Promise.allSettled([first]), "superseded refresh settles during cleanup");
    f.catalog.close();
  }
});

test("refresh follows a replacement after the superseded publication rejects", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  const candidateError = new Error("candidate publication failed");
  const rollbackError = new Error("candidate rollback failed");
  const candidateReloadStarted = deferred();
  const releaseCandidate = deferred();
  const replacementDiscoveryStarted = deferred();
  const releaseReplacement = deferred();
  let publicationAttempts = 0;
  f.reload(async () => {
    if (++publicationAttempts === 1) {
      candidateReloadStarted.resolve();
      await releaseCandidate.promise;
      throw candidateError;
    }
    if (publicationAttempts === 2) throw rollbackError;
  });
  f.respond(async () => Response.json({ data: [{ id: "candidate", ...metadata }] }));
  let firstSettled = false;
  const first = f.catalog.refresh().then(
    () => { firstSettled = true; return "resolved" as const; },
    error => { firstSettled = true; return error; },
  );
  try {
    await waitFor(candidateReloadStarted.promise, "candidate reload starts");
    f.respond(async () => {
      replacementDiscoveryStarted.resolve();
      await releaseReplacement.promise;
      return Response.json({ data: [{ id: "replacement", ...metadata }] });
    });
    const second = f.catalog.refresh();
    await waitFor(replacementDiscoveryStarted.promise, "replacement discovery starts");
    releaseCandidate.resolve();
    await flushMicrotasks();
    expect(firstSettled).toBe(false);
    releaseReplacement.resolve();
    await waitFor(second, "replacement refresh settles");
    expect(await waitFor(first, "superseded refresh settles")).toBe("resolved");
    expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["replacement"]);
  } finally {
    releaseCandidate.resolve();
    releaseReplacement.resolve();
    await waitFor(first, "superseded refresh settles");
    f.catalog.close();
  }
});

test("account switch clears the previous inventory before discovery timeout", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  await f.catalog.refresh();
  f.connect("two");
  let release!: () => void;
  let discoveryStarted = false;
  f.respond(async () => {
    discoveryStarted = true;
    await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ data: [{ id: "new-account", ...metadata }] });
  });
  const refresh = f.catalog.refresh();
  try {
    await flushUntil(() => discoveryStarted, "discovery starts");
    expect(f.catalog.snapshot).toEqual({ models: [] });
    clock.fire();
    release();
    await waitFor(refresh, "refresh settles");
    expect(f.catalog.snapshot).toEqual({ models: [] });
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
    f.catalog.close();
  }
});

test("account-switch invalidation publication is outside the discovery deadline", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  await f.catalog.refresh();
  f.connect("two");
  let release!: () => void;
  let clearReloadStarted = false;
  let publicationAttempts = 0;
  f.reload(async () => {
    if (++publicationAttempts === 1) {
      clearReloadStarted = true;
      await new Promise<void>(resolve => { release = resolve; });
    }
  });
  const refresh = f.catalog.refresh();
  try {
    for (let i = 0; i < 100 && !clearReloadStarted; i++) await Promise.resolve();
    expect(clearReloadStarted).toBe(true);
    expect(clock.pending()).toBe(0);
    expect(f.catalog.snapshot).toEqual({ models: [] });
    release();
    await waitFor(refresh, "refresh settles");
    expect(f.catalog.snapshot.sourceConnection).toMatchObject({ id: "two" });
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
    f.catalog.close();
  }
});

test("clear reload failure keeps the catalog empty after successful retry", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  f.disconnect();
  let fail = true;
  f.reload(async () => { if (fail) { fail = false; throw new Error("SECRET clear reload failure"); } });
  await f.catalog.refresh();
  expect(f.catalog.snapshot).toEqual({ models: [] });
  expect(f.messages.join()).toContain("Model catalog unavailable");
  expect(f.messages.join()).not.toContain("SECRET");
  f.catalog.close();
});

test("clear reload failure keeps the catalog empty when retry also fails", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  f.disconnect();
  const candidateError = new Error("candidate clear reload failed");
  const rollbackError = new Error("clear retry reload failed");
  let publicationAttempts = 0;
  f.reload(async () => { throw ++publicationAttempts === 1 ? candidateError : rollbackError; });
  await expect(f.catalog.refresh()).rejects.toBe(candidateError);
  expect(publicationAttempts).toBe(2);
  expect(f.catalog.snapshot).toEqual({ models: [] });
  f.catalog.close();
});

test("account switch clear failure cannot restore the previous account on timeout", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  await f.catalog.refresh();
  f.connect("two");
  let release!: () => void;
  let discoveryStarted = false;
  let publicationAttempts = 0;
  f.reload(async () => { if (++publicationAttempts === 1) throw new Error("SECRET clear reload failure"); });
  f.respond(async () => {
    discoveryStarted = true;
    await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ data: [{ id: "new-account", ...metadata }] });
  });
  const refresh = f.catalog.refresh();
  try {
    await flushUntil(() => discoveryStarted, "new account discovery starts after clear retry");
    expect(publicationAttempts).toBe(2);
    expect(f.catalog.snapshot).toEqual({ models: [] });
    clock.fire();
    release();
    await waitFor(refresh, "refresh settles");
    expect(f.catalog.snapshot).toEqual({ models: [] });
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
    f.catalog.close();
  }
});

test("account switch invalidation bypasses a hung stale publication", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  const staleReloadStarted = deferred();
  const releaseStaleReload = deferred();
  const clearReloadStarted = deferred();
  let publicationAttempts = 0;
  f.reload(async () => {
    if (++publicationAttempts === 1) {
      staleReloadStarted.resolve();
      await releaseStaleReload.promise;
    } else if (publicationAttempts === 2) {
      clearReloadStarted.resolve();
    }
  });
  f.respond(async () => Response.json({ data: [{ id: "candidate", ...metadata }] }));
  let firstSettled = false;
  const first = f.catalog.refresh().then(() => { firstSettled = true; });
  const refreshes = [first];
  void first.catch(() => {});
  let secondSettled = false;
  try {
    await waitFor(staleReloadStarted.promise, "stale reload starts");
    f.connect("two");
    f.respond(async () => Response.json({ data: [{ id: "new-account", ...metadata }] }));
    const second = f.catalog.refresh().then(() => { secondSettled = true; });
    refreshes.push(second);
    void second.catch(() => {});
    await waitFor(clearReloadStarted.promise, "clear reload starts");
    expect(f.catalog.snapshot).toEqual({ models: [] });
    await flushUntil(() => secondSettled, "new account refresh settles while stale reload remains hung");
    await flushUntil(() => firstSettled, "superseded caller follows the new generation while stale reload remains hung");
    expect(f.catalog.snapshot.sourceConnection).toMatchObject({ id: "two" });
    releaseStaleReload.resolve();
    await waitFor(Promise.all([first, second]), "overlapping refreshes settle");
    expect(f.catalog.snapshot.sourceConnection).toMatchObject({ id: "two" });
  } finally {
    releaseStaleReload.resolve();
    await waitFor(Promise.allSettled(refreshes), "overlapping refreshes settle during cleanup");
    f.catalog.close();
  }
});

test("close during rollback suppresses a late unavailable diagnostic", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  let release!: () => void;
  let rollbackStarted = false;
  let publicationAttempts = 0;
  f.reload(async () => {
    if (++publicationAttempts === 1) throw new Error("SECRET candidate reload failure");
    rollbackStarted = true;
    await new Promise<void>(resolve => { release = resolve; });
  });
  f.respond(async () => Response.json({ data: [{ id: "candidate", ...metadata }] }));
  const refresh = f.catalog.refresh();
  try {
    await flushUntil(() => rollbackStarted, "rollback reload starts");
    f.catalog.close();
    release();
    await waitFor(refresh, "refresh settles");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(f.messages.join()).not.toContain("Model catalog unavailable");
  } finally {
    release?.();
    await waitFor(refresh, "refresh settles");
  }
});

test("follow-up refresh after a timed-out attempt starts a new attempt", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "stale", ...metadata }] }); });
  const stalled = f.catalog.refresh();
  await flushUntil(() => Boolean(release), "gated operation starts");
  clock.fire();
  expect(f.messages.join()).toContain("timed out");
  release();
  await waitFor(stalled, "stalled refresh settles");
  expect(f.catalog.snapshot.models).toEqual([]);
  f.respond(async () => Response.json({ data: [{ id: "fresh", ...metadata }] }));
  await f.catalog.refresh();
  expect(f.statuses()).toBe(2);
  expect(clock.delays).toEqual([1_000, 1_000]);
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["fresh"]);
  expect(f.reloads()).toBe(1);
});

test("follow-up refresh after a failed helper attempt starts a new attempt", async () => {
  const f = catalogFixture();
  f.connect();
  f.failHelper();
  await f.catalog.refresh();
  expect(f.messages.join()).toContain("uv-managed");
  expect(f.catalog.snapshot.models).toEqual([]);
  f.failHelper(false);
  await f.catalog.refresh();
  expect(f.statuses()).toBe(2);
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
  expect(f.reloads()).toBe(1);
});

test("superseding refresh clears the previous attempt's deadline timer", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  const releases: Array<() => void> = [];
  f.respond(async () => { await new Promise<void>(resolve => releases.push(resolve)); return Response.json({ data: [{ id: "m", ...metadata }] }); });
  const initial = f.catalog.refresh();
  await flushUntil(() => releases.length >= 1, "first discovery starts");
  const replacement = f.catalog.refresh();
  await flushUntil(() => releases.length >= 2, "replacement discovery starts");
  expect(clock.pending()).toBe(1);
  expect(clock.clearedCount()).toBe(1);
  clock.fire();
  expect(f.messages.join()).toContain("timed out");
  releases[0]!();
  releases[1]!();
  await waitFor(Promise.all([initial, replacement]), "superseding refreshes settle");
  expect(f.catalog.snapshot.models).toEqual([]);
});

test("close during a pending attempt clears the deadline timer and reports no timeout", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "m", ...metadata }] }); });
  const refresh = f.catalog.refresh();
  await flushUntil(() => Boolean(release), "gated operation starts");
  f.catalog.close();
  expect(clock.pending()).toBe(0);
  expect(clock.clearedCount()).toBe(1);
  expect(clock.fire()).toBe(false);
  release();
  await waitFor(refresh, "refresh settles");
  expect(f.messages.join()).not.toContain("timed out");
  expect(f.catalog.snapshot).toEqual({ models: [] });
});

test("attempts arm the default 30s deadline and clear it on settle", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ timer: clock });
  f.connect();
  await f.catalog.refresh();
  expect(clock.delays).toEqual([30_000]);
  expect(clock.pending()).toBe(0);
  expect(clock.clearedCount()).toBe(1);
});

test("deadline values at or below zero disable the per-attempt timer", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 0, timer: clock });
  f.connect();
  await f.catalog.refresh();
  expect(clock.delays).toEqual([]);
  expect(clock.pending()).toBe(0);
  expect(f.catalog.snapshot.models).toHaveLength(1);
});

test("transport rejects classify as unreachable and carry the underlying cause", async () => {
  const result = await discoverModels(async () => { throw new TypeError("fetch failed: connection refused"); }, base);
  expect(result.models).toEqual([]);
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toContain("Model discovery unavailable (unreachable): fetch failed: connection refused");
  expect(result.diagnostics[0]).toContain("uv-managed");
  expect(result.diagnostics[0]).not.toContain("\n");
});

test("multi-line transport errors collapse into a single-line classified message", async () => {
  const result = await discoverModels(async () => { throw new Error("connect failed\nat socket layer"); }, base);
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toContain("Model discovery unavailable (unreachable): connect failed at socket layer");
  expect(result.diagnostics[0]).not.toContain("\n");
});

test.each([401, 403])("upstream %s classifies as unauthorized keeping the existing guidance", async status => {
  const result = await discoverModels(async () => new Response(null, { status }), base);
  expect(result.models).toEqual([]);
  expect(result.diagnostics).toEqual(["[unauthorized] Model discovery was not authorized; reconnect Vibe OIDC and verify account model access."]);
});

test.each([302, 500])("upstream %s classifies as unreachable keeping the existing guidance", async status => {
  const result = await discoverModels(async () => new Response(null, { status }), base);
  expect(result.diagnostics).toEqual(["[unreachable] Model discovery failed upstream; retry explicitly and verify the configured audience."]);
});

test("non-array payload data classifies as invalid keeping the existing guidance", async () => {
  const result = await discoverModels(async () => Response.json({ data: {} }), base);
  expect(result.models).toEqual([]);
  expect(result.diagnostics).toEqual(["[invalid] Invalid model discovery/configuration data; verify the upstream models response and options.modelMetadata object."]);
});

test("undecodable upstream JSON classifies as invalid without echoing the body", async () => {
  const result = await discoverModels(async () => new Response("SECRET malformed JSON"), base);
  expect(result.models).toEqual([]);
  expect(result.diagnostics.join()).toContain("Model discovery unavailable (invalid)");
  expect(result.diagnostics.join()).toContain("uv-managed");
  expect(result.diagnostics.join()).not.toContain("SECRET");
});

test("catalog reports the classified unreachable diagnostic and stays usable", async () => {
  const f = catalogFixture();
  f.connect();
  f.respond(async () => { throw new TypeError("fetch failed: connection refused"); });
  await f.catalog.refresh();
  expect(f.messages.join()).toContain("Model discovery unavailable (unreachable): fetch failed: connection refused");
  expect(f.messages.join()).not.toContain("\n");
  expect(f.catalog.snapshot.models).toEqual([]);
  f.respond(async () => Response.json({ data: [{ id: "m", ...metadata }] }));
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
});

test("sign-in failures keep the provider registered with the existing sign-in diagnostic", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toHaveLength(1);
  f.signedOut();
  await f.catalog.refresh();
  expect(f.messages.join()).toContain("Model discovery requires current Vibe OIDC sign-in matching the configured audience; connect using Vibe OIDC.");
  expect(f.catalog.snapshot.models).toEqual([]);
  f.signedOut(false);
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models.map(model => String(model.id))).toEqual(["m"]);
});

test("helper-unavailable failures keep the provider registered with the existing unavailable diagnostic", async () => {
  const f = catalogFixture();
  f.connect();
  f.failHelper();
  await f.catalog.refresh();
  expect(f.messages.join()).toContain("Model catalog unavailable; verify the installed uv-managed helper, compatible OpenCode V2/bridge versions and Vibe OIDC connection, then retry.");
  expect(f.messages.join()).not.toContain("SECRET");
  expect(f.catalog.snapshot.models).toEqual([]);
  expect(f.requests).toEqual([]);
});

const pendingDiscovery = "Model discovery pending; provider registered with an empty model list until the first successful discovery.";

test("pending-models diagnostic reports once at construction before any refresh", () => {
  const f = catalogFixture();
  expect(f.messages).toEqual([pendingDiscovery]);
  expect(f.catalog.snapshot).toEqual({ models: [] });
  expect(f.catalog.snapshot).toEqual({ models: [] });
  expect(f.messages).toEqual([pendingDiscovery]);
});

test("failed attempts keep the pending-models diagnostic present without duplicating it", async () => {
  const f = catalogFixture();
  f.connect();
  f.failHelper();
  await f.catalog.refresh();
  expect(f.messages.join()).toContain("uv-managed");
  f.failHelper(false);
  f.respond(async () => new Response(null, { status: 401 }));
  await f.catalog.refresh();
  expect(f.messages.join()).toContain("unauthorized");
  expect(f.messages.filter(message => message === pendingDiscovery)).toHaveLength(1);
  expect(f.catalog.snapshot.models).toEqual([]);
});

test("timed-out attempts do not duplicate the pending-models diagnostic", async () => {
  const clock = fakeClock();
  const f = catalogFixture({ deadlineMs: 1_000, timer: clock });
  f.connect();
  let release!: () => void;
  f.respond(async () => { await new Promise<void>(resolve => { release = resolve; }); return Response.json({ data: [{ id: "stale", ...metadata }] }); });
  const stalled = f.catalog.refresh();
  await flushUntil(() => Boolean(release), "gated operation starts");
  clock.fire();
  release();
  await waitFor(stalled, "stalled refresh settles");
  expect(f.messages.join()).toContain("timed out");
  expect(f.messages.filter(message => message === pendingDiscovery)).toHaveLength(1);
});

test("pending-models diagnostic is not re-reported after a publish and later invalidation", async () => {
  const f = catalogFixture();
  f.connect();
  await f.catalog.refresh();
  expect(f.catalog.snapshot.models).toHaveLength(1);
  f.signedOut();
  await f.catalog.refresh();
  expect(f.catalog.snapshot).toEqual({ models: [] });
  expect(f.messages.filter(message => message === pendingDiscovery)).toHaveLength(1);
});
