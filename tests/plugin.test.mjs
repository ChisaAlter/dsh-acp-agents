import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createAcpAgentsManager, conversationPrompt, extractLatestUserPromptBlocks } from '../lib/index.js';
import { resolveActiveDshAgent } from '../lib/llm-adapter.js';
import { saveAgentsConfig } from '../lib/presets.js';
import { runtimeBundle } from '../lib/agent-runtime.js';
import { registerDelegation, DELEGATION_PROVIDER } from '../lib/delegation.js';
import { AcpTurnExecution } from '../lib/acp-turn.js';
import { AcpSessionConnection } from '../lib/acp-session.js';
import { ADD_PROVIDER_CARDS } from '../client-src/utils.js';
import { allowDesktopConfirm } from './confirm-stub.mjs';
import { defineToolStub } from './define-tool-stub.mjs';

function mockPreparedConnection(t) {
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
}

const message = (id, role, text, kind) => ({ id, role, content: [{ type: 'text', text }], ...(kind ? { source: { kind } } : {}) });

test('delegation entries stay compact and preserve child navigation and full diagnostics', () => {
  const source = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const h = (type, props, ...children) => ({ type, props: props || {}, children });
  let loaded;
  vm.runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loaded = factory(name => {
            if (name === 'react') {
              return {
                createElement: h,
                Fragment: 'Fragment',
                useState: value => [typeof value === 'function' ? value() : value, () => {}],
                useEffect() {},
                useLayoutEffect() {},
                useMemo: fn => fn(),
                useCallback: fn => fn,
                useRef: current => ({ current }),
                useId: () => 'delegation-test',
                useSyncExternalStore: (_sub, snapshot) => snapshot(),
              };
            }
            if (name === 'react-dom') return { createPortal: tree => tree };
            if (name === '@deepseek-ai/dsh-client-ui-primitives') {
              return { IconAgentPresetOutlineRegular: 'AgentIcon', StateDot: 'StateDot', IconChevronRightOutlineRegular: 'Chevron' };
            }
            throw new Error(`Unexpected require ${name}`);
          });
        },
      },
    },
    document: { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, body: {} },
    setTimeout,
    clearTimeout,
    console,
  });
  let DelegationRow;
  const ctx = {
    effect() {},
    locale: { register: () => () => {}, bind: () => key => key },
    connection: { rpc: { call: async () => ({}) } },
    slots: {
      inject: (_name, fn) => fn(),
      entriesOfSlot: () => [],
      subscribe: () => () => {},
      register: (spec, component) => {
        if (spec.name === 'conversation.chat.node') DelegationRow = component;
        return () => {};
      },
    },
    uiConversation: { events: { register() {} } },
    uiWorkspace: { openSession() {} },
    inject: (deps, fn) => {
      if (deps.includes('uiConversation')) fn({ ...ctx });
    },
  };
  loaded.apply(ctx);
  const antigravityIcon = ADD_PROVIDER_CARDS.find((card) => card.id === 'antigravity').icon;
  const data = { childId: 'child-compact', agentId: 'antigravity', agentName: 'Antigravity (反重力)', modelName: 'Gemini 4 Carbon (High)', task: 'Review the project', startedAt: Date.now() - 1000 };
  const opened = [];
  const run = (patch = {}) => DelegationRow({ node: { data: { ...data, ...patch } }, openChild: (id) => opened.push(id), t: (key) => key });
  const row = run();
  assert.equal(row.props['data-status'], 'running');
  assert.equal(row.children.length, 1, 'no extra model, preview or diagnostic rows');
  const button = row.children[0];
  assert.equal(button.type, 'button');
  assert.match(button.props.title, /Gemini 4 Carbon/);
  assert.equal(button.children[0].children[0].type, 'img');
  assert.equal(button.children[0].children[0].props.src, antigravityIcon);
  assert.equal(button.children[1].children[0].children[0], 'Antigravity');
  assert.equal(button.children[1].children[1].children[0], 'Gemini 4 Carbon (High)');
  assert.equal(button.children[2].children[0], 'Review the project');
  assert.doesNotMatch(button.props.title, /反重力/);
  assert.equal(data.agentName, 'Antigravity (反重力)', 'presentation must not rename configured agents');
  button.props.onClick();
  assert.deepEqual(opened, ['child-compact']);
  const failed = run({ stopReason: 'error', diagnostic: 'Account cannot use this model', preview: 'old result', endedAt: Date.now() });
  assert.equal(failed.props['data-status'], 'failed');
  assert.equal(failed.children.length, 1);
  assert.equal(failed.children[0].children[2].children[0], 'Account cannot use this model');
  assert.match(failed.children[0].props['aria-label'], /Account cannot use this model/);
  const custom = run({ agentId: 'custom-account' });
  assert.equal(custom.children[0].children[0].children[0].type, 'AgentIcon');
  const fullWidth = run({ agentName: 'Antigravity（反重力） · Work', modelName: undefined, model: 'gemini-4-carbon-high' });
  assert.equal(fullWidth.children[0].children[1].children[0].children[0], 'Antigravity · Work');
  assert.equal(fullWidth.children[0].children[1].children[1].children[0], 'gemini-4-carbon-high');
  assert.equal(run({ agentName: 'Custom (Work)' }).children[0].children[1].children[0].children[0], 'Custom (Work)');
  const quiet = run({ quiet: true, usagePending: true, lastActivityAt: Date.now() - 360000, activeTools: [{ title: 'Background terminal' }] });
  assert.equal(quiet.props['data-status'], 'running', 'inactivity must not pretend to be a failure');
  assert.match(quiet.children[0].props.title, /delegate.awaiting_activity.*delegate.usage_pending.*Background terminal/);
  assert.match(quiet.children[0].children[4].children[0], /delegate.usage_pending/);
  assert.equal(run({ quiet: true, pendingInteraction: { kind: 'question' } }).children[0].children[3].children[1], 'delegate.waiting_question');
});

