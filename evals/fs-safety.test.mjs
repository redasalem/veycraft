import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.job-hunter-os', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);

const {
  normalizePathForCompare,
  isSamePath,
  isWithinDir,
  refuseSymlink,
  decodeXmlHtmlEntities,
  stripHtmlBlocks,
  stripMarkupTags,
  normalizeHostname,
  parseValidatedHttpUrl,
  fetchUrlWithSafeRedirects,
} = await import(pathToFileURL(path.join(BIN_DIR, 'fs-safety.mjs')).href);

test('normalizePathForCompare resolves relative segments and handles platform casing', () => {
  const base = path.resolve(os.tmpdir(), 'veycraft-norm-test');
  const messy = path.join(base, 'sub', '..', 'file.txt');
  const expected = process.platform === 'win32'
    ? path.join(base, 'file.txt').toLowerCase()
    : path.join(base, 'file.txt');
  assert.equal(normalizePathForCompare(messy), expected);
});

test('isSamePath identifies identical resolved paths and distinguishes siblings', () => {
  const dir = path.resolve(os.tmpdir(), 'veycraft-same-dir');
  assert.equal(isSamePath(dir, path.join(dir, 'nested', '..')), true);
  assert.equal(isSamePath(dir, path.join(dir, 'other')), false);
  if (process.platform === 'win32') {
    assert.equal(isSamePath(dir.toUpperCase(), dir.toLowerCase()), true);
  }
});

test('isWithinDir prevents prefix confusion and path-traversal escapes', () => {
  const root = path.resolve(os.tmpdir(), 'veycraft-bound');
  const sibling = path.resolve(os.tmpdir(), 'veycraft-bound-evil', 'secret.txt');
  assert.equal(isWithinDir(root, root), true);
  assert.equal(isWithinDir(path.join(root, 'logs', 'a.json'), root), true);
  assert.equal(isWithinDir(path.join(root, '..', 'outside.txt'), root), false);
  assert.equal(isWithinDir(sibling, root), false);
});

