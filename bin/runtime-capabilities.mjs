// Zero-dependency Universal Agent Runtime Capability Detector & Adaptive User Guidance Engine.
//
// Architectural Invariants:
//   1. Strictly separates:
//        - host_capabilities    (explicit Agent/Host input ONLY; never guessed from model name; omitted -> 'unknown')
//        - machine_capabilities (locally probed OS / shell / TTY / browser binary / isolated profile state)
//        - browser_session      (observed live CDP connection + OS visibility evidence + user confirmation)
//   2. Independent runtime preferences (`config/runtime.json`, optional) NEVER mutate or weaken `config/guardrails.yaml`.
//   3. Honest window visibility:
//        - `cdp_connected === true` NEVER implies `window_visibility === 'visible_confirmed'`.
//        - `bounds_applied === true` NEVER proves the user sees the window.
//        - Missing evidence defaults safely to `'unknown'`.
//   4. Actual runtime capabilities ALWAYS override config preferences (config can restrict, never invent).
//   5. Security invariants (`approve_before_submit`, `127.0.0.1`-only CDP, isolated profile, form drift invalidation)
//      are immutable and enforced across every execution mode.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  detectHeadlessBrowser,
  inspectChromeProfileState,
  resolveCanonicalChromeProfileDir,
} from './core-ops.mjs';
import { isObj, refuseSymlink, writeAtomic } from './fs-safety.mjs';

export const VISIBILITY_RECEIPT_FILENAME = '.veycraft-visibility-receipt.json';
export const DEFAULT_VISIBILITY_RECEIPT_TTL_MS = 15 * 60 * 1000;
export const MAX_VISIBILITY_RECEIPT_TTL_MS = 30 * 60 * 1000;

export const CAPABILITY_CONTRACT_VERSION = 1;

export const CAPABILITY_STATES = Object.freeze([
  'supported',
  'unsupported',
  'unknown',
  'not_verified',
]);

export const WINDOW_VISIBILITY_STATES = Object.freeze([
  'visible_confirmed',
  'os_window_unconfirmed',
  'hidden_background',
  'remote_cloud',
  'unknown',
]);

export const OS_VISIBILITY_EVIDENCE = Object.freeze([
  'confirmed',
  'hidden',
  'not_applicable',
  'unknown',
]);

export const EXECUTION_MODES = Object.freeze([
  'local_visible',
  'local_headless',
  'remote_browser',
  'manual_guided',
  'manual_handoff',
]);

export const GUIDANCE_CASES = Object.freeze([
  'A_LOCAL_CLI_HIDDEN_WINDOW',
  'B_LOCAL_VISIBLE_READY',
  'C_REMOTE_CLOUD_BROWSER',
  'D_CLI_ONLY_NO_BROWSER_TOOL',
  'E_NO_TERMINAL_NO_BROWSER_MANUAL',
  'F_UNKNOWN_HOST_CAPABILITIES',
]);

export const IMMUTABLE_SECURITY_INVARIANTS = Object.freeze({
  approval_mode: 'approve_before_submit',
  per_application_approval: true,
  autopilot_allowed: false,
  cdp_host_locked: '127.0.0.1',
  isolated_profile_required: true,
  form_drift_invalidation: true,
});

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  browser: Object.freeze({
    mode: 'auto',
    visibility: 'visible',
    preferred_provider: 'auto',
    cdp_port: 9223,
    fallback_policy: 'guided_manual',
  }),
  guidance: Object.freeze({
    enabled: true,
    detail_level: 'standard',
    interactive_steps: true,
    show_commands: true,
    confirm_each_setup_step: true,
    language: 'en',
  }),
});

const HOST_CAPABILITY_KEYS = Object.freeze([
  'terminal',
  'interactive_tty',
  'browser_control',
  'local_cdp',
  'remote_browser',
  'window_focus',
  'screenshots',
  'file_upload',
]);

const VALID_BROWSER_MODES = new Set(['auto', 'local', 'remote', 'manual']);
const VALID_VISIBILITIES = new Set(['visible', 'headless', 'auto']);
const VALID_PROVIDERS = new Set(['auto', 'native_cdp', 'host_browser', 'remote_browser', 'manual']);
const VALID_FALLBACKS = new Set(['guided_manual', 'fail_closed']);
const VALID_DETAIL_LEVELS = new Set(['concise', 'standard', 'beginner']);
const VALID_LANGUAGES = new Set(['en', 'ar']);
const VALID_STAGES = new Set(['startup', 'connect', 'form_review', 'blocked_fallback']);

function normalizeCapabilityState(val) {
  if (val === true) return 'supported';
  if (val === false) return 'unsupported';
  const s = String(val || '').trim().toLowerCase();
  return CAPABILITY_STATES.includes(s) ? s : 'unknown';
}

/**
 * Layer 1: Explicit Host Capabilities.
 * CLI NEVER infers AI Host tools from model name or OS. Any unspecified field stays 'unknown'.
 * Declared inputs are ALWAYS tagged `verification_status: 'declared_unverified'` and NEVER
 * override local machine probes or observed browser session evidence.
 */
export function normalizeHostCapabilities(rawHostCaps = null) {
  const hasExplicitInput = isObj(rawHostCaps) && Object.keys(rawHostCaps).length > 0;
  const out = {
    source: hasExplicitInput ? 'explicit_host_input' : 'unspecified_default_unknown',
    verification_status: hasExplicitInput ? 'declared_unverified' : 'unverified_unknown',
    host_name: hasExplicitInput && typeof rawHostCaps.host_name === 'string' && rawHostCaps.host_name.trim()
      ? rawHostCaps.host_name.trim()
      : null,
  };
  for (const key of HOST_CAPABILITY_KEYS) {
    out[key] = hasExplicitInput && Object.prototype.hasOwnProperty.call(rawHostCaps, key)
      ? normalizeCapabilityState(rawHostCaps[key])
      : 'unknown';
  }
  return out;
}

function detectShellKind(platform, env = {}) {
  if (platform === 'win32') {
    if (env.PSModulePath || env.POWERSHELL_DISTRIBUTION_CHANNEL) return 'powershell';
    const comspec = String(env.ComSpec || env.COMSPEC || '').toLowerCase();
    if (comspec.includes('cmd.exe')) return 'cmd';
    return 'powershell';
  }
  const shell = String(env.SHELL || '').toLowerCase();
  if (shell.includes('zsh')) return 'zsh';
  if (shell.includes('bash')) return 'bash';
  if (shell.includes('fish')) return 'fish';
  if (shell.includes('sh')) return 'sh';
  return 'unknown';
}

function detectBackgroundShell({ platform, env = {}, isInteractiveTty }) {
  if (env.CI === 'true' || env.CI === '1') return true;
  if (!isInteractiveTty) {
    // Non-interactive stdin/stdout inside an IDE/agent runner cannot guarantee a visible desktop spawn.
    if (platform === 'win32') return true;
    if (env.VSCODE_PID || env.CURSOR_TRACE_ID || env.ANTIGRAVITY_AGENT || env.CODEX_SANDBOX) return true;
    return true;
  }
  return false;
}

function detectDesktopSessionVisibility({ platform, env = {}, isInteractiveTty, isBackgroundShell }) {
  if (platform === 'linux') {
    const hasDisplay = Boolean(String(env.DISPLAY || '').trim() || String(env.WAYLAND_DISPLAY || '').trim());
    if (!hasDisplay) return 'unsupported';
    return isInteractiveTty && !isBackgroundShell ? 'supported' : 'not_verified';
  }
  if (platform === 'darwin') {
    if (env.SSH_CONNECTION || env.SSH_TTY) return 'unsupported';
    return isInteractiveTty && !isBackgroundShell ? 'supported' : 'not_verified';
  }
  if (platform === 'win32') {
    // On Windows, a non-interactive background shell frequently runs in a hidden/non-interactive window station.
    if (isBackgroundShell || !isInteractiveTty) return 'not_verified';
    return 'supported';
  }
  return 'unknown';
}

/**
 * Layer 2: Machine Capabilities (strictly local machine facts only).
 */
export function detectMachineCapabilities({
  root = process.cwd(),
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  stdinIsTTY = Boolean(process.stdin?.isTTY),
  stdoutIsTTY = Boolean(process.stdout?.isTTY),
  detectBrowserImpl = detectHeadlessBrowser,
  inspectProfileImpl = inspectChromeProfileState,
} = {}) {
  const isInteractiveTty = Boolean(stdinIsTTY && stdoutIsTTY);
  const isBackgroundShell = detectBackgroundShell({ platform, env, isInteractiveTty });
  const shellKind = detectShellKind(platform, env);
  const desktopSessionVisible = detectDesktopSessionVisibility({
    platform,
    env,
    isInteractiveTty,
    isBackgroundShell,
  });

  let browserBinary = null;
  try {
    browserBinary = detectBrowserImpl({ platform, env, home }) || null;
  } catch {
    browserBinary = null;
  }

  let profileDir = resolveCanonicalChromeProfileDir(root, { home });
  let profileStatus = 'unknown';
  try {
    const pState = inspectProfileImpl(root, { home });
    if (pState?.canonical_dir) profileDir = pState.canonical_dir;
    if (pState?.status) profileStatus = pState.status;
  } catch {
    profileStatus = 'unknown';
  }

  return {
    os: platform,
    arch,
    cwd: path.resolve(root),
    shell_kind: shellKind,
    is_interactive_tty: isInteractiveTty,
    is_background_shell: isBackgroundShell,
    desktop_session_visible: desktopSessionVisible,
    local_browser_binary: browserBinary,
    local_browser_launch: browserBinary ? 'supported' : 'unsupported',
    isolated_profile_dir: profileDir,
    profile_status: profileStatus,
  };
}

/**
 * Layer 3: Browser Session State (strictly separates CDP connection, OS window detection,
 * foreground focus, bounds_applied, remote_cloud, and explicit user confirmation).
 *
 * Strict Honesty Rules:
 *   - `cdp_connected === true` alone NEVER proves visibility -> 'unknown'.
 *   - `os_window_detected === true` / `window_foreground === true` / `bounds_applied === true`
 *     WITHOUT explicit `user_confirmed_visible === true` NEVER yields 'visible_confirmed';
 *     at most 'os_window_unconfirmed' (interactive desktop) or 'hidden_background' (background shell).
 *   - `visible_confirmed` requires `cdp_connected === true && user_confirmed_visible === true`.
 */