test('prompt settlement releases host tool waiters even without terminal tool updates', async () => {
  for (const failure of [false, true]) {
    let settle;
    const turn = new AcpTurnExecution({ connection: { api: {
      makeDeferred: async () => ({}), prompt: () => new Promise((resolve, reject) => { settle = failure ? () => reject(new Error('Original ACP failure')) : () => resolve({ stopReason: 'end_turn' }); }),
    } } });
    const entry = turn.registerToolCall({ toolCallId: 'read', kind: 'read', status: 'in_progress' });
    let awake = false;
    entry.waiters.push(() => { awake = true; });
    turn.beginPrompt();
    await new Promise(resolve => setImmediate(resolve));
    settle();
    await turn.promptPromise;
    assert.equal(awake, true);
    assert.equal(entry.status, failure ? 'failed' : 'completed');
    if (failure) assert.match(entry.outputText, /Original ACP failure/);
  }
});

test('activation rejection writes a durable failed delegation rather than a permanent running row', async (t) => {
  mockPreparedConnection(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-reject-'));
  const storeFile = path.join(dir, 'acp-agents.json');
  saveAgentsConfig([{ id: 'reviewer', name: 'Reviewer', command: 'node', enabled: true, allowAsSubagent: true, models: [{ id: 'default' }] }], storeFile);
  const events = [];
  const subagents = { getProvider: () => ({}), resolveMaxDepth: () => 2, startActivation: async () => ({ childId: 'rejected-child', result: Promise.reject(new Error('Connection lost')) }) };
  const manager = createAcpAgentsManager({ subagents }, { storeFile });
  try {
    const child = await manager.delegate({ agent: 'reviewer', prompt: 'review' }, { id: 'parent', status: 'idle', followup: () => {}, session: { header: { cwd: dir }, snapshotEvents: () => events, append: (type, data) => events.push({ type, data }) } }, new AbortController().signal);
    assert.equal((await child.result).stopReason, 'error');
    assert.equal(events.at(-1).type, 'acp-delegation/end');
    assert.equal(events.at(-1).data.diagnostic, 'Connection lost');
  } finally { await manager.closeAllConnections(); fs.rmSync(dir, { recursive: true }); }
});

test('abort during host activation settles the accepted receipt without delivering a completion notice', async (t) => {
  mockPreparedConnection(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-admission-abort-'));
  const storeFile = path.join(dir, 'acp-agents.json');
  saveAgentsConfig([{ id: 'reviewer', name: 'Reviewer', command: 'node', enabled: true, allowAsSubagent: true, models: [{ id: 'default' }] }], storeFile);
  const abort = new AbortController();
  const events = [];
  const parent = { id: 'parent', status: 'idle', followup: () => assert.fail('cancelled admission must not wake parent'), session: { header: { cwd: dir }, snapshotEvents: () => events, append: (type, data) => events.push({ type, data }) } };
  const subagents = { getProvider: () => ({}), resolveMaxDepth: () => 2, startActivation: async () => { abort.abort(); throw abort.signal.reason; } };
  const manager = createAcpAgentsManager({ subagents }, { storeFile });
  try {
    await assert.rejects(manager.delegate({ agent: 'reviewer', prompt: 'review' }, parent, abort.signal), { name: 'AbortError' });
    assert.equal(events.filter(event => event.type === 'acp-delegation/start').length, 1);
    const ends = events.filter(event => event.type === 'acp-delegation/end');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].data.status, 'cancelled');
    assert.equal(ends[0].data.deliveryState, 'disposed');
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'acp-tasks.json'))).tasks;
    assert.equal(persisted[0].status, 'cancelled');
  } finally { await manager.closeAllConnections(); fs.rmSync(dir, { recursive: true }); }
});

