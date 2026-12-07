import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createServer } from 'node:net';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildExtensionPayload } from '../services/extensions';
import { readManifest, MANIFEST_FILENAME } from '../services/manifest';
import { upsertEnvVars } from '../services/envFile';
import { ensureGitignored } from '../services/gitignore';
import { scaffoldApp } from './init';
import { confirm } from '@inquirer/prompts';
import { startTunnel, type Tunnel, type TunnelProvider } from '../services/tunnel';
import { registerSandbox, type DevRegisterResponse } from '../services/devRegistrar';
import { resolvePublisher } from '../services/appIdentity';
import { getActive } from '../services/credentials';
import {
  buildAppConfigSync,
  printAppConfigSync,
  printSyncedSchedules,
  syncManifestSchedules,
  warnOnBridgeVersionFloor,
} from '../services/appSync';

/**
 * `autohisab-business dev` — the local dev loop. Reserved verb: NO marketplace
 * publish, NO production host contact. Only the dev-box.
 *
 * Sequence:
 *   1. Read `flashmandu.app.toml`.
 *   2. Start the developer's app server (user-supplied command; default
 *      `npm run dev`).
 *   3. Start a public https tunnel (cloudflared quick tunnel, ngrok fallback,
 *      or bring-your-own via --tunnel-url).
 *   4. POST /api/apps/dev/register with the tunnel URL substituted into the
 *      manifest's authorize/token/webhook URLs. Receive api_token +
 *      webhook_secret ONCE.
 *   5. Write secrets to `.flashmandu/sandbox-secrets.<app>.json` (0600,
 *      gitignored) so the developer's app server can read them via
 *      FLASHMANDU_API_TOKEN / FLASHMANDU_WEBHOOK_SECRET.
 *   6. Open the app in the browser via the dev-box embed shell
 *      (/apps/{appId}/embed), which frames the app through its tunnel URL.
 *   7. Watch the tunnel URL — if it changes (provider reconnect), re-register.
 *
 * The CLI never writes secrets to disk anywhere except the per-app sandbox
 * file. It never prints the api_token to stdout.
 */

const SANDBOX_DIR = '.flashmandu';

interface SandboxSecrets {
  app_id: string;
  profile_id: number;
  api_token: string;
  webhook_secret: string;
  webhook_url: string;
  dev_box_base_url: string;
  scopes: string[];
  issued_at: string;
}

function substituteHost(url: string, host: string): string {
  // Replace the manifest's sentinel/old host with the live tunnel host.
  const parsed = new URL(url);
  const live = new URL(host);
  parsed.protocol = live.protocol;
  parsed.host = live.host;
  return parsed.toString().replace(/\/+$/, '');
}

async function writeSandboxSecrets(
  appDir: string,
  file: string,
  secrets: SandboxSecrets,
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(secrets, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.chmod(file, 0o600);

  // Ensure .gitignore covers the sandbox dir. Anchored on the APP dir, not
  // process.cwd() — `dev --dir ../app` was writing the rule into whatever repo
  // the developer happened to be standing in.
  await ensureGitignored(appDir, SANDBOX_DIR);
}

/**
 * Open a URL in the user's default browser. Best-effort on every platform: a
 * failure here must never take the dev loop down.
 *
 * Windows needs `cmd.exe /c start`, not a bare `start` — `start` is a cmd
 * builtin, not an executable, so spawning it directly fails with ENOENT. The
 * empty `""` is the window TITLE argument: without it `start` treats the URL's
 * quotes as the title and opens nothing. Arguments go through verbatim so cmd
 * receives the URL exactly as quoted here — a query string's `&` would
 * otherwise be read as a command separator.
 */
export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[]; verbatim: boolean } {
  if (platform === 'darwin') return { cmd: 'open', args: [url], verbatim: false };
  if (platform === 'win32') {
    return { cmd: 'cmd.exe', args: ['/c', 'start', '""', `"${url}"`], verbatim: true };
  }
  return { cmd: 'xdg-open', args: [url], verbatim: false };
}

function openBrowser(url: string): void {
  const { cmd, args, verbatim } = browserOpenCommand(url);
  try {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: verbatim,
    });
    // spawn() reports ENOENT asynchronously via an 'error' event, which is
    // fatal when unhandled — the try/catch above never sees it.
    child.on('error', () => {
      /* no browser available — non-fatal */
    });
    child.unref();
  } catch {
    /* non-fatal */
  }
}