export function evaluateBrowserSessionState({
  cdpConnected = false,
  port = null,
  profileDir = null,
  activeTarget = null,
  browserSessionId = null,
  visibilityReceiptStatus = 'not_checked',
  osVisibilityEvidence = 'unknown',
  osWindowDetected = null,
  windowForeground = null,
  windowId = null,
  boundsApplied = false,
  userConfirmedVisible = null,
  launchedBy = null,
  isRemoteBrowser = false,
  isBackgroundShell = false,
  desktopSessionVisible = 'unknown',
} = {}) {
  const normOsEvidence = OS_VISIBILITY_EVIDENCE.includes(osVisibilityEvidence)
    ? osVisibilityEvidence
    : 'unknown';
  const normUserConfirmed = typeof userConfirmedVisible === 'boolean' ? userConfirmedVisible : null;
  const connected = Boolean(cdpConnected);
  const bounds = Boolean(boundsApplied);
  const remoteCloud = Boolean(isRemoteBrowser);
  const normWindowId = Number.isInteger(windowId) ? windowId : null;
  const normOsWindowDetected = typeof osWindowDetected === 'boolean'
    ? osWindowDetected
    : (normOsEvidence === 'confirmed' ? true : (normOsEvidence === 'hidden' ? false : (normWindowId !== null ? true : null)));
  const normWindowForeground = typeof windowForeground === 'boolean'
    ? windowForeground
    : (remoteCloud ? false : (isBackgroundShell && connected ? false : null));

  let windowVisibility = 'unknown';
  if (remoteCloud) {
    windowVisibility = 'remote_cloud';
  } else if (normUserConfirmed === false || normOsEvidence === 'hidden') {
    windowVisibility = 'hidden_background';
  } else if (connected && normUserConfirmed === true) {
    windowVisibility = 'visible_confirmed';
  } else if (connected && isBackgroundShell && normUserConfirmed !== true) {
    windowVisibility = 'hidden_background';
  } else if (
    connected &&
    (normOsWindowDetected === true || normOsEvidence === 'confirmed') &&
    !isBackgroundShell &&
    desktopSessionVisible === 'supported'
  ) {
    // OS reported a window in an interactive desktop session, but user has NOT explicitly confirmed seeing it.
    windowVisibility = 'os_window_unconfirmed';
  } else {
    // Crucial invariant: cdpConnected alone OR boundsApplied alone NEVER yields 'visible_confirmed'.
    windowVisibility = 'unknown';
  }

  const cleanTarget = isObj(activeTarget)
    ? {
        target_id: typeof activeTarget.target_id === 'string' ? activeTarget.target_id : null,
        title: typeof activeTarget.title === 'string' ? activeTarget.title : null,
        url: typeof activeTarget.url === 'string' ? activeTarget.url : null,
      }
    : null;

  return {
    cdp_connected: connected,
    cdp_host: '127.0.0.1',
    port: Number.isInteger(port) ? port : null,
    profile_dir: typeof profileDir === 'string' && profileDir.trim() ? profileDir : null,
    browser_session_id: typeof browserSessionId === 'string' && browserSessionId.trim() ? browserSessionId.trim() : null,
    window_visibility: windowVisibility,
    os_window_detected: normOsWindowDetected,
    window_foreground: normWindowForeground,
    window_id: normWindowId,
    os_visibility_evidence: normOsEvidence,
    bounds_applied: bounds,
    user_confirmed_visible: normUserConfirmed,
    visibility_receipt_status: typeof visibilityReceiptStatus === 'string' ? visibilityReceiptStatus : 'not_checked',
    remote_cloud: remoteCloud,
    launched_by: typeof launchedBy === 'string' && launchedBy.trim() ? launchedBy.trim() : null,
    active_target: cleanTarget,
  };
}

/**
 * Independent Runtime Configuration Loader (NEVER reads or mutates guardrails.yaml security rules).
 * Precedence: defaults -> config/runtime.json -> explicit runtime overrides.
 */
export function loadRuntimeConfig(root = process.cwd(), {
  runtimeConfigPath = null,
  overrides = null,
} = {}) {
  const candidatePath = runtimeConfigPath
    ? path.resolve(runtimeConfigPath)
    : path.join(path.resolve(root), 'config', 'runtime.json');

  let fileData = null;
  let sourcePath = null;
  if (fs.existsSync(candidatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
      if (isObj(parsed)) {
        fileData = parsed;
        sourcePath = candidatePath;
      }
    } catch {
      fileData = null;
    }
  }

  const mergeLayer = (base, layer) => {
    if (!isObj(layer)) return base;
    const nextBrowser = { ...base.browser };
    if (isObj(layer.browser)) {
      if (VALID_BROWSER_MODES.has(layer.browser.mode)) nextBrowser.mode = layer.browser.mode;
      if (VALID_VISIBILITIES.has(layer.browser.visibility)) nextBrowser.visibility = layer.browser.visibility;
      if (VALID_PROVIDERS.has(layer.browser.preferred_provider)) nextBrowser.preferred_provider = layer.browser.preferred_provider;
      if (Number.isInteger(layer.browser.cdp_port) && layer.browser.cdp_port >= 1024 && layer.browser.cdp_port <= 65535) {
        nextBrowser.cdp_port = layer.browser.cdp_port;
      }
      if (VALID_FALLBACKS.has(layer.browser.fallback_policy)) nextBrowser.fallback_policy = layer.browser.fallback_policy;
    }
    const nextGuidance = { ...base.guidance };
    if (isObj(layer.guidance)) {
      if (typeof layer.guidance.enabled === 'boolean') nextGuidance.enabled = layer.guidance.enabled;
      if (VALID_DETAIL_LEVELS.has(layer.guidance.detail_level)) nextGuidance.detail_level = layer.guidance.detail_level;
      if (typeof layer.guidance.interactive_steps === 'boolean') nextGuidance.interactive_steps = layer.guidance.interactive_steps;
      if (typeof layer.guidance.show_commands === 'boolean') nextGuidance.show_commands = layer.guidance.show_commands;
      if (typeof layer.guidance.confirm_each_setup_step === 'boolean') nextGuidance.confirm_each_setup_step = layer.guidance.confirm_each_setup_step;
      if (VALID_LANGUAGES.has(layer.guidance.language)) nextGuidance.language = layer.guidance.language;
    }
    return { browser: nextBrowser, guidance: nextGuidance };
  };

  let resolved = {
    browser: { ...DEFAULT_RUNTIME_CONFIG.browser },
    guidance: { ...DEFAULT_RUNTIME_CONFIG.guidance },
  };
  resolved = mergeLayer(resolved, fileData);
  resolved = mergeLayer(resolved, overrides);

  return {
    source_path: sourcePath,
    browser: resolved.browser,
    guidance: resolved.guidance,
  };
}

/**
 * Resolves the effective execution mode & guidance case.
 * Actual capabilities ALWAYS override config preferences (config can restrict, never invent).
 */
export function resolveEffectiveExecutionMode({
  hostCapabilities,
  machineCapabilities,
  browserSession,
  runtimeConfig,
}) {
  const prefMode = runtimeConfig?.browser?.mode || 'auto';
  const prefVis = runtimeConfig?.browser?.visibility || 'visible';
  const fallbackPolicy = runtimeConfig?.browser?.fallback_policy || 'guided_manual';

  const hasTerminal = hostCapabilities.terminal === 'supported';
  const noTerminal = hostCapabilities.terminal === 'unsupported';
  const hasBrowserControl = hostCapabilities.browser_control === 'supported';
  const noBrowserControl = hostCapabilities.browser_control === 'unsupported';
  const hasLocalCdp = hostCapabilities.local_cdp === 'supported';
  const hasRemoteBrowser = hostCapabilities.remote_browser === 'supported';
  const hasLocalBinary = machineCapabilities.local_browser_launch === 'supported';
  const manualFallbackMode = fallbackPolicy === 'fail_closed' ? 'manual_handoff' : 'manual_guided';

  // Explicit config restriction: manual mode always honored safely.
  if (prefMode === 'manual') {
    return {
      case_id: noTerminal && noBrowserControl ? 'E_NO_TERMINAL_NO_BROWSER_MANUAL' : 'D_CLI_ONLY_NO_BROWSER_TOOL',
      selected_mode: manualFallbackMode,
      downgraded_from_preference: false,
      downgrade_reason: null,
    };
  }

  // Case E: Neither terminal nor browser control is supported.
  if (noTerminal && noBrowserControl && !hasRemoteBrowser && !hasLocalCdp) {
    return {
      case_id: 'E_NO_TERMINAL_NO_BROWSER_MANUAL',
      selected_mode: manualFallbackMode,
      downgraded_from_preference: prefMode !== 'auto',
      downgrade_reason: prefMode !== 'auto'
        ? `Requested browser.mode="${prefMode}" is unsupported because host lacks terminal and browser tools.`
        : null,
    };
  }

  // Case C: Remote/Cloud browser only (no local CDP).
  if (
    (hasRemoteBrowser && !hasLocalCdp && (prefMode === 'auto' || prefMode === 'remote')) ||
    browserSession.window_visibility === 'remote_cloud'
  ) {
    return {
      case_id: 'C_REMOTE_CLOUD_BROWSER',
      selected_mode: 'remote_browser',
      downgraded_from_preference: prefMode === 'local',
      downgrade_reason: prefMode === 'local'
        ? 'Requested browser.mode="local" is unavailable; host only provides a remote/cloud browser.'
        : null,
    };
  }

  // Requested remote explicitly, but host does not support remote_browser.
  if (prefMode === 'remote' && !hasRemoteBrowser) {
    return {
      case_id: hasTerminal ? 'D_CLI_ONLY_NO_BROWSER_TOOL' : 'E_NO_TERMINAL_NO_BROWSER_MANUAL',
      selected_mode: manualFallbackMode,
      downgraded_from_preference: true,
      downgrade_reason: 'Requested browser.mode="remote" is unsupported by the current host capabilities.',
    };
  }

  // Case F: Host capabilities were not supplied (all unknown) and no live verified CDP session exists.
  const allHostUnknown = HOST_CAPABILITY_KEYS.every(k => hostCapabilities[k] === 'unknown');
  if (allHostUnknown && !browserSession.cdp_connected) {
    return {
      case_id: 'F_UNKNOWN_HOST_CAPABILITIES',
      selected_mode: manualFallbackMode,
      downgraded_from_preference: prefMode === 'local' || prefMode === 'remote',
      downgrade_reason: 'Host capabilities are unknown; refusing to assume browser or terminal control without evidence.',
    };
  }

  // Local browser missing on machine.
  if (!hasLocalBinary && !browserSession.cdp_connected && !hasRemoteBrowser) {
    return {
      case_id: hasTerminal ? 'D_CLI_ONLY_NO_BROWSER_TOOL' : 'E_NO_TERMINAL_NO_BROWSER_MANUAL',
      selected_mode: manualFallbackMode,
      downgraded_from_preference: true,
      downgrade_reason: 'No local Chrome/Chromium/Edge binary was detected on this machine.',
    };
  }

  // Case B: Already connected AND confirmed visible via valid human confirmation.
  if (browserSession.cdp_connected && browserSession.window_visibility === 'visible_confirmed') {
    return {
      case_id: 'B_LOCAL_VISIBLE_READY',
      selected_mode: 'local_visible',
      downgraded_from_preference: false,
      downgrade_reason: null,
    };
  }

  // If CDP is already connected but visibility is NOT user-confirmed (os_window_unconfirmed / hidden_background / unknown),
  // NEVER let declared host_capabilities.window_focus upgrade this to B_LOCAL_VISIBLE_READY.
  if (browserSession.cdp_connected && browserSession.window_visibility !== 'visible_confirmed') {
    return {
      case_id: 'A_LOCAL_CLI_HIDDEN_WINDOW',
      selected_mode: prefVis === 'headless' ? 'local_headless' : 'local_visible',
      downgraded_from_preference: false,
      downgrade_reason: null,
    };
  }

  if (
    prefVis === 'headless' &&
    (hasLocalCdp || hasTerminal) &&
    hasLocalBinary
  ) {
    return {
      case_id: 'A_LOCAL_CLI_HIDDEN_WINDOW',
      selected_mode: 'local_headless',
      downgraded_from_preference: false,
      downgrade_reason: null,
    };
  }

  // Case D: Terminal supported, no host browser_control tool, local CDP not claimed yet.
  if (hasTerminal && noBrowserControl && !hasLocalCdp) {
    return {
      case_id: 'D_CLI_ONLY_NO_BROWSER_TOOL',
      selected_mode: hasLocalBinary ? 'local_visible' : manualFallbackMode,
      downgraded_from_preference: !hasLocalBinary,
      downgrade_reason: hasLocalBinary ? null : 'Local Chrome binary unavailable; falling back to manual guidance.',
    };
  }

  // Case B (auto-launchable): Interactive desktop session + host supports visible window focus/browser control.
  if (
    hasBrowserControl &&
    hostCapabilities.window_focus === 'supported' &&
    machineCapabilities.desktop_session_visible === 'supported' &&
    !machineCapabilities.is_background_shell
  ) {
    return {
      case_id: 'B_LOCAL_VISIBLE_READY',
      selected_mode: 'local_visible',
      downgraded_from_preference: false,
      downgrade_reason: null,
    };
  }

  // Case A: Local CLI / CDP available, but shell is background/non-interactive OR window visibility is unconfirmed/hidden.
  if ((hasTerminal || hasLocalCdp || hasBrowserControl) && (hasLocalBinary || browserSession.cdp_connected)) {
    return {
      case_id: 'A_LOCAL_CLI_HIDDEN_WINDOW',
      selected_mode: 'local_visible',
      downgraded_from_preference: false,
      downgrade_reason: null,
    };
  }

  return {
    case_id: 'F_UNKNOWN_HOST_CAPABILITIES',
    selected_mode: manualFallbackMode,
    downgraded_from_preference: true,
    downgrade_reason: 'Insufficient verified capabilities to select an automated browser runtime.',
  };
}

