// Auto-modularized from bin/cdp-ops.mjs (zero-dependency, strictly acyclic).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectHeadlessBrowser } from '../core-ops.mjs';
import { isObj, refuseSymlink, writeAtomic } from '../fs-safety.mjs';
import { CDP_HOST, DEFAULT_CDP_PORT, DEFAULT_LOGIN_URL, DEFAULT_TIMEOUT_MS, MIN_CDP_NODE_MAJOR, buildCdpHttpUrl, classifyCdpError, makeCdpError, sleep, validateCdpPort, validateCdpWsUrl } from './validation.mjs';

export function resolveChromeProfileDir(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const profileDir = path.join(resolvedRoot, 'workspace', '.chrome-profile');
  refuseSymlink(profileDir, resolvedRoot, home);
  return profileDir;
}

export function buildCdpRequest(id, method, params = {}) {
  if (!Number.isInteger(id) || id < 1) {
    throw new Error(`CDP request id must be a positive integer (got ${id}).`);
  }
  if (typeof method !== 'string' || !method.trim()) {
    throw new Error('CDP method must be a non-empty string.');
  }
  if (params !== undefined && !isObj(params)) {
    throw new Error('CDP params must be a plain object.');
  }
  return JSON.stringify({
    id,
    method: method.trim(),
    params: params || {},
  });
}

export function parseCdpMessage(raw) {
  let text;
  if (typeof raw === 'string') {
    text = raw;
  } else if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString('utf8');
  } else if (raw && typeof raw.data === 'string') {
    text = raw.data;
  } else {
    throw new Error('Unsupported CDP message frame type.');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Malformed CDP JSON frame: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isObj(parsed)) {
    throw new Error('CDP message frame must be a JSON object.');
  }
  if (parsed.id !== undefined) {
    if (!Number.isInteger(parsed.id)) {
      throw new Error(`Invalid CDP response id: ${parsed.id}`);
    }
    return {
      kind: 'response',
      id: parsed.id,
      result: parsed.result ?? null,
      error: isObj(parsed.error) ? parsed.error : null,
    };
  }
  if (typeof parsed.method === 'string' && parsed.method.trim()) {
    return {
      kind: 'event',
      method: parsed.method,
      params: isObj(parsed.params) ? parsed.params : {},
    };
  }
  throw new Error('CDP message frame missing both numeric "id" and string "method".');
}

export function selectCdpTarget(targets, {
  targetId = null,
  urlMatch = null,
  strictUrlMatch = false,
  excludeTargetIds = [],
  port = DEFAULT_CDP_PORT,
} = {}) {
  if (!Array.isArray(targets)) return null;
  const excluded = new Set(Array.isArray(excludeTargetIds) ? excludeTargetIds.map(String) : []);
  const pages = targets.filter((t) => {
    if (!isObj(t) || t.type !== 'page' || typeof t.webSocketDebuggerUrl !== 'string') return false;
    if (excluded.size > 0 && t.id && excluded.has(String(t.id))) return false;
    try {
      validateCdpWsUrl(t.webSocketDebuggerUrl, port);
      return true;
    } catch {
      return false;
    }
  });
  if (pages.length === 0) return null;

  if (targetId) {
    const wanted = String(targetId).trim();
    const exact = pages.find(t => t.id === wanted);
    if (exact) return exact;
    const prefix = pages.find(t => typeof t.id === 'string' && t.id.startsWith(wanted));
    return prefix || null;
  }

  if (urlMatch) {
    const needle = String(urlMatch).trim().toLowerCase();
    const matched = pages.find(t => String(t.url || '').toLowerCase().includes(needle));
    if (matched) return matched;
    if (strictUrlMatch) return null;
  }

  const isInternalUrl = (u) => /^(?:devtools|chrome-extension|chrome|edge|brave):\/\//i.test(String(u || ''));
  const isHttpUrl = (u) => /^https?:\/\//i.test(String(u || ''));

  // Chrome's /json/list places the most recently active page first.
  const firstHttp = pages.find(t => isHttpUrl(t.url));
  if (firstHttp) return firstHttp;
  const firstNonInternal = pages.find(t => !isInternalUrl(t.url));
  if (firstNonInternal) return firstNonInternal;
  return pages[0];
}

export function detectNewCdpTarget(beforeTargets, afterTargets, {
  port = DEFAULT_CDP_PORT,
  preferUrlMatch = null,
} = {}) {
  const beforeIds = new Set(
    (Array.isArray(beforeTargets) ? beforeTargets : [])
      .map(t => (typeof t === 'string' ? t : t?.id))
      .filter(Boolean)
      .map(String),
  );
  return selectCdpTarget(afterTargets, {
    excludeTargetIds: [...beforeIds],
    urlMatch: preferUrlMatch,
    port,
  });
}

