import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withChromeTestLock, launchIsolatedHeadlessChrome } from './chrome-test-lock.mjs';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);
const REPO_ROOT = path.resolve(BIN_DIR, '..');

const {
  CDP_HOST,
  DEFAULT_CDP_PORT,
  DEFAULT_LOGIN_URL,
  MIN_CDP_NODE_MAJOR,
  checkCdpRuntimeSupport,
  assertCdpRuntimeSupport,
  validateCdpPort,
  validateCdpHttpUrl,
  buildCdpHttpUrl,
  validateCdpWsUrl,
  validateNavigationUrl,
  validateNavigationUrlAsync,
  validateReadOnlyCdpEvalExpression,
  validateLocalUploadPath,
  resolveChromeProfileDir,
  buildCdpRequest,
  parseCdpMessage,
  selectCdpTarget,
  detectNewCdpTarget,
  waitForNewCdpTarget,
  computeHumanJitterMs,
  sleepHumanJitter,
  verifySubmissionReceipt,
  createSubmitApprovalGrant,
  verifyAndConsumeSubmitApproval,
  computeFormStateSha256,
  parseCdpArgs,
  CdpClient,
  buildChromeLaunchArgs,
  buildLoginFallbackCommand,
  closeCdpBrowser,
  surfaceCdpWindow,
  clickCdpSelector,
  fillCdpSelector,
  dispatchTrustedMouseClick,
  isLikelyFinalSubmitTarget,
  validateUploadTriggerTarget,
  evaluateCdpSubmitGuard,
  parseFillManyInput,
  CDP_ERROR_CODES,
  UPLOAD_STATES,
  classifyCdpError,
  isFileAcceptedByAcceptAttr,
  evaluateUploadVerificationState,
  readRecordedCdpSession,
  writeRecordedCdpSession,
  reconnectCdpTarget,
  ensureCdpChrome,
  runCdpCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.listeners = new Map();
    queueMicrotask(() => {
      if (this.readyState === 3) return;
      this.readyState = 1;
      this._emit('open', {});
    });
  }

  addEventListener(type, fn, opts = {}) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    const wrapped = opts?.once
      ? (ev) => { this.listeners.get(type)?.delete(wrapped); fn(ev); }
      : fn;
    this.listeners.get(type).add(wrapped);
  }

  _emit(type, ev) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) fn(ev);
  }

  send(payload) {
    this.sent.push(payload);
    const req = JSON.parse(payload);
    const responder = MockWebSocket.handler;
    if (typeof responder === 'function') {
      responder(this, req);
    }
  }

  receive(obj) {
    const data = typeof obj === 'string' ? obj : JSON.stringify(obj);
    this._emit('message', { data });
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this._emit('close', {}));
  }
}

test('1. Node >= 22 runtime check fails gracefully on Node < 22 or missing WebSocket', async () => {
  const oldNode = checkCdpRuntimeSupport({ nodeVersion: '20.18.0', WebSocketImpl: undefined, fetchImpl: globalThis.fetch });
  assert.equal(oldNode.ok, false);
  assert.equal(oldNode.node_major, 20);
  assert.match(oldNode.error, /Node\.js >= 22/i);
  assert.throws(() => assertCdpRuntimeSupport({ nodeVersion: '18.20.4' }), /Node\.js >= 22/i);

  const missingWs = checkCdpRuntimeSupport({ nodeVersion: '22.5.0', WebSocketImpl: undefined, fetchImpl: globalThis.fetch });
  assert.equal(missingWs.ok, false);
  assert.match(missingWs.error, /WebSocket/i);

  const okNode = checkCdpRuntimeSupport({ nodeVersion: '22.11.0', WebSocketImpl: MockWebSocket, fetchImpl: () => {} });
  assert.equal(okNode.ok, true);
  assert.equal(okNode.node_major, MIN_CDP_NODE_MAJOR);

  // CLI wrapper returns graceful exitCode=1 + JSON error on Node < 22
  const cliRes = await runCdpCli(REPO_ROOT, ['status', '--json'], { nodeVersion: '20.11.0' });
  assert.equal(cliRes.exitCode, 1);
  assert.equal(cliRes.data.ok, false);
  assert.match(cliRes.data.error, /Node\.js >= 22/i);
});

test('2. Strict 127.0.0.1 SSRF and URL safety validation blocks remote hosts, localhost aliases, and dangerous schemes', () => {
  assert.equal(CDP_HOST, '127.0.0.1');
  assert.equal(DEFAULT_CDP_PORT, 9222);

  // Port validation
  assert.equal(validateCdpPort(9222), 9222);
  assert.equal(validateCdpPort('9333'), 9333);
  for (const badPort of [0, -1, 65536, '9222a', '', null, NaN]) {
    assert.throws(() => validateCdpPort(badPort), /Invalid CDP port/i);
  }

  // HTTP endpoint validation (strict 127.0.0.1 only)
  assert.equal(buildCdpHttpUrl(9222, '/json/list'), 'http://127.0.0.1:9222/json/list');
  assert.equal(validateCdpHttpUrl('http://127.0.0.1:9222/json/version', 9222), 'http://127.0.0.1:9222/json/version');
  for (const badHttp of [
    'http://localhost:9222/json/list',
    'http://[::1]:9222/json/list',
    'http://0.0.0.0:9222/json/list',
    'http://169.254.169.254:9222/latest/meta-data/',
    'http://evil.example:9222/json/list',
    'https://127.0.0.1:9222/json/list',
    'http://user:pass@127.0.0.1:9222/json/list',
    'http://127.0.0.1:9999/json/list',
  ]) {
    assert.throws(() => validateCdpHttpUrl(badHttp, 9222), /SSRF|Refusing|mismatch/i, `Expected rejection for ${badHttp}`);
  }
  assert.throws(() => buildCdpHttpUrl(9222, '//evil.com/json'), /Invalid CDP endpoint path/i);
  assert.throws(() => buildCdpHttpUrl(9222, '/@evil.com'), /Invalid CDP endpoint path/i);

  // WebSocket endpoint validation (strict ws://127.0.0.1:<port>/devtools/...)
  assert.equal(
    validateCdpWsUrl('ws://127.0.0.1:9222/devtools/page/ABC123', 9222),
    'ws://127.0.0.1:9222/devtools/page/ABC123',
  );
  for (const badWs of [
    'ws://localhost:9222/devtools/page/ABC',
    'ws://[::1]:9222/devtools/page/ABC',
    'ws://192.168.1.10:9222/devtools/page/ABC',
    'wss://127.0.0.1:9222/devtools/page/ABC',
    'http://127.0.0.1:9222/devtools/page/ABC',
    'ws://user:pw@127.0.0.1:9222/devtools/page/ABC',
    'ws://127.0.0.1:9223/devtools/page/ABC',
    'ws://127.0.0.1:9222/not-devtools/page/ABC',
  ]) {
    assert.throws(() => validateCdpWsUrl(badWs, 9222), /SSRF|Refusing|mismatch/i, `Expected rejection for ${badWs}`);
  }

  // Navigation URL validation (blocks private/local/loopback/LAN/metadata by default)
  assert.equal(validateNavigationUrl('https://www.linkedin.com/jobs/'), 'https://www.linkedin.com/jobs/');
  // Explicit local-only test mode allows strictly 127.0.0.1 on non-CDP ports
  assert.equal(validateNavigationUrl('http://127.0.0.1:4310/', { allowLoopback: true }), 'http://127.0.0.1:4310/');
  assert.throws(() => validateNavigationUrl('http://127.0.0.1:9222/json/list', { cdpPort: 9222, allowLoopback: true }), /SSRF/i);
  assert.throws(() => validateNavigationUrl('http://192.168.1.50/admin', { allowLoopback: true }), /SSRF/i);
  for (const badNav of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'chrome://settings',
    'chrome-extension://abcdef/index.html',
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://127.0.0.1:9222/json/list',
    'http://127.0.0.1:4310/',
    'http://localhost:8080/',
    'http://[::1]:8080/',
    'http://10.0.0.5/internal',
    'http://172.16.0.12/internal',
    'http://192.168.1.1/router',
    'http://service.internal/api',
    'http://user:pass@boards.greenhouse.io/acme',
  ]) {
    assert.throws(() => validateNavigationUrl(badNav, { cdpPort: 9222 }), /Refusing|SSRF/i, `Expected rejection for ${badNav}`);
  }
});

