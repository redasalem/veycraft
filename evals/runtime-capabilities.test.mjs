import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
  normalizeHostCapabilities,
  detectMachineCapabilities,
  evaluateBrowserSessionState,
  loadRuntimeConfig,
  evaluateUniversalRuntime,
  validateCapabilityContract,
  validateUserGuidanceContract,
  probeLocalCdpSession,
  runRuntimeCli,
  writeVisibilityReceipt,
  readAndVerifyVisibilityReceipt,
  IMMUTABLE_SECURITY_INVARIANTS,
} = await import(pathToFileURL(path.join(BIN_DIR, 'runtime-capabilities.mjs')).href);
const { runCdpCli, surfaceCdpWindow } = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);
const { createMcpDispatcher, TOOL_DEFINITIONS } = await import(pathToFileURL(path.join(BIN_DIR, 'mcp-server.mjs')).href);

const FAKE_CHROME_WIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const FAKE_CHROME_MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FAKE_CHROME_LINUX = '/usr/bin/google-chrome';

const fakeProfile = (root) => ({
  canonical_dir: path.join(root, 'workspace', '.chrome-profile'),
  status: 'canonical_ready',
});

test('schemas/runtime-capabilities.schema.json is valid JSON Draft 2020-12', () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'runtime-capabilities.schema.json'), 'utf8');
  const schema = JSON.parse(raw);
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.ok(schema.required.includes('host_capabilities'));
  assert.ok(schema.required.includes('machine_capabilities'));
  assert.ok(schema.required.includes('browser_session'));
  assert.ok(schema.required.includes('security_invariants'));
});

test('Layer 1: Host capabilities default strictly to unknown when omitted (never guessed)', () => {
  const host = normalizeHostCapabilities(null);
  assert.equal(host.source, 'unspecified_default_unknown');
  assert.equal(host.terminal, 'unknown');
  assert.equal(host.browser_control, 'unknown');
  assert.equal(host.local_cdp, 'unknown');
  assert.equal(host.remote_browser, 'unknown');
  assert.equal(host.screenshots, 'unknown');
  assert.equal(host.file_upload, 'unknown');

  const partial = normalizeHostCapabilities({ host_name: 'CustomIDE', terminal: true, browser_control: false });
  assert.equal(partial.source, 'explicit_host_input');
  assert.equal(partial.terminal, 'supported');
  assert.equal(partial.browser_control, 'unsupported');
  assert.equal(partial.remote_browser, 'unknown');
});

test('Layer 3: Window visibility honesty — cdpConnected and boundsApplied alone NEVER claim visible_confirmed', () => {
  const cdpOnly = evaluateBrowserSessionState({
    cdpConnected: true,
    port: 9223,
    boundsApplied: true,
    osVisibilityEvidence: 'unknown',
    userConfirmedVisible: null,
    isBackgroundShell: false,
    desktopSessionVisible: 'not_verified',
  });
  assert.equal(cdpOnly.cdp_connected, true);
  assert.equal(cdpOnly.bounds_applied, true);
  assert.equal(cdpOnly.window_visibility, 'unknown');

  const bgHidden = evaluateBrowserSessionState({
    cdpConnected: true,
    port: 9223,
    boundsApplied: true,
    osVisibilityEvidence: 'unknown',
    userConfirmedVisible: null,
    isBackgroundShell: true,
    desktopSessionVisible: 'not_verified',
  });
  assert.equal(bgHidden.window_visibility, 'hidden_background');

  const userConfirmed = evaluateBrowserSessionState({
    cdpConnected: true,
    port: 9223,
    osVisibilityEvidence: 'unknown',
    userConfirmedVisible: true,
    isBackgroundShell: true,
  });
  assert.equal(userConfirmed.window_visibility, 'visible_confirmed');

  const osUnconfirmed = evaluateBrowserSessionState({
    cdpConnected: true,
    port: 9223,
    osVisibilityEvidence: 'confirmed',
    osWindowDetected: true,
    windowForeground: true,
    userConfirmedVisible: null,
    isBackgroundShell: false,
    desktopSessionVisible: 'supported',
  });
  assert.equal(osUnconfirmed.os_window_detected, true);
  assert.equal(osUnconfirmed.window_foreground, true);
  assert.equal(osUnconfirmed.user_confirmed_visible, null);
  assert.equal(osUnconfirmed.window_visibility, 'os_window_unconfirmed');
});

test('Validator rejects forged visible_confirmed without evidence', () => {
  const res = evaluateUniversalRuntime({
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported' },
  });
  assert.equal(validateCapabilityContract(res).ok, true);
  const forged = structuredClone(res);
  forged.browser_session.window_visibility = 'visible_confirmed';
  forged.browser_session.cdp_connected = false;
  const check = validateCapabilityContract(forged);
  assert.equal(check.ok, false);
  assert.ok(check.errors.some(e => e.includes('Visibility honesty violation')));
});

test('Case A (Windows IDE Background Shell): guides user to open regular PowerShell with exact command in Arabic & English', () => {
  const resAr = evaluateUniversalRuntime({
    root: path.join(os.tmpdir(), 'veycraft-demo-win'),
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported', browser_control: 'unsupported' },
    installMode: 'local_repo',
    lang: 'ar',
  });

  assert.equal(validateCapabilityContract(resAr).ok, true);
  assert.equal(validateUserGuidanceContract(resAr.guidance).ok, true);
  assert.equal(resAr.resolution.case_id, 'A_LOCAL_CLI_HIDDEN_WINDOW');
  assert.equal(resAr.resolution.selected_mode, 'local_visible');
  assert.equal(resAr.guidance.user_action_required, true);
  assert.equal(resAr.guidance.can_safely_continue, false);
  assert.ok(resAr.guidance.command.shell.includes('PowerShell'));
  assert.ok(resAr.guidance.command.run.includes('--port 9223'));
  assert.equal(resAr.guidance.command.keep_terminal_open, false);
  assert.ok(resAr.guidance.how_to_find_and_verify_window.some(t => t.includes('Alt+Tab')));
});

