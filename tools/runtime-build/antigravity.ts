// Antigravity — ACP runtime AntigravityDriver.makeRuntime verbatim: per-instance
// isolated profile, sealed spawn env (extendEnv:false), per-process runtime
// temp. Without this path the agent inherits the real GEMINI_HOME and its
// bundled localharness pairs with the user's live Antigravity IDE.

import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as AntigravityAuthSupport from "./upstream/apps/server/src/provider/antigravityAuthSupport.ts";
import * as AntigravityAuth from "./upstream/apps/server/src/provider/AntigravityAuth.ts";
import * as AntigravityInstallation from "./upstream/apps/server/src/provider/AntigravityInstallation.ts";
import * as AntigravityProtocol from "./upstream/apps/server/src/provider/acp/AntigravityProtocol.ts";
import * as AntigravitySessionFiles from "./upstream/apps/server/src/provider/acp/AntigravitySessionFiles.ts";
import {
  type AgentManagedRuntime,
  type AnyEffect,
  asPromiseEffect,
  disposeScopedHandle,
  forkBestEffortStream,
  run,
  runCatch,
  runInScope,
} from "./effect-bridge.ts";

export interface AntigravityAuthConfigInput {
  readonly authMethod: string;
  readonly apiKey?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
}

const antigravityAuthConfig = (input: AntigravityAuthConfigInput) =>
  ({
    authMethod: input.authMethod || "oauth-personal",
    apiKey: input.apiKey || "",
    gcpProject: input.gcpProject || "",
    gcpLocation: input.gcpLocation || "",
  }) as Parameters<typeof AntigravityAuthSupport.prepareAntigravityProfile>[0]["auth"];

const antigravityHarnessName =
  process.platform === "win32" ? "localharness_external.exe" : "localharness_external";

// The managed runtime installer (antigravityRelease.ts): hash-verified
// download from dl.google.com — NOT the ACP registry, whose latest build is a
// different behavior branch. The managed install lives under
// <stateDir>/tools/antigravity-acp/<platform>-<arch>/versions/<sha256>.
let agyInstallationService:
  | { service: AntigravityInstallation.AntigravityInstallationService; scope: Scope.Closeable }
  | undefined;
let agyInstallationPromise:
  | Promise<AntigravityInstallation.AntigravityInstallationService>
  | undefined;

export async function disposeAntigravityInstallation(
  current: AgentManagedRuntime | undefined,
  disposeRuntime: () => Promise<void>,
): Promise<void> {
  const currentAgyPromise = agyInstallationPromise;
  const currentAgyService = agyInstallationService;
  await currentAgyPromise?.catch(() => {});
  if (current && currentAgyService && agyInstallationService === currentAgyService) {
    await current.runPromise(Scope.close(currentAgyService.scope, Exit.void)).catch(() => {});
    if (agyInstallationService === currentAgyService) agyInstallationService = undefined;
  }
  await disposeRuntime();
  if (agyInstallationPromise === currentAgyPromise) agyInstallationPromise = undefined;
}

async function agyInstallation(baseDir: string) {
  if (agyInstallationPromise) return agyInstallationPromise;
  agyInstallationPromise = (async () => {
    if (!agyInstallationService) {
      const { scope, value: service } = await runInScope(
        () =>
          AntigravityInstallation.makeAntigravityInstallation({
            baseDir,
          }) as AnyEffect<AntigravityInstallation.AntigravityInstallationService>,
      );
      agyInstallationService = { service, scope };
    }
    return agyInstallationService.service;
  })();
  try {
    return await agyInstallationPromise;
  } catch (error) {
    agyInstallationPromise = undefined;
    throw error;
  }
}

export interface AntigravityManagedExecutable {
  readonly executablePath: string;
  readonly harnessPath: string | null;
  readonly version: string | null;
  readonly managedVersionDirectory: string | null;
}

/**
 * ACP runtime AntigravityInstallation.resolve — the active pinned release only.
 * `installIfMissing` runs service.start (pinned download + validation) when
 * resolve finds nothing, then resolves again.
 */
