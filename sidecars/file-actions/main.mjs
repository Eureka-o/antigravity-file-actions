import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeRendererSource } from './source.mjs';
import { isSupportedPlatform, resolveTargetMeta, runAction } from './actions.mjs';
import { detectSystemLanguage } from './i18n.mjs';

const BINDING = 'agyFileActionsV2';
const PLATFORM = process.platform;
const OWNER = {
  startedAt: Date.now(),
  pid: process.pid,
  token: randomBytes(8).toString('hex'),
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ALLOWED_ACTIONS = new Set([
  'reveal',
  'open-default',
  'open-with',
  'save-as',
  'copy-path',
  'copy-content',
  'resolve-default-app',
]);

function isNewerOwner(candidate, current) {
  if (!candidate || typeof candidate !== 'object') return false;
  if (candidate.startedAt !== current.startedAt) return candidate.startedAt > current.startedAt;
  return candidate.pid > current.pid;
}

function defaultProfileDir(platform) {
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity');
  }
  if (platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity');
  }
  return '';
}

const profile = process.env.AG_PULSE_PROFILE
  || process.env.ANTIGRAVITY_PROFILE
  || defaultProfileDir(PLATFORM);

function validTarget(target, port) {
  try {
    const page = new URL(target.url);
    const socket = new URL(target.webSocketDebuggerUrl);
    return target.type === 'page'
      && ['http:', 'https:'].includes(page.protocol)
      && LOOPBACK.has(page.hostname)
      && socket.protocol === 'ws:'
      && LOOPBACK.has(socket.hostname)
      && Number(socket.port) === port;
  } catch {
    return false;
  }
}

async function discoverTargets() {
  const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
  const port = Number(text.split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid renderer port');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  const targets = await response.json();
  return { port, targets: Array.isArray(targets) ? targets.filter(target => validTarget(target, port)) : [] };
}

class CdpConnection {
  constructor(url, onEvent) {
    this.url = url;
    this.onEvent = onEvent;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
  }

  async open() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener('message', event => {
      try {
        const message = JSON.parse(event.data);
        if (message.id) {
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error('CDP command failed'));
          else pending.resolve(message.result || {});
        } else if (message.method) {
          this.onEvent(message);
        }
      } catch {}
    });
    this.socket.addEventListener('close', () => this.close());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connection timeout')), 5000);
      this.socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connection failed')); }, { once: true });
    });
    return this;
  }

  command(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP command timeout')); }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('CDP connection closed'));
    }
    this.pending.clear();
    try { this.socket?.close(); } catch {}
  }
}

async function attach(target) {
  const systemLanguage = await detectSystemLanguage({ platform: PLATFORM });
  const connection = new CdpConnection(target.webSocketDebuggerUrl, message => {
    if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== BINDING
      || typeof message.params?.payload !== 'string' || message.params.payload.length > 4096) return;
    try {
      const input = JSON.parse(message.params.payload);
      if (!input || input.owner !== OWNER.token) return;
      if (!ALLOWED_ACTIONS.has(input.action)) return;
      if (typeof input.path !== 'string' || !input.path || input.path.length > 4096) return;
      if (input.action === 'resolve-default-app') {
        if (!Number.isSafeInteger(input.requestId) || input.requestId <= 0) return;
        const reqPath = input.path;
        const requestId = input.requestId;
        resolveTargetMeta(reqPath, { platform: PLATFORM }).then(meta => {
          if (connection.closed || superseded) return;
          const expr = `window.__agyFileActionsSetAppInfo?.(${JSON.stringify(OWNER.token)},${JSON.stringify(reqPath)},${JSON.stringify(meta.appName)},${JSON.stringify(requestId)},${JSON.stringify(meta.isDirectory)},${JSON.stringify(meta.isFile)})`;
          connection.command('Runtime.evaluate', { expression: expr }).catch(() => {});
        }).catch(() => {});
        return;
      }
      void runAction(input.action, input.path, {
        platform: PLATFORM,
        language: input.language || systemLanguage,
      }).catch(error => {
        console.error(`[file-actions] action failed: ${error?.name || 'Error'}`);
      });
    } catch (error) { console.error(`[file-actions] action payload failed: ${error.name}`); }
  });
  try {
    await connection.open();
    await connection.command('Page.enable');
    await connection.command('Runtime.enable');
    const existing = await connection.command('Runtime.evaluate', {
      expression: 'window.__agyFileActionsOwner || null',
      returnByValue: true,
    });
    if (isNewerOwner(existing.result?.value, OWNER)) {
      connection.close();
      return 'superseded';
    }
    await connection.command('Runtime.addBinding', { name: BINDING });
    const source = makeRendererSource(BINDING, {
      language: systemLanguage,
      platform: PLATFORM,
      owner: OWNER,
    });
    const script = await connection.command('Page.addScriptToEvaluateOnNewDocument', { source });
    connection.scriptId = script.identifier;
    connection.source = source;
    const result = await connection.command('Runtime.evaluate', { expression: source });
    if (result.exceptionDetails) throw new Error('Renderer script evaluation failed');
    return connection;
  } catch (error) {
    try { if (connection.scriptId) await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: connection.scriptId }); } catch {}
    connection.close();
    throw error;
  }
}

