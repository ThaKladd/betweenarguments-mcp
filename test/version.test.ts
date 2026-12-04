import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { PACKAGE_NAME, VERSION } from '../src/version.ts';

it('version.ts matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
  assert.equal(VERSION, pkg.version);
  assert.equal(PACKAGE_NAME, pkg.name);
});

it('server.json for the MCP Registry matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; version: string; mcpName: string };
  const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')) as {
    name: string; version: string; description: string; packages: { identifier: string; version: string }[];
  };
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0]!.identifier, pkg.name);
  assert.equal(server.packages[0]!.version, pkg.version);
  assert.ok(server.description.length <= 100, 'the registry allows at most 100 characters');
});
