// Shared Effect runtime bridge and scope/stream lifecycle helpers for the ACP runtime facade.

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as NodeCrypto from "@effect/platform-node-shared/NodeCrypto";
import * as EffectCrypto from "effect/Crypto";

export type AnyEffect<A = unknown> = Effect.Effect<A, unknown, unknown>;
export type AgentManagedRuntime = ManagedRuntime.ManagedRuntime<unknown, unknown>;

let runtime: AgentManagedRuntime | undefined;

export function getRuntime(): AgentManagedRuntime | undefined {
  return runtime;
}

export function setRuntime(next: AgentManagedRuntime | undefined): void {
  runtime = next;
}

export function rt(): AgentManagedRuntime {
  if (!runtime) throw new Error("initAgentRuntime() has not been called.");
  return runtime;
}

export interface RunEffectOptions {
  readonly signal?: AbortSignal | undefined;
}

export interface RunCatchOptions extends RunEffectOptions {
  readonly standalone?: boolean | undefined;
}

export const run = <A>(effectToRun: AnyEffect<A>, options?: RunCatchOptions): Promise<A> => {
  const runOpts = options?.signal ? { signal: options.signal } : undefined;
  if (options?.standalone) {
    return runtime
      ? runtime.runPromise(effectToRun as Effect.Effect<A, never, never>, runOpts)
      : Effect.runPromise(effectToRun as Effect.Effect<A, never, never>, runOpts);
  }
  return rt().runPromise(effectToRun as Effect.Effect<A, never, never>, runOpts);
};

export const runScoped = <A>(effectToRun: AnyEffect<A>, options?: RunCatchOptions): Promise<A> =>
  run(Effect.scoped(effectToRun) as AnyEffect<A>, options);

export function squashError(error: unknown): Error {
  if (error instanceof Error) return error;
  const squashed = Cause.squash(error as Cause.Cause<unknown>);
  return squashed instanceof Error ? squashed : new Error(String(squashed));
}

export async function runCatch<A>(
  effectToRun: AnyEffect<A>,
  options?: RunCatchOptions,
): Promise<A> {
  try {
    return await run(effectToRun, options);
  } catch (error) {
    throw squashError(error);
  }
}

// Effect finalizers run inside the runtime; plain callbacks wrap them.
export const asEffect = (fn: () => unknown): Effect.Effect<void> => Effect.sync(fn);
export const asPromiseEffect = (fn: () => unknown) =>
  Effect.promise(async () => {
    await fn();
  });

/** Run an effect inside a fresh closeable scope, closing the scope if construction fails. */
export async function runInScope<A>(
  buildEffect: (scope: Scope.Closeable) => AnyEffect<A>,
  options?: RunEffectOptions,
): Promise<{ readonly scope: Scope.Closeable; readonly value: A }> {
  const scope = await run(Scope.make(), options);
  try {
    const value = await runCatch(
      buildEffect(scope).pipe(Effect.provideService(Scope.Scope, scope)),
      options,
    );
    return { scope, value };
  } catch (error) {
    await run(Scope.close(scope, Exit.void)).catch(() => {});
    throw error;
  }
}

/** Fork a best-effort stream consumer whose callback errors never kill event propagation. */
export function forkBestEffortStream<A>(
  stream: Stream.Stream<A, unknown, unknown>,
  onItem?: (item: A) => void,
): Fiber.RuntimeFiber<void> {
  return rt().runFork(
    Stream.runForEach(stream, (item) =>
      Effect.sync(() => {
        try {
          onItem?.(item);
        } catch {
          // Listener errors must not kill stream propagation.
        }
      }),
    ) as Effect.Effect<void, never, never>,
  ) as Fiber.RuntimeFiber<void>;
}

/** Interrupt a stream listener fiber and close its owning scope. */
export async function disposeScopedHandle(handle: {
  readonly scope: Scope.Closeable;
  readonly fiber: Fiber.RuntimeFiber<void>;
}): Promise<void> {
  await rt().runPromise(Fiber.interrupt(handle.fiber));
  await runCatch(Scope.close(handle.scope, Exit.void));
}

export const effect = {
  Effect,
  EffectCrypto,
  NodeCrypto,
  Stream,
  Scope,
  Exit,
  Fiber,
  Deferred,
  Option,
  Cause,
  Layer,
  Context,
  run,
  runScoped,
  runCatch,
  asEffect,
  asPromiseEffect,
};