async function ensureInjected(connection) {
  const probe = await connection.command('Runtime.evaluate', {
    expression: `({ installed: typeof window.__agyFileActionsDispose === 'function' && typeof window.__agyFileActionsSetAppInfo === 'function' && typeof window[${JSON.stringify(BINDING)}] === 'function', owner: window.__agyFileActionsOwner || null })`,
    returnByValue: true,
  });
  const state = probe.result?.value;
  if (isNewerOwner(state?.owner, OWNER)) return 'superseded';
  if (state?.installed && state?.owner?.token === OWNER.token) return 'ok';
  await connection.command('Runtime.addBinding', { name: BINDING });
  const evalResult = await connection.command('Runtime.evaluate', { expression: connection.source });
  if (evalResult.exceptionDetails) throw new Error('Renderer recovery evaluation failed');
  return 'ok';
}

async function detach(connection) {
  try {
    const res = await connection.command('Runtime.evaluate', {
      expression: `(() => { const own = window.__agyFileActionsOwner?.token === ${JSON.stringify(OWNER.token)}; if (own) window.__agyFileActionsDispose?.(); return own; })()`,
      returnByValue: true,
    });
    if (res.result?.value) {
      await connection.command('Runtime.removeBinding', { name: BINDING });
    }
  } catch {}
  try { await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: connection.scriptId }); } catch {}
  connection.close();
}

const sessions = new Map();
let stopping = false;
let superseded = false;
let ticking = false;
let lastPortWarning = '';
let timer = null;

async function parkSuperseded() {
  if (superseded) return;
  superseded = true;
  if (timer) clearInterval(timer);
  timer = null;
  // Stay idle instead of exiting so restart_policy: "always" does not respawn a restart loop.
  for (const connection of sessions.values()) await detach(connection);
  sessions.clear();
  console.info('[file-actions] superseded by newer sidecar instance; idling');
}

async function tick() {
  if (stopping || superseded || ticking) return;
  ticking = true;
  let becameSuperseded = false;
  try {
    const { targets } = await discoverTargets();
    lastPortWarning = '';
    const active = new Set(targets.map(target => target.webSocketDebuggerUrl));
    for (const [url, connection] of sessions) {
      if (!active.has(url) || connection.closed) {
        await detach(connection);
        sessions.delete(url);
      }
    }
    for (const target of targets) {
      if (!sessions.has(target.webSocketDebuggerUrl)) {
        try {
          const attached = await attach(target);
          if (attached === 'superseded') {
            becameSuperseded = true;
            break;
          }
          sessions.set(target.webSocketDebuggerUrl, attached);
        } catch {}
      }
    }
    if (!becameSuperseded) {
      for (const [url, connection] of sessions) {
        try {
          if ((await ensureInjected(connection)) === 'superseded') {
            becameSuperseded = true;
            break;
          }
        } catch {
          await detach(connection);
          sessions.delete(url);
        }
      }
    }
  } catch (error) {
    const kind = error?.code === 'ENOENT' ? 'missing' : 'unreachable';
    if (lastPortWarning !== kind) {
      lastPortWarning = kind;
      console.warn(kind === 'missing'
        ? '[file-actions] waiting for DevToolsActivePort (launch Antigravity with --remote-debugging-port=0 --remote-debugging-address=127.0.0.1)'
        : `[file-actions] DevToolsActivePort unreachable (${error?.message || 'unknown error'})`);
    }
  } finally {
    ticking = false;
    if (becameSuperseded) void parkSuperseded();
  }
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
  for (const connection of sessions.values()) await detach(connection);
  sessions.clear();
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());

if (!isSupportedPlatform(PLATFORM) || !profile) {
  console.warn(`[file-actions] unsupported platform (${PLATFORM}); idling without injection`);
} else {
  timer = setInterval(() => void tick(), 3000);
  void tick();
}
