import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Ensure `entry` is listed in `<dir>/.gitignore`, creating the file when it
 * does not exist.
 *
 * Best-effort by design: the CLI writes developer secrets into the app dir
 * (`.flashmandu/`, `.env`), and a repo that cannot be edited must never take
 * the dev loop down — it just means the developer keeps their own ignore rules.
 */
export async function ensureGitignored(dir: string, entry: string): Promise<void> {
  const file = path.join(dir, '.gitignore');

  try {
    let lines: string[] = [];
    try {
      lines = (await fs.readFile(file, 'utf8')).split('\n');
    } catch {
      /* create */
    }

    // A bare `.env` rule also covers `.env`; match on the exact entry only —
    // negations (`!.env`) are the developer's business, not ours to reconcile.
    if (lines.some((l) => l.trim() === entry)) return;

    lines.push('', entry, '');
    await fs.writeFile(file, lines.join('\n'), 'utf8');
  } catch {
    /* best-effort */
  }
}
