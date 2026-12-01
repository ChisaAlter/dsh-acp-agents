/**
 * HTTP & host-RPC transport layer for `/dsh-acp-agents/*` and `/dsh-acp-agents/mcp`.
 *
 * Isolates Host/Origin checks, peer admission, bounded JSON body reading,
 * and graceful HTTP 413 draining from the business RPC handlers.
 */

export const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
const OVERSIZE_DRAIN_TIMEOUT_MS = 100;

export function isLoopbackHostHeader(hostHeader) {
  if (hostHeader === undefined) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  if (!raw || raw.includes('/')) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    if (
      parsed.username !== ''
      || parsed.password !== ''
      || parsed.pathname !== '/'
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      return false;
    }
    const host = parsed.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

export function isLoopbackOriginHeader(originHeader) {
  if (originHeader === undefined) return true;
  const raw = String(originHeader).trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function oversizeError() {
  const error = new Error('payload too large');
  error.status = 413;
  error.closeConnection = true;
  return error;
}

function parseJsonPayload(chunks) {
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('body is not JSON');
    error.status = 400;
    throw error;
  }
}

/**
 * Read and JSON-parse a request body bounded by `maxBytes`.
 * Never destroys `req` before the HTTP response can be written: oversize errors
 * mark `status = 413` and `closeConnection = true` so the HTTP handler can
 * drain the socket and reply 413 cleanly without causing TCP RST / ECONNRESET.
 */
export async function readBoundedJson(req, maxBytes = MAX_RPC_BODY_BYTES) {
  const declared = req.headers?.['content-length'];
  if (declared !== undefined && Number(declared) > maxBytes) {
    throw oversizeError();
  }
  if (typeof req.on !== 'function') {
    const chunks = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.byteLength;
      if (received > maxBytes) throw oversizeError();
      chunks.push(chunk);
    }
    return parseJsonPayload(chunks);
  }
  if (req.readableEnded) {
    return parseJsonPayload([]);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let settled = false;
    const cleanup = () => {
      req.off?.('data', onData);
      req.off?.('end', onEnd);
      req.off?.('error', onError);
      req.off?.('close', onClose);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.byteLength;
      if (received > maxBytes) {
        fail(oversizeError());
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolve(parseJsonPayload(chunks));
      } catch (err) {
        reject(err);
      }
    };
    const onError = (err) => fail(err);
    const onClose = () => {
      if (!req.readableEnded) fail(new Error('request aborted'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function requireJsonContentType(req, res) {
  const contentType = String(req.headers?.['content-type'] ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== 'application/json') {
    res.writeHead(415);
    res.end('content type must be application/json');
    return false;
  }
  return true;
}

async function waitForOversizeDrain(req) {
  req.on?.('error', () => { /* Ignore late socket errors while draining oversized body. */ });
  req.resume?.();
  if (!req.socket || req.readableEnded || typeof req.once !== 'function') return;
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      req.off?.('end', finish);
      req.off?.('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, OVERSIZE_DRAIN_TIMEOUT_MS);
    timer.unref?.();
    req.once('end', finish);
    req.once('close', finish);
  });
}

async function readJsonBody(req, res, maxBytes = MAX_RPC_BODY_BYTES) {
  try {
    return { ok: true, body: await readBoundedJson(req, maxBytes) };
  } catch (error) {
    if (error?.closeConnection || error?.status === 413) {
      await waitForOversizeDrain(req);
      if (!res.writableEnded) {
        res.writeHead(error?.status ?? 413, { connection: 'close' });
        res.end(error?.message ?? 'payload too large', () => req.destroy?.());
      }
      return { ok: false };
    }
    res.writeHead(error?.status ?? 400);
    res.end(error?.message ?? 'bad request body');
    return { ok: false };
  }
}

async function parseJsonRequest(req, res, maxBytes = MAX_RPC_BODY_BYTES) {
  if (!requireJsonContentType(req, res)) return { ok: false };
  return readJsonBody(req, res, maxBytes);
}

async function handleMcpHttpRequest(manager, req, res) {
  if (!requireJsonContentType(req, res)) return;
  // Authenticate /mcp requests (loopback Host/Origin + per-session Bearer
  // token) BEFORE reading the request body.
  if (!isLoopbackHostHeader(req.headers['host']) || !isLoopbackOriginHeader(req.headers['origin'])) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  const auth = String(req.headers['authorization'] || '');
  const mcpSession = auth.startsWith('Bearer ') ? manager.whaleisleMcp.sessionFor(auth.slice(7)) : null;
  if (!mcpSession) {
    res.writeHead(401);
    res.end('unauthorized');
    return;
  }
  const parsed = await readJsonBody(req, res, MAX_RPC_BODY_BYTES);
  if (!parsed.ok) return;
  const out = await manager.whaleisleMcp.dispatch(parsed.body, mcpSession);
  res.writeHead(out.status, { 'content-type': 'application/json' });
  res.end(out.body === undefined ? '' : JSON.stringify(out.body));
}

export function createMcpHttpHandler(_ctx, manager) {
  return async function mcpHandler(req, res) {
    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
    if (req.method !== 'POST' || pathname !== '/dsh-acp-agents/mcp') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    await handleMcpHttpRequest(manager, req, res);
  };
}

export function createRpcDispatchHandler(manager) {
  return async function rpcHandler(endpoint, payload, _signal, peer) {
    if (peer?.principal?.kind !== 'owner') {
      return {
        ok: false,
        error: { code: 'dsh-acp-agents/forbidden', message: 'forbidden', details: {} },
      };
    }
    try {
      const value = await manager.handleRpc(endpoint, payload ?? {});
      return { ok: true, value };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'dsh-acp-agents/rejected',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
      };
    }
  };
}

function authorizeOwnerPeer(ctx, req, res, peer) {
  let admittedPeer = peer;
  if (admittedPeer === undefined) {
    if (typeof ctx.connection?.admit !== 'function') {
      res.writeHead(503);
      res.end('service unavailable');
      return false;
    }
    const admission = ctx.connection.admit(req);
    if (admission && typeof admission === 'object' && 'rejection' in admission) {
      res.writeHead(admission.rejection);
      res.end(
        admission.rejection === 401
          ? 'unauthorized'
          : admission.rejection === 503
            ? 'authentication unavailable'
            : 'forbidden',
      );
      return false;
    }
    admittedPeer = admission?.peer;
  }
  if (!admittedPeer || admittedPeer.signal?.aborted) {
    res.writeHead(401);
    res.end('unauthorized');
    return false;
  }
  if (admittedPeer.principal?.kind !== 'owner') {
    res.writeHead(403);
    res.end('forbidden');
    return false;
  }
  return true;
}

export function createHttpHandler(ctx, manager) {
  return async function handler(req, res, peer) {
    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
    const endpoint = pathname.startsWith('/dsh-acp-agents/')
      ? pathname.slice('/dsh-acp-agents/'.length)
      : '';
    // Non-MCP routes require the host connection layer's peer or admit() guard;
    // fail-closed (503) if neither is available.
    if (endpoint !== 'mcp' && !authorizeOwnerPeer(ctx, req, res, peer)) {
      return;
    }
    const badEndpoint =
      !endpoint
      || endpoint
        .split('/')
        .some((seg) => !seg || seg === '.' || seg === '..' || !/^[A-Za-z0-9_$.-]+$/.test(seg));
    if (req.method !== 'POST' || badEndpoint) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (endpoint === 'mcp') {
      await handleMcpHttpRequest(manager, req, res);
      return;
    }
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const fail = (rpcId, message) =>
      reply(200, {
        type: 'server-response',
        rpcId: typeof rpcId === 'string' ? rpcId : 'invalid',
        result: { ok: false, error: { code: 'dsh-acp-agents/rejected', message, details: {} } },
      });
    const parsed = await parseJsonRequest(req, res, MAX_RPC_BODY_BYTES);
    if (!parsed.ok) return;
    const body = parsed.body;
    if (
      !body
      || typeof body !== 'object'
      || Array.isArray(body)
      || body.type !== 'client-request'
      || typeof body.rpcId !== 'string'
      || body.method !== endpoint
    ) {
      fail(body?.rpcId, `invalid client-request message for ${JSON.stringify(endpoint)}`);
      return;
    }
    try {
      const value = await manager.handleRpc(endpoint, body.payload ?? body.input ?? {});
      reply(200, {
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value },
      });
    } catch (error) {
      fail(body.rpcId, error instanceof Error ? error.message : String(error));
    }
  };
}