function shellLabelForOs(osName, lang) {
  if (osName === 'win32') {
    return lang === 'ar'
      ? 'Windows PowerShell عادية وتفاعلية (افتحها من قائمة Start — ليست Background Shell)'
      : 'Regular interactive Windows PowerShell or Windows Terminal (not an IDE background shell)';
  }
  if (osName === 'darwin') {
    return lang === 'ar'
      ? 'تطبيق Terminal.app أو iTerm2 على macOS'
      : 'macOS Terminal.app or iTerm2';
  }
  return lang === 'ar'
    ? 'طرفية Linux تفاعلية داخل جلسة سطح المكتب (Desktop Terminal)'
    : 'Interactive Linux desktop terminal (with DISPLAY or WAYLAND_DISPLAY active)';
}

function windowFinderTipsForOs(osName, lang, activeTarget, port) {
  const verifyLineEn = activeTarget?.title || activeTarget?.url
    ? `Confirm the tab displays "${activeTarget.title || activeTarget.url}" (target_id: ${activeTarget.target_id || 'active'}) on isolated profile port ${port}.`
    : `Confirm the new Chrome window opens on the isolated Veycraft profile (port ${port}) and report the tab title so the agent proves it is attached to the same session.`;
  const verifyLineAr = activeTarget?.title || activeTarget?.url
    ? `تأكد أن التبويب يعرض "${activeTarget.title || activeTarget.url}" (المعرّف: ${activeTarget.target_id || 'النشط'}) على المنفذ المعزول ${port}.`
    : `تأكد أن نافذة Chrome الجديدة فتحت ببروفايل Veycraft المعزول (منفذ ${port}) ثم أكّد ظهورها ليقرأ الأيجنت عنوان التبويب ويثبت الاتصال بنفس الجلسة.`;

  if (osName === 'win32') {
    return lang === 'ar'
      ? [
          'ابحث في شريط المهام (Taskbar) عن أيقونة Chrome الجديدة المنفصلة عن متصفحك الشخصي، أو اضغط Alt+Tab للتبديل إليها.',
          verifyLineAr,
        ]
      : [
          'Check the Windows Taskbar for the separate Veycraft Chrome window icon, or press Alt+Tab to bring it forward.',
          verifyLineEn,
        ];
  }
  if (osName === 'darwin') {
    return lang === 'ar'
      ? [
          'اضغط Cmd+Tab واختر نافذة Google Chrome المنفصلة (أو استخدم Mission Control).',
          verifyLineAr,
        ]
      : [
          'Press Cmd+Tab and select the separate Google Chrome window (or check Mission Control / Dock).',
          verifyLineEn,
        ];
  }
  return lang === 'ar'
    ? [
        'ابحث في شريط النوافذ أو اضغط Alt+Tab للعثور على نافذة Chrome/Chromium المعزولة.',
        verifyLineAr,
      ]
    : [
        'Check your window switcher (Alt+Tab) or desktop panel for the isolated Chrome/Chromium window.',
        verifyLineEn,
      ];
}

function resolveCliPrefix({ cwd, installMode = null, hasLocalCliImpl = null } = {}) {
  const mode = String(installMode || '').trim().toLowerCase();
  if (mode === 'global_cli') return 'veycraft';
  if (mode === 'npx') return 'npx -y veycraft';
  if (mode === 'local_repo') return 'node ./bin/cli.mjs';
  const checkLocal = typeof hasLocalCliImpl === 'function'
    ? hasLocalCliImpl
    : (dir) => {
        try { return fs.existsSync(path.join(dir, 'bin', 'cli.mjs')); } catch { return false; }
      };
  return checkLocal(cwd) ? 'node ./bin/cli.mjs' : 'npx -y veycraft';
}

function buildTroubleshooting(osName, port, lang, failureReason, cliPrefix = 'node ./bin/cli.mjs') {
  const nextPort = Math.min((port || 9223) + 1, 65535);
  if (lang === 'ar') {
    return {
      port_busy: `إذا كان المنفذ ${port} مشغولاً، جرّب --port ${nextPort} أو افحص الحالة بـ: ${cliPrefix} cdp status --port ${port} --json`,
      window_not_visible: osName === 'win32'
        ? 'إذا لم تظهر النافذة، تأكد أنك شغّلت الأمر من Windows PowerShell عادية وليس من Background Shell داخل الـ IDE، واضغط Alt+Tab.'
        : 'إذا لم تظهر النافذة، شغّل الأمر من Terminal سطح المكتب التفاعلي وتأكد من عدم تشغيله داخل جلسة SSH بدون شاشة.',
      connection_failed: `تأكد أن نافذة Chrome ما زالت مفتوحة على المنفذ ${port}؛ إذا تعلّقت الجلسة أغلقها بـ ${cliPrefix} cdp close --port ${port} ثم أعد التشغيل.`,
      screenshot_unavailable: 'إذا لم تكن لقطات الشاشة مدعومة، اعتمد على جدول Live DOM Read-Back النصي لمراجعة كل الحقول قبل أي إرسال.',
      file_upload_unsupported: 'إذا تعذّر رفع الـ PDF تلقائياً، افتح الرابط في متصفحك وارفع ملف الـ PDF الجاهز من مجلد logs/resumes/ يدوياً.',
      ...(failureReason ? { active_failure: `السبب المرصود حالياً: ${failureReason}` } : {}),
    };
  }
  return {
    port_busy: `If port ${port} is busy, retry with --port ${nextPort} or inspect with: ${cliPrefix} cdp status --port ${port} --json`,
    window_not_visible: osName === 'win32'
      ? 'If no window appears, run the command from a regular interactive Windows PowerShell window (not an IDE background shell) and check Alt+Tab.'
      : 'If no window appears, run the command from a desktop interactive terminal (not a headless SSH session).',
    connection_failed: `Ensure the Chrome window is still open on port ${port}; if stale, run ${cliPrefix} cdp close --port ${port} and relaunch.`,
    screenshot_unavailable: 'If screenshots are unsupported, review the Live DOM Read-Back table field-by-field before approving submission.',
    file_upload_unsupported: 'If automated PDF upload is unsupported or rejected, upload the generated PDF from logs/resumes/ manually in your browser.',
    ...(failureReason ? { active_failure: `Observed failure: ${failureReason}` } : {}),
  };
}

/**
 * Adaptive User Guidance Engine covering Cases A–E + F (unknown) + failure fallbacks.
 */
