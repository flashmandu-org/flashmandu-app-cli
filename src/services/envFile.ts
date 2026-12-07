import { promises as fs } from 'node:fs';
import path from 'node:path';

import { ensureGitignored } from './gitignore';

export interface EnvUpsertResult {
  /** Absolute path of the file written. */
  file: string;
  /** True when the file did not exist before this call. */
  created: boolean;
  /** Keys whose value changed (or that were added). */
  changed: string[];
}

/** A value needs quoting when it carries whitespace, `#`, or its own quotes. */
function renderValue(value: string): string {
  return /[\s#"'$`\\]/.test(value) ? JSON.stringify(value) : value;
}

function parseValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length > 1)
  ) {
    return trimmed.slice(1, -1);
  }
  // An unquoted value ends at the first ` #` comment.
  return trimmed.replace(/\s+#.*$/, '');
}

/**
 * Write `vars` into `<dir>/.env`, replacing existing keys IN PLACE and
 * appending the rest — every other line, comment and blank included, survives.
 *
 * This is what stops a developer hand-copying rotating sandbox credentials out
 * of `.flashmandu/sandbox-secrets.*.json` on every `dev` run. Secrets belong in
 * the environment, never in `flashmandu.app.toml`: the manifest is committed,
 * `.env` is not.
 *
 * The file is created 0600 and added to `.gitignore` — a token that lands in
 * git is a token that has to be rotated.
 */
export async function upsertEnvVars(
  dir: string,
  vars: Record<string, string>,
): Promise<EnvUpsertResult> {
  const file = path.join(dir, '.env');

  let raw = '';
  let created = false;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    created = true;
  }

  const lines = raw === '' ? [] : raw.split('\n');
  const changed: string[] = [];

  for (const [key, value] of Object.entries(vars)) {
    const rendered = `${key}=${renderValue(value)}`;
    const idx = lines.findIndex((l) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(l));

    if (idx === -1) {
      lines.push(rendered);
      changed.push(key);
      continue;
    }

    const current = parseValue((lines[idx] ?? '').replace(/^\s*(export\s+)?[^=]+=/, ''));
    if (current === value) continue;

    lines[idx] = rendered;
    changed.push(key);
  }

  if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');

  await fs.writeFile(file, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  // writeFile's mode is masked by umask and ignored entirely for a file that
  // already existed; chmod is the only way to be sure.
  await fs.chmod(file, 0o600);
  await ensureGitignored(dir, '.env');

  return { file, created, changed };
}