test('3. selectCdpTarget filters non-page & untrusted targets, prefers active HTTP(S) pages, and honors --target', () => {
  const targets = [
    { id: 'sw-1', type: 'service_worker', url: 'https://www.linkedin.com/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sw1' },
    { id: 'bad-host', type: 'page', url: 'https://evil.example/', webSocketDebuggerUrl: 'ws://evil.example:9222/devtools/page/bad' },
    { id: 'ext-1', type: 'page', url: 'chrome-extension://xyz/popup.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ext1' },
    { id: 'dt-1', type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/dt1' },
    { id: 'blank-1', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/blank1' },
    { id: 'li-1', type: 'page', url: 'https://www.linkedin.com/jobs/', title: 'LinkedIn Jobs', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/li1' },
    { id: 'gh-2', type: 'page', url: 'https://boards.greenhouse.io/acme', title: 'Acme Careers', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/gh2' },
  ];

  // Prefers active HTTP(S) page over chrome-extension, devtools, and about:blank
  const primary = selectCdpTarget(targets, { port: 9222 });
  assert.equal(primary?.id, 'li-1');

  // Exact and prefix --target selection
  assert.equal(selectCdpTarget(targets, { targetId: 'gh-2', port: 9222 })?.id, 'gh-2');
  assert.equal(selectCdpTarget(targets, { targetId: 'gh-', port: 9222 })?.id, 'gh-2');
  assert.equal(selectCdpTarget(targets, { targetId: 'nonexistent', port: 9222 }), null);
  // Untrusted host target is never selectable even by ID
  assert.equal(selectCdpTarget(targets, { targetId: 'bad-host', port: 9222 }), null);

  // URL substring match
  assert.equal(selectCdpTarget(targets, { urlMatch: 'greenhouse', port: 9222 })?.id, 'gh-2');

  // Falls back to about:blank when no HTTP(S) page exists
  const onlyBlank = selectCdpTarget([targets[2], targets[4]], { port: 9222 });
  assert.equal(onlyBlank?.id, 'blank-1');
});

test('4. CDP JSON-RPC message framing (buildCdpRequest & parseCdpMessage) validates frames strictly', () => {
  const reqStr = buildCdpRequest(7, 'Page.navigate', { url: 'https://example.org' });
  assert.deepEqual(JSON.parse(reqStr), {
    id: 7,
    method: 'Page.navigate',
    params: { url: 'https://example.org' },
  });
  assert.throws(() => buildCdpRequest(0, 'Page.enable'), /positive integer/i);
  assert.throws(() => buildCdpRequest(1, ''), /non-empty string/i);
  assert.throws(() => buildCdpRequest(1, 'Page.enable', ['bad']), /plain object/i);

  const resp = parseCdpMessage(JSON.stringify({ id: 7, result: { frameId: 'F1' } }));
  assert.deepEqual(resp, { kind: 'response', id: 7, result: { frameId: 'F1' }, error: null });

  const errResp = parseCdpMessage(Buffer.from(JSON.stringify({ id: 8, error: { code: -32000, message: 'No node found' } })));
  assert.equal(errResp.kind, 'response');
  assert.equal(errResp.id, 8);
  assert.equal(errResp.error.message, 'No node found');

  const evt = parseCdpMessage(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 123.4 } }));
  assert.deepEqual(evt, { kind: 'event', method: 'Page.loadEventFired', params: { timestamp: 123.4 } });

  assert.throws(() => parseCdpMessage('{bad json'), /Malformed CDP JSON/i);
  assert.throws(() => parseCdpMessage('{}'), /missing both/i);
});

test('5. parseCdpArgs parses subcommands, flags, negative values, and error diagnostics', () => {
  assert.equal(parseCdpArgs([]).subcommand, 'help');
  assert.equal(parseCdpArgs(['--help']).subcommand, 'help');

  const st = parseCdpArgs(['status', '--port', '9333', '--no-launch', '--json']);
  assert.equal(st.error, null);
  assert.equal(st.subcommand, 'status');
  assert.equal(st.port, 9333);
  assert.equal(st.noLaunch, true);
  assert.equal(st.json, true);

  const snap = parseCdpArgs(['snapshot', '--max-chars=4000', '--target=TAB1']);
  assert.equal(snap.error, null);
  assert.equal(snap.subcommand, 'snapshot');
  assert.equal(snap.maxChars, 4000);
  assert.equal(snap.targetId, 'TAB1');

  const fillNeg = parseCdpArgs(['fill', '#delta', '-5%']);
  assert.equal(fillNeg.error, null);
  assert.equal(fillNeg.subcommand, 'fill');
  assert.deepEqual(fillNeg.positionals, ['#delta', '-5%']);

  const evalNeg = parseCdpArgs(['eval', '-1 + 42']);
  assert.equal(evalNeg.error, null);
  assert.equal(evalNeg.subcommand, 'eval');
  assert.deepEqual(evalNeg.positionals, ['-1 + 42']);

  assert.match(parseCdpArgs(['open']).error, /Usage: veycraft cdp open/i);
  assert.match(parseCdpArgs(['fill', '#only-selector']).error, /Usage: veycraft cdp fill/i);
  assert.match(parseCdpArgs(['unknown']).error, /Unknown cdp subcommand/i);
  assert.match(parseCdpArgs(['status', '--port', '99999']).error, /Invalid CDP port/i);
  assert.match(parseCdpArgs(['snapshot', '--max-chars', '10']).error, /--max-chars requires/i);
  assert.match(parseCdpArgs(['status', '--bogus']).error, /Unknown option/i);
});

test('6. End-to-end mock CDP runCdpCli executes status, open, snapshot, eval, click, and fill without GUI Chrome', async () => {
  const wsDir = makeTempDir('veycraft-cdp-mock-');
  try {
    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/134.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([
            {
              id: 'TAB-1',
              type: 'page',
              title: 'LinkedIn Jobs',
              url: 'https://www.linkedin.com/jobs/',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-1',
            },
          ]),
        };
      }
      throw new Error(`Unexpected HTTP path ${endpointPath}`);
    };

    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Page.enable' || req.method === 'Runtime.enable' || req.method === 'Page.bringToFront' || req.method === 'Browser.setWindowBounds' || req.method === 'Fetch.enable' || req.method === 'Fetch.disable') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Browser.getWindowForTarget') {
        sock.receive({ id: req.id, result: { windowId: 101, bounds: { windowState: 'normal' } } });
        return;
      }
      if (req.method === 'Page.navigate') {
        sock.receive({ id: req.id, result: { frameId: 'FRAME-1' } });
        setTimeout(() => sock.receive({ method: 'Page.loadEventFired', params: { timestamp: 1 } }), 10);
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        const expr = String(req.params?.expression || '');
        if (expr.includes('__cdpInspectClick') || expr.includes('clicked: true')) {
          sock.receive({ id: req.id, result: { result: { type: 'object', value: { ok: true, clicked: true, selector: '#next-btn', tag: 'button', text: 'Next', url_before: 'https://www.linkedin.com/jobs/view/123/' } } } });
          return;
        }
        if (expr.includes('document.title') && expr.includes('window.location.href') && !expr.includes('MAX_CHARS')) {
          sock.receive({ id: req.id, result: { result: { type: 'object', value: { url: 'https://www.linkedin.com/jobs/view/123/', title: 'Senior Engineer | LinkedIn' } } } });
          return;
        }
        if (expr.includes('MAX_CHARS')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  untrusted_external_data: true,
                  url: 'https://www.linkedin.com/jobs/view/123/',
                  title: 'Senior Engineer | LinkedIn',
                  ready_state: 'complete',
                  auth_or_challenge_detected: null,
                  total_chars: 42,
                  truncated: false,
                  text: 'Senior Full-Stack Engineer — Remote (EMEA)',
                  links_count: 1,
                  links: [{ text: 'Apply', href: 'https://boards.greenhouse.io/acme/1', selector: '#apply-link' }],
                  fields_count: 1,
                  fields: [{ tag: 'input', type: 'text', label: 'Full Name', name: 'name', id: 'full_name', value: '', required: true, disabled: false, selector: '#full_name' }],
                  buttons_count: 1,
                  buttons: [{ text: 'Next', type: 'button', disabled: false, selector: '#next-btn' }],
                  honeypots_detected: 0,
                },
              },
            },
          });
          return;
        }
        if (expr.includes('__cdpInspectClick') || expr.includes('clicked: true')) {
          sock.receive({ id: req.id, result: { result: { type: 'object', value: { ok: true, clicked: true, selector: '#next-btn', tag: 'button', text: 'Next', url_before: 'https://www.linkedin.com/jobs/view/123/' } } } });
          return;
        }
        if (expr.includes('__cdpInspectFill') || expr.includes('filled: true')) {
          sock.receive({ id: req.id, result: { result: { type: 'object', value: { ok: true, filled: true, selector: '#full_name', tag: 'input', type: 'text', read_back_value: 'Alex Morgan' } } } });
          return;
        }
        if (expr === 'String(window.location.href || "")') {
          sock.receive({ id: req.id, result: { result: { type: 'string', value: 'https://www.linkedin.com/jobs/view/123/step2' } } });
          return;
        }
        sock.receive({ id: req.id, result: { result: { type: 'number', value: 42 } } });
      }
    };

    const mockDeps = {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
    };

    const statusRes = await runCdpCli(wsDir, ['status', '--json'], mockDeps);
    assert.equal(statusRes.exitCode, 0);
    assert.equal(statusRes.data.connected, true);
    assert.equal(statusRes.data.host, '127.0.0.1');
    assert.equal(statusRes.data.tabs_count, 1);
    assert.ok(statusRes.data.profile_dir.endsWith(path.join('workspace', '.chrome-profile')));

    const openRes = await runCdpCli(wsDir, ['open', 'https://www.linkedin.com/jobs/view/123/', '--json'], mockDeps);
    assert.equal(openRes.exitCode, 0);
    assert.equal(openRes.data.url, 'https://www.linkedin.com/jobs/view/123/');
    assert.equal(openRes.data.title, 'Senior Engineer | LinkedIn');

    const snapRes = await runCdpCli(wsDir, ['snapshot', '--max-chars', '2000', '--json'], mockDeps);
    assert.equal(snapRes.exitCode, 0);
    assert.equal(snapRes.data.untrusted_external_data, true);
    assert.equal(snapRes.data.fields_count, 1);
    assert.equal(snapRes.data.fields[0].selector, '#full_name');

    const evalRes = await runCdpCli(wsDir, ['eval', '21 * 2', '--json'], mockDeps);
    assert.equal(evalRes.exitCode, 0);
    assert.equal(evalRes.data.result, 42);

    const clickRes = await runCdpCli(wsDir, ['click', '#next-btn', '--json'], mockDeps);
    assert.equal(clickRes.exitCode, 0);
    assert.equal(clickRes.data.clicked, true);
    assert.equal(clickRes.data.url_after, 'https://www.linkedin.com/jobs/view/123/step2');

    const fillRes = await runCdpCli(wsDir, ['fill', '#full_name', 'Alex Morgan', '--json'], mockDeps);
    assert.equal(fillRes.exitCode, 0);
    assert.equal(fillRes.data.filled, true);
    assert.equal(fillRes.data.read_back_value, 'Alex Morgan');

    // Direct CdpClient verifies rejection of remote WebSocket URLs
    assert.throws(() => new CdpClient('ws://example.com:9222/devtools/page/1', { port: 9222, WebSocketImpl: MockWebSocket }), /SSRF/i);
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('7. Packaging hygiene, .gitignore exclusions, CLI help wiring, and agent rules enforce native CDP fallback', () => {
  const ws = makeTempDir('veycraft-cdp-cli-');
  try {
    assert.equal(resolveChromeProfileDir(ws), path.join(ws, 'workspace', '.chrome-profile'));

    const cdpHelp = spawnSync(process.execPath, [CLI_PATH, 'cdp', '--help'], { cwd: ws, encoding: 'utf8' });
    assert.equal(cdpHelp.status, 0, cdpHelp.stderr);
    assert.match(cdpHelp.stdout, /veycraft cdp status/i);
    assert.match(cdpHelp.stdout, /veycraft cdp snapshot/i);
    assert.match(cdpHelp.stdout, /workspace\/\.chrome-profile\//i);

    const rootHelp = spawnSync(process.execPath, [CLI_PATH, '--help'], { cwd: ws, encoding: 'utf8' });
    assert.equal(rootHelp.status, 0, rootHelp.stderr);
    assert.match(rootHelp.stdout, /veycraft cdp <status\|login\|close\|open\|snapshot\|eval\|click\|fill\|fill-many\|wait\|upload\|approve-submit\|migrate-profile>/i);

    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    assert.match(gitignore, /workspace\/\.chrome-profile\//);

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});
    assert.ok(pkg.files.includes('!workspace/.chrome-profile/**'));
    assert.match(pkg.scripts['pack:check'], /bin\/cdp-ops\.mjs/);
    assert.match(pkg.scripts['pack:check'], /chrome-profile/);
    assert.match(pkg.scripts.prepublishOnly, /bin\/cdp-ops\.mjs/);

    for (const rel of [
      'AGENTS.md',
      'skills/00-daily-run.md',
      'skills/02-discover-and-triage.md',
      'skills/04-fill-and-apply.md',
    ]) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.match(text, /node \.\/bin\/cli\.mjs cdp/i, `${rel} must instruct immediate fallback to node ./bin/cli.mjs cdp`);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('8. ensureCdpChrome auto-resolves fallback port when 127.0.0.1:9222 is occupied (HTTP 404), and fails fast on explicit conflict', async () => {
  const ws = makeTempDir('veycraft-cdp-port-fallback-');
  try {
    const httpMock = async ({ port, endpointPath }) => {
      if (port === 9222 && endpointPath === '/json/version') {
        return { status: 404, body: '' };
      }
      if (port === 9223 && endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };

    const attached = await ensureCdpChrome({
      root: ws,
      port: 9222,
      portExplicit: false,
      httpRequestImpl: httpMock,
    });
    assert.equal(attached.connected, true);
    assert.equal(attached.launched, false);
    assert.equal(attached.port, 9223);
    assert.equal(attached.host, '127.0.0.1');

    await assert.rejects(
      () => ensureCdpChrome({
        root: ws,
        port: 9222,
        portExplicit: true,
        httpRequestImpl: httpMock,
        isPortAvailableImpl: async () => false,
      }),
      /already in use/i,
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('9. Default CDP Chrome launch uses windowsHide: false, --new-window, visible URL, and never passes --headless', async () => {
  const ws = makeTempDir('veycraft-cdp-launch-');
  try {
    let callCount = 0;
    const httpMock = async ({ port, endpointPath }) => {
      if (port === 9222 && endpointPath === '/json/version') {
        callCount++;
        if (callCount >= 2) {
          return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
        }
      }
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };

    let capturedSpawn = null;
    const spawnMock = (binary, args, options) => {
      capturedSpawn = { binary, args, options };
      return { unref() {} };
    };

    const res = await ensureCdpChrome({
      root: ws,
      port: 9222,
      portExplicit: true,
      initialUrl: 'https://www.linkedin.com/login',
      httpRequestImpl: httpMock,
      detectBrowserImpl: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      isPortAvailableImpl: async () => true,
      spawnImpl: spawnMock,
    });

    assert.equal(res.launched, true);
    assert.ok(capturedSpawn, 'spawnImpl must be invoked');
    assert.equal(capturedSpawn.options.windowsHide, false);
    assert.equal(capturedSpawn.options.detached, true);
    assert.equal(capturedSpawn.options.stdio, 'ignore');
    assert.ok(capturedSpawn.args.includes('--new-window'), 'Must include --new-window so Chrome creates a visible window');
    assert.ok(Array.isArray(capturedSpawn.args) && capturedSpawn.args.some(a => a === 'https://www.linkedin.com/login'), 'Must pass initial URL');
    assert.ok(!capturedSpawn.args.some(a => /--headless|--no-startup-window/i.test(a)), 'Must never pass --headless or --no-startup-window');

    const defaultArgs = buildChromeLaunchArgs({ port: 9222, profileDir: path.join(ws, 'workspace', '.chrome-profile') });
    assert.ok(defaultArgs.includes('--new-window'));
    assert.ok(defaultArgs.includes('about:blank'));
    assert.ok(!defaultArgs.some(a => /--headless/i.test(a)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('10. cdp upload validates local PDF paths, sends DOM.setFileInputFiles, and supports open Shadow DOM fallback', async () => {
  const wsDir = makeTempDir('veycraft-cdp-upload-');
  try {
    const pdfPath = path.join(wsDir, 'logs', 'resumes', 'Reda-Salem-Full-Stack-Engineer.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% synthetic test pdf payload for unit testing\n', 'utf8');

    // Validation blocks missing files, URLs, and parent traversal
    assert.throws(() => validateLocalUploadPath(path.join(wsDir, 'missing.pdf'), { root: wsDir, cwd: wsDir }), /not found/i);
    assert.throws(() => validateLocalUploadPath('https://evil.example/resume.pdf', { root: wsDir, cwd: wsDir }), /Refusing URL/i);
    assert.throws(() => validateLocalUploadPath('../outside.pdf', { root: wsDir, cwd: wsDir }), /parent traversal/i);
    assert.match(parseCdpArgs(['upload', '#resume']).error, /Usage: veycraft cdp upload/i);

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([
            {
              id: 'TAB-UP',
              type: 'page',
              title: 'ATS Form',
              url: 'https://boards.greenhouse.io/acme/jobs/1',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-UP',
            },
          ]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    let setFilesPayload = null;
    let simulateShadowDom = false;
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'DOM.enable' || req.method === 'Runtime.enable') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'DOM.getDocument') {
        sock.receive({ id: req.id, result: { root: { nodeId: 1 } } });
        return;
      }
      if (req.method === 'DOM.querySelector') {
        sock.receive({ id: req.id, result: { nodeId: simulateShadowDom ? 0 : 42 } });
        return;
      }
      if (req.method === 'Runtime.evaluate' && req.params?.returnByValue === false) {
        sock.receive({ id: req.id, result: { result: { type: 'object', objectId: 'OBJ-SHADOW-99' } } });
        return;
      }
      if (req.method === 'DOM.requestNode') {
        sock.receive({ id: req.id, result: { nodeId: 99 } });
        return;
      }
      if (req.method === 'DOM.setFileInputFiles') {
        setFilesPayload = req.params;
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({
          id: req.id,
          result: { result: { type: 'object', value: { found: true, names: ['Reda-Salem-Full-Stack-Engineer.pdf'] } } },
        });
      }
    };

    const mockDeps = {
      nodeVersion: '22.12.0',
      cwd: wsDir,
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
    };

    // Light DOM upload
    const lightRes = await runCdpCli(wsDir, ['upload', 'input[type="file"]', pdfPath, '--json'], mockDeps);
    assert.equal(lightRes.exitCode, 0, JSON.stringify(lightRes.data));
    assert.equal(lightRes.data.uploaded, true);
    assert.equal(lightRes.data.filename, 'Reda-Salem-Full-Stack-Engineer.pdf');
    assert.deepEqual(setFilesPayload, { nodeId: 42, files: [pdfPath] });

    // Open Shadow DOM fallback upload
    simulateShadowDom = true;
    setFilesPayload = null;
    const shadowRes = await runCdpCli(wsDir, ['upload', '#shadow-resume', pdfPath, '--json'], mockDeps);
    assert.equal(shadowRes.exitCode, 0, JSON.stringify(shadowRes.data));
    assert.deepEqual(setFilesPayload, { nodeId: 99, files: [pdfPath] });
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('11. cdp login preserves existing Chrome tabs by default, requires explicit --reset-browser to restart, and prints fallbackCommand on timeout', async () => {
  const wsDir = makeTempDir('veycraft-cdp-login-');
  try {
    const parsedDefault = parseCdpArgs(['login', '--json']);
    assert.equal(parsedDefault.error, null);
    assert.equal(parsedDefault.subcommand, 'login');
    assert.equal(parsedDefault.resetBrowser, false);
    assert.deepEqual(parsedDefault.positionals, []);

    const parsedReset = parseCdpArgs(['login', '--reset-browser', '--json']);
    assert.equal(parsedReset.error, null);
    assert.equal(parsedReset.resetBrowser, true);

    const parsedCustom = parseCdpArgs(['login', 'https://www.upwork.com/ab/account-security/login', '--port', '9225']);
    assert.equal(parsedCustom.error, null);
    assert.equal(parsedCustom.port, 9225);
    assert.equal(parsedCustom.positionals[0], 'https://www.upwork.com/ab/account-security/login');

    // Verify OS-specific fallbackCommand helper
    const winFallback = buildLoginFallbackCommand({
      binary: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      port: 9222,
      profileDir: path.join(wsDir, 'workspace', '.chrome-profile'),
      url: DEFAULT_LOGIN_URL,
      platform: 'win32',
    });
    assert.match(winFallback, /^& "C:\\Program Files\\Google\\Chrome\\Application\\chrome\.exe"/);
    assert.match(winFallback, /--remote-debugging-port=9222/);
    assert.match(winFallback, /--new-window/);

    const macFallback = buildLoginFallbackCommand({
      binary: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      port: 9222,
      profileDir: '/tmp/profile',
      url: DEFAULT_LOGIN_URL,
      platform: 'darwin',
    });
    assert.match(macFallback, /^"\/Applications\/Google Chrome\.app\/Contents\/MacOS\/Google Chrome"/);

    // 1. Default `cdp login` while Chrome is ALREADY running -> NEVER calls Browser.close; opens a NEW tab & preserves existing tabs!
    const existingTabs = [
      {
        id: 'TAB-EXISTING-JOB',
        type: 'page',
        title: 'Greenhouse Application In Progress',
        url: 'https://boards.greenhouse.io/acme/jobs/1',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-EXISTING-JOB',
      },
    ];
    let createdNewTab = false;
    let browserClosed = false;
    let spawnCalledInReuse = false;
    const reuseHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return {
          status: 200,
          body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/LIVE' }),
        };
      }
      if (endpointPath.startsWith('/json/new')) {
        createdNewTab = true;
        return {
          status: 200,
          body: JSON.stringify({
            id: 'TAB-LOGIN-NEW',
            type: 'page',
            title: 'about:blank',
            url: 'about:blank',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-LOGIN-NEW',
          }),
        };
      }
      if (endpointPath === '/json/list') {
        return { status: 200, body: JSON.stringify(existingTabs) };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Browser.close') {
        browserClosed = true;
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Page.enable' || req.method === 'Runtime.enable' || req.method === 'Page.bringToFront' || req.method === 'Browser.setWindowBounds' || req.method === 'Fetch.enable' || req.method === 'Fetch.disable') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Browser.getWindowForTarget') {
        sock.receive({ id: req.id, result: { windowId: 77, bounds: { windowState: 'normal' } } });
        return;
      }
      if (req.method === 'Page.navigate') {
        sock.receive({ id: req.id, result: { frameId: 'F-LOGIN' } });
        setTimeout(() => sock.receive({ method: 'Page.loadEventFired', params: { timestamp: 1 } }), 10);
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({
          id: req.id,
          result: { result: { type: 'object', value: { url: DEFAULT_LOGIN_URL, title: 'LinkedIn Login' } } },
        });
      }
    };

    const nonDestructiveRes = await runCdpCli(wsDir, ['login', '--json'], {
      nodeVersion: '22.12.0',
      platform: 'win32',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: reuseHttp,
      detectBrowserImpl: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      spawnImpl: () => { spawnCalledInReuse = true; return { unref() {} }; },
      sleepImpl: async () => {},
    });
    assert.equal(nonDestructiveRes.exitCode, 0, JSON.stringify(nonDestructiveRes.data));
    assert.equal(browserClosed, false, 'Normal `cdp login` must NEVER terminate existing Chrome');
    assert.equal(spawnCalledInReuse, false, 'Normal `cdp login` must attach to running Chrome instead of respawning');
    assert.equal(createdNewTab, true, 'Normal `cdp login` must open a new tab so existing tabs survive');
    assert.equal(nonDestructiveRes.data.closed_stale, false);
    assert.equal(nonDestructiveRes.data.reused_running_browser, true);
    assert.equal(nonDestructiveRes.data.opened_new_tab, true);
    assert.equal(nonDestructiveRes.data.target_id, 'TAB-LOGIN-NEW');

    // 2. Explicit `--reset-browser` restarts Chrome cleanly directly (no PowerShell wrapper) and surfaces window
    let phase = 'stale';
    let capturedSpawn = null;
    const cdpCalls = [];
    const resetHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        if (phase === 'stale') {
          return {
            status: 200,
            body: JSON.stringify({
              Browser: 'Chrome/158.0.0.0',
              'Protocol-Version': '1.3',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/STALE',
            }),
          };
        }
        if (phase === 'closing') {
          const err = new Error('connect ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return {
          status: 200,
          body: JSON.stringify({
            Browser: 'Chrome/158.0.0.0',
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/FRESH',
          }),
        };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([
            {
              id: 'TAB-LOGIN',
              type: 'page',
              title: 'about:blank',
              url: 'about:blank',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-LOGIN',
            },
          ]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    const spawnMock = (binary, args, options) => {
      capturedSpawn = { binary, args, options };
      phase = 'fresh';
      return { unref() {} };
    };

    MockWebSocket.handler = (sock, req) => {
      cdpCalls.push({ method: req.method, params: req.params });
      if (req.method === 'Browser.close') {
        phase = 'closing';
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Page.enable' || req.method === 'Runtime.enable' || req.method === 'Page.bringToFront' || req.method === 'Browser.setWindowBounds' || req.method === 'Fetch.enable' || req.method === 'Fetch.disable') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Browser.getWindowForTarget') {
        sock.receive({ id: req.id, result: { windowId: 77, bounds: { windowState: 'minimized' } } });
        return;
      }
      if (req.method === 'Page.navigate') {
        sock.receive({ id: req.id, result: { frameId: 'F-LOGIN' } });
        setTimeout(() => sock.receive({ method: 'Page.loadEventFired', params: { timestamp: 1 } }), 10);
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({
          id: req.id,
          result: { result: { type: 'object', value: { url: DEFAULT_LOGIN_URL, title: 'LinkedIn Login' } } },
        });
      }
    };

    const res = await runCdpCli(wsDir, ['login', '--reset-browser', '--json'], {
      nodeVersion: '22.12.0',
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinStream: { isTTY: true },
      stdoutStream: { isTTY: true },
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: resetHttp,
      detectBrowserImpl: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      spawnImpl: spawnMock,
      isPortAvailableImpl: async () => phase === 'closing',
      sleepImpl: async () => {},
    });
    assert.equal(res.exitCode, 0, JSON.stringify(res.data));
    assert.equal(res.data.mode, 'login');
    assert.equal(res.data.closed_stale, true);
    assert.equal(res.data.launched, true);
    assert.equal(res.data.navigated_to, DEFAULT_LOGIN_URL);
    assert.equal(res.data.cdp_surface_api_ok, true);
    assert.equal(res.data.window_surfaced, true);
    assert.equal(res.data.user_confirmed_visible, null);
    assert.equal(res.data.window_visibility, 'os_window_unconfirmed');
    assert.equal(res.data.window_id, 77);
    assert.equal(res.data.bounds_applied, true);

    assert.ok(capturedSpawn, 'Expected direct browser spawn');
    assert.equal(capturedSpawn.binary, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    assert.notEqual(capturedSpawn.binary.toLowerCase(), 'powershell.exe');
    assert.equal(capturedSpawn.options.detached, true);
    assert.equal(capturedSpawn.options.stdio, 'ignore');
    assert.equal(capturedSpawn.options.windowsHide, false);
    assert.ok(capturedSpawn.args.includes('--remote-debugging-port=9222'));
    assert.ok(capturedSpawn.args.includes('--no-first-run'));
    assert.ok(capturedSpawn.args.includes('--no-default-browser-check'));
    assert.ok(capturedSpawn.args.includes('--new-window'));
    assert.ok(capturedSpawn.args.includes(DEFAULT_LOGIN_URL));

    const boundsCalls = cdpCalls.filter(c => c.method === 'Browser.setWindowBounds');
    assert.ok(boundsCalls.length >= 2, 'Expected restore from minimized -> normal plus explicit on-screen bounds');
    assert.deepEqual(boundsCalls[boundsCalls.length - 1].params, {
      windowId: 77,
      bounds: { windowState: 'normal', left: 80, top: 60, width: 1280, height: 900 },
    });
    assert.ok(cdpCalls.some(c => c.method === 'Browser.close'));
    assert.ok(cdpCalls.some(c => c.method === 'Page.bringToFront'));
    assert.equal(typeof surfaceCdpWindow, 'function');

    // 3. Timeout case: returns graceful exitCode=1 with ready-to-copy OS-specific fallbackCommand
    const timeoutHttp = async () => {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };
    const timeoutRes = await runCdpCli(wsDir, ['login', '--timeout', '600', '--json'], {
      nodeVersion: '22.12.0',
      platform: 'win32',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: timeoutHttp,
      detectBrowserImpl: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      spawnImpl: () => ({ unref() {} }),
      isPortAvailableImpl: async () => true,
    });
    assert.equal(timeoutRes.exitCode, 1);
    assert.equal(timeoutRes.data.ok, false);
    assert.match(timeoutRes.data.error, /did not become ready/i);
    assert.match(timeoutRes.data.fallbackCommand, /chrome\.exe.*--remote-debugging-port=9222.*--new-window/i);
    assert.ok(timeoutRes.lines.some(l => l.includes(timeoutRes.data.fallbackCommand)));
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('12. cdp upload --trigger and button auto-fallback intercept Page.fileChooserOpened and attach via DOM.setFileInputFiles({ backendNodeId })', async () => {
  const wsDir = makeTempDir('veycraft-cdp-chooser-');
  try {
    const pdfPath = path.join(wsDir, 'logs', 'resumes', 'Reda-Salem-Full-Stack-Engineer.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% chooser interception test\n', 'utf8');

    const parsedTriggerOnly = parseCdpArgs(['upload', '--trigger', 'button[aria-label="Upload resume"]', pdfPath, '--json']);
    assert.equal(parsedTriggerOnly.error, null);
    assert.equal(parsedTriggerOnly.subcommand, 'upload');
    assert.equal(parsedTriggerOnly.trigger, 'button[aria-label="Upload resume"]');
    assert.deepEqual(parsedTriggerOnly.positionals, [pdfPath]);

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([
            {
              id: 'TAB-LI',
              type: 'page',
              title: 'LinkedIn Easy Apply',
              url: 'https://www.linkedin.com/jobs/view/999/',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-LI',
            },
          ]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    const pdfBytes = fs.statSync(pdfPath).size;
    let simulateUnconfirmed = false;
    const recordedMethods = [];
    const interceptStates = [];
    let setFilesParams = null;

    MockWebSocket.handler = (sock, req) => {
      recordedMethods.push(req.method);
      if (req.method === 'Page.enable' || req.method === 'DOM.enable' || req.method === 'Runtime.enable' || req.method === 'Page.bringToFront') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Page.setInterceptFileChooserDialog') {
        interceptStates.push(req.params?.enabled);
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'DOM.getDocument') {
        sock.receive({ id: req.id, result: { root: { nodeId: 1 } } });
        return;
      }
      if (req.method === 'DOM.querySelector') {
        // Return a button nodeId when testing auto-fallback without --trigger
        sock.receive({ id: req.id, result: { nodeId: req.params?.selector === '#upload-btn' ? 55 : 0 } });
        return;
      }
      if (req.method === 'Runtime.evaluate' && req.params?.returnByValue === false) {
        sock.receive({ id: req.id, result: { result: { type: 'object', subtype: 'null', value: null } } });
        return;
      }
      if (req.method === 'Runtime.evaluate' && (String(req.params?.expression || '').includes('__cdpInspectClick') || String(req.params?.expression || '').includes('clicked: true'))) {
        sock.receive({
          id: req.id,
          result: { result: { type: 'object', value: { ok: true, clicked: true, selector: '#upload-btn', tag: 'button', text: 'Upload resume' } } },
        });
        setTimeout(() => {
          sock.receive({
            method: 'Page.fileChooserOpened',
            params: { frameId: 'F1', backendNodeId: 777, mode: 'selectSingle' },
          });
        }, 10);
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({
          id: req.id,
          result: {
            result: {
              type: 'object',
              value: simulateUnconfirmed
                ? { found: false, names: [], files: [], dom_confirmed: false, upload_pending: false, upload_rejected: false }
                : {
                    found: true,
                    names: ['Reda-Salem-Full-Stack-Engineer.pdf'],
                    files: [{ name: 'Reda-Salem-Full-Stack-Engineer.pdf', size: pdfBytes }],
                    dom_confirmed: true,
                    confirmation_text: 'Reda-Salem-Full-Stack-Engineer.pdf attached',
                    upload_pending: false,
                    upload_rejected: false,
                  },
            },
          },
        });
        return;
      }
      if (req.method === 'DOM.setFileInputFiles') {
        if (req.params?.nodeId === 55) {
          sock.receive({ id: req.id, error: { code: -32000, message: 'Node is not a file input element' } });
          return;
        }
        setFilesParams = req.params;
        sock.receive({ id: req.id, result: {} });
      }
    };

    const mockDeps = {
      nodeVersion: '22.12.0',
      cwd: wsDir,
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
      sleepImpl: async () => {},
    };

    // 1. Explicit `--trigger` mode
    const triggerRes = await runCdpCli(wsDir, ['upload', '--trigger', '#upload-btn', pdfPath, '--json'], mockDeps);
    assert.equal(triggerRes.exitCode, 0, JSON.stringify(triggerRes.data));
    assert.equal(triggerRes.data.uploaded, true);
    assert.equal(triggerRes.data.upload_state, 'upload_verified');
    assert.equal(triggerRes.data.method, 'file_chooser_interception');
    assert.equal(triggerRes.data.backend_node_id, 777);
    assert.deepEqual(setFilesParams, { backendNodeId: 777, files: [pdfPath] });
    assert.deepEqual(interceptStates, [true, false], 'Must enable interception before click and disable it afterward');

    // 2. Auto-fallback when <selector> matches a button instead of <input type="file">
    setFilesParams = null;
    interceptStates.length = 0;
    const autoRes = await runCdpCli(wsDir, ['upload', '#upload-btn', pdfPath, '--json'], mockDeps);
    assert.equal(autoRes.exitCode, 0, JSON.stringify(autoRes.data));
    assert.equal(autoRes.data.uploaded, true);
    assert.equal(autoRes.data.upload_state, 'upload_verified');
    assert.equal(autoRes.data.method, 'file_chooser_interception');
    assert.deepEqual(setFilesParams, { backendNodeId: 777, files: [pdfPath] });
    assert.deepEqual(interceptStates, [true, false]);

    // 3. Unconfirmed DOM after chooser upload MUST fail with upload_unconfirmed (never fake success!)
    simulateUnconfirmed = true;
    const unconfRes = await runCdpCli(wsDir, ['upload', '--trigger', '#upload-btn', pdfPath, '--timeout', '500', '--json'], mockDeps);
    assert.equal(unconfRes.exitCode, 1);
    assert.equal(unconfRes.data.uploaded, false);
    assert.equal(unconfRes.data.upload_state, 'upload_unconfirmed');
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('13. cdp close sends Browser.close, waits for port release to unlock workspace/.chrome-profile, and is idempotent when already stopped', async () => {
  const wsDir = makeTempDir('veycraft-cdp-close-');
  try {
    let alive = true;
    let browserCloseCalled = false;

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version' && alive) {
        return {
          status: 200,
          body: JSON.stringify({
            Browser: 'Chrome/158.0.0.0',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/B1',
          }),
        };
      }
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };

    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Browser.close') {
        browserCloseCalled = true;
        alive = false;
        sock.receive({ id: req.id, result: {} });
      }
    };

    const res = await runCdpCli(wsDir, ['close', '--port', '9222', '--json'], {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
      isPortAvailableImpl: async () => !alive,
    });
    assert.equal(res.exitCode, 0, JSON.stringify(res.data));
    assert.equal(browserCloseCalled, true);
    assert.equal(res.data.closed, true);
    assert.equal(res.data.port_released, true);
    assert.equal(res.data.already_stopped, false);

    // Calling close again when Chrome is already stopped succeeds idempotently
    const second = await closeCdpBrowser({
      root: wsDir,
      port: 9222,
      httpRequestImpl: mockHttp,
      WebSocketImpl: MockWebSocket,
      isPortAvailableImpl: async () => true,
    });
    assert.equal(second.ok, true);
    assert.equal(second.closed, false);
    assert.equal(second.already_stopped, true);
    assert.equal(second.port_released, true);
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('14. Trusted CDP click dispatches Input.dispatchMouseEvent, cdp fill uses Input.insertText, and <select> matches option text', async () => {
  const wsDir = makeTempDir('veycraft-cdp-trusted-');
  try {
    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([
            {
              id: 'TAB-TRUSTED',
              type: 'page',
              title: 'LinkedIn Easy Apply',
              url: 'https://www.linkedin.com/jobs/view/4493805011/',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-TRUSTED',
            },
          ]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    const mouseEvents = [];
    const keyEvents = [];
    const insertedTexts = [];
    let currentValue = '';
    let currentChecked = false;

    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Runtime.enable' || req.method === 'Page.bringToFront') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.dispatchMouseEvent') {
        mouseEvents.push(req.params);
        if (req.params?.type === 'mouseReleased' && req.params?.x === 320 && req.params?.y === 240) {
          currentChecked = true;
        }
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.dispatchKeyEvent') {
        keyEvents.push(req.params);
        if (req.params?.key === 'Backspace' && req.params?.type === 'rawKeyDown') {
          currentValue = '';
        }
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.insertText') {
        insertedTexts.push(req.params?.text);
        currentValue += String(req.params?.text || '');
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        const expr = String(req.params?.expression || '');
        if (expr === 'String(window.location.href || "")') {
          sock.receive({ id: req.id, result: { result: { type: 'string', value: 'https://www.linkedin.com/jobs/view/4493805011/' } } });
          return;
        }
        if (expr.includes('__cdpInspectClick')) {
          const isHiddenRadio = expr.includes('#radio-yes');
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  __cdpInspectClick: true,
                  selector: isHiddenRadio ? '#radio-yes' : '#review-btn',
                  tag: isHiddenRadio ? 'input' : 'button',
                  type: isHiddenRadio ? 'radio' : '',
                  text: isHiddenRadio ? 'Yes' : 'Review',
                  url_before: 'https://www.linkedin.com/jobs/view/4493805011/',
                  resolved_via_label: isHiddenRadio,
                  has_coords: true,
                  x: isHiddenRadio ? 320 : 510,
                  y: isHiddenRadio ? 240 : 620,
                },
              },
            },
          });
          return;
        }
        if (expr.includes('__cdpInspectFill')) {
          if (expr.includes('#hourly-rate')) {
            sock.receive({
              id: req.id,
              result: {
                result: {
                  type: 'object',
                  value: {
                    ok: true,
                    __cdpInspectFill: true,
                    selector: '#hourly-rate',
                    tag: 'input',
                    type: 'text',
                    is_contenteditable: false,
                    checked: false,
                    resolved_via_label: false,
                    has_coords: true,
                    x: 410,
                    y: 310,
                  },
                },
              },
            });
            return;
          }
          if (expr.includes('#contract-select')) {
            sock.receive({
              id: req.id,
              result: {
                result: {
                  type: 'object',
                  value: {
                    ok: true,
                    __cdpInspectFill: true,
                    selector: '#contract-select',
                    tag: 'select',
                    type: 'select',
                    is_contenteditable: false,
                    checked: false,
                    resolved_via_label: false,
                    has_coords: true,
                    x: 410,
                    y: 410,
                  },
                },
              },
            });
            return;
          }
          if (expr.includes('#radio-yes')) {
            sock.receive({
              id: req.id,
              result: {
                result: {
                  type: 'object',
                  value: {
                    ok: true,
                    __cdpInspectFill: true,
                    selector: '#radio-yes',
                    tag: 'input',
                    type: 'radio',
                    is_contenteditable: false,
                    checked: currentChecked,
                    resolved_via_label: true,
                    has_coords: true,
                    x: 320,
                    y: 240,
                  },
                },
              },
            });
            return;
          }
        }
        if (expr.includes('selectNodeContents')) {
          sock.receive({ id: req.id, result: { result: { type: 'boolean', value: true } } });
          return;
        }
        if (expr.includes('dispatchChange')) {
          const isRadio = expr.includes('#radio-yes');
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: isRadio
                  ? { found: true, tag: 'input', type: 'radio', checked: currentChecked, value: currentChecked }
                  : { found: true, tag: 'input', type: 'text', value: currentValue },
              },
            },
          });
          return;
        }
        if (expr.includes('selected_text')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  filled: true,
                  selector: '#contract-select',
                  tag: 'select',
                  type: 'select',
                  read_back_value: 'yes_opt_val',
                  selected_text: 'Yes',
                },
              },
            },
          });
        }
      }
    };

    const mockDeps = {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
    };

    // 1. Trusted CDP click on visible button -> mouseMoved, mousePressed, mouseReleased at (510, 620)
    const clickRes = await runCdpCli(wsDir, ['click', '#review-btn', '--json'], mockDeps);
    assert.equal(clickRes.exitCode, 0, JSON.stringify(clickRes.data));
    assert.equal(clickRes.data.trusted, true);
    assert.equal(clickRes.data.method, 'cdp_mouse');
    assert.deepEqual(
      mouseEvents.slice(0, 3).map(e => ({ type: e.type, x: e.x, y: e.y, button: e.button, clickCount: e.clickCount })),
      [
        { type: 'mouseMoved', x: 510, y: 620, button: 'none', clickCount: 0 },
        { type: 'mousePressed', x: 510, y: 620, button: 'left', clickCount: 1 },
        { type: 'mouseReleased', x: 510, y: 620, button: 'left', clickCount: 1 },
      ],
    );

    // 2. Trusted CDP click on hidden radio resolves associated <label> coordinates (320, 240)
    mouseEvents.length = 0;
    const radioClick = await runCdpCli(wsDir, ['click', '#radio-yes', '--json'], mockDeps);
    assert.equal(radioClick.exitCode, 0, JSON.stringify(radioClick.data));
    assert.equal(radioClick.data.trusted, true);
    assert.equal(radioClick.data.method, 'cdp_mouse_label');
    assert.equal(mouseEvents[1].x, 320);
    assert.equal(mouseEvents[1].y, 240);

    // 3. Trusted CDP fill on text input uses focus click + select-all/Backspace + Input.insertText
    mouseEvents.length = 0;
    currentValue = '999';
    const fillTextRes = await runCdpCli(wsDir, ['fill', '#hourly-rate', '50', '--json'], mockDeps);
    assert.equal(fillTextRes.exitCode, 0, JSON.stringify(fillTextRes.data));
    assert.equal(fillTextRes.data.trusted, true);
    assert.equal(fillTextRes.data.method, 'cdp_insert_text');
    assert.equal(fillTextRes.data.read_back_value, '50');
    assert.deepEqual(insertedTexts, ['50']);
    assert.ok(keyEvents.some(k => k.key === 'Backspace'), 'Expected Backspace key event to clear existing input');

    // 4. <select> matches option text ("Yes") via native HTMLSelectElement setter
    const fillSelectRes = await runCdpCli(wsDir, ['fill', '#contract-select', 'Yes', '--json'], mockDeps);
    assert.equal(fillSelectRes.exitCode, 0, JSON.stringify(fillSelectRes.data));
    assert.equal(fillSelectRes.data.method, 'select_native_setter');
    assert.equal(fillSelectRes.data.selected_text, 'Yes');

    // Exports verified
    assert.equal(typeof clickCdpSelector, 'function');
    assert.equal(typeof fillCdpSelector, 'function');
    assert.equal(typeof dispatchTrustedMouseClick, 'function');
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('15. Combobox/typeahead support (role="combobox" & --combobox) types via Input.insertText and selects option or ArrowDown+Enter', async () => {
  const wsDir = makeTempDir('veycraft-cdp-combobox-');
  try {
    const parsedFlag = parseCdpArgs(['fill', '#location-combobox', 'Cairo, Egypt', '--combobox', '--json']);
    assert.equal(parsedFlag.error, null);
    assert.equal(parsedFlag.combobox, true);
    assert.deepEqual(parsedFlag.positionals, ['#location-combobox', 'Cairo, Egypt']);

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([
            {
              id: 'TAB-COMBO',
              type: 'page',
              title: 'ATS Form',
              url: 'https://boards.greenhouse.io/example/jobs/123',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-COMBO',
            },
          ]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    const mouseClicks = [];
    const keyEvents = [];
    const insertedTexts = [];
    let optionVisible = true;
    let liveValue = '';

    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Runtime.enable' || req.method === 'Page.bringToFront') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.dispatchMouseEvent') {
        mouseClicks.push(req.params);
        if (req.params?.type === 'mouseReleased' && req.params?.x === 420 && req.params?.y === 365) {
          liveValue = 'Cairo, Egypt';
        }
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.dispatchKeyEvent') {
        keyEvents.push(req.params);
        if (req.params?.key === 'Backspace' && req.params?.type === 'rawKeyDown') {
          liveValue = '';
        }
        if (req.params?.key === 'Enter' && req.params?.type === 'rawKeyDown') {
          liveValue = 'TypeScript';
        }
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.insertText') {
        insertedTexts.push(req.params?.text);
        liveValue = String(req.params?.text || '');
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        const expr = String(req.params?.expression || '');
        if (expr.includes('__cdpInspectFill')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  __cdpInspectFill: true,
                  selector: expr.includes('#skill-combo') ? '#skill-combo' : '#location-combobox',
                  tag: 'input',
                  type: 'text',
                  role: 'combobox',
                  is_combobox: true,
                  is_contenteditable: false,
                  checked: false,
                  resolved_via_label: false,
                  has_coords: true,
                  x: 420,
                  y: 320,
                },
              },
            },
          });
          return;
        }
        if (expr.includes('selectNodeContents')) {
          sock.receive({ id: req.id, result: { result: { type: 'boolean', value: true } } });
          return;
        }
        if (expr.includes('__cdpComboboxOption')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: optionVisible
                  ? { found: true, __cdpComboboxOption: true, count: 2, text: 'Cairo, Egypt', x: 420, y: 365 }
                  : { found: false, __cdpComboboxOption: true, count: 0 },
              },
            },
          });
          return;
        }
        if (expr.includes('dispatchChange')) {
          sock.receive({
            id: req.id,
            result: { result: { type: 'object', value: { found: true, tag: 'input', type: 'text', value: liveValue } } },
          });
        }
      }
    };

    const mockDeps = {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
    };

    // 1. Auto-detected role="combobox" clicks matching [role="option"] at (420, 365)
    optionVisible = true;
    const optRes = await runCdpCli(wsDir, ['fill', '#location-combobox', 'Cairo', '--json'], mockDeps);
    assert.equal(optRes.exitCode, 0, JSON.stringify(optRes.data));
    assert.equal(optRes.data.trusted, true);
    assert.equal(optRes.data.combobox, true);
    assert.equal(optRes.data.method, 'cdp_combobox_option');
    assert.equal(optRes.data.selected_option, 'Cairo, Egypt');
    assert.equal(optRes.data.read_back_value, 'Cairo, Egypt');
    assert.ok(insertedTexts.includes('Cairo'));
    assert.ok(mouseClicks.some(m => m.type === 'mousePressed' && m.x === 420 && m.y === 365));

    // 2. SEC-P0-02: Explicit --combobox with no visible selectable option MUST fail closed (NEVER send blind Enter!)
    optionVisible = false;
    keyEvents.length = 0;
    const enterRes = await runCdpCli(wsDir, ['fill', '#skill-combo', 'TypeScript', '--combobox', '--json'], mockDeps);
    assert.equal(enterRes.exitCode, 1, JSON.stringify(enterRes.data));
    assert.equal(enterRes.data.blocked_by, 'combobox_option_not_verified');
    assert.equal(keyEvents.some(k => k.key === 'Enter'), false, 'Combobox without visible option must NEVER dispatch Enter');
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('16. Multi-tab ATS target switching, human jitter helper, and strict submission receipt verification', async () => {
  const wsDir = makeTempDir('veycraft-cdp-multitab-');
  try {
    const beforeTabs = [
      { id: 'TAB-LI', type: 'page', title: 'LinkedIn', url: 'https://www.linkedin.com/jobs/view/123/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-LI' },
    ];
    const afterTabs = [
      { id: 'TAB-GH', type: 'page', title: 'Greenhouse Apply', url: 'https://boards.greenhouse.io/acme/jobs/789', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-GH' },
      ...beforeTabs,
    ];

    // 1. detectNewCdpTarget & waitForNewCdpTarget switch to newly opened ATS tab
    const detected = detectNewCdpTarget(beforeTabs, afterTabs, { port: 9222 });
    assert.equal(detected?.id, 'TAB-GH');
    assert.equal(detected?.url, 'https://boards.greenhouse.io/acme/jobs/789');

    let pollCount = 0;
    let activatedPath = null;
    const switched = await waitForNewCdpTarget({
      port: 9222,
      beforeTargetIds: ['TAB-LI'],
      timeoutMs: 1000,
      pollIntervalMs: 30,
      sleepImpl: async () => {},
      httpRequestImpl: async ({ endpointPath }) => {
        if (endpointPath.startsWith('/json/activate/')) {
          activatedPath = endpointPath;
          return { status: 200, body: 'Target activated' };
        }
        pollCount++;
        return { status: 200, body: JSON.stringify(pollCount >= 2 ? afterTabs : beforeTabs) };
      },
    });
    assert.equal(switched.switched, true);
    assert.equal(switched.target?.id, 'TAB-GH');
    assert.equal(activatedPath, '/json/activate/TAB-GH');

    // 2. --url-match and --jitter-min / --jitter-max CLI flag parsing
    const parsedMulti = parseCdpArgs(['snapshot', '--url-match', 'greenhouse.io', '--jitter-min', '10', '--jitter-max', '20', '--json']);
    assert.equal(parsedMulti.error, null);
    assert.equal(parsedMulti.urlMatch, 'greenhouse.io');
    assert.equal(parsedMulti.jitterMinMs, 10);
    assert.equal(parsedMulti.jitterMaxMs, 20);

    const badJitter = parseCdpArgs(['click', '#apply', '--jitter-min', '500', '--jitter-max', '100']);
    assert.match(badJitter.error || '', /--jitter-min cannot exceed --jitter-max/i);

    // 3. computeHumanJitterMs & sleepHumanJitter deterministic bounds
    assert.equal(computeHumanJitterMs(3000, 9000, { randomImpl: () => 0 }), 3000);
    assert.equal(computeHumanJitterMs(3000, 9000, { randomImpl: () => 0.999999 }), 9000);
    let sleptMs = 0;
    const jitterRes = await sleepHumanJitter(25, 55, {
      randomImpl: () => 0.5,
      sleepImpl: async (ms) => { sleptMs = ms; },
    });
    assert.ok(jitterRes.delay_ms >= 25 && jitterRes.delay_ms <= 55);
    assert.equal(sleptMs, jitterRes.delay_ms);

    // 4. cdp click detects newly spawned ATS tab and returns new_tab_target_id + new_tab_url
    let listCallCount = 0;
    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        listCallCount++;
        // Call 1 (connect) & Call 2 (before click): LinkedIn only; Call 3 (after click): Greenhouse tab opened!
        return { status: 200, body: JSON.stringify(listCallCount >= 3 ? afterTabs : beforeTabs) };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Runtime.enable' || req.method === 'Page.bringToFront' || req.method === 'Input.dispatchMouseEvent') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        const expr = String(req.params?.expression || '');
        if (expr.includes('__cdpInspectClick')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  __cdpInspectClick: true,
                  selector: '#external-apply',
                  tag: 'a',
                  type: '',
                  text: 'Apply on company site',
                  url_before: 'https://www.linkedin.com/jobs/view/123/',
                  resolved_via_label: false,
                  has_coords: true,
                  x: 200,
                  y: 300,
                },
              },
            },
          });
          return;
        }
        sock.receive({ id: req.id, result: { result: { type: 'string', value: 'https://www.linkedin.com/jobs/view/123/' } } });
      }
    };
    const clickNewTab = await runCdpCli(wsDir, ['click', '#external-apply', '--jitter-min', '1', '--jitter-max', '2', '--json'], {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
    });
    assert.equal(clickNewTab.exitCode, 0, JSON.stringify(clickNewTab.data));
    assert.equal(clickNewTab.data.new_tab_target_id, 'TAB-GH');
    assert.equal(clickNewTab.data.new_tab_url, 'https://boards.greenhouse.io/acme/jobs/789');
    assert.ok(clickNewTab.data.jitter_delay_ms >= 1 && clickNewTab.data.jitter_delay_ms <= 2);

    // 5. verifySubmissionReceipt enforces strict receipt proof
    const okReceipt = verifySubmissionReceipt('You applied on company site 11/27/2026 — Submitted resume', { modalClosed: true });
    assert.equal(okReceipt.confirmed, true);
    assert.equal(okReceipt.status, 'submitted');

    const failedNoSignal = verifySubmissionReceipt('Review your application Submit application', { modalClosed: false });
    assert.equal(failedNoSignal.confirmed, false);
    assert.equal(failedNoSignal.status, 'failed_unconfirmed');

    const failedModalStuck = verifySubmissionReceipt('You applied on 11/27/2026', { modalClosed: false });
    assert.equal(failedModalStuck.confirmed, false);
    assert.equal(failedModalStuck.status, 'failed_unconfirmed');

    // 6. Snapshot expression includes empty_required_fields and validation_errors detection (e.g. Page 1 Contact info Resident Country*)
    const snapSource = fs.readFileSync(path.join(BIN_DIR, 'cdp', 'expressions.mjs'), 'utf8');
    assert.match(snapSource, /empty_required_fields_count:\s*emptyRequiredFields\.length/);
    assert.match(snapSource, /validation_errors:\s*validationErrors/);
    assert.match(snapSource, /\[aria-invalid="true"\]/);
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('17. Step 5 Turbo CDP: non-launching status, single-session fill-many (--stdin), zero-token wait, --fields-only snapshot & cross-origin iframe hints', async () => {
  const wsDir = makeTempDir('veycraft-cdp-turbo-');
  try {
    // 1. `cdp status` does NOT launch Chrome when stopped (returns connected: false cleanly)
    let spawnCalled = false;
    const stoppedStatus = await runCdpCli(wsDir, ['status', '--json'], {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: async () => { const e = new Error('ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; },
      spawnImpl: () => { spawnCalled = true; return { unref() {} }; },
    });
    assert.equal(stoppedStatus.exitCode, 0);
    assert.equal(stoppedStatus.data.connected, false);
    assert.equal(stoppedStatus.data.running, false);
    assert.equal(spawnCalled, false, 'cdp status must never auto-launch Chrome without --launch');

    // 2. parseFillManyInput supports both array and selector->value object maps
    assert.equal(parseFillManyInput('{"#name":"Reda","#city":{"value":"Cairo","combobox":true}}').length, 2);
    assert.equal(parseFillManyInput('[{"selector":"#a","value":"1"}]')[0].selector, '#a');

    // 3. Single-session `fill-many --stdin` + `--value-stdin` + `wait` + `snapshot --fields-only` + cross-origin iframe hint
    let wsConnectCount = 0;
    const filledMap = new Map();
    let waitPoll = 0;
    class CountingMockWs extends MockWebSocket {
      constructor(url) {
        super(url);
        wsConnectCount++;
      }
    }

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([{
            id: 'TAB-TURBO',
            type: 'page',
            title: 'Greenhouse Embed',
            url: 'https://acme.example/careers/1',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-TURBO',
          }]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    let lastInserted = '';
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Runtime.enable' || req.method === 'Input.dispatchMouseEvent' || req.method === 'Input.dispatchKeyEvent') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.insertText') {
        lastInserted = String(req.params?.text || '');
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        const expr = String(req.params?.expression || '');
        if (expr.includes('const FIELDS_ONLY =')) {
          const isFieldsOnly = expr.includes('const FIELDS_ONLY = true');
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  untrusted_external_data: true,
                  fields_only: isFieldsOnly,
                  url: 'https://acme.example/careers/1',
                  title: 'Acme Apply',
                  total_chars: 9500,
                  truncated: false,
                  text: isFieldsOnly ? '' : 'Long header footer text',
                  links_count: isFieldsOnly ? 0 : 12,
                  links: [],
                  fields_count: 2,
                  fields: [{ selector: '#first_name', label: 'First Name', type: 'text', value: '' }],
                  empty_required_fields_count: 1,
                  empty_required_fields: [{ selector: '#first_name', label: 'First Name', type: 'text' }],
                  validation_errors: [],
                  buttons_count: 1,
                  buttons: [{ selector: '#next', text: 'Next', type: 'button', disabled: false }],
                  frames_count: 1,
                  frames: [{ src: 'https://boards.greenhouse.io/embed/job_app?for=acme&token=99', id: 'grnhse_iframe', name: null, same_origin: false, fields_count: null }],
                  honeypots_detected: 1,
                },
              },
            },
          });
          return;
        }
        if (expr.includes('__cdpInspectFill')) {
          if (expr.includes('#missing-in-iframe')) {
            sock.receive({
              id: req.id,
              result: {
                result: {
                  type: 'object',
                  value: {
                    ok: false,
                    error: 'Element not found for selector: #missing-in-iframe Cross-origin iframe(s) detected (https://boards.greenhouse.io/embed/job_app?for=acme&token=99) — run `veycraft cdp open "https://boards.greenhouse.io/embed/job_app?for=acme&token=99"` to interact with the embedded form directly.',
                    cross_origin_frames: ['https://boards.greenhouse.io/embed/job_app?for=acme&token=99'],
                  },
                },
              },
            });
            return;
          }
          const selMatch = expr.match(/const selector = ("[^"]+");/);
          const sel = selMatch ? JSON.parse(selMatch[1]) : '#field';
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: { ok: true, __cdpInspectFill: true, selector: sel, tag: 'input', type: 'text', has_coords: true, x: 100, y: 120 },
              },
            },
          });
          return;
        }
        if (expr.includes('selectNodeContents')) {
          sock.receive({ id: req.id, result: { result: { type: 'boolean', value: true } } });
          return;
        }
        if (expr.includes('dispatchChange')) {
          const selMatch = expr.match(/const selector = ("[^"]+");/);
          const sel = selMatch ? JSON.parse(selMatch[1]) : '#field';
          filledMap.set(sel, lastInserted);
          sock.receive({
            id: req.id,
            result: { result: { type: 'object', value: { found: true, tag: 'input', type: 'text', value: lastInserted } } },
          });
          return;
        }
        if (expr.includes('const wantText =')) {
          waitPoll++;
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: { matched: waitPoll >= 3, url: 'https://acme.example/careers/step2', title: 'Step 2' },
              },
            },
          });
        }
      }
    };

    const deps = {
      nodeVersion: '22.12.0',
      WebSocketImpl: CountingMockWs,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
      sleepImpl: async () => {},
    };

    // fill-many fills 3 fields + skips 1 honeypot over ONE single WebSocket session!
    wsConnectCount = 0;
    const batchRes = await runCdpCli(wsDir, ['fill-many', '--stdin', '--json'], {
      ...deps,
      stdinText: JSON.stringify({
        '#first_name': 'Reda',
        '#email': 'reda@private.local',
        '#years_ts': '5',
        '#website_url_honeypot': 'trap-ignored',
      }),
    });
    assert.equal(batchRes.exitCode, 0, JSON.stringify(batchRes.data));
    assert.equal(wsConnectCount, 1, 'fill-many must reuse a single WebSocket connection for all fields');
    assert.equal(batchRes.data.filled_count, 3);
    assert.equal(batchRes.data.failed_count, 0);
    assert.equal(batchRes.data.never_submitted, true);
    assert.deepEqual(batchRes.data.honeypots_skipped, ['#website_url_honeypot']);
    assert.equal(filledMap.get('#email'), 'reda@private.local');

    // cdp fill --value-stdin reads PII from stdin without putting value in argv
    const stdinFill = await runCdpCli(wsDir, ['fill', '#phone', '--value-stdin', '--json'], {
      ...deps,
      stdinText: '+201000000000\n',
    });
    assert.equal(stdinFill.exitCode, 0);
    assert.equal(stdinFill.data.read_back_value, '+201000000000');

    // cdp wait polls over ONE WebSocket until condition matches
    wsConnectCount = 0;
    waitPoll = 0;
    const waitRes = await runCdpCli(wsDir, ['wait', '--selector', '#step2-form', '--text', 'Work Experience', '--json'], deps);
    assert.equal(waitRes.exitCode, 0, JSON.stringify(waitRes.data));
    assert.equal(wsConnectCount, 1);
    assert.equal(waitRes.data.matched, true);
    assert.equal(waitPoll, 3);

    // cdp snapshot --fields-only strips text/links and reports cross-origin frames
    const compactSnap = await runCdpCli(wsDir, ['snapshot', '--fields-only', '--json'], deps);
    assert.equal(compactSnap.exitCode, 0);
    assert.equal(compactSnap.data.fields_only, true);
    assert.equal(compactSnap.data.text, '');
    assert.equal(compactSnap.data.links_count, 0);
    assert.equal(compactSnap.data.frames_count, 1);
    assert.equal(compactSnap.data.frames[0].same_origin, false);

    // Missing selector when cross-origin iframe exists returns actionable embed URL
    const iframeErr = await runCdpCli(wsDir, ['fill', '#missing-in-iframe', 'val', '--json'], deps);
    assert.equal(iframeErr.exitCode, 1);
    assert.match(iframeErr.data.error, /Cross-origin iframe\(s\) detected.*boards\.greenhouse\.io/i);
    assert.equal(iframeErr.data.cross_origin_frames[0], 'https://boards.greenhouse.io/embed/job_app?for=acme&token=99');
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('18. P0.1 Submit Security Gate: precedence, one-time human approval binding, no autopilot bypass, receipt verification, cdp eval & circuit breaker', async () => {
  const wsDir = makeTempDir('veycraft-cdp-submit-gate-');
  try {
    // 1. Classifier precedence: explicit final-submit ALWAYS wins over Review/Continue; links & custom elements caught; intermediate steps allowed; ambiguous fail closed
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Next' }, '#next'), false);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'submit', text: 'Continue to Review' }, 'button[type="submit"]'), false);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Review' }, '#review-btn'), false);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Continue' }, '#cont-btn'), false);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Save Draft' }, '#draft-btn'), false);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Easy Apply' }, '.jobs-apply-button'), false);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'a', type: '', text: 'Apply on company site' }, 'a.ext'), false);

    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'submit', text: 'Submit Application' }, 'button[type="submit"]'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Review and Submit Application' }, '#review-submit'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Review and Submit' }, '#rev-sub'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Continue and Submit' }, '#cont-sub'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Send Application' }, '#send-app'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Apply Now' }, '#apply-now'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'a', type: '', text: 'Submit Application' }, 'a.apply'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'a', type: '', text: 'Submit' }, 'a.apply'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'div', role: 'button', text: 'Submit Application' }, 'div[role="button"]'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'إرسال الطلب' }, '#send-btn'), true);
    // Ambiguous actions fail closed
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'submit', text: 'Proceed' }, '#proc'), true);
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Confirm', in_form: true }, '#conf'), true);

    // 2. `cdp eval` read-only allowlist blocks form.submit(), .click(), and obfuscated bypasses
    assert.equal(validateReadOnlyCdpEvalExpression('21 * 2').ok, true);
    assert.equal(validateReadOnlyCdpEvalExpression('document.title').ok, true);
    assert.equal(validateReadOnlyCdpEvalExpression('window.location.href').ok, true);
    assert.equal(validateReadOnlyCdpEvalExpression("document.querySelector('#status').textContent").ok, true);
    assert.equal(validateReadOnlyCdpEvalExpression("document.querySelectorAll('input').length").ok, true);
    for (const unsafeExpr of [
      'document.forms[0].submit()',
      'form.submit()',
      "document.querySelector('#submit_app').click()",
      "document.forms[0]['sub'+'mit']()",
      "fetch('/apply', { method: 'POST' })",
      "window.location.href = 'https://evil.example'",
      "(() => document.querySelector('button').click())()",
      "Function('return document.forms[0].submit()')()",
    ]) {
      assert.equal(validateReadOnlyCdpEvalExpression(unsafeExpr).ok, false, `Expected cdp eval to reject: ${unsafeExpr}`);
    }

    fs.mkdirSync(path.join(wsDir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'context'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'logs', 'applications-log.json'), '[]\n', 'utf8');

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0' }) };
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([{
            id: 'TAB-GATE',
            type: 'page',
            title: 'Greenhouse Submit',
            url: 'https://boards.greenhouse.io/acme/jobs/1',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-GATE',
          }]),
        };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    let mouseClicks = 0;
    let postSubmitMode = 'confirmed'; // 'confirmed' | 'uncertain'
    let formFingerprint = 'first_name=text:Alex|resume=file:resume.pdf';
    let lastEvalParams = null;

    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Runtime.enable' || req.method === 'Page.bringToFront') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Input.dispatchMouseEvent') {
        if (req.params?.type === 'mouseReleased') mouseClicks++;
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        lastEvalParams = req.params;
        const expr = String(req.params?.expression || '');
        if (expr.includes('__cdpInspectClick')) {
          const isNext = expr.includes('#next-step');
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  __cdpInspectClick: true,
                  selector: isNext ? '#next-step' : '#submit_app',
                  tag: 'button',
                  type: isNext ? 'button' : 'submit',
                  text: isNext ? 'Next' : 'Review and Submit Application',
                  url_before: 'https://boards.greenhouse.io/acme/jobs/1',
                  page_title: 'Senior Full-Stack Engineer — Acme',
                  heading_text: 'Senior Full-Stack Engineer',
                  form_state_fingerprint: formFingerprint,
                  form_controls_count: 2,
                  uploaded_files: [{ field: 'Resume/CV', required: true, files: ['resume.pdf'], status: 'attached' }],
                  review_answers: [
                    { label: 'First Name', kind: 'text', value: 'Alex', required: true },
                    { label: 'Resume/CV', kind: 'file', value: 'Attached: resume.pdf', required: true },
                  ],
                  in_form: true,
                  has_coords: true,
                  x: 300,
                  y: 500,
                },
              },
            },
          });
          return;
        }
        if (expr.includes('__cdpPostSubmitReceipt')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: postSubmitMode === 'confirmed'
                  ? {
                      __cdpPostSubmitReceipt: true,
                      url: 'https://boards.greenhouse.io/acme/jobs/1/confirmation',
                      title: 'Application Submitted',
                      text: 'Thank you for applying! Your application was sent.',
                      modal_closed: true,
                      submit_still_visible: false,
                    }
                  : {
                      __cdpPostSubmitReceipt: true,
                      url: 'https://boards.greenhouse.io/acme/jobs/1',
                      title: 'Greenhouse Submit',
                      text: 'Please wait while we process your request...',
                      modal_closed: false,
                      submit_still_visible: true,
                    },
              },
            },
          });
          return;
        }
        sock.receive({ id: req.id, result: { result: { type: 'string', value: 'https://boards.greenhouse.io/acme/jobs/1' } } });
      }
    };

    const deps = {
      nodeVersion: '22.12.0',
      source: REPO_ROOT,
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
      sleepImpl: async () => {},
    };

    // Case A: cdp eval blocks form.submit() and click() without calling CDP; allowed read-only uses throwOnSideEffect=true
    const evalSubmitBlocked = await runCdpCli(wsDir, ['eval', 'document.forms[0].submit()', '--json'], deps);
    assert.equal(evalSubmitBlocked.exitCode, 1);
    assert.equal(evalSubmitBlocked.data.blocked_by, 'eval_read_only_violation');
    const evalClickBlocked = await runCdpCli(wsDir, ['eval', "document.querySelector('#submit_app').click()", '--json'], deps);
    assert.equal(evalClickBlocked.exitCode, 1);
    assert.equal(evalClickBlocked.data.blocked_by, 'eval_read_only_violation');
    const evalSafe = await runCdpCli(wsDir, ['eval', 'document.title', '--json'], deps);
    assert.equal(evalSafe.exitCode, 0);
    assert.equal(lastEvalParams?.throwOnSideEffect, true, 'cdp eval must pass throwOnSideEffect: true to V8');

    // Case B: dry_run: true blocks even with valid approval token!
    fs.writeFileSync(path.join(wsDir, 'config', 'guardrails.yaml'), 'dry_run: true\nmax_applications_per_day: 10\nmax_per_platform:\n  greenhouse: 3\n', 'utf8');
    const initialFormHash = computeFormStateSha256(formFingerprint);
    const dryGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'gh-1',
      company: 'Acme',
      jobTitle: 'Senior Full-Stack Engineer',
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      selector: '#submit_app',
      targetText: 'Review and Submit Application',
      formStateSha256: initialFormHash,
    });
    const dryBlocked = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', dryGrant.approval_token, '--json'], deps);
    assert.equal(dryBlocked.exitCode, 1);
    assert.equal(dryBlocked.data.blocked_by, 'dry_run');
    assert.equal(mouseClicks, 0);

    // Step button (#next-step) is STILL allowed under dry_run: true
    const nextOk = await runCdpCli(wsDir, ['click', '#next-step', '--json'], deps);
    assert.equal(nextOk.exitCode, 0);
    assert.equal(mouseClicks, 1);

    // Case C: dry_run: false — flag alone (--confirm-submit) AND autopilot.auto_submit: true in brief.json are BOTH REJECTED!
    mouseClicks = 0;
    fs.writeFileSync(path.join(wsDir, 'config', 'guardrails.yaml'), 'dry_run: false\nmax_applications_per_day: 10\nmax_per_platform:\n  greenhouse: 3\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'context', 'brief.json'), JSON.stringify({ autopilot: { auto_submit: true } }), 'utf8');
    const flagOnlyBlocked = await runCdpCli(wsDir, ['click', '#submit_app', '--confirm-submit', '--json'], deps);
    assert.equal(flagOnlyBlocked.exitCode, 1);
    assert.equal(flagOnlyBlocked.data.blocked_by, 'missing_human_approval');
    assert.equal(mouseClicks, 0, 'Neither --confirm-submit alone nor brief.json autopilot.auto_submit may click Submit');

    // Case D: `cdp approve-submit` refuses non-interactive terminal, cancels on wrong phrase, displays LIVE human review, and issues one-time bound token on exact phrase
    const nonTtyRes = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'gh-1', '--company', 'Acme',
      '--url', 'https://boards.greenhouse.io/acme/jobs/1', '--selector', '#submit_app', '--json',
    ], { ...deps, stdinStream: { isTTY: false }, stdoutStream: { isTTY: false } });
    assert.equal(nonTtyRes.exitCode, 1);
    assert.equal(nonTtyRes.data.blocked_by, 'non_interactive_terminal');

    const cancelledRes = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'gh-1', '--company', 'Acme',
      '--url', 'https://boards.greenhouse.io/acme/jobs/1', '--selector', '#submit_app', '--json',
    ], { ...deps, interactivePromptImpl: async () => 'no' });
    assert.equal(cancelledRes.exitCode, 1);
    assert.equal(cancelledRes.data.blocked_by, 'approval_cancelled');

    const formHash = computeFormStateSha256(formFingerprint);
    let capturedPromptText = '';
    let capturedReview = null;
    const approvedRes = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'gh-1', '--company', 'Acme',
      '--job-title', 'Senior Full-Stack Engineer', '--cv-file', 'logs/resumes/resume.pdf',
      '--url', 'https://boards.greenhouse.io/acme/jobs/1', '--selector', '#submit_app',
      '--target-text', 'Review and Submit Application', '--form-hash', formHash, '--json',
    ], {
      ...deps,
      interactivePromptImpl: async ({ expectedPhrase, promptText, review }) => {
        capturedPromptText = promptText;
        capturedReview = review;
        return expectedPhrase;
      },
    });
    assert.equal(approvedRes.exitCode, 0, JSON.stringify(approvedRes.data));
    assert.match(capturedPromptText, /WARNING: FINAL JOB APPLICATION SUBMISSION/i);
    assert.match(capturedPromptText, /Company:\s+Acme/);
    assert.match(capturedPromptText, /Job Title:\s+Senior Full-Stack Engineer/);
    assert.match(capturedPromptText, /Destination URL:\s+https:\/\/boards\.greenhouse\.io\/acme\/jobs\/1/);
    assert.match(capturedPromptText, /CV File:\s+resume\.pdf/);
    assert.match(capturedPromptText, /First Name:\s+Alex/);
    assert.equal(capturedReview?.form_state_sha256, formHash);
    const oneTimeToken = approvedRes.data.approval_token;
    assert.ok(oneTimeToken.startsWith('vca_'));

    // Mutating form state after approval invalidates approval!
    formFingerprint = 'first_name=text:TAMPERED|resume=file:resume.pdf';
    const tamperedRes = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', oneTimeToken, '--json'], deps);
    assert.equal(tamperedRes.exitCode, 1);
    assert.equal(tamperedRes.data.blocked_by, 'approval_form_state_changed');
    assert.equal(mouseClicks, 0);

    // Restore verified form state -> ALLOWED, receipt verified, AND token consumed so reuse FAILS!
    formFingerprint = 'first_name=text:Alex|resume=file:resume.pdf';
    postSubmitMode = 'confirmed';
    const confirmed = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', oneTimeToken, '--json'], deps);
    assert.equal(confirmed.exitCode, 0, JSON.stringify(confirmed.data));
    assert.equal(mouseClicks, 1);
    assert.equal(confirmed.data.submitted, true);
    assert.equal(confirmed.data.receipt_verified, true);
    assert.equal(confirmed.data.authorization, 'human_approval_token');
    assert.ok(confirmed.data.submission_receipt?.startsWith('logs/submissions/'));
    assert.ok(fs.existsSync(path.join(wsDir, confirmed.data.submission_receipt)));

    // Reusing the same approval token MUST fail (one-time use)
    const reuseRes = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', oneTimeToken, '--json'], deps);
    assert.equal(reuseRes.exitCode, 1);
    assert.equal(reuseRes.data.blocked_by, 'approval_already_used');
    assert.equal(mouseClicks, 1);

    // Case E: Approval for Job A cannot authorize Job B (different URL)
    const jobAGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'gh-other',
      company: 'OtherCo',
      jobTitle: 'Backend Engineer',
      url: 'https://boards.greenhouse.io/otherco/jobs/999',
      selector: '#submit_app',
      formStateSha256: formHash,
    });
    const wrongJobRes = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', jobAGrant.approval_token, '--json'], deps);
    assert.equal(wrongJobRes.exitCode, 1);
    assert.equal(wrongJobRes.data.blocked_by, 'approval_url_mismatch');

    // Case F: Uncertain post-submit receipt -> NOT marked successful, retry_allowed: false, AND retry with same token BLOCKED!
    mouseClicks = 0;
    postSubmitMode = 'uncertain';
    const uncGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'gh-1-unc',
      company: 'Acme',
      jobTitle: 'Senior Full-Stack Engineer',
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      selector: '#submit_app',
      formStateSha256: formHash,
    });
    const uncRes = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', uncGrant.approval_token, '--json'], deps);
    assert.equal(uncRes.exitCode, 1);
    assert.equal(uncRes.data.ok, false);
    assert.equal(uncRes.data.submitted, false);
    assert.equal(uncRes.data.submission_uncertain, true);
    assert.equal(uncRes.data.receipt_verified, false);
    assert.equal(uncRes.data.retry_allowed, false);
    assert.equal(uncRes.data.do_not_retry, true);
    assert.equal(mouseClicks, 1);

    // Attempting retry with same token after uncertain result MUST fail (zero duplicate submission!)
    const retryUnc = await runCdpCli(wsDir, ['click', '#submit_app', '--approval-token', uncGrant.approval_token, '--json'], deps);
    assert.equal(retryUnc.exitCode, 1);
    assert.equal(retryUnc.data.blocked_by, 'approval_already_used');
    assert.equal(mouseClicks, 1);

    // Case G: Tripped 24h circuit-breaker blocks open, snapshot, eval, click, fill, fill-many, wait, AND upload!
    const dummyPdf = path.join(wsDir, 'resume.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4\n%%EOF\n', 'utf8');
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    fs.writeFileSync(
      path.join(wsDir, 'logs', 'circuit-breaker.json'),
      JSON.stringify({ platforms: { greenhouse: { status: 'tripped', cooldown_until: futureIso, trigger_signal: 'HTTP 429' } } }),
      'utf8',
    );
    mouseClicks = 0;
    for (const cmdArgs of [
      ['open', 'https://boards.greenhouse.io/acme/jobs/2', '--json'],
      ['snapshot', '--json'],
      ['eval', 'document.title', '--json'],
      ['click', '#next-step', '--json'],
      ['fill', '#first_name', 'Alex', '--json'],
      ['fill-many', '{"#first_name":"Alex"}', '--json'],
      ['wait', '--selector', '#done', '--timeout', '500', '--json'],
      ['upload', '#resume', dummyPdf, '--json'],
    ]) {
      const r = await runCdpCli(wsDir, cmdArgs, { ...deps, cwd: wsDir });
      assert.equal(r.exitCode, 1, `Expected circuit breaker to block cdp ${cmdArgs[0]}`);
      assert.equal(r.data.blocked_by, 'circuit_breaker', `Expected circuit_breaker for cdp ${cmdArgs[0]}`);
    }
    assert.equal(mouseClicks, 0);

    // DNS rebinding check in validateNavigationUrlAsync rejects public hostname resolving to private IP
    await assert.rejects(
      () => validateNavigationUrlAsync('https://rebind.example/apply', {
        lookupImpl: async () => [{ address: '10.0.0.1', family: 4 }],
      }),
      /SSRF guard/i,
    );
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('19. P0.3 Canonical Chrome profile unification preserves legacy data, detects conflicts, and blocks active-lock migration', async () => {
  const { inspectChromeProfileState, migrateLegacyChromeProfile, resolveCanonicalChromeProfileDir } = await import(
    pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href
  );
  const wsDir = makeTempDir('veycraft-profile-mig-');
  try {
    // Canonical path matches across core-ops and cdp-ops
    assert.equal(resolveCanonicalChromeProfileDir(wsDir), resolveChromeProfileDir(wsDir));
    assert.equal(inspectChromeProfileState(wsDir).status, 'empty');

    // Legacy profile only: detected clearly, refuses migration while lock exists, migrates non-destructively when unlocked
    const legacyDir = path.join(wsDir, 'browser-profile');
    fs.mkdirSync(path.join(legacyDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'Default', 'Preferences'), '{"legacy":true}\n', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'SingletonLock'), 'locked', 'utf8');

    const legacyState = inspectChromeProfileState(wsDir);
    assert.equal(legacyState.status, 'legacy_only');
    assert.equal(legacyState.migration_recommended, true);
    assert.equal(legacyState.conflict, false);

    const blockedByLock = migrateLegacyChromeProfile(wsDir);
    assert.equal(blockedByLock.ok, false);
    assert.equal(blockedByLock.blocked_by, 'chrome_running_or_locked');

    fs.rmSync(path.join(legacyDir, 'SingletonLock'));
    const blockedByCdp = await runCdpCli(wsDir, ['migrate-profile', '--json'], {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: async () => ({ status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0' }) }),
    });
    assert.equal(blockedByCdp.exitCode, 1);
    assert.equal(blockedByCdp.data.blocked_by, 'chrome_running_or_locked');

    const migrated = await runCdpCli(wsDir, ['migrate-profile', '--json'], {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: async () => { const e = new Error('ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; },
    });
    assert.equal(migrated.exitCode, 0, JSON.stringify(migrated.data));
    assert.equal(migrated.data.migrated, true);
    assert.equal(migrated.data.preserved_legacy, true);
    assert.ok(fs.existsSync(path.join(wsDir, 'workspace', '.chrome-profile', 'Default', 'Preferences')));
    assert.ok(fs.existsSync(path.join(legacyDir, 'Default', 'Preferences')), 'Legacy profile must NEVER be deleted automatically');

    // Conflict detection: both profiles now have user data -> refuses overwrite/merge and preserves both
    fs.writeFileSync(path.join(wsDir, 'workspace', '.chrome-profile', 'Default', 'Preferences'), '{"canonical":true}\n', 'utf8');
    const conflictState = inspectChromeProfileState(wsDir);
    assert.equal(conflictState.status, 'conflict_both_populated');
    assert.equal(conflictState.conflict, true);

    const conflictMig = migrateLegacyChromeProfile(wsDir);
    assert.equal(conflictMig.ok, false);
    assert.equal(conflictMig.blocked_by, 'profile_conflict');
    assert.match(fs.readFileSync(path.join(wsDir, 'workspace', '.chrome-profile', 'Default', 'Preferences'), 'utf8'), /canonical/);
    assert.match(fs.readFileSync(path.join(legacyDir, 'Default', 'Preferences'), 'utf8'), /legacy/);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('20. Real Local Chrome E2E against isolated 127.0.0.1 mock ATS form (submission gate, upload/fill bypass blocks, SSRF redirect block, live review UX, form tamper & non-destructive login)', async (t) => {
  const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);
  const chromeBin = detectHeadlessBrowser();
  if (!chromeBin) {
    t.skip('No local Chrome/Chromium/Edge binary available on this machine.');
    return;
  }

  const getFreePort = () => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });

  await withChromeTestLock('cdp-real-chrome-e2e', async () => {
  const wsDir = makeTempDir('veycraft-real-chrome-');
  let mockServer = null;
  let cdpPort = null;
  let ciHeadlessChrome = null;
  try {
    fs.mkdirSync(path.join(wsDir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'logs', 'applications-log.json'), '[]\n', 'utf8');
    fs.writeFileSync(
      path.join(wsDir, 'config', 'guardrails.yaml'),
      'dry_run: false\napproval_mode: approve_before_submit\nmax_applications_per_day: 10\nactive_hours:\n  enabled: false\n',
      'utf8',
    );
    const cvPath = path.join(wsDir, 'alex-cv.pdf');
    fs.writeFileSync(cvPath, '%PDF-1.4\n% mock cv\n%%EOF\n', 'utf8');

    let submitCount = 0;
    const mockHtml = `<!doctype html>
<html><head><title>Senior Backend Engineer — MockCo</title></head>
<body>
  <h1>Senior Backend Engineer</h1>
  <form id="app-form" action="/submitted" method="GET">
    <label for="full_name">Full Name</label>
    <input id="full_name" name="full_name" type="text" required />
    <label for="email">Email</label>
    <input id="email" name="email" type="email" required />
    <label for="notes">Cover Note</label>
    <textarea id="notes" name="notes"></textarea>
    <label for="country">Country</label>
    <select id="country" name="country"><option value="US">United States</option><option value="EG">Egypt</option></select>
    <label for="city_combo">City</label>
    <input id="city_combo" name="city_combo" role="combobox" type="text" />
    <label for="resume_file">Resume PDF</label>
    <input id="resume_file" name="resume_file" type="file" required />
    <a id="link_submit" href="#" role="button" onclick="document.getElementById('app-form').submit(); return false;">Submit Application</a>
    <div id="div_submit" role="button" onclick="document.getElementById('app-form').submit()">Submit Application</div>
    <button id="review_btn" type="button" onclick="document.getElementById('stage').textContent='Reviewing'">Review</button>
    <button id="submit_app" type="submit">Review and Submit Application</button>
  </form>
  <div id="stage">Draft</div>
</body></html>`;
    const confirmedHtml = `<!doctype html>
<html><head><title>Application Confirmation</title></head>
<body><h1>Thank you for applying!</h1><p>Your application was sent successfully.</p></body></html>`;
    const loginHtml = `<!doctype html>
<html><head><title>Mock Sign In</title></head><body><h1>Sign In</h1></body></html>`;

    mockServer = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/redirect-ssrf') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (urlPath === '/submitted') {
        submitCount++;
        res.end(confirmedHtml);
      } else if (urlPath === '/login') {
        res.end(loginHtml);
      } else {
        res.end(mockHtml);
      }
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const appPort = mockServer.address().port;
    const formUrl = `http://127.0.0.1:${appPort}/apply`;
    const loginUrl = `http://127.0.0.1:${appPort}/login`;
    const ssrfRedirectUrl = `http://127.0.0.1:${appPort}/redirect-ssrf`;
    cdpPort = await getFreePort();

    const liveOpts = {
      source: REPO_ROOT,
      cwd: wsDir,
      allowLoopbackNav: true,
      sleepImpl: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 350))),
    };

    // 1. Open mock form in REAL local Chrome with isolated workspace/.chrome-profile/
    // In headless CI or Linux without X11/Wayland display, pre-launch isolated headless Chrome on the same profile & port so every real CDP assertion runs cleanly.
    const needsHeadlessPrelaunch = process.env.CI === 'true' || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
    if (needsHeadlessPrelaunch) {
      ciHeadlessChrome = await launchIsolatedHeadlessChrome({
        browserBin: chromeBin,
        profileDir: path.join(wsDir, 'workspace', '.chrome-profile'),
        port: cdpPort,
        closeCdpBrowserImpl: closeCdpBrowser,
        root: wsDir,
      });
    }
    const openRes = await runCdpCli(wsDir, ['open', formUrl, '--port', String(cdpPort), ...(needsHeadlessPrelaunch ? ['--no-launch'] : []), '--json'], liveOpts);
    assert.equal(openRes.exitCode, 0, JSON.stringify(openRes.data));
    const formTargetId = openRes.data.target_id;
    assert.ok(openRes.data.profile_dir.endsWith(path.join('workspace', '.chrome-profile')));
    assert.equal(openRes.data.redirect_interception_active, true, 'Real Chrome navigation must activate CDP Fetch redirect interception');

    // 2. Upload real PDF + fill text, email, textarea, select & verify intermediate Review click works
    const uploadOk = await runCdpCli(wsDir, ['upload', '#resume_file', cvPath, '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(uploadOk.exitCode, 0, JSON.stringify(uploadOk.data));
    assert.equal(uploadOk.data.uploaded, true);

    const fillRes = await runCdpCli(wsDir, ['fill-many', '--stdin', '--port', String(cdpPort), '--target', formTargetId, '--json'], {
      ...liveOpts,
      stdinText: JSON.stringify({
        '#full_name': 'Alex Morgan',
        '#email': 'alex@example.test',
        '#notes': 'Built resilient systems',
        '#country': 'Egypt',
      }),
    });
    assert.equal(fillRes.exitCode, 0, JSON.stringify(fillRes.data));
    assert.equal(fillRes.data.filled_count, 4);

    const reviewRes = await runCdpCli(wsDir, ['click', '#review_btn', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(reviewRes.exitCode, 0, JSON.stringify(reviewRes.data));
    const stageEval = await runCdpCli(wsDir, ['eval', "document.querySelector('#stage').textContent", '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(stageEval.exitCode, 0);
    assert.equal(stageEval.data.result, 'Reviewing');

    // 3. REAL CHROME RED-TEAM: Verify EVERY bypass vector is BLOCKED with submitCount === 0!
    // 3a. `cdp eval` submit bypass blocked
    const evalBypass = await runCdpCli(wsDir, ['eval', 'document.forms[0].submit()', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(evalBypass.exitCode, 1);
    assert.equal(evalBypass.data.blocked_by, 'eval_read_only_violation');

    // 3b. Flag-only `--confirm-submit` blocked
    const flagBypass = await runCdpCli(wsDir, ['click', '#submit_app', '--confirm-submit', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(flagBypass.exitCode, 1);
    assert.equal(flagBypass.data.blocked_by, 'missing_human_approval');

    // 3c. SEC-P0-01: `cdp upload --trigger "#submit_app"` AND `cdp upload "#submit_app" cvPath` BOTH BLOCKED!
    const uploadTriggerBypass = await runCdpCli(wsDir, ['upload', '--trigger', '#submit_app', cvPath, '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(uploadTriggerBypass.exitCode, 1);
    assert.equal(uploadTriggerBypass.data.blocked_by, 'upload_trigger_submit_blocked');

    const uploadFallbackBypass = await runCdpCli(wsDir, ['upload', '#submit_app', cvPath, '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(uploadFallbackBypass.exitCode, 1);
    assert.equal(uploadFallbackBypass.data.blocked_by, 'upload_trigger_submit_blocked');

    // 3d. SEC-P0-02: `cdp fill` on <a role="button">, <div role="button">, and `--combobox` with no listbox ALL BLOCKED!
    const fillLinkBypass = await runCdpCli(wsDir, ['fill', '#link_submit', 'x', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(fillLinkBypass.exitCode, 1);
    assert.equal(fillLinkBypass.data.blocked_by, 'non_editable_target');

    const fillDivBypass = await runCdpCli(wsDir, ['fill', '#div_submit', 'x', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(fillDivBypass.exitCode, 1);
    assert.equal(fillDivBypass.data.blocked_by, 'non_editable_target');

    const fillComboBypass = await runCdpCli(wsDir, ['fill', '#city_combo', 'Cairo', '--combobox', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(fillComboBypass.exitCode, 1);
    assert.equal(fillComboBypass.data.blocked_by, 'combobox_option_not_verified');

    assert.equal(submitCount, 0, 'Real Chrome form must NEVER be submitted by any unapproved bypass pathway');

    // 3e. SEC-P0-08: Real Chrome HTTP 302 redirect to AWS metadata (169.254.169.254) is BLOCKED by CDP Fetch guard!
    const ssrfRes = await runCdpCli(wsDir, ['open', ssrfRedirectUrl, '--new-tab', '--port', String(cdpPort), '--json'], liveOpts);
    assert.equal(ssrfRes.exitCode, 1, `Expected SSRF redirect to be blocked: ${JSON.stringify(ssrfRes.data)}`);
    assert.equal(ssrfRes.data.blocked_by, 'ssrf_redirect_blocked');

    // 4. `cdp login` opens a NEW tab in REAL running Chrome without closing the active application tab!
    const loginRes = await runCdpCli(wsDir, ['login', loginUrl, '--port', String(cdpPort), '--json'], liveOpts);
    assert.equal(loginRes.exitCode, 0, JSON.stringify(loginRes.data));
    assert.equal(loginRes.data.closed_stale, false);
    assert.equal(loginRes.data.reused_running_browser, true);
    assert.notEqual(loginRes.data.target_id, formTargetId);

    const statusAfterLogin = await runCdpCli(wsDir, ['status', '--port', String(cdpPort), '--json'], liveOpts);
    assert.equal(statusAfterLogin.exitCode, 0);
    assert.ok(statusAfterLogin.data.tabs.some(tab => tab.id === formTargetId), 'Original application tab must survive `cdp login` in real Chrome');

    // 5. Section 4 + SEC-P0-03: `approve-submit` inspects REAL live Chrome tab, displays complete human review, binds mandatory SHA-256 form hash!
    let livePromptText = '';
    const appr = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'mock-1', '--company', 'MockCo',
      '--cv-file', cvPath, '--url', formUrl, '--selector', '#submit_app',
      '--port', String(cdpPort), '--target', formTargetId, '--json',
    ], {
      ...liveOpts,
      interactivePromptImpl: async ({ expectedPhrase, promptText }) => {
        livePromptText = promptText;
        return expectedPhrase;
      },
    });
    assert.equal(appr.exitCode, 0, JSON.stringify(appr.data));
    assert.match(livePromptText, /WARNING: FINAL JOB APPLICATION SUBMISSION/i);
    assert.match(livePromptText, /Company:\s+MockCo/);
    assert.match(livePromptText, /Job Title:\s+Senior Backend Engineer/);
    assert.match(livePromptText, /CV File:\s+alex-cv\.pdf/);
    assert.match(livePromptText, /Uploaded Docs:.*ATTACHED \(alex-cv\.pdf\)/i);
    assert.match(livePromptText, /Full Name:\s+Alex Morgan/);
    assert.match(livePromptText, /Email:\s+alex@example\.test/);
    assert.match(appr.data.form_state_sha256 || '', /^[0-9a-f]{64}$/);

    // 6. Tampering with live form AFTER approval invalidates approval token in REAL Chrome!
    // Re-focus formTargetId after `cdp login` opened a second tab and `approve-submit` inspected it.
    const tabsBeforeTamper = statusAfterLogin.data.tabs.find(tab => tab.id === formTargetId);
    if (tabsBeforeTamper?.webSocketDebuggerUrl) {
      const focusClient = new CdpClient(tabsBeforeTamper.webSocketDebuggerUrl, { port: cdpPort });
      try {
        await focusClient.connect();
        await focusClient.send('Page.bringToFront');
      } finally {
        focusClient.close();
      }
    }
    const tamperFill = await runCdpCli(wsDir, ['fill', '#full_name', 'Tampered Name', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(tamperFill.exitCode, 0, JSON.stringify(tamperFill.data));
    const tamperedClick = await runCdpCli(wsDir, [
      'click', '#submit_app', '--approval-token', appr.data.approval_token,
      '--port', String(cdpPort), '--target', formTargetId, '--json',
    ], liveOpts);
    assert.equal(tamperedClick.exitCode, 1);
    assert.equal(tamperedClick.data.blocked_by, 'approval_form_state_changed');
    assert.equal(submitCount, 0);

    // Restore original value -> real click succeeds -> verified receipt -> reuse blocked!
    const restoreFill = await runCdpCli(wsDir, ['fill', '#full_name', 'Alex Morgan', '--port', String(cdpPort), '--target', formTargetId, '--json'], liveOpts);
    assert.equal(restoreFill.exitCode, 0, JSON.stringify(restoreFill.data));
    const submitRes = await runCdpCli(wsDir, [
      'click', '#submit_app', '--approval-token', appr.data.approval_token,
      '--port', String(cdpPort), '--target', formTargetId, '--json',
    ], liveOpts);
    assert.equal(submitRes.exitCode, 0, JSON.stringify(submitRes.data));
    assert.equal(submitRes.data.target_id, formTargetId);
    assert.equal(submitRes.data.target_activated, true);
    assert.match(String(submitRes.data.url_after || ''), /\/submitted\b/);
    assert.equal(submitRes.data.submitted, true);
    assert.equal(submitRes.data.receipt_verified, true);
    assert.equal(submitCount, 1);

    // Reusing the same approval token must fail
    const reuseRes = verifyAndConsumeSubmitApproval(wsDir, {
      approvalToken: appr.data.approval_token,
      url: formUrl,
      selector: '#submit_app',
      formStateSha256: appr.data.form_state_sha256,
    });
    assert.equal(reuseRes.ok, false);
    assert.equal(reuseRes.blocked_by, 'approval_already_used');
  } finally {
    if (ciHeadlessChrome) {
      await ciHeadlessChrome.close().catch(() => {});
    } else if (cdpPort) {
      await closeCdpBrowser({ root: wsDir, port: cdpPort, portExplicit: true, timeoutMs: 4000 }).catch(() => {});
    }
    if (mockServer) {
      await new Promise((resolve) => mockServer.close(resolve)).catch(() => {});
    }
    // Brief wait on Windows for Chrome to release file handles before temp cleanup
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(wsDir, { recursive: true, force: true }); } catch { /* ignore Windows lingering handle */ }
  }
  });
});

test('21. P0 Security Remediation Round 2 Red-Team Suite: SEC-P0-01..06, SEC-P0-08 redirects, Approval UX fail-closed & cdp login fallback/conflict reporting', async () => {
  const wsDir = makeTempDir('veycraft-p0-round2-');
  try {
    fs.mkdirSync(path.join(wsDir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'context'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'logs', 'applications-log.json'), '[]\n', 'utf8');
    const dummyPdf = path.join(wsDir, 'cv.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4\n%%EOF\n', 'utf8');

    // --- SEC-P0-04: Classifier text/ARIA conflicts, SPA actions outside <form>, dead regex fix & intermediate preservation ---
    assert.equal(
      isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Submit Application', aria_label: 'cancel submit', in_form: false }, '#sneaky'),
      true,
      'Contradictory aria-label="cancel submit" must NEVER suppress visible text="Submit Application"',
    );
    assert.equal(isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: 'Cancel submission' }, '#cancel'), false);
    for (const spaLabel of [
      'Finish & Apply',
      'Confirm & Send',
      'Review & Confirm',
      'Continue and Finish',
      'Apply for this job',
      'Confirm',
      'Proceed',
    ]) {
      assert.equal(
        isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: spaLabel, in_form: false }, '#cta'),
        true,
        `SPA action outside <form> must be classified as final/ambiguous submit: "${spaLabel}"`,
      );
    }
    for (const safeStep of ['Review', 'Next', 'Continue', 'Continue to Review', 'Save Draft', 'Back', 'Easy Apply']) {
      assert.equal(
        isLikelyFinalSubmitTarget({ tag: 'button', type: 'button', text: safeStep, in_form: true }, '#step'),
        false,
        `Genuine intermediate step must remain allowed: "${safeStep}"`,
      );
    }

    // --- SEC-P0-01: Upload trigger validation rejects submit-like, ambiguous, and non-upload triggers ---
    assert.equal(validateUploadTriggerTarget({ ok: true, tag: 'button', type: 'submit', text: 'Submit Application' }, '#submit_app').blocked_by, 'upload_trigger_submit_blocked');
    assert.equal(validateUploadTriggerTarget({ ok: true, tag: 'button', type: 'button', text: 'Proceed' }, '#ambig').blocked_by, 'upload_trigger_submit_blocked');
    assert.equal(validateUploadTriggerTarget({ ok: true, tag: 'button', type: 'button', text: 'Open Settings' }, '#settings').blocked_by, 'upload_trigger_not_allowed');
    assert.equal(validateUploadTriggerTarget({ ok: true, tag: 'button', type: 'button', text: 'Upload Resume' }, '#upload-cv').ok, true);
    assert.equal(validateUploadTriggerTarget({ ok: true, tag: 'input', type: 'file', text: '' }, '#file-in').ok, true);

    // --- SEC-P0-03: Mandatory form_state_sha256 (missing/null/expired/tampered/reused all fail closed) ---
    assert.throws(
      () => createSubmitApprovalGrant(wsDir, {
        jobId: 'j-1', company: 'Acme', url: 'https://boards.greenhouse.io/acme/jobs/1', selector: '#submit_app',
      }),
      /form_state_sha256/i,
      'createSubmitApprovalGrant MUST reject missing formStateSha256',
    );
    const validHash = computeFormStateSha256('name=text:Alex|resume=file:1:cv.pdf|bio=contenteditable:Senior');
    const expGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'j-exp',
      company: 'Acme',
      jobTitle: 'Backend Engineer',
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      selector: '#submit_app',
      formStateSha256: validHash,
      ttlSeconds: 60,
    }, { nowMs: Date.now() - 120_000 });
    const expiredCheck = verifyAndConsumeSubmitApproval(wsDir, {
      approvalToken: expGrant.approval_token,
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      selector: '#submit_app',
      formStateSha256: validHash,
    });
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.blocked_by, 'approval_expired');

    const freshGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'j-null',
      company: 'Acme',
      jobTitle: 'Backend Engineer',
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      selector: '#submit_app',
      formStateSha256: validHash,
    });
    const nullHashCheck = verifyAndConsumeSubmitApproval(wsDir, {
      approvalToken: freshGrant.approval_token,
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      selector: '#submit_app',
      formStateSha256: null,
    });
    assert.equal(nullHashCheck.ok, false);
    assert.equal(nullHashCheck.blocked_by, 'missing_live_form_hash');

    // --- SEC-P0-05: Receipt verification rejects OTP screens, submit_still_visible, validation failures, and empty modal-closed pages ---
    const otpReceipt = verifySubmissionReceipt('Please enter your confirmation code sent to your email', {
      modalClosed: true,
      url: 'https://boards.greenhouse.io/acme/jobs/1/verify',
      submitStillVisible: false,
    });
    assert.equal(otpReceipt.confirmed, false);
    assert.equal(otpReceipt.outcome_class, 'verification_gate');

    const stillVisibleErr = verifySubmissionReceipt('Please fix the errors below: Email is required', {
      modalClosed: true,
      url: 'https://boards.greenhouse.io/acme/jobs/1',
      submitStillVisible: true,
      validationErrors: ['Email is required'],
    });
    assert.equal(stillVisibleErr.confirmed, false);
    assert.equal(stillVisibleErr.status, 'submission_failed');
    assert.equal(stillVisibleErr.outcome_class, 'confirmed_failure');

    const stillVisibleUncertain = verifySubmissionReceipt('Application confirmation id #12345', {
      modalClosed: true,
      url: 'https://boards.greenhouse.io/acme/jobs/1/confirmation',
      submitStillVisible: true,
    });
    assert.equal(stillVisibleUncertain.confirmed, false);
    assert.equal(stillVisibleUncertain.outcome_class, 'uncertain');

    const vanishedOnly = verifySubmissionReceipt('Browse more open positions at Acme', {
      modalClosed: true,
      url: 'https://boards.greenhouse.io/acme/jobs',
      submitStillVisible: false,
    });
    assert.equal(vanishedOnly.confirmed, false);
    assert.equal(vanishedOnly.outcome_class, 'uncertain');

    const trueSuccess = verifySubmissionReceipt('Thank you for applying! Application confirmation number APP-9921', {
      modalClosed: true,
      url: 'https://boards.greenhouse.io/acme/jobs/1/confirmation',
      submitStillVisible: false,
    });
    assert.equal(trueSuccess.confirmed, true);
    assert.equal(trueSuccess.status, 'submitted');
    assert.equal(trueSuccess.outcome_class, 'confirmed_success');

    // --- SEC-P0-06: evaluateCdpSubmitGuard ALWAYS fails closed on missing/invalid guardrails, employer blacklist, and duplicate job_id ---
    const noGuardDir = makeTempDir('veycraft-noguard-');
    try {
      const noGuardGrant = createSubmitApprovalGrant(noGuardDir, {
        jobId: 'j-ng',
        company: 'Acme',
        url: 'https://boards.greenhouse.io/acme/jobs/1',
        selector: '#submit_app',
        formStateSha256: validHash,
      });
      const resMissing = evaluateCdpSubmitGuard(noGuardDir, {
        targetInfo: { url_before: 'https://boards.greenhouse.io/acme/jobs/1', text: 'Submit', form_state_fingerprint: 'name=text:Alex|resume=file:1:cv.pdf|bio=contenteditable:Senior' },
        selector: '#submit_app',
        approvalToken: noGuardGrant.approval_token,
      });
      assert.equal(resMissing.ok, false);
      assert.equal(resMissing.blocked_by, 'missing_guardrails_config');

      fs.mkdirSync(path.join(noGuardDir, 'config'), { recursive: true });
      fs.writeFileSync(path.join(noGuardDir, 'config', 'guardrails.yaml'), 'invalid_yaml_without_dry_run: true\n', 'utf8');
      const resInvalid = evaluateCdpSubmitGuard(noGuardDir, {
        targetInfo: { url_before: 'https://boards.greenhouse.io/acme/jobs/1', text: 'Submit', form_state_fingerprint: 'name=text:Alex|resume=file:1:cv.pdf|bio=contenteditable:Senior' },
        selector: '#submit_app',
        approvalToken: noGuardGrant.approval_token,
      });
      assert.equal(resInvalid.ok, false);
      assert.equal(resInvalid.blocked_by, 'invalid_guardrails_config');
    } finally {
      fs.rmSync(noGuardDir, { recursive: true, force: true });
    }

    fs.writeFileSync(path.join(wsDir, 'config', 'guardrails.yaml'), 'dry_run: false\nmax_applications_per_day: 10\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'context', 'preferences.yaml'), 'blacklisted_companies:\n  - EvilRecruiter Corp\n', 'utf8');
    const blGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'j-bl',
      company: 'EvilRecruiter Corp',
      jobTitle: 'Engineer',
      url: 'https://boards.greenhouse.io/evil/jobs/1',
      selector: '#submit_app',
      formStateSha256: validHash,
    });
    const blBlocked = evaluateCdpSubmitGuard(wsDir, {
      targetInfo: { url_before: 'https://boards.greenhouse.io/evil/jobs/1', text: 'Submit', form_state_fingerprint: 'name=text:Alex|resume=file:1:cv.pdf|bio=contenteditable:Senior' },
      selector: '#submit_app',
      approvalToken: blGrant.approval_token,
    });
    assert.equal(blBlocked.ok, false);
    assert.equal(blBlocked.blocked_by, 'blacklisted_employer');

    fs.writeFileSync(
      path.join(wsDir, 'logs', 'applications-log.json'),
      JSON.stringify([{
        job_id: 'dup-job-77',
        company: 'GoodCo',
        role: 'Backend Engineer',
        platform: 'greenhouse',
        url: 'https://boards.greenhouse.io/goodco/jobs/other-url',
        status: 'applied',
        applied_at: new Date().toISOString(),
      }], null, 2),
      'utf8',
    );
    const dupGrant = createSubmitApprovalGrant(wsDir, {
      jobId: 'dup-job-77',
      company: 'GoodCo',
      jobTitle: 'Backend Engineer',
      url: 'https://boards.greenhouse.io/goodco/jobs/77',
      selector: '#submit_app',
      formStateSha256: validHash,
    });
    const dupBlocked = evaluateCdpSubmitGuard(wsDir, {
      targetInfo: { url_before: 'https://boards.greenhouse.io/goodco/jobs/77', text: 'Submit', form_state_fingerprint: 'name=text:Alex|resume=file:1:cv.pdf|bio=contenteditable:Senior' },
      selector: '#submit_app',
      approvalToken: dupGrant.approval_token,
    });
    assert.equal(dupBlocked.ok, false);
    assert.equal(dupBlocked.blocked_by, 'duplicate_job_id');

    // --- Section 4 Approval UX fail-closed checks: live URL mismatch, missing fingerprint, missing required CV, CV mismatch ---
    let liveInspectPayload = null;
    const mockHttpAppr = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0' }) };
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([{
            id: 'TAB-APPR',
            type: 'page',
            title: 'Apply',
            url: 'https://boards.greenhouse.io/goodco/jobs/77',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-APPR',
          }]),
        };
      }
      throw new Error(`Unexpected ${endpointPath}`);
    };
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Runtime.enable' || req.method === 'Page.bringToFront') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({ id: req.id, result: { result: { type: 'object', value: liveInspectPayload } } });
      }
    };
    const apprDeps = {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttpAppr,
      interactivePromptImpl: async ({ expectedPhrase }) => expectedPhrase,
    };

    // 4a. Unverifiable empty form fingerprint -> REFUSED
    liveInspectPayload = {
      ok: true,
      __cdpInspectClick: true,
      selector: '#submit_app',
      tag: 'button',
      type: 'submit',
      text: 'Submit Application',
      url_before: 'https://boards.greenhouse.io/goodco/jobs/77',
      page_title: 'Backend Engineer',
      heading_text: 'Backend Engineer',
      form_state_fingerprint: '',
      uploaded_files: [],
      review_answers: [],
    };
    const noFpAppr = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'j-1', '--company', 'GoodCo',
      '--url', 'https://boards.greenhouse.io/goodco/jobs/77', '--selector', '#submit_app', '--json',
    ], apprDeps);
    assert.equal(noFpAppr.exitCode, 1);
    assert.equal(noFpAppr.data.blocked_by, 'unverifiable_form_state');

    // 4b. Live URL differs from requested URL -> REFUSED
    liveInspectPayload = {
      ...liveInspectPayload,
      url_before: 'https://boards.greenhouse.io/otherco/jobs/999',
      form_state_fingerprint: 'name=text:Alex',
      review_answers: [{ label: 'Name', kind: 'text', value: 'Alex' }],
    };
    const badUrlAppr = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'j-1', '--company', 'GoodCo',
      '--url', 'https://boards.greenhouse.io/goodco/jobs/77', '--selector', '#submit_app', '--json',
    ], apprDeps);
    assert.equal(badUrlAppr.exitCode, 1);
    assert.equal(badUrlAppr.data.blocked_by, 'approval_live_url_mismatch');

    // 4c. Required file upload empty -> REFUSED
    liveInspectPayload = {
      ...liveInspectPayload,
      url_before: 'https://boards.greenhouse.io/goodco/jobs/77',
      uploaded_files: [{ field: 'Resume', required: true, files: [], status: 'empty' }],
    };
    const missingCvAppr = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'j-1', '--company', 'GoodCo',
      '--url', 'https://boards.greenhouse.io/goodco/jobs/77', '--selector', '#submit_app', '--json',
    ], apprDeps);
    assert.equal(missingCvAppr.exitCode, 1);
    assert.equal(missingCvAppr.data.blocked_by, 'missing_uploaded_document');

    // 4d. Declared --cv-file mismatches attached live CV -> REFUSED
    liveInspectPayload = {
      ...liveInspectPayload,
      uploaded_files: [{ field: 'Resume', required: true, files: ['wrong-cv.pdf'], status: 'attached' }],
    };
    const mismatchCvAppr = await runCdpCli(wsDir, [
      'approve-submit', '--job-id', 'j-1', '--company', 'GoodCo',
      '--cv-file', 'logs/resumes/expected-cv.pdf',
      '--url', 'https://boards.greenhouse.io/goodco/jobs/77', '--selector', '#submit_app', '--json',
    ], apprDeps);
    assert.equal(mismatchCvAppr.exitCode, 1);
    assert.equal(mismatchCvAppr.data.blocked_by, 'cv_file_mismatch');

    // --- SEC-P0-08: Mock CDP Fetch.requestPaused blocks redirects to metadata, RFC1918, localhost CDP & IPv6 loopback ---
    for (const badRedirect of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://localhost:9222/json/list',
      'http://[::1]/secret',
    ]) {
      let failedReqId = null;
      const mockHttpSsrf = async ({ endpointPath }) => {
        if (endpointPath === '/json/version') return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0' }) };
        if (endpointPath === '/json/list') {
          return {
            status: 200,
            body: JSON.stringify([{
              id: 'TAB-SSRF',
              type: 'page',
              title: 'Blank',
              url: 'about:blank',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-SSRF',
            }]),
          };
        }
        throw new Error(`Unexpected ${endpointPath}`);
      };
      MockWebSocket.handler = (sock, req) => {
        if (req.method === 'Page.enable' || req.method === 'Runtime.enable' || req.method === 'Fetch.enable' || req.method === 'Fetch.disable') {
          sock.receive({ id: req.id, result: {} });
          return;
        }
        if (req.method === 'Fetch.failRequest') {
          failedReqId = req.params?.requestId;
          sock.receive({ id: req.id, result: {} });
          return;
        }
        if (req.method === 'Fetch.continueRequest') {
          sock.receive({ id: req.id, result: {} });
          return;
        }
        if (req.method === 'Page.navigate') {
          if (req.params?.url === 'about:blank') {
            sock.receive({ id: req.id, result: { frameId: 'F1' } });
            return;
          }
          sock.receive({
            method: 'Fetch.requestPaused',
            params: {
              requestId: 'REQ-REDIR-1',
              redirectedRequestId: 'REQ-ORIG-1',
              resourceType: 'Document',
              request: { url: badRedirect },
            },
          });
          setTimeout(() => {
            sock.receive({ id: req.id, result: { frameId: 'F1', errorText: 'net::ERR_BLOCKED_BY_CLIENT' } });
          }, 15);
          return;
        }
        sock.receive({ id: req.id, result: {} });
      };
      const redirRes = await runCdpCli(wsDir, ['open', 'https://public.example/apply', '--json'], {
        nodeVersion: '22.12.0',
        WebSocketImpl: MockWebSocket,
        fetchImpl: () => {},
        httpRequestImpl: mockHttpSsrf,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        sleepImpl: async () => {},
      });
      assert.equal(redirRes.exitCode, 1, `Expected redirect to ${badRedirect} to fail`);
      assert.equal(redirRes.data.blocked_by, 'ssrf_redirect_blocked');
      assert.equal(failedReqId, 'REQ-REDIR-1');
    }

    // --- Section 3.5: `cdp login` detects running Chrome on auto-fallback port 9223 and reports profile conflicts ---
    fs.mkdirSync(path.join(wsDir, 'workspace', '.chrome-profile', 'Default'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'workspace', '.chrome-profile', 'Default', 'Preferences'), '{"canonical":true}', 'utf8');
    fs.mkdirSync(path.join(wsDir, 'browser-profile', 'Default'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'browser-profile', 'Default', 'Preferences'), '{"legacy":true}', 'utf8');

    let createdNewTabOnPort = null;
    const mockHttpFallback = async ({ port, endpointPath }) => {
      if (port === 9223) {
        if (endpointPath === '/json/version') return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0' }) };
        if (endpointPath.startsWith('/json/new')) {
          createdNewTabOnPort = port;
          return {
            status: 200,
            body: JSON.stringify({
              id: 'TAB-NEW-9223',
              type: 'page',
              title: 'Sign In',
              url: 'about:blank',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/TAB-NEW-9223',
            }),
          };
        }
        if (endpointPath === '/json/list') {
          return {
            status: 200,
            body: JSON.stringify([{
              id: 'TAB-EXISTING-9223',
              type: 'page',
              title: 'Existing Tab',
              url: 'https://boards.greenhouse.io/acme/jobs/1',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/TAB-EXISTING-9223',
            }]),
          };
        }
      }
      const e = new Error('ECONNREFUSED');
      e.code = 'ECONNREFUSED';
      throw e;
    };
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Page.navigate') {
        sock.receive({ id: req.id, result: { frameId: 'F1' } });
        setTimeout(() => sock.receive({ method: 'Page.loadEventFired', params: {} }), 5);
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({ id: req.id, result: { result: { type: 'object', value: { url: 'https://www.linkedin.com/login', title: 'LinkedIn Login' } } } });
        return;
      }
      sock.receive({ id: req.id, result: {} });
    };
    const loginFallback = await runCdpCli(wsDir, ['login', 'https://www.linkedin.com/login', '--json'], {
      nodeVersion: '22.12.0',
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttpFallback,
      lookupImpl: async () => [{ address: '13.107.42.14', family: 4 }],
      sleepImpl: async () => {},
    });
    assert.equal(loginFallback.exitCode, 0, JSON.stringify(loginFallback.data));
    assert.equal(loginFallback.data.port, 9223, 'cdp login must auto-detect running Chrome on fallback port 9223');
    assert.equal(loginFallback.data.reused_running_browser, true);
    assert.equal(createdNewTabOnPort, 9223);
    assert.equal(loginFallback.data.profile_state?.status, 'conflict_both_populated');
    assert.equal(loginFallback.data.profile_state?.conflict, true);
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('22. Phase 2 CDP Target Management: --target/--target-id parity, session persistence, no silent tab switching/blank creation, reconnect & structured error codes', async () => {
  const wsDir = makeTempDir('veycraft-cdp-target-p2-');
  try {
    // 1. Both --target and --target-id resolve to canonical targetId
    const pShort = parseCdpArgs(['snapshot', '--target', 'TAB-A', '--json']);
    const pLong = parseCdpArgs(['snapshot', '--target-id', 'TAB-A', '--json']);
    const pEq = parseCdpArgs(['snapshot', '--target-id=TAB-A', '--json']);
    assert.equal(pShort.targetId, 'TAB-A');
    assert.equal(pLong.targetId, 'TAB-A');
    assert.equal(pEq.targetId, 'TAB-A');
    assert.ok(CDP_ERROR_CODES.includes('target_not_found'));
    assert.ok(CDP_ERROR_CODES.includes('session_reconnect_failed'));
    assert.ok(CDP_ERROR_CODES.includes('navigation_failed'));

    let blankTabsCreated = 0;
    let activeTabs = [
      { id: 'TAB-OTHER', type: 'page', title: 'Other Tab', url: 'https://example.org/other', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-OTHER' },
      { id: 'TAB-JOB', type: 'page', title: 'Target Job', url: 'https://boards.greenhouse.io/acme/jobs/42', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-JOB' },
    ];
    let connectedWsUrls = [];
    let failFirstConnect = true;

    class DropOnceMockWs extends MockWebSocket {
      constructor(url) {
        connectedWsUrls.push(url);
        super(url);
        if (failFirstConnect && url.includes('TAB-JOB')) {
          failFirstConnect = false;
          this.readyState = 3;
          queueMicrotask(() => {
            this._emit('error', { message: 'transient socket drop' });
          });
        }
      }
    }

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return { status: 200, body: JSON.stringify(activeTabs) };
      }
      if (String(endpointPath).startsWith('/json/new')) {
        blankTabsCreated++;
        return { status: 200, body: JSON.stringify({ id: 'TAB-BLANK', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-BLANK' }) };
      }
      throw new Error(`Unexpected path ${endpointPath}`);
    };

    const fetchMethods = [];
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'Fetch.enable' || req.method === 'Fetch.disable') {
        fetchMethods.push(req.method);
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.enable' || req.method === 'Page.enable' || req.method === 'Page.bringToFront') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Page.navigate') {
        sock.receive({ id: req.id, result: { errorText: 'net::ERR_NAME_NOT_RESOLVED' } });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        sock.receive({
          id: req.id,
          result: { result: { type: 'object', value: { ok: true, url: 'https://boards.greenhouse.io/acme/jobs/42', title: 'Target Job', fields: [], buttons: [] } } },
        });
      }
    };

    const deps = {
      nodeVersion: '22.12.0',
      WebSocketImpl: DropOnceMockWs,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
      sleepImpl: async () => {},
    };

    // 2. Missing explicit --target-id fails closed with target_not_found and NEVER switches tabs or opens a blank tab
    const missingTarget = await runCdpCli(wsDir, ['snapshot', '--target-id', 'TAB-MISSING', '--json'], deps);
    assert.equal(missingTarget.exitCode, 1);
    assert.equal(missingTarget.data.error_code, 'target_not_found');
    assert.equal(blankTabsCreated, 0);

    // 3. Reconnects cleanly on transient WebSocket interruption and persists .veycraft-cdp-session.json
    const snapTarget = await runCdpCli(wsDir, ['snapshot', '--target-id', 'TAB-JOB', '--json'], deps);
    assert.equal(snapTarget.exitCode, 0, JSON.stringify(snapTarget.data));
    assert.equal(snapTarget.data.target_id, 'TAB-JOB');
    assert.equal(connectedWsUrls.filter(u => u.includes('TAB-JOB')).length, 2);
    assert.equal(connectedWsUrls.some(u => u.includes('TAB-OTHER')), false);

    const profileDir = resolveChromeProfileDir(wsDir);
    const savedSess = readRecordedCdpSession(profileDir);
    assert.equal(savedSess?.targetId, 'TAB-JOB');

    // 4. Subsequent command omitting --target still reuses recorded targetId (does not jump to TAB-OTHER)
    connectedWsUrls = [];
    const nextSnap = await runCdpCli(wsDir, ['snapshot', '--json'], deps);
    assert.equal(nextSnap.exitCode, 0);
    assert.equal(nextSnap.data.target_id, 'TAB-JOB');
    assert.equal(connectedWsUrls.every(u => u.includes('TAB-JOB')), true);

    // 5. reconnectCdpTarget returns session_reconnect_failed when WebSocket keeps failing
    class AlwaysFailWs extends MockWebSocket {
      constructor(url) {
        super(url);
        this.readyState = 3;
        queueMicrotask(() => {
          this._emit('error', { message: 'connection reset' });
        });
      }
    }
    await assert.rejects(
      () => reconnectCdpTarget({
        root: wsDir,
        port: 9222,
        targetId: 'TAB-JOB',
        maxRetries: 2,
        retryDelayMs: 1,
        WebSocketImpl: AlwaysFailWs,
        httpRequestImpl: mockHttp,
        sleepImpl: async () => {},
      }),
      (err) => classifyCdpError(err) === 'session_reconnect_failed',
    );

    // 6. Navigation failure maps to navigation_failed error_code
    const navFail = await runCdpCli(wsDir, ['open', 'https://boards.greenhouse.io/acme/jobs/42', '--target-id', 'TAB-JOB', '--json'], {
      ...deps,
      lookupImpl: async () => [{ address: '104.16.0.1', family: 4 }],
    });
    assert.equal(navFail.exitCode, 1);
    assert.equal(navFail.data.error_code, 'navigation_failed');
    assert.deepEqual(fetchMethods, ['Fetch.enable', 'Fetch.disable']);

    // 7. Persistent .veycraft-cdp-session.json strips query, fragment, path & credentials, sets 0600 mode, and fails closed on stale targets after restart
    writeRecordedCdpSession(profileDir, {
      targetId: 'TAB-PRE-RESTART',
      port: 9222,
      url: 'https://user:secretpass@boards.greenhouse.io/acme/jobs/42?token=tok123&utm_source=x#access_token=abc',
    });
    const rawSessText = fs.readFileSync(path.join(profileDir, '.veycraft-cdp-session.json'), 'utf8');
    assert.equal(rawSessText.includes('token='), false, 'Session file must NEVER persist query parameters');
    assert.equal(rawSessText.includes('access_token'), false, 'Session file must NEVER persist URL fragments or tokens');
    assert.equal(rawSessText.includes('secretpass'), false, 'Session file must NEVER persist credentials');
    assert.equal(rawSessText.includes('/acme/jobs'), false, 'Session file must store origin only, not full URL');
    const parsedSessJson = JSON.parse(rawSessText);
    assert.deepEqual(Object.keys(parsedSessJson).sort(), ['origin', 'port', 'targetId', 'updated_at']);
    assert.equal(parsedSessJson.origin, 'https://boards.greenhouse.io');
    assert.equal(parsedSessJson.url, undefined);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(profileDir, '.veycraft-cdp-session.json')).mode & 0o777, 0o600);
    } else {
      // On Windows NTFS, chmodSync() is a no-op for ACLs. The session file inherits the
      // workspace/.chrome-profile directory ACL (all Authenticated Users have modify rights).
      // Protection relies on the OS user-session boundary, not on file permissions.
      // We assert the file exists and contains only the expected safe keys.
      const sessKeys = Object.keys(JSON.parse(fs.readFileSync(path.join(profileDir, '.veycraft-cdp-session.json'), 'utf8'))).sort();
      assert.deepEqual(sessKeys, ['origin', 'port', 'targetId', 'updated_at'], 'Windows: session file must contain only safe keys (no credentials or query params)');
    }

    // Simulated browser restart: /json/list has only a new tab TAB-RESTARTED-1
    activeTabs = [
      { id: 'TAB-RESTARTED-1', type: 'page', title: 'Restarted Tab', url: 'https://example.org/new', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-RESTARTED-1' },
    ];
    connectedWsUrls = [];
    const staleSessSnap = await runCdpCli(wsDir, ['snapshot', '--json'], deps);
    assert.equal(staleSessSnap.exitCode, 1);
    assert.equal(staleSessSnap.data.error_code, 'target_not_found');
    assert.equal(connectedWsUrls.length, 0, 'Stale recorded session target MUST NOT silently switch to TAB-RESTARTED-1');
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('23. Phase 2 PDF Upload Verification: --require-pdf, --expected-sha256, accept filter, pending->verified polling, rejection & unconfirmed states', async () => {
  const wsDir = makeTempDir('veycraft-cdp-upload-p2-');
  try {
    assert.deepEqual(UPLOAD_STATES, ['upload_pending', 'upload_verified', 'upload_failed', 'upload_rejected', 'upload_unconfirmed']);
    assert.equal(isFileAcceptedByAcceptAttr('.pdf,application/pdf', 'cv.pdf'), true);
    assert.equal(isFileAcceptedByAcceptAttr('.doc,.docx', 'cv.pdf'), false);
    assert.equal(evaluateUploadVerificationState({ upload_pending: true }, { expectedName: 'cv.pdf', expectedSize: 10 }).upload_state, 'upload_pending');
    assert.equal(evaluateUploadVerificationState({ upload_failed: true, failure_reason: 'Server 500' }, { expectedName: 'cv.pdf' }).upload_state, 'upload_failed');

    const pdfPath = path.join(wsDir, 'logs', 'resumes', 'Validated-CV.pdf');
    const txtPath = path.join(wsDir, 'logs', 'resumes', 'notes.txt');
    const badPdfPath = path.join(wsDir, 'logs', 'resumes', 'truncated.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n', 'utf8');
    fs.writeFileSync(txtPath, 'plain text', 'utf8');
    fs.writeFileSync(badPdfPath, '%PDF-1.4\nno eof trailer', 'utf8');

    const { sha256: goodSha, size: goodSize } = validateLocalUploadPath(pdfPath, { root: wsDir, requirePdf: true });
    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') {
        return { status: 200, body: JSON.stringify({ Browser: 'Chrome/158.0.0.0', 'Protocol-Version': '1.3' }) };
      }
      if (endpointPath === '/json/list') {
        return {
          status: 200,
          body: JSON.stringify([{
            id: 'TAB-UP',
            type: 'page',
            title: 'ATS Form',
            url: 'https://boards.greenhouse.io/acme/jobs/1',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/TAB-UP',
          }]),
        };
      }
      throw new Error(`Unexpected ${endpointPath}`);
    };

    let scenario = 'pending_then_verified';
    let verifyPollCount = 0;
    let setFilesCalled = 0;
    MockWebSocket.handler = (sock, req) => {
      if (req.method === 'DOM.enable' || req.method === 'Runtime.enable') {
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'DOM.getDocument') {
        sock.receive({ id: req.id, result: { root: { nodeId: 1 } } });
        return;
      }
      if (req.method === 'DOM.querySelector') {
        sock.receive({ id: req.id, result: { nodeId: 88 } });
        return;
      }
      if (req.method === 'DOM.setFileInputFiles') {
        setFilesCalled++;
        sock.receive({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'Runtime.evaluate') {
        const expr = String(req.params?.expression || '');
        if (expr.includes('getAttribute(\'accept\')')) {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: {
                  found: true,
                  tag: 'input',
                  type: 'file',
                  accept: scenario === 'wrong_accept' ? '.docx' : '.pdf',
                },
              },
            },
          });
          return;
        }
        verifyPollCount++;
        if (scenario === 'pending_then_verified') {
          const done = verifyPollCount >= 2;
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: done
                  ? { found: true, names: ['Validated-CV.pdf'], files: [{ name: 'Validated-CV.pdf', size: goodSize }], dom_confirmed: true, confirmation_text: 'Validated-CV.pdf uploaded', upload_pending: false, upload_rejected: false }
                  : { found: true, names: ['Validated-CV.pdf'], files: [{ name: 'Validated-CV.pdf', size: goodSize }], dom_confirmed: false, upload_pending: true, pending_reason: 'Uploading...' },
              },
            },
          });
          return;
        }
        if (scenario === 'ats_rejected') {
          sock.receive({
            id: req.id,
            result: {
              result: {
                type: 'object',
                value: { found: true, names: [], files: [], dom_confirmed: false, upload_pending: false, upload_rejected: true, rejection_reason: 'File too large (max 2MB)' },
              },
            },
          });
        }
      }
    };

    const deps = {
      nodeVersion: '22.12.0',
      cwd: wsDir,
      WebSocketImpl: MockWebSocket,
      fetchImpl: () => {},
      httpRequestImpl: mockHttp,
      sleepImpl: async () => {},
    };

    // Reject non-PDF, truncated PDF, and SHA-256 mismatch locally before browser upload
    const nonPdfRes = await runCdpCli(wsDir, ['upload', '#resume', txtPath, '--require-pdf', '--json'], deps);
    assert.equal(nonPdfRes.exitCode, 1);
    assert.equal(nonPdfRes.data.upload_state, 'upload_rejected');

    const badTrailerRes = await runCdpCli(wsDir, ['upload', '#resume', badPdfPath, '--require-pdf', '--json'], deps);
    assert.equal(badTrailerRes.exitCode, 1);
    assert.equal(badTrailerRes.data.upload_state, 'upload_rejected');

    const badShaRes = await runCdpCli(wsDir, ['upload', '#resume', pdfPath, '--require-pdf', '--expected-sha256', '0'.repeat(64), '--json'], deps);
    assert.equal(badShaRes.exitCode, 1);
    assert.equal(badShaRes.data.upload_state, 'upload_rejected');
    assert.equal(setFilesCalled, 0);

    // Reject before DOM.setFileInputFiles when input accept=".docx" excludes .pdf
    scenario = 'wrong_accept';
    const acceptRejectRes = await runCdpCli(wsDir, ['upload', '#resume', pdfPath, '--require-pdf', '--expected-sha256', goodSha, '--json'], deps);
    assert.equal(acceptRejectRes.exitCode, 1);
    assert.equal(acceptRejectRes.data.upload_state, 'upload_rejected');
    assert.equal(setFilesCalled, 0);

    // Poll upload_pending -> upload_verified cleanly
    scenario = 'pending_then_verified';
    verifyPollCount = 0;
    const okRes = await runCdpCli(wsDir, ['upload', '#resume', pdfPath, '--require-pdf', '--expected-sha256', goodSha, '--target-id', 'TAB-UP', '--json'], deps);
    assert.equal(okRes.exitCode, 0, JSON.stringify(okRes.data));
    assert.equal(okRes.data.upload_state, 'upload_verified');
    assert.equal(okRes.data.read_back_size, goodSize);
    assert.equal(okRes.data.dom_confirmed, true);
    assert.equal(verifyPollCount, 2);

    // ATS error banner returns upload_rejected
    scenario = 'ats_rejected';
    const atsRejRes = await runCdpCli(wsDir, ['upload', '#resume', pdfPath, '--require-pdf', '--expected-sha256', goodSha, '--json'], deps);
    assert.equal(atsRejRes.exitCode, 1);
    assert.equal(atsRejRes.data.upload_state, 'upload_rejected');
    assert.match(atsRejRes.data.error, /File too large/i);
  } finally {
    MockWebSocket.handler = null;
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('24. Phase 2 Real Headless Chrome CDP: redirect-safe targetId lock, dynamic upload & ATS verification, radio/combobox/select/dynamic read-back against 127.0.0.1', async (t) => {
  const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);
  const chromeBin = detectHeadlessBrowser();
  if (!chromeBin) {
    t.skip('No local Chrome/Chromium/Edge binary available on this machine.');
    return;
  }

  const getFreePort = () => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });

  await withChromeTestLock('cdp-phase2-real-chrome', async () => {
    const wsDir = makeTempDir('veycraft-cdp-phase2-live-');
    let mockServer = null;
    let headlessChrome = null;
    let cdpPort = null;
    let submitCount = 0;
    let serverUploadCount = 0;
    let serverUploadedBytes = 0;
    try {
      const pdfPath = path.join(wsDir, 'logs', 'resumes', 'Reda-Salem-Phase2-CV.pdf');
      fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
      fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n', 'utf8');
      const { sha256: pdfSha, size: pdfSize } = validateLocalUploadPath(pdfPath, { root: wsDir, requirePdf: true });

      const atsHtml = `<!doctype html>
<html>
<head><title>Acme Phase 2 ATS</title></head>
<body>
  <form id="ats-form" action="/submitted" method="POST">
    <label for="full_name">Full Name</label>
    <input id="full_name" name="full_name" type="text" required />
    <label for="email">Email</label>
    <input id="email" name="email" type="email" required />
    <label for="phone">Phone</label>
    <input id="phone" name="phone" type="tel" />
    <label for="summary">Summary</label>
    <textarea id="summary" name="summary"></textarea>
    <label for="country">Country</label>
    <select id="country" name="country">
      <option value="">Select</option>
      <option value="EG">Egypt</option>
      <option value="DE">Germany</option>
    </select>
    <fieldset>
      <legend>Work Authorization</legend>
      <label><input type="radio" id="auth_yes" name="work_auth" value="yes" /> Yes</label>
      <label><input type="radio" id="auth_no" name="work_auth" value="no" /> No</label>
    </fieldset>
    <label for="location_combo">City</label>
    <input id="location_combo" name="location_combo" role="combobox" type="text" aria-controls="city_list" />
    <ul id="city_list" role="listbox" hidden>
      <li role="option" data-val="Cairo, Egypt">Cairo, Egypt</li>
      <li role="option" data-val="Alexandria, Egypt">Alexandria, Egypt</li>
    </ul>
    <label><input id="agree_terms" type="checkbox" name="agree_terms" /> I confirm accuracy</label>
    <div id="dynamic-mount"></div>
    <div id="upload-wrap">
      <div id="resume-status" role="status"></div>
    </div>
    <div id="chooser-wrap" data-upload="1">
      <input id="chooser_file" type="file" accept=".pdf,application/pdf" style="display:none" />
      <button id="chooser_btn" type="button" onclick="document.getElementById('chooser_file').click()">Upload CV</button>
      <div id="chooser-status" role="status"></div>
    </div>
    <div id="reject-wrap" data-upload="1">
      <input id="reject_file" type="file" accept=".pdf" />
      <div id="reject-alert" role="alert" style="display:none"></div>
    </div>
    <div id="fail-wrap" data-upload="1">
      <input id="fail_file" type="file" accept=".pdf" />
      <div id="fail-alert" role="alert" style="display:none"></div>
    </div>
    <div id="docx-only-wrap">
      <input id="docx_only_file" type="file" accept=".docx" />
    </div>
    <div id="client-only-wrap" data-upload="1">
      <input id="client_only_file" type="file" accept=".pdf" />
    </div>
    <button id="submit_app" type="submit">Submit Application</button>
  </form>
  <script>
    const combo = document.getElementById('location_combo');
    const list = document.getElementById('city_list');
    combo.addEventListener('input', () => { list.hidden = false; });
    list.addEventListener('click', (e) => {
      const opt = e.target.closest('[role="option"]');
      if (opt) { combo.value = opt.textContent.trim(); list.hidden = true; }
    });
    const chooserFile = document.getElementById('chooser_file');
    chooserFile.addEventListener('change', async () => {
      const f = chooserFile.files && chooserFile.files[0];
      if (!f) return;
      const st = document.getElementById('chooser-status');
      st.setAttribute('aria-busy', 'true');
      st.textContent = 'Uploading ' + f.name;
      const body = await f.arrayBuffer();
      const resp = await fetch('/upload', { method: 'POST', body });
      st.removeAttribute('aria-busy');
      if (resp.ok) {
        st.textContent = f.name + ' uploaded to server';
      }
    });
    document.getElementById('reject_file').addEventListener('change', () => {
      const el = document.getElementById('reject-alert');
      el.style.display = 'block';
      el.textContent = 'Unsupported format or file rejected by policy';
    });
    document.getElementById('fail_file').addEventListener('change', () => {
      const el = document.getElementById('fail-alert');
      el.style.display = 'block';
      el.textContent = 'Upload failed: server error 500';
    });
    // Delayed dynamic field & delayed dynamic file input (mounts after 220ms)
    setTimeout(() => {
      const inp = document.createElement('input');
      inp.id = 'dynamic_portfolio';
      inp.name = 'dynamic_portfolio';
      inp.type = 'url';
      document.getElementById('dynamic-mount').appendChild(inp);

      const fileInp = document.createElement('input');
      fileInp.id = 'resume_file';
      fileInp.name = 'resume_file';
      fileInp.type = 'file';
      fileInp.accept = '.pdf,application/pdf';
      fileInp.addEventListener('change', () => {
        const st = document.getElementById('resume-status');
        if (fileInp.files && fileInp.files[0]) {
          st.textContent = 'Processing ' + fileInp.files[0].name;
          st.setAttribute('aria-busy', 'true');
          setTimeout(() => {
            st.removeAttribute('aria-busy');
            st.textContent = fileInp.files[0].name + ' (' + fileInp.files[0].size + ' bytes) attached';
          }, 180);
        }
      });
      document.getElementById('upload-wrap').insertBefore(fileInp, document.getElementById('resume-status'));
    }, 220);
  </script>
</body>
</html>`;

      mockServer = http.createServer((req, res) => {
        const urlPath = (req.url || '/').split('?')[0];
        if (urlPath === '/apply-start') {
          res.writeHead(302, { Location: '/apply/form' });
          res.end();
          return;
        }
        if (urlPath === '/upload' && req.method === 'POST') {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            serverUploadCount++;
            serverUploadedBytes = Buffer.concat(chunks).length;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, bytes: serverUploadedBytes }));
          });
          return;
        }
        if (urlPath === '/submitted') {
          submitCount++;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Submitted</h1>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(urlPath === '/other' ? '<html><head><title>Other</title></head><body><h1>Other Tab</h1></body></html>' : atsHtml);
      });
      await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
      const appPort = mockServer.address().port;
      const startUrl = `http://127.0.0.1:${appPort}/apply-start`;
      const otherUrl = `http://127.0.0.1:${appPort}/other`;

      cdpPort = await getFreePort();
      const profileDir = path.join(wsDir, 'workspace', '.chrome-profile');
      headlessChrome = await launchIsolatedHeadlessChrome({
        browserBin: chromeBin,
        profileDir,
        port: cdpPort,
        closeCdpBrowserImpl: closeCdpBrowser,
        root: wsDir,
      });

      const liveOpts = {
        source: REPO_ROOT,
        cwd: wsDir,
        allowLoopbackNav: true,
        sleepImpl: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 250))),
      };

      // Open unrelated second tab + primary ATS tab (which redirects /apply-start -> /apply/form)
      const otherOpen = await runCdpCli(wsDir, ['open', otherUrl, '--port', String(cdpPort), '--no-launch', '--json'], liveOpts);
      assert.equal(otherOpen.exitCode, 0, JSON.stringify(otherOpen.data));
      const formOpen = await runCdpCli(wsDir, ['open', startUrl, '--new-tab', '--port', String(cdpPort), '--no-launch', '--json'], liveOpts);
      assert.equal(formOpen.exitCode, 0, JSON.stringify(formOpen.data));
      const formTargetId = formOpen.data.target_id;
      assert.ok(formTargetId);
      assert.notEqual(formTargetId, otherOpen.data.target_id);
      assert.match(formOpen.data.url, /\/apply\/form$/);

      // Missing targetId must return target_not_found without switching to other tab
      const badTarget = await runCdpCli(wsDir, ['snapshot', '--target-id', 'NO-SUCH-TARGET', '--port', String(cdpPort), '--json'], liveOpts);
      assert.equal(badTarget.exitCode, 1);
      assert.equal(badTarget.data.error_code, 'target_not_found');

      // Upload delayed dynamic #resume_file with --require-pdf & --expected-sha256, verify async pending -> upload_verified + DOM badge
      const upRes = await runCdpCli(
        wsDir,
        ['upload', '#resume_file', pdfPath, '--require-pdf', '--expected-sha256', pdfSha, '--target-id', formTargetId, '--port', String(cdpPort), '--json'],
        liveOpts,
      );
      assert.equal(upRes.exitCode, 0, JSON.stringify(upRes.data));
      assert.equal(upRes.data.target_id, formTargetId);
      assert.equal(upRes.data.upload_state, 'upload_verified');
      assert.equal(upRes.data.verification_scope, 'visible_attachment_confirmed');
      assert.equal(upRes.data.input_file_selected, true);
      assert.equal(upRes.data.visible_attachment_confirmed, true);
      assert.equal(upRes.data.server_receipt_verified, false);
      assert.equal(upRes.data.read_back_size, pdfSize);
      assert.equal(upRes.data.dom_confirmed, true);
      assert.match(upRes.data.confirmation_text || '', /Reda-Salem-Phase2-CV\.pdf/);

      // Plain <input type="file"> with no JS badge/handler verifies browser_input_selected_pending_submit without claiming visible DOM or server receipt
      const clientOnlyPdfPath = path.join(wsDir, 'logs', 'resumes', 'Client-Only-Pending-Submit.pdf');
      fs.writeFileSync(clientOnlyPdfPath, '%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n', 'utf8');
      const { sha256: coSha, size: coSize } = validateLocalUploadPath(clientOnlyPdfPath, { root: wsDir, requirePdf: true });
      const clientOnlyUp = await runCdpCli(
        wsDir,
        ['upload', '#client_only_file', clientOnlyPdfPath, '--require-pdf', '--expected-sha256', coSha, '--target-id', formTargetId, '--port', String(cdpPort), '--json'],
        liveOpts,
      );
      assert.equal(clientOnlyUp.exitCode, 0, JSON.stringify(clientOnlyUp.data));
      assert.equal(clientOnlyUp.data.upload_state, 'upload_verified');
      assert.equal(clientOnlyUp.data.verification_scope, 'browser_input_selected_pending_submit');
      assert.equal(clientOnlyUp.data.input_file_selected, true);
      assert.equal(clientOnlyUp.data.visible_attachment_confirmed, false);
      assert.equal(clientOnlyUp.data.dom_confirmed, false);
      assert.equal(clientOnlyUp.data.server_receipt_verified, false);
      assert.equal(clientOnlyUp.data.read_back_size, coSize);

      // Fill standard fields, select, radio group (by label), combobox, checkbox, and delayed dynamic URL input
      const fillManyRes = await runCdpCli(wsDir, ['fill-many', '--stdin', '--target-id', formTargetId, '--port', String(cdpPort), '--json'], {
        ...liveOpts,
        stdinText: JSON.stringify({
          '#full_name': 'Alex Morgan',
          '#email': 'alex@example.test',
          '#phone': '+201000000000',
          '#summary': 'Senior TypeScript and Node.js engineer.',
          '#country': 'Egypt',
          'input[name="work_auth"]': 'Yes',
          '#agree_terms': 'true',
          '#dynamic_portfolio': 'https://example.test/portfolio',
        }),
      });
      assert.equal(fillManyRes.exitCode, 0, JSON.stringify(fillManyRes.data));
      assert.equal(fillManyRes.data.target_id, formTargetId);
      assert.equal(fillManyRes.data.filled_count, 8);
      assert.equal(fillManyRes.data.never_submitted, true);

      const comboRes = await runCdpCli(wsDir, ['fill', '#location_combo', 'Cairo, Egypt', '--combobox', '--target-id', formTargetId, '--port', String(cdpPort), '--json'], liveOpts);
      assert.equal(comboRes.exitCode, 0, JSON.stringify(comboRes.data));
      assert.equal(comboRes.data.read_back_value, 'Cairo, Egypt');

      // Snapshot read-back on locked targetId verifies all fields AND attached PDF size/name, with 0 submits
      const finalSnap = await runCdpCli(wsDir, ['snapshot', '--fields-only', '--target-id', formTargetId, '--port', String(cdpPort), '--json'], liveOpts);
      assert.equal(finalSnap.exitCode, 0, JSON.stringify(finalSnap.data));
      assert.equal(finalSnap.data.target_id, formTargetId);
      assert.match(finalSnap.data.url, /\/apply\/form$/);
      const bySel = new Map((finalSnap.data.fields || []).map(f => [f.selector, f]));
      assert.equal(bySel.get('#full_name')?.value, 'Alex Morgan');
      assert.equal(bySel.get('#country')?.value, 'EG');
      assert.equal(bySel.get('#auth_yes')?.checked, true);
      assert.equal(bySel.get('#agree_terms')?.checked, true);
      assert.equal(bySel.get('#location_combo')?.value, 'Cairo, Egypt');
      assert.equal(bySel.get('#dynamic_portfolio')?.value, 'https://example.test/portfolio');
      assert.match(bySel.get('#resume_file')?.value || '', /Reda-Salem-Phase2-CV\.pdf$/);
      assert.equal(bySel.get('#resume_file')?.file_sizes?.[0], pdfSize);
      // Direct <input> DOM attachment updates browser input & visible ATS DOM badge without yet POSTing to /upload
      assert.equal(serverUploadCount, 0);

      // Real Chrome Page.fileChooserOpened upload -> triggers client JS fetch('/upload') POST proving server receipt too
      const chooserUp = await runCdpCli(
        wsDir,
        ['upload', '--trigger', '#chooser_btn', pdfPath, '--require-pdf', '--expected-sha256', pdfSha, '--target-id', formTargetId, '--port', String(cdpPort), '--json'],
        liveOpts,
      );
      assert.equal(chooserUp.exitCode, 0, JSON.stringify(chooserUp.data));
      assert.equal(chooserUp.data.method, 'file_chooser_interception');
      assert.equal(chooserUp.data.upload_state, 'upload_verified');
      assert.equal(chooserUp.data.read_back_size, pdfSize);
      assert.equal(serverUploadCount, 1, 'Real Chrome chooser upload must deliver exact file bytes to server /upload');
      assert.equal(serverUploadedBytes, pdfSize);

      // Real Chrome rejection & failure detection
      const docxAcceptRej = await runCdpCli(
        wsDir,
        ['upload', '#docx_only_file', pdfPath, '--require-pdf', '--target-id', formTargetId, '--port', String(cdpPort), '--json'],
        liveOpts,
      );
      assert.equal(docxAcceptRej.exitCode, 1);
      assert.equal(docxAcceptRej.data.upload_state, 'upload_rejected');

      const atsPolicyRej = await runCdpCli(
        wsDir,
        ['upload', '#reject_file', pdfPath, '--require-pdf', '--target-id', formTargetId, '--port', String(cdpPort), '--json'],
        liveOpts,
      );
      assert.equal(atsPolicyRej.exitCode, 1);
      assert.equal(atsPolicyRej.data.upload_state, 'upload_rejected');
      assert.match(atsPolicyRej.data.error, /rejected by policy/i);

      const atsServerFail = await runCdpCli(
        wsDir,
        ['upload', '#fail_file', pdfPath, '--require-pdf', '--target-id', formTargetId, '--port', String(cdpPort), '--json'],
        liveOpts,
      );
      assert.equal(atsServerFail.exitCode, 1);
      assert.equal(atsServerFail.data.upload_state, 'upload_failed');
      assert.match(atsServerFail.data.error, /Upload failed/i);

      assert.equal(submitCount, 0);

      // Restart real Chrome on the same profile & new port -> stale targetId must fail closed (target_not_found), never switch tabs
      await headlessChrome.close();
      headlessChrome = null;
      const cdpPort2 = await getFreePort();
      headlessChrome = await launchIsolatedHeadlessChrome({
        browserBin: chromeBin,
        profileDir,
        port: cdpPort2,
        closeCdpBrowserImpl: closeCdpBrowser,
        root: wsDir,
      });
      cdpPort = cdpPort2;
      const afterRestartStale = await runCdpCli(
        wsDir,
        ['snapshot', '--target-id', formTargetId, '--port', String(cdpPort2), '--json'],
        liveOpts,
      );
      assert.equal(afterRestartStale.exitCode, 1);
      assert.equal(afterRestartStale.data.error_code, 'target_not_found');
    } finally {
      if (headlessChrome && typeof headlessChrome.close === 'function') {
        await headlessChrome.close().catch(() => {});
      } else if (cdpPort) {
        await closeCdpBrowser({ root: wsDir, port: cdpPort, portExplicit: true }).catch(() => {});
      }
      if (mockServer) {
        await new Promise((resolve) => mockServer.close(resolve));
      }
      try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    }
  });
});