export async function waitForNewCdpTarget({
  port = DEFAULT_CDP_PORT,
  beforeTargetIds = [],
  timeoutMs = 5000,
  pollIntervalMs = 200,
  preferUrlMatch = null,
  activate = true,
  httpRequestImpl = httpRequestLocalCdp,
  sleepImpl = sleep,
} = {}) {
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 5000);
  const poll = Math.max(25, Math.min(1000, Number(pollIntervalMs) || 200));
  while (Date.now() <= deadline) {
    const targets = await fetchCdpJson(port, '/json/list', { timeoutMs: 2500, httpRequestImpl }).catch(() => []);
    const found = detectNewCdpTarget(beforeTargetIds, targets, { port, preferUrlMatch });
    if (found) {
      if (activate && found.id) {
        await httpRequestImpl({
          port,
          endpointPath: `/json/activate/${encodeURIComponent(String(found.id))}`,
          method: 'GET',
          timeoutMs: 2000,
        }).catch(() => {});
      }
      return { switched: true, target: found };
    }
    if (Date.now() + poll > deadline) break;
    await sleepImpl(poll);
  }
  return { switched: false, target: null };
}

export function computeHumanJitterMs(minMs = 3000, maxMs = 9000, { randomImpl = Math.random } = {}) {
  const lo = Math.max(0, Math.floor(Number.isFinite(Number(minMs)) ? Number(minMs) : 3000));
  const hi = Math.max(lo, Math.floor(Number.isFinite(Number(maxMs)) ? Number(maxMs) : lo));
  if (hi === lo) return lo;
  const r = Number(randomImpl());
  const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0.5;
  return lo + Math.floor(clamped * (hi - lo + 1));
}

export async function sleepHumanJitter(minMs = 3000, maxMs = 9000, {
  randomImpl = Math.random,
  sleepImpl = sleep,
} = {}) {
  const lo = Math.max(0, Math.floor(Number.isFinite(Number(minMs)) ? Number(minMs) : 3000));
  const hi = Math.max(lo, Math.floor(Number.isFinite(Number(maxMs)) ? Number(maxMs) : lo));
  const delayMs = computeHumanJitterMs(lo, hi, { randomImpl });
  if (delayMs > 0) {
    await sleepImpl(delayMs);
  }
  return { delay_ms: delayMs, min_ms: lo, max_ms: hi };
}


