import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_AGENT_PRESETS, normalizeAgentRecord } from '../lib/presets.js';

// Regression: every built-in ACP agent must declare a contextWindow so the host
// llm adapter can report it and compaction-basic can size the model. Without it,
// switching a session to an ACP model throws MODEL_SWITCH_COMPACTION_FAILED
// ("no context capacity ... configure contextWindow on that adapter model").

test('built-in presets declare a positive contextWindow', () => {
  for (const preset of BUILTIN_AGENT_PRESETS) {
    assert.ok(
      Number(preset.contextWindow) > 0,
      `${preset.id} preset must declare a positive contextWindow`,
    );
  }
});

test('normalizeAgentRecord carries the preset contextWindow and honors an explicit override', () => {
  const antigravity = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'antigravity');
  assert.ok(antigravity, 'antigravity preset must exist');

  const normalized = normalizeAgentRecord({ enabled: true }, antigravity);
  assert.equal(normalized.contextWindow, antigravity.contextWindow);

  const overridden = normalizeAgentRecord({ enabled: true, contextWindow: 333000 }, antigravity);
  assert.equal(overridden.contextWindow, 333000);
});
