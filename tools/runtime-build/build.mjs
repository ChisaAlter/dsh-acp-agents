import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import {
  VENDORED_PACKAGES,
  extractBundledPackagesFromMetafile,
  verifyThirdPartyNotices,
} from "./notices-check.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dir, "../..");
const outdir = path.resolve(repoRoot, "lib/vendor");
const sourceRoot = path.join(dir, "upstream");
const noticesPath = path.join(repoRoot, "THIRD_PARTY_NOTICES.md");
const lockfilePath = path.join(dir, "package-lock.json");
const checkMode = process.argv.includes("--check");

function ensureVendoredLinks() {
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const pkg of VENDORED_PACKAGES) {
    const link = path.join(dir, "node_modules", pkg);
    const target = path.join(sourceRoot, "packages", pkg.replace(/^@t3tools\//, ""));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    let needsCreate = true;
    try {
      const stat = fs.lstatSync(link);
      if (stat.isSymbolicLink()) {
        const currentTarget = path.resolve(path.dirname(link), fs.readlinkSync(link));
        if (currentTarget === path.resolve(target) && fs.existsSync(link)) {
          needsCreate = false;
        } else {
          fs.unlinkSync(link);
        }
      } else {
        throw new Error(`Expected symlink/junction at ${link}, found non-link entry.`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (needsCreate) {
      fs.symlinkSync(target, link, linkType);
    }
  }
}

ensureVendoredLinks();

const shared = {
  absWorkingDir: dir,
  bundle: true,
  platform: "node",
  target: "node22",
  sourcemap: false,
  legalComments: "eof",
  logLevel: checkMode ? "silent" : "info",
  write: false,
  metafile: true,
  // Vendored packages keep .ts extension imports; esbuild resolves them natively.
  // Node/Electron builtins stay external by platform=node.
  // Route the snapshot's bare imports to the build-time dependencies.
  nodePaths: [path.join(dir, "node_modules")],
  external: ["node-pty", "fsevents"],
  define: {
    // CJS output lacks import.meta; Vendored sources only use it for optional
    // module resolution paths — keep a file-scoped value available.
    "import.meta.url": "__runtimeImportMetaUrl",
    "import.meta.dirname": "__runtimeImportMetaDir",
  },
  banner: {
    js: 'const __runtimeImportMetaUrl = require("node:url").pathToFileURL(__filename).href; const __runtimeImportMetaDir = __dirname;',
  },
};

const targets = [
  { entry: path.join(dir, "entry.ts"), out: path.join(outdir, "agent-runtime.cjs") },
  { entry: path.join(dir, "bridge-entry.ts"), out: path.join(outdir, "mcp-bridge.cjs") },
];

const builtOutputs = [];
const metafiles = [];
for (const target of targets) {
  const result = await esbuild.build({
    ...shared,
    entryPoints: [target.entry],
    format: "cjs",
  });
  const text = result.outputFiles?.[0]?.text;
  if (!text) {
    throw new Error(`esbuild produced no output for ${target.entry}`);
  }
  if (!result.metafile) {
    throw new Error(`esbuild produced no metafile for ${target.entry}`);
  }
  metafiles.push(result.metafile);
  builtOutputs.push({ out: target.out, text: text.replace(/\r\n/g, "\n") });
}

if (!fs.existsSync(noticesPath)) {
  throw new Error(`Missing THIRD_PARTY_NOTICES.md at ${noticesPath}`);
}
const noticesText = fs.readFileSync(noticesPath, "utf8");
const lockfile = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
const bundledEntries = extractBundledPackagesFromMetafile(metafiles, VENDORED_PACKAGES);
const verifiedPkgs = verifyThirdPartyNotices({ noticesText, lockfile, bundledEntries });

if (checkMode) {
  const drifts = [];
  for (const { out, text } of builtOutputs) {
    if (!fs.existsSync(out)) {
      drifts.push(`${path.relative(repoRoot, out)}: missing on disk`);
      continue;
    }
    const existing = fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n");
    if (existing !== text) {
      const a = existing.split("\n");
      const b = text.split("\n");
      let firstLine = 1;
      for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        if (a[i] !== b[i]) {
          firstLine = i + 1;
          break;
        }
      }
      drifts.push(`${path.relative(repoRoot, out)}: differs starting at line ${firstLine}`);
    }
  }
  if (drifts.length > 0) {
    console.error("ACP runtime bundles are out of sync with tools/runtime-build/:");
    for (const drift of drifts) console.error(`  - ${drift}`);
    process.exit(1);
  }
  console.log(
    `ACP runtime bundles verified (${builtOutputs.length} bundles, ${verifiedPkgs.length} third-party notices OK).`,
  );
} else {
  fs.mkdirSync(outdir, { recursive: true });
  for (const { out, text } of builtOutputs) {
    fs.writeFileSync(out, text, "utf8");
  }
  console.log(
    `ACP runtime bundles written to ${outdir} (${verifiedPkgs.length} third-party notices verified).`,
  );
}