test('refuseSymlink requires explicit boundary and blocks symlink destinations', () => {
  assert.throws(() => refuseSymlink('/tmp/a', ''), /explicit non-empty boundary/i);
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-symlink-'));
  try {
    const realFile = path.join(ws, 'real.txt');
    const linkFile = path.join(ws, 'link.txt');
    fs.writeFileSync(realFile, 'ok');
    assert.doesNotThrow(() => refuseSymlink(realFile, ws, ws));
    let linked = false;
    try {
      fs.symlinkSync(realFile, linkFile);
      linked = true;
    } catch {
      // Unprivileged Windows environments may disallow file symlinks; directory junction still works
    }
    if (linked) {
      assert.throws(() => refuseSymlink(linkFile, ws, ws), /symbolic-link/i);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('decodeXmlHtmlEntities decodes named, decimal, and hex entities safely', () => {
  assert.equal(
    decodeXmlHtmlEntities('A&nbsp;&amp;&nbsp;&lt;tag&gt; &quot;hi&quot; &apos;ok&apos;'),
    'A & <tag> "hi" \'ok\'',
  );
  assert.equal(decodeXmlHtmlEntities('&#65;&#x42;&#x1F600;'), 'AB😀');
  // Out-of-range codepoint is dropped rather than throwing RangeError
  assert.equal(decodeXmlHtmlEntities('ok&#x999999;end'), 'okend');
  assert.equal(decodeXmlHtmlEntities(null), '');
});

test('stripHtmlBlocks removes script/style blocks with attributes, whitespace, and malformed ends', () => {
  const html = [
    '<p>Hello</p>',
    '<script type="text/javascript">alert(1)</script >',
    '<STYLE media="all">body{display:none}</style>',
    '<scripting>keep me</scripting>',
    '<span>World</span>',
  ].join('');
  const out = stripHtmlBlocks(html);
  assert.match(out, /<p>Hello<\/p>/);
  assert.match(out, /<scripting>keep me<\/scripting>/);
  assert.match(out, /<span>World<\/span>/);
  assert.doesNotMatch(out, /alert\(1\)/);
  assert.doesNotMatch(out, /display:none/);

  // Custom tag list & unclosed block
  const custom = stripHtmlBlocks('<div>lead<noscript>hidden text', ['noscript']);
  assert.equal(custom, '<div>lead ');
});

test('stripMarkupTags strips complete tags while preserving dangling angle brackets and replacement', () => {
  assert.equal(stripMarkupTags('<b>Hello</b> <i>World</i>'), 'Hello World');
  assert.equal(stripMarkupTags('<div>A</div><div>B</div>', ' '), ' A  B ');
  assert.equal(stripMarkupTags('x < 5 and y > 2'), 'x  2');
  assert.equal(stripMarkupTags('trailing <unclosed'), 'trailing <unclosed');
  assert.equal(stripMarkupTags(''), '');
});

test('normalizeHostname lowercases, trims, strips one trailing root dot, and rejects malformed hosts', () => {
  assert.equal(normalizeHostname('  Jobs.Greenhouse.IO.  '), 'jobs.greenhouse.io');
  assert.equal(normalizeHostname('example.com'), 'example.com');
  assert.equal(normalizeHostname('example.com..'), '');
  assert.equal(normalizeHostname('.example.com'), '');
  assert.equal(normalizeHostname('bad host.com'), '');
  assert.equal(normalizeHostname(''), '');
  assert.equal(normalizeHostname(null), '');
});

test('parseValidatedHttpUrl rejects non-HTTP schemes, credentials, protocol-relative URLs, and disallowed ports', () => {
  const ok = parseValidatedHttpUrl('https://jobs.lever.co./acme/123');
  assert.equal(ok?.hostname, 'jobs.lever.co');
  assert.equal(parseValidatedHttpUrl('javascript:alert(1)'), null);
  assert.equal(parseValidatedHttpUrl('//evil.example/path'), null);
  assert.equal(parseValidatedHttpUrl('https://user:pass@example.com/'), null);
  assert.equal(parseValidatedHttpUrl('https://example.com:8443/', { standardPortsOnly: true }), null);
  assert.equal(parseValidatedHttpUrl('https://example.com:443/', { standardPortsOnly: true })?.hostname, 'example.com');
  assert.equal(parseValidatedHttpUrl('https://example.com:9222/', { allowedPorts: new Set(['9222']) })?.port, '9222');
});

test('fetchUrlWithSafeRedirects blocks SSRF redirects and excessive redirect hops', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // Redirect to loopback/private metadata IP must be blocked immediately
  await assert.rejects(
    () => fetchUrlWithSafeRedirects('https://public.example/start', {
      lookupImpl: publicLookup,
      fetchImpl: async () => ({
        status: 302,
        headers: new Map([['location', 'http://169.254.169.254/latest/meta-data/']]),
      }),
    }),
    /SSRF guard/i,
  );

  // Redirect loop exceeding maxRedirects must fail closed
  await assert.rejects(
    () => fetchUrlWithSafeRedirects('https://public.example/hop/0', {
      maxRedirects: 2,
      lookupImpl: publicLookup,
      fetchImpl: async (u) => {
        const next = Number(String(u).split('/').pop()) + 1;
        return {
          status: 302,
          headers: new Map([['location', `https://public.example/hop/${next}`]]),
        };
      },
    }),
    /Maximum redirect limit \(2\) exceeded/i,
  );

  // Duplicate redirect target must trigger redirect loop detection
  await assert.rejects(
    () => fetchUrlWithSafeRedirects('https://public.example/loop', {
      maxRedirects: 4,
      lookupImpl: publicLookup,
      fetchImpl: async () => ({
        status: 302,
        headers: new Map([['location', 'https://public.example/loop']]),
      }),
    }),
    /Redirect loop detected/i,
  );
});
