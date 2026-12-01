// Thin JS facade over vendored ACP packages.
// Every exported function wraps ACP runtime implementations with the Effect bridge —
// no protocol, auth, policy, or session logic is implemented here.

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node-shared/NodeCrypto";
import { FetchHttpClient } from "effect/http";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as AcpRuntimeModel from "@t3tools/provider-acp/server/runtimeModel";
import * as AcpSessionConfig from "@t3tools/provider-acp/server/sessionConfig";
import * as AcpClientPolicy from "@t3tools/provider-acp/server/clientPolicy";
import * as AcpClientTerminals from "@t3tools/provider-acp/server/clientTerminals";
import * as AcpStderr from "@t3tools/provider-acp/server/stderr";
import * as AcpNativeLogging from "@t3tools/provider-acp/server/nativeLogging";
import * as AcpMcpOverAcpBridge from "@t3tools/provider-acp/server/mcpOverAcpBridge";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

// Subpaths absent from package export maps: resolved as direct file paths.
import * as AcpRegistryAuth from "./upstream/packages/provider-acp-registry/src/server/auth.ts";
import * as AcpRegistryAuthenticationState from "./upstream/packages/provider-acp-registry/src/server/authenticationState.ts";
import * as AcpRegistryProbe from "./upstream/packages/provider-acp-registry/src/server/probe.ts";
import * as DevinAcp from "./upstream/packages/provider-acp-registry/src/server/devinAcp.ts";
import * as ClaudeAcp from "./upstream/packages/provider-acp-registry/src/server/claudeAcp.ts";
import * as CopilotAcp from "./upstream/packages/provider-acp-registry/src/server/copilotAcp.ts";
import * as DroidAcp from "./upstream/packages/provider-acp-registry/src/server/droidAcp.ts";
import * as AcpMcpStdioBridge from "./upstream/apps/server/src/mcp/AcpMcpStdioBridge.ts";
import * as AntigravityAuthSupport from "./upstream/apps/server/src/provider/antigravityAuthSupport.ts";
import * as AntigravityClientFiles from "./upstream/apps/server/src/provider/acp/AntigravityClientFiles.ts";
import * as AntigravityProtocol from "./upstream/apps/server/src/provider/acp/AntigravityProtocol.ts";
import * as AntigravityAcpSupport from "./upstream/apps/server/src/provider/acp/AntigravityAcpSupport.ts";

import {
  type AnyEffect, type RunEffectOptions, asPromiseEffect, disposeScopedHandle,
  forkBestEffortStream, getRuntime, run, runCatch, runInScope, setRuntime,
} from "./effect-bridge.ts";
import { disposeAntigravityInstallation } from "./antigravity.ts";

export { parseElicitationForm } from "./upstream/packages/provider-acp/src/server/elicitationForm.ts";
export const modelOptionDescriptors = AcpSessionConfig.acpProviderOptionDescriptors;
export { effect, type RunEffectOptions } from "./effect-bridge.ts";
export {
  type AntigravityAuthConfigInput, type AntigravityManagedExecutable,
  type AntigravityDirs, type AntigravitySessionPlanInput, type AntigravitySessionPlan,
  type CreateAntigravityAuthInput, type AntigravityAuthHandle,
  antigravityManagedExecutable, antigravityAcquire, antigravityInstanceDirs,
  antigravitySessionOptions, antigravitySessionPlan, createAntigravityAuth, antigravityAuthApi,
} from "./antigravity.ts";

// ---------------------------------------------------------------------------
// Runtime assembly
// ---------------------------------------------------------------------------

export interface AgentRuntimeInit {
  readonly cacheDir: string;
  readonly toolsDir: string;
  readonly registryUrl?: string;
  readonly ptyAdapter?: PtyAdapter.PtyAdapter["Service"];
  readonly paths: {
    readonly cwd: string;
    readonly baseDir: string;
    readonly stateDir: string;
    readonly attachmentsDir: string;
  };
  /** Live provider-instance map for managed-binary reference checks. */
  readonly getProviderInstances?: () => Record<string, { driver: string; config: unknown }>;
}