test('old delegation rows recover the child terminal state without replay or rewriting history', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-recover-'));
  const storeFile = path.join(dir, 'acp-agents.json');
  saveAgentsConfig([], storeFile);
  let released = 0;
  const logs = {
    parent: [{ type: 'acp-delegation/start', data: { childId: 'child', runId: 'run', startedAt: 10 } }],
    child: [{ type: 'turn/end', time: 20, data: { reason: { kind: 'aborted' } } }],
  };
  const manager = createAcpAgentsManager({ sessionQuery: { observeSession: async id => ({ events: logs[id] || [], [Symbol.dispose]: () => { released++; } }) } }, { storeFile });
  try {
    assert.deepEqual(await manager.handleRpc('delegation-status', { parentSessionId: 'parent', childId: 'child', runId: 'run' }), { endedAt: 20, stopReason: 'aborted' });
    await assert.rejects(manager.handleRpc('delegation-status', { parentSessionId: 'unrelated', childId: 'child', runId: 'run' }), /does not belong/);
    assert.equal(released, 3);
    assert.equal(logs.parent.length, 1);
  } finally { await manager.closeAllConnections(); fs.rmSync(dir, { recursive: true }); }
});

test('native directory routes and catalogs exclude disabled agents and hidden models', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-directory-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([
    { id: 'enabled', name: 'Enabled', command: 'node', enabled: true, allowAsSubagent: true, models: [{ id: 'ready' }, { id: 'hidden' }], hiddenModels: ['hidden'] },
    { id: 'disabled', name: 'Disabled', command: 'node', enabled: false, models: [{ id: 'stale' }] },
  ], storeFile);
  let providers;
  const handle = () => {};
  handle.replace = value => { providers = value; };
  const manager = createAcpAgentsManager({ llm: { registerAdapter(value) { providers = value; return handle; } } }, { storeFile });
  try {
    manager.syncAdapterRoutes();
    assert.deepEqual(providers, ['acp:enabled']);
    assert.deepEqual((await manager.adapter.listModels('acp:enabled')).map(model => model.id), ['ready']);
    assert.deepEqual(await manager.adapter.listModels('acp:disabled'), []);
    assert.deepEqual(manager.listDelegationAgents().map(agent => agent.id), ['enabled']);
    await manager.handleRpc('agent/toggle', { id: 'enabled', enabled: false });
    assert.deepEqual(providers, []);
    assert.deepEqual(await manager.adapter.listModels('acp:enabled'), []);
  } finally { await manager.dispose(); fs.rmSync(dir, { recursive: true }); }
});

