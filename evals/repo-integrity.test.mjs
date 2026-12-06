import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE_DIR, '..');
const CLI = [
  process.env.JHO_CLI_PATH,
  path.join(ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.job-hunter-os', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI, 'Could not locate bin/cli.mjs');
const PACKAGE_ROOT = path.resolve(path.dirname(CLI), '..');

const GATE_PATH = path.join(PACKAGE_ROOT, 'scripts', 'verify-repo-integrity.mjs');
assert.ok(fs.existsSync(GATE_PATH), `Missing integrity gate script: ${GATE_PATH}`);

const {
  checkCliAndCiParity,
  checkContentIntegrity,
  checkDocAndIdeConsistency,
  checkSecretAndPathHygiene,
  checkUnicodeSecurity,
  checkWorkflowHardening,
  findTableIssues,
  extractMarkdownAnchors,
  runAllIntegrityChecks,
} = await import(pathToFileURL(GATE_PATH).href);

function withTempTree(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-integrity-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('1. Repository integrity gate passes cleanly on Veycraft package/repo root', () => {
  const result = runAllIntegrityChecks(PACKAGE_ROOT, { requireRepoFiles: false });
  assert.equal(
    result.ok,
    true,
    `Expected 0 repo integrity findings, got ${result.finding_count}:\n${JSON.stringify(result.findings, null, 2)}`,
  );
  assert.ok(result.files_scanned >= 50, `Expected >= 50 scanned files, got ${result.files_scanned}`);
});

test('2. Tool-output artifact guard catches injected view leaks while allowing runtime string builders', () => {
  withTempTree(dir => {
    fs.writeFileSync(path.join(dir, 'ok-link.md'), '[lean context](ok-link.md)\n[Archived](ok-link.md)\n[REDACTED](ok-link.md)\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'ok-code.mjs'), "export const mask = txt => '[REDACTED:' + (txt ? 'set' : 'empty') + ']';\n", 'utf8');
    assert.deepEqual(checkContentIntegrity(dir), []);

    fs.writeFileSync(path.join(dir, 'leaked.md'), 'header\n... [lean-' + 'ctx: omitted 4 lines]\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'archived.md'), 'result: [Arch' + 'ived:deadbeef]\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'redacted.md'), 'api=[REDACT' + 'ED:API key]\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'truncated.md'), '[… trunc' + 'ated at ~400 of 900 tokens]\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'header.md'), 'README.md [12' + '0L]\n', 'utf8');

    const rules = new Set(checkContentIntegrity(dir).map(f => f.rule));
    for (const expected of ['elided-view-marker', 'archive-marker', 'redaction-marker', 'truncation-marker', 'view-header-line']) {
      assert.ok(rules.has(expected), `Expected rule "${expected}" in findings: ${[...rules].join(', ')}`);
    }
  });
});

test('3. Markdown table shape validator detects GitHub-breaking tables while permitting fenced/HTML/escaped pipes', () => {
  assert.equal(
    findTableIssues([
      '| A | B |',
      '|---|---|',
      '| x \\| y | z |',
      '',
      '````md',
      '| not | a | table | wider |',
      '````',
      '<pre>',
      '| literal | example |',
      '',
      '|---|---|',
      '</pre>',
    ]).length,
    0,
  );

  assert.ok(findTableIssues(['| a | b |', '', '|---|---|', '| 1 | 2 |']).length > 0, 'blank line inside table must fail');
  assert.ok(findTableIssues(['| a | b |', '| --- |', '| 1 | 2 |']).length > 0, 'narrow delimiter row must fail');
  assert.ok(findTableIssues(['| a | b |', '|---|---|', '| 1 | 2 | 3 |']).length > 0, 'body row wider than header must fail');
  assert.ok(findTableIssues(['| a | b |', '|---|---|', '| 1 | 2 |', '|---|---|']).length > 0, 'stray delimiter row must fail');
});

test('4. Relative link, #anchor validation & symlink root escape guard fail closed', () => {
  withTempTree(dir => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-outside-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'secret.md'), '# Outside\n', 'utf8');
      fs.writeFileSync(
        path.join(dir, 'target.md'),
        '# Overview\n\n## Details\n\n## Details\n\nSetext Heading\n---\n\n<a id="custom-spot"></a>\n',
        'utf8',
      );
      const anchors = extractMarkdownAnchors(fs.readFileSync(path.join(dir, 'target.md'), 'utf8').split(/\r?\n/));
      assert.ok(anchors.has('overview'));
      assert.ok(anchors.has('details') && anchors.has('details-1'));
      assert.ok(anchors.has('setext-heading'));
      assert.ok(anchors.has('custom-spot'));

      fs.writeFileSync(
        path.join(dir, 'doc.md'),
        '[ok](target.md#details-1)\n[custom](target.md#custom-spot)\n[missing](missing.md)\n[bad-anchor](target.md#nope)\n[escape](../outside.md)\n',
        'utf8',
      );

      // Use directory junction on Windows (works without admin privileges) or symlink on POSIX.
      const linkPath = path.join(dir, 'linked-outside');
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      fs.writeFileSync(path.join(dir, 'sym.md'), '[via-link](linked-outside/secret.md)\n', 'utf8');

      const findings = checkContentIntegrity(dir);
      assert.ok(findings.some(f => f.file === 'doc.md' && f.rule === 'broken-link' && f.sample === 'missing.md'));
      assert.ok(findings.some(f => f.file === 'doc.md' && f.rule === 'broken-anchor' && f.sample === 'target.md#nope'));
      assert.ok(findings.some(f => f.file === 'doc.md' && f.rule === 'link-escapes-root' && f.sample === '../outside.md'));
      assert.ok(findings.some(f => f.file === 'sym.md' && f.rule === 'link-escapes-root' && f.sample.includes('via symlink')));
      assert.ok(!findings.some(f => f.sample === 'target.md#details-1' || f.sample === 'target.md#custom-spot'));
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('5. Repo-wide Unicode/BiDi scan catches Trojan Source & zero-width stealth across code and docs while allowing Arabic text', () => {
  withTempTree(dir => {
    fs.writeFileSync(path.join(dir, 'README.ar.md'), '\uFEFF# فيكرافت — اختبار عربي سليم\n', 'utf8');
    assert.deepEqual(checkUnicodeSecurity(dir), []);

    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'safe prefix \u200B hidden zero-width\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'bin', 'guard.mjs'), 'const admin = false; // \u202E check\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'prompt.md'), `tag smuggle ${String.fromCodePoint(0xe0061)}\n`, 'utf8');

    const findings = checkUnicodeSecurity(dir);
    assert.equal(findings.length, 3);
    assert.ok(findings.some(f => f.file === 'AGENTS.md' && f.rule === 'invisible-unicode-or-bidi'));
    assert.ok(findings.some(f => f.file === 'bin/guard.mjs' && f.rule === 'invisible-unicode-or-bidi'));
    assert.ok(findings.some(f => f.file === 'prompt.md' && f.rule === 'invisible-unicode-or-bidi'));
  });
});

test('6. Secret token, Notion UUID & local OS user-path hygiene catches leaks and ignores private gitignored context/MCP files', () => {
  withTempTree(dir => {
    fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    // Private non-example context files and gitignored local MCP/guardrails runtime files are skipped, as are synthetic /home/dev/ test stubs.
    fs.writeFileSync(path.join(dir, 'context', 'cv.md'), 'C:\\Users\\RealOwner\\secret\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'evals', 'stub.test.mjs'), "const home = '/home/dev';\n", 'utf8');
    fs.writeFileSync(path.join(dir, '.codex', 'config.toml'), 'args = ["C:/Users/RealOwner/repo/bin/cli.mjs"]\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.gemini', 'settings.json'), '{"cwd":"C:\\\\Users\\\\RealOwner\\\\repo"}\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.vscode', 'mcp.json'), '{"servers":{"veycraft":{"cwd":"C:/Users/RealOwner/repo"}}}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'config', 'guardrails.local.yaml'), 'profile_dir: "C:/Users/RealOwner/workspace/.chrome-profile"\n', 'utf8');
    assert.deepEqual(checkSecretAndPathHygiene(dir), []);

    // Non-ignored source/docs files (including untracked files) must still be scanned and caught.
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'untracked-leak.md'), 'local: C:\\Users\\RealOwner\\notes\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'leak-token.md'), `token=${'ghp_' + 'abcdefghijklmnopqrstuvwxyz12'}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'leak-notion.md'), 'https://notion.so/org/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'leak-win.md'), 'path: C:\\Users\\Alice\\repo\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'leak-posix.md'), 'path: /Users/alice/repo\n', 'utf8');

    const findings = checkSecretAndPathHygiene(dir);
    assert.ok(findings.some(f => f.file === 'docs/untracked-leak.md' && f.rule === 'windows-user-path'));
    const rules = new Set(findings.map(f => f.rule));
    for (const expected of ['secret-token-leak', 'notion-page-uuid-url', 'windows-user-path', 'posix-user-home-path']) {
      assert.ok(rules.has(expected), `Expected hygiene rule "${expected}", got ${[...rules].join(', ')}`);
    }
  });
});

test('7. CI workflow hardening gate rejects insecure triggers, missing permissions/timeouts, unpinned actions & ${{ }} run injection', () => {
  withTempTree(dir => {
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });

    fs.writeFileSync(
      path.join(wfDir, 'hardened.yml'),
      [
        'name: Safe',
        'on: [pull_request]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 10',
        '    steps:',
        '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7',
        '        with:',
        '          persist-credentials: false',
        '      - env:',
        '          TITLE: ${{ github.event.pull_request.title }}',
        '        run: printf "%s\\n" "$TITLE"',
      ].join('\n'),
      'utf8',
    );
    assert.deepEqual(checkWorkflowHardening(dir), []);

    fs.writeFileSync(
      path.join(wfDir, 'insecure.yml'),
      [
        'name: Unsafe',
        'on: [pull_request_target]',
        'jobs:',
        '  oops:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: echo "${{ github.event.pull_request.title }}"',
      ].join('\n'),
      'utf8',
    );
    const rules = new Set(checkWorkflowHardening(dir).map(f => f.rule));
    for (const expected of [
      'workflow-privileged-trigger',
      'workflow-missing-permissions',
      'workflow-unpinned-action',
      'workflow-persist-credentials',
      'workflow-missing-timeout',
      'workflow-expression-injection',
    ]) {
      assert.ok(rules.has(expected), `Expected workflow hardening rule "${expected}", got ${[...rules].join(', ')}`);
    }
  });
});