export function httpRequestLocalCdp({
  port = DEFAULT_CDP_PORT,
  endpointPath = '/json/list',
  method = 'GET',
  timeoutMs = 3000,
} = {}) {
  const validPort = validateCdpPort(port);
  const fullUrl = buildCdpHttpUrl(validPort, endpointPath);
  const parsed = new URL(fullUrl);
  const reqPath = `${parsed.pathname}${parsed.search}`;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: CDP_HOST,
        port: validPort,
        family: 4,
        path: reqPath,
        method,
        headers: {
          Host: `${CDP_HOST}:${validPort}`,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxBytes = 4 * 1024 * 1024;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('CDP HTTP response exceeded 4 MB limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode || 0, body });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`CDP HTTP ${method} ${endpointPath} timed out after ${timeoutMs}ms.`));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function fetchCdpJson(port, endpointPath, { method = 'GET', timeoutMs = 3000, httpRequestImpl = httpRequestLocalCdp } = {}) {
  const res = await httpRequestImpl({ port, endpointPath, method, timeoutMs });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`CDP HTTP ${method} ${endpointPath} failed with status ${res.status}.`);
    err.status = res.status;
    err.body = res.body;
    throw err;
  }
  try {
    return JSON.parse(res.body);
  } catch (err) {
    throw new Error(`Invalid JSON from CDP ${endpointPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function createCdpBlankTab(port, { httpRequestImpl = httpRequestLocalCdp } = {}) {
  const endpointPath = '/json/new?about:blank';
  try {
    return await fetchCdpJson(port, endpointPath, { method: 'PUT', timeoutMs: 5000, httpRequestImpl });
  } catch (err) {
    if (err && (err.status === 405 || err.status === 400)) {
      return await fetchCdpJson(port, endpointPath, { method: 'GET', timeoutMs: 5000, httpRequestImpl });
    }
    throw err;
  }
}


export function readRecordedCdpPort(profileDir) {
  for (const name of ['.veycraft-cdp-port', 'DevToolsActivePort']) {
    const file = path.join(profileDir, name);
    try {
      if (!fs.existsSync(file)) continue;
      const firstLine = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
      if (/^\d+$/.test(firstLine)) {
        const port = validateCdpPort(firstLine);
        if (port >= 1 && port <= 65535) return port;
      }
    } catch { /* ignore */ }
  }
  return null;
}

function writeRecordedCdpPort(profileDir, port) {
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, '.veycraft-cdp-port'), `${port}\n`, 'utf8');
  } catch { /* non-fatal */ }
}

export function readRecordedCdpSession(profileDir) {
  const file = path.join(profileDir, '.veycraft-cdp-session.json');
  try {
    if (!fs.existsSync(file)) return null;
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(parsed) || typeof parsed.targetId !== 'string' || !parsed.targetId.trim()) return null;
    return {
      targetId: parsed.targetId.trim(),
      port: Number.isInteger(Number(parsed.port)) ? Number(parsed.port) : null,
      origin: typeof parsed.origin === 'string' && /^https?:\/\/[^/?#@]+$/i.test(parsed.origin) ? parsed.origin : null,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch {
    return null;
  }
}

export function writeRecordedCdpSession(profileDir, { targetId, port, url = null } = {}) {
  if (!profileDir || !targetId) return;
  try {
    let origin = null;
    if (url && /^https?:\/\//i.test(String(url))) {
      try {
        const u = new URL(String(url));
        // Store origin only (protocol + host[:port]); never persist credentials, path, query, or fragment.
        if (u.origin && u.origin !== 'null') {
          origin = u.origin;
        }
      } catch { origin = null; }
    }
    const file = path.join(profileDir, '.veycraft-cdp-session.json');
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    refuseSymlink(file, profileDir);
    writeAtomic(
      file,
      JSON.stringify({
        targetId: String(targetId).trim(),
        port: Number.isInteger(Number(port)) ? Number(port) : null,
        origin,
        updated_at: new Date().toISOString(),
      }, null, 2) + '\n',
      { mode: 0o600, boundary: profileDir },
    );
    // On POSIX, 0o600 restricts the session file to the owner only.
    // On Windows NTFS, chmodSync() is a no-op for ACLs; the file inherits the
    // workspace/.chrome-profile directory ACL (all Authenticated Users have
    // modify rights). Protection on Windows relies on the OS user-session
    // boundary, not on file permissions. No POSIX guarantees are claimed here.
    try { fs.chmodSync(file, 0o600); } catch { /* non-fatal; no-op on Windows */ }
  } catch { /* non-fatal */ }
}

export function isLocalPortAvailable(port) {
  const validPort = validateCdpPort(port);
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(validPort, CDP_HOST);
  });
}

export function buildChromeLaunchArgs({
  port = DEFAULT_CDP_PORT,
  profileDir,
  initialUrl = 'about:blank',
} = {}) {
  const validPort = validateCdpPort(port);
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    throw new Error('profileDir must be a non-empty string.');
  }
  return [
    `--remote-debugging-port=${validPort}`,
    `--remote-debugging-address=${CDP_HOST}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    '--window-size=1280,900',
    initialUrl,
  ];
}

export function buildLoginFallbackCommand({
  binary = null,
  port = DEFAULT_CDP_PORT,
  profileDir,
  url = DEFAULT_LOGIN_URL,
  platform = process.platform,
} = {}) {
  const validPort = validateCdpPort(port);
  const safeUrl = url || DEFAULT_LOGIN_URL;
  if (!binary) {
    return `node ./bin/cli.mjs cdp login "${safeUrl}" --port ${validPort}`;
  }
  const args = [
    `--remote-debugging-port=${validPort}`,
    `--user-data-dir="${profileDir}"`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    `"${safeUrl}"`,
  ].join(' ');
  if (platform === 'win32') {
    return `& "${binary}" ${args}`;
  }
  return `"${binary}" ${args}`;
}

export async function closeCdpBrowser({
  root = null,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  home = os.homedir(),
  timeoutMs = 3000,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  isPortAvailableImpl = isLocalPortAvailable,
} = {}) {
  const requestedPort = validateCdpPort(port);
  const profileDir = root ? resolveChromeProfileDir(root, { home }) : null;

  const probe = async (candidatePort) => {
    try {
      const res = await httpRequestImpl({ port: candidatePort, endpointPath: '/json/version', method: 'GET', timeoutMs: 1200 });
      if (res.status >= 200 && res.status < 300) {
        const version = JSON.parse(res.body);
        if (isObj(version) && (version.Browser || version.webSocketDebuggerUrl || version['Protocol-Version'])) {
          return version;
        }
      }
      return null;
    } catch {
      return null;
    }
  };

  let activePort = requestedPort;
  let version = await probe(requestedPort);
  if (!version && !portExplicit && profileDir) {
    const recordedPort = readRecordedCdpPort(profileDir);
    if (recordedPort && recordedPort !== requestedPort) {
      const recVer = await probe(recordedPort);
      if (recVer) {
        activePort = recordedPort;
        version = recVer;
      }
    }
  }

  if (!version) {
    return {
      ok: true,
      closed: false,
      already_stopped: true,
      port: activePort,
      port_released: true,
      profile_dir: profileDir,
    };
  }

  const wsUrl = version?.webSocketDebuggerUrl;
  let closeSent = false;
  if (typeof wsUrl === 'string' && wsUrl) {
    const client = new CdpClient(wsUrl, { port: activePort, WebSocketImpl, defaultTimeoutMs: Math.min(timeoutMs, 3000) });
    await client.connect();
    try {
      await client.send('Browser.close', {}, { timeoutMs: Math.min(timeoutMs, 2500) }).catch(() => {});
      closeSent = true;
    } finally {
      await client.close();
    }
  } else {
    // Fallback: close via active page target if browser-level wsUrl is missing
    const targets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 1500, httpRequestImpl }).catch(() => []);
    const target = selectCdpTarget(targets, { port: activePort });
    if (target?.webSocketDebuggerUrl) {
      const client = new CdpClient(target.webSocketDebuggerUrl, { port: activePort, WebSocketImpl, defaultTimeoutMs: Math.min(timeoutMs, 3000) });
      await client.connect();
      try {
        await client.send('Browser.close', {}, { timeoutMs: Math.min(timeoutMs, 2500) }).catch(() => {});
        closeSent = true;
      } finally {
        await client.close();
      }
    }
  }

  // Wait up to timeoutMs (default 3s) for the debugging port to release so workspace/.chrome-profile is unlocked.
  let portReleased = false;
  const deadline = Date.now() + Math.max(250, timeoutMs);
  while (Date.now() < deadline) {
    const stillAlive = await probe(activePort);
    if (!stillAlive) {
      const free = await isPortAvailableImpl(activePort).catch(() => true);
      if (free) {
        portReleased = true;
        break;
      }
    }
    await sleep(150);
  }

  if (profileDir) {
    for (const markerName of ['.veycraft-cdp-port', '.veycraft-cdp-session.json']) {
      try {
        const marker = path.join(profileDir, markerName);
        if (fs.existsSync(marker)) fs.unlinkSync(marker);
      } catch { /* non-fatal */ }
    }
  }

  return {
    ok: true,
    closed: closeSent,
    already_stopped: false,
    port: activePort,
    port_released: portReleased,
    profile_dir: profileDir,
  };
}

