import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { upsertEnvVars } from '../src/services/envFile';

const dirs: string[] = [];

async function tempDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-env-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), body, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('upsertEnvVars', () => {
  it('replaces an existing key in place and keeps every other line', async () => {
    const dir = await tempDir({
      '.env': [
        '# Sandbox secrets',
        'FLASHMANDU_API_TOKEN=stale-token',
        'PORT=3000',
        'DATABASE_URL="file:./dev.db"',
        '',
      ].join('\n'),
    });

    const result = await upsertEnvVars(dir, { FLASHMANDU_API_TOKEN: 'fresh-token' });

    const raw = await fs.readFile(path.join(dir, '.env'), 'utf8');
    expect(raw).toContain('FLASHMANDU_API_TOKEN=fresh-token');
    expect(raw).not.toContain('stale-token');
    expect(raw).toContain('# Sandbox secrets');
    expect(raw).toContain('PORT=3000');
    expect(raw).toContain('DATABASE_URL="file:./dev.db"');
    expect(result.changed).toEqual(['FLASHMANDU_API_TOKEN']);
    expect(result.created).toBe(false);
  });

  it('appends keys that do not exist yet', async () => {
    const dir = await tempDir({ '.env': 'PORT=3000\n' });

    await upsertEnvVars(dir, {
      FLASHMANDU_API_TOKEN: 'tok',
      FLASHMANDU_WEBHOOK_SECRET: 'whsec',
    });

    const raw = await fs.readFile(path.join(dir, '.env'), 'utf8');
    expect(raw).toContain('PORT=3000');
    expect(raw).toContain('FLASHMANDU_API_TOKEN=tok');
    expect(raw).toContain('FLASHMANDU_WEBHOOK_SECRET=whsec');
  });

  it('creates a 0600 .env and gitignores it', async () => {
    const dir = await tempDir();

    const result = await upsertEnvVars(dir, { FLASHMANDU_API_TOKEN: 'tok' });

    expect(result.created).toBe(true);
    const stat = await fs.stat(path.join(dir, '.env'));
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await fs.readFile(path.join(dir, '.gitignore'), 'utf8')).toContain('.env');
  });

  it('reports no change when the value already matches', async () => {
    const dir = await tempDir({ '.env': 'FLASHMANDU_API_TOKEN=tok\n' });

    const result = await upsertEnvVars(dir, { FLASHMANDU_API_TOKEN: 'tok' });

    expect(result.changed).toEqual([]);
  });

  it('matches an `export`-prefixed key and a quoted value', async () => {
    const dir = await tempDir({ '.env': 'export FLASHMANDU_API_TOKEN="tok"\n' });

    const same = await upsertEnvVars(dir, { FLASHMANDU_API_TOKEN: 'tok' });
    expect(same.changed).toEqual([]);

    await upsertEnvVars(dir, { FLASHMANDU_API_TOKEN: 'rotated' });
    expect(await fs.readFile(path.join(dir, '.env'), 'utf8')).toContain(
      'FLASHMANDU_API_TOKEN=rotated',
    );
  });

  it('does not touch a key that merely shares a prefix', async () => {
    const dir = await tempDir({ '.env': 'FLASHMANDU_API_TOKEN_OLD=keep\n' });

    await upsertEnvVars(dir, { FLASHMANDU_API_TOKEN: 'tok' });

    const raw = await fs.readFile(path.join(dir, '.env'), 'utf8');
    expect(raw).toContain('FLASHMANDU_API_TOKEN_OLD=keep');
    expect(raw).toContain('FLASHMANDU_API_TOKEN=tok');
  });
});