test('8. CLI/CI syntax parity & doc/IDE consistency checks detect omitted bin modules, stale counts & legacy profile paths', () => {
  withTempTree(dir => {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.agents', 'skills', 'demo'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'bin', 'cli.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'bin', 'extra.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: {}, devDependencies: {}, scripts: { prepublishOnly: 'node --check bin/cli.mjs' } }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.github', 'workflows', 'validate-repo.yml'), 'node --check bin/cli.mjs\n', 'utf8');

    const parityRules = checkCliAndCiParity(dir);
    assert.ok(parityRules.some(f => f.rule === 'prepublish-syntax-missing' && f.sample.includes('bin/extra.mjs')));
    assert.ok(parityRules.some(f => f.rule === 'ci-syntax-missing' && f.sample.includes('bin/extra.mjs')));

    fs.writeFileSync(path.join(dir, 'skills', '01-test.md'), '# skill\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'skills', 'skills-manifest.json'), JSON.stringify({ skills: [{ name: 'test' }, { name: 'extra' }] }), 'utf8');
    fs.writeFileSync(path.join(dir, '.agents', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'ACCEPTANCE.md'), '53 consolidated skills, 14 entrypoints, 122/122\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'AGENTS\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'AGENTS.md only\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'WARP.md'), 'AGENTS.md and skills/REGISTRY.md with ./browser-profile\n', 'utf8');

    const docFindings = checkDocAndIdeConsistency(dir);
    assert.ok(docFindings.some(f => f.rule === 'skill-count-mismatch'));
    assert.ok(docFindings.some(f => f.rule === 'stale-doc-count' && f.file === 'ACCEPTANCE.md'));
    assert.ok(docFindings.some(f => f.rule === 'ide-pointer-drift' && f.file === 'CLAUDE.md'));
    assert.ok(docFindings.some(f => f.rule === 'stale-browser-profile-path' && f.file === 'WARP.md'));
  });
});