export function buildUserGuidance({
  capabilityContract,
  stage = 'startup',
  lang = null,
  failureReason = null,
  jobContext = null,
  installMode = null,
  hasLocalCliImpl = null,
} = {}) {
  const safeStage = VALID_STAGES.has(stage) ? stage : 'startup';
  const language = VALID_LANGUAGES.has(lang)
    ? lang
    : (capabilityContract?.runtime_config?.guidance?.language || 'en');
  const isAr = language === 'ar';

  const { host_capabilities: host, machine_capabilities: machine, browser_session: session, resolution, runtime_config: cfg } = capabilityContract;
  const port = session.port || cfg.browser.cdp_port || 9223;
  const cwd = machine.cwd;
  const cliPrefix = resolveCliPrefix({ cwd, installMode, hasLocalCliImpl });
  const loginCmd = `${cliPrefix} cdp login "https://example.com" --port ${port} --json`;
  const shellName = shellLabelForOs(machine.os, language);
  const finderTips = windowFinderTipsForOs(machine.os, language, session.active_target, port);
  const troubleshooting = buildTroubleshooting(machine.os, port, language, failureReason, cliPrefix);

  const confirmVisibleCmd = `${cliPrefix} runtime confirm-visible --port ${port}`;
  // Special stage: form_review (Step 8 of Guided Application Workflow)
  if (safeStage === 'form_review') {
    const jobLabel = jobContext?.title && jobContext?.company
      ? `${jobContext.title} @ ${jobContext.company}`
      : (session.active_target?.title || 'Application Form');

    if (resolution.selected_mode === 'remote_browser') {
      const hasShots = host.screenshots === 'supported';
      const activeRemote = session.remote_cloud === true;
      return {
        schema_version: 1,
        language,
        stage: 'form_review',
        case_id: resolution.case_id,
        environment_status: activeRemote ? 'remote_browser_form_ready_for_review' : 'remote_browser_declared_no_active_session',
        selected_mode: 'remote_browser',
        user_action_required: true,
        can_continue_automation: activeRemote,
        can_enter_user_review: activeRemote,
        can_submit: false,
        can_safely_continue: false,
        next_action: activeRemote
          ? (isAr
              ? `راجع الحقول المملوءة لوظيفة "${jobLabel}" في التقرير${hasShots ? ' ولقطة الشاشة المرفقة' : ''} (المتصفح سحابي وليس نافذة محلية)، ثم أعطِ موافقة صريحة قبل الإرسال.`
              : `Review the filled fields for "${jobLabel}" in the summary${hasShots ? ' and attached screenshot' : ''} (cloud browser, no local window), then give explicit approval before submission.`)
          : (isAr
              ? 'تم إعلان دعم متصفح سحابي فقط دون وجود جلسة Remote فعلية نشطة. لا يمكن الدخول لمراجعة المستخدم قبل إثبات جلسة سحابية حقيقية أو التحول للوضع اليدوي.'
              : 'Remote browser was only declared by host capabilities with no active remote session. Cannot enter user review without an active remote session or manual fallback.'),
        command: null,
        expected_success: isAr
          ? 'تأكيد المستخدم بعد المراجعة، ثم استلام إثبات التقديم (Receipt) وتسجيله.'
          : 'Explicit user confirmation after review, followed by verified submission receipt.',
        how_to_find_and_verify_window: isAr
          ? ['لا تبحث عن نافذة Chrome على جهازك؛ المتصفح يعمل عن بُعد على السحابة.']
          : ['Do not look for a local Chrome window; the browser is running remotely in the cloud.'],
        what_not_to_do: isAr
          ? ['لا تعتمد الإرسال دون مراجعة الحقول والملف المرفوع.', 'تجنّب تسجيل دخول حساب LinkedIn الشخصي من IP سحابي دون إذنك الصريح.']
          : ['Do not approve submission without verifying filled fields and attached resume.', 'Avoid signing into personal LinkedIn accounts from a cloud IP without explicit consent.'],
        troubleshooting,
        alternatives: ['manual_guided'],
      };
    }

    const visibleReady = session.window_visibility === 'visible_confirmed';
    const isOsUnconfirmed = session.cdp_connected && session.window_visibility === 'os_window_unconfirmed';
    return {
      schema_version: 1,
      language,
      stage: 'form_review',
      case_id: resolution.case_id,
      environment_status: visibleReady ? 'local_visible_form_ready_for_review' : 'local_form_visibility_unconfirmed',
      selected_mode: resolution.selected_mode,
      user_action_required: true,
      can_continue_automation: session.cdp_connected,
      can_enter_user_review: visibleReady,
      can_submit: false,
      can_safely_continue: false,
      next_action: visibleReady
        ? (isAr
            ? `راجع الفورم المملوء لوظيفة "${jobLabel}" في نافذة Chrome المعزولة (منفذ ${port}) واضغط Submit بنفسك، أو شغّل approve-submit من Terminal تفاعلي.`
            : `Review the filled form for "${jobLabel}" in the isolated Chrome window (port ${port}) and click Submit manually, or run approve-submit in an interactive terminal.`)
        : (isOsUnconfirmed
            ? (isAr
                ? `تم رصد نافذة Chrome من نظام التشغيل على المنفذ ${port} لكن لم يؤكد المستخدم رؤيتها بعد (os_window_unconfirmed). شغّل أمر تأكيد الرؤية التفاعلي قبل المراجعة.`
                : `An OS Chrome window was detected on port ${port}, but user visibility is not yet confirmed (os_window_unconfirmed). Run the interactive visibility confirmation command before review.`)
            : (isAr
                ? `تعذّر إثبات ظهور نافذة Chrome على شاشتك (${session.window_visibility}). لا تضغط Submit عميانيًا؛ افتح الرابط في متصفحك أو أعد تشغيل Chrome من Terminal تفاعلي.`
                : `Cannot prove Chrome is visible on your desktop (${session.window_visibility}). Do not submit blindly; open the URL in your browser or relaunch Chrome from an interactive terminal.`)),
      command: visibleReady
        ? null
        : { shell: shellName, cwd, run: isOsUnconfirmed ? confirmVisibleCmd : loginCmd, keep_terminal_open: false },
      expected_success: isAr
        ? 'ظهور رسالة تأكيد التقديم (Receipt) في الصفحة بعد مراجعتك وموافقتك.'
        : 'Visible ATS submission receipt after your review and explicit approval.',
      how_to_find_and_verify_window: finderTips,
      what_not_to_do: isAr
        ? ['أي تعديل في حقول الفورم بعد إصدار موافقة approve-submit يبطل الموافقة تلقائياً (Form Drift Protection).', 'لا تُغلق نافذة Chrome قبل حفظ إثبات التقديم.']
        : ['Any form edit after issuing approve-submit automatically invalidates the approval token (Form Drift Protection).', 'Do not close Chrome before recording the receipt.'],
      troubleshooting,
      alternatives: ['manual_guided'],
    };
  }

  // Case B: Visible local Chrome confirmed ready (or interactive desktop ready for initial launch)
  if (resolution.case_id === 'B_LOCAL_VISIBLE_READY') {
    const alreadyConnected = session.cdp_connected && session.window_visibility === 'visible_confirmed';
    return {
      schema_version: 1,
      language,
      stage: safeStage,
      case_id: 'B_LOCAL_VISIBLE_READY',
      environment_status: alreadyConnected ? 'visible_chrome_connected_and_verified' : 'interactive_desktop_ready_for_visible_launch',
      selected_mode: 'local_visible',
      user_action_required: false,
      can_continue_automation: true,
      can_enter_user_review: alreadyConnected,
      can_submit: false,
      can_safely_continue: alreadyConnected,
      next_action: alreadyConnected
        ? (isAr
            ? `متصل بالفعل بنافذة Chrome الظاهرة والمؤكدة على المنفذ ${port}. يمكنك المتابعة مباشرة للمراجعة.`
            : `Already connected to the user-confirmed visible Chrome window on port ${port}. Proceed directly to review.`)
        : (isAr
            ? 'البيئة التفاعلية جاهزة لتشغيل Chrome المحلي؛ سيتولى الأيجنت فتحه ثم يطلب منك تأكيد رؤيته قبل أي مراجعة بشرية.'
            : 'Interactive desktop is ready to launch local Chrome; the agent will open it and then require your interactive visibility confirmation before human review.'),
      command: null,
      expected_success: isAr
        ? `اتصال CDP نشط على 127.0.0.1:${port} مع تأكيد تفاعلي لظهور النافذة.`
        : `Active CDP session on 127.0.0.1:${port} with interactive user visibility confirmation.`,
      how_to_find_and_verify_window: finderTips,
      what_not_to_do: isAr
        ? ['لا تستخدم بروفايل Chrome الشخصي؛ التزم ببروفايل workspace/.chrome-profile المعزول.']
        : ['Do not switch to your personal Chrome profile; stay on the isolated workspace/.chrome-profile.'],
      troubleshooting,
      alternatives: ['manual_guided'],
    };
  }

  // Case C: Remote / Cloud Browser
  if (resolution.case_id === 'C_REMOTE_CLOUD_BROWSER') {
    const hasScreenshots = host.screenshots === 'supported';
    const hasUpload = host.file_upload === 'supported';
    const activeRemote = session.remote_cloud === true;
    return {
      schema_version: 1,
      language,
      stage: safeStage,
      case_id: 'C_REMOTE_CLOUD_BROWSER',
      environment_status: activeRemote ? 'remote_cloud_browser_active' : 'remote_browser_declared_no_active_session',
      selected_mode: 'remote_browser',
      user_action_required: !activeRemote,
      can_continue_automation: activeRemote,
      can_enter_user_review: activeRemote,
      can_submit: false,
      can_safely_continue: activeRemote,
      next_action: activeRemote
        ? (isAr
            ? `سيعمل الأيجنت عبر متصفح سحابي بعيد (ليس نافذة على جهازك). ${hasScreenshots ? 'سيعرض لك Preview/Screenshot قبل أي موافقة.' : 'لقطات الشاشة غير مدعومة، لذا سيعرض لك جدول الحقول النصي للمراجعة.'}${!hasUpload ? ' تنبيه: رفع الملفات غير مدعوم هنا، لذا جهّز خطة رفع يدوي للـ CV.' : ''}`
            : `The agent will operate an active remote/cloud browser (no local window on your machine). ${hasScreenshots ? 'A preview/screenshot will be shown before approval.' : 'Screenshots are unavailable; a structured field read-back will be shown instead.'}${!hasUpload ? ' Note: automated file upload is unsupported—prepare manual resume upload.' : ''}`)
        : (isAr
            ? 'أعلن الـ Host دعم متصفح سحابي (declared_unverified) لكن لا توجد جلسة Remote فعلية نشطة حالياً. تحقق من بدء جلسة Remote حقيقية أو استخدم الوضع اليدوي الموّجه.'
            : 'Host declared remote_browser support (declared_unverified), but no active remote browser session is established yet. Verify an active remote session or fall back to guided manual mode.'),
      command: null,
      expected_success: isAr
        ? 'تجهيز الفورم عن بُعد وعرض حالة المراجعة قبل أي Submit.'
        : 'Remote form prepared and review state presented prior to any submission.',
      how_to_find_and_verify_window: isAr
        ? ['لا توجد نافذة Chrome محلية على جهازك في وضع المتصفح السحابي؛ اعتمد على المعاينة وتقرير الحقول.']
        : ['There is no local Chrome window in remote/cloud browser mode; rely on the preview and field summary.'],
      what_not_to_do: isAr
        ? ['لا تبحث عن نافذة Chrome في شريط المهام.', 'لا تشارك كلمات مرور في الشات أو Notion؛ استخدم الـ Vault أو التقديم اليدوي للمواقع الحساسة.']
        : ['Do not search your local taskbar for Chrome.', 'Never paste passwords into chat or Notion; use a secure vault or manual local apply for sensitive logins.'],
      troubleshooting,
      alternatives: ['manual_guided'],
    };
  }

  // Case D: CLI/Terminal available, but no host browser tool
  if (resolution.case_id === 'D_CLI_ONLY_NO_BROWSER_TOOL') {
    const canUseLocalCdp = machine.local_browser_launch === 'supported';
    return {
      schema_version: 1,
      language,
      stage: safeStage,
      case_id: 'D_CLI_ONLY_NO_BROWSER_TOOL',
      environment_status: canUseLocalCdp ? 'cli_available_without_host_browser_tool' : 'cli_available_without_local_browser',
      selected_mode: resolution.selected_mode,
      user_action_required: true,
      can_continue_automation: true,
      can_enter_user_review: false,
      can_submit: false,
      can_safely_continue: false,
      next_action: canUseLocalCdp
        ? (isAr
            ? 'الأيجنت لا يمتلك أداة Browser مدمجة، لكنه يستطيع التحكم عبر Veycraft CLI. افتح Terminal تفاعلي وشغّل أمر Chrome المعزول ثم أكّد ظهوره.'
            : 'This agent has no built-in browser tool, but can drive Chrome via Veycraft CLI. Open an interactive terminal, launch the isolated Chrome window, and confirm visibility.')
        : (isAr
            ? 'لا يوجد متصفح Chrome/Edge محلي على الجهاز. سيجهّز Veycraft الـ CV والإجابات محلياً وتقوم أنت بالرفع والتقديم يدوياً.'
            : 'No local Chrome/Edge binary was found. Veycraft will prepare your tailored PDF CV and form answers locally for manual browser submission.'),
      command: canUseLocalCdp && cfg.guidance.show_commands
        ? { shell: shellName, cwd, run: loginCmd, keep_terminal_open: false }
        : null,
      expected_success: canUseLocalCdp
        ? (isAr
            ? `ظهور نافذة Chrome معزولة على المنفذ ${port} ونتيجة JSON فيها ok: true.`
            : `Visible isolated Chrome window on port ${port} with JSON output ok: true.`)
        : (isAr
            ? 'توليد ملف PDF CV محلي مُتحقَّق منه + قائمة إجابات جاهزة للنسخ.'
            : 'Validated local PDF CV and ready-to-paste screening answers generated.'),
      how_to_find_and_verify_window: canUseLocalCdp ? finderTips : (isAr ? ['افتح رابط الوظيفة في متصفحك المعتاد.'] : ['Open the job URL in your regular browser.']),
      what_not_to_do: isAr
        ? ['لا تتوقع من الأيجنت تقديم الطلب تلقائياً بدون متصفح متصل وموافقتك.']
        : ['Do not expect the agent to submit applications without a connected browser and your explicit approval.'],
      troubleshooting,
      alternatives: ['manual_guided'],
    };
  }

  // Case E: No Terminal & No Browser (e.g. pure Web Chat)
  if (resolution.case_id === 'E_NO_TERMINAL_NO_BROWSER_MANUAL') {
    return {
      schema_version: 1,
      language,
      stage: safeStage,
      case_id: 'E_NO_TERMINAL_NO_BROWSER_MANUAL',
      environment_status: 'no_terminal_and_no_browser_available',
      selected_mode: resolution.selected_mode,
      user_action_required: true,
      can_continue_automation: false,
      can_enter_user_review: true,
      can_submit: false,
      can_safely_continue: true,
      next_action: isAr
        ? 'هذه البيئة لا تدعم تشغيل Terminal أو التحكم في متصفح. سأجهّز لك الـ CV المخصص، وتحليل الوصف، والإجابات الجاهزة لتقوم بالتقديم يدوياً في متصفحك.'
        : 'This host cannot run terminal commands or control a browser. I will prepare your tailored CV content, JD analysis, and grounded form answers for manual submission in your browser.',
      command: null,
      expected_success: isAr
        ? 'استلام خطة التقديم المخصصة والإجابات الجاهزة ثم التقديم اليدوي وتسجيل النتيجة.'
        : 'Receiving tailored application materials and answers, then submitting manually and recording the receipt.',
      how_to_find_and_verify_window: isAr
        ? ['استخدم متصفحك الشخصي مباشرة لفتح رابط الوظيفة ورفع الـ CV.']
        : ['Use your own browser directly to open the job link and upload your resume.'],
      what_not_to_do: isAr
        ? ['لا تشارك كلمات مرور أو كوكيز داخل الشات.', 'لا تفترض أن الأيجنت قام برفع ملفات أو تقديم أي طلب.']
        : ['Never paste passwords or session cookies into chat.', 'Do not assume the agent uploaded files or submitted any application.'],
      troubleshooting,
      alternatives: ['manual_guided'],
    };
  }

  // Case F: Host capabilities unknown (refuse to guess!)
  if (resolution.case_id === 'F_UNKNOWN_HOST_CAPABILITIES') {
    const winBgHintAr = machine.os === 'win32' && machine.is_background_shell
      ? ` تنبيه: هذه الجلسة تعمل داخل Background Shell على Windows ولا تستطيع إظهار Chrome تلقائياً؛ لتشغيل متصفح ظاهر افتح ${shellName} في "${cwd}" وشغّل الأمر أدناه.`
      : '';
    const winBgHintEn = machine.os === 'win32' && machine.is_background_shell
      ? ` Note: this command is running inside a Windows background shell that cannot surface Chrome visibly; to open a visible window, open ${shellName} in "${cwd}" and run the command below.`
      : '';
    return {
      schema_version: 1,
      language,
      stage: safeStage,
      case_id: 'F_UNKNOWN_HOST_CAPABILITIES',
      environment_status: machine.os === 'win32' && machine.is_background_shell
        ? 'host_capabilities_unknown_windows_background_shell'
        : 'host_capabilities_unknown_not_verified',
      selected_mode: resolution.selected_mode,
      user_action_required: true,
      can_continue_automation: false,
      can_enter_user_review: false,
      can_submit: false,
      can_safely_continue: false,
      next_action: isAr
        ? `قدرات بيئة الـ AI Host غير مُعلنة (unknown). لن أفترض وجود تحكم بالمتصفح أو Terminal؛ أخبرني هل تستطيع تشغيل Terminal محلي أم سنعمل بالوضع اليدوي الموّجه.${winBgHintAr}`
        : `AI Host capabilities are unspecified (unknown). Refusing to assume browser or terminal control; confirm whether you can run a local terminal command or prefer guided manual mode.${winBgHintEn}`,
      command: machine.local_browser_launch === 'supported' && cfg.guidance.show_commands
        ? { shell: shellName, cwd, run: loginCmd, keep_terminal_open: false }
        : null,
      expected_success: isAr
        ? 'تأكيد قدرات البيئة الفعلية أو فتح نافذة Chrome محلية على 127.0.0.1 قبل بدء أي أتمتة.'
        : 'Confirmed host capabilities or a verified local Chrome session on 127.0.0.1 before automation starts.',
      how_to_find_and_verify_window: finderTips,
      what_not_to_do: isAr
        ? ['لا تفترض أن المتصفح ظاهر أو متصل قبل التحقق الفعلي.']
        : ['Do not assume the browser is visible or connected before live verification.'],
      troubleshooting,
      alternatives: ['manual_guided', 'local_visible'],
    };
  }

  // Case A (default): Local CLI/CDP available, but shell is hidden/background or window visibility is unconfirmed.
  const isOsUnconfirmed = session.cdp_connected && session.window_visibility === 'os_window_unconfirmed';
  const canPrepInBackground = Boolean(session.cdp_connected || machine.local_browser_launch === 'supported');
  return {
    schema_version: 1,
    language,
    stage: safeStage,
    case_id: 'A_LOCAL_CLI_HIDDEN_WINDOW',
    environment_status: isOsUnconfirmed
      ? 'cdp_connected_os_window_unconfirmed'
      : (session.cdp_connected
          ? `cdp_connected_but_window_${session.window_visibility}`
          : 'local_cdp_ready_needs_user_visible_launch'),
    selected_mode: resolution.selected_mode,
    user_action_required: true,
    can_continue_automation: canPrepInBackground,
    can_enter_user_review: false,
    can_submit: false,
    can_safely_continue: false,
    next_action: isOsUnconfirmed
      ? (isAr
          ? `متصل بـ Chrome على المنفذ ${port} وتم رصد نافذة من نظام التشغيل، لكن المستخدم لم يؤكد رؤيتها بعد (os_window_unconfirmed). يمكن متابعة التحضير الآمن، لكن قبل أي مراجعة بشرية شغّل الأمر التفاعلي أدناه لتأكيد الرؤية.`
          : `Connected to Chrome on port ${port} with an OS window detected, but user visibility is not yet confirmed (os_window_unconfirmed). Safe background prep may continue, but run the interactive command below before human review.`)
      : (isAr
          ? `افتح ${shellName} في المجلد "${cwd}" وشغّل الأمر أدناه لفتح Chrome ظاهرًا على المنفذ ${port}، ثم أكّد لي ظهور النافذة قبل المراجعة البشرية.`
          : `Open ${shellName} in "${cwd}" and run the command below to launch a visible Chrome window on port ${port}, then confirm visibility interactively before human review.`),
    command: cfg.guidance.show_commands
      ? { shell: shellName, cwd, run: isOsUnconfirmed ? confirmVisibleCmd : loginCmd, keep_terminal_open: false }
      : null,
    expected_success: isOsUnconfirmed
      ? (isAr
          ? `إنشاء إيصال تأكيد رؤية قصير العمر مرتبط بالجلسة والتبويب على المنفذ ${port} وتحوّل window_visibility إلى visible_confirmed.`
          : `Short-lived session-bound visibility confirmation receipt recorded for port ${port} and window_visibility upgraded to visible_confirmed.`)
      : (isAr
          ? `ظهور نافذة Chrome جديدة بعنوان Example Domain وخروج JSON يحتوي "ok": true و"port": ${port}.`
          : `A visible Chrome window showing Example Domain and JSON output containing "ok": true and "port": ${port}.`),
    how_to_find_and_verify_window: finderTips,
    what_not_to_do: isAr
      ? [
          'لا تشغّل الأمر داخل Background Shell غير مرئي.',
          'لا تغلق نافذة Chrome أثناء عمل الأيجنت.',
          'لا تفتح رابط الوظيفة في متصفحك الشخصي؛ الأيجنت يتحكم فقط في بروفايل workspace/.chrome-profile المعزول.',
        ]
      : [
          'Do not run the launch command inside a hidden background shell.',
          'Do not close the Chrome window while the agent is preparing forms.',
          'Do not open the job in your personal Chrome profile; the agent only connects to the isolated workspace/.chrome-profile.',
        ],
    troubleshooting,
    alternatives: ['manual_guided'],
  };
}

