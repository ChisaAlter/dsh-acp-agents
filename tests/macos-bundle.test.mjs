import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { macAppBundleBinDirs, resolveCommandBinary } from '../lib/presets.js';

function makeApp(root, appName, vendor, tool, binaryName) {
  const binDir = path.join(root, appName, 'Contents', 'Resources', 'app', 'extensions', vendor, tool, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const binary = path.join(binDir, binaryName);
  fs.writeFileSync(binary, '#!/bin/sh\n');
  fs.chmodSync(binary, 0o755);
  return binDir;
}

test('macAppBundleBinDirs finds CLI bin dirs inside .app bundles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-mac-apps-'));
  try {
    const binDir = makeApp(root, 'Devin.app', 'windsurf', 'devin', 'devin');
    fs.mkdirSync(path.join(root, 'PlainFolder'), { recursive: true });
    fs.mkdirSync(path.join(root, 'NoBin.app', 'Contents', 'Resources', 'app', 'extensions', 'vendor', 'tool'), { recursive: true });
    const dirs = macAppBundleBinDirs([root]);
    assert.deepEqual(dirs, [binDir]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveCommandBinary falls back to .app bundles on macOS', { skip: process.platform !== 'darwin' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-mac-home-'));
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  try {
    const name = `acp-bundle-probe-${process.pid}`;
    makeApp(path.join(home, 'Applications'), 'Probe.app', 'vendor', 'tool', name);
    process.env.HOME = home;
    process.env.PATH = '';
    assert.equal(resolveCommandBinary(name, { PATH: '' }), path.join(home, 'Applications', 'Probe.app', 'Contents', 'Resources', 'app', 'extensions', 'vendor', 'tool', 'bin', name));
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
