export const VENDORED_PACKAGES = [
  "@t3tools/contracts",
  "@t3tools/shared",
  "@t3tools/provider-core",
  "@t3tools/provider-acp",
  "@t3tools/provider-acp-registry",
  "effect-acp",
];

const NODE_MODULES_SEG_RE = /node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//g;
const BUNDLE_COMMENT_PATH_RE = /^\/\/ ([^\r\n]*node_modules\/[^\r\n]+)$/gm;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseBundledPackageFromPath(rawPath, vendoredSet) {
  const normalized = String(rawPath || "").replace(/\\/g, "/");
  const matches = [...normalized.matchAll(NODE_MODULES_SEG_RE)];
  if (matches.length === 0) return null;
  const lastMatch = matches[matches.length - 1];
  const name = lastMatch[1];
  if (vendoredSet.has(name)) return null;

  // Walk backwards across contiguous `node_modules/<pkg>/` segments so nested
  // dependencies resolve to their exact package-lock.json key chain.
  let chainStartIndex = matches.length - 1;
  while (chainStartIndex > 0) {
    const prev = matches[chainStartIndex - 1];
    const curr = matches[chainStartIndex];
    if (prev.index + prev[0].length !== curr.index) break;
    chainStartIndex -= 1;
  }
  const chainStart = matches[chainStartIndex].index;
  const chainEnd = lastMatch.index + lastMatch[0].length - 1;
  const lockfileKey = normalized.slice(chainStart, chainEnd);
  return { name, lockfileKey };
}

function collectSortedEntries(entriesByKey) {
  return [...entriesByKey.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.lockfileKey.localeCompare(b.lockfileKey),
  );
}

/**
 * Extract bundled npm packages and exact package-lock.json key chains from one
 * or more esbuild metafiles.
 */
export function extractBundledPackagesFromMetafile(
  metafiles,
  vendoredPackages = VENDORED_PACKAGES,
) {
  const list = Array.isArray(metafiles) ? metafiles : [metafiles];
  const vendoredSet = new Set(vendoredPackages);
  const entriesByKey = new Map();
  for (const metafile of list) {
    for (const inputPath of Object.keys(metafile?.inputs ?? {})) {
      const parsed = parseBundledPackageFromPath(inputPath, vendoredSet);
      if (parsed && !entriesByKey.has(parsed.lockfileKey)) {
        entriesByKey.set(parsed.lockfileKey, parsed);
      }
    }
  }
  return collectSortedEntries(entriesByKey);
}

/**
 * Extract bundled npm packages and exact package-lock.json key chains from
 * bundle comment lines (`^// ...node_modules/...`).
 */
export function extractBundledPackagesFromBundleText(
  text,
  vendoredPackages = VENDORED_PACKAGES,
) {
  const texts = Array.isArray(text) ? text : [text];
  const vendoredSet = new Set(vendoredPackages);
  const entriesByKey = new Map();
  for (const bundleText of texts) {
    for (const match of String(bundleText || "").matchAll(BUNDLE_COMMENT_PATH_RE)) {
      const parsed = parseBundledPackageFromPath(match[1], vendoredSet);
      if (parsed && !entriesByKey.has(parsed.lockfileKey)) {
        entriesByKey.set(parsed.lockfileKey, parsed);
      }
    }
  }
  return collectSortedEntries(entriesByKey);
}

function parseSummaryTable(noticesText) {
  const lines = noticesText.replace(/\r\n/g, "\n").split("\n");
  const rowsByPkg = new Map();
  let inTable = false;
  let sawDivider = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inTable) {
      if (/^\|\s*Package\s*\|\s*Version\s*\|\s*License\s*\|\s*Copyright\s*\|/i.test(trimmed)) {
        inTable = true;
        sawDivider = false;
      }
      continue;
    }
    if (!trimmed.startsWith("|")) {
      if (rowsByPkg.size > 0 || sawDivider) break;
      continue;
    }
    if (!sawDivider && /^\|\s*:?-{3,}/.test(trimmed)) {
      sawDivider = true;
      continue;
    }
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());
    const pkgMatch = /^`([^`]+)`$/.exec(cells[0] ?? "");
    if (!pkgMatch) continue;
    const pkg = pkgMatch[1];
    const entry = {
      version: cells[1] ?? "",
      license: cells[2] ?? "",
      copyright: cells[3] ?? "",
    };
    const existing = rowsByPkg.get(pkg);
    if (existing) existing.push(entry);
    else rowsByPkg.set(pkg, [entry]);
  }
  return rowsByPkg;
}

function parseNoticeSections(noticesText) {
  const lines = noticesText.replace(/\r\n/g, "\n").split("\n");
  const sectionsByPkg = new Map();
  let current = null;

  const flush = () => {
    if (!current) return;
    const section = {
      heading: current.heading,
      versionsByPkg: current.versionsByPkg,
      body: current.bodyLines.join("\n"),
    };
    for (const pkg of current.packages) {
      const list = sectionsByPkg.get(pkg);
      if (list) list.push(section);
      else sectionsByPkg.set(pkg, [section]);
    }
    current = null;
  };

  for (const line of lines) {
    const h3 = /^###\s+(.+)$/.exec(line);
    if (h3) {
      flush();
      const heading = h3[1];
      const packages = [];
      const versionsByPkg = new Map();
      for (const token of heading.matchAll(/`([^`]+)`(?:\s*\(([^)]+)\))?/g)) {
        packages.push(token[1]);
        if (token[2] !== undefined) {
          versionsByPkg.set(token[1], token[2].trim());
        }
      }
      current = { heading, packages, versionsByPkg, bodyLines: [] };
      continue;
    }
    if (/^#{1,2}\s+/.test(line)) {
      flush();
      continue;
    }
    if (current) {
      current.bodyLines.push(line);
    }
  }
  flush();
  return sectionsByPkg;
}