export function validateCapabilityContract(contract) {
  const errors = [];
  if (!isObj(contract)) return { ok: false, errors: ['Contract must be an object.'] };
  if (contract.schema_version !== CAPABILITY_CONTRACT_VERSION) errors.push('Invalid schema_version.');

  if (!isObj(contract.host_capabilities)) {
    errors.push('Missing host_capabilities.');
  } else {
    if (!['declared_unverified', 'unverified_unknown'].includes(contract.host_capabilities.verification_status)) {
      errors.push(`Invalid host_capabilities.verification_status: ${contract.host_capabilities.verification_status}`);
    }
    for (const k of HOST_CAPABILITY_KEYS) {
      if (!CAPABILITY_STATES.includes(contract.host_capabilities[k])) {
        errors.push(`Invalid host_capabilities.${k}: ${contract.host_capabilities[k]}`);
      }
    }
  }

  if (!isObj(contract.machine_capabilities)) {
    errors.push('Missing machine_capabilities.');
  } else {
    if (typeof contract.machine_capabilities.os !== 'string') errors.push('Invalid machine_capabilities.os.');
    if (!CAPABILITY_STATES.includes(contract.machine_capabilities.desktop_session_visible)) {
      errors.push('Invalid machine_capabilities.desktop_session_visible.');
    }
    if (!CAPABILITY_STATES.includes(contract.machine_capabilities.local_browser_launch)) {
      errors.push('Invalid machine_capabilities.local_browser_launch.');
    }
  }

  if (!isObj(contract.browser_session)) {
    errors.push('Missing browser_session.');
  } else {
    const bs = contract.browser_session;
    if (bs.cdp_host !== '127.0.0.1') errors.push('browser_session.cdp_host must be locked to 127.0.0.1.');
    if (!WINDOW_VISIBILITY_STATES.includes(bs.window_visibility)) errors.push('Invalid browser_session.window_visibility.');
    if (!OS_VISIBILITY_EVIDENCE.includes(bs.os_visibility_evidence)) errors.push('Invalid browser_session.os_visibility_evidence.');
    // Enforce honesty invariant: visible_confirmed strictly requires cdp_connected AND explicit user_confirmed_visible === true.
    if (bs.window_visibility === 'visible_confirmed') {
      const hasEvidence = bs.cdp_connected === true && bs.user_confirmed_visible === true;
      if (!hasEvidence) {
        errors.push('Visibility honesty violation: visible_confirmed requires cdp_connected === true AND explicit user_confirmed_visible === true.');
      }
    }
    if (typeof bs.remote_cloud !== 'boolean') {
      errors.push('Invalid browser_session.remote_cloud.');
    }
    if (bs.os_window_detected !== null && typeof bs.os_window_detected !== 'boolean') {
      errors.push('Invalid browser_session.os_window_detected.');
    }
    if (bs.window_foreground !== null && typeof bs.window_foreground !== 'boolean') {
      errors.push('Invalid browser_session.window_foreground.');
    }
  }

  if (!isObj(contract.security_invariants)) {
    errors.push('Missing security_invariants.');
  } else {
    const sec = contract.security_invariants;
    if (sec.approval_mode !== 'approve_before_submit') errors.push('security_invariants.approval_mode must be approve_before_submit.');
    if (sec.per_application_approval !== true) errors.push('security_invariants.per_application_approval must be true.');
    if (sec.autopilot_allowed !== false) errors.push('security_invariants.autopilot_allowed must be false.');
    if (sec.cdp_host_locked !== '127.0.0.1') errors.push('security_invariants.cdp_host_locked must be 127.0.0.1.');
  }

  if (!isObj(contract.resolution) || !GUIDANCE_CASES.includes(contract.resolution.case_id) || !EXECUTION_MODES.includes(contract.resolution.selected_mode)) {
    errors.push('Invalid resolution block.');
  }

  return { ok: errors.length === 0, errors };
}

