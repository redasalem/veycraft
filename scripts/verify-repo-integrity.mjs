#!/usr/bin/env node
/**
 * Check-only repository engineering integrity gate (zero dependencies).
 * Never mutates repository files. Exit 0 = clean, 1 = findings, 2 = usage error.
 *
 * Adapted for Veycraft from software-factory-all-in-one verification gates:
 *   1. Tool-output artifact guard (elided / archived / truncated / view-header leaks)
 *   2. GFM Markdown table shape, relative links, #anchor validation & symlink root escape
 *   3. Repo-wide Trojan Source BiDi, Unicode Tag, and stealth zero-width character scan
 *   4. Tracked-file secret/token, Notion-UUID, and local user-path hygiene scan
 *   5. GitHub Actions CI workflow security hardening (.github/workflows/*.yml)
 *   6. CLI & CI syntax-check parity across bin/*.mjs, scripts/*.mjs, ui/app.js
 *   7. Computed doc-fact parity & IDE entrypoint alignment
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');
const EOL = /\r?\n/;

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'workspace',
  'logs',
  'tracker',
  'portfolio',
  '.chrome-profile',
  'browser-profile',
]);

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|tgz|7z|exe|dll|so|dylib|bin|doc)$/i;
const DOC_EXT = /\.(md|mdc)$/i;

const TOOL_ARTIFACT_RULES = [
  {
    id: 'elided-view-marker',
    re: /\[lean-ctx:[^\]\n]*\]/,
    probe: '... [lean-' + 'ctx: omitted 3 lines]',
    near: '[lean context](lean.md)',
  },
  {
    id: 'archive-marker',
    re: /\[(?:Archived:[^\]\s]+|Firewalled [^\]\n]+)\]/,
    probe: '[Arch' + 'ived:abc123]',
    near: '[Archived](archive.md)',
  },
  {
    id: 'untrusted-wrapper',
    re: /\[(?:end )?untrusted input\b[^\]\n]*\]/i,
    probe: '[untrusted' + ' input: tool_output]',
    near: '[untrusted inputs](inputs.md)',
  },
  {
    // Match tool-redacted markers like [REDACTED:API key] while ignoring JS string concatenation like '[REDACTED:' + ...
    id: 'redaction-marker',
    re: /\[REDACTED:(?!['"`]\s*\+)[^\]\n']+\]/,
    probe: 'token=[REDACT' + 'ED:API key]',
    near: '[REDACTED](policy.md)',
  },
  {
    id: 'truncation-marker',
    re: /\[(?:…|\.\.\.)\s*truncated\b[^\]\n]*\]/i,
    probe: '[… trunc' + 'ated at ~4030 of 4677 tokens]',
    near: '[truncated output](out.md)',
  },
  {
    id: 'view-header-line',
    re: /^[\w./-]+\.(?:md|mdc) \[\d+L\]$/m,
    probe: 'README.md [21' + '0L]',
    near: 'README.md [see below]',
  },
];

// Validate artifact probes at module load (fail closed if a regex drifts).
for (const r of TOOL_ARTIFACT_RULES) {
  if (!r.re.test(r.probe) || r.re.test(r.near)) {
    throw new Error(`verify-repo-integrity self-test failed for artifact rule: ${r.id}`);
  }
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function escapesRoot(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function isAllowedContextFile(relPosix) {
  if (!relPosix.startsWith('context/')) return true;
  return relPosix.endsWith('.example') || relPosix === 'context/DROP_YOUR_FILES_HERE.md';
}

function isPrivateRuntimeFile(relPosix) {
  const base = path.posix.basename(relPosix);
  if (/^\.env(?:\.|$)/i.test(base) && !base.endsWith('.example')) return true;
  if (/\.veycraft\.bak$/i.test(base)) return true;
  // Gitignored local MCP/override files (see .gitignore + ensurePrivateGitignore in bin/cli.mjs).
  if ([
    '.mcp.json',
    '.cursor/mcp.json',
    '.codex/config.toml',
    '.gemini/settings.json',
    '.vscode/mcp.json',
    'config/guardrails.local.yaml',
  ].includes(relPosix)) return true;
  return false;
}

export function collectRepoFiles(root) {
  const resolvedRoot = path.resolve(root);
  const files = [];
  const symlinks = [];

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      const rel = toPosix(path.relative(resolvedRoot, abs));
      if (ent.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      if (ent.isDirectory()) {
        walk(abs);
      } else if (ent.isFile()) {
        if (!isAllowedContextFile(rel) || isPrivateRuntimeFile(rel)) continue;
        files.push({ abs, rel });
      }
    }
  }

  walk(resolvedRoot);
  return { root: resolvedRoot, files, symlinks };
}

// --- CommonMark code mask & GFM HTML block mask ---
const isListItem = l => /^ {0,3}([-*+]|\d+[.)])(\s|$)/.test(l);

export function codeMask(lines) {
  const mask = new Array(lines.length).fill(false);
  let open = null;
  let inList = false;
  let indented = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = l.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      mask[i] = true;
      if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') open = null;
      continue;
    }
    const blank = l.trim() === '';
    const deep = /^( {4}|\t)/.test(l);
    if (indented && (deep || blank)) {
      mask[i] = true;
      continue;
    }
    indented = false;
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      open = { ch: m[1][0], len: m[1].length };
      mask[i] = true;
      continue;
    }
    if (blank) continue;
    if (isListItem(l)) inList = true;
    else if (!/^\s/.test(l)) inList = false;
    if (deep && !inList && i > 0 && lines[i - 1].trim() === '') {
      indented = true;
      mask[i] = true;
    }
  }
  return mask;
}

const hasPipe = l => /(?<!\\)\|/.test(l);
const isDelimiterRow = l => hasPipe(l) && /^ {0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l);
const cellCount = l => {
  let s = l.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).length;
};

const HTML_BLOCK =
  /^ {0,3}<(?:script|pre|style|textarea|!--|\?|![A-Za-z]|!\[CDATA\[|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$))/i;
const startsBlock = l =>
  /^ {0,3}(#{1,6}(\s|$)|>|`{3}|~{3}|([-*_])(\s*\3){2,}\s*$|[-*+]\s|\d+[.)]\s)/.test(l) || HTML_BLOCK.test(l);

function htmlBlockEnd(l) {
  if (/^ {0,3}<(?:script|pre|style|textarea)(?:\s|>|$)/i.test(l)) return /<\/(?:script|pre|style|textarea)>/i;
  if (/^ {0,3}<!--/.test(l)) return /--!?>/;
  if (/^ {0,3}<\?/.test(l)) return /\?>/;
  if (/^ {0,3}<!\[CDATA\[/.test(l)) return /\]\]>/;
  if (/^ {0,3}<![A-Za-z]/.test(l)) return />/;
  return 'blank';
}

function htmlBlockMask(lines, mask) {
  const html = new Array(lines.length).fill(false);
  let end = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!end) {
      if (mask[i] || !HTML_BLOCK.test(l)) continue;
      end = htmlBlockEnd(l);
      html[i] = true;
      if (end !== 'blank' && end.test(l.slice(l.indexOf('<') + 1))) end = null;
      continue;
    }
    if (end === 'blank') {
      if (l.trim() === '') end = null;
      else html[i] = true;
      continue;
    }
    html[i] = true;
    if (end.test(l)) end = null;
  }
  return html;
}

export function findTableIssues(lines, mask = codeMask(lines)) {
  const out = [];
  const inTable = new Array(lines.length).fill(false);
  const html = htmlBlockMask(lines, mask);
  for (let i = 1; i < lines.length; i++) {
    if (mask[i] || mask[i - 1] || html[i] || html[i - 1] || !isDelimiterRow(lines[i])) continue;
    const header = lines[i - 1];
    if (header.trim() === '' || !hasPipe(header) || isDelimiterRow(header)) {
      if (/^\s*\|/.test(lines[i])) {
        out.push({ line: i + 1, issue: 'table delimiter row without a header row directly above it' });
      }
      continue;
    }
    const width = cellCount(header);
    const delimiterWidth = cellCount(lines[i]);
    inTable[i - 1] = inTable[i] = true;
    if (delimiterWidth !== width) {
      out.push({
        line: i + 1,
        issue: `delimiter row has ${delimiterWidth} cells but header has ${width}`,
      });
    }
    let j = i + 1;
    for (; j < lines.length && !mask[j] && !html[j] && lines[j].trim() !== '' && hasPipe(lines[j]) && !startsBlock(lines[j]); j++) {
      inTable[j] = true;
      if (isDelimiterRow(lines[j])) {
        out.push({ line: j + 1, issue: 'stray delimiter row inside table body' });
      }
      const c = cellCount(lines[j]);
      if (c > width) {
        out.push({ line: j + 1, issue: `row has ${c} cells but header has ${width}` });
      }
    }
    i = j - 1;
  }
  const orphan = i => !mask[i] && !html[i] && !inTable[i] && /^\s*\|/.test(lines[i]);
  for (let i = 0; i < lines.length; i++) {
    if (orphan(i) && !(i > 0 && orphan(i - 1))) {
      out.push({ line: i + 1, issue: 'orphan pipe rows without a valid delimiter row' });
    }
  }
  return out;
}

function stripInlineTags(text) {
  let s = String(text);
  for (;;) {
    const open = s.indexOf('<');
    if (open < 0) break;
    const close = s.indexOf('>', open + 1);
    if (close < 0) break;
    s = s.slice(0, open) + s.slice(close + 1);
  }
  return s;
}

const slugBase = text =>
  stripInlineTags(text)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');

export function extractMarkdownAnchors(lines, mask = codeMask(lines)) {
  const seen = new Map();
  const anchors = new Set();
  const add = text => {
    const base = slugBase(text);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n ? `${base}-${n}` : base);
  };
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const l = lines[i];
    const atx = l.match(/^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if (atx) {
      add(atx[1]);
    } else if (
      l.trim() !== '' &&
      i + 1 < lines.length &&
      !mask[i + 1] &&
      /^ {0,3}(=+|-+)\s*$/.test(lines[i + 1]) &&
      !/^\s*([-*+]|\d+[.)])\s/.test(l) &&
      !hasPipe(l)
    ) {
      add(l.trim());
    }
    for (const m of l.matchAll(/<a\s[^>]*\b(?:id|name)=["']([^"']+)["']/gi)) {
      anchors.add(m[1].toLowerCase());
    }
  }
  return anchors;
}

function extractLinkTargets(lines, mask = codeMask(lines)) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const text = lines[i].replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, '');
    const def = text.match(/^ {0,3}\[[^\]]+\]:\s*(<[^>\n]*>|\S+)/);
    if (def) {
      out.push({ raw: def[1], line: i + 1 });
      continue;
    }
    for (const m of text.matchAll(/\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) {
      out.push({ raw: m[1], line: i + 1 });
    }
    for (const m of text.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      out.push({ raw: m[1], line: i + 1 });
    }
  }
  return out.map(t => ({
    ...t,
    raw: t.raw.startsWith('<') && t.raw.endsWith('>') ? t.raw.slice(1, -1) : t.raw,
  }));
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function checkContentIntegrity(root, { files } = {}) {
  const resolvedRoot = path.resolve(root);
  const rootReal = fs.realpathSync(resolvedRoot);
  const inventory = files || collectRepoFiles(resolvedRoot).files;
  const findings = [];
  const docCache = new Map();

  function getDoc(abs) {
    if (!docCache.has(abs)) {
      const lines = fs.readFileSync(abs, 'utf8').split(EOL);
      const mask = codeMask(lines);
      docCache.set(abs, { lines, mask, anchors: extractMarkdownAnchors(lines, mask) });
    }
    return docCache.get(abs);
  }

  for (const { abs, rel } of inventory) {
    if (BINARY_EXT.test(abs) || path.resolve(abs) === SELF_PATH) continue;
    let body;
    try {
      body = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      findings.push({ file: rel, line: 0, rule: 'unreadable-file', sample: err.code || String(err) });
      continue;
    }
    if (body.includes('\u0000')) continue;

    for (const rule of TOOL_ARTIFACT_RULES) {
      const m = body.match(rule.re);
      if (m) {
        findings.push({
          file: rel,
          line: body.slice(0, m.index).split(EOL).length,
          rule: rule.id,
          sample: m[0].slice(0, 80),
        });
      }
    }

    if (!DOC_EXT.test(abs)) continue;
    const { lines, mask, anchors } = getDoc(abs);

    for (const t of findTableIssues(lines, mask)) {
      findings.push({ file: rel, line: t.line, rule: 'table-shape', sample: t.issue });
    }

    for (const { raw, line } of extractLinkTargets(lines, mask)) {
      if (!raw || /^(https?:|mailto:|tel:|data:)/i.test(raw)) continue;
      // Ignore template placeholders like {{link}}
      if (/\{\{[^}]+\}\}/.test(raw)) continue;
      const hashAt = raw.indexOf('#');
      const p = hashAt < 0 ? raw : raw.slice(0, hashAt);
      const hash = hashAt < 0 ? '' : raw.slice(hashAt + 1);
      if (!p) {
        if (hash && !anchors.has(safeDecode(hash).toLowerCase())) {
          findings.push({ file: rel, line, rule: 'broken-anchor', sample: raw });
        }
        continue;
      }
      const target = path.resolve(path.dirname(abs), safeDecode(p));
      if (escapesRoot(path.relative(resolvedRoot, target))) {
        findings.push({ file: rel, line, rule: 'link-escapes-root', sample: raw });
        continue;
      }
      if (!fs.existsSync(target)) {
        findings.push({ file: rel, line, rule: 'broken-link', sample: raw });
        continue;
      }
      if (escapesRoot(path.relative(rootReal, fs.realpathSync(target)))) {
        findings.push({ file: rel, line, rule: 'link-escapes-root', sample: `${raw} (via symlink)` });
        continue;
      }
      if (hash && DOC_EXT.test(target) && fs.statSync(target).isFile()) {
        if (!getDoc(target).anchors.has(safeDecode(hash).toLowerCase())) {
          findings.push({ file: rel, line, rule: 'broken-anchor', sample: raw });
        }
      }
    }
  }

  return findings;
}

export function checkUnicodeSecurity(root, { files } = {}) {
  const resolvedRoot = path.resolve(root);
  const inventory = files || collectRepoFiles(resolvedRoot).files;
  const findings = [];

  for (const { abs, rel } of inventory) {
    if (BINARY_EXT.test(abs)) continue;
    let body;
    try {
      body = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (body.includes('\u0000')) continue;
    for (let i = 0; i < body.length; ) {
      const cp = body.codePointAt(i);
      const step = cp > 0xffff ? 2 : 1;
      const isTag = cp >= 0xe0000 && cp <= 0xe007f;
      const isBidiOverride = (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x061c;
      const isStealthZeroWidth = cp === 0x200b || cp === 0x200c || cp === 0x2060 || (cp === 0xfeff && i > 0);
      if (isTag || isBidiOverride || isStealthZeroWidth) {
        findings.push({
          file: rel,
          line: body.slice(0, i).split(EOL).length,
          rule: 'invisible-unicode-or-bidi',
          sample: `U+${cp.toString(16).toUpperCase().padStart(4, '0')} at offset ${i}`,
        });
      }
      i += step;
    }
  }

  return findings;
}

const SECRET_AND_PATH_RULES = [
  {
    id: 'secret-token-leak',
    re: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ntn_[A-Za-z0-9]{15,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|sk-(?:proj|live|test)-[A-Za-z0-9_-]{16,})\b/,
    allowInEvalTests: true,
    probe: 'ghp_' + 'abcdefghijklmnopqrstuvwxyz12',
  },
  {
    id: 'notion-page-uuid-url',
    re: /notion\.(?:so|com)\/[^\s)\]]*[a-f0-9]{32}/i,
    allowInEvalTests: false,
    probe: 'https://notion.so/workspace/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  },
  {
    id: 'windows-user-path',
    re: /[A-Za-z]:[\\/]+Users[\\/]+(?!(?:dev|owner|example(?:user)?|runneradmin|public)(?:$|[\\/"'`\s]))[^\\/\s"'`]+/i,
    allowInEvalTests: false,
    probe: 'C:\\Users\\Alice\\projects',
  },
  {
    id: 'posix-user-home-path',
    re: /(?:^|[\s"'`(=])\/(?:Users|home)\/(?!\$|USER\b|<|(?:dev|owner|example|runner)(?:$|[/"'`\s]))[A-Za-z0-9._-]+\//m,
    allowInEvalTests: false,
    probe: ' /Users/alice/projects',
  },
];

for (const r of SECRET_AND_PATH_RULES) {
  if (!r.re.test(r.probe)) {
    throw new Error(`verify-repo-integrity self-test failed for hygiene rule: ${r.id}`);
  }
}

export function checkSecretAndPathHygiene(root, { files } = {}) {
  const resolvedRoot = path.resolve(root);
  const inventory = files || collectRepoFiles(resolvedRoot).files;
  const findings = [];

  for (const { abs, rel } of inventory) {
    if (BINARY_EXT.test(abs) || path.resolve(abs) === SELF_PATH) continue;
    if (rel === 'evals/repo-integrity.test.mjs') continue;
    let body;
    try {
      body = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (body.includes('\u0000')) continue;
    const isEvalTest = /^evals\/.*\.test\.mjs$/.test(rel);
    for (const rule of SECRET_AND_PATH_RULES) {
      if (rule.allowInEvalTests && isEvalTest) continue;
      const m = body.match(rule.re);
      if (m) {
        findings.push({
          file: rel,
          line: body.slice(0, m.index).split(EOL).length,
          rule: rule.id,
          sample: m[0].slice(0, 60),
        });
      }
    }
  }

  return findings;
}

export function checkWorkflowHardening(root) {
  const resolvedRoot = path.resolve(root);
  const wfDir = path.join(resolvedRoot, '.github', 'workflows');
  if (!fs.existsSync(wfDir)) return [];
  const findings = [];

  const wfFiles = fs
    .readdirSync(wfDir)
    .filter(f => /\.(yml|yaml)$/i.test(f))
    .sort();

  for (const wfName of wfFiles) {
    const rel = `.github/workflows/${wfName}`;
    const text = fs.readFileSync(path.join(wfDir, wfName), 'utf8');
    const lines = text.split(EOL);

    if (/\bpull_request_target\b/.test(text.replace(/#.*$/gm, ''))) {
      findings.push({ file: rel, line: 1, rule: 'workflow-privileged-trigger', sample: 'pull_request_target forbidden without split workflow' });
    }
    if (!/^permissions:/m.test(text)) {
      findings.push({ file: rel, line: 1, rule: 'workflow-missing-permissions', sample: 'top-level permissions: block required' });
    }
    if (/^\s*permissions:\s*write-all\b/m.test(text)) {
      findings.push({ file: rel, line: 1, rule: 'workflow-write-all', sample: 'write-all permission is forbidden' });
    }

    // Check every uses: reference is SHA-pinned with a version comment
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)(.*)$/);
      if (!m) continue;
      const ref = m[1];
      const comment = m[2] || '';
      if (ref.startsWith('./')) continue;
      if (!/@[0-9a-f]{40}$/i.test(ref)) {
        findings.push({ file: rel, line: i + 1, rule: 'workflow-unpinned-action', sample: ref });
      } else if (!/#\s*v?\d+/.test(comment)) {
        findings.push({ file: rel, line: i + 1, rule: 'workflow-missing-sha-comment', sample: ref });
      }
    }

    // Check every actions/checkout step sets persist-credentials: false
    for (let i = 0; i < lines.length; i++) {
      if (!/uses:\s*actions\/checkout@/.test(lines[i])) continue;
      const indent = lines[i].match(/^(\s*)/)[1].length;
      let hasPersistFalse = false;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() === '' || l.trim().startsWith('#')) continue;
        const curIndent = l.match(/^(\s*)/)[1].length;
        if (curIndent <= indent && /^\s*-\s/.test(l)) break;
        if (curIndent < indent) break;
        if (/^\s*persist-credentials:\s*false\b/.test(l)) {
          hasPersistFalse = true;
          break;
        }
      }
      if (!hasPersistFalse) {
        findings.push({ file: rel, line: i + 1, rule: 'workflow-persist-credentials', sample: 'actions/checkout must set persist-credentials: false' });
      }
    }

    // Check every job under jobs: defines timeout-minutes:
    const jobsIdx = lines.findIndex(l => /^jobs:\s*$/.test(l));
    if (jobsIdx >= 0) {
      let curJob = null;
      let curJobLine = 0;
      let hasTimeout = false;
      const flushJob = () => {
        if (curJob && !hasTimeout) {
          findings.push({ file: rel, line: curJobLine, rule: 'workflow-missing-timeout', sample: `job "${curJob}" must set timeout-minutes` });
        }
      };
      for (let i = jobsIdx + 1; i < lines.length; i++) {
        const l = lines[i];
        if (/^\S/.test(l)) break;
        const jm = l.match(/^  ([A-Za-z0-9_-]+):\s*$/);
        if (jm) {
          flushJob();
          curJob = jm[1];
          curJobLine = i + 1;
          hasTimeout = false;
          continue;
        }
        if (curJob && /^    timeout-minutes:\s*\d+/.test(l)) hasTimeout = true;
      }
      flushJob();
    }

    // Check run: / script: bodies for untrusted ${{ github.event.* | github.head_ref }} interpolations
    for (let i = 0; i < lines.length; i++) {
      const rm = lines[i].match(/^(\s*)(?:-\s*)?(?:run|script):\s*(.*)$/);
      if (!rm) continue;
      const baseIndent = rm[1].length;
      const checkExpr = (txt, ln) => {
        const bad = txt.match(/\$\{\{\s*github\.(?:event\.[^}]+|head_ref)\s*\}\}/);
        if (bad) {
          findings.push({ file: rel, line: ln, rule: 'workflow-expression-injection', sample: bad[0] });
        }
      };
      if (rm[2] && !/^[|>]-?\s*$/.test(rm[2])) {
        checkExpr(rm[2], i + 1);
        continue;
      }
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() === '') continue;
        if (l.match(/^(\s*)/)[1].length <= baseIndent) break;
        checkExpr(l, j + 1);
      }
    }
  }

  return findings;
}

export function checkCliAndCiParity(root) {
  const resolvedRoot = path.resolve(root);
  const findings = [];
  const pkgPath = path.join(resolvedRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return findings;

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (Object.keys(pkg.dependencies || {}).length > 0 || Object.keys(pkg.devDependencies || {}).length > 0) {
    findings.push({ file: 'package.json', line: 1, rule: 'zero-deps-violation', sample: 'dependencies and devDependencies must stay empty' });
  }

  const binDir = path.join(resolvedRoot, 'bin');
  const scriptsDir = path.join(resolvedRoot, 'scripts');
  const checkTargets = [];
  if (fs.existsSync(binDir)) {
    for (const f of fs.readdirSync(binDir).filter(f => f.endsWith('.mjs')).sort()) {
      checkTargets.push(`bin/${f}`);
    }
  }
  if (fs.existsSync(scriptsDir)) {
    for (const f of fs.readdirSync(scriptsDir).filter(f => f.endsWith('.mjs')).sort()) {
      checkTargets.push(`scripts/${f}`);
    }
  }
  if (fs.existsSync(path.join(resolvedRoot, 'ui', 'app.js'))) {
    checkTargets.push('ui/app.js');
  }

  const prepublish = String(pkg.scripts?.prepublishOnly || '');
  for (const target of checkTargets) {
    if (!prepublish.includes(`node --check ${target}`)) {
      findings.push({ file: 'package.json', line: 1, rule: 'prepublish-syntax-missing', sample: `prepublishOnly missing "node --check ${target}"` });
    }
  }

  const validatePath = path.join(resolvedRoot, '.github', 'workflows', 'validate-repo.yml');
  if (fs.existsSync(validatePath)) {
    const wfText = fs.readFileSync(validatePath, 'utf8');
    for (const target of checkTargets) {
      if (!wfText.includes(`node --check ${target}`)) {
        findings.push({ file: '.github/workflows/validate-repo.yml', line: 1, rule: 'ci-syntax-missing', sample: `cli-smoke missing "node --check ${target}"` });
      }
    }
  }

  return findings;
}

export function checkDocAndIdeConsistency(root) {
  const resolvedRoot = path.resolve(root);
  const findings = [];

  const skillsDir = path.join(resolvedRoot, 'skills');
  const manifestPath = path.join(skillsDir, 'skills-manifest.json');
  const wrappersDir = path.join(resolvedRoot, '.agents', 'skills');

  let skillCount = 0;
  let wrapperCount = 0;

  if (fs.existsSync(skillsDir) && fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const onDiskSkills = [];
    (function walkSkills(d) {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walkSkills(p);
        else if (ent.isFile() && ent.name.endsWith('.md') && ent.name !== 'REGISTRY.md' && ent.name !== 'README.md' && !ent.name.startsWith('_')) {
          onDiskSkills.push(p);
        }
      }
    })(skillsDir);
    skillCount = onDiskSkills.length;
    if (Array.isArray(manifest.skills) && manifest.skills.length !== skillCount) {
      findings.push({
        file: 'skills/skills-manifest.json',
        line: 1,
        rule: 'skill-count-mismatch',
        sample: `manifest=${manifest.skills.length} vs disk=${skillCount}`,
      });
    }
  }

  if (fs.existsSync(wrappersDir)) {
    wrapperCount = fs
      .readdirSync(wrappersDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(wrappersDir, d.name, 'SKILL.md')))
      .length;
  }

  const acceptancePath = path.join(resolvedRoot, 'ACCEPTANCE.md');
  if (fs.existsSync(acceptancePath) && skillCount > 0) {
    const acc = fs.readFileSync(acceptancePath, 'utf8');
    if (!acc.includes(`\`${skillCount}\``)) {
      findings.push({ file: 'ACCEPTANCE.md', line: 1, rule: 'stale-doc-count', sample: `ACCEPTANCE.md must cite exact skill count ${skillCount}` });
    }
    if (wrapperCount > 0 && !acc.includes(`\`${wrapperCount}\``)) {
      findings.push({ file: 'ACCEPTANCE.md', line: 1, rule: 'stale-doc-count', sample: `ACCEPTANCE.md must cite exact .agents/skills wrapper count ${wrapperCount}` });
    }
    if (/\b53\b.*consolidated skills|\b14\b.*entrypoints|\b122\/122\b/.test(acc)) {
      findings.push({ file: 'ACCEPTANCE.md', line: 1, rule: 'stale-doc-count', sample: 'stale legacy count (53/14/122) in ACCEPTANCE.md' });
    }
  }

  const auditPath = path.join(resolvedRoot, 'docs', 'repository-audit.md');
  if (fs.existsSync(auditPath) && skillCount > 0) {
    const audit = fs.readFileSync(auditPath, 'utf8');
    if (!audit.includes(`${skillCount} Registered Skills`)) {
      findings.push({ file: 'docs/repository-audit.md', line: 1, rule: 'stale-doc-count', sample: `docs/repository-audit.md must cite ${skillCount} Registered Skills` });
    }
  }

  const llmsPath = path.join(resolvedRoot, 'llms.txt');
  if (fs.existsSync(llmsPath)) {
    const llms = fs.readFileSync(llmsPath, 'utf8');
    if (/through [`'"]?v1\.4\.1/.test(llms)) {
      findings.push({ file: 'llms.txt', line: 1, rule: 'stale-doc-version', sample: 'llms.txt CHANGELOG note still capped at v1.4.1' });
    }
  }

  for (const readmeRel of ['README.md', 'README.ar.md']) {
    const p = path.join(resolvedRoot, readmeRel);
    if (fs.existsSync(p)) {
      const txt = fs.readFileSync(p, 'utf8');
      if (/43 core \+ 13 platform/.test(txt)) {
        findings.push({ file: readmeRel, line: 1, rule: 'stale-doc-breakdown', sample: '43 core + 13 platform does not match 42 core/meta + 14 platform/ATS' });
      }
    }
  }

  const idePointers = [
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    'WARP.md',
    'CRUSH.md',
    '.windsurfrules',
    '.clinerules',
    '.goosehints',
    '.rules',
    '.aider.conf.yml',
    'opencode.json',
    '.cursor/rules/job-hunter.mdc',
    '.github/copilot-instructions.md',
    '.trae/rules/project_rules.md',
    '.roo/rules/job-hunter.md',
    '.continue/rules/job-hunter.md',
    '.junie/guidelines.md',
    '.aiassistant/rules/AGENTS.md',
    '.kiro/steering/job-hunter.md',
    '.amazonq/rules/job-hunter.md',
    '.openhands/microagents/repo.md',
    '.augment/rules/job-hunter.md',
  ];

  // Check IDE pointers only when running against the repository root (not isolated minimal temp fixtures unless populated).
  if (fs.existsSync(path.join(resolvedRoot, 'AGENTS.md')) && fs.existsSync(path.join(resolvedRoot, 'CLAUDE.md'))) {
    for (const rel of idePointers) {
      const abs = path.join(resolvedRoot, rel);
      if (!fs.existsSync(abs)) {
        findings.push({ file: rel, line: 0, rule: 'missing-ide-entrypoint', sample: `Missing IDE entrypoint ${rel}` });
        continue;
      }
      const txt = fs.readFileSync(abs, 'utf8');
      if (rel !== 'AGENTS.md' && rel !== 'opencode.json' && (!txt.includes('AGENTS.md') || !txt.includes('skills/REGISTRY.md'))) {
        findings.push({ file: rel, line: 1, rule: 'ide-pointer-drift', sample: `${rel} must reference AGENTS.md and skills/REGISTRY.md` });
      }
      if (/\.\/browser-profile\b/.test(txt)) {
        findings.push({ file: rel, line: 1, rule: 'stale-browser-profile-path', sample: `${rel} references legacy ./browser-profile instead of ./workspace/.chrome-profile` });
      }
    }
  }

  return findings;
}

export function runAllIntegrityChecks(root = DEFAULT_ROOT, { requireRepoFiles = true } = {}) {
  const resolvedRoot = path.resolve(root);
  const { files, symlinks } = collectRepoFiles(resolvedRoot);
  const findings = [];

  for (const s of symlinks) {
    findings.push({ file: s, line: 0, rule: 'unexpected-symlink', sample: 'symbolic link in tracked/workspace tree' });
  }

  findings.push(...checkContentIntegrity(resolvedRoot, { files }));
  findings.push(...checkUnicodeSecurity(resolvedRoot, { files }));
  findings.push(...checkSecretAndPathHygiene(resolvedRoot, { files }));

  const hasRepoWorkflows = fs.existsSync(path.join(resolvedRoot, '.github', 'workflows', 'validate-repo.yml'));
  if (requireRepoFiles || hasRepoWorkflows) {
    findings.push(...checkWorkflowHardening(resolvedRoot));
    findings.push(...checkCliAndCiParity(resolvedRoot));
    findings.push(...checkDocAndIdeConsistency(resolvedRoot));
  }

  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    files_scanned: files.length,
    finding_count: findings.length,
    findings,
  };
}

function main() {
  const args = process.argv.slice(2);
  let rootArg = DEFAULT_ROOT;
  const idx = args.indexOf('--root');
  if (idx >= 0) {
    if (!args[idx + 1] || args[idx + 1].startsWith('--')) {
      console.error('verify-repo-integrity: --root requires a directory');
      process.exit(2);
    }
    rootArg = args[idx + 1];
  }
  const jsonMode = args.includes('--json');
  const result = runAllIntegrityChecks(rootArg);

  if (jsonMode || !result.ok) {
    const out = JSON.stringify(result, null, 2);
    if (result.ok) console.log(out);
    else console.error(out);
  } else {
    console.log(`verify-repo-integrity OK -> scanned ${result.files_scanned} files, 0 findings.`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  main();
}