export async function surfaceCdpWindow(client, targetId, {
  left = 80,
  top = 60,
  width = 1280,
  height = 900,
  timeoutMs = 4000,
} = {}) {
  let windowId = null;
  let windowState = null;
  let boundsApplied = false;
  let bringToFrontOk = false;
  if (targetId) {
    try {
      const winInfo = await client.send('Browser.getWindowForTarget', { targetId }, { timeoutMs });
      if (Number.isInteger(winInfo?.windowId)) {
        windowId = winInfo.windowId;
        windowState = typeof winInfo.bounds?.windowState === 'string' ? winInfo.bounds.windowState : 'normal';
        if (windowState !== 'normal') {
          await client.send('Browser.setWindowBounds', {
            windowId,
            bounds: { windowState: 'normal' },
          }, { timeoutMs }).catch(() => {});
        }
        await client.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal', left, top, width, height },
        }, { timeoutMs });
        boundsApplied = true;
        windowState = 'normal';
      }
    } catch {
      // Browser domain may be restricted on some targets; continue to Page.bringToFront
    }
  }
  try {
    await client.send('Page.bringToFront', {}, { timeoutMs });
    bringToFrontOk = true;
  } catch {
    bringToFrontOk = false;
  }
  const osWindowDetected = Boolean(Number.isInteger(windowId) && windowState !== 'minimized');
  return {
    window_id: windowId,
    window_state: windowState,
    bounds_applied: boundsApplied,
    bring_to_front_ok: bringToFrontOk,
    os_window_detected: osWindowDetected,
  };
}