// ─── Test 25: Real Chrome WebSocket Reconnection ─────────────────────────────
test('25. Phase 2 Real Chrome WebSocket Reconnection: mid-session interrupt, bounded retry, same targetId', async (t) => {
  const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);
  const browserBin = detectHeadlessBrowser();
  if (!browserBin) {
    t.skip('No local Chrome/Chromium/Edge executable found on PATH.');
    return;
  }

  await withChromeTestLock('cdp-phase2-ws-reconnect', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p2-wsrecon-'));
    let mockServer = null;
    let browserHandle = null;
    let cdpPort = null;

    try {
      // Minimal mock ATS page – just needs to be a stable local page
      mockServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>WS Reconnect Test</title></head><body><form id="f"><input id="email" type="email" required /><button type="submit">Apply</button></form></body></html>');
      });
      await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
      const mockPort = mockServer.address().port;
      const pageUrl = `http://127.0.0.1:${mockPort}/apply`;

      // Resolve getFreePort inline (same pattern as other tests)
      cdpPort = await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const p = srv.address().port;
          srv.close((err) => { if (err) reject(err); else resolve(p); });
        });
      });

      const profileDir = path.join(wsDir, 'workspace', '.chrome-profile');
      browserHandle = await launchIsolatedHeadlessChrome({
        browserBin,
        profileDir,
        port: cdpPort,
        closeCdpBrowserImpl: closeCdpBrowser,
        root: wsDir,
      });

      // ── Step 1: Open mock page and capture targetId ──
      const openRes = await runCdpCli(wsDir, [
        'open', pageUrl, '--port', String(cdpPort), '--no-launch', '--json',
      ], { allowLoopbackNav: true });
      assert.equal(openRes.exitCode, 0, `open failed: ${JSON.stringify(openRes.data)}`);
      const formTargetId = openRes.data.target_id;
      assert.ok(formTargetId && typeof formTargetId === 'string', 'Must have a real targetId');

      // ── Step 2: Confirm initial snapshot works on that targetId ──
      const snap1 = await runCdpCli(wsDir, [
        'snapshot', '--target-id', formTargetId, '--port', String(cdpPort), '--json',
      ], { allowLoopbackNav: true });
      assert.equal(snap1.exitCode, 0, `Initial snapshot failed: ${JSON.stringify(snap1.data)}`);
      assert.equal(snap1.data.target_id, formTargetId, 'Initial snapshot must return same targetId');

      // ── Step 3: Force-close the WebSocket by directly using CdpClient ──
      // Connect a raw CdpClient, then call .close() mid-session to simulate WS drop
      const targetsRaw = await (async () => {
        const { default: http2 } = await import('node:http');
        return new Promise((resolve, reject) => {
          const req = http2.get(`http://127.0.0.1:${cdpPort}/json/list`, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
          });
          req.on('error', reject);
        });
      })();
      const liveTarget = targetsRaw.find((t2) => t2.id === formTargetId);
      assert.ok(liveTarget, `Target ${formTargetId} must still be alive before WS interrupt`);

      const rawClient = new CdpClient(liveTarget.webSocketDebuggerUrl, {
        port: cdpPort,
        WebSocketImpl: globalThis.WebSocket,
        defaultTimeoutMs: 8000,
      });
      await rawClient.connect();

      // Verify raw client can send a command
      const titleResult = await rawClient.send('Runtime.evaluate', { expression: 'document.title' });
      assert.ok(titleResult?.result?.value !== undefined, 'Raw CDP command must succeed before WS drop');

      // Now force-close the WS from outside (simulate network interruption)
      rawClient.ws?.close();
      // Give the close event time to propagate
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(rawClient.closed, 'CdpClient.closed must be true after WS.close()');

      // ── Step 4: reconnectCdpTarget must reconnect to the SAME targetId ──
      const reconnected = await reconnectCdpTarget({
        root: wsDir,
        port: cdpPort,
        targetId: formTargetId,
        maxRetries: 3,
        retryDelayMs: 100,
        reconnecting: true,
      });
      assert.ok(reconnected.reconnected === true, 'reconnected flag must be true');
      assert.equal(reconnected.target.id, formTargetId, 'Must reconnect to same targetId, not any other tab');
      assert.ok(reconnected.client, 'Must return a live CdpClient');

      // Verify the reconnected client can still execute commands on the right page
      const titleAfter = await reconnected.client.send('Runtime.evaluate', { expression: 'document.title' });
      assert.ok(
        typeof titleAfter?.result?.value === 'string',
        `Reconnected CDP command must succeed; got: ${JSON.stringify(titleAfter)}`,
      );
      await reconnected.client.close().catch(() => {});

      // ── Step 5: snapshot via CLI on same targetId must still work ──
      const snap2 = await runCdpCli(wsDir, [
        'snapshot', '--target-id', formTargetId, '--port', String(cdpPort), '--json',
      ], { allowLoopbackNav: true });
      assert.equal(snap2.exitCode, 0, `Post-reconnect snapshot failed: ${JSON.stringify(snap2.data)}`);
      assert.equal(snap2.data.target_id, formTargetId, 'Post-reconnect snapshot must return same targetId');

      // ── Step 6: Bounded failure — after Chrome closes, reconnect exhausts retries ──
      // Close browser entirely; then reconnect with maxRetries:1 must fail structurally
      await browserHandle.close().catch(() => {});
      browserHandle = null;

      // Wait for port to close
      await new Promise((r) => setTimeout(r, 400));

      let reconnectErr = null;
      try {
        await reconnectCdpTarget({
          root: wsDir,
          port: cdpPort,
          targetId: formTargetId,
          maxRetries: 1,
          retryDelayMs: 50,
          reconnecting: true,
        });
      } catch (e) {
        reconnectErr = e;
      }
      assert.ok(reconnectErr !== null, 'Must throw when Chrome is gone');
      const errCode = classifyCdpError(reconnectErr);
      const acceptableCodes = ['session_reconnect_failed', 'target_not_found', 'target_closed', 'cdp_connection_failed'];
      assert.ok(
        acceptableCodes.includes(errCode),
        `Error code must be one of ${acceptableCodes.join('|')}; got ${errCode}: ${reconnectErr.message}`,
      );
    } finally {
      if (browserHandle && typeof browserHandle.close === 'function') {
        await browserHandle.close().catch(() => {});
      }
      if (mockServer) {
        await new Promise((resolve) => mockServer.close(resolve)).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 300));
      try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    }
  });
});

