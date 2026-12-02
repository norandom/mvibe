import { Model, Provider } from "@opencode/plugin";
import type { Plugin } from "@opencode/plugin";
import type { StdioBridge } from "./bridge.js";
import type { ProviderFetch } from "./provider.js";
import { variantsFor } from "./thinking.js";

const metadataGuidance = "Some upstream models were omitted: configure options.modelMetadata[upstreamID] with name, capabilities (tools/input/output), positive token limit (context/output), time.released, status and nonnegative cost (input/output/cache.read/cache.write, USD per million tokens).";
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const positiveInt = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value) && value > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(text);

/** Reuse only metadata from the host's canonical Mistral definitions. */
export function metadataFromHostCatalog(models: ReadonlyMap<string, unknown>, configured: unknown): unknown {
  const operator = record(configured);
  if (!operator) return configured;
  const result = new Map<string, unknown>();
  for (const [id, value] of models) {
    const model = record(value);
    if (!model || model.providerID !== "mistral" || model.id !== id || model.modelID !== id) continue;
    const validated = record(mapModel(id, model, undefined));
    if (!validated) continue;
    const metadata: Record<string, unknown> = {};
    for (const field of ["name", "capabilities", "limit", "time", "cost", "status"]) metadata[field] = validated[field];
    result.set(id, metadata);
  }
  for (const [id, value] of Object.entries(operator)) {
    result.set(id, record(value) ? { ...record(result.get(id)), ...record(value) } : value);
  }
  return Object.fromEntries(result);
}
function mapModel(id: string, upstream: Record<string, unknown>, operator: unknown): Model.Info | undefined {
  if (operator !== undefined && !record(operator)) return;
  // Only named metadata fields can cross this boundary: never headers/settings,
  // alternate model/provider IDs, credentials, URLs or arbitrary SDK overlays.
  const source: Record<string, unknown> = {};
  for (const key of ["name", "capabilities", "limit", "time", "cost", "status"]) {
    source[key] = Object.hasOwn(record(operator) ?? {}, key) ? record(operator)![key] : upstream[key];
  }
  const cap = record(source.capabilities), limit = record(source.limit), time = record(source.time);
  if (!text(source.name) || !cap || typeof cap.tools !== "boolean" || !strings(cap.input) || !strings(cap.output) || cap.temperature !== undefined && typeof cap.temperature !== "boolean") return;
  if (!limit || !positiveInt(limit.context) || !positiveInt(limit.output) || limit.output > limit.context || limit.input !== undefined && (!positiveInt(limit.input) || limit.input > limit.context)) return;
  if (!time || !finite(time.released) || typeof source.status !== "string" || !["active", "alpha", "beta", "deprecated"].includes(source.status)) return;
  if (!Array.isArray(source.cost) || source.cost.length === 0) return;
  const costs: Model.Cost[] = [];
  for (const value of source.cost) {
    const cost = record(value), cache = record(cost?.cache), tier = record(cost?.tier);
    if (!cost || !cache || !finite(cost.input) || !finite(cost.output) || !finite(cache.read) || !finite(cache.write)) return;
    if (cost.tier !== undefined && (!tier || tier.type !== "context" || !positiveInt(tier.size))) return;
    costs.push({ input: cost.input as Model.Cost["input"], output: cost.output as Model.Cost["output"], cache: { read: cache.read as Model.Cost["input"], write: cache.write as Model.Cost["input"] }, ...(tier ? { tier: { type: "context" as const, size: tier.size as number } } : {}) });
  }
  return {
    id: Model.ID.make(id), modelID: Model.ID.make(id), providerID: Provider.ID.make("vibe-oidc"), name: source.name,
    capabilities: { tools: cap.tools, input: [...cap.input], output: [...cap.output], ...(typeof cap.temperature === "boolean" ? { temperature: cap.temperature } : {}) },
    limit: { context: limit.context, output: limit.output, ...(typeof limit.input === "number" ? { input: limit.input } : {}) },
    time: { released: time.released }, status: source.status as Model.Info["status"], cost: costs,
    // Variants come only from the curated thinking-level table in thinking.ts
    // (mirroring the Vibe reference's known-model rows); nothing is fabricated
    // and model visibility remains a plugin policy — entitlement comes
    // exclusively from the authenticated upstream inventory.
    variants: variantsFor(id), enabled: true,
  };
}
type Inventory = { entries: Record<string, unknown>[]; incomplete: boolean; diagnostics: string[] };
function mapInventory(inventory: Inventory, metadata: unknown): { models: Model.Info[]; diagnostics: string[] } {
  const configured = record(metadata);
  if (!configured) return { models: [], diagnostics: ["Invalid model discovery/configuration data; verify the upstream models response and options.modelMetadata object."] };
  const models: Model.Info[] = [];
  let incomplete = inventory.incomplete;
  for (const entry of inventory.entries) {
    const id = entry.id as string;
    const model = mapModel(id, entry, Object.hasOwn(configured, id) ? configured[id] : undefined);
    if (model) models.push(model); else incomplete = true;
  }
  return { models, diagnostics: [...inventory.diagnostics, ...(incomplete ? [metadataGuidance] : [])] };
}
/** Single-line, secret-free cause text for a swallowed discovery error. */
function causeOf(error: unknown): string {
  // Parse failures may quote fragments of the upstream body, so they are
  // summarized instead of echoed; transport errors carry no secrets.
  if (error instanceof SyntaxError) return "upstream models response is not valid JSON";
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim();
}
async function discoverInventory(fetch: ProviderFetch, baseURL: string, signal?: AbortSignal): Promise<Inventory> {
  try {
    const response = await fetch(baseURL + "/models", { method: "GET", ...(signal ? { signal } : {}) });
    if (!response.ok) {
      await response.body?.cancel();
      return { entries: [], incomplete: false, diagnostics: [response.status === 401 || response.status === 403 ? "[unauthorized] Model discovery was not authorized; reconnect Vibe OIDC and verify account model access." : "[unreachable] Model discovery failed upstream; retry explicitly and verify the configured audience."] };
    }
    const payload: unknown = await response.json();
    const data = record(payload)?.data;
    if (!Array.isArray(data)) return { entries: [], incomplete: false, diagnostics: ["[invalid] Invalid model discovery/configuration data; verify the upstream models response and options.modelMetadata object."] };
    const entries: Record<string, unknown>[] = []; let incomplete = false;
    const seen = new Set<string>();
    for (const item of data) {
      const entry = record(item);
      if (!entry || !text(entry.id) || seen.has(entry.id)) { incomplete = true; continue; }
      seen.add(entry.id);
      // Retain only authenticated IDs and metadata fields; never credentials,
      // destination settings or SDK overlays from the upstream response.
      const safe: Record<string, unknown> = { id: entry.id };
      for (const field of ["name", "capabilities", "limit", "time", "cost", "status"]) safe[field] = entry[field];
      entries.push(safe);
    }
    return { entries, incomplete, diagnostics: [] };
  } catch (error) {
    // Transport-class failures lead with the failure class and the underlying
    // cause; JSON parse errors are "invalid" and never quote the upstream body.
    return { entries: [], incomplete: false, diagnostics: [`Model discovery unavailable (${error instanceof SyntaxError ? "invalid" : "unreachable"}): ${causeOf(error)}; configure an installed uv-managed mvibe-auth runtime, compatible bridge versions and current Vibe OIDC sign-in, then retry.`] };
  }
}
export async function discoverModels(fetch: ProviderFetch, baseURL: string, metadata: unknown = {}, signal?: AbortSignal): Promise<{ models: Model.Info[]; diagnostics: string[] }> {
  return mapInventory(await discoverInventory(fetch, baseURL, signal), metadata);
}

