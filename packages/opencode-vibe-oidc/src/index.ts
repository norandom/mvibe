import { Plugin, Provider } from "@opencode/plugin";
import { basename, isAbsolute } from "node:path";
import { BridgeError, StdioBridge } from "./bridge.js";
import type { HelperCommand } from "./bridge.js";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createProviderFetch, providerBaseURL } from "./provider.js";
import { createModelCatalog, metadataFromHostCatalog } from "./models.js";
import { mistralRequestBody } from "./reasoning.js";
import { parseRateLimitOptions, UpstreamGate } from "./rate-limit.js";
import type { RateLimitOptions } from "./rate-limit.js";

import { registerRequestContext } from "./request-context.js";
import { createProfileController, readProfileState } from "./profile.js";

export type RegistrationContext = Pick<Plugin.Context, "provider" | "integration" | "options" | "aisdk" | "event" | "session" | "app">;

/** Optional provider display-name override: non-empty after trim, at most 64 code
 * points and no control characters (mirrors the profile display-name rules). */
function providerNameOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new BridgeError("setup", "Configure providerName as a non-empty string of at most 64 code points with no control characters.");
  const name = value.trim();
  if (name.length === 0 || [...name].length > 64 || /[\p{Cc}]/u.test(name)) throw new BridgeError("setup", "Configure providerName as a non-empty string of at most 64 code points with no control characters.");
  return name;
}

function settings(options: Plugin.Context["options"]): { command: HelperCommand; audience: string; existingVibe: boolean; rateLimit: RateLimitOptions; initialRefreshTimeoutMs: number; providerName: string | undefined } {
  if (options.authSource !== undefined && options.authSource !== "oidc" && options.authSource !== "existing-vibe") throw new BridgeError("setup", "Configure authSource as existing-vibe or oidc.");
  const initialRefreshTimeoutMs = options.initialRefreshTimeoutMs === undefined ? 5_000 : options.initialRefreshTimeoutMs;
  if (!Number.isSafeInteger(initialRefreshTimeoutMs) || initialRefreshTimeoutMs <= 0 || initialRefreshTimeoutMs > 30_000) throw new BridgeError("setup", "Configure initialRefreshTimeoutMs as an integer between 1 and 30000.");
  // Rate-limit pacing and hold bounds (Req 4.7); an invalid field fails setup naming rateLimit.<field> (Req 3.4).
  const rateLimit = parseRateLimitOptions(options.rateLimit);
  const existingVibe = options.authSource === "existing-vibe";
  const value = options.helperCommand;
  const audience = options.audience;
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof audience !== "string" || !audience.trim()) throw new BridgeError("setup");
  const command = value as Record<string, unknown>;
  if (typeof command.executable !== "string" || !Array.isArray(command.args) || !command.args.every((arg: unknown) => typeof arg === "string")) throw new BridgeError("setup");
  const args: string[] = command.args;
  const name = basename(command.executable);
  const uv = /^uv(\.exe)?$/i.test(name);
  if (uv ? args[0] !== "run" || !args.includes("--offline") || !args.includes("--no-sync") : !isAbsolute(command.executable) || !/^python(?:\d+(?:\.\d+)*)?(\.exe)?$/i.test(name) || /windowsapps/i.test(command.executable)) throw new BridgeError("setup");
  if (args.length < 3 || !["-m", "--module"].includes(args.at(-3)!) || args.at(-2) !== "mvibe_auth" || !(args.at(-1) === "bridge" || (existingVibe && args.at(-1) === "bridge-vibe"))) throw new BridgeError("setup", "Configure helperCommand with an installed uv-managed runtime ending in -m mvibe_auth bridge (or bridge-vibe with authSource existing-vibe).");
  const providerName = providerNameOf(options.providerName);
  return { command: { executable: command.executable, args: [...args.slice(0, -1), existingVibe ? "bridge-vibe" : "bridge"] }, audience, existingVibe, rateLimit, initialRefreshTimeoutMs, providerName };
}