export async function initAgentRuntime(init: AgentRuntimeInit): Promise<void> {
  if (getRuntime()) return;
  const deps = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);
  // The runtime's host-integration seam; only `settings.withSnapshot` and `paths` are
  // exercised by the ACP registry packages we vendor.
  const settingsSnapshot = () =>
    ({
      providerInstances: init.getProviderInstances?.() ?? {},
    }) as never;
  const providerHostLayer = Layer.succeed(ProviderHost.ProviderHost, {
    paths: {
      cwd: init.paths.cwd,
      baseDir: init.paths.baseDir,
      stateDir: init.paths.stateDir,
      providerStatusCacheDir: init.cacheDir,
      attachmentsDir: init.paths.attachmentsDir,
    },
    settings: {
      get: Effect.sync(settingsSnapshot),
      withSnapshot: (use: (settings: never) => AnyEffect) =>
        Effect.suspend(() => use(settingsSnapshot())),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(true),
    resolveAttachmentPath: () => null,
    credentials: () =>
      Effect.die(new Error("ProviderHost.credentials is not wired in dsh-acp.")),
  } as never);
  const provided = Layer.mergeAll(deps, providerHostLayer);
  const catalogLayer = Layer.effect(
    AcpRegistrySupport.AcpRegistryCatalog,
    AcpRegistrySupport.makeAcpRegistryCatalog({
      cacheDir: init.cacheDir,
      toolsDir: init.toolsDir,
      ...(init.registryUrl === undefined ? {} : { registryUrl: init.registryUrl }),
    }),
  ).pipe(Layer.provide(provided));
  const coordinatorLayer = AcpRegistryRuntimeCoordinator.layer.pipe(Layer.provide(provided));
  const ptyLayer =
    init.ptyAdapter === undefined
      ? Layer.empty
      : Layer.succeed(PtyAdapter.PtyAdapter, init.ptyAdapter);
  setRuntime(
    ManagedRuntime.make(
      Layer.mergeAll(provided, catalogLayer, coordinatorLayer, ptyLayer) as Layer.Layer<
        unknown,
        unknown,
        never
      >,
    ),
  );
}

export async function disposeAgentRuntime(): Promise<void> {
  const current = getRuntime();
  await disposeAntigravityInstallation(current, async () => {
    if (current) await current.dispose();
  });
  if (getRuntime() === current) setRuntime(undefined);
}

// ---------------------------------------------------------------------------
// ACP registry catalog & coordinator
// ---------------------------------------------------------------------------

type CatalogService = AcpRegistrySupport.AcpRegistryCatalog["Service"];
const withCatalog = <A>(use: (svc: CatalogService) => AnyEffect<A>, options?: RunEffectOptions) =>
  runCatch(Effect.flatMap(AcpRegistrySupport.AcpRegistryCatalog, use), options);

export const catalog = {
  search: (input: Parameters<CatalogService["search"]>[0]) => withCatalog((svc) => svc.search(input)),
  inspect: (settings: Parameters<CatalogService["inspect"]>[0], env?: NodeJS.ProcessEnv) =>
    withCatalog((svc) => svc.inspect(settings, env)),
  resolve: (settings: Parameters<CatalogService["resolve"]>[0], cwd: string, env?: NodeJS.ProcessEnv, options?: RunEffectOptions) =>
    withCatalog((svc) => svc.resolve(settings, cwd, env), options),
  prepare: (input: Parameters<CatalogService["prepare"]>[0]) => withCatalog((svc) => svc.prepare(input)),
  uninstallManagedBinary: (input: Parameters<CatalogService["uninstallManagedBinary"]>[0]) =>
    withCatalog((svc) => svc.uninstallManagedBinary(input)),
};

type CoordinatorService = AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"];
const withCoordinator = <A>(use: (coordinator: CoordinatorService) => AnyEffect<A>) =>
  runCatch(Effect.flatMap(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator, use));

export const registryAuthAction = {
  get: (instanceId: string) =>
    withCoordinator((c) => c.getUrlAuthAction(instanceId as never).pipe(Effect.map(Option.getOrNull))),
  accept: (instanceId: string, elicitationId: string) =>
    withCoordinator((c) => c.acceptUrlAuthentication({ instanceId: instanceId as never, elicitationId })),
};

// ---------------------------------------------------------------------------
// Session runtime
// ---------------------------------------------------------------------------