/** Async work stays outside the host's synchronous provider transform. */
type ConnectionInfo = NonNullable<Awaited<ReturnType<Plugin.Context["integration"]["connection"]["active"]>>>;
/** Timing seam mirroring the `bridge.ts` runtime injection so tests use fake timers. */
export interface CatalogTimer {
  timer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
}
/** Per-attempt discovery deadline; `deadlineMs` defaults to 30 000, values <= 0 disable it (tests only). */
export interface ModelCatalogOptions {
  deadlineMs?: number;
  timer?: CatalogTimer;
}
export function createModelCatalog(input: {
  active: () => Promise<ConnectionInfo | undefined>;
  reload: () => Promise<void>;
  bridge: Pick<StdioBridge, "request">;
  fetch: ProviderFetch;
  baseURL: string;
  metadata: unknown;
  report: (message: string) => void;
} & ModelCatalogOptions) {
  // Pending-models diagnostic, reported before the first successful publish:
  // construction is the earliest seam — it performs no IO, so it can never
  // delay or abandon registration. "Exactly once per catalog instance" means
  // once ever: the report is intentionally not repeated by failed or timed-out
  // attempts, repeated snapshot reads, or a later invalidation that empties a
  // previously published snapshot again.
  input.report("Model discovery pending; provider registered with an empty model list until the first successful discovery.");
  let inventory: Inventory | undefined;
  let sourceConnection: ConnectionInfo | undefined;
  // The host-visible candidate is assigned before reload so a synchronous
  // transform can observe it. Keep a separate last-successfully-published
  // snapshot for rollback; a candidate whose reload is still pending must never
  // become the fallback for a newer failed publication.
  let committedInventory: Inventory | undefined;
  let committedConnection: ConnectionInfo | undefined;
  const metadata = () => typeof input.metadata === "function" ? (input.metadata as () => unknown)() : input.metadata;
  let stateVersion = 0;
  const setState = (nextInventory: Inventory | undefined, nextConnection: ConnectionInfo | undefined) => {
    inventory = nextInventory;
    sourceConnection = nextConnection;
    stateVersion++;
  };
  const clear = () => {
    setState(undefined, undefined);
    // Clear is an account boundary: fail closed immediately, even if the host
    // reload fails or an older publication settles later.
    committedInventory = undefined;
    committedConnection = undefined;
  };
  let generation = 0, closed = false;
  // One close-only signal is shared by every discovery generation. Supersede
  // and deadline detach stale work without cancelling it; close aborts this
  // signal so all already-dispatched fetches stop together.
  const lifetime = new AbortController();
  let supersede: (() => void) | undefined;
  let pending: Promise<void> = Promise.resolve();
  const io: CatalogTimer = input.timer ?? { timer: setTimeout, clearTimer: clearTimeout };
  const deadlineMs = input.deadlineMs ?? 30_000;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const clearDeadline = () => { if (deadline !== undefined) { io.clearTimer(deadline); deadline = undefined; } };
  const key = (connection: ConnectionInfo | undefined) => connection?.type === "credential" ? "credential:" + connection.id : connection ? "env:" + connection.name : undefined;
  type CatalogUpdate =
    | { kind: "clear"; diagnostic?: string }
    | { kind: "replace"; inventory: Inventory; connection: ConnectionInfo; diagnostics: string[] };
  const publish = async (turn: number, update: CatalogUpdate): Promise<void> => {
    if (closed || turn !== generation) return;
    const hadCatalog = inventory !== undefined || sourceConnection !== undefined;
    if (update.kind === "clear") {
      clear();
      if (update.diagnostic) input.report(update.diagnostic);
    } else {
      setState(update.inventory, update.connection);
      for (const message of update.diagnostics) input.report(message);
    }
    const appliedVersion = stateVersion;
    if (update.kind === "clear" && !hadCatalog) return;
    try {
      await input.reload();
      if (!closed && stateVersion === appliedVersion && update.kind === "replace") {
        committedInventory = update.inventory;
        committedConnection = update.connection;
      }
    } catch (error) {
      if (closed) return;
      // A newer publication owns the current state. Never restore an older
      // candidate or account over it. If this is still the latest state,
      // replace failures roll back to the last successfully published catalog;
      // clear failures retry the empty catalog and never resurrect an account.
      if (stateVersion === appliedVersion) {
        if (update.kind === "replace") setState(committedInventory, committedConnection);
        try {
          await input.reload();
        } catch {
          throw error;
        }
      }
      if (!closed && turn === generation) input.report("Model catalog unavailable; verify the installed uv-managed helper, compatible OpenCode V2/bridge versions and Vibe OIDC connection, then retry.");
    }
  };
  async function run() {
      if (closed) return;
      const turn = ++generation;
      clearDeadline();
      // Supersede detaches this generation from its callers, but must not abort
      // the shared close-only signal: StdioBridge treats abort as session-fatal
      // and would reject unrelated inference sharing the helper. Only close()
      // aborts that signal; stale discovery results are discarded by the
      // generation checks below.
      supersede?.();
      const current = lifetime.signal;
      let resolveSuperseded!: () => void;
      const superseded = new Promise<undefined>(resolve => { resolveSuperseded = () => resolve(undefined); });
      supersede = resolveSuperseded;
      let resolveClosed!: () => void;
      const closedRun = new Promise<undefined>(resolve => { resolveClosed = () => resolve(undefined); });
      const onClose = () => resolveClosed();
      lifetime.signal.addEventListener("abort", onClose, { once: true });
      let armed: ReturnType<typeof setTimeout> | undefined;
      let expire: (() => void) | undefined;
      const expired = new Promise<undefined>(resolve => { expire = () => resolve(undefined); });
      const clearOwnDeadline = () => { if (armed !== undefined && deadline === armed) clearDeadline(); };
      const armDeadline = () => {
        clearOwnDeadline();
        if (deadlineMs <= 0) { armed = undefined; return; }
        armed = io.timer(() => {
          if (closed || turn !== generation) return;
          // Deadline covers discovery only. Publication mutates state immediately
          // and uses stateVersion to reject stale rollback; a superseded run stops
          // waiting without aborting the shared helper session. The stale
          // generation discards any late discovery result.
          generation++;
          deadline = undefined;
          expire?.();
          input.report(`Model discovery timed out after ${deadlineMs / 1000}s; kept the last known model list.`);
        }, deadlineMs);
        deadline = armed;
      };
      armDeadline();
      try {
        let connection: ConnectionInfo | undefined;
        let initialDiagnostic: string | undefined;
        try {
          connection = await Promise.race([input.active(), expired, closedRun, superseded]);
        } catch {
          if (turn === generation && !closed) initialDiagnostic = "Model catalog unavailable; verify the installed uv-managed helper, compatible OpenCode V2/bridge versions and Vibe OIDC connection, then retry.";
        }
        if (closed || turn !== generation) return;
        if (!connection) {
          clearOwnDeadline();
          if (inventory !== undefined || sourceConnection !== undefined) {
            await Promise.race([publish(turn, { kind: "clear", ...(initialDiagnostic ? { diagnostic: initialDiagnostic } : {}) }), closedRun, superseded]);
          } else if (initialDiagnostic) {
            input.report(initialDiagnostic);
          }
          return;
        }
        const activeConnection = connection;
        if ((inventory !== undefined || sourceConnection !== undefined) && key(activeConnection) !== key(sourceConnection)) {
          clearOwnDeadline();
          await Promise.race([publish(turn, { kind: "clear" }), closedRun, superseded]);
          if (closed || turn !== generation) return;
          armDeadline();
        }
        const discover = async (): Promise<CatalogUpdate | undefined> => {
          try {
            const status = await input.bridge.request("status", {}, current);
            if (turn !== generation || closed) return;
            if (!status.config_match || !status.signed_in) {
              return { kind: "clear", diagnostic: "Model discovery requires current Vibe OIDC sign-in matching the configured audience; connect using Vibe OIDC." };
            }
            const result = await discoverInventory(input.fetch, input.baseURL, current);
            if (turn !== generation || closed) return;
            const active = await input.active();
            if (turn !== generation || closed) return;
            if (!active || key(active) !== key(activeConnection)) return { kind: "clear" };
            return { kind: "replace", inventory: result, connection: activeConnection, diagnostics: mapInventory(result, metadata()).diagnostics };
          } catch {
            if (turn !== generation || closed) return;
            return { kind: "clear", diagnostic: "Model catalog unavailable; verify the installed uv-managed helper, compatible OpenCode V2/bridge versions and Vibe OIDC connection, then retry." };
          }
        };
        let update: CatalogUpdate | undefined;
        try {
          update = await Promise.race([discover(), expired, closedRun, superseded]);
        } finally {
          clearOwnDeadline();
        }
        if (!update || closed || turn !== generation) return;
        await Promise.race([publish(turn, update), closedRun, superseded]);
      } finally {
        clearOwnDeadline();
        lifetime.signal.removeEventListener("abort", onClose);
        resolveClosed();
        resolveSuperseded();
        if (supersede === resolveSuperseded) supersede = undefined;
      }
  }
  return {
    get snapshot(): { models: readonly Model.Info[]; sourceConnection?: ConnectionInfo } {
      // The host runs transforms lazily. Resolve metadata only after its
      // canonical catalog is available, without doing IO inside the transform.
      return inventory && sourceConnection ? { models: mapInventory(inventory, metadata()).models, sourceConnection } : { models: [] };
    },
    close() {
      if (closed) return;
      closed = true;
      generation++;
      lifetime.abort();
      clearDeadline();
      clear();
    },
    // Account boundary: fail closed immediately (clear the published catalog)
    // and reload before any later discovery, so a profile switch never exposes
    // the previous account's models. Superseding any in-flight refresh is left
    // to the generation check; the reload here is the caller-visible repair.
    async invalidate() {
      if (closed) return;
      generation++;
      clear();
      await input.reload();
    },
    async refresh() {
      if (closed) return;
      pending = run();
      // Setup and event callers wait for the latest generation, including a
      // replacement started while their own request was being superseded. A
      // superseded failure must not reject the caller before that replacement
      // settles; only the latest observed generation's failure is surfaced.
      let observed: Promise<void>;
      let failed: boolean;
      let failure: unknown;
      do {
        observed = pending;
        try {
          await observed;
          failed = false;
        } catch (error) {
          failed = true;
          failure = error;
        }
      } while (!closed && observed !== pending);
      if (failed) throw failure;
    },
  };
}
