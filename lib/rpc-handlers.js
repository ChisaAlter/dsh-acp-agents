import path from 'node:path';
import {
  BUILTIN_AGENT_PRESETS,
  isSecretEnvKey,
  normalizeAgentRecord,
  normalizeEnvRecord,
  resolveProfilesBaseDir,
} from './presets.js';
import {
  FORBIDDEN_OPTION_KEY_RE,
  sanitizeId,
  deriveUniqueAgentId,
} from './shared-patterns.js';
import { probeAcpAgent } from './acp-probe.js';
import { openExternalUrl } from './agent-auth.js';
import { initAgentRuntime, runtimeBundle, agentRuntimeIdentity } from './agent-runtime.js';
import { acpErrorMessage } from './errors.js';
import { safeGetService } from './host-contract.js';
import {
  encodeConnKey,
  decodeConnKey,
  restoreMaskedEnv,
  extractModelsFromProbe,
} from './catalog-models.js';

export {
  MAX_RPC_BODY_BYTES,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  readBoundedJson,
  createHttpHandler,
  createMcpHttpHandler,
  createRpcDispatchHandler,
} from './http-transport.js';

export function createRpcHandler({
  ctx,
  agentStore,
  registry,
  tasks,
  authManager,
  discoveredModels,
  getAllModelsForAgent,
  buildCatalog,
  mergeDiscoveredModels,
  markAcpAuthed,
  syncAdapterRoutes,
  stopCredentialSessions,
}) {
  function requireAgent(rawId, missingMsg) {
    const id = sanitizeId(rawId);
    const target = agentStore.getAgentById(id);
    if (!target) throw new Error(missingMsg || `Unknown agent "${id}"`);
    return { id, target };
  }

  function updateSessionOptionSelection(descriptors, selections, rawOption, key, modelId) {
    if (!rawOption || typeof rawOption !== 'object' || Array.isArray(rawOption)) {
      throw new Error('Option must be a plain object with id and value.');
    }
    const option = descriptors.find((item) => item.id === rawOption.id);
    if (!option || FORBIDDEN_OPTION_KEY_RE.test(`${option.id} ${option.category || ''}`)) {
      throw new Error('This setting is not an editable model option.');
    }
    const valid = option.type === 'boolean'
      ? typeof rawOption.value === 'boolean'
      : option.type === 'select' && option.options.some((choice) => choice.id === rawOption.value);
    if (!valid) throw new Error('The selected value was not advertised by this agent.');
    const updated = [...selections.filter((item) => item.id !== option.id), { id: option.id, value: rawOption.value }];
    const currentSession = agentStore.getSessions()[key];
    agentStore.updateSession(key, { modelOptions: { ...currentSession?.modelOptions, [modelId]: updated } });
    return updated;
  }

  function allocateAccountAgentId(input, baseAgentId) {
    const existingIds = new Set(agentStore.getAgents().map((a) => a.id));
    if (input?.id) {
      const id = sanitizeId(input.id);
      if (!id) throw new Error('Agent ID or name is required');
      if (existingIds.has(id)) throw new Error(`Agent ID "${id}" already exists`);
      return { id, index: existingIds.size + 1 };
    }
    const id = deriveUniqueAgentId(baseAgentId, existingIds, 'agent');
    const match = /-(\d+)$/.exec(id);
    return { id, index: match ? Number(match[1]) : 2 };
  }

  function buildCreateAccountRecord(input, { id, index, baseAgentId, basePreset }) {
    const profilesBase = resolveProfilesBaseDir(agentStore.storeFile);
    const explicitProfileDir = String(input?.profileDir || '').trim();
    const profileDir = explicitProfileDir || path.join(profilesBase, id);
    const label = String(input?.name || '').trim();
    const name = label || `${basePreset?.name || baseAgentId} #${index}`;
    const record = normalizeAgentRecord(
      {
        ...(basePreset || {}),
        id,
        baseAgentId,
        builtin: false,
        name,
        profileDir,
        enabled: true,
        allowAsSubagent: Boolean(input?.allowAsSubagent),
        ...(input?.command ? { command: input.command } : {}),
        ...(input?.args ? { args: input.args } : {}),
        ...(input?.env ? { env: restoreMaskedEnv(input.env, null) } : {}),
      },
      null,
    );
    if (!record) throw new Error('Invalid agent configuration');
    return record;
  }

  async function handleDelegationStatus(input) {
    const task = tasks.tasks.get(input.runId);
    if (task) {
      if (task.parentId !== input.parentSessionId || task.childId !== input.childId) {
        throw new Error('Delegation does not belong to this conversation.');
      }
      const parentAgent = safeGetService(ctx, 'agents')?.get(task.parentId);
      if (parentAgent) return tasks.snapshot(parentAgent, task.taskId);
      return { ...task, requestKey: undefined, requestArguments: undefined };
    }
    const query = safeGetService(ctx, 'sessionQuery');
    const parent = await query.observeSession(input.parentSessionId);
    let start;
    try {
      start = parent.events.find((event) => event.type === 'acp-delegation/start' && event.data.runId === input.runId && event.data.childId === input.childId);
      if (!start) throw new Error('Delegation does not belong to this conversation.');
      const recorded = parent.events.find((event) => event.type === 'acp-delegation/end' && event.data.runId === input.runId);
      if (recorded) return recorded.data;
    } finally { parent[Symbol.dispose](); }
    // Earlier plugin versions could lose the result observer. The child
    // log remains authoritative; recovering its state does not restart it.
    const child = await query.observeSession(input.childId);
    try {
      const end = child.events.find((event) => event.type === 'turn/end' && event.time >= start.data.startedAt);
      if (!end) return null;
      const kind = end.data.reason.kind;
      return {
        endedAt: end.time,
        stopReason: kind === 'completed' ? 'completed' : ['aborted', 'interrupted'].includes(kind) ? 'aborted' : 'error',
        ...(end.data.reason.error?.message ? { diagnostic: end.data.reason.error.message } : {}),
      };
    } finally { child[Symbol.dispose](); }
  }

  async function handleAgentToggle(input) {
    const { id } = requireAgent(input?.id);
    const enabled = Boolean(input?.enabled);
    agentStore.updateAgent(id, { enabled });
    syncAdapterRoutes();
    if (!enabled) {
      await registry.closeByAgentId(id);
    } else if (!discoveredModels.has(id)) {
      const updatedTarget = agentStore.getAgentById(id);
      if (updatedTarget) {
        void probeAcpAgent(ctx, updatedTarget, process.cwd())
          .then((probe) => {
            if (probe?.ok) {
              mergeDiscoveredModels(id, extractModelsFromProbe(probe));
            }
          })
          .catch((error) => { console.warn('[dsh-acp-agents] background agent probe failed:', acpErrorMessage(error)); });
      }
    }
    return buildCatalog();
  }

  async function handleAgentSave(input) {
    const raw = input?.agent || input;
    const id = sanitizeId(raw?.id || raw?.name);
    if (!id) throw new Error('Agent ID or name is required');
    const preset = BUILTIN_AGENT_PRESETS.find((p) => p.id === id) || null;
    const existing = agentStore.getAgentById(id);
    const mergedInput = {
      ...(existing || preset || {}),
      ...raw,
      id,
    };
    // Catalog payloads mask secret env values; a mask round-tripping
    // back means "keep the stored secret" — never persist it (AC-033).
    if (raw?.env !== undefined) {
      mergedInput.env = restoreMaskedEnv(raw.env, existing?.env);
    }
    const record = normalizeAgentRecord(mergedInput, preset);
    if (!record) throw new Error('Invalid agent configuration');
    agentStore.upsertAgent(record);
    // Only tear down live sessions when connection- or auth-relevant
    // fields actually changed; cosmetic saves (model lists, favorites,
    // visibility, display text) must not kill running agent processes.
    const connChanged = !existing || agentRuntimeIdentity(existing) !== agentRuntimeIdentity(record);
    if (connChanged) {
      await authManager.invalidate(id);
      await registry.closeByAgentId(id);
    }
    syncAdapterRoutes();
    return buildCatalog({ refreshAccounts: Boolean(input?.refreshAccounts) });
  }

  async function handleAgentDelete(input) {
    const id = sanitizeId(input?.id);
    if (!id) throw new Error('Agent ID is required');
    await authManager.cancelLogin(id);
    await authManager.invalidate(id);
    await registry.closeByAgentId(id);
    discoveredModels.delete(id);
    agentStore.removeAgentSessions(id);
    agentStore.deleteOrResetAgent(id);
    syncAdapterRoutes();
    return buildCatalog({ refreshAccounts: Boolean(input?.refreshAccounts) });
  }

  async function handleAgentTest(input) {
    const id = sanitizeId(input?.id);
    const target = input?.agent
      ? normalizeAgentRecord(
          {
            ...input.agent,
            // Renderer-supplied env may carry masked secrets — restore
            // them against the stored record before probing (AC-033).
            ...(input.agent.env !== undefined
              ? { env: restoreMaskedEnv(input.agent.env, agentStore.getAgentById(id)?.env) }
              : {}),
          },
          BUILTIN_AGENT_PRESETS.find((p) => p.id === id) || null,
        )
      : agentStore.getAgentById(id);
    if (!target) throw new Error(`Unknown agent "${id}"`);
    // Explicit user action: Antigravity may boot its managed runtime once
    // (liveSession) — the model list exists only on a live session.
    const probe = await probeAcpAgent(ctx, target, input?.cwd || process.cwd(), {
      liveSession: true,
    });
    let modelsFound = null;
    let modelsAdded = null;
    if (probe.ok) {
      const found = extractModelsFromProbe(probe);
      modelsFound = found.length;
      modelsAdded = mergeDiscoveredModels(target.id, found);
      if (probe.acpAuthenticated) markAcpAuthed(target.id);
    }
    return {
      ...probe,
      modelsFound,
      modelsAdded,
      catalog: await buildCatalog({ refreshAccounts: Boolean(input?.refreshAccounts) }),
    };
  }

  async function handleAgentLogin(input) {
    const { id, target } = requireAgent(input?.id);
    const explicitMethodId = typeof input?.methodId === 'string' ? input.methodId.trim() : '';
    const methodId = explicitMethodId || target.authMethod || '';

    // If credentials (API keys / custom base URL) were provided, save them into agent.env
    if (input?.credentials && typeof input.credentials === 'object') {
      // Credential fields round-trip through the masked catalog — a mask
      // keeps the stored secret, never the mask itself (AC-033).
      const submitted = restoreMaskedEnv(input.credentials, target.env);
      await stopCredentialSessions(target);
      const nextEnv = normalizeEnvRecord({
        ...(target.env || {}),
        ...submitted,
      });
      for (const [k, v] of Object.entries(submitted)) {
        if (v === '' || v === null) delete nextEnv[k];
      }
      agentStore.updateAgent(id, {
        authMethod: methodId || target.authMethod,
        acpAuthMethodId: explicitMethodId || target.acpAuthMethodId,
        env: nextEnv,
      });
      await authManager.invalidate(id);
      await registry.closeByAgentId(id);
      if (input?.onlySaveCredentials) {
        return {
          flow: null,
          catalog: await buildCatalog({ refreshAccounts: true }),
        };
      }
    } else if (explicitMethodId && (explicitMethodId !== target.authMethod || explicitMethodId !== target.acpAuthMethodId)) {
      agentStore.updateAgent(id, {
        authMethod: explicitMethodId,
        acpAuthMethodId: explicitMethodId,
      });
    }

    const freshTarget = agentStore.getAgentById(id);
    if (input?.forceNewToken) {
      await authManager.cancelLogin(id);
      await authManager.invalidate(id);
    }
    const flow = await authManager.startLogin(freshTarget, {
      methodId,
      forceNewToken: Boolean(input?.forceNewToken),
    });
    return {
      flow,
      catalog: await buildCatalog({ refreshAccounts: false }),
    };
  }

  async function handleAgentLogout(input) {
    const { id, target } = requireAgent(input?.id);
    let logoutWarning;
    try {
      await authManager.logoutAgent(target);
    } catch (error) {
      if (!input?.clearApiKeys) throw error;
      // Removing locally configured credentials does not depend on the
      // provider implementing logout. Keep its failure visible, however.
      logoutWarning = error?.message || String(error);
    }
    if (input?.clearApiKeys) await registry.closeByAgentId(id);
    let env = target.env;
    // Also clear API key env vars if logging out from API key mode.
    if (input?.clearApiKeys) {
      env = {};
      for (const [k, v] of Object.entries(target.env || {})) {
        if (!isSecretEnvKey(k, v)) env[k] = v;
      }
    }
    if (input?.clearApiKeys || target.acpAuthedAt != null) {
      agentStore.updateAgent(id, {
        env,
        acpAuthedAt: logoutWarning ? target.acpAuthedAt : null,
      });
    }
    await authManager.invalidate(id);
    const catalog = await buildCatalog({ refreshAccounts: true });
    return { ...catalog, ...(logoutWarning ? { logoutWarning } : {}) };
  }

  const ENDPOINTS = {
    'delegation-status': handleDelegationStatus,
    catalog: (input) => buildCatalog({ refreshAccounts: Boolean(input?.refreshAccounts) }),
    'session/options': (input) => {
      const sessionId = String(input?.sessionId || '');
      const agent = agentStore.getAgentById(input?.agentId);
      const model = agent && getAllModelsForAgent(agent).find((item) => item.id === input?.model);
      if (!sessionId || !agent || !model) {
        throw new Error('A conversation, configured agent and known model are required.');
      }
      const key = encodeConnKey(sessionId, agent.id);
      const selections = agentStore.getSessions()[key]?.modelOptions?.[model.id] || [];
      return {
        selections: input.option !== undefined
          ? updateSessionOptionSelection(model.options || [], selections, input.option, key, model.id)
          : selections,
      };
    },
    'agent/auth-action': async (input) => {
      const { id } = requireAgent(input?.id, 'Unknown ACP agent.');
      await initAgentRuntime();
      return runtimeBundle().registryAuthAction.get(`dsh-${id}`);
    },
    'agent/auth-action/accept': async (input) => {
      const { id } = requireAgent(input?.id, 'Unknown ACP agent.');
      await initAgentRuntime();
      const actions = runtimeBundle().registryAuthAction;
      const action = await actions.get(`dsh-${id}`);
      if (!action || action.elicitationId !== input.elicitationId) throw new Error('This authorization request has expired.');
      if (!openExternalUrl(action.url)) throw new Error('The authorization URL could not be opened.');
      return { accepted: await actions.accept(`dsh-${id}`, action.elicitationId) };
    },
    'agent/registry-search': async (input) => {
      await initAgentRuntime();
      const { catalog } = runtimeBundle();
      const query = String(input?.query || '').trim();
      const limit = Math.max(1, Math.min(200, Number(input?.limit) || 100));
      const res = await catalog.search({ query, limit });
      const agents = (Array.isArray(res?.agents) ? res.agents : [])
        .map((a) => ({
          id: String(a?.id || ''),
          name: String(a?.name || a?.id || ''),
          description: String(a?.description || ''),
          version: String(a?.version || ''),
          icon: a?.icon ?? null,
        }))
        .filter((a) => a.id);
      return { agents };
    },
    'agent/toggle': handleAgentToggle,
    'agent/save': handleAgentSave,
    'agent/create-account': async (input) => {
      const baseAgentId = String(input?.baseAgentId || 'claude-code').trim();
      const basePreset = BUILTIN_AGENT_PRESETS.find((p) => p.id === baseAgentId) || null;
      const { id, index } = allocateAccountAgentId(input, baseAgentId);
      const record = buildCreateAccountRecord(input, { id, index, baseAgentId, basePreset });
      agentStore.upsertAgent(record);
      syncAdapterRoutes();
      return {
        createdId: record.id,
        catalog: await buildCatalog({ refreshAccounts: true }),
      };
    },
    'agent/delete': handleAgentDelete,
    'agent/test': handleAgentTest,
    'agent/login': handleAgentLogin,
    'agent/login/cancel': async (input) => {
      await authManager.cancelLogin(sanitizeId(input?.id));
      return buildCatalog({ refreshAccounts: false });
    },
    'agent/login/respond': async (input) => {
      const sent = await authManager.respondToInteraction(sanitizeId(input?.id), input?.response);
      return { sent, catalog: await buildCatalog({ refreshAccounts: false }) };
    },
    'agent/login/complete': async (input) => {
      const sent = await authManager.completeLogin(sanitizeId(input?.id), input?.callbackUrl);
      return { sent, catalog: await buildCatalog({ refreshAccounts: false }) };
    },
    'agent/login/reauth': async (input) => {
      const { id, target } = requireAgent(input?.id);
      await registry.closeByAgentId(id);
      await authManager.logoutAgent(target);
      if (target.acpAuthedAt != null) {
        agentStore.updateAgent(id, { acpAuthedAt: null });
      }
      await authManager.invalidate(id);
      const flow = await authManager.startLogin(agentStore.getAgentById(id), {
        methodId: String(input?.methodId || target.authMethod || ''),
        forceNewToken: input?.forceNewToken !== false,
      });
      return {
        flow,
        catalog: await buildCatalog({ refreshAccounts: false }),
      };
    },
    'agent/logout': handleAgentLogout,
    'agent/open-url': (input) => ({ opened: Boolean(openExternalUrl(String(input?.url || '').trim())) }),
    'sessions/stop': async (input) => {
      const agentId = input?.agentId ? sanitizeId(input.agentId) : null;
      const sessionId = input?.sessionId ? String(input.sessionId) : null;
      if (agentId && sessionId) {
        const key = encodeConnKey(sessionId, agentId);
        await registry.closeConnection(key);
        agentStore.removeSession(key);
      } else if (agentId) {
        await registry.closeByAgentId(agentId);
        agentStore.removeAgentSessions(agentId);
      } else {
        await registry.closeAll();
        agentStore.clearSessions();
      }
      return buildCatalog();
    },
  };

  async function handleRpc(endpoint, input = {}) {
    if (!Object.hasOwn(ENDPOINTS, endpoint)) {
      throw new Error(`Unknown dsh-acp-agents endpoint: ${String(endpoint)}`);
    }
    return ENDPOINTS[endpoint](input);
  }

  return {
    handleRpc,
    updateSessionOptionSelection,
  };
}