test('native directory offers only advertised reasoning and leaves model defaults to the agent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-directory-effort-'));
  const storeFile = path.join(dir, 'agents.json');
  const efforts = [{ id: 'high', name: 'High' }, { id: 'max', name: 'Maximum' }];
  saveAgentsConfig([{ id: 'adjustable', name: 'Adjustable', enabled: true, models: [
    { id: 'fixed', defaultEffort: 'medium', efforts: [] },
    { id: 'dynamic', defaultEffort: 'high', efforts },
    { id: 'stale-default', defaultEffort: 'medium', efforts },
  ] }], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  try {
    const models = await manager.adapter.listModels('acp:adjustable');
    assert.equal(models[0].reasoning, undefined);
    const fixed = await manager.adapter.resolveModel('acp:adjustable', 'fixed');
    assert.equal(fixed.contextManagement, 'provider');
    assert.equal(fixed.context, undefined, 'unknown upstream capacity must remain unknown');
    for (const model of models.slice(1)) {
      assert.deepEqual(model.reasoning.efforts.map(effort => effort.id), ['high', 'max']);
      assert.equal(model.reasoning.defaultEffort, undefined, 'host model changes must not force a cached effort');
      assert.deepEqual((await manager.adapter.resolveModel('acp:adjustable', model.id)).reasoning, model.reasoning);
    }
  } finally { await manager.dispose(); fs.rmSync(dir, { recursive: true }); }
});

test('agent switching seeds context and returning agents receive missed turns', () => {
  const first = {};
  const messages = [message('1', 'user', 'Keep the UI blue'), message('2', 'assistant', 'Agreed'), message('3', 'user', 'Implement the selector')];
  assert.match(conversationPrompt(messages, first)[0].text, /Keep the UI blue/);
  assert.equal(first.promptCursor, '3');
  const next = [...messages, message('4', 'assistant', 'Selector ready'), message('5', 'user', 'Add keyboard support')];
  const prompt = conversationPrompt(next, first)[0].text;
  assert.match(prompt, /Selector ready/);
  assert.match(prompt, /Add keyboard support/);
  assert.doesNotMatch(prompt, /Keep the UI blue/);
  assert.equal(conversationPrompt(next, { restoredSession: true })[0].text, 'Add keyboard support');
  const attachmentPrompt = conversationPrompt([...messages, { id: 'file', role: 'user', content: [{ type: 'file', attachment: { name: 'requirements.md' } }] }], {});
  assert.match(attachmentPrompt[0].text, /Attached file: requirements.md/);
});

test('delegation messages and result notices reach ACP instead of replaying old user input', () => {
  for (const kind of ['agent-message', 'subagent-settled']) {
    assert.equal(extractLatestUserPromptBlocks([message('1', 'user', 'old'), message('2', 'user', 'child task', kind)])[0].text, 'child task');
  }
  assert.equal(extractLatestUserPromptBlocks([message('1', 'user', 'real'), message('2', 'user', 'marker', 'model-change')])[0].text, 'real');
});

test('bundled MCP injection uses the same product-owned namespace as the bridge', () => {
  const injection = runtimeBundle().acpMcpInjection({ endpoint: 'http://127.0.0.1:1', authorization: 'Bearer test', bridgeCommand: process.execPath, bridgeEntrypoint: '/bridge.cjs' });
  assert.equal(injection.acpServers[0].serverId, 'dsh-acp-agents');
  assert.equal(injection.processEnvironment.DSH_ACP_MCP_AUTHORIZATION, 'Bearer test');
  assert.equal(injection.processEnvironment.T3_ACP_MCP_AUTHORIZATION, undefined);
});

