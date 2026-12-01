import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

// Deploys read from a playbook's git history, for the dashboard's events.
// Changes are merged when they are deployed, so the time a commit reached
// the main branch (its committer date on the first-parent history) is taken
// as the deploy time.

export interface GitDeploy {
  // repository@commit, unique per event.
  source: string;
  time: Date;
  label: string;
  url: string | null;
  files: string[];
}

// Paths whose changes reach usegalaxy.org (Main), per playbook. Test-, VGP-
// and service-only changes (Keycloak, mail, stats) are left out.
export const DEFAULT_PATHS: Record<string, string[]> = {
  'usegalaxy-playbook': ['env/main/', 'env/common/'],
  'infrastructure-playbook': [
    'group_vars/pulsar_servers/',
    'group_vars/jetstream2_pulsar_instances/',
    'group_vars/galaxy_servers/',
    'group_vars/galaxy_web_servers/',
    'group_vars/galaxy_main_',
    'group_vars/meta_galaxy_main/',
    'host_vars/login',
    'host_vars/jetstream2-',
    'templates/nginx/usegalaxy',
    'playbook-pulsar-servers.yaml',
    'playbook-galaxy-stack.yaml',
  ],
};

const RECORD = '\x1e';
const FIELD = '\x1f';
const MERGE_PR = /^Merge pull request #(\d+) from \S+/;

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

// owner/name of a GitHub remote, or null for any other remote.
export function githubRepo(remoteUrl: string): string | null {
  const match = remoteUrl
    .trim()
    .match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

// A PR merge is labelled with the PR title, the first line of the merge
// commit's body, and its number; anything else with its subject.
export function commitTitle(message: string): string {
  const lines = message.split('\n').map((line) => line.trim());
  const pr = lines[0].match(MERGE_PR);
  if (!pr) {
    return lines[0];
  }
  const title = lines.slice(1).find((line) => line !== '');
  return `${title ?? lines[0]} (#${pr[1]})`;
}

// The remote's main branch if the clone has one, else what is checked out.
function defaultRef(dir: string): string {
  try {
    git(dir, ['rev-parse', '--verify', '--quiet', 'origin/HEAD']);
    return 'origin/HEAD';
  } catch {
    return 'HEAD';
  }
}

// The repository's name and its GitHub owner/name, from the origin remote;
// without one, the directory name.
function repoOf(dir: string): { name: string; github: string | null } {
  let remote = '';
  try {
    remote = git(dir, ['remote', 'get-url', 'origin']);
  } catch {
    // no origin
  }
  const github = githubRepo(remote);
  return { name: github ? github.split('/')[1] : basename(dir), github };
}

/**
 * Commits on the first-parent history of `ref` since `since` that change a
 * file under one of `paths`, oldest first. Files are compared with the
 * first parent, so a PR merge lists everything the PR changed.
 */
export function readDeploys(
  dir: string,
  options: { since: Date; paths: string[]; ref?: string }
): GitDeploy[] {
  const ref = options.ref ?? defaultRef(dir);
  const { name: repo, github } = repoOf(dir);
  const short = repo.replace(/-playbook$/, '');

  const log = git(dir, [
    'log',
    ref,
    '--first-parent',
    '--diff-merges=first-parent',
    '--name-only',
    `--since=${options.since.toISOString()}`,
    `--format=${RECORD}%H${FIELD}%cI${FIELD}%B${FIELD}`,
  ]);
  const deploys: GitDeploy[] = [];
  for (const record of log.split(RECORD).slice(1)) {
    const [sha, date, message, names = ''] = record.split(FIELD);
    const files = names
      .split('\n')
      .map((name) => name.trim())
      .filter(Boolean);
    if (!files.some((file) => options.paths.some((p) => file.startsWith(p)))) {
      continue;
    }
    deploys.push({
      source: `${repo}@${sha.slice(0, 12)}`,
      time: new Date(date),
      label: `${short}: ${commitTitle(message)}`,
      url: github ? `https://github.com/${github}/commit/${sha}` : null,
      files,
    });
  }
  return deploys.reverse();
}

export function defaultPaths(dir: string): string[] | undefined {
  return DEFAULT_PATHS[repoOf(dir).name];
}
