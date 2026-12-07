import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PUBLISHER_ENV,
  applyGlobalPublisher,
  imageNamespaceFor,
  namespacedAppId,
  resolveAppId,
  resolvePublisher,
} from '../src/services/appIdentity';
import { readManifest } from '../src/services/manifest';
import { submitAppForReview } from '../src/services/submissions';
import { registerSandbox } from '../src/services/devRegistrar';
import * as apiClient from '../src/services/apiClient';

/**
 * Team publishing: `--publisher <handle>` (global flag) or `publisher` in
 * flashmandu.app.toml files push / deploy / dev register under a publisher
 * TEAM the developer belongs to, and builds the `<publisher>/<slug>` id the
 * secrets and logs commands address. The flag wins over the manifest. The
 * host checks membership (403 otherwise); the CLI only carries the handle.
 */

vi.mock('../src/services/apiClient', () => ({
  post: vi.fn(),
  get: vi.fn(),
  request: vi.fn(),
}));

const baseManifest: any = {
  slug: 'tours', name: 'Tours', version: '1.0.0',
  developer_name: 'Crystal', developer_email: 'crystalkhadka1@example.com',
  authorize_url: 'https://tours.example.com/oauth/authorize',
  token_url: 'https://tours.example.com/oauth/token',
  webhook_url: 'https://tours.example.com/webhooks/flashmandu',
  scopes: [], subscribed_events: [], embed_blocks: [], nav_items: [],
};

const toml = (extra = ''): string => `
slug = "tours"
name = "Tours"
version = "1.0.0"
authorize_url = "https://tours.example.com/oauth/authorize"
token_url = "https://tours.example.com/oauth/token"
webhook_url = "https://tours.example.com/webhooks/flashmandu"
developer_email = "crystalkhadka1@example.com"
${extra}
`;

let saved: string | undefined;

beforeEach(() => {
  saved = process.env[PUBLISHER_ENV];
  delete process.env[PUBLISHER_ENV];
  vi.clearAllMocks();
});

afterEach(() => {
  if (saved === undefined) delete process.env[PUBLISHER_ENV];
  else process.env[PUBLISHER_ENV] = saved;
});

async function manifestWith(extra: string): Promise<any> {
  const dir = mkdtempSync(path.join(tmpdir(), 'team-publisher-manifest-'));
  try {
    writeFileSync(path.join(dir, 'flashmandu.app.toml'), toml(extra), 'utf8');
    return await readManifest(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('manifest `publisher` key', () => {
  it('parses a publisher handle', async () => {
    expect((await manifestWith('publisher = "shirish"')).publisher).toBe('shirish');
  });

  it('is optional', async () => {
    expect((await manifestWith('')).publisher).toBeUndefined();
  });

  it('rejects a handle that is not lowercase alphanumeric + dashes', async () => {
    await expect(manifestWith('publisher = "Shirish/evil"')).rejects.toThrow(/publisher/);
  });
});

describe('resolvePublisher', () => {
  it('returns undefined when neither the flag nor the manifest names one', () => {
    expect(resolvePublisher(baseManifest)).toBeUndefined();
  });

  it('uses the manifest key when no flag is given', () => {
    expect(resolvePublisher({ ...baseManifest, publisher: 'shirish' })).toBe('shirish');
  });

  it('lets the global --publisher flag win over the manifest', () => {
    applyGlobalPublisher('acme-team');
    expect(resolvePublisher({ ...baseManifest, publisher: 'shirish' })).toBe('acme-team');
  });

  it('refuses an invalid --publisher handle up front', () => {
    expect(() => applyGlobalPublisher('Not A Handle')).toThrow(/publisher/i);
  });
});

describe('app ids for secrets and logs', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'team-publisher-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('namespaces the slug under the chosen publisher', async () => {
    expect(await resolveAppId(dir, { ...baseManifest, publisher: 'shirish' })).toBe('shirish/tours');
  });

  it('keeps the old email-derived default without a publisher', async () => {
    expect(await resolveAppId(dir, baseManifest)).toBe('crystalkhadka1/tours');
  });

  it('prefixes a bare slug for `logs --platform` and leaves a full id alone', () => {
    expect(namespacedAppId('tours', 'shirish')).toBe('shirish/tours');
    expect(namespacedAppId('other/tours', 'shirish')).toBe('other/tours');
    expect(namespacedAppId('tours', undefined)).toBe('tours');
  });

  it('pushes the deploy image under the team namespace (the host pulls registry/<app_id>)', () => {
    expect(imageNamespaceFor({ ...baseManifest, publisher: 'shirish' })).toBe('shirish');
    expect(imageNamespaceFor(baseManifest)).toBe('crystalkhadka1');
  });
});

describe('push / deploy / dev register carry the publisher', () => {
  it('sends `publisher` with a push when one is chosen', async () => {
    (apiClient.post as any).mockResolvedValue({ id: 1, app_id: 'shirish/tours' });
    await submitAppForReview({ ...baseManifest, publisher: 'shirish' }, { version: '1.0.1' });
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/apps/app-submissions',
      expect.objectContaining({ app_id: 'tours', publisher: 'shirish' }),
    );
  });

  it('sends the --publisher flag over the manifest key with a deploy submission', async () => {
    (apiClient.post as any).mockResolvedValue({ id: 2 });
    applyGlobalPublisher('acme-team');
    await submitAppForReview(
      { ...baseManifest, publisher: 'shirish', hosting_target: 'platform', image_digest: 'sha256:' + 'a'.repeat(64) },
      { version: '1.0.2' },
    );
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/apps/app-submissions',
      expect.objectContaining({ publisher: 'acme-team', hosting_target: 'platform' }),
    );
  });

  it('sends no publisher key at all by default', async () => {
    (apiClient.post as any).mockResolvedValue({ id: 3 });
    await submitAppForReview(baseManifest, { version: '1.0.3' });
    const body = (apiClient.post as any).mock.calls[0][1];
    expect(body.publisher).toBeUndefined();
  });

  it('passes `publisher` through on dev register', async () => {
    (apiClient.post as any).mockResolvedValue({ app_id: 'shirish/tours' });
    await registerSandbox({
      slug: 'tours', publisher: 'shirish', name: 'Tours',
      webhook_url: 'https://x.example/webhooks', authorize_url: 'https://x.example/a',
      token_url: 'https://x.example/t', scopes: [], subscribed_events: [],
    });
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/apps/dev/register',
      expect.objectContaining({ slug: 'tours', publisher: 'shirish' }),
    );
  });
});