test('model settings use the newly selected live catalog and cannot override routing or permissions', async () => {
  const conn = new AcpSessionConnection({ agentConfig: { name: 'Dynamic settings' } });
  conn.ensureReady = async () => {};
  let selected = 'old';
  const applied = [];
  conn.api = {
    getConfigOptions: async () => [
      { type: 'select', id: 'model', category: 'model', options: [{ value: 'old' }, { value: 'new' }] },
      { type: 'select', id: 'effort', category: 'reasoning_effort', options: [{ value: selected === 'old' ? 'low' : 'high' }] },
      { type: 'select', id: 'format', options: [{ value: selected === 'old' ? 'text' : 'json' }] },
      { type: 'select', id: 'permissions', category: 'permission', options: [{ value: 'full' }] },
    ],
    setConfigOption: async (id, value) => { applied.push([id, value]); if (id === 'model') selected = value; },
  };
  conn.currentModel = 'old';
  conn.currentEffort = 'high'; // a previous model's cached value must not skip validation/application
  await conn.syncModelAndEffort('new', 'high', undefined, true);
  assert.deepEqual(applied, [['model', 'new'], ['effort', 'high']]);
  const { modelsFromConfigOptions } = await import('../lib/acp-config-options.js');
  const discovered = modelsFromConfigOptions([
    { type: 'select', id: 'model', category: 'model', options: [{ value: 'new', name: 'New' }] },
    { type: 'select', id: 'format', options: [{ value: 'json', name: 'JSON' }] },
    { type: 'select', id: 'permissions', category: 'permission', options: [{ value: 'full' }] },
    { type: 'boolean', id: 'trust_workspace' },
    { type: 'boolean', id: 'yolo' },
    { type: 'boolean', id: 'auto_approve' },
    { type: 'boolean', id: 'bypass' },
    { type: 'boolean', id: 'danger' },
  ]);
  assert.deepEqual(discovered[0].options.map((o) => o.id), ['format']);
  await conn.syncOption('format', 'json');
  await assert.rejects(conn.syncOption('format', 'text'), /not available/);
  await assert.rejects(conn.syncOption('model', 'old'), /Select models with model/);
  await assert.rejects(conn.syncOption('permissions', 'full'), /cannot raise permissions/);
  assert.deepEqual(applied.at(-1), ['format', 'json']);
  conn.api.getConfigOptions = async () => [];
  conn.currentEffort = undefined;
  await assert.rejects(conn.syncModelAndEffort(undefined, 'medium', undefined, true), /does not advertise/);
  await conn.syncModelAndEffort(undefined, 'medium'); // legacy composer default
});

test('configured agents share one discovery/delegation catalog and preserve parent selection', async (t) => {
  mockPreparedConnection(t);
  await allowDesktopConfirm(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-config-'));
  const storeFile = path.join(dir, 'acp-agents.json');
  saveAgentsConfig([{ id: 'reviewer', name: 'Reviewer', command: 'node', enabled: true, allowAsSubagent: true, models: [{ id: 'review-model' }], env: { API_KEY: 'test-secret' } }], storeFile);
  const calls = [];
  const tools = new Map();
  const subagents = { getProvider: () => ({}), resolveMaxDepth: () => 2, startActivation: async (spec) => { calls.push(spec); return { childId: spec.childId, result: Promise.resolve({ output: [], stopReason: 'completed' }) }; }, registerProvider: (provider) => { assert.equal(provider.name, DELEGATION_PROVIDER); return () => {}; } };
  const ctx = { agents: new Map(), subagents, effect: (fn) => fn(), tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } } };
  const manager = createAcpAgentsManager(ctx, { storeFile });
  try {
    registerDelegation(ctx, manager, { defineTool: defineToolStub });
    const events = [];
    const parent = { id: 'parent', status: 'idle', followup: () => {}, session: { header: { cwd: dir }, snapshotEvents: () => events, append: (type, data) => events.push({ type, data }) }, options: { provider: 'native', model: 'main' } };
    const signal = new AbortController().signal;
    const catalog = await tools.get('acp_agents').execute({}, { agent: parent, signal });
    assert.deepEqual(catalog.agents.map((agent) => agent.id), ['reviewer']);
    assert.ok(!JSON.stringify(catalog).includes('test-secret'));
    const result = await tools.get('acp_delegate').execute({ agent: 'reviewer', prompt: 'review it' }, { agent: parent, signal });
    assert.equal(result.subagentId, calls[0].childId);
    assert.equal(calls[0].request.agentOptions.provider, 'acp:reviewer');
    assert.equal(calls[0].request.agentOptions.model, 'review-model');
    assert.equal(calls[0].request.maxDepth, 2);
    assert.equal(calls[0].parent, parent, 'flattened host API must receive the exact parent');
    assert.equal(calls[0].prompt, calls[0].request.prompt);
    assert.equal(calls[0].agentOptions, calls[0].request.agentOptions);
    assert.equal(calls[0].maxDepth, 2);
    assert.deepEqual(parent.options, { provider: 'native', model: 'main' });
    await assert.rejects(manager.delegate({ agent: 'missing', prompt: 'x' }, parent, signal), /not enabled/);
    await assert.rejects(manager.delegate({ agent: 'reviewer', prompt: '' }, parent, signal), /non-empty/);
    await assert.rejects(manager.delegate({ agent: 'reviewer', model: 'invented', prompt: 'review' }, parent, signal), /Available model ids: review-model/);
    assert.equal(calls.length, 1, 'invalid model must not start a child');
  } finally {
    await manager.closeAllConnections();
    // Only this test-created, absolute temporary directory is removed.
    fs.rmSync(dir, { recursive: true });
  }
});