export async function ensureCdpChrome({
  root,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  initialUrl = 'about:blank',
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  launch = true,
  launchTimeoutMs = 15000,
  httpRequestImpl = httpRequestLocalCdp,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
} = {}) {
  const requestedPort = validateCdpPort(port);
  const profileDir = resolveChromeProfileDir(root, { home });

  const probePort = async (candidatePort, timeoutMs = 1200) => {
    try {
      const res = await httpRequestImpl({ port: candidatePort, endpointPath: '/json/version', method: 'GET', timeoutMs });
      if (res.status >= 200 && res.status < 300) {
        const version = JSON.parse(res.body);
        if (isObj(version) && (version.Browser || version.webSocketDebuggerUrl || version['Protocol-Version'])) {
          return { state: 'cdp', version };
        }
      }
      return { state: 'occupied', status: res.status };
    } catch (err) {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH')) {
        return { state: 'free' };
      }
      return { state: 'error', error: err };
    }
  };

  // 1. Probe requested port first (default 9222)
  const firstProbe = await probePort(requestedPort);
  if (firstProbe.state === 'cdp') {
    return {
      connected: true,
      launched: false,
      host: CDP_HOST,
      port: requestedPort,
      profile_dir: profileDir,
      binary: null,
      version: firstProbe.version,
    };
  }

  // 2. When --port was not explicitly forced, reuse an already-running workspace profile CDP port (e.g. if 9222 is held by another Chrome)
  if (!portExplicit) {
    const recordedPort = readRecordedCdpPort(profileDir);
    if (recordedPort && recordedPort !== requestedPort) {
      const recProbe = await probePort(recordedPort);
      if (recProbe.state === 'cdp') {
        return {
          connected: true,
          launched: false,
          host: CDP_HOST,
          port: recordedPort,
          profile_dir: profileDir,
          binary: null,
          version: recProbe.version,
        };
      }
    }
    // If default port 9222 is occupied by a non-CDP HTTP server (e.g. Chrome 136+ default profile returning 404), check fallback range for an existing CDP Chrome
    if (firstProbe.state === 'occupied') {
      for (let p = requestedPort + 1; p <= Math.min(requestedPort + 10, 65535); p++) {
        const pProbe = await probePort(p, 400);
        if (pProbe.state === 'cdp') {
          writeRecordedCdpPort(profileDir, p);
          return {
            connected: true,
            launched: false,
            host: CDP_HOST,
            port: p,
            profile_dir: profileDir,
            binary: null,
            version: pProbe.version,
          };
        }
      }
    }
  }

  if (!launch) {
    throw new Error(
      `Chrome CDP is not running on ${CDP_HOST}:${requestedPort} (--no-launch set). Run \`veycraft cdp status --port ${requestedPort}\` to auto-launch Chrome.`,
    );
  }

  // 3. Determine launch port (if explicit port is occupied by non-CDP service, fail fast instead of timing out)
  let launchPort = requestedPort;
  const requestedAvailable = firstProbe.state === 'occupied' ? false : await isPortAvailableImpl(requestedPort);
  if (!requestedAvailable) {
    if (portExplicit) {
      throw new Error(
        `Port ${requestedPort} on ${CDP_HOST} is already in use by another process (not a compatible CDP HTTP endpoint). Pass a free port with \`--port ${Math.min(requestedPort + 1, 65535)}\`.`,
      );
    }
    let foundFree = null;
    for (let p = requestedPort + 1; p <= Math.min(requestedPort + 20, 65535); p++) {
      if (await isPortAvailableImpl(p)) {
        foundFree = p;
        break;
      }
    }
    if (!foundFree) {
      throw new Error(`No free local CDP port found on ${CDP_HOST} in range ${requestedPort}..${Math.min(requestedPort + 20, 65535)}.`);
    }
    launchPort = foundFree;
  }

  const binary = detectBrowserImpl({ platform, env, home });
  if (!binary) {
    throw new Error(
      'Could not find Chrome, Chromium, or Microsoft Edge on this machine. Install Google Chrome or Microsoft Edge, or start Chrome manually with `--remote-debugging-port=' + launchPort + '`.',
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const args = buildChromeLaunchArgs({
    port: launchPort,
    profileDir,
    initialUrl,
  });

  const child = spawnImpl(binary, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  if (child && typeof child.unref === 'function') {
    child.unref();
  }

  const deadline = Date.now() + launchTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(250);
    const ready = await probePort(launchPort);
    if (ready.state === 'cdp') {
      writeRecordedCdpPort(profileDir, launchPort);
      return {
        connected: true,
        launched: true,
        host: CDP_HOST,
        port: launchPort,
        profile_dir: profileDir,
        binary,
        version: ready.version,
      };
    }
  }

  const fallbackCommand = buildLoginFallbackCommand({
    binary,
    port: launchPort,
    profileDir,
    url: initialUrl,
    platform,
  });
  const err = new Error(
    `Launched browser (${binary}) with profile "${profileDir}", but CDP did not become ready on ${CDP_HOST}:${launchPort} within ${launchTimeoutMs}ms.`,
  );
  err.code = 'CDP_LAUNCH_TIMEOUT';
  err.fallbackCommand = fallbackCommand;
  err.port = launchPort;
  err.profileDir = profileDir;
  throw err;
}

export class CdpClient {
  constructor(wsUrl, {
    port = DEFAULT_CDP_PORT,
    WebSocketImpl = globalThis.WebSocket,
    connectTimeoutMs = 10000,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this.wsUrl = validateCdpWsUrl(wsUrl, port);
    this.WebSocketImpl = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect() {
    if (typeof this.WebSocketImpl !== 'function') {
      throw makeCdpError('cdp_connection_failed', `Built-in WebSocket is required (Node.js >= ${MIN_CDP_NODE_MAJOR}).`);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(makeCdpError('cdp_timeout', `Timed out connecting to CDP WebSocket ${this.wsUrl} after ${this.connectTimeoutMs}ms.`));
      }, this.connectTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this);
      };

      const onError = (ev) => {
        const msg = ev?.message || ev?.error?.message || 'WebSocket connection error';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeCdpError('cdp_connection_failed', `CDP WebSocket error (${this.wsUrl}): ${msg}`));
          return;
        }
        this._rejectAllPending(makeCdpError('cdp_connection_failed', `CDP WebSocket error: ${msg}`));
      };

      const onClose = () => {
        this.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(makeCdpError('target_closed', `CDP WebSocket closed before opening (${this.wsUrl}).`));
          return;
        }
        this._rejectAllPending(makeCdpError('target_closed', 'CDP WebSocket connection closed.'));
      };

      const onMessage = (ev) => {
        let msg;
        try {
          msg = parseCdpMessage(ev?.data !== undefined ? ev.data : ev);
        } catch {
          return;
        }
        if (msg.kind === 'response') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const detail = msg.error.data ? ` (${msg.error.data})` : '';
            entry.reject(new Error(`CDP error ${msg.error.code ?? ''}: ${msg.error.message || 'Unknown error'}${detail}`.trim()));
          } else {
            entry.resolve(msg.result);
          }
        } else if (msg.kind === 'event') {
          const set = this.listeners.get(msg.method);
          if (!set) return;
          for (const fn of [...set]) {
            try { fn(msg.params); } catch { /* ignore listener errors */ }
          }
        }
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
        ws.addEventListener('close', onClose);
        ws.addEventListener('message', onMessage);
      } else if (typeof ws.on === 'function') {
        ws.on('open', onOpen);
        ws.on('error', onError);
        ws.on('close', onClose);
        ws.on('message', onMessage);
      } else {
        clearTimeout(timer);
        reject(new Error('Unsupported WebSocket implementation (missing addEventListener/on).'));
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.off(method, handler);
  }

  off(method, handler) {
    const set = this.listeners.get(method);
    if (set) set.delete(handler);
  }

  waitForEvent(method, { timeoutMs = this.defaultTimeoutMs, predicate = () => true } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(makeCdpError('cdp_timeout', `Timed out waiting for CDP event "${method}" after ${timeoutMs}ms.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const off = this.on(method, (params) => {
        if (!predicate(params)) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  send(method, params = {}, { timeoutMs = this.defaultTimeoutMs } = {}) {
    if (!this.ws || this.closed) {
      return Promise.reject(makeCdpError('target_closed', 'CDP WebSocket is not connected.'));
    }
    const id = this.nextId++;
    const payload = buildCdpRequest(id, method, params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(makeCdpError('cdp_timeout', `CDP call "${method}" (id=${id}) timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  async close() {
    this.closed = true;
    this._rejectAllPending(new Error('CDP client closed.'));
    this.listeners.clear();
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    try {
      if (ws.readyState !== 3) {
        await new Promise((resolve) => {
          const done = () => resolve();
          const t = setTimeout(done, 400);
          if (typeof t.unref === 'function') t.unref();
          if (typeof ws.addEventListener === 'function') {
            ws.addEventListener('close', () => { clearTimeout(t); done(); }, { once: true });
          } else if (typeof ws.once === 'function') {
            ws.once('close', () => { clearTimeout(t); done(); });
          }
          try { ws.close(); } catch { clearTimeout(t); done(); }
        });
      }
    } catch { /* ignore */ }
  }
}

export async function evalInPage(client, expression, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  throwOnSideEffect = false,
  awaitPromise = true,
} = {}) {
  const params = {
    expression,
    awaitPromise: Boolean(awaitPromise),
    returnByValue: true,
    ...(throwOnSideEffect ? { throwOnSideEffect: true } : {}),
  };
  const res = await client.send('Runtime.evaluate', params, { timeoutMs });

  if (res?.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description
      || res.exceptionDetails.text
      || 'JavaScript evaluation failed';
    throw new Error(`Page eval error: ${desc}`);
  }
  if (!res || !res.result) return undefined;
  if (Object.prototype.hasOwnProperty.call(res.result, 'value')) {
    return res.result.value;
  }
  if (res.result.type === 'undefined') return undefined;
  return res.result.description ?? null;
}


export async function reconnectCdpTarget({
  root,
  port = DEFAULT_CDP_PORT,
  portExplicit = false,
  targetId = null,
  urlMatch = null,
  strictTarget = Boolean(targetId || urlMatch),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = 3,
  retryDelayMs = 150,
  reconnecting = true,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
  sleepImpl = sleep,
} = {}) {
  const validPort = validateCdpPort(port);
  const profileDir = resolveChromeProfileDir(root, { home });
  const attempts = Math.max(1, Number(maxRetries) || 3);
  let lastErr = null;
  let currentTarget = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const targets = await fetchCdpJson(validPort, '/json/list', {
        timeoutMs: Math.min(timeoutMs, 4000),
        httpRequestImpl,
      });
      const selected = selectCdpTarget(targets, {
        targetId: targetId || currentTarget?.id || null,
        urlMatch: targetId ? null : urlMatch,
        strictUrlMatch: Boolean(!targetId && urlMatch),
        port: validPort,
      });
      if (!selected) {
        const refLabel = targetId ? `--target "${targetId}"` : (urlMatch ? `--url-match "${urlMatch}"` : 'active page');
        const notFoundErr = makeCdpError(
          attempt > 1 && currentTarget ? 'target_closed' : 'target_not_found',
          `No CDP page target found matching ${refLabel} on ${CDP_HOST}:${validPort}.`,
          { targetId: targetId || currentTarget?.id || null, urlMatch, port: validPort },
        );
        lastErr = notFoundErr;
        if (attempt < attempts && retryDelayMs > 0) {
          await sleepImpl(retryDelayMs);
          continue;
        }
        throw notFoundErr;
      }
      if (typeof selected.webSocketDebuggerUrl !== 'string' || !selected.webSocketDebuggerUrl.trim()) {
        throw makeCdpError('cdp_connection_failed', `CDP target on ${CDP_HOST}:${validPort} did not return a valid webSocketDebuggerUrl.`);
      }
      currentTarget = selected;
      const client = new CdpClient(selected.webSocketDebuggerUrl, {
        port: validPort,
        WebSocketImpl,
        defaultTimeoutMs: timeoutMs,
      });
      await client.connect();
      writeRecordedCdpSession(profileDir, {
        targetId: selected.id || null,
        port: validPort,
        url: selected.url || null,
      });
      return {
        chrome: {
          connected: true,
          launched: false,
          host: CDP_HOST,
          port: validPort,
          profile_dir: profileDir,
        },
        target: selected,
        client,
        reconnected: reconnecting,
        attempts: attempt,
      };
    } catch (err) {
      lastErr = err;
      const code = classifyCdpError(err);
      const retryable = code === 'target_not_found' || code === 'target_closed' || code === 'cdp_connection_failed' || code === 'cdp_timeout';
      if (attempt < attempts && retryable) {
        if (retryDelayMs > 0) await sleepImpl(retryDelayMs);
        continue;
      }
      if (reconnecting && code !== 'target_not_found' && code !== 'target_closed') {
        throw makeCdpError(
          'session_reconnect_failed',
          `Failed to reconnect to CDP target "${targetId || urlMatch || 'active'}" after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
          { targetId: targetId || null, urlMatch, port: validPort, causeCode: code },
        );
      }
      throw err;
    }
  }
  throw lastErr || makeCdpError(
    strictTarget ? 'target_not_found' : 'session_reconnect_failed',
    `Unable to reconnect CDP target on ${CDP_HOST}:${validPort}.`,
  );
}

export async function connectToActiveTarget({
  root,
  port,
  portExplicit = false,
  initialUrl = 'about:blank',
  targetId = null,
  urlMatch = null,
  newTab = false,
  noLaunch = false,
  allowSessionLookup = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  launchTimeoutMs = 15000,
  maxRetries = 3,
  retryDelayMs = 150,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  httpRequestImpl = httpRequestLocalCdp,
  WebSocketImpl = globalThis.WebSocket,
  detectBrowserImpl = detectHeadlessBrowser,
  spawnImpl = spawn,
  isPortAvailableImpl = isLocalPortAvailable,
  sleepImpl = sleep,
}) {
  const strictTarget = Boolean((targetId || urlMatch) && !newTab);
  const effectiveLaunch = Boolean(!noLaunch && !strictTarget);
  let chrome;
  try {
    chrome = await ensureCdpChrome({
      root,
      port,
      portExplicit,
      initialUrl,
      home,
      env,
      platform,
      launch: effectiveLaunch,
      launchTimeoutMs,
      httpRequestImpl,
      detectBrowserImpl,
      spawnImpl,
      isPortAvailableImpl,
    });
  } catch (err) {
    if (err && typeof err.cdpErrorCode === 'string') throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = makeCdpError(classifyCdpError(err, 'cdp_connection_failed'), msg, {
      fallbackCommand: err?.fallbackCommand,
      port: err?.port,
      profileDir: err?.profileDir,
    });
    throw wrapped;
  }
  const activePort = chrome.port;
  const profileDir = chrome.profile_dir || resolveChromeProfileDir(root, { home });

  let target = null;
  if (newTab) {
    target = await createCdpBlankTab(activePort, { httpRequestImpl });
  } else if (strictTarget) {
    const conn = await reconnectCdpTarget({
      root,
      port: activePort,
      portExplicit: true,
      targetId,
      urlMatch,
      strictTarget: true,
      timeoutMs,
      maxRetries,
      retryDelayMs,
      reconnecting: false,
      home,
      env,
      platform,
      httpRequestImpl,
      WebSocketImpl,
      detectBrowserImpl,
      spawnImpl,
      isPortAvailableImpl,
      sleepImpl,
    });
    conn.chrome = chrome;
    return conn;
  } else {
    const targets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 4000, httpRequestImpl });
    const recorded = allowSessionLookup ? readRecordedCdpSession(profileDir) : null;
    if (recorded?.targetId) {
      target = selectCdpTarget(targets, { targetId: recorded.targetId, port: activePort });
      if (!target) {
        throw makeCdpError(
          'target_not_found',
          `Stale recorded CDP session target "${recorded.targetId}" no longer exists on ${CDP_HOST}:${activePort}. Refusing to switch to another tab; run \`veycraft cdp open <url>\` or specify \`--target-id\`.`,
          { targetId: recorded.targetId, port: activePort },
        );
      }
    }
    if (!target) {
      target = selectCdpTarget(targets, { targetId, urlMatch, port: activePort });
    }
    if (!target) {
      target = await createCdpBlankTab(activePort, { httpRequestImpl });
    }
  }

  if (!target || typeof target.webSocketDebuggerUrl !== 'string') {
    throw makeCdpError('cdp_connection_failed', `CDP target on ${CDP_HOST}:${activePort} did not return a valid webSocketDebuggerUrl.`);
  }

  const attempts = Math.max(1, Number(maxRetries) || 3);
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let activeTarget = target;
    if (attempt > 1 && activeTarget?.id) {
      const refreshedTargets = await fetchCdpJson(activePort, '/json/list', { timeoutMs: 3000, httpRequestImpl }).catch(() => null);
      const refreshed = selectCdpTarget(refreshedTargets, { targetId: activeTarget.id, port: activePort });
      if (refreshed) activeTarget = refreshed;
    }
    const client = new CdpClient(activeTarget.webSocketDebuggerUrl, {
      port: activePort,
      WebSocketImpl,
      defaultTimeoutMs: timeoutMs,
    });
    try {
      await client.connect();
      writeRecordedCdpSession(profileDir, {
        targetId: activeTarget.id || null,
        port: activePort,
        url: activeTarget.url || null,
      });
      return { chrome, target: activeTarget, client };
    } catch (err) {
      lastErr = err;
      const code = classifyCdpError(err);
      if (attempt < attempts && (code === 'cdp_connection_failed' || code === 'target_closed' || code === 'cdp_timeout')) {
        if (retryDelayMs > 0) await sleepImpl(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || makeCdpError('cdp_connection_failed', `Failed to connect to CDP target on ${CDP_HOST}:${activePort}.`);
}