export async function antigravityManagedExecutable(input: {
  readonly baseDir: string;
  readonly installIfMissing?: boolean;
  readonly signal?: AbortSignal | undefined;
}): Promise<AntigravityManagedExecutable | null> {
  const runOpts = input.signal ? { signal: input.signal } : undefined;
  const service = await agyInstallation(input.baseDir);
  const resolved = await runCatch(
    service.resolve(undefined, undefined) as AnyEffect<AntigravityManagedExecutable>,
    runOpts,
  ).catch((error) => {
    if (input.signal?.aborted) throw error;
    return null;
  });
  if (resolved) return resolved;
  if (!input.installIfMissing) return null;
  await runCatch(service.start as AnyEffect<unknown>, runOpts);
  // The install forks into the service scope; poll state to a terminal phase.
  const terminal = await runCatch(
    Effect.gen(function* () {
      for (;;) {
        const state = yield* service.state as AnyEffect<{
          phase: string;
          message?: string | null;
        }>;
        if (["succeeded", "failed", "cancelled"].includes(state.phase)) return state;
        yield* Effect.sleep("500 millis");
      }
    }).pipe(Effect.timeout("10 minutes")) as AnyEffect<{
      phase: string;
      message?: string | null;
    }>,
    runOpts,
  );
  if (terminal.phase !== "succeeded") {
    throw new Error(terminal.message || "Antigravity installation did not complete.");
  }
  return runCatch(
    service.resolve(undefined, undefined) as AnyEffect<AntigravityManagedExecutable>,
    runOpts,
  );
}

/** Acquire = resolve + managed-binary lease (held until release()). */
export async function antigravityAcquire(input: {
  readonly baseDir: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly executable: AntigravityManagedExecutable;
  readonly release: () => Promise<void>;
}> {
  const runOpts = input.signal ? { signal: input.signal } : undefined;
  const service = await agyInstallation(input.baseDir);
  const { scope, value: executable } = await runInScope(
    () =>
      service.acquire(undefined, undefined) as AnyEffect<AntigravityManagedExecutable>,
    runOpts,
  );
  return {
    executable,
    release: async () => {
      await runCatch(Scope.close(scope, Exit.void)).catch(() => {});
    },
  };
}

const antigravityExecutableFor = (executablePath: string) =>
  ({
    executablePath,
    harnessPath: /^agy(?:\.exe)?$/i.test(NodePath.basename(executablePath))
      ? null
      : NodePath.join(NodePath.dirname(executablePath), antigravityHarnessName),
    source: "managed",
    version: null,
    managedVersionDirectory: NodePath.dirname(executablePath),
  }) as Parameters<typeof AntigravityAuthSupport.buildAntigravityAcpSpawnInput>[0]["installation"];

export interface AntigravityDirs {
  readonly profile: string;
  readonly runtimeTemp: string;
  readonly tokenPath: string;
}

/** ACP runtime resolveAntigravityInstanceDirectories + the profile's token path. No spawn. */
export async function antigravityInstanceDirs(
  stateDir: string,
  instanceId: string,
  profileDirectory?: string,
): Promise<AntigravityDirs> {
  const dirs = await runCatch(
    AntigravityAuthSupport.resolveAntigravityInstanceDirectories(
      stateDir,
      instanceId as never,
    ) as AnyEffect<{ profile: string; runtimeTemp: string }>,
  );
  return {
    profile: profileDirectory || dirs.profile,
    runtimeTemp: dirs.runtimeTemp,
    tokenPath: NodePath.join(
      profileDirectory || dirs.profile,
      "antigravity-acp",
      "acp_token.json",
    ),
  };
}

/** The AcpSessionRuntime options ACP runtime pins for antigravity (makeAntigravityAcpRuntime). */
export function antigravitySessionOptions(input: {
  readonly authMethod?: string;
  readonly onAuthorizationUrl?: (url: string) => AnyEffect<void>;
}) {
  const authCallbacks = input.onAuthorizationUrl
    ? { onAuthorizationUrl: input.onAuthorizationUrl }
    : {};
  return {
    authMethodId: input.authMethod || "oauth-personal",
    authenticateEagerly: true,
    resumeMethod: "resume" as const,
    cancelBehavior: "wait-for-prompt" as const,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
    },
    transformStdout: AntigravityAuthSupport.makeAntigravityStdoutTransform(authCallbacks),
    onStderr: AntigravityAuthSupport.makeAntigravityStderrHandler(authCallbacks),
    transformSessionUpdate: AntigravityProtocol.normalizeAntigravitySessionUpdate as never,
  };
}

export interface AntigravitySessionPlanInput {
  readonly instanceId: string;
  readonly profileDirectory?: string;
  readonly cwd: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly auth: AntigravityAuthConfigInput;
  readonly stateDir: string;
  readonly userHome?: string;
  readonly executablePath?: string;
  readonly signal?: AbortSignal | undefined;
}