test('resolveActiveDshAgent matches lastMsgId via Session.snapshotEvents() without .events()', () => {
  const first = {
    id: 'sess-a',
    session: { snapshotEvents: () => [{ type: 'user/message', data: { message: { id: 'msg-a' } } }] },
  };
  const second = {
    id: 'sess-b',
    session: { snapshotEvents: () => [{ type: 'user/message', data: { message: { id: 'msg-b' } } }] },
  };
  const ctx = {
    get: (name) => (name === 'agents' ? { list: () => [first, second] } : undefined),
  };
  assert.equal(resolveActiveDshAgent(ctx, { messages: [{ id: 'msg-b', role: 'user', content: 'hi' }] }), second);
});

test('enabled agents default to allowAsSubagent=false, stay usable for direct chat, and require explicit opt-in for delegation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-subagent-optin-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([
    { id: 'chat-only', name: 'Chat Only', command: 'node', enabled: true, models: [{ id: 'm1' }] },
  ], storeFile);
  let providers = [];
  const handle = () => {};
  handle.replace = (value) => { providers = value; };
  const subagents = { getProvider: () => ({}), resolveMaxDepth: () => 2 };
  const manager = createAcpAgentsManager({
    llm: { registerAdapter(value) { providers = value; return handle; } },
    subagents,
  }, { storeFile });
  const parent = {
    id: 'parent',
    session: { header: { cwd: dir }, snapshotEvents: () => [], append() {} },
  };
  try {
    manager.syncAdapterRoutes();
    assert.deepEqual(providers, ['acp:chat-only']);
    assert.deepEqual((await manager.adapter.listModels('acp:chat-only')).map((m) => m.id), ['m1']);
    assert.deepEqual(manager.listDelegationAgents(), []);
    assert.throws(
      () => manager.preflightDelegate({ agent: 'chat-only', prompt: 'hi' }, parent, subagents),
      /not allowed as a subagent/,
    );

    const saved = await manager.handleRpc('agent/save', { agent: { id: 'chat-only', allowAsSubagent: true } });
    assert.equal(saved.agents.find((a) => a.id === 'chat-only')?.allowAsSubagent, true);
    assert.deepEqual(manager.listDelegationAgents().map((a) => a.id), ['chat-only']);
    assert.equal(manager.preflightDelegate({ agent: 'chat-only', prompt: 'hi' }, parent, subagents).effectiveModel, 'm1');

    // Disabling the agent hides it from delegation while preserving allowAsSubagent across re-enable.
    await manager.handleRpc('agent/toggle', { id: 'chat-only', enabled: false });
    assert.deepEqual(manager.listDelegationAgents(), []);
    const reenabled = await manager.handleRpc('agent/toggle', { id: 'chat-only', enabled: true });
    assert.equal(reenabled.agents.find((a) => a.id === 'chat-only')?.allowAsSubagent, true);
    assert.deepEqual(manager.listDelegationAgents().map((a) => a.id), ['chat-only']);
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true });
  }
});