export function validateUserGuidanceContract(guidance) {
  const errors = [];
  if (!isObj(guidance)) return { ok: false, errors: ['Guidance must be an object.'] };
  if (guidance.schema_version !== 1) errors.push('Invalid guidance schema_version.');
  if (!VALID_LANGUAGES.has(guidance.language)) errors.push('Invalid guidance language.');
  if (!VALID_STAGES.has(guidance.stage)) errors.push('Invalid guidance stage.');
  if (!GUIDANCE_CASES.includes(guidance.case_id)) errors.push('Invalid guidance case_id.');
  if (!EXECUTION_MODES.includes(guidance.selected_mode)) errors.push('Invalid guidance selected_mode.');
  if (typeof guidance.user_action_required !== 'boolean') errors.push('Missing boolean user_action_required.');
  if (typeof guidance.can_continue_automation !== 'boolean') errors.push('Missing boolean can_continue_automation.');
  if (typeof guidance.can_enter_user_review !== 'boolean') errors.push('Missing boolean can_enter_user_review.');
  if (guidance.can_submit !== false) errors.push('Guidance invariant violation: can_submit must always be false.');
  if (typeof guidance.can_safely_continue !== 'boolean') errors.push('Missing boolean can_safely_continue.');
  if (typeof guidance.next_action !== 'string' || !guidance.next_action.trim()) errors.push('Missing next_action.');
  if (!Array.isArray(guidance.how_to_find_and_verify_window)) errors.push('Missing how_to_find_and_verify_window array.');
  if (!Array.isArray(guidance.what_not_to_do)) errors.push('Missing what_not_to_do array.');
  if (!isObj(guidance.troubleshooting)) errors.push('Missing troubleshooting object.');
  if (!Array.isArray(guidance.alternatives)) errors.push('Missing alternatives array.');
  return { ok: errors.length === 0, errors };
}

/**
 * Top-level Universal Runtime Evaluator combining all 3 layers + config + guidance.
 */
export function evaluateUniversalRuntime({
  root = process.cwd(),
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  stdinIsTTY = Boolean(process.stdin?.isTTY),
  stdoutIsTTY = Boolean(process.stdout?.isTTY),
  detectBrowserImpl = detectHeadlessBrowser,
  inspectProfileImpl = inspectChromeProfileState,
  hostCapabilities = null,
  browserSessionInput = null,
  runtimeConfigPath = null,
  runtimeConfigOverrides = null,
  stage = 'startup',
  lang = null,
  failureReason = null,
  jobContext = null,
  installMode = null,
  hasLocalCliImpl = null,
} = {}) {
  const hostCaps = normalizeHostCapabilities(hostCapabilities);
  const machineCaps = detectMachineCapabilities({
    root,
    home,
    env,
    platform,
    arch,
    stdinIsTTY,
    stdoutIsTTY,
    detectBrowserImpl,
    inspectProfileImpl,
  });
  const runtimeCfg = loadRuntimeConfig(root, {
    runtimeConfigPath,
    overrides: runtimeConfigOverrides,
  });

  const bsIn = isObj(browserSessionInput) ? browserSessionInput : {};
  const browserSession = evaluateBrowserSessionState({
    cdpConnected: Boolean(bsIn.cdpConnected),
    port: bsIn.port ?? runtimeCfg.browser.cdp_port,
    profileDir: bsIn.profileDir ?? machineCaps.isolated_profile_dir,
    activeTarget: bsIn.activeTarget ?? null,
    browserSessionId: bsIn.browserSessionId ?? null,
    visibilityReceiptStatus: bsIn.visibilityReceiptStatus ?? 'not_checked',
    osVisibilityEvidence: bsIn.osVisibilityEvidence ?? 'unknown',
    osWindowDetected: typeof bsIn.osWindowDetected === 'boolean' ? bsIn.osWindowDetected : null,
    windowForeground: typeof bsIn.windowForeground === 'boolean' ? bsIn.windowForeground : null,
    windowId: Number.isInteger(bsIn.windowId) ? bsIn.windowId : null,
    boundsApplied: Boolean(bsIn.boundsApplied),
    userConfirmedVisible: bsIn.userConfirmedVisible ?? null,
    launchedBy: bsIn.launchedBy ?? null,
    // Strict Layer 3 boundary: NEVER let declared host_capabilities.remote_browser fabricate an active remote session.
    isRemoteBrowser: Boolean(bsIn.isRemoteBrowser),
    isBackgroundShell: machineCaps.is_background_shell,
    desktopSessionVisible: machineCaps.desktop_session_visible,
  });

  const resolution = resolveEffectiveExecutionMode({
    hostCapabilities: hostCaps,
    machineCapabilities: machineCaps,
    browserSession,
    runtimeConfig: runtimeCfg,
  });

  const contract = {
    schema_version: CAPABILITY_CONTRACT_VERSION,
    evaluated_at: new Date().toISOString(),
    host_capabilities: hostCaps,
    machine_capabilities: machineCaps,
    browser_session: browserSession,
    runtime_config: runtimeCfg,
    resolution,
    security_invariants: { ...IMMUTABLE_SECURITY_INVARIANTS },
  };

  contract.guidance = buildUserGuidance({
    capabilityContract: contract,
    stage,
    lang,
    failureReason,
    jobContext,
    installMode,
    hasLocalCliImpl,
  });

  return contract;
}