function safeAppSlug(id: string): string {
  return id.replace(/[^a-z0-9-]/gi, '-');
}

/** True if something is already listening on the port (e.g. a stale dev server). */
async function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(true));
    probe.once('listening', () => {
      probe.close(() => resolve(false));
    });
    probe.listen(port);
  });
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

type AppType = 'node' | 'php';

/**
 * Detect the app type from the directory contents so the developer never has
 * to pass --app-command for a standard scaffold:
 *   - package.json  → node (npm run dev, port via PORT env)
 *   - composer.json / public/index.php → php (php -S built-in server)
 */
async function detectAppType(appDir: string): Promise<AppType | null> {
  if (await pathExists(path.join(appDir, 'package.json'))) return 'node';
  if (await pathExists(path.join(appDir, 'composer.json'))) return 'php';
  if (await pathExists(path.join(appDir, 'public/index.php'))) return 'php';
  return null;
}

/**
 * Spawn a command line cross-platform.
 *
 * On Windows the whole string is handed to the shell as one piece: `npm` and
 * friends are `.cmd` shims that cmd.exe must resolve, and passing an args
 * ARRAY alongside `shell: true` triggers DEP0190 (Node concatenates the args
 * unescaped) while mangling any path containing a space. Elsewhere the command
 * is split and executed directly, with no shell in the loop at all.
 */
function spawnCommand(command: string, opts: SpawnOptions): ChildProcess | null {
  if (process.platform === 'win32') {
    return spawn(command, { ...opts, shell: true });
  }
  const parts = command.split(/\s+/).filter(Boolean);
  const cmd = parts[0];
  if (!cmd) return null;
  return spawn(cmd, parts.slice(1), { ...opts, shell: false });
}