test('ACP v2 rapid background Cycle 1 clears backgroundWakePending so Cycle 2 wakes and streams BG_2 (HIGH #3)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-v2-bg-wake-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([{ id: 'v2-agent', name: 'V2', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);

  let wakes = 0;
  const hostAgent = {
    id: 'v2-host',
    options: { provider: 'acp:v2-agent' },
    followup: () => { wakes += 1; },
    session: { id: 'v2-host', header: { cwd: dir }, snapshotEvents: () => [], append() {} },
  };
  const manager = createAcpAgentsManager({ agents: new Map([[hostAgent.id, hostAgent]]) }, { storeFile });
  let liveConn = null;
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    liveConn = this;
    this.protocolVersion = 2;
    this.acpSessionId = 'v2-sess';
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    this.complete({ stopReason: 'end_turn' });
  });

  try {
    // Initial foreground turn to establish connection
    for await (const _c of manager.adapter.stream({
      provider: 'acp:v2-agent', model: 'default', sessionId: hostAgent.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'start' }] }],
      signal: new AbortController().signal,
    })) { /* drain */ }
    assert.ok(liveConn);

    const emitState = (update) => liveConn._onRuntimeEvent({
      _tag: 'UnknownUpdate',
      updateType: 'state_update',
      rawPayload: { sessionId: 'v2-sess', update: { sessionUpdate: 'state_update', ...update } },
    });

    // Cycle 1 completes rapidly (promptDone = true) BEFORE host drains stream()
    emitState({ state: 'running' });
    liveConn._onRuntimeEvent({ _tag: 'ContentDelta', text: 'BG_1', rawPayload: { sessionId: 'v2-sess' } });
    emitState({ state: 'idle', stopReason: 'end_turn' });
    assert.equal(wakes, 1);
    assert.equal(liveConn.activeTurn.promptDone, true);
    assert.equal(liveConn.backgroundWakePending, true);

    const cycle1Text = [];
    for await (const chunk of manager.adapter.stream({
      provider: 'acp:v2-agent', model: 'default', sessionId: hostAgent.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'start' }] }],
      signal: new AbortController().signal,
    })) {
      if (chunk.type === 'text-delta') cycle1Text.push(chunk.text);
    }
    assert.equal(cycle1Text.join(''), 'BG_1');
    assert.equal(liveConn.backgroundWakePending, false, 'draining completed background Cycle 1 must clear backgroundWakePending');

    // Cycle 2 arrives after Cycle 1 drained -> must wake a 2nd time and stream BG_2
    emitState({ state: 'running' });
    liveConn._onRuntimeEvent({ _tag: 'ContentDelta', text: 'BG_2', rawPayload: { sessionId: 'v2-sess' } });
    emitState({ state: 'idle', stopReason: 'end_turn' });
    assert.equal(wakes, 2, 'Cycle 2 must trigger a second wakeup');

    const cycle2Text = [];
    for await (const chunk of manager.adapter.stream({
      provider: 'acp:v2-agent', model: 'default', sessionId: hostAgent.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'start' }] }],
      signal: new AbortController().signal,
    })) {
      if (chunk.type === 'text-delta') cycle2Text.push(chunk.text);
    }
    assert.equal(cycle2Text.join(''), 'BG_2');
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('onTurnFailed preserves projected tools for executeTrackedToolCall while purging unprojected entries (MEDIUM #12)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-projected-tool-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([{ id: 'tool-agent', name: 'ToolAgent', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const hostAgent = {
    id: 'tool-host',
    options: { provider: 'acp:tool-agent' },
    session: { id: 'tool-host', header: { cwd: dir }, snapshotEvents: () => [], append() {} },
  };
  const manager = createAcpAgentsManager({ agents: new Map([[hostAgent.id, hostAgent]]) }, { storeFile });
  let liveTurn = null;
  let liveConn = null;
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    liveConn = this;
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    liveTurn = this;
    this.registerToolCall({ toolCallId: 'tc-proj', kind: 'read', status: 'completed', outputText: 'PROJECTED_OK' });
  });

  try {
    let toolBlock = null;
    for await (const chunk of manager.adapter.stream({
      provider: 'acp:tool-agent', model: 'default', sessionId: hostAgent.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'read file' }] }],
      signal: new AbortController().signal,
    })) {
      if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') toolBlock = chunk.block;
    }
    assert.ok(toolBlock);
    assert.equal(manager.pendingToolExecutions.has(toolBlock.id), true);

    // Add an unprojected entry on the same turn, then fail the turn (invoking conn.onTurnFailed)
    manager.pendingToolExecutions.set('unprojected-call', {
      entry: { projected: false, name: 'acp_read' },
      turn: liveTurn,
      dshAgent: hostAgent,
      conn: liveConn,
    });
    liveTurn.fail(new Error('turn failed while host executes projected tool'));
    assert.equal(manager.pendingToolExecutions.has('unprojected-call'), false, 'unprojected tool must be purged on turn failure');
    assert.equal(manager.pendingToolExecutions.has(toolBlock.id), true, 'projected tool must remain until executeTrackedToolCall finishes');

    const result = await manager.executeTrackedToolCall({ callId: toolBlock.id, name: toolBlock.name, agent: hostAgent });
    assert.equal(result?.value?.text, 'PROJECTED_OK');
    assert.equal(manager.pendingToolExecutions.has(toolBlock.id), false, 'executeTrackedToolCall finally must release projected entry');
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveOwnAssistantId checks only events after promptCursor across Alpha -> Beta -> Alpha switch (MEDIUM #13)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-history-switch-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([{ id: 'alpha', name: 'Alpha', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);

  const sessionEvents = [
    { type: 'user/message', data: { message: { id: 'u1' } } },
    { type: 'user/message', data: { source: { kind: 'model-change', provider: 'acp:beta' } } },
    { type: 'user/message', data: { message: { id: 'u2' } } },
    { type: 'user/message', data: { source: { kind: 'model-change', provider: 'acp:alpha' } } },
    { type: 'user/message', data: { message: { id: 'u3' } } },
  ];
  const hostAgent = {
    id: 'switch-host',
    options: { provider: 'acp:alpha' },
    session: { id: 'switch-host', header: { cwd: dir }, snapshotEvents: () => sessionEvents, append() {} },
  };
  const manager = createAcpAgentsManager({ agents: new Map([[hostAgent.id, hostAgent]]) }, { storeFile });
  const prompts = [];
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    prompts.push(this.promptBlocks.map((b) => b.text || '').join('\n'));
    this.complete({ stopReason: 'end_turn' });
  });

  try {
    // Turn on Alpha after switching Alpha -> Beta -> Alpha (u3 is after the historical Beta change)
    for await (const _c of manager.adapter.stream({
      provider: 'acp:alpha', model: 'default', sessionId: hostAgent.id,
      messages: [
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first' }] },
        { id: 'u2', role: 'user', content: [{ type: 'text', text: 'on beta' }] },
        { id: 'u3', role: 'user', content: [{ type: 'text', text: 'back on alpha' }] },
      ],
      signal: new AbortController().signal,
    })) { /* drain */ }

    // Next consecutive turn on Alpha: a3 has NO provider property; resolveOwnAssistantId must skip a3
    // rather than scanning the earlier acp:beta model-change before u3.
    sessionEvents.push({ type: 'user/message', data: { message: { id: 'u4' } } });
    for await (const _c of manager.adapter.stream({
      provider: 'acp:alpha', model: 'default', sessionId: hostAgent.id,
      messages: [
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first' }] },
        { id: 'u2', role: 'user', content: [{ type: 'text', text: 'on beta' }] },
        { id: 'u3', role: 'user', content: [{ type: 'text', text: 'back on alpha' }] },
        { id: 'a3', role: 'assistant', content: [{ type: 'text', text: 'ALPHA_OWN_REPLY' }] },
        { id: 'u4', role: 'user', content: [{ type: 'text', text: 'follow up on alpha' }] },
      ],
      signal: new AbortController().signal,
    })) { /* drain */ }

    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[1], /ALPHA_OWN_REPLY/, 'consecutive Alpha turn must skip its own preceding reply after earlier Beta switch');
    assert.doesNotMatch(prompts[1], /Conversation context/, 'consecutive Alpha turn must not re-inject conversation wrapper');
    assert.match(prompts[1], /follow up on alpha/);
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adapter listModels and resolveModel normalize reasoning efforts into host-compatible shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-effort-norm-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([
    {
      id: 'effort-agent',
      name: 'Effort Agent',
      enabled: true,
      command: 'node',
      models: [
        {
          id: 'adjustable',
          name: 'Adjustable',
          efforts: [
            null,
            { id: '  ', label: 'Blank' },
            { id: 'low', label: 'Low', description: 123 },
            { id: 'high', label: 'High', description: 'Deep' },
            { id: 'high', name: 'Duplicate High' },
          ],
        },
        {
          id: 'empty-efforts',
          name: 'Empty Efforts',
          efforts: [{ id: '' }, 'bad'],
        },
      ],
    },
  ], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  try {
    const listed = await manager.adapter.listModels('acp:effort-agent');
    const adj = listed.find((m) => m.id === 'adjustable');
    const emp = listed.find((m) => m.id === 'empty-efforts');
    assert.deepEqual(adj.reasoning, {
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High', description: 'Deep' },
      ],
    });
    assert.equal(emp.reasoning, undefined);
    const resolved = await manager.adapter.resolveModel('acp:effort-agent', 'adjustable');
    assert.deepEqual(resolved.reasoning, adj.reasoning);
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