test('Case B (Local Visible Confirmed): proceeds without redundant manual setup steps', () => {
  const res = evaluateUniversalRuntime({
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => FAKE_CHROME_MAC,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', browser_control: 'supported', local_cdp: 'supported', window_focus: 'supported' },
    browserSessionInput: {
      cdpConnected: true,
      port: 9223,
      userConfirmedVisible: true,
      activeTarget: { target_id: 'T1', title: 'Example Domain', url: 'https://example.com/' },
    },
    lang: 'en',
  });

  assert.equal(validateCapabilityContract(res).ok, true);
  assert.equal(res.resolution.case_id, 'B_LOCAL_VISIBLE_READY');
  assert.equal(res.browser_session.window_visibility, 'visible_confirmed');
  assert.equal(res.guidance.user_action_required, false);
  assert.equal(res.guidance.can_safely_continue, true);
  assert.equal(res.guidance.command, null);
  assert.ok(res.guidance.how_to_find_and_verify_window.some(t => t.includes('Cmd+Tab')));
});

test('Case C (Remote/Cloud Browser): never tells user to look for a local Chrome window & flags missing screenshots/upload', () => {
  const res = evaluateUniversalRuntime({
    platform: 'linux',
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: {
      host_name: 'CloudAgent',
      terminal: 'unsupported',
      browser_control: 'supported',
      local_cdp: 'unsupported',
      remote_browser: 'supported',
      screenshots: 'unsupported',
      file_upload: 'unsupported',
    },
    browserSessionInput: { isRemoteBrowser: true },
    lang: 'en',
  });

  assert.equal(validateCapabilityContract(res).ok, true);
  assert.equal(res.resolution.case_id, 'C_REMOTE_CLOUD_BROWSER');
  assert.equal(res.resolution.selected_mode, 'remote_browser');
  assert.equal(res.browser_session.window_visibility, 'remote_cloud');
  assert.equal(res.guidance.command, null);
  assert.ok(res.guidance.next_action.includes('Screenshots are unavailable'));
  assert.ok(res.guidance.next_action.includes('file upload is unsupported'));
  assert.ok(res.guidance.what_not_to_do.some(t => t.includes('local taskbar')));
});