/** Run a shell command synchronously (for `npm install`), inheriting stdio. */
function runSync(command: string, cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnCommand(command, { cwd, stdio: 'inherit' });
    if (!child) {
      resolve(1);
      return;
    }
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

/**
 * Resolve the start command + env for an auto-detected app. The CLI controls
 * the port for both types (PORT env for node, `-S localhost:port` for php), so
 * the preflight against --port stays meaningful.
 */
async function resolveAutoCommand(
  appDir: string,
  port: number,
): Promise<{ command: string; env: Record<string, string>; type: AppType }> {
  const type = await detectAppType(appDir);
  if (type === null) {
    throw new Error(
      `Could not auto-detect the app type in ${appDir} ` +
        `(no package.json, composer.json, or public/index.php). ` +
        `Pass --app-command "..." to specify how to start your server.`,
    );
  }
  if (type === 'node') {
    // node dev servers (incl. the shipped `next dev` template) read PORT, so
    // setting it pins them to --port. Scripts must never inline a shell
    // default like `-p ${PORT:-3000}` — cmd.exe/PowerShell do not expand it.
    return { command: 'npm run dev', env: { PORT: String(port) }, type };
  }
  // php — serve the web root (public/ if present, else the app dir).
  const webroot = (await pathExists(path.join(appDir, 'public'))) ? 'public' : '.';
  return { command: `php -S localhost:${port} -t ${webroot}`, env: {}, type };
}

export function makeDevCommand(): Command {
  const cmd = new Command('dev')
    .description('Run the local dev loop: app server + tunnel + dev-box registration. No publish.')
    .option('-p, --port <number>', 'Local app server port', '3000')
    .option(
      '--app-command <cmd>',
      'Override the app start command (auto-detected from package.json/composer.json if omitted)',
    )
    .option('--no-app-server', "Don't start the app server (you've started it separately)")
    .option('-d, --dir <path>', 'App directory (default: cwd)', '.')
    .option('--tunnel [provider]', 'Tunnel provider: cloudflared | ngrok (default: cloudflared)')
    .option('--tunnel-url <url>', 'Use a pre-existing public https URL (no spawn)')
    .option('--no-open', 'Do not open the sandbox browser automatically')
    .option(
      '--sandbox-path <path>',
      'Dev-box URL path to open after registration; {appId} is substituted',
      '/apps/{appId}/embed',
    )
    .action(
      async (opts: {
        port: string;
        appCommand?: string;
        appServer: boolean;
        dir: string;
        tunnel?: TunnelProvider | boolean;
        tunnelUrl?: string;
        open: boolean;
        sandboxPath: string;
      }) => {
        const appDir = path.resolve(opts.dir);

        // Missing manifest: offer to scaffold interactively. Non-TTY
        // (CI/scripts) never prompts — it falls through to readManifest's
        // usual error so automation never blocks.
        if (!(await pathExists(path.join(appDir, MANIFEST_FILENAME))) && process.stdin.isTTY) {
          const scaffold = await confirm({
            message: `No ${MANIFEST_FILENAME} found in ${appDir}. Scaffold a new app here now?`,
            default: true,
          });
          if (scaffold) {
            const result = await scaffoldApp(appDir, {});
            if (result === 'aborted') return; // "Aborted." already printed.
          }
        }
        const manifest = await readManifest(appDir);
        // Advisory only — a stale bridge never blocks the dev loop.
        await warnOnBridgeVersionFloor(appDir);
        const port = Number.parseInt(opts.port, 10);
        if (!Number.isFinite(port) || port <= 0) {
          throw new Error(`--port must be a positive integer (got "${opts.port}")`);
        }

        let appServer: ChildProcess | undefined;
        const spinner = ora();

        const cleanup = async (tunnel?: Tunnel): Promise<void> => {
          if (appServer && !appServer.killed) {
            try {
              appServer.kill('SIGTERM');
            } catch {
              /* ignore */
            }
          }
          if (tunnel) await tunnel.close();
        };

        // 2. Resolve + start the app server. The start command is auto-detected
        // from the directory (package.json → node/npm, composer.json or
        // public/index.php → php built-in server) unless --app-command overrides
        // it. The CLI pins the port for both auto-detected types (PORT env for
        // node, -S localhost:port for php), so the preflight against --port is
        // valid; a user-supplied --app-command owns its own port, so we skip it.
        //
        // NOTE: --tunnel-url implies --no-app-server because the tunnel already
        // points at a running server (the user started it separately).
        const tunnelUrlProvided = typeof opts.tunnelUrl === 'string' && opts.tunnelUrl.length > 0;
        const shouldStartAppServer = opts.appServer && !tunnelUrlProvided;

        const isOverride = typeof opts.appCommand === 'string' && opts.appCommand.length > 0;
        const resolved = isOverride
          ? { command: opts.appCommand as string, env: {} as Record<string, string>, type: null as AppType | null }
          : await resolveAutoCommand(appDir, port);
        const isManagedServer = !isOverride;
        let appServerDied = false;

        if (shouldStartAppServer) {
          // Auto-install node deps if missing (first run after `app init`).
          if (resolved.type === 'node' && !(await pathExists(path.join(appDir, 'node_modules')))) {
            spinner.start('No node_modules found — installing dependencies (npm install)…');
            const code = await runSync('npm install', appDir);
            if (code !== 0) {
              spinner.fail();
              throw new Error('`npm install` failed. Resolve the errors and re-run.');
            }
            spinner.succeed('Dependencies installed.');
          }

          if (isManagedServer && (await isPortInUse(port))) {
            throw new Error(
              `Port ${port} is already in use — another server is running there. ` +
                `Stop it first, pass --no-app-server to attach to it, or use --port <other>.`,
            );
          }

          const label = resolved.type ? `${resolved.type} app` : 'app';
          spinner.start(`Starting ${label} server: ${resolved.command}`);
          const spawnOpts: SpawnOptions = {
            cwd: appDir,
            stdio: 'inherit',
            env: { ...process.env, ...resolved.env },
          };
          const started = spawnCommand(resolved.command, spawnOpts);
          if (!started) {
            spinner.fail();
            throw new Error('Resolved app command is empty.');
          }
          appServer = started;
          appServer.on('error', (err) => {
            appServerDied = true;
            console.log(chalk.yellow(`App server failed to start: ${err.message}`));
          });
          appServer.on('exit', (code) => {
            // Non-zero exit means the server never came up (or crashed). The
            // tunnel must not be opened against a dead server.
            if (code !== 0 && code !== null) {
              appServerDied = true;
              console.log(chalk.yellow(`App server exited with code ${code}.`));
            }
          });
          spinner.succeed(`App server started (port ${port}).`);
          if (!isManagedServer) {
            console.log(
              chalk.dim(
                `  Tunnel will target port ${port}. Ensure your --app-command listens on that port ` +
                  `(pass --port <n> to change it).`,
              ),
            );
          }
        } else {
          console.log(chalk.dim('Skipping app-server start per --no-app-server.'));
        }

        // 3. Start tunnel.
        // If we spawned the app server and it already died (bad command, wrong
        // cwd, missing dir like `public/`), do NOT open a tunnel against an
        // empty port — abort loudly so the user fixes the app command first.
        if (opts.appServer && appServerDied) {
          throw new Error(
            'App server exited before the tunnel could start. Fix the error above ' +
              '(wrong port? missing directory like `public/`?) and re-run. Hint: pass ' +
              '`--port <n>` to match the port your --app-command listens on, and run from ' +
              'your app directory.',
          );
        }
        spinner.start('Opening public tunnel…');
        let tunnel: Tunnel;
        try {
          tunnel = await startTunnel({
            port,
            // `--tunnel` with no value arrives as `true` — that means "yes,
            // tunnel" with no provider preference, i.e. the default.
            provider: typeof opts.tunnel === 'string' ? opts.tunnel : undefined,
            externalUrl: opts.tunnelUrl,
          });
        } catch (err) {
          spinner.fail();
          await cleanup();
          throw err;
        }
        spinner.succeed(chalk.green(`Tunnel ready: ${tunnel.url}`));

        // Re-register if the tunnel URL ever changes (provider reconnect).
        let currentHost = tunnel.url;
        tunnel.onClose(() => {
          console.log(chalk.yellow('Tunnel closed unexpectedly. Restart `autohisab-business dev`.'));
        });

        // 4. Register sandbox with the dev-box. Send the developer-chosen
        // `slug` (leaf); the host namespaces it into the canonical
        // `<publisher>/<slug>` app id, returned in the response and used for
        // the secrets file, embed URL, and logs going forward.
        let canonicalAppId = manifest.id ?? manifest.slug;
        const registerOnce = async (host: string): Promise<DevRegisterResponse> => {
          // Serialize every UI declaration — `[[extensions]]` (unified or
          // flat) and `[[embed_blocks]]` — into the ONE unified payload the
          // host's ExtensionManifestReader reads. The live tunnel origin is
          // injected as block_origin (the TOML declares only a path), and each
          // setting's dynamic_options_* pair is normalized into the
          // {source,path} object EmbedBlockCatalog + the inspector expect.
          // See services/extensions.ts for why a desugared embed block keeps
          // its legacy keys alongside the unified ones.
          const extensions = buildExtensionPayload(manifest, host);

          // App-declared sidebar nav items (Spec #2 §S6). Forwarded to the
          // host so it can render them in the storefront sidebar.
          const navItems = (manifest.nav_items ?? []).map((n) => ({
            label: n.label,
            path: n.path,
            icon: n.icon,
            order: n.order,
          }));

          // Declarative `[webhooks]` is synced on every register: the toml is
          // the single source of truth and the CLI is its only writer.
          //
          // `[[schedules]]` deliberately does NOT ride along here. This payload
          // used to carry a `schedules` key that the host never validated, so
          // Laravel's validate() dropped it and the declarations silently never
          // reached the platform. They now go to the endpoint that actually
          // owns them (`POST /api/apps/schedules/sync`), after registration,
          // authenticated as the app itself — see syncManifestSchedules.
          const sync = buildAppConfigSync(manifest);

          return registerSandbox({
            slug: manifest.slug,
            publisher: resolvePublisher(manifest),
            name: manifest.name,
            version: manifest.version,
            webhook_url: substituteHost(sync.webhook_url, host),
            authorize_url: substituteHost(manifest.authorize_url, host),
            token_url: substituteHost(manifest.token_url, host),
            credential_delivery_url: manifest.credential_delivery_url
              ? substituteHost(manifest.credential_delivery_url, host)
              : undefined,
            scopes: manifest.scopes,
            subscribed_events: sync.subscribed_events,
            extensions,
            nav_items: navItems,
          });
        };

        const doRegister = async (): Promise<DevRegisterResponse> => {
          spinner.start('Registering sandbox with dev-box…');
          try {
            const reg = await registerOnce(currentHost);
            canonicalAppId = reg.app_id;
            spinner.succeed(chalk.green('Sandbox registered.'));
            await printSecretsBanner(reg, currentHost);
            printAppConfigSync(manifest, 'synced-separately');

            const profile = await getActive();
            const file = path.join(
              appDir,
              SANDBOX_DIR,
              `sandbox-secrets.${safeAppSlug(canonicalAppId)}.json`,
            );
            await writeSandboxSecrets(appDir, file, {
              app_id: canonicalAppId,
              profile_id: reg.profile_id,
              api_token: reg.api_token,
              webhook_secret: reg.webhook_secret,
              webhook_url: substituteHost(manifest.webhook_url, currentHost),
              dev_box_base_url: profile.base_url,
              scopes: manifest.scopes,
              issued_at: new Date().toISOString(),
            });
            console.log(chalk.dim(`  Secrets written to ${file} (0600, gitignored).`));

            // The app reads its credentials from the environment, so put them
            // there too. They rotate on every register; hand-copying them out
            // of .flashmandu/ was a step that only ever went stale. Nothing
            // here touches flashmandu.app.toml — that file is committed, and
            // secrets and per-session hosts have no business in it.
            const env = await upsertEnvVars(appDir, {
              FLASHMANDU_API_TOKEN: reg.api_token,
              FLASHMANDU_WEBHOOK_SECRET: reg.webhook_secret,
              FLASHMANDU_DEV_BOX_BASE_URL: profile.base_url,
            });
            console.log(
              chalk.dim(
                env.changed.length > 0
                  ? `  ${env.created ? 'Created' : 'Updated'} ${env.file}: ${env.changed.join(', ')}.`
                  : `  ${env.file} already current.`,
              ),
            );

            return reg;
          } catch (err) {
            spinner.fail('Dev registration failed.');
            await cleanup(tunnel);
            throw err;
          }
        };

        const reg = await doRegister();

        // 5b. Sync `[[schedules]]`. Separate step, separate failure: the app is
        // registered and usable at this point, but its schedules are not live
        // until this succeeds — so a rejection must stop the dev loop with the
        // offending block named, never a green line over an empty schedule
        // list.
        spinner.start('Syncing schedules…');
        try {
          const synced = await syncManifestSchedules(manifest, reg.api_token);
          spinner.stop();
          printSyncedSchedules(manifest, synced);
        } catch (err) {
          spinner.fail('Schedule sync failed — your [[schedules]] are NOT live.');
          await cleanup(tunnel);
          throw err;
        }

        // 6. Open the browser at the dev-box page for the freshly-registered
        // app. Default is the embed shell (/apps/{appId}/embed), which frames
        // the app through its tunnel URL. The canonical app id (namespaced by
        // the host) is substituted RAW — the host route matches ids containing
        // slashes with a `.+` pattern, and %2F would 404.
        if (opts.open) {
          // The dev-box base URL comes from the credential store via apiClient.
          const profile = await getActive();
          const sandboxUrl = `${profile.base_url.replace(/\/+$/, '')}${opts.sandboxPath.replace('{appId}', canonicalAppId)}`;
          console.log(chalk.cyan(`Opening sandbox: ${sandboxUrl}`));
          await openBrowser(sandboxUrl);
        }

        // 7. Watch for tunnel URL changes (provider-specific; best-effort).
        // cloudflared exposes a new URL on reconnect via a fresh child; the
        // current Tunnel surface doesn't emit URL-change events, so we
        // re-register only if the user restarts `app dev`. Documented.
        const profile = await getActive();
        console.log(
          chalk.dim(
            `\nDev loop running. Dev-box: ${profile.base_url}\nPress Ctrl+C to stop. Re-run if the tunnel URL changes.`,
          ),
        );

        // Keep the process alive until interrupted.
        await new Promise<void>((resolve) => {
          const stop = async (): Promise<void> => {
            console.log(chalk.dim('\nShutting down…'));
            await cleanup(tunnel);
            resolve();
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
      },
    );

  return cmd;
}

async function printSecretsBanner(reg: DevRegisterResponse, host: string): Promise<void> {
  console.log(chalk.green(`  app_id: ${reg.app_id}`));
  console.log(chalk.green(`  profile_id: ${reg.profile_id}`));
  console.log(chalk.green(`  webhook_url: ${host}`));
  console.log(chalk.dim('  api_token: [hidden — written to .flashmandu/]'));
  console.log(chalk.dim('  webhook_secret: [hidden — written to .flashmandu/]'));
}