/** Registration phases in setup order; a failing phase names itself (3.1). */
type RegistrationPhase = "request-context" | "provider-transform" | "integration-transform" | "aisdk-hook" | "profile";

/** Labeled setup failure: the message names the phase and the underlying error;
 * the original error is attached as `cause` so it is never substituted (3.3). */
function registrationPhaseFailure(phase: RegistrationPhase, error: unknown): BridgeError {
  const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim() || "unknown error";
  const failure = new BridgeError("setup", `Vibe OIDC registration failed in the ${phase} phase (${detail}); install a compatible OpenCode V2 host/plugin pair and configure an installed uv-managed helper runtime.`);
  failure.cause = error;
  return failure;
}

export async function setupVibe(ctx: RegistrationContext) {
  const { command, audience, existingVibe, rateLimit, initialRefreshTimeoutMs, providerName } = settings(ctx.options);
  const baseURL = providerBaseURL(audience);
  const bridge = new StdioBridge({ command, audience });
  const providerID = Provider.ID.make("vibe-oidc");
  const diagnostics = ctx.options.diagnostics === true;
  // One gate per plugin instance: every upstream request (inference and discovery) is
  // paced and held by it; the host keeps retries disabled below (Req 4.4). Hold warnings
  // carry only the model key and the wait, and only when diagnostics are enabled (Req 5.5).
  const gate = new UpstreamGate(rateLimit, diagnostics ? { warn: (key, waitMs) => console.warn(`Vibe OIDC rate limit hold model=${JSON.stringify(key)} wait_ms=${Math.round(waitMs)}`) } : {});
  // Profile metadata is read and polled only in existing-vibe mode; OIDC mode
  // ignores it entirely (no file read, no profile.status round-trip, no polling).
  let catalog: ReturnType<typeof createModelCatalog>;
  const profile = existingVibe ? createProfileController({
    read: () => readProfileState(),
    connected: async () => Boolean(await ctx.integration.connection.active(providerID)),
    status: () => bridge.request("profile.status", {}),
    reload: () => ctx.provider.reload(),
    invalidateCatalog: () => catalog.invalidate(),
    refreshCatalog: () => catalog.refresh(),
    ...(providerName === undefined ? {} : { providerName }),
    initial: readProfileState(),
    report: message => console.warn(message),
  }) : undefined;
  const displayName = (): string => profile?.name() ?? providerName ?? "Mistral-Vibe";
  const fetch = createProviderFetch(bridge, audience, globalThis.fetch, {
    authSource: existingVibe ? "existing-vibe" : "oidc", diagnostics, gate,
    ...(profile ? { profileGuard: () => profile.guard(), profileHint: () => profile.hint() } : {}),
    ...(typeof ctx.options.captureDirectory === "string" ? { captureDirectory: ctx.options.captureDirectory } : {}), captureBody: ctx.options.captureBody === true,
  });
  let hostModels: ReadonlyMap<string, unknown> = new Map();
  catalog = createModelCatalog({ active: () => ctx.integration.connection.active(providerID), reload: () => ctx.provider.reload(), bridge, fetch, baseURL, metadata: () => metadataFromHostCatalog(hostModels, ctx.options.modelMetadata ?? {}), report: message => console.warn(message) });
  const events = new AbortController();
  const registrations: Array<{ dispose(): Promise<void> }> = [];
  let closing: Promise<void> | undefined;
  const cleanup = () => closing ??= (async () => {
    events.abort(); catalog.close();
    // Stop the profile poller and await any in-flight profile.status round-trip
    // before disposing the helper, so teardown cannot interrupt a poll. A stop
    // failure still counts as cleanup failure via the allSettled set.
    const results = profile
      ? [...await Promise.allSettled([profile.stop()]), ...await Promise.allSettled([bridge.dispose(), ...[...registrations].reverse().map(registration => registration.dispose())])]
      : await Promise.allSettled([bridge.dispose(), ...[...registrations].reverse().map(registration => registration.dispose())]);
    if (results.some(result => result.status === "rejected")) throw new BridgeError("cleanup", "Vibe OIDC cleanup failed; restart the provider before retrying.");
  })();
  // Each registration phase labels itself so a setup failure names the failing
  // step and keeps the original error as cause (3.1, 3.3); after the phases
  // complete, phase resets and later failures keep the generic message.
  let phase: RegistrationPhase | undefined = undefined;
  try {
    phase = "request-context";
    registrations.push(await registerRequestContext(ctx, providerID));
    phase = "provider-transform";
    registrations.push(await ctx.provider.transform(editor => {
      hostModels = editor.get?.("mistral")?.models ?? new Map();
      editor.add({ info: { ...Provider.Info.empty(providerID), name: displayName(), activation: "enabled", package: "aisdk:@ai-sdk/openai-compatible" }, ...catalog.snapshot });
    }));
    phase = "integration-transform";
    registrations.push(await ctx.integration.transform(editor => {
      editor.method.update({ integrationID: providerID, method: { id: "vibe-browser", type: "command", label: existingVibe ? "Use existing Vibe login" : "Mistral-Vibe", command: [command.executable, ...command.args.slice(0, -1), existingVibe ? "login-vibe" : "login"] } });
      editor.update(providerID, integration => { integration.name = displayName(); });
    }));
    phase = "aisdk-hook";
    registrations.push(await ctx.aisdk.hook("sdk", async event => {
      event.options.maxRetries = 0;
      event.options.fetch = fetch;
      event.sdk = createOpenAICompatible({ name: "vibe-oidc", baseURL, fetch, transformRequestBody: mistralRequestBody });
    }, { providerID }));
    phase = "profile";
    await profile?.verify();
    phase = undefined;
    const updates = ctx.event.subscribe({ types: ["integration.updated", "credential.updated", "credential.switched"], signal: events.signal });
    void (async () => {
      try {
        for await (const _event of updates) {
          if (events.signal.aborted) break;
          // Do not serialize event consumption behind publication: a host reload
          // can outlive discovery, and the next credential event must be able to
          // start a newer generation that supersedes it.
          void catalog.refresh().catch(() => {
            if (!events.signal.aborted) console.warn("Vibe OIDC catalog refresh failed; waiting for the next credential or connection event.");
          });
        }
      } catch {
        if (!events.signal.aborted) console.warn("Vibe OIDC catalog updates unavailable; verify compatible OpenCode V2 versions and reload the provider.");
      }
    })();
    // Start the profile poller before the initial refresh wait so an account
    // switch is reconciled as soon as the connection publishes.
    profile?.start();
    // Give an already-active connection a bounded chance to publish its initial
    // inventory before the host resolves a configured model. Discovery and host
    // publication can both outlive this budget; after it expires registration
    // still completes, the refresh continues in the background, and later
    // credential events can supersede it. No connection resolves immediately.
    const initialRefresh = catalog.refresh().catch(() => console.warn("Vibe OIDC model catalog refresh failed unexpectedly; provider registration is unaffected; verify compatible OpenCode V2/bridge versions and reload the provider to retry discovery."));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), initialRefreshTimeoutMs); });
    const outcome = await Promise.race([initialRefresh.then(() => "ready" as const), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === "timeout") console.warn(`Vibe OIDC initial model catalog refresh timed out after ${initialRefreshTimeoutMs}ms; provider registration is unaffected, discovery continues in the background.`);
  } catch (error) {
    try { await cleanup(); } catch { /* Report the fixed setup diagnostic below. */ }
    throw phase === undefined ? new BridgeError("setup", "Vibe OIDC registration failed; install a compatible OpenCode V2 host/plugin pair and configure an installed uv-managed helper runtime.") : registrationPhaseFailure(phase, error);
  }
  return cleanup;
}

export default Plugin.define({ id: "vibe-oidc", setup: setupVibe });
