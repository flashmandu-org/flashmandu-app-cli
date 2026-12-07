import type { AppManifest } from './manifest';
import { readSandboxIdentity } from './sandboxSecrets';

/**
 * Resolution of the canonical `<publisher>/<slug>` app id from the developer's
 * side. The platform is the authority — it namespaces the slug by the
 * publisher handle of the logged-in user — but several commands need the id
 * BEFORE any round-trip (hosted secrets, platform logs).
 */

/**
 * Mirror of the platform's publisher-handle derivation
 * (`AppManager::publisherHandle` with no username): email local-part,
 * lowercased, non-alphanumerics collapsed to dashes.
 */
export function publisherHandleFromEmail(email: string | undefined): string {
  const raw = (email ?? '').split('@')[0] ?? '';
  const handle = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!handle) {
    throw new Error(
      'Cannot derive a publisher handle — set developer_email in flashmandu.app.toml first.',
    );
  }

  return handle;
}

/**
 * Team publishing. The global `--publisher <handle>` flag (stored here by the
 * root command's preAction hook) or the manifest's `publisher` key names a
 * publisher TEAM the developer belongs to; the flag wins. The host checks the
 * membership (403 otherwise) — the CLI only carries the handle.
 */
export const PUBLISHER_ENV = 'FLASHMANDU_PUBLISHER_OVERRIDE';

/** Same shape the host's publisher handles use: lowercase, digits, dashes. */
export const PUBLISHER_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** Validate and store the global `--publisher` flag for this invocation. */
export function applyGlobalPublisher(handle: string | undefined): void {
  if (handle === undefined) return;
  if (!PUBLISHER_HANDLE_RE.test(handle)) {
    throw new Error(
      `--publisher "${handle}" is not a publisher handle (lowercase letters, digits and dashes, e.g. "acme-team").`,
    );
  }
  process.env[PUBLISHER_ENV] = handle;
}

/** The chosen publisher handle: `--publisher` flag, else manifest, else none. */
export function resolvePublisher(manifest?: Pick<AppManifest, 'publisher'>): string | undefined {
  const flag = process.env[PUBLISHER_ENV];
  if (flag) return flag;
  return manifest?.publisher || undefined;
}

/** `<publisher>/<id>` for a bare slug; a full `ns/slug` id is left as given. */
export function namespacedAppId(id: string, publisher: string | undefined): string {
  if (id.includes('/') || !publisher) return id;
  return `${publisher}/${id}`;
}

/**
 * The registry namespace a `deploy --target platform` image is pushed under.
 * The host pulls `<registry>/<app_id>@<digest>`, so a team deploy must push
 * into the team's namespace; without a publisher the old derivation stays.
 */
export function imageNamespaceFor(manifest: AppManifest): string {
  return resolvePublisher(manifest) ?? publisherHandleFromEmail(manifest.developer_email);
}

/**
 * The canonical app id for this directory. A chosen publisher (flag or
 * manifest) wins; otherwise the id the host handed back at `dev` register time
 * (authoritative); otherwise derived from the manifest's developer_email.
 */
export async function resolveAppId(appDir: string, manifest: AppManifest): Promise<string> {
  const publisher = resolvePublisher(manifest);
  if (publisher) return `${publisher}/${manifest.slug}`;

  const { appId } = await readSandboxIdentity(appDir, manifest.slug);
  if (appId) return appId;
  return `${publisherHandleFromEmail(manifest.developer_email)}/${manifest.slug}`;
}