export interface SessionHandle {
  readonly scope: Scope.Closeable;
  readonly service: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly eventsFiber: Fiber.RuntimeFiber<void>;
}

export interface CreateSessionInput {
  readonly options: AcpSessionRuntime.AcpSessionRuntimeOptions;
  readonly onEvent?: (event: AcpSessionRuntime.AcpSessionRuntimeEvent) => void;
  readonly signal?: AbortSignal | undefined;
}

export async function createSession(input: CreateSessionInput): Promise<SessionHandle> {
  const { scope, value: context } = await runInScope(
    () => Layer.build(AcpSessionRuntime.layer(input.options)),
    { signal: input.signal },
  );
  const service = Context.get(context, AcpSessionRuntime.AcpSessionRuntime);
  const eventsFiber = forkBestEffortStream(service.getEvents(), input.onEvent);
  return { scope, service, eventsFiber };
}

export function disposeSession(handle: SessionHandle): Promise<void> {
  return disposeScopedHandle({ scope: handle.scope, fiber: handle.eventsFiber });
}

type SessionService = AcpSessionRuntime.AcpSessionRuntime["Service"];
type SessionHandlerName = Extract<keyof SessionService, `handle${string}`>;
type ActivationOptions = AcpSessionRuntime.AcpSessionActivationOptions;

export function sessionApi(service: SessionService) {
  return {
    initialize: () => runCatch(service.initialize()),
    authenticate: service.authenticate
      ? (methodId: string) => runCatch(service.authenticate!(methodId))
      : undefined,
    start: () => runCatch(service.start()),
    prompt: (
      payload: Parameters<typeof service.prompt>[0],
      options?: Parameters<typeof service.prompt>[1],
    ) => runCatch(service.prompt(payload, options)),
    makeDeferred: <A = void>() => run(Deferred.make<A>()),
    awaitDeferred: <A>(deferred: Deferred.Deferred<A>) => runCatch(Deferred.await(deferred)),
    cancel: () => runCatch(service.cancel),
    setMode: (modeId: string) => runCatch(service.setMode(modeId)),
    setSessionModel: (modelId: string, meta?: unknown) =>
      runCatch(service.setSessionModel(modelId, meta as never)),
    setModel: (model: unknown) => runCatch(service.setModel(model as never)),
    setConfigOption: (
      optionId: string,
      value: string | boolean,
      options?: { allowUnlistedValue?: boolean },
    ) => runCatch(service.setConfigOption(optionId, value, options)),
    loadSession: (id: string, opts?: ActivationOptions) => runCatch(service.loadSession(id, opts)),
    resumeSession: (id: string, opts?: ActivationOptions) => runCatch(service.resumeSession(id, opts)),
    forkSession: (id: string, opts?: ActivationOptions) => runCatch(service.forkSession(id, opts)),
    listSessions: (cursor?: string) => runCatch(service.listSessions(cursor)),
    closeSession: (sessionId?: string) => runCatch(service.closeSession(sessionId)),
    deleteSession: (sessionId: string) => runCatch(service.deleteSession(sessionId)),
    listProviders: () => runCatch(service.listProviders),
    setProvider: (provider: unknown) => runCatch(service.setProvider(provider as never)),
    disableProvider: (providerId: string) => runCatch(service.disableProvider(providerId)),
    logout: () => runCatch(service.logout),
    getModeState: () => runCatch(service.getModeState),
    getConfigOptions: () => runCatch(service.getConfigOptions),
    drainEvents: () => runCatch(service.drainEvents),
    request: (method: string, payload: unknown) => runCatch(service.request(method, payload)),
    notify: (method: string, payload: unknown) => runCatch(service.notify(method, payload)),
    processContainment: service.processContainment,
    terminateProcessGroup: service.terminateProcessGroup
      ? () => runCatch(service.terminateProcessGroup!)
      : undefined,
    // Client-side handlers are settable methods on the service. Each setter
    // returns an Effect — it must be run concurrently or the agent gets Method-not-found.
    assignHandlers: async (
      handlers: Partial<
        Record<SessionHandlerName, (request: never, requestContext?: never) => unknown>
      >,
    ) => {
      const registrations: Array<AnyEffect<unknown>> = [];
      for (const [key, fn] of Object.entries(handlers)) {
        const setter = service[key as keyof typeof service];
        if (typeof setter === "function" && typeof fn === "function") {
          registrations.push(
            (setter as (h: unknown) => AnyEffect<unknown>)(
              (request: unknown, requestContext: unknown) =>
                Effect.promise(async () =>
                  (fn as (r: unknown, c: unknown) => unknown)(request, requestContext),
                ),
            ),
          );
        }
      }
      if (registrations.length > 0) {
        await runCatch(Effect.all(registrations, { concurrency: "unbounded", discard: true }));
      }
    },
  };
}