function defaultLocalCdpHttpGet(port, endpointPath, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: endpointPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 512 * 1024) {
            req.destroy(new Error('CDP probe response exceeded size limit'));
          }
        });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body });
        });
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error(`CDP probe timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Read-only local CDP probe on 127.0.0.1:<port>.
 * NEVER launches Chrome, NEVER mutates tabs, and distinguishes:
 *   - connected
 *   - not_running (ECONNREFUSED)
 *   - port_busy_non_cdp (HTTP response that is not Chrome DevTools Protocol JSON)
 *   - connection_failed (timeout / reset / unexpected error)
 */
export function deriveBrowserSessionIdentity(versionObj) {
  if (!isObj(versionObj)) return null;
  const wsUrl = typeof versionObj.webSocketDebuggerUrl === 'string' ? versionObj.webSocketDebuggerUrl.trim() : '';
  if (wsUrl) {
    const match = wsUrl.match(/\/devtools\/browser\/([^/?#]+)$/i);
    if (match && match[1]) return `cdp-browser:${match[1]}`;
    return `cdp-ws:${crypto.createHash('sha256').update(wsUrl).digest('hex').slice(0, 24)}`;
  }
  const browser = typeof versionObj.Browser === 'string' ? versionObj.Browser.trim() : '';
  if (!browser) return null;
  return `cdp-ver:${crypto.createHash('sha256').update(browser).digest('hex').slice(0, 24)}`;
}

function extractSafeOrigin(url) {
  if (!url || !/^https?:\/\//i.test(String(url))) return null;
  try {
    const u = new URL(String(url));
    return u.origin && u.origin !== 'null' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Persists a short-lived, session-bound Visibility Confirmation Receipt inside `workspace/.chrome-profile`.
 * Strictly separate from Submit Approval Tokens (`logs/submit-approvals.json`).
 * Note on OS trust boundaries:
 *   - POSIX: mode 0o600 restricts to OS user; Windows NTFS relies on user-session ACL boundary.
 *   - Interactive TTY proves local terminal interaction, NOT cryptographic human identity against a full-control local process.
 */
export function writeVisibilityReceipt(profileDir, {
  port,
  browserSessionId,
  targetId,
  tabTitle = '',
  tabUrl = null,
  ttlMs = DEFAULT_VISIBILITY_RECEIPT_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  if (!profileDir || !Number.isInteger(port) || !browserSessionId || !targetId) {
    throw new Error('writeVisibilityReceipt requires profileDir, integer port, browserSessionId, and targetId.');
  }
  const clampedTtl = Math.max(1000, Math.min(Number(ttlMs) || DEFAULT_VISIBILITY_RECEIPT_TTL_MS, MAX_VISIBILITY_RECEIPT_TTL_MS));
  const confirmedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + clampedTtl).toISOString();
  const receipt = {
    receipt_type: 'visibility_confirmation',
    schema_version: 1,
    receipt_id: crypto.randomBytes(16).toString('hex'),
    port,
    browser_session_id: String(browserSessionId).trim(),
    target_id: String(targetId).trim(),
    tab_title: String(tabTitle || '').slice(0, 160),
    tab_origin: extractSafeOrigin(tabUrl),
    confirmed_via: 'interactive_tty',
    confirmed_at: confirmedAt,
    expires_at: expiresAt,
  };
  const resolvedDir = path.resolve(profileDir);
  const receiptPath = path.join(resolvedDir, VISIBILITY_RECEIPT_FILENAME);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  refuseSymlink(receiptPath, resolvedDir);
  writeAtomic(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, boundary: resolvedDir });
  try { fs.chmodSync(receiptPath, 0o600); } catch { /* non-fatal; no-op on Windows NTFS */ }
  return { receipt, path: receiptPath };
}

/**
 * Verifies a stored Visibility Confirmation Receipt against live CDP session identity, port, target_id, and TTL.
 */
export function readAndVerifyVisibilityReceipt(profileDir, {
  port,
  browserSessionId,
  targetId,
  nowMs = Date.now(),
} = {}) {
  if (!profileDir) return { valid: false, status: 'missing', receipt: null };
  const resolvedDir = path.resolve(profileDir);
  const receiptPath = path.join(resolvedDir, VISIBILITY_RECEIPT_FILENAME);
  if (!fs.existsSync(receiptPath)) {
    return { valid: false, status: 'missing', receipt: null };
  }
  try {
    refuseSymlink(receiptPath, resolvedDir);
    const raw = fs.readFileSync(receiptPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !isObj(parsed) ||
      parsed.receipt_type !== 'visibility_confirmation' ||
      parsed.confirmed_via !== 'interactive_tty' ||
      typeof parsed.browser_session_id !== 'string' ||
      !parsed.browser_session_id.trim() ||
      typeof parsed.target_id !== 'string' ||
      !parsed.target_id.trim() ||
      !Number.isInteger(parsed.port)
    ) {
      return { valid: false, status: 'corrupt', receipt: null };
    }
    const expiresMs = Date.parse(String(parsed.expires_at || ''));
    const confirmedMs = Date.parse(String(parsed.confirmed_at || ''));
    if (!Number.isFinite(expiresMs) || !Number.isFinite(confirmedMs) || expiresMs <= nowMs || confirmedMs > nowMs + 5000) {
      return { valid: false, status: 'expired', receipt: parsed };
    }
    if (parsed.port !== port) {
      return { valid: false, status: 'port_mismatch', receipt: parsed };
    }
    if (!browserSessionId || parsed.browser_session_id !== String(browserSessionId).trim()) {
      return { valid: false, status: 'session_mismatch', receipt: parsed };
    }
    if (!targetId || parsed.target_id !== String(targetId).trim()) {
      return { valid: false, status: 'target_mismatch', receipt: parsed };
    }
    return { valid: true, status: 'valid', receipt: parsed };
  } catch {
    return { valid: false, status: 'corrupt', receipt: null };
  }
}

export async function probeLocalCdpSession({
  port = 9223,
  timeoutMs = 1500,
  httpRequestImpl = defaultLocalCdpHttpGet,
} = {}) {
  const safePort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 9223;
  try {
    const verRes = await httpRequestImpl(safePort, '/json/version', timeoutMs);
    if (!verRes || verRes.status < 200 || verRes.status >= 300) {
      return {
        status: 'port_busy_non_cdp',
        cdp_connected: false,
        port: safePort,
        browser: null,
        browser_session_id: null,
        tabs_count: 0,
        active_target: null,
        failure_reason: `Port ${safePort} responded with HTTP ${verRes?.status ?? 0} (not an active Chrome CDP endpoint).`,
      };
    }
    let version = null;
    try {
      version = JSON.parse(String(verRes.body || ''));
    } catch {
      version = null;
    }
    if (!isObj(version) || (!version.Browser && !version.webSocketDebuggerUrl)) {
      return {
        status: 'port_busy_non_cdp',
        cdp_connected: false,
        port: safePort,
        browser: null,
        browser_session_id: null,
        tabs_count: 0,
        active_target: null,
        failure_reason: `Port ${safePort} is occupied by a non-CDP HTTP service.`,
      };
    }

    let tabs = [];
    try {
      const listRes = await httpRequestImpl(safePort, '/json/list', timeoutMs);
      if (listRes && listRes.status >= 200 && listRes.status < 300) {
        const parsed = JSON.parse(String(listRes.body || '[]'));
        if (Array.isArray(parsed)) {
          tabs = parsed.filter(t => isObj(t) && t.type === 'page');
        }
      }
    } catch {
      tabs = [];
    }

    const active = tabs[0] || null;
    return {
      status: 'connected',
      cdp_connected: true,
      port: safePort,
      browser: typeof version.Browser === 'string' ? version.Browser : 'Chromium',
      browser_session_id: deriveBrowserSessionIdentity(version),
      tabs_count: tabs.length,
      active_target: active
        ? {
            target_id: typeof active.id === 'string' ? active.id : null,
            title: typeof active.title === 'string' ? active.title : null,
            url: typeof active.url === 'string' ? active.url : null,
          }
        : null,
      failure_reason: null,
    };
  } catch (err) {
    const code = String(err?.code || '');
    if (code === 'ECONNREFUSED') {
      return {
        status: 'not_running',
        cdp_connected: false,
        port: safePort,
        browser: null,
        browser_session_id: null,
        tabs_count: 0,
        active_target: null,
        failure_reason: null,
      };
    }
    return {
      status: 'connection_failed',
      cdp_connected: false,
      port: safePort,
      browser: null,
      browser_session_id: null,
      tabs_count: 0,
      active_target: null,
      failure_reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseRuntimeCliArgs(argv = []) {
  const out = {
    subcommand: 'inspect',
    json: false,
    help: false,
    port: null,
    stage: 'startup',
    lang: null,
    hostJson: null,
    installMode: null,
    remote: false,
    noProbe: false,
    ttlMs: DEFAULT_VISIBILITY_RECEIPT_TTL_MS,
    error: null,
    blockedBy: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (i === 0 && a === 'confirm-visible') {
      out.subcommand = 'confirm-visible';
      continue;
    }
    if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--no-probe') out.noProbe = true;
    else if (a === '--remote') out.remote = true;
    else if (a === '--user-confirmed-visible' || a.startsWith('--user-confirmed-visible=')) {
      out.blockedBy = 'spoofable_flag_removed';
      out.error = 'Option --user-confirmed-visible is disabled for security: visibility confirmation cannot be passed as a CLI flag or agent argument. Run `veycraft runtime confirm-visible --port <port>` in an interactive terminal.';
    } else if (a === '--port') {
      const raw = argv[++i];
      const val = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(val) || val < 1024 || val > 65535) out.error = '--port requires an integer between 1024 and 65535.';
      else out.port = val;
    } else if (a.startsWith('--port=')) {
      const raw = a.slice(7);
      const val = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(val) || val < 1024 || val > 65535) out.error = '--port= requires an integer between 1024 and 65535.';
      else out.port = val;
    } else if (a === '--ttl-ms') {
      const raw = argv[++i];
      const val = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(val) || val < 1000 || val > MAX_VISIBILITY_RECEIPT_TTL_MS) {
        out.error = `--ttl-ms requires an integer between 1000 and ${MAX_VISIBILITY_RECEIPT_TTL_MS}.`;
      } else {
        out.ttlMs = val;
      }
    } else if (a.startsWith('--ttl-ms=')) {
      const raw = a.slice(9);
      const val = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(val) || val < 1000 || val > MAX_VISIBILITY_RECEIPT_TTL_MS) {
        out.error = `--ttl-ms= requires an integer between 1000 and ${MAX_VISIBILITY_RECEIPT_TTL_MS}.`;
      } else {
        out.ttlMs = val;
      }
    } else if (a === '--stage') {
      const val = argv[++i];
      if (!VALID_STAGES.has(val)) out.error = `--stage requires one of: ${[...VALID_STAGES].join(', ')}.`;
      else out.stage = val;
    } else if (a.startsWith('--stage=')) {
      const val = a.slice(8);
      if (!VALID_STAGES.has(val)) out.error = `--stage= requires one of: ${[...VALID_STAGES].join(', ')}.`;
      else out.stage = val;
    } else if (a === '--lang') {
      const val = argv[++i];
      if (!VALID_LANGUAGES.has(val)) out.error = '--lang requires "en" or "ar".';
      else out.lang = val;
    } else if (a.startsWith('--lang=')) {
      const val = a.slice(7);
      if (!VALID_LANGUAGES.has(val)) out.error = '--lang= requires "en" or "ar".';
      else out.lang = val;
    } else if (a === '--install-mode') {
      const val = argv[++i];
      if (!['local_repo', 'global_cli', 'npx'].includes(val)) out.error = '--install-mode requires local_repo, global_cli, or npx.';
      else out.installMode = val;
    } else if (a.startsWith('--install-mode=')) {
      const val = a.slice(15);
      if (!['local_repo', 'global_cli', 'npx'].includes(val)) out.error = '--install-mode= requires local_repo, global_cli, or npx.';
      else out.installMode = val;
    } else if (a === '--host-json') {
      const raw = argv[++i];
      if (!raw) out.error = '--host-json requires a JSON object string.';
      else {
        try {
          const parsed = JSON.parse(raw);
          if (!isObj(parsed)) out.error = '--host-json must be a JSON object.';
          else out.hostJson = parsed;
        } catch {
          out.error = '--host-json is not valid JSON.';
        }
      }
    } else if (a.startsWith('--host-json=')) {
      const raw = a.slice(12);
      try {
        const parsed = JSON.parse(raw);
        if (!isObj(parsed)) out.error = '--host-json= must be a JSON object.';
        else out.hostJson = parsed;
      } catch {
        out.error = '--host-json= is not valid JSON.';
      }
    } else if (a.startsWith('-')) {
      out.error = `Unknown runtime option: ${a}. Run \`veycraft runtime --help\`.`;
    }
  }
  return out;
}

/**
 * Unified Runtime CLI (`veycraft runtime [confirm-visible] [--json] [--port 9223] [--stage ...] [--lang en|ar] [--host-json '...']`).
 * Read-only on inspect; `confirm-visible` requires a real local interactive TTY and writes a short-lived
 * session-bound receipt strictly separate from Submit Approval Tokens.
 */
