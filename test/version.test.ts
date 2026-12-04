import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { PACKAGE_NAME, VERSION } from '../src/version.ts';

it('version.ts matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
  assert.equal(VERSION, pkg.version);
  assert.equal(PACKAGE_NAME, pkg.name);
});