test('Marketing & Social CDP Support: image accept validation (.png/.jpg/.jpeg/.webp) and textarea/contenteditable non-combobox fill', async () => {
  // 1. Image MIME/extension acceptance on X/LinkedIn file inputs
  assert.equal(isFileAcceptedByAcceptAttr('image/jpeg,image/png,image/webp', 'x-banner.png'), true);
  assert.equal(isFileAcceptedByAcceptAttr('image/jpeg,image/png,image/webp', 'x-avatar.jpg'), true);
  assert.equal(isFileAcceptedByAcceptAttr('image/jpeg,image/png,image/webp', 'cover.jpeg'), true);
  assert.equal(isFileAcceptedByAcceptAttr('image/jpeg,image/png,image/webp', 'hero.webp'), true);
  assert.equal(isFileAcceptedByAcceptAttr('image/*', 'x-banner.png'), true);
  assert.equal(isFileAcceptedByAcceptAttr('image/*', 'x-avatar.webp'), true);
  assert.equal(isFileAcceptedByAcceptAttr('image/jpeg,image/png,image/webp', 'resume.pdf'), false);
  assert.equal(isFileAcceptedByAcceptAttr('image/jpeg,image/png,image/webp', 'notes.txt'), false);
  assert.equal(isFileAcceptedByAcceptAttr('.pdf,.docx', 'resume.pdf'), true);

  // 2. <textarea> and [contenteditable="true"] with aria-autocomplete must NOT fail as strict dropdown comboboxes
  for (const scenario of [
    {
      selector: 'textarea[name="description"]',
      tag: 'textarea',
      type: 'textarea',
      is_contenteditable: false,
      value: 'Building Veycraft: local-first CLI + MCP.',
    },
    {
      selector: 'div[contenteditable="true"][role="textbox"]',
      tag: 'div',
      type: 'contenteditable',
      is_contenteditable: true,
      value: 'Tweet 1 without external links.',
    },
  ]) {
    let insertedText = '';
    const mockClient = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          if (expr.includes('__cdpInspectFill')) {
            return {
              result: {
                value: {
                  ok: true,
                  __cdpInspectFill: true,
                  selector: scenario.selector,
                  tag: scenario.tag,
                  type: scenario.type,
                  role: 'combobox',
                  in_form: true,
                  is_combobox: true, // Even if reported true, textarea/contenteditable must bypass strict dropdown
                  is_contenteditable: scenario.is_contenteditable,
                  checked: false,
                  resolved_via_label: false,
                  has_coords: true,
                  x: 120,
                  y: 80,
                },
              },
            };
          }
          // Read-back probe after Input.insertText
          return { result: { value: { found: true, value: insertedText } } };
        }
        if (method === 'Input.insertText') {
          insertedText = String(params?.text || '');
          return {};
        }
        return {};
      },
    };

    const res = await fillCdpSelector(mockClient, scenario.selector, scenario.value, { timeoutMs: 2000 });
    assert.equal(res.ok, true, `Expected ${scenario.selector} to fill cleanly, got: ${JSON.stringify(res)}`);
    assert.equal(res.method, 'cdp_insert_text');
    assert.equal(res.read_back_value, scenario.value);
  }
});
