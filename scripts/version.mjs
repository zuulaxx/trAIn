/**
 * Version du site, écrite dans public/version.json au déploiement (commande de build de
 * wrangler.toml, lancée par Cloudflare avant chaque mise en ligne).
 *
 * Version = numéro de la dernière pull request fusionnée sur main, date = heure de sa
 * fusion : c'est la dernière modification du site. Les mises à jour quotidiennes des
 * données (GitHub Actions) ne sont pas des pull requests : elles ne changent pas la version.
 *
 * Sources, dans l'ordre : l'API GitHub (publique), puis l'historique git local (commits
 * « Merge pull request #N »). Ne fait jamais échouer le déploiement : sans information,
 * le fichier n'est pas écrit et le site affiche la version comme inconnue.
 */
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const REPO = 'zuulaxx/trAIn';
const OUT = new URL('../public/version.json', import.meta.url);

async function fromGitHub() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=50`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'trAIn-build' }, signal: ctl.signal,
    });
    if (!r.ok) return null;
    const merged = (await r.json()).filter((p) => p.merged_at).sort((a, b) => b.merged_at.localeCompare(a.merged_at));
    return merged[0] ? { pr: merged[0].number, date: merged[0].merged_at, source: 'github' } : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

function fromGit() {
  try {
    const out = execFileSync('git', ['log', '--merges', '-50', '--format=%cI%x09%s'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of out.split('\n')) {
      const [date, subject] = line.split('\t');
      const m = /Merge pull request #(\d+)/.exec(subject || '');
      if (m) return { pr: Number(m[1]), date: new Date(date).toISOString(), source: 'git' };
    }
  } catch { /* pas de git ou historique tronqué */ }
  return null;
}

const v = (await fromGitHub()) || fromGit();
if (v) {
  writeFileSync(OUT, JSON.stringify(v) + '\n');
  console.log(`version.json : version ${v.pr} du ${v.date} (${v.source})`);
} else console.log('version.json : version inconnue (ni API GitHub ni historique git)');