export interface AntigravitySessionPlan {
  readonly spawn: ReturnType<typeof AntigravityAuthSupport.buildAntigravityAcpSpawnInput>;
  readonly profileDirectory: string;
  readonly runtimeTempDirectory: string;
  readonly executable: AntigravityManagedExecutable;
  readonly cleanup: () => Promise<void>;
}

const removeTempDir = (target: string) =>
  runCatch(
    Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
      fileSystem.remove(target, { recursive: true, force: true }),
    ),
  );

/** ACP runtime AntigravityDriver makeRuntime lines 186-253, minus the session layer. */
export async function antigravitySessionPlan(
  input: AntigravitySessionPlanInput,
): Promise<AntigravitySessionPlan> {
  const runOpts = input.signal ? { signal: input.signal } : undefined;
  // installation.acquire — managed runtime (installs on demand).
  const executable = input.executablePath
    ? antigravityExecutableFor(input.executablePath)
    : await antigravityManagedExecutable({
        baseDir: input.stateDir,
        installIfMissing: true,
        signal: input.signal,
      });
  if (!executable) {
    throw new Error("Antigravity installation did not produce a runtime executable.");
  }
  const lease = input.executablePath
    ? { release: async () => {} }
    : await antigravityAcquire({ baseDir: input.stateDir, signal: input.signal });
  let runtimeTempDirectory: string | undefined;
  try {
    const dirs = await antigravityInstanceDirs(
      input.stateDir,
      input.instanceId,
      input.profileDirectory,
    );
    const auth = antigravityAuthConfig(input.auth);
    const profile = await runCatch(
      AntigravityAuthSupport.prepareAntigravityProfile({
        profileDirectory: dirs.profile,
        baseEnv: input.baseEnv,
        auth,
        userHome: input.userHome,
        platform: process.platform,
        tempDirectory: dirs.runtimeTemp,
      } as never),
      runOpts,
    );
    runtimeTempDirectory = await runCatch(
      Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.makeTempDirectory({ directory: profile.tempDirectory, prefix: "run-" }),
      ),
      runOpts,
    );
    const ownedDirectory = runtimeTempDirectory;
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () =>
      (cleanupPromise ??= (async () => {
        try {
          await removeTempDir(ownedDirectory);
        } finally {
          await lease.release();
        }
      })());
    return {
      spawn: AntigravityAuthSupport.buildAntigravityAcpSpawnInput({
        installation: executable as never,
        profile,
        cwd: input.cwd,
        baseEnv: input.baseEnv,
        auth,
        runtimeTempDirectory,
      }),
      profileDirectory: dirs.profile,
      runtimeTempDirectory,
      executable,
      cleanup,
    };
  } catch (error) {
    if (runtimeTempDirectory) await removeTempDir(runtimeTempDirectory).catch(() => {});
    await lease.release();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Antigravity auth — ACP runtime makeAntigravityAuth + makeDisposableRuntime: the flow
// spawns a disposable runtime with a unique temp cwd, captures the Google
// sign-in URL from stdout, and forwards pasted redirect URLs to its loopback.
// ---------------------------------------------------------------------------

export interface CreateAntigravityAuthInput {
  readonly instanceId: string;
  readonly profileDirectory?: string;
  readonly stateDir: string;
  /** Resolves the installed server path (installs on demand) — called lazily at flow start. */
  readonly resolveExecutable: () => Promise<string>;
  readonly auth: AntigravityAuthConfigInput;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly userHome?: string;
  readonly onChanged?: (authenticated: boolean) => unknown;
  readonly stopSessions?: () => Promise<void>;
}

export interface AntigravityAuthHandle {
  readonly controller: {
    start: (owner: string, stop: AnyEffect<void>) => AnyEffect<unknown>;
    complete: (owner: string, input: { flowId: string; callbackUrl: string }) => AnyEffect<unknown>;
    cancel: (owner: string, flowId: string) => AnyEffect<unknown>;
    logout: (stop: AnyEffect<void>) => AnyEffect<unknown>;
    subscribe: (owner: string) => Stream.Stream<unknown>;
    isChangingCredentials?: AnyEffect<boolean>;
  };
  readonly owner: string;
  readonly scope: Scope.Closeable;
  readonly subscriptionFiber: Fiber.RuntimeFiber<void>;
  readonly stopSessions?: () => Promise<void>;
}

export async function createAntigravityAuth(
  input: CreateAntigravityAuthInput,
  onState?: (state: unknown) => void,
): Promise<AntigravityAuthHandle> {
  const auth = antigravityAuthConfig(input.auth);
  const dirs = await antigravityInstanceDirs(
    input.stateDir,
    input.instanceId,
    input.profileDirectory,
  );
  // AntigravityDriver.makeRuntime lines 186-268 + makeDisposableRuntime 270-313.
  const makeRuntime = (rtInput: {
    readonly onAuthorizationUrl?: (url: string) => AnyEffect<void>;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let sessionId: string | undefined;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "dsh-antigravity-setup-",
      });
      yield* Effect.addFinalizer(() =>
        AntigravitySessionFiles.removeAntigravitySessionFiles({
          profileDirectory: dirs.profile,
          sessionId,
          cwd,
        }),
      );
      const executablePath = yield* Effect.promise(() => input.resolveExecutable());
      const profile = yield* AntigravityAuthSupport.prepareAntigravityProfile({
        profileDirectory: dirs.profile,
        baseEnv: input.baseEnv,
        auth,
        userHome: input.userHome,
        platform: process.platform,
        tempDirectory: dirs.runtimeTemp,
      } as never);
      const runtimeTempDirectory = yield* fileSystem.makeTempDirectory({
        directory: profile.tempDirectory,
        prefix: "run-",
      });
      yield* Effect.addFinalizer(() =>
        fileSystem
          .remove(runtimeTempDirectory, { recursive: true, force: true })
          .pipe(Effect.catch(() => Effect.void)),
      );
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          spawn: AntigravityAuthSupport.buildAntigravityAcpSpawnInput({
            installation: antigravityExecutableFor(executablePath),
            profile,
            cwd,
            baseEnv: input.baseEnv,
            auth,
            runtimeTempDirectory,
          }),
          cwd,
          clientInfo: { name: "dsh-acp-setup", version: "0.0.0" },
          mcpServers: [],
          ...antigravitySessionOptions({
            authMethod: auth.authMethod,
            ...(rtInput.onAuthorizationUrl
              ? { onAuthorizationUrl: rtInput.onAuthorizationUrl }
              : {}),
          }),
        } as never),
      );
      const service = Context.get(context, AcpSessionRuntime.AcpSessionRuntime);
      return {
        ...service,
        start: () =>
          service.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = (started as { sessionId?: string }).sessionId;
              }),
            ),
          ),
      };
    });
  const { scope, value: authFlow } = await runInScope(
    () =>
      AntigravityAuth.makeAntigravityAuth({
        instanceId: input.instanceId.replace(/^dsh:/, "dsh-") as never,
        makeRuntime: makeRuntime as never,
        onAuthenticated: () => asPromiseEffect(() => input.onChanged?.(true)),
        onSignedOut: asPromiseEffect(() => input.onChanged?.(false)),
        usesBrowser: AntigravityAuthSupport.antigravityAuthUsesBrowser(auth.authMethod as never),
      }) as AnyEffect<{ controller: AntigravityAuthHandle["controller"] }>,
  );
  const owner = "dsh-webview";
  const subscriptionFiber = forkBestEffortStream(authFlow.controller.subscribe(owner), onState);
  return {
    controller: authFlow.controller,
    owner,
    scope,
    subscriptionFiber,
    stopSessions: input.stopSessions,
  };
}

/** Same surface as authFlowApi; the agy controller has no respond/method probe. */
export function antigravityAuthApi(handle: AntigravityAuthHandle) {
  const stopSessions = asPromiseEffect(() => handle.stopSessions?.());
  return {
    start: () => runCatch(handle.controller.start(handle.owner, stopSessions)),
    respond: () => Promise.resolve(false),
    complete: (input: { flowId: string; callbackUrl: string }) =>
      runCatch(handle.controller.complete(handle.owner, input)),
    cancel: (flowId: string) => runCatch(handle.controller.cancel(handle.owner, flowId)),
    logout: () => runCatch(handle.controller.logout(stopSessions)),
    refreshMethods: () =>
      Promise.resolve({
        methods: [{ id: "oauth-personal", name: "Log in with Google", type: "browser" }],
      }),
    invalidate: () => Promise.resolve(),
    isChangingCredentials: () =>
      handle.controller.isChangingCredentials
        ? runCatch(handle.controller.isChangingCredentials)
        : Promise.resolve(false),
    adoptCredentials: () => Promise.resolve(),
    dispose: () => disposeScopedHandle({ scope: handle.scope, fiber: handle.subscriptionFiber }),
  };
}