export type SessionApi = ReturnType<typeof sessionApi>;

// ---------------------------------------------------------------------------
// Auth flow (providerAuthFlow state machine + ACP registry authenticate)
// ---------------------------------------------------------------------------

export interface CreateAuthInput {
  readonly instanceId: string;
  readonly settings: Parameters<
    Parameters<typeof AcpRegistryAuth.makeAcpRegistryAuth>[0]
  >[0]["settings"];
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onChanged?: (authenticated: boolean) => unknown;
  readonly owner?: string;
  readonly stopSessions?: () => Promise<void>;
}

export interface AuthFlowHandle {
  readonly controller: ProviderAuthFlow.ProviderAuthController;
  readonly owner: string;
  readonly scope: Scope.Closeable;
  readonly subscriptionFiber: Fiber.RuntimeFiber<void>;
  readonly stopSessions?: () => Promise<void>;
}

export async function createAuthFlow(
  input: CreateAuthInput,
  onState?: (state: unknown) => void,
): Promise<AuthFlowHandle> {
  const { scope, value: controller } = await runInScope(() =>
    AcpRegistryAuth.makeAcpRegistryAuth({
      // Flow/error wire ids are slugs. Keep persisted auth-state and AGY
      // profile ids unchanged below so existing credentials retain their paths.
      instanceId: input.instanceId.replace(/^dsh:/, "dsh-") as never,
      settings: input.settings,
      cwd: input.cwd,
      environment: input.environment,
      onChanged: (authenticated) => asPromiseEffect(() => input.onChanged?.(authenticated)),
    }),
  );
  const owner = input.owner ?? "dsh-webview";
  const subscriptionFiber = forkBestEffortStream(controller.subscribe(owner), onState);
  return { controller, owner, scope, subscriptionFiber, stopSessions: input.stopSessions };
}

export function authFlowApi(handle: AuthFlowHandle) {
  const { controller, owner } = handle;
  const stopSessions = asPromiseEffect(() => handle.stopSessions?.());
  return {
    credentialBinding: controller.credentialBinding,
    start: (options?: {
      selectedMethodId?: string;
      returnUrl?: string;
      callbackMode?: "server" | "client";
      forceReauthentication?: boolean;
    }) =>
      runCatch(
        controller.start(
          owner,
          stopSessions,
          options?.selectedMethodId,
          options?.returnUrl,
          options?.callbackMode,
          options?.forceReauthentication,
        ),
      ),
    respond: (input: { flowId: string; interactionId: string; response: unknown }) =>
      runCatch(controller.respond(owner, input as never)),
    complete: (input: { flowId: string; callbackUrl: string }) =>
      runCatch(controller.complete(owner, input as never)),
    cancel: (flowId: string) => runCatch(controller.cancel(owner, flowId)),
    logout: () => runCatch(controller.logout(stopSessions)),
    refreshMethods: () => runCatch(controller.refreshMethods),
    invalidate: () => runCatch(controller.invalidate),
    isChangingCredentials: () => runCatch(controller.isChangingCredentials),
    adoptCredentials: (update: AnyEffect<void>) =>
      runCatch(controller.adoptCredentials(update, stopSessions)),
    dispose: () => disposeScopedHandle({ scope: handle.scope, fiber: handle.subscriptionFiber }),
  };
}

export type AuthFlowApi = ReturnType<typeof authFlowApi>;