test('Case D (CLI Only, No Browser Tool, No Local Browser Binary): downgrades safely to manual_guided', () => {
  const res = evaluateUniversalRuntime({
    platform: 'linux',
    env: { SHELL: '/bin/bash' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', browser_control: 'unsupported', local_cdp: 'unsupported', remote_browser: 'unsupported' },
    lang: 'ar',
  });

  assert.equal(validateCapabilityContract(res).ok, true);
  assert.equal(res.resolution.case_id, 'D_CLI_ONLY_NO_BROWSER_TOOL');
  assert.equal(res.resolution.selected_mode, 'manual_guided');
  assert.equal(res.resolution.downgraded_from_preference, true);
  assert.equal(res.guidance.command, null);
  assert.ok(res.guidance.next_action.includes('لا يوجد متصفح'));
});

test('Case E (No Terminal & No Browser): honest manual guidance with zero false automation claims', () => {
  const res = evaluateUniversalRuntime({
    platform: 'linux',
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: {
      host_name: 'WebChat',
      terminal: 'unsupported',
      browser_control: 'unsupported',
      local_cdp: 'unsupported',
      remote_browser: 'unsupported',
    },
    lang: 'ar',
  });

  assert.equal(validateCapabilityContract(res).ok, true);
  assert.equal(res.resolution.case_id, 'E_NO_TERMINAL_NO_BROWSER_MANUAL');
  assert.equal(res.resolution.selected_mode, 'manual_guided');
  assert.equal(res.guidance.command, null);
  assert.equal(res.guidance.user_action_required, true);
  assert.ok(res.guidance.next_action.includes('لا تدعم تشغيل Terminal أو التحكم في متصفح'));
});

test('Case F (Unknown Host Capabilities): refuses to assume browser or terminal control', () => {
  const res = evaluateUniversalRuntime({
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: null,
    lang: 'en',
  });

  assert.equal(validateCapabilityContract(res).ok, true);
  assert.equal(res.resolution.case_id, 'F_UNKNOWN_HOST_CAPABILITIES');
  assert.equal(res.resolution.selected_mode, 'manual_guided');
  assert.equal(res.guidance.can_safely_continue, false);
  assert.ok(res.guidance.next_action.includes('unknown'));
});

test('Independent config/runtime.json precedence & security immutability (never invents capabilities)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-rt-cfg-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'config', 'runtime.json'),
      JSON.stringify({
        browser: { mode: 'remote', cdp_port: 9225, fallback_policy: 'fail_closed' },
        guidance: { language: 'ar', detail_level: 'beginner' },
        // Attempted security downgrade must be completely ignored
        approval_mode: 'autopilot',
      }),
      'utf8',
    );

    const cfg = loadRuntimeConfig(tmpDir);
    assert.equal(cfg.browser.mode, 'remote');
    assert.equal(cfg.browser.cdp_port, 9225);
    assert.equal(cfg.guidance.language, 'ar');

    // Host does NOT support remote_browser -> runtime reality overrides config!
    const res = evaluateUniversalRuntime({
      root: tmpDir,
      platform: 'linux',
      env: { DISPLAY: ':0' },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      detectBrowserImpl: () => FAKE_CHROME_LINUX,
      inspectProfileImpl: fakeProfile,
      hostCapabilities: { terminal: 'supported', remote_browser: 'unsupported' },
    });

    assert.equal(res.resolution.selected_mode, 'manual_handoff');
    assert.equal(res.resolution.downgraded_from_preference, true);
    assert.deepEqual(res.security_invariants, IMMUTABLE_SECURITY_INVARIANTS);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Linux headless (no DISPLAY / WAYLAND_DISPLAY) marks desktop_session_visible as unsupported', () => {
  const m = detectMachineCapabilities({
    platform: 'linux',
    env: { SHELL: '/bin/bash' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => FAKE_CHROME_LINUX,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(m.desktop_session_visible, 'unsupported');
  assert.equal(m.shell_kind, 'bash');
});

test('Stage form_review refuses blind submission when visibility is unconfirmed and surfaces active_failure', () => {
  const res = evaluateUniversalRuntime({
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported' },
    browserSessionInput: { cdpConnected: true, port: 9223, userConfirmedVisible: null },
    stage: 'form_review',
    failureReason: 'Port 9223 connection reset',
    jobContext: { title: 'AI Loop Engineer', company: 'SearchApi' },
    lang: 'en',
  });

  assert.equal(validateUserGuidanceContract(res.guidance).ok, true);
  assert.equal(res.guidance.stage, 'form_review');
  assert.equal(res.guidance.can_safely_continue, false);
  assert.ok(res.guidance.next_action.includes('Do not submit blindly'));
  assert.ok(res.guidance.troubleshooting.active_failure.includes('Port 9223 connection reset'));
});

test('Generated commands adapt to installation mode (local_repo, global_cli, npx) with zero hardcoded developer paths', () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-portable-demo');
  const common = {
    root: demoRoot,
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_MAC,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported' },
    lang: 'en',
  };

  const localRes = evaluateUniversalRuntime({ ...common, installMode: 'local_repo' });
  const globalRes = evaluateUniversalRuntime({ ...common, installMode: 'global_cli' });
  const npxRes = evaluateUniversalRuntime({ ...common, installMode: 'npx' });

  assert.ok(localRes.guidance.command.run.startsWith('node ./bin/cli.mjs cdp login'));
  assert.ok(globalRes.guidance.command.run.startsWith('veycraft cdp login'));
  assert.ok(npxRes.guidance.command.run.startsWith('npx -y veycraft cdp login'));
  assert.equal(localRes.guidance.command.cwd, path.resolve(demoRoot));
  assert.equal(localRes.guidance.command.run.includes('job-hunter-os'), false);
  assert.equal(globalRes.guidance.troubleshooting.port_busy.includes('veycraft cdp status'), true);
});

// ---------------- Phase 2 Tests: Honest Browser Visibility + Unified Runtime CLI ----------------

test('Phase 2: Windows Interactive PowerShell vs Windows Background Shell guidance', async () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-p2-win');
  const hostJson = JSON.stringify({
    terminal: 'supported',
    local_cdp: 'supported',
    browser_control: 'supported',
    window_focus: 'supported',
  });

  // 1. Windows Interactive PowerShell (no active CDP yet)
  const interactive = await runRuntimeCli(demoRoot, ['--json', '--lang', 'ar', '--host-json', hostJson, '--install-mode', 'local_repo', '--no-probe'], {
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(interactive.exitCode, 0);
  assert.equal(interactive.data.machine_capabilities.shell_kind, 'powershell');
  assert.equal(interactive.data.machine_capabilities.is_interactive_tty, true);
  assert.equal(interactive.data.machine_capabilities.is_background_shell, false);
  assert.equal(interactive.data.machine_capabilities.desktop_session_visible, 'supported');
  assert.equal(interactive.data.resolution.case_id, 'B_LOCAL_VISIBLE_READY');

  // 2. Windows Background Shell -> explicit step-by-step regular PowerShell instructions
  const bg = await runRuntimeCli(demoRoot, ['--json', '--lang', 'ar', '--host-json', hostJson, '--install-mode', 'local_repo', '--no-probe'], {
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(bg.exitCode, 0);
  assert.equal(bg.data.machine_capabilities.is_background_shell, true);
  assert.equal(bg.data.resolution.case_id, 'A_LOCAL_CLI_HIDDEN_WINDOW');
  assert.equal(bg.data.guidance.user_action_required, true);
  assert.ok(bg.data.guidance.command.shell.includes('PowerShell'));
  assert.ok(bg.data.guidance.command.run.startsWith('node ./bin/cli.mjs cdp login'));
  assert.ok(bg.data.guidance.how_to_find_and_verify_window.some(t => t.includes('Alt+Tab')));
});

test('Phase 2: runRuntimeCli covers connected visible, connected unconfirmed, headless, remote, unknown host, port busy & connection failure', async () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-p2-matrix');
  const connectedHttp = async (_port, p) => {
    if (p === '/json/version') {
      return { status: 200, body: JSON.stringify({ Browser: 'Chrome/134.0', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/1' }) };
    }
    return { status: 200, body: JSON.stringify([{ id: 'T-99', type: 'page', title: 'Example Domain', url: 'https://example.com/' }]) };
  };

  // Connected + valid session-bound receipt -> visible_confirmed
  const tmpProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p2-vis-'));
  try {
    const confirmRes = await runRuntimeCli(demoRoot, ['confirm-visible', '--port', '9223', '--json'], {
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      profileDir: tmpProfileDir,
      httpRequestImpl: connectedHttp,
      interactivePromptImpl: async () => 'YES',
    });
    assert.equal(confirmRes.exitCode, 0);
    assert.equal(confirmRes.data.confirmed, true);

    const visible = await runRuntimeCli(demoRoot, ['--json', '--port', '9223', '--host-json', '{"terminal":"supported","local_cdp":"supported"}'], {
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      profileDir: tmpProfileDir,
      httpRequestImpl: connectedHttp,
      detectBrowserImpl: () => FAKE_CHROME_WIN,
      inspectProfileImpl: fakeProfile,
    });
    assert.equal(visible.data.browser_session.cdp_connected, true);
    assert.equal(visible.data.browser_session.user_confirmed_visible, true);
    assert.equal(visible.data.browser_session.visibility_receipt_status, 'valid');
    assert.equal(visible.data.browser_session.window_visibility, 'visible_confirmed');
    assert.equal(visible.data.resolution.case_id, 'B_LOCAL_VISIBLE_READY');
    assert.equal(visible.data.guidance.can_enter_user_review, true);
    assert.equal(visible.data.guidance.can_submit, false);
  } finally {
    fs.rmSync(tmpProfileDir, { recursive: true, force: true });
  }

  // Connected + NOT user-confirmed -> NEVER visible_confirmed
  const unconfirmed = await runRuntimeCli(demoRoot, ['--json', '--port', '9223', '--host-json', '{"terminal":"supported","local_cdp":"supported"}'], {
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    httpRequestImpl: connectedHttp,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(unconfirmed.data.browser_session.cdp_connected, true);
  assert.equal(unconfirmed.data.browser_session.user_confirmed_visible, null);
  assert.notEqual(unconfirmed.data.browser_session.window_visibility, 'visible_confirmed');
  assert.equal(unconfirmed.data.browser_session.window_visibility, 'unknown');

  // Headless preference
  const headless = await runRuntimeCli(demoRoot, ['--json', '--no-probe', '--host-json', '{"terminal":"supported","local_cdp":"supported"}'], {
    platform: 'linux',
    env: { SHELL: '/bin/bash' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => FAKE_CHROME_LINUX,
    inspectProfileImpl: fakeProfile,
    runtimeConfigOverrides: { browser: { visibility: 'headless' } },
  });
  assert.equal(headless.data.resolution.selected_mode, 'local_headless');
  assert.equal(headless.data.machine_capabilities.desktop_session_visible, 'unsupported');

  // Remote / Cloud browser
  const remote = await runRuntimeCli(demoRoot, ['--json', '--remote', '--host-json', '{"remote_browser":"supported","local_cdp":"unsupported"}'], {
    platform: 'linux',
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(remote.data.browser_session.remote_cloud, true);
  assert.equal(remote.data.browser_session.window_visibility, 'remote_cloud');
  assert.equal(remote.data.resolution.selected_mode, 'remote_browser');

  // Unknown host capabilities (omitted --host-json)
  const unknownHost = await runRuntimeCli(demoRoot, ['--json', '--no-probe'], {
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(unknownHost.data.host_capabilities.source, 'unspecified_default_unknown');
  assert.equal(unknownHost.data.host_capabilities.terminal, 'unknown');
  assert.equal(unknownHost.data.resolution.case_id, 'F_UNKNOWN_HOST_CAPABILITIES');

  // Port busy with non-CDP HTTP server
  const portBusy = await runRuntimeCli(demoRoot, ['--json', '--port', '9223', '--host-json', '{"terminal":"supported","local_cdp":"supported"}'], {
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    httpRequestImpl: async () => ({ status: 200, body: '<html>Not Chrome CDP</html>' }),
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
  });
  assert.equal(portBusy.data.probe.status, 'port_busy_non_cdp');
  assert.equal(portBusy.data.browser_session.cdp_connected, false);
  assert.ok(portBusy.data.guidance.troubleshooting.active_failure.includes('non-CDP'));

  // Connection timeout / failure
  const connFail = await probeLocalCdpSession({
    port: 9223,
    httpRequestImpl: async () => {
      throw Object.assign(new Error('CDP probe timed out after 1500ms'), { code: 'ETIMEDOUT' });
    },
  });
  assert.equal(connFail.status, 'connection_failed');
  assert.equal(connFail.cdp_connected, false);
  assert.ok(connFail.failure_reason.includes('timed out'));

  // Clean not_running (ECONNREFUSED)
  const notRunning = await probeLocalCdpSession({
    port: 9223,
    httpRequestImpl: async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9223'), { code: 'ECONNREFUSED' });
    },
  });
  assert.equal(notRunning.status, 'not_running');
  assert.equal(notRunning.cdp_connected, false);
  assert.equal(notRunning.failure_reason, null);
});

test('Phase 2: surfaceCdpWindow and cdp open/status report honest visibility evidence (never hardcoded window_surfaced: true)', async () => {
  // 1. surfaceCdpWindow when Browser.getWindowForTarget fails -> os_window_detected: false, bounds_applied: false
  const restrictedClient = {
    async send(method) {
      if (method === 'Browser.getWindowForTarget') throw new Error('Browser domain restricted');
      if (method === 'Page.bringToFront') return {};
      return {};
    },
  };
  const surf = await surfaceCdpWindow(restrictedClient, 'T-1');
  assert.equal(surf.window_id, null);
  assert.equal(surf.os_window_detected, false);
  assert.equal(surf.bounds_applied, false);
  assert.equal(surf.bring_to_front_ok, true);

  // 2. cdp status --json (disconnected) preserves backwards-compatible keys + adds visibility & runtime_guidance
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-cdp-status-p2-'));
  try {
    const statusRes = await runCdpCli(tmpWs, ['status', '--port', '9223', '--json'], {
      nodeVersion: '22.12.0',
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinStream: { isTTY: false },
      stdoutStream: { isTTY: false },
      detectBrowserImpl: () => FAKE_CHROME_WIN,
      httpRequestImpl: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9223'), { code: 'ECONNREFUSED' });
      },
    });
    assert.equal(statusRes.exitCode, 0);
    assert.equal(statusRes.data.ok, true);
    assert.equal(statusRes.data.connected, false);
    assert.equal(statusRes.data.running, false);
    assert.equal(statusRes.data.cdp_connected, false);
    assert.equal(statusRes.data.os_window_detected, null);
    assert.equal(statusRes.data.user_confirmed_visible, null);
    assert.equal(statusRes.data.remote_cloud, false);
    assert.equal(statusRes.data.window_visibility, 'unknown');
    assert.equal(validateUserGuidanceContract(statusRes.data.runtime_guidance).ok, true);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Phase 2: Real CLI subprocess `veycraft runtime --json` and `veycraft doctor --json` work end-to-end', () => {
  const rtRun = spawnSync(process.execPath, [CLI_PATH, 'runtime', '--no-probe', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(rtRun.status, 0, rtRun.stderr);
  const rtJson = JSON.parse(rtRun.stdout);
  assert.equal(rtJson.ok, true);
  assert.equal(rtJson.host_capabilities.source, 'unspecified_default_unknown');
  assert.equal(rtJson.host_capabilities.terminal, 'unknown');
  assert.equal(validateCapabilityContract(rtJson).ok, true);
  assert.equal(validateUserGuidanceContract(rtJson.guidance).ok, true);

  const docRun = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  const docJson = JSON.parse(docRun.stdout);
  assert.equal(typeof docJson.ok, 'boolean');
  assert.ok(docJson.runtime_capabilities, 'doctor --json must additively include runtime_capabilities');
  assert.equal(validateCapabilityContract(docJson.runtime_capabilities).ok, true);
});

// ---------------- Phase 2.5 Tests: Runtime Trust Hardening ----------------

test('Phase 2.5: Spoofing attempts via --user-confirmed-visible or --host-json are blocked/ignored', async () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-p25-spoof');
  const connectedHttp = async (_port, p) => {
    if (p === '/json/version') {
      return { status: 200, body: JSON.stringify({ Browser: 'Chrome/134.0', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/sess-1' }) };
    }
    return { status: 200, body: JSON.stringify([{ id: 'T-1', type: 'page', title: 'Example', url: 'https://example.com/' }]) };
  };

  // 1. --user-confirmed-visible from Background Shell MUST be rejected
  const flagBlocked = await runRuntimeCli(demoRoot, ['--user-confirmed-visible', '--port', '9223', '--json'], {
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    httpRequestImpl: connectedHttp,
  });
  assert.equal(flagBlocked.exitCode, 1);
  assert.equal(flagBlocked.data.ok, false);
  assert.equal(flagBlocked.data.blocked_by, 'spoofable_flag_removed');

  // 2. Spoofing visibility fields via --host-json MUST be ignored & tagged declared_unverified
  const spoofHost = await runRuntimeCli(
    demoRoot,
    [
      '--port', '9223',
      '--json',
      '--host-json',
      JSON.stringify({
        terminal: 'supported',
        local_cdp: 'supported',
        browser_control: 'supported',
        window_focus: 'supported',
        user_confirmed_visible: true,
        window_visibility: 'visible_confirmed',
      }),
    ],
    {
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinIsTTY: false,
      stdoutIsTTY: false,
      httpRequestImpl: connectedHttp,
      detectBrowserImpl: () => FAKE_CHROME_WIN,
      inspectProfileImpl: fakeProfile,
    },
  );
  assert.equal(spoofHost.exitCode, 0);
  assert.equal(spoofHost.data.host_capabilities.verification_status, 'declared_unverified');
  assert.equal(spoofHost.data.browser_session.user_confirmed_visible, null);
  assert.equal(spoofHost.data.browser_session.window_visibility, 'hidden_background');
  assert.equal(spoofHost.data.guidance.can_enter_user_review, false);
  assert.equal(spoofHost.data.guidance.can_submit, false);
});

test('Phase 2.5: confirm-visible enforces Interactive TTY, TTL expiry, and target_id / browser_session_id binding', async () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-p25-receipt');
  const tmpProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p25-prof-'));
  let activeSessionUuid = 'uuid-session-A';
  let activeTargetId = 'TARGET-A';
  const liveHttp = async (_port, p) => {
    if (p === '/json/version') {
      return { status: 200, body: JSON.stringify({ Browser: 'Chrome/134.0', webSocketDebuggerUrl: `ws://127.0.0.1:9223/devtools/browser/${activeSessionUuid}` }) };
    }
    return { status: 200, body: JSON.stringify([{ id: activeTargetId, type: 'page', title: 'ATS Form', url: 'https://jobs.example/apply' }]) };
  };

  try {
    // 1. confirm-visible without TTY -> BLOCKED
    const noTty = await runRuntimeCli(demoRoot, ['confirm-visible', '--port', '9223', '--json'], {
      platform: 'win32',
      stdinIsTTY: false,
      stdoutIsTTY: false,
      profileDir: tmpProfileDir,
      httpRequestImpl: liveHttp,
    });
    assert.equal(noTty.exitCode, 1);
    assert.equal(noTty.data.blocked_by, 'non_interactive_terminal');

    // 2. Valid interactive TTY confirmation at t=1000
    const t0 = 1_700_000_000_000;
    let promptSeen = '';
    const okConfirm = await runRuntimeCli(demoRoot, ['confirm-visible', '--port', '9223', '--ttl-ms', '60000', '--json'], {
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      profileDir: tmpProfileDir,
      httpRequestImpl: liveHttp,
      nowMs: t0,
      interactivePromptImpl: async (prompt) => {
        promptSeen = prompt;
        return 'YES';
      },
    });
    assert.equal(okConfirm.exitCode, 0);
    assert.equal(okConfirm.data.confirmed, true);
    assert.ok(promptSeen.includes('ATS Form'));
    assert.ok(promptSeen.includes('TARGET-A'));
    assert.equal(okConfirm.data.receipt.receipt_type, 'visibility_confirmation');
    assert.equal(okConfirm.data.receipt.confirmed_via, 'interactive_tty');

    // 3. Valid at t0 + 30s with matching session & target -> visible_confirmed
    const validNow = await runRuntimeCli(demoRoot, ['--port', '9223', '--json', '--host-json', '{"terminal":"supported","local_cdp":"supported"}'], {
      platform: 'win32',
      stdinIsTTY: true,
      stdoutIsTTY: true,
      profileDir: tmpProfileDir,
      httpRequestImpl: liveHttp,
      detectBrowserImpl: () => FAKE_CHROME_WIN,
      inspectProfileImpl: fakeProfile,
      nowMs: t0 + 30_000,
    });
    assert.equal(validNow.data.browser_session.user_confirmed_visible, true);
    assert.equal(validNow.data.browser_session.visibility_receipt_status, 'valid');
    assert.equal(validNow.data.browser_session.window_visibility, 'visible_confirmed');
    assert.equal(validNow.data.guidance.can_enter_user_review, true);
    assert.equal(validNow.data.guidance.can_submit, false);

    // 4. Expired at t0 + 120s -> invalidated!
    const expired = await runRuntimeCli(demoRoot, ['--port', '9223', '--json', '--host-json', '{"terminal":"supported","local_cdp":"supported"}'], {
      platform: 'win32',
      stdinIsTTY: true,
      stdoutIsTTY: true,
      profileDir: tmpProfileDir,
      httpRequestImpl: liveHttp,
      detectBrowserImpl: () => FAKE_CHROME_WIN,
      inspectProfileImpl: fakeProfile,
      nowMs: t0 + 120_000,
    });
    assert.equal(expired.data.browser_session.user_confirmed_visible, null);
    assert.equal(expired.data.browser_session.visibility_receipt_status, 'expired');
    assert.notEqual(expired.data.browser_session.window_visibility, 'visible_confirmed');
    assert.equal(expired.data.guidance.can_enter_user_review, false);

    // 5. Target changed -> target_mismatch!
    activeTargetId = 'TARGET-B';
    const targetChanged = readAndVerifyVisibilityReceipt(tmpProfileDir, {
      port: 9223,
      browserSessionId: 'cdp-browser:uuid-session-A',
      targetId: 'TARGET-B',
      nowMs: t0 + 10_000,
    });
    assert.equal(targetChanged.valid, false);
    assert.equal(targetChanged.status, 'target_mismatch');

    // 6. Browser session restarted (new UUID) -> session_mismatch!
    activeSessionUuid = 'uuid-session-B';
    const sessionChanged = readAndVerifyVisibilityReceipt(tmpProfileDir, {
      port: 9223,
      browserSessionId: 'cdp-browser:uuid-session-B',
      targetId: 'TARGET-A',
      nowMs: t0 + 10_000,
    });
    assert.equal(sessionChanged.valid, false);
    assert.equal(sessionChanged.status, 'session_mismatch');
  } finally {
    fs.rmSync(tmpProfileDir, { recursive: true, force: true });
  }
});

test('Phase 2.5: os_window_unconfirmed blocks user review even when host declares window_focus; Remote declared vs active session separated', () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-p25-res');

  // 1. Chrome connected + OS window detected + NO user confirmation -> MUST NOT be B_LOCAL_VISIBLE_READY or can_enter_user_review: true
  const osUnconf = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported', browser_control: 'supported', window_focus: 'supported' },
    browserSessionInput: {
      cdpConnected: true,
      port: 9223,
      osVisibilityEvidence: 'confirmed',
      osWindowDetected: true,
      windowForeground: true,
      windowId: 77,
      boundsApplied: true,
      userConfirmedVisible: null,
    },
    lang: 'ar',
  });
  assert.equal(validateCapabilityContract(osUnconf).ok, true);
  assert.equal(validateUserGuidanceContract(osUnconf.guidance).ok, true);
  assert.equal(osUnconf.browser_session.window_visibility, 'os_window_unconfirmed');
  assert.equal(osUnconf.resolution.case_id, 'A_LOCAL_CLI_HIDDEN_WINDOW');
  assert.equal(osUnconf.guidance.environment_status, 'cdp_connected_os_window_unconfirmed');
  assert.equal(osUnconf.guidance.user_action_required, true);
  assert.equal(osUnconf.guidance.can_continue_automation, true);
  assert.equal(osUnconf.guidance.can_enter_user_review, false);
  assert.equal(osUnconf.guidance.can_submit, false);
  assert.equal(osUnconf.guidance.can_safely_continue, false);
  assert.ok(osUnconf.guidance.command.run.includes('runtime confirm-visible'));

  // 2. Declared Remote Browser WITHOUT real active remote session -> remote_cloud: false, can_enter_user_review: false
  const remoteDeclaredOnly = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'linux',
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'unsupported', remote_browser: 'supported', local_cdp: 'unsupported' },
    browserSessionInput: { cdpConnected: false, isRemoteBrowser: false },
    lang: 'en',
  });
  assert.equal(remoteDeclaredOnly.host_capabilities.verification_status, 'declared_unverified');
  assert.equal(remoteDeclaredOnly.browser_session.remote_cloud, false);
  assert.equal(remoteDeclaredOnly.browser_session.window_visibility, 'unknown');
  assert.equal(remoteDeclaredOnly.guidance.environment_status, 'remote_browser_declared_no_active_session');
  assert.equal(remoteDeclaredOnly.guidance.can_enter_user_review, false);
  assert.equal(remoteDeclaredOnly.guidance.can_submit, false);

  // 3. Real active Remote Browser session -> remote_cloud: true, window_visibility: remote_cloud, can_enter_user_review: true, can_submit: false
  const remoteActive = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'linux',
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'unsupported', remote_browser: 'supported', local_cdp: 'unsupported', screenshots: 'supported' },
    browserSessionInput: { cdpConnected: false, isRemoteBrowser: true },
    lang: 'en',
  });
  assert.equal(remoteActive.browser_session.remote_cloud, true);
  assert.equal(remoteActive.browser_session.window_visibility, 'remote_cloud');
  assert.equal(remoteActive.guidance.environment_status, 'remote_cloud_browser_active');
  assert.equal(remoteActive.guidance.can_enter_user_review, true);
  assert.equal(remoteActive.guidance.can_submit, false);
});

test('Phase 2.5: Background Shell with OS window detected sets cdp_surface_api_ok=true but window_surfaced=false & window_foreground=false', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p25-bg-cdp-'));
  try {
    class MockWs {
      static OPEN = 1;
      constructor() {
        this.readyState = 1;
        this._listeners = new Map();
        setTimeout(() => this._emit('open', {}), 0);
      }
      addEventListener(ev, fn) {
        if (!this._listeners.has(ev)) this._listeners.set(ev, []);
        this._listeners.get(ev).push(fn);
      }
      removeEventListener(ev, fn) {
        const list = this._listeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      }
      _emit(ev, data) { for (const fn of [...(this._listeners.get(ev) || [])]) fn(data); }
      send(raw) {
        const req = JSON.parse(raw);
        if (req.method === 'Browser.getWindowForTarget') {
          setTimeout(() => this._emit('message', { data: JSON.stringify({ id: req.id, result: { windowId: 88, bounds: { windowState: 'normal' } } }) }), 0);
          return;
        }
        if (req.method === 'Page.navigate') {
          setTimeout(() => this._emit('message', { data: JSON.stringify({ id: req.id, result: { frameId: 'F1' } }) }), 0);
          setTimeout(() => this._emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }) }), 5);
          return;
        }
        if (req.method === 'Runtime.evaluate') {
          setTimeout(() => this._emit('message', { data: JSON.stringify({ id: req.id, result: { result: { type: 'object', value: { url: 'https://example.com/', title: 'Example Domain' } } } }) }), 0);
          return;
        }
        setTimeout(() => this._emit('message', { data: JSON.stringify({ id: req.id, result: {} }) }), 0);
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        setTimeout(() => this._emit('close', {}), 0);
      }
    }

    const mockHttp = async ({ endpointPath }) => {
      if (endpointPath === '/json/version') return { status: 200, body: JSON.stringify({ Browser: 'Chrome/134.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/bg-1' }) };
      return { status: 200, body: JSON.stringify([{ id: 'BG-T1', type: 'page', title: 'Example Domain', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/BG-T1' }]) };
    };

    const res = await runCdpCli(wsDir, ['open', 'https://example.com', '--port', '9223', '--json'], {
      nodeVersion: '22.12.0',
      platform: 'win32',
      env: { PSModulePath: 'C:\\PS' },
      stdinStream: { isTTY: false },
      stdoutStream: { isTTY: false },
      WebSocketImpl: MockWs,
      httpRequestImpl: mockHttp,
      detectBrowserImpl: () => FAKE_CHROME_WIN,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      sleepImpl: async () => {},
    });
    assert.equal(res.exitCode, 0, JSON.stringify(res.data));
    assert.equal(res.data.cdp_surface_api_ok, true);
    assert.equal(res.data.os_window_detected, true);
    assert.equal(res.data.window_foreground, false);
    assert.equal(res.data.window_surfaced, false);
    assert.equal(res.data.user_confirmed_visible, null);
    assert.equal(res.data.window_visibility, 'hidden_background');
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

// ---------------- Phase 3 Tests: Universal Agent Integration, MCP Enrichment & Cases A-G ----------------

test('Phase 3: Full Cases A-G real guidance outputs (Arabic & English) across Windows, macOS, Linux, Remote, CLI-only, Manual & Unknown', () => {
  const demoRoot = path.join(os.tmpdir(), 'veycraft-p3-ag');

  // Case A: Windows + Background Shell (Arabic)
  const caseA = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported', browser_control: 'unsupported' },
    installMode: 'local_repo',
    lang: 'ar',
  });
  assert.equal(caseA.resolution.case_id, 'A_LOCAL_CLI_HIDDEN_WINDOW');
  assert.equal(caseA.guidance.user_action_required, true);
  assert.ok(caseA.guidance.command.shell.includes('PowerShell'));
  assert.ok(caseA.guidance.command.shell.includes('Start'));
  assert.equal(caseA.guidance.command.cwd, path.resolve(demoRoot));
  assert.ok(caseA.guidance.command.run.includes('cdp login'));
  assert.ok(caseA.guidance.how_to_find_and_verify_window.some(t => t.includes('Taskbar') && t.includes('Alt+Tab')));
  assert.equal(caseA.guidance.can_submit, false);

  // Case B: Windows + Interactive Terminal (direct launch, NO redundant manual terminal command)
  const caseB = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported', browser_control: 'supported', window_focus: 'supported' },
    lang: 'en',
  });
  assert.equal(caseB.resolution.case_id, 'B_LOCAL_VISIBLE_READY');
  assert.equal(caseB.guidance.user_action_required, false);
  assert.equal(caseB.guidance.command, null);
  assert.equal(caseB.guidance.can_continue_automation, true);
  assert.equal(caseB.guidance.can_submit, false);

  // Case C: macOS & Linux terminal + window finder guidance
  const caseMac = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'darwin',
    env: { SHELL: '/bin/zsh' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_MAC,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported' },
    lang: 'en',
  });
  assert.ok(caseMac.guidance.command.shell.includes('Terminal.app'));
  assert.ok(caseMac.guidance.how_to_find_and_verify_window.some(t => t.includes('Cmd+Tab')));

  const caseLinux = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'linux',
    env: { SHELL: '/bin/bash', DISPLAY: ':0' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_LINUX,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', local_cdp: 'supported' },
    lang: 'en',
  });
  assert.ok(caseLinux.guidance.command.shell.includes('Linux desktop terminal'));
  assert.ok(caseLinux.guidance.how_to_find_and_verify_window.some(t => t.includes('Alt+Tab')));

  // Case D: Active Remote/Cloud Browser (NEVER tells user to look for local Chrome; warns on missing file_upload)
  const caseD = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'linux',
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'unsupported', browser_control: 'supported', local_cdp: 'unsupported', remote_browser: 'supported', screenshots: 'supported', file_upload: 'unsupported' },
    browserSessionInput: { isRemoteBrowser: true },
    lang: 'ar',
  });
  assert.equal(caseD.resolution.selected_mode, 'remote_browser');
  assert.equal(caseD.browser_session.remote_cloud, true);
  assert.equal(caseD.guidance.command, null);
  assert.ok(caseD.guidance.how_to_find_and_verify_window.some(t => t.includes('لا توجد نافذة Chrome محلية')));
  assert.ok(caseD.guidance.next_action.includes('رفع الملفات غير مدعوم'));
  assert.equal(caseD.guidance.can_enter_user_review, true);
  assert.equal(caseD.guidance.can_submit, false);

  // Case E: Agent without Browser Tool -> Local CDP when binary exists, Manual Guided when missing
  const caseEWithChrome = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'win32',
    env: { PSModulePath: 'C:\\PS' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', browser_control: 'unsupported', local_cdp: 'unsupported', remote_browser: 'unsupported' },
    lang: 'en',
  });
  assert.equal(caseEWithChrome.resolution.case_id, 'D_CLI_ONLY_NO_BROWSER_TOOL');
  assert.equal(caseEWithChrome.resolution.selected_mode, 'local_visible');
  assert.ok(caseEWithChrome.guidance.command.run.includes('cdp login'));

  const caseENoChrome = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'linux',
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'supported', browser_control: 'unsupported', local_cdp: 'unsupported', remote_browser: 'unsupported' },
    lang: 'en',
  });
  assert.equal(caseENoChrome.resolution.selected_mode, 'manual_guided');
  assert.equal(caseENoChrome.guidance.command, null);

  // Case F: Agent without Terminal or Browser (Manual Guided, zero false automation claims)
  const caseF = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'linux',
    detectBrowserImpl: () => null,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: { terminal: 'unsupported', browser_control: 'unsupported', local_cdp: 'unsupported', remote_browser: 'unsupported' },
    lang: 'ar',
  });
  assert.equal(caseF.resolution.case_id, 'E_NO_TERMINAL_NO_BROWSER_MANUAL');
  assert.equal(caseF.resolution.selected_mode, 'manual_guided');
  assert.equal(caseF.guidance.can_continue_automation, false);
  assert.equal(caseF.guidance.can_enter_user_review, true);
  assert.equal(caseF.guidance.can_submit, false);

  // Case G: Host Capabilities Unknown (never assumes capabilities)
  const caseG = evaluateUniversalRuntime({
    root: demoRoot,
    platform: 'win32',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    detectBrowserImpl: () => FAKE_CHROME_WIN,
    inspectProfileImpl: fakeProfile,
    hostCapabilities: null,
    lang: 'en',
  });
  assert.equal(caseG.host_capabilities.source, 'unspecified_default_unknown');
  assert.equal(caseG.host_capabilities.verification_status, 'unverified_unknown');
  assert.equal(caseG.resolution.case_id, 'F_UNKNOWN_HOST_CAPABILITIES');
  assert.equal(caseG.guidance.can_enter_user_review, false);
  assert.equal(caseG.guidance.can_submit, false);
});

