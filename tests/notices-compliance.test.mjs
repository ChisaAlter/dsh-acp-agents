import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VENDORED_PACKAGES,
  extractBundledPackagesFromBundleText,
  extractBundledPackagesFromMetafile,
  verifyThirdPartyNotices,
} from '../tools/runtime-build/notices-check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const noticesPath = path.join(repoRoot, 'THIRD_PARTY_NOTICES.md');
const lockfilePath = path.join(repoRoot, 'tools', 'runtime-build', 'package-lock.json');
const vendorBundles = [
  path.join(repoRoot, 'lib', 'vendor', 'agent-runtime.cjs'),
  path.join(repoRoot, 'lib', 'vendor', 'mcp-bridge.cjs'),
];

test('THIRD_PARTY_NOTICES.md covers every third-party package statically bundled in lib/vendor/*.cjs', () => {
  const noticesText = fs.readFileSync(noticesPath, 'utf8');
  const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
  const entriesByKey = new Map();

  for (const bundlePath of vendorBundles) {
    assert.ok(fs.existsSync(bundlePath), `Missing vendor bundle: ${bundlePath}`);
    const bundleText = fs.readFileSync(bundlePath, 'utf8');
    const entries = extractBundledPackagesFromBundleText(bundleText, VENDORED_PACKAGES);
    assert.ok(entries.length > 0, `Expected bundled packages to be detectable in ${path.basename(bundlePath)}`);
    for (const entry of entries) {
      entriesByKey.set(entry.lockfileKey, entry);
    }
  }

  const bundledEntries = [...entriesByKey.values()];
  const verified = verifyThirdPartyNotices({ noticesText, lockfile, bundledEntries });
  assert.ok(verified.length >= 7);
});

test('notices-check detects nested node_modules dependencies in both bundle comments and metafiles', () => {
  const nestedBundle = '// ../node_modules/foo/node_modules/bar-evil/index.js\nconsole.log(1);\n';
  assert.deepEqual(extractBundledPackagesFromBundleText(nestedBundle), [
    { name: 'bar-evil', lockfileKey: 'node_modules/foo/node_modules/bar-evil' },
  ]);

  const nestedMetafile = {
    inputs: {
      '../node_modules/foo/node_modules/bar-evil/index.js': { bytes: 10 },
      'node_modules/@t3tools/shared/src/ok.ts': { bytes: 10 },
    },
  };
  assert.deepEqual(extractBundledPackagesFromMetafile([nestedMetafile]), [
    { name: 'bar-evil', lockfileKey: 'node_modules/foo/node_modules/bar-evil' },
  ]);
});

test('notices-check rejects packages missing independent version, section, copyright, or license text even when T3 Code MIT text is present', () => {
  const baseNotices = fs.readFileSync(noticesPath, 'utf8');
  const lockfile = {
    packages: {
      'node_modules/new-pkg': { version: '1.2.3', license: 'MIT' },
    },
  };
  const bundledEntries = [{ name: 'new-pkg', lockfileKey: 'node_modules/new-pkg' }];

  // 1) Completely missing from notices (despite T3 Code MIT section at the top)
  assert.throws(
    () => verifyThirdPartyNotices({ noticesText: baseNotices, lockfile, bundledEntries }),
    /new-pkg/,
  );

  // 2) Present in summary table with mismatched/empty version + present ### section, missing version match
  const wrongVersionNotices = `${baseNotices.replace(
    '| `yaml` | 2.8.3 | ISC | Copyright Eemeli Aro <eemeli@gmail.com> |',
    '| `yaml` | 2.8.3 | ISC | Copyright Eemeli Aro <eemeli@gmail.com> |\n| `new-pkg` | 0.0.1 | MIT | Copyright (c) 2026 Example |',
  )}\n\n### \`new-pkg\` (1.2.3)\n\n\`\`\`text\nMIT License\n\nCopyright (c) 2026 Example\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n\`\`\`\n`;
  assert.throws(
    () => verifyThirdPartyNotices({ noticesText: wrongVersionNotices, lockfile, bundledEntries }),
    /version mismatch/,
  );

  // 3) Present in summary table with exact version, but missing ### section
  const missingSectionNotices = baseNotices.replace(
    '| `yaml` | 2.8.3 | ISC | Copyright Eemeli Aro <eemeli@gmail.com> |',
    '| `yaml` | 2.8.3 | ISC | Copyright Eemeli Aro <eemeli@gmail.com> |\n| `new-pkg` | 1.2.3 | MIT | Copyright (c) 2026 Example |',
  );
  assert.throws(
    () => verifyThirdPartyNotices({ noticesText: missingSectionNotices, lockfile, bundledEntries }),
    /### section/,
  );

  // 4) Summary table + ### section present, but missing Copyright line inside ### section
  const missingCopyrightNotices = `${missingSectionNotices}\n\n### \`new-pkg\` (1.2.3)\n\n\`\`\`text\nMIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n\`\`\`\n`;
  assert.throws(
    () => verifyThirdPartyNotices({ noticesText: missingCopyrightNotices, lockfile, bundledEntries }),
    /Copyright/,
  );

  // 5) Summary table + ### section + Copyright present, but missing MIT license body inside ### section (top T3 Code MIT must not satisfy it)
  const missingLicenseBodyNotices = `${missingSectionNotices}\n\n### \`new-pkg\` (1.2.3)\n\n\`\`\`text\nCopyright (c) 2026 Example\n\`\`\`\n`;
  assert.throws(
    () => verifyThirdPartyNotices({ noticesText: missingLicenseBodyNotices, lockfile, bundledEntries }),
    /MIT license/,
  );
});

test('notices-check does not allow pend to falsely pass via the substring "independent"', () => {
  const realNotices = fs.readFileSync(noticesPath, 'utf8');
  const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
  const strippedPend = realNotices
    .replace('| `pend` | 1.2.0 | MIT | Copyright (c) 2014 Andrew Kelley |\n', '')
    .replace(/### `pend` \(1\.2\.0\)[\s\S]*?(?=### `yaml`)/, '');
  const withIndependentProse = `${strippedPend}\n\nNote: this bundle is completely independent.\n`;

  assert.throws(
    () =>
      verifyThirdPartyNotices({
        noticesText: withIndependentProse,
        lockfile,
        bundledEntries: [{ name: 'pend', lockfileKey: 'node_modules/pend' }],
      }),
    /pend/,
  );
});
