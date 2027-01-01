#!/usr/bin/env node
// Production release: date version (scripts/release-version.mjs) injected as
// the single source of truth into the frontend build (__APP_VERSION__) and
// the Worker vars APP_VERSION / APP_COMMIT / APP_DEPLOYED_AT, deployed with
// the Cloudflare Worker --tag vYY.MM.DD.x, and only then is the git tag
// pushed to claim the number. Dev/preview builds show "dev" and claim
// nothing. Requires CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID in the
// environment and a clean tree whose HEAD is already pushed.
// WRANGLER_CONFIG may point at a production config that replicates the live
// bindings/vars (USERNAME, KV id, custom domain, workers_dev=false);
// --keep-vars preserves dashboard vars/secrets not present in the config.
import { execFileSync } from 'node:child_process';
import { computeRelease } from './release-version.mjs';

function run(cmd, args, env = {}) {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
}
function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

if (git(['status', '--porcelain'])) throw new Error('working tree is not clean');
const head = git(['rev-parse', 'HEAD']);
git(['fetch', '--quiet', 'origin']);
if (!git(['branch', '-r', '--contains', head])) {
  throw new Error('HEAD is not on any pushed remote branch; push first');
}

const release = computeRelease();
console.log('release', JSON.stringify(release));

run('pnpm', ['run', 'build'], { APP_VERSION: release.version });

const wranglerArgs = ['wrangler', 'deploy', '--tag', release.tag, '--keep-vars',
  '--var', `APP_VERSION:${release.version}`,
  '--var', `APP_COMMIT:${release.commit}`,
  '--var', `APP_DEPLOYED_AT:${release.deployedAt}`];
if (process.env.WRANGLER_CONFIG) wranglerArgs.push('--config', process.env.WRANGLER_CONFIG);
run('npx', wranglerArgs);

git(['tag', release.tag]);
try {
  run('git', ['push', 'origin', release.tag]);
} catch {
  const origin = git(['remote', 'get-url', 'origin']);
  const ssh = origin.replace(/^https:\/\/github\.com\//, 'git@github.com:');
  run('git', ['push', ssh, release.tag], {
    GIT_SSH_COMMAND: 'ssh -i ~/.ssh/subpanel-deploy -o IdentitiesOnly=yes',
  });
}
console.log(`deployed ${release.version} (${release.tag}) commit ${release.commit}`);