test('Phase 3: MCP preserves exact 11 tools & 3 resources while additively enriching veycraft_doctor and veycraft_career_next', async () => {
  const dispatcher = createMcpDispatcher({ root: REPO_ROOT, source: REPO_ROOT });

  // 1. Exact 11 tools (8 original + 3 Wave-1 offline summaries)
  const toolsRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(toolsRes.result.tools.length, 11);
  assert.equal(TOOL_DEFINITIONS.length, 11);
  assert.deepEqual(
    toolsRes.result.tools.map(t => t.name),
    [
      'veycraft_doctor',
      'veycraft_route',
      'veycraft_audit',
      'veycraft_verify',
      'veycraft_pre_submit',
      'veycraft_career_summary',
      'veycraft_career_next',
      'veycraft_get_skill',
      'veycraft_freelance_summary',
      'veycraft_marketing_summary',
      'veycraft_unified_next',
    ],
  );

  // 2. Exact 3 static resources unchanged
  const resList = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
  assert.equal(resList.result.resources.length, 3);
  assert.deepEqual(
    resList.result.resources.map(r => r.uri),
    ['veycraft://manifest', 'veycraft://registry', 'veycraft://invariants'],
  );

  // 3. veycraft_doctor includes additive read-only runtime_capabilities (Host stays unknown)
  const docCall = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'veycraft_doctor', arguments: {} },
  });
  assert.equal(docCall.result.isError, undefined);
  const docData = docCall.result.structuredContent;
  assert.ok(docData.runtime_capabilities, 'veycraft_doctor must include runtime_capabilities');
  assert.equal(docData.runtime_capabilities.host_capabilities.source, 'unspecified_default_unknown');
  assert.equal(docData.runtime_capabilities.host_capabilities.verification_status, 'unverified_unknown');
  assert.equal(docData.runtime_capabilities.guidance.can_submit, false);
  assert.equal(validateCapabilityContract(docData.runtime_capabilities).ok, true);

  // 4. veycraft_career_next includes additive read-only runtime_capabilities in requested language
  const nextCall = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'veycraft_career_next', arguments: { language: 'ar' } },
  });
  assert.equal(nextCall.result.isError, undefined);
  const nextData = nextCall.result.structuredContent;
  assert.ok(nextData.runtime_capabilities, 'veycraft_career_next must include runtime_capabilities');
  assert.equal(nextData.runtime_capabilities.guidance.language, 'ar');
  assert.equal(nextData.runtime_capabilities.host_capabilities.source, 'unspecified_default_unknown');
  assert.equal(nextData.runtime_capabilities.guidance.can_submit, false);
  assert.equal(validateCapabilityContract(nextData.runtime_capabilities).ok, true);
});

