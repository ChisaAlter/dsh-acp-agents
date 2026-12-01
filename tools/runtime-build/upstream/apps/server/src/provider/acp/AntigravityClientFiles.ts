import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

/** The agent requests permission for every write; check only path containment here. */
const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const WIN32_UNC_OR_DEVICE_RE = /^(?:[\\/]{2}|[\\/][?.][\\/])/;
const WIN32_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;

function win32UncOrDevicePrefix(rawPath: string): string | null {
  if (!WIN32_UNC_OR_DEVICE_RE.test(rawPath)) return null;
  const normalized = rawPath.replace(/\//g, "\\").toLowerCase();
  const deviceMatch = /^(\\?\\[?.]\\)(.*)$/.exec(normalized);
  if (deviceMatch) {
    const prefixHead = deviceMatch[1]!;
    const rest = deviceMatch[2]!;
    if (rest.startsWith("unc\\")) {
      const uncParts = rest.slice(4).split("\\").filter(Boolean);
      return uncParts.length >= 2 ? `${prefixHead}unc\\${uncParts[0]}\\${uncParts[1]}` : null;
    }
    const firstSeg = rest.split("\\").find(Boolean);
    return firstSeg ? `${prefixHead}${firstSeg}` : null;
  }
  const uncMatch = /^\\\\([^\\]+)\\([^\\]+)/.exec(normalized);
  return uncMatch ? `\\\\${uncMatch[1]}\\${uncMatch[2]}` : null;
}

function hasAllowedWin32UncPrefix(
  targetPath: string,
  allowedRoots: ReadonlyArray<string>,
): boolean {
  const prefix = win32UncOrDevicePrefix(targetPath);
  if (prefix === null) return false;
  return allowedRoots.some((root) => win32UncOrDevicePrefix(root) === prefix);
}

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly requestPath: string;
    readonly baseCwd?: string | undefined;
  }) {
    const { path } = input;
    const outside = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.requestPath}' is outside the session workspace.`,
    );
    if (input.requestPath.includes("\0") || input.allowedRoots.length === 0) {
      return yield* outside;
    }
    if (process.platform === "win32") {
      if (
        WIN32_UNC_OR_DEVICE_RE.test(input.requestPath) &&
        !hasAllowedWin32UncPrefix(input.requestPath, input.allowedRoots)
      ) {
        return yield* outside;
      }
      if (WIN32_DRIVE_RELATIVE_RE.test(input.requestPath)) {
        return yield* outside;
      }
    }
    let resolved: string;
    if (path.isAbsolute(input.requestPath)) {
      resolved = path.resolve(input.requestPath);
    } else {
      const base =
        input.baseCwd && input.baseCwd.trim().length > 0
          ? input.baseCwd
          : input.allowedRoots.find((root) => root.trim().length > 0);
      if (!base || base.includes("\0")) {
        return yield* outside;
      }
      resolved = path.resolve(base, input.requestPath);
    }
    if (
      process.platform === "win32" &&
      WIN32_UNC_OR_DEVICE_RE.test(resolved) &&
      !hasAllowedWin32UncPrefix(resolved, input.allowedRoots)
    ) {
      return yield* outside;
    }
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* input.fileSystem.realPath(candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* input.fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => input.fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outside;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    const roots = yield* Effect.forEach(input.allowedRoots, (root) =>
      input.fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root)),
    );
    if (!roots.some((root) => isInsideRoot(path, root, real))) {
      return yield* outside;
    }
    return real;
  },
);

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly baseCwd?: string | undefined;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    const info = yield* input.fileSystem
      .stat(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.resourceNotFound(
            `File '${input.request.path}' not found.`,
          ),
        ),
      );
    if (info.type !== "File" || Number(info.size) > CLIENT_FILE_MAX_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = yield* input.fileSystem
      .readFile(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.request.path}'.`),
        ),
      );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (line === undefined && limit === undefined) {
      return { content: text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join("\n") };
  },
);

export const writeAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.writeTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly baseCwd?: string | undefined;
    readonly request: EffectAcpSchema.WriteTextFileRequest;
  }): Effect.fn.Return<EffectAcpSchema.WriteTextFileResponse, EffectAcpErrors.AcpError> {
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    yield* input.fileSystem.makeDirectory(input.path.dirname(filePath), { recursive: true }).pipe(
      Effect.andThen(input.fileSystem.writeFileString(filePath, input.request.content)),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.internalError(`Could not write '${input.request.path}'.`),
      ),
    );
    return {};
  },
);
