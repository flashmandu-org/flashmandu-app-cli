import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';
import { afterEach, describe, expect, it } from 'vitest';

import { refreshPlatformUrls, updateManifestFields } from '../src/services/manifest';

const dirs: string[] = [];

async function manifestDir(body: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-manifest-'));
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'flashmandu.app.toml'), body, 'utf8');
  return dir;
}

async function read(dir: string): Promise<string> {
  return fs.readFile(path.join(dir, 'flashmandu.app.toml'), 'utf8');
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('updateManifestFields', () => {
  it('appends a new key AFTER a multi-line array, not inside it', async () => {
    const dir = await manifestDir(
      [
        'slug = "showcase"',
        '',
        '# Scopes the app asks for.',
        'scopes = [',
        '  "read:orders",',
        '  "write:customers",',
        ']',
        '',
        '[webhooks]',
        'events = ["order.created"]',
        '',
      ].join('\n'),
    );

    await updateManifestFields(dir, {
      image_digest: `sha256:${'a'.repeat(64)}`,
    });

    const raw = await read(dir);
    const parsed = TOML.parse(raw) as Record<string, unknown>;
    expect(parsed.image_digest).toBe(`sha256:${'a'.repeat(64)}`);
    expect(parsed.scopes).toEqual(['read:orders', 'write:customers']);
    expect(raw.indexOf('image_digest')).toBeGreaterThan(raw.indexOf(']'));
    expect(raw).toContain('# Scopes the app asks for.');
  });

  it('rewrites an existing scalar key in place', async () => {
    const dir = await manifestDir(['slug = "showcase"', 'version = "0.1.1"', ''].join('\n'));

    await updateManifestFields(dir, { version: '0.1.2' });

    const parsed = TOML.parse(await read(dir)) as Record<string, unknown>;
    expect(parsed.version).toBe('0.1.2');
    expect(parsed.slug).toBe('showcase');
  });

  it('ignores brackets that live in comments or quoted values', async () => {
    const dir = await manifestDir(
      [
        'slug = "showcase"',
        '# `[webhooks].events` is authoritative.',
        'name = "Showcase [beta]"',
        '',
      ].join('\n'),
    );

    await updateManifestFields(dir, { hosting_target: 'platform' });

    const parsed = TOML.parse(await read(dir)) as Record<string, unknown>;
    expect(parsed.hosting_target).toBe('platform');
    expect(parsed.name).toBe('Showcase [beta]');
  });

  it('keeps a new key above the first table', async () => {
    const dir = await manifestDir(
      ['slug = "showcase"', '', '[webhooks]', 'events = []', ''].join('\n'),
    );

    await updateManifestFields(dir, { hosting_target: 'platform' });

    const raw = await read(dir);
    expect(raw.indexOf('hosting_target')).toBeLessThan(raw.indexOf('[webhooks]'));
    const parsed = TOML.parse(raw) as Record<string, unknown>;
    expect(parsed.hosting_target).toBe('platform');
  });
});

describe('refreshPlatformUrls', () => {
  const platformManifest = (extra = ''): string =>
    [
      'slug = "showcase"',
      'name = "Showcase"',
      'version = "0.1.1"',
      'developer_name = "Shirish"',
      'developer_email = "shirish@flashmandu.com"',
      'hosting_target = "platform"',
      'authorize_url = "https://showcase.apps.old.example/oauth/authorize"',
      'token_url = "https://showcase.apps.old.example/oauth/token"',
      'webhook_url = "https://showcase.apps.old.example/webhooks/flashmandu"',
      'scopes = [',
      '  "read:orders",',
      ']',
      extra,
      '',
    ].join('\n');

  it('rewrites the three URLs onto the host just logged into', async () => {
    const dir = await manifestDir(platformManifest());

    const result = await refreshPlatformUrls(dir, 'https://business-dev.autohisab.com');

    expect(result.changed.map((c) => c.field).sort()).toEqual([
      'authorize_url',
      'token_url',
      'webhook_url',
    ]);
    const parsed = TOML.parse(await read(dir)) as Record<string, string>;
    expect(parsed.authorize_url).toBe(
      'https://showcase.apps.business-dev.autohisab.com/oauth/authorize',
    );
    expect(parsed.webhook_url).toBe(
      'https://showcase.apps.business-dev.autohisab.com/webhooks/flashmandu',
    );
  });

  it('is a no-op when the URLs already match the host', async () => {
    const dir = await manifestDir(platformManifest());
    await refreshPlatformUrls(dir, 'https://business.autohisab.com');
    const before = await read(dir);

    const result = await refreshPlatformUrls(dir, 'https://business.autohisab.com');

    expect(result.changed).toEqual([]);
    expect(await read(dir)).toBe(before);
  });

  it('leaves a self-hosted app alone', async () => {
    const dir = await manifestDir(
      platformManifest().replace('hosting_target = "platform"', 'hosting_target = "self"'),
    );
    const before = await read(dir);

    const result = await refreshPlatformUrls(dir, 'https://business-dev.autohisab.com');

    expect(result.skipped).toBe('not-platform-hosted');
    expect(await read(dir)).toBe(before);
  });

  it('skips quietly when there is no manifest in the directory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-manifest-empty-'));
    dirs.push(dir);

    const result = await refreshPlatformUrls(dir, 'https://business.autohisab.com');

    expect(result).toEqual({ changed: [], skipped: 'no-manifest' });
  });
});
