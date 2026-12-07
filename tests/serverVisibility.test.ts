import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLoginBaseUrl } from '../src/commands/login';
import { pushConfirmMessage } from '../src/commands/push';
import { hostOf } from '../src/services/hosting';

afterEach(() => {
  delete process.env.FLASHMANDU_BASE_URL_OVERRIDE;
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('resolveLoginBaseUrl', () => {
  it('prefers login\'s own --base-url', () => {
    expect(resolveLoginBaseUrl('https://a.test', { FLASHMANDU_BASE_URL_OVERRIDE: 'https://b.test' })).toBe('https://a.test');
  });
  it('uses the root --base-url override so the picker is skipped', () => {
    expect(resolveLoginBaseUrl(undefined, { FLASHMANDU_BASE_URL_OVERRIDE: 'https://b.test' })).toBe('https://b.test');
  });
  it('is undefined (picker shows) when neither is set', () => {
    expect(resolveLoginBaseUrl(undefined, {})).toBeUndefined();
  });
});

describe('push host', () => {
  it('names the real host, not the dev-box marketplace', () => {
    const msg = pushConfirmMessage('X', 'slug', '1.2.3', hostOf('https://business.autohisab.com/'));
    expect(msg).toBe('Submit "X" (slug v1.2.3) to business.autohisab.com?');
    expect(msg).not.toMatch(/dev-box/);
  });
});

describe('whoami', () => {
  it('prints the server it is logged into (override wins over profile)', async () => {
    process.env.FLASHMANDU_BASE_URL_OVERRIDE = 'https://override.test';
    vi.doMock('../src/services/credentials', () => ({
      getActiveName: async () => 'default',
      getActive: async () => ({ token: 't', base_url: 'https://profile.test' }),
    }));
    vi.doMock('../src/services/apiClient', () => ({ get: async () => ({ name: 'Me' }) }));
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
    const { makeWhoamiCommand } = await import('../src/commands/whoami');
    await makeWhoamiCommand().parseAsync([], { from: 'user' });
    expect(logs.join('\n')).toMatch(/Server:\s+https:\/\/override\.test/);
  });

  it('falls back to the profile base_url', async () => {
    vi.doMock('../src/services/credentials', () => ({
      getActiveName: async () => 'default',
      getActive: async () => ({ token: 't', base_url: 'https://profile.test' }),
    }));
    vi.doMock('../src/services/apiClient', () => ({ get: async () => ({}) }));
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
    const { makeWhoamiCommand } = await import('../src/commands/whoami');
    await makeWhoamiCommand().parseAsync([], { from: 'user' });
    expect(logs.join('\n')).toMatch(/Server:\s+https:\/\/profile\.test/);
  });
});