export async function runRuntimeCli(root = process.cwd(), argv = [], di = {}) {
  const parsed = parseRuntimeCliArgs(argv);
  const json = Boolean(parsed.json || di.defaultJson);

  if (parsed.help) {
    const helpLines = [
      'Usage: veycraft runtime [confirm-visible] [options]',
      '',
      'Universal Agent & Browser Capability inspection, adaptive user guidance, and interactive visibility confirmation.',
      'Never launches Chrome, never guesses unknown AI Host capabilities, and never accepts spoofable visibility flags.',
      '',
      'Subcommands:',
      '  (default)                    Read-only capability & session inspection + adaptive guidance',
      '  confirm-visible              Interactive TTY-only user confirmation creating a short-lived session-bound receipt',
      '',
      'Options:',
      '  --port <1024-65535>          Local CDP port to probe on 127.0.0.1 (default: config/runtime.json or 9223)',
      '  --stage <name>               Guidance stage: startup | connect | form_review | blocked_fallback',
      '  --lang <en|ar>               Guidance language (default: config/runtime.json or en)',
      '  --host-json <json>           Explicit AI Host capabilities JSON (tagged declared_unverified; omitted -> unknown)',
      '  --install-mode <mode>        Command format override: local_repo | global_cli | npx',
      '  --remote                     Evaluate an active remote/cloud browser session',
      '  --no-probe                   Skip read-only 127.0.0.1:<port> CDP probe',
      '  --ttl-ms <1000-1800000>      Receipt TTL for confirm-visible (default: 900000 = 15 min)',
      '  --json                       Print machine-readable JSON output',
      '  --help, -h                   Show this help text',
    ];
    return {
      exitCode: 0,
      json,
      data: { ok: true, help: true, usage: helpLines.join('\n') },
      lines: helpLines,
    };
  }

  if (parsed.error) {
    return {
      exitCode: 1,
      json,
      data: {
        ok: false,
        ...(parsed.blockedBy ? { blocked_by: parsed.blockedBy } : {}),
        error: parsed.error,
      },
      lines: [parsed.error],
    };
  }

  const runtimeCfg = loadRuntimeConfig(root, {
    runtimeConfigPath: di.runtimeConfigPath || null,
    overrides: di.runtimeConfigOverrides || null,
  });
  const effectivePort = parsed.port ?? runtimeCfg.browser.cdp_port ?? 9223;
  const home = di.home ?? os.homedir();
  const env = di.env ?? process.env;
  const platform = di.platform ?? process.platform;
  const stdinStream = di.stdinStream || process.stdin;
  const stdoutStream = di.stdoutStream || process.stdout;
  const stdinIsTTY = di.stdinIsTTY !== undefined ? Boolean(di.stdinIsTTY) : Boolean(stdinStream?.isTTY);
  const stdoutIsTTY = di.stdoutIsTTY !== undefined ? Boolean(di.stdoutIsTTY) : Boolean(stdoutStream?.isTTY);
  const nowMs = typeof di.nowMs === 'number' ? di.nowMs : Date.now();
  const profileDir = di.profileDir || resolveCanonicalChromeProfileDir(root, { home });

  // Subcommand: `veycraft runtime confirm-visible` (strictly Interactive TTY only)
  if (parsed.subcommand === 'confirm-visible') {
    const isInteractiveTty = Boolean(stdinIsTTY && stdoutIsTTY);
    const isBg = detectBackgroundShell({ platform, env, isInteractiveTty });
    if (!isInteractiveTty || isBg) {
      const msg = 'Refusing confirm-visible: interactive local TTY is required (background shells and non-interactive agent runners cannot confirm user visibility).';
      return {
        exitCode: 1,
        json,
        data: { ok: false, confirmed: false, blocked_by: 'non_interactive_terminal', error: msg },
        lines: [msg],
      };
    }

    const liveProbe = await probeLocalCdpSession({
      port: effectivePort,
      timeoutMs: di.probeTimeoutMs || 1500,
      httpRequestImpl: di.httpRequestImpl || defaultLocalCdpHttpGet,
    });
    if (!liveProbe.cdp_connected || !liveProbe.browser_session_id || !liveProbe.active_target?.target_id) {
      const msg = `Cannot confirm visibility: no active Chrome CDP tab found on 127.0.0.1:${effectivePort} (status=${liveProbe.status}).`;
      return {
        exitCode: 1,
        json,
        data: { ok: false, confirmed: false, blocked_by: 'cdp_not_connected', probe: liveProbe, error: msg },
        lines: [msg],
      };
    }

    const promptSummary = [
      `Veycraft Visibility Confirmation (127.0.0.1:${effectivePort})`,
      `  Browser:    ${liveProbe.browser || 'Chromium'}`,
      `  Session ID: ${liveProbe.browser_session_id}`,
      `  Target ID:  ${liveProbe.active_target.target_id}`,
      `  Tab Title:  ${liveProbe.active_target.title || '(untitled)'}`,
      `  Tab URL:    ${liveProbe.active_target.url || '(unknown)'}`,
      'Type "YES" to confirm you personally see this Chrome window on your screen (anything else cancels): ',
    ].join('\n');

    let answer = '';
    if (typeof di.interactivePromptImpl === 'function') {
      answer = String(await di.interactivePromptImpl(promptSummary) ?? '').trim();
    } else {
      const rl = readline.createInterface({ input: stdinStream, output: stdoutStream });
      try {
        answer = String(await rl.question(promptSummary) ?? '').trim();
      } finally {
        rl.close();
      }
    }

    if (answer !== 'YES') {
      const msg = 'Visibility confirmation cancelled by user (expected exact "YES").';
      return {
        exitCode: 1,
        json,
        data: { ok: false, confirmed: false, blocked_by: 'user_cancelled', error: msg },
        lines: [msg],
      };
    }

    const written = writeVisibilityReceipt(profileDir, {
      port: effectivePort,
      browserSessionId: liveProbe.browser_session_id,
      targetId: liveProbe.active_target.target_id,
      tabTitle: liveProbe.active_target.title || '',
      tabUrl: liveProbe.active_target.url || null,
      ttlMs: parsed.ttlMs,
      nowMs,
    });

    const data = {
      ok: true,
      confirmed: true,
      receipt: written.receipt,
      receipt_path: written.path,
      note: 'Session-bound visibility receipt only; does NOT authorize form submission (approve-submit remains mandatory).',
    };
    return {
      exitCode: 0,
      json,
      data,
      lines: [
        `Visibility confirmed for 127.0.0.1:${effectivePort} · target=${written.receipt.target_id} · expires=${written.receipt.expires_at}`,
        `Receipt saved: ${written.path}`,
      ],
    };
  }

  let probe = {
    status: 'skipped',
    cdp_connected: false,
    port: effectivePort,
    browser: null,
    browser_session_id: null,
    tabs_count: 0,
    active_target: null,
    failure_reason: null,
  };
  if (!parsed.noProbe && !parsed.remote) {
    probe = await probeLocalCdpSession({
      port: effectivePort,
      timeoutMs: di.probeTimeoutMs || 1500,
      httpRequestImpl: di.httpRequestImpl || defaultLocalCdpHttpGet,
    });
  }

  let receiptCheck = { valid: false, status: 'not_checked', receipt: null };
  if (probe.cdp_connected && !parsed.remote) {
    receiptCheck = readAndVerifyVisibilityReceipt(profileDir, {
      port: effectivePort,
      browserSessionId: probe.browser_session_id,
      targetId: probe.active_target?.target_id || null,
      nowMs,
    });
  }

  const contract = evaluateUniversalRuntime({
    root,
    home,
    env,
    platform,
    arch: di.arch ?? process.arch,
    stdinIsTTY,
    stdoutIsTTY,
    detectBrowserImpl: di.detectBrowserImpl || detectHeadlessBrowser,
    inspectProfileImpl: di.inspectProfileImpl || inspectChromeProfileState,
    hostCapabilities: parsed.hostJson || di.hostCapabilities || null,
    browserSessionInput: {
      cdpConnected: probe.cdp_connected,
      port: effectivePort,
      profileDir,
      browserSessionId: probe.browser_session_id,
      activeTarget: probe.active_target,
      userConfirmedVisible: receiptCheck.valid ? true : null,
      visibilityReceiptStatus: receiptCheck.status,
      isRemoteBrowser: parsed.remote,
      ...(isObj(di.browserSessionInput) ? di.browserSessionInput : {}),
    },
    runtimeConfigPath: di.runtimeConfigPath || null,
    runtimeConfigOverrides: di.runtimeConfigOverrides || null,
    stage: parsed.stage,
    lang: parsed.lang,
    failureReason: probe.failure_reason || di.failureReason || null,
    installMode: parsed.installMode || di.installMode || null,
    hasLocalCliImpl: di.hasLocalCliImpl || null,
  });

  const payload = {
    ok: true,
    ...contract,
    probe,
  };

  const lines = [
    `Runtime Mode:       ${contract.resolution.selected_mode} (${contract.resolution.case_id})`,
    `Host Capabilities:  ${contract.host_capabilities.source} [${contract.host_capabilities.verification_status}] (terminal=${contract.host_capabilities.terminal}, browser=${contract.host_capabilities.browser_control}, local_cdp=${contract.host_capabilities.local_cdp}, remote=${contract.host_capabilities.remote_browser})`,
    `Machine:            ${contract.machine_capabilities.os}/${contract.machine_capabilities.arch} · shell=${contract.machine_capabilities.shell_kind} · interactive_tty=${contract.machine_capabilities.is_interactive_tty} · background_shell=${contract.machine_capabilities.is_background_shell} · browser=${contract.machine_capabilities.local_browser_launch}`,
    `Browser Session:    cdp_connected=${contract.browser_session.cdp_connected} · port=${contract.browser_session.port} · visibility=${contract.browser_session.window_visibility} · os_window_detected=${contract.browser_session.os_window_detected} · window_foreground=${contract.browser_session.window_foreground} · user_confirmed_visible=${contract.browser_session.user_confirmed_visible} (receipt=${contract.browser_session.visibility_receipt_status}) · remote_cloud=${contract.browser_session.remote_cloud}`,
    `Permissions:        can_continue_automation=${contract.guidance.can_continue_automation} · can_enter_user_review=${contract.guidance.can_enter_user_review} · can_submit=${contract.guidance.can_submit}`,
    `Probe Status:       ${probe.status}${probe.failure_reason ? ` (${probe.failure_reason})` : ''}`,
    `Next Action:        ${contract.guidance.next_action}`,
    ...(contract.guidance.command
      ? [
          `Run In:             ${contract.guidance.command.shell}`,
          `Directory:          ${contract.guidance.command.cwd}`,
          `Command:            ${contract.guidance.command.run}`,
        ]
      : []),
    ...contract.guidance.how_to_find_and_verify_window.map(tip => `Window Tip:         ${tip}`),
  ];

  return {
    exitCode: 0,
    json,
    data: payload,
    lines,
  };
}