// ACP runtime driver.ts:522-529 — the confirmed-authentication marker is persisted per
// instance and keyed by a binding hash of command/env/auth settings.
export function makeAuthState(input: {
  readonly cacheDir: string;
  readonly instanceId: string;
  readonly settings: unknown;
  readonly environment: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly processEnvironment: NodeJS.ProcessEnv;
}) {
  return runCatch(
    AcpRegistryAuthenticationState.makeAcpRegistryAuthenticationState({
      cacheDir: input.cacheDir,
      instanceId: input.instanceId as never,
      settings: input.settings as never,
      environment: input.environment as never,
      processEnvironment: input.processEnvironment,
    }),
  ).then((state) => ({
    get: () => runCatch(state.get),
    set: (authenticated: boolean) => runCatch(state.set(authenticated)),
  }));
}

// ---------------------------------------------------------------------------
// MCP injection & Client filesystem
// ---------------------------------------------------------------------------

export interface AcpMcpInjectionInput {
  readonly endpoint: string;
  readonly authorization: string;
  readonly bridgeCommand: string;
  readonly bridgeEntrypoint: string;
}

export function acpMcpInjection(input: AcpMcpInjectionInput) {
  return {
    servers: [
      {
        name: "whaleisle",
        command: input.bridgeCommand,
        args: [input.bridgeEntrypoint, "acp-mcp-bridge"],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "DSH_ACP_MCP_ENDPOINT", value: input.endpoint },
          { name: "DSH_ACP_MCP_AUTHORIZATION", value: input.authorization },
        ],
      },
    ],
    acpServers: [{ type: "acp" as const, name: "whaleisle", serverId: "dsh-acp-agents" }],
    processEnvironment: {
      DSH_ACP_MCP_ENDPOINT: input.endpoint,
      DSH_ACP_MCP_AUTHORIZATION: input.authorization,
      DSH_ACP_MCP_NODE: input.bridgeCommand,
      DSH_ACP_MCP_ENTRYPOINT: input.bridgeEntrypoint,
    },
  };
}

export function clientFileSystem(allowedRoots: ReadonlyArray<string>, baseCwd?: string) {
  const effectiveBaseCwd = baseCwd ?? allowedRoots[0];
  const baseInput = effectiveBaseCwd === undefined ? {} : { baseCwd: effectiveBaseCwd };
  const runStandalone = <A>(eff: AnyEffect<A>) => runCatch(eff, { standalone: true });
  // Pure NodeServices — resolve service values once and execute all operations via runCatch.
  return runStandalone(
    Effect.gen(function* () {
      return { fileSystem: yield* FileSystem.FileSystem, path: yield* Path.Path };
    }).pipe(Effect.provide(NodeServices.layer) as never) as AnyEffect<{
      fileSystem: FileSystem.FileSystem;
      path: Path.Path;
    }>,
  ).then((services) => ({
    readTextFile: (request: { path: string; line?: number | null; limit?: number | null }) =>
      runStandalone(
        AntigravityClientFiles.readAntigravityClientTextFile({
          ...services,
          allowedRoots,
          ...baseInput,
          request: request as never,
        }),
      ),
    writeTextFile: (request: { path: string; content: string }) =>
      runStandalone(
        AntigravityClientFiles.writeAntigravityClientTextFile({
          ...services,
          allowedRoots,
          ...baseInput,
          request: request as never,
        }),
      ),
  }));
}

// ---------------------------------------------------------------------------
// Re-exported ACP runtime helpers for the DSH glue layer
// ---------------------------------------------------------------------------

export const providers = {
  AcpSessionRuntime,
  AcpRuntimeModel,
  AcpSessionConfig,
  AcpClientPolicy,
  AcpClientTerminals,
  AcpStderr,
  AcpNativeLogging,
  AcpMcpOverAcpBridge,
  AcpRegistrySupport,
  AcpRegistryRuntimeCoordinator,
  AcpRegistryAuth,
  AcpRegistryProbe,
  ProviderAuthFlow,
  DevinAcp,
  ClaudeAcp,
  CopilotAcp,
  DroidAcp,
  AcpMcpStdioBridge,
  AntigravityAuthSupport,
  AntigravityProtocol,
  AntigravityAcpSupport,
};

const agentSessionUpdateNormalizers: Record<string, (notification: never) => never> = {
  devin: DevinAcp.normalizeDevinSessionUpdate as never,
};

export function sessionUpdateNormalizerFor(
  agentId: string,
): ((notification: never) => never) | undefined {
  return agentSessionUpdateNormalizers[agentId];
}