test('Phase 3: AGENTS.md and core browser/routing skills align with Runtime Contract & contain zero stale conflicting rules', () => {
  const root = REPO_ROOT;
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const daily = fs.readFileSync(path.join(root, 'skills', '00-daily-run.md'), 'utf8');
  const discover = fs.readFileSync(path.join(root, 'skills', '02-discover-and-triage.md'), 'utf8');
  const fill = fs.readFileSync(path.join(root, 'skills', '04-fill-and-apply.md'), 'utf8');
  const mcpRouting = fs.readFileSync(path.join(root, 'skills', '19-on-demand-mcp-routing.md'), 'utf8');
  const fallback = fs.readFileSync(path.join(root, 'skills', 'fallback-no-mcp.md'), 'utf8');

  for (const [label, content] of [
    ['AGENTS.md', agents],
    ['skills/00-daily-run.md', daily],
    ['skills/02-discover-and-triage.md', discover],
    ['skills/04-fill-and-apply.md', fill],
    ['skills/19-on-demand-mcp-routing.md', mcpRouting],
    ['skills/fallback-no-mcp.md', fallback],
  ]) {
    assert.ok(content.includes('runtime --json'), `${label} must reference veycraft runtime --json`);
    assert.equal(
      /Never tell the user to run .*cdp/i.test(content),
      false,
      `${label} must not contain stale rule forbidding runtime-guided cdp commands`,
    );
  }

  for (const [label, content] of [
    ['AGENTS.md', agents],
    ['skills/04-fill-and-apply.md', fill],
  ]) {
    for (const term of ['cdp_connected', 'os_window_detected', 'window_foreground', 'user_confirmed_visible', 'window_surfaced', 'confirm-visible', 'can_enter_user_review', 'can_submit: false']) {
      assert.ok(content.includes(term), `${label} must document Runtime Contract term: ${term}`);
    }
  }
});




