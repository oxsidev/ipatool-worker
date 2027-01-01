#!/usr/bin/env node
// Date-based release version: YY.MM.DD.x in Asia/Singapore time, where x is
// the nth successful production deploy of this project that day (from 1, no
// zero padding). x is derived from existing git tags vYY.MM.DD.* (max x + 1);
// the tag is pushed only after a successful production deploy, so failed or
// preview deploys never consume a number. Pages and health checks show the
// version without the v prefix; the git tag and the Cloudflare Worker
// deployment --tag carry it. package.json "version" stays at the upstream
// baseline value and is never rewritten to a date string.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function singaporeDatePrefix(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}.${get('month')}.${get('day')}`;
}

export function nextVersion(tags, prefix) {
  let max = 0;
  const re = new RegExp(`^v${prefix.replaceAll('.', '\\.')}\\.(\\d+)$`);
  for (const tag of tags) {
    const m = re.exec(tag.trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}.${max + 1}`;
}

function git(args) {
  // On the deploy boxes the GitHub SSH key is not the default identity.
  const env = { ...process.env };
  if (!env.GIT_SSH_COMMAND) {
    env.GIT_SSH_COMMAND = 'ssh -i ~/.ssh/subpanel-deploy -o IdentitiesOnly=yes';
  }
  return execFileSync('git', args, { encoding: 'utf8', env }).trim();
}

export function computeRelease({ fetch = true, now = new Date() } = {}) {
  if (fetch) git(['fetch', '--tags', '--quiet', 'origin']);
  const prefix = singaporeDatePrefix(now);
  const tags = git(['tag', '--list', `v${prefix}.*`]).split('\n').filter(Boolean);
  const version = nextVersion(tags, prefix);
  return {
    version,
    tag: `v${version}`,
    commit: git(['rev-parse', 'HEAD']),
    deployedAt: now.toISOString(),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check-clean') && git(['status', '--porcelain'])) {
    console.error('working tree is not clean; deploy only from a pushed clean commit');
    process.exit(1);
  }
  const release = computeRelease({ fetch: !args.has('--no-fetch') });
  if (args.has('--json')) console.log(JSON.stringify(release));
  else console.log(release.version);
}
