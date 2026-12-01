import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentAuthManager } from '../lib/agent-auth.js';
import { configureRuntimeHost } from '../lib/agent-runtime.js';

const releaseRuntime = configureRuntimeHost({});
after(releaseRuntime);

const manager = new AgentAuthManager({ ctx: null, onAuthChanged: async () => {}, stopSessions: () => {} });

function withEnv(values, run) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
}

async function status(agent) {
  return manager.getAgentAccountStatus(agent, { forceRefresh: true });
}

test('claude CLI credentials count as signed in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-claude-signin-'));
  const agent = {
    id: 'claude-signin-fixture',
    baseAgentId: 'claude-code',
    registryAgentId: 'claude-acp',
    registrySource: 'registry',
    command: '',
    enabled: false,
    env: { CLAUDE_CONFIG_DIR: dir },
  };
  try {
    assert.equal((await status(agent)).authenticated, false);
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r' } }));
    assert.equal((await status(agent)).authenticated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex CLI credentials count as signed in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-codex-signin-'));
  const agent = {
    id: 'codex-signin-fixture',
    baseAgentId: 'codex',
    registryAgentId: 'codex-acp',
    registrySource: 'registry',
    command: '',
    enabled: false,
    env: { CODEX_HOME: dir },
  };
  try {
    assert.equal((await status(agent)).authenticated, false);
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { id_token: 'i', access_token: 'a' } }));
    assert.equal((await status(agent)).authenticated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('devin CLI credentials count as signed in', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-devin-signin-'));
  const agent = {
    id: 'devin-signin-fixture',
    baseAgentId: 'devin',
    registryAgentId: 'devin',
    registrySource: 'registry',
    command: '',
    enabled: false,
    env: {},
  };
  try {
    await withEnv({ HOME: home, XDG_DATA_HOME: undefined }, async () => {
      assert.equal((await status(agent)).authenticated, false);
      const credDir = path.join(home, '.local', 'share', 'devin');
      fs.mkdirSync(credDir, { recursive: true });
      fs.writeFileSync(path.join(credDir, 'credentials.toml'), 'windsurf_api_key = "key"\n');
      assert.equal((await status(agent)).authenticated, true);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