function sectionComplianceIssues(pkg, lockEntry, section) {
  const issues = [];
  const headingVersion = section.versionsByPkg.get(pkg);
  if (lockEntry?.version && headingVersion && headingVersion !== String(lockEntry.version)) {
    issues.push(
      `### heading version mismatch (expected ${lockEntry.version}, got ${headingVersion})`,
    );
  }
  if (!/^\s*Copyright\b.+$/m.test(section.body)) {
    issues.push(`missing Copyright declaration line inside ### \`${pkg}\` section`);
  }
  const license = String(lockEntry?.license ?? "").trim();
  const normalizedBody = section.body.replace(/\s+/g, " ");
  if (license === "MIT") {
    if (
      !/\bMIT License\b/i.test(section.body) ||
      !/Permission is hereby granted, free of charge/i.test(normalizedBody)
    ) {
      issues.push(`missing MIT license title or grant text inside ### \`${pkg}\` section`);
    }
  } else if (license === "ISC") {
    if (
      !/\bISC License\b/i.test(section.body) ||
      !/Permission to use, copy, modify, and\/or distribute/i.test(normalizedBody)
    ) {
      issues.push(`missing ISC license title or grant text inside ### \`${pkg}\` section`);
    }
  } else if (license) {
    const tokenRe = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(license)}(?:$|[^A-Za-z0-9_-])`);
    if (!tokenRe.test(section.body)) {
      issues.push(`missing license "${license}" inside ### \`${pkg}\` section`);
    }
  }
  return issues;
}

/**
 * Per-package verification that THIRD_PARTY_NOTICES.md covers every bundled
 * package in both the top summary table (with matching lockfile version) and
 * a dedicated `###` section containing Copyright + full license text.
 */
export function verifyThirdPartyNotices({ noticesText, lockfile, bundledEntries }) {
  if (typeof noticesText !== "string" || noticesText.trim().length === 0) {
    throw new Error("THIRD_PARTY_NOTICES.md is missing or empty.");
  }
  const summaryRows = parseSummaryTable(noticesText);
  const sectionsByPkg = parseNoticeSections(noticesText);
  const missing = [];

  for (const rawEntry of bundledEntries ?? []) {
    const pkg = typeof rawEntry === "string" ? rawEntry : rawEntry.name;
    const lockfileKey = typeof rawEntry === "string" ? `node_modules/${rawEntry}` : rawEntry.lockfileKey;
    const lockEntry = lockfile?.packages?.[lockfileKey];
    if (!lockEntry) {
      missing.push(`${pkg} (${lockfileKey}: missing entry in package-lock.json)`);
      continue;
    }

    const rows = summaryRows.get(pkg) ?? [];
    if (rows.length === 0) {
      missing.push(`${pkg} (summary table row \`${pkg}\` missing in THIRD_PARTY_NOTICES.md)`);
    } else {
      const versionMatches = rows.some((row) => row.version === String(lockEntry.version ?? ""));
      if (!versionMatches) {
        missing.push(
          `${pkg} (summary table version mismatch: expected ${lockEntry.version}, got ${rows.map((r) => r.version || "<empty>").join(", ")})`,
        );
      } else if (lockEntry.license) {
        const licenseMatches = rows.some(
          (row) =>
            row.version === String(lockEntry.version ?? "") &&
            row.license === String(lockEntry.license),
        );
        if (!licenseMatches) {
          missing.push(`${pkg} (summary table license mismatch: expected ${lockEntry.license})`);
        }
      }
    }

    const sections = sectionsByPkg.get(pkg) ?? [];
    if (sections.length === 0) {
      missing.push(`${pkg} (### section containing \`${pkg}\` missing in THIRD_PARTY_NOTICES.md)`);
    } else {
      const perSectionIssues = sections.map((section) =>
        sectionComplianceIssues(pkg, lockEntry, section),
      );
      if (!perSectionIssues.some((issues) => issues.length === 0)) {
        missing.push(`${pkg} (${perSectionIssues[0].join("; ")})`);
      }
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `THIRD_PARTY_NOTICES.md is incomplete for statically bundled packages:\n  - ${missing.join("\n  - ")}`,
    );
  }
  return bundledEntries;
}
