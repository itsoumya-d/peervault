// SPDX-License-Identifier: AGPL-3.0-or-later
// Every licence statement in the repository must agree with LICENSING.md.
// Scans tracked text files, so it covers the relay, the website and the committed
// dist/ source maps (which embed the source headers) as well as the SDK.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The one place to change if the project is ever relicensed.
const LICENCE = 'AGPL-3.0-or-later';
const LICENSE_FILE_TITLE = /^\s*GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3, 19 November 2007\s/;

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter((path) => path && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile());

// Files that name other licences for a reason.
const EXEMPT = new Set([
  'LICENSE', // the AGPL text itself refers to the GPL
  'LICENSING.md', // records the earlier Business Source License period
  'sdk/package-lock.json', // names the licences of dependencies
  'sdk/tests/licence-consistency.test.mjs',
]);

const OTHER_LICENCES = [
  /business source licen[cs]e|\bBU?SL[- ]?1\.1/i,
  /\bBSL11-/, // key prefix of the removed commercial key check
  /server side public licen[cs]e|\bSSPL\b/i,
  /elastic licen[cs]e/i,
  /commons clause/i,
  /\blicen[cs]ed under (the )?(MIT|Apache|BSD|ISC|MPL|Mozilla|GPL|LGPL)\b/i,
  /\b(MIT|Apache|BSD|ISC|Mozilla Public) licen[cs]e\b/i,
];

// The AGPL allows production and commercial use without payment, so these contradict it.
const PAID_USE_CLAIMS = [
  /requires? a (valid )?paid\b/i,
  /non-production use/i,
  /\bDMCA\b/,
  /any production, staging, or live deployment/i,
];

/** Return "file:line: text" for every match, clipped so a minified map stays readable. */
function findAll(patterns, paths) {
  const found = [];
  for (const path of paths) {
    const text = read(path);
    if (text.includes('\0')) continue; // binary
    text.split('\n').forEach((line, index) => {
      for (const pattern of patterns) {
        const match = pattern.exec(line);
        if (match) found.push(`${path}:${index + 1}: ${line.slice(match.index, match.index + 80).trim()}`);
      }
    });
  }
  return found;
}

describe('licence consistency', () => {
  const scanned = tracked.filter((path) => !EXEMPT.has(path));

  test('LICENSE holds the expected licence text', () => {
    const text = read('LICENSE');
    assert.match(text, LICENSE_FILE_TITLE);
    assert.match(text, /END OF TERMS AND CONDITIONS/);
  });

  test('LICENSING.md and README.md name the licence', () => {
    assert.ok(read('LICENSING.md').includes(`SPDX-License-Identifier: ${LICENCE}`));
    assert.ok(read('README.md').includes(LICENCE));
  });

  test('every package manifest declares the licence', () => {
    const declared = {};
    for (const path of tracked) {
      if (/(^|\/)package\.json$/.test(path)) declared[path] = JSON.parse(read(path)).license;
      if (/(^|\/)package-lock\.json$/.test(path)) declared[path] = JSON.parse(read(path)).packages[''].license;
      if (/(^|\/)Cargo\.toml$/.test(path)) declared[path] = /^license\s*=\s*"([^"]*)"/m.exec(read(path))?.[1];
    }
    assert.ok(Object.keys(declared).length >= 3, 'expected to find the npm and Cargo manifests');
    for (const [path, licence] of Object.entries(declared)) {
      assert.equal(licence, LICENCE, `${path} declares ${licence}`);
    }
  });

  test('every SPDX tag names the licence', () => {
    const wrong = [];
    for (const path of scanned) {
      for (const [, id] of read(path).matchAll(/SPDX-License-Identifier:[ \t]*([\w.+-]+(?: (?:OR|AND|WITH) [\w.+-]+)*)/g)) {
        if (id !== LICENCE) wrong.push(`${path}: ${id}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  test('no file names a different licence', () => {
    assert.deepEqual(findAll(OTHER_LICENCES, scanned), []);
  });

  test('no file says production use has to be paid for', () => {
    assert.deepEqual(findAll(PAID_USE_CLAIMS, scanned), []);
  });
});
