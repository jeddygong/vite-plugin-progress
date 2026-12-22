import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { versionBump } from 'bumpp';
import prompts from 'prompts';
import semver from 'semver';
import { pack } from './pack.mjs';

const registry = 'https://registry.npmjs.org/';

function cleanHead(git) {
    if (git('status', '--porcelain')) throw new Error('Commit your changes before releasing.');
    return git('rev-parse', 'HEAD');
}

function checkRefs(git, head, branch, tag, retryManifest) {
    const branchRef = `refs/heads/${branch}`;
    const tagRef = `refs/tags/${tag}`;
    if (git('remote', 'get-url', '--push', '--all', 'origin') !== git('remote', 'get-url', 'origin')) {
        throw new Error('Use a single origin URL for both the release checks and the push.');
    }
    const refs = git('ls-remote', '--refs', 'origin', branchRef, tagRef).split(/\r?\n/);
    const find = ref => refs.find(line => line.endsWith(`\t${ref}`))?.split('\t')[0];
    if (git('tag', '--list', tag) || find(tagRef)) throw new Error(`Tag ${tag} already exists.`);

    const remote = find(branchRef);
    if (remote === head) return;
    // A failed upload leaves one local version commit. Never include unrelated commits on retry.
    if (retryManifest && remote && git('show', '-s', '--format=%P %s', head) === `${remote} release ${tag}` &&
        git('diff', '--name-only', remote, head) === 'package.json') {
        const original = JSON.parse(git('show', `${remote}:package.json`));
        if (isDeepStrictEqual({ ...original, version: retryManifest.version }, retryManifest)) return;
    }
    throw new Error(`Synchronize ${branch} with origin/${branch} before releasing.`);
}

function checkNpm(run, name, version, channel) {
    const query = (...args) => JSON.parse(run('npm', [
        ...args, '--json', '--prefer-online', '--registry', registry,
    ], { encoding: 'utf8' }));
    const metadata = query('view', name, 'versions', 'dist-tags');
    const versions = metadata?.versions;
    const tags = metadata?.['dist-tags'];
    if (!Array.isArray(versions) || !tags || typeof tags !== 'object' || Array.isArray(tags)) {
        throw new Error(`Cannot verify the published versions and dist-tags of ${name}.`);
    }
    if (versions.includes(version)) throw new Error(`${name}@${version} is already published. See RELEASE.md before retrying.`);
    const tagged = tags[channel];
    if (tagged !== undefined) {
        if (!semver.valid(tagged) || !versions.includes(tagged)) throw new Error(`Cannot verify npm tag ${channel} for ${name}.`);
        if (semver.lte(version, tagged)) throw new Error(`Choose a version newer than npm tag ${channel} (${tagged}).`);
    }
    const user = query('whoami');
    if (!user || query('access', 'list', 'collaborators', name)[user] !== 'read-write') {
        throw new Error(`The current npm account needs read-write access to ${name} on ${registry}.`);
    }
}

async function publish(directory, { root, run, bump, prompt = prompts, packArchive }) {
    const git = (...args) => run('git', args, { encoding: 'utf8' }).trim();
    const head = cleanHead(git);
    const branch = git('symbolic-ref', '--short', 'HEAD');
    run('pnpm', ['run', 'check'], { stdio: 'inherit' });

    // Choose the version in isolation. A failed check must leave the working tree untouched.
    for (const file of ['package.json', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE', 'dist']) {
        fs.cpSync(path.join(root, file), path.join(directory, file), { recursive: true });
    }
    const manifest = path.join(directory, 'package.json');
    const { oldVersion, newVersion } = await bump({
        cwd: directory, files: ['package.json'], ignoreScripts: true,
    });
    const candidate = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const { name } = candidate;
    if (candidate.version !== newVersion) throw new Error('The candidate version does not match the selected version.');
    const selected = semver.parse(newVersion);
    // npm normalizes the registry version, including stripping build metadata.
    // Keep the manifest, npm version and Git tag in agreement.
    if (!selected || selected.version !== newVersion) throw new Error('Select a canonical npm version such as 0.1.0 or 0.1.0-rc.1.');
    if (semver.lt(selected, oldVersion)) throw new Error(`Choose a version at or above the current version (${oldVersion}).`);
    const channel = selected.prerelease.length ? 'next' : 'latest';
    if (channel === 'latest' && branch !== 'main') throw new Error('Stable releases must be published from main.');
    // bumpp normalizes custom input before returning the version it wrote.
    const { confirmed } = await prompt({
        type: 'confirm', name: 'confirmed', initial: false,
        message: `Publish ${name}@${newVersion} to npm with tag ${channel}?`,
    });
    if (!confirmed) throw new Error('Release cancelled.');

    const tag = `v${newVersion}`;
    const ref = `refs/tags/${tag}`;
    const retry = oldVersion === newVersion;
    const archive = packArchive(directory, directory, tag);
    run(process.execPath, ['test/compat.mjs', '--tarball', archive], { stdio: 'inherit' });
    checkNpm(run, name, newVersion, channel);
    checkRefs(git, head, branch, tag, retry ? candidate : undefined);
    if (cleanHead(git) !== head || git('symbolic-ref', '--short', 'HEAD') !== branch) {
        throw new Error('The checkout changed during the release checks.');
    }
    if (!retry) {
        fs.copyFileSync(manifest, path.join(root, 'package.json'));
        git('commit', '-m', `release ${tag}`, '--', 'package.json');
    }

    const commit = cleanHead(git);
    const branchUpdate = `${commit}:refs/heads/${branch}`;
    // Probe the same two refs without creating a tag or running side-effecting pre-push hooks.
    git('push', '--dry-run', '--no-verify', '--atomic', '--no-follow-tags', 'origin', branchUpdate, `${commit}:${ref}`);
    try {
        run('npm', ['publish', archive, '--ignore-scripts', '--tag', channel, '--registry', registry], { stdio: 'inherit' });
    } catch (cause) {
        throw new Error(`Check whether ${name}@${newVersion} reached npm before retrying. See RELEASE.md.`, { cause });
    }
    try {
        git('tag', '-a', tag, commit, '-m', `release ${tag}`);
        git('push', '--atomic', '--no-follow-tags', 'origin', branchUpdate, ref);
    } catch (cause) {
        throw new Error(`npm already published ${tag}. Verify ${commit} and push ${branch} and ${tag} without republishing. See RELEASE.md.`, { cause });
    }
}

export async function release(args, tools, env = process.env) {
    if (args.some(arg => arg !== '--dry-run')) throw new Error('Usage: pnpm release [--dry-run]');
    if (args.includes('--dry-run') || env.npm_config_dry_run === 'true' || env.NPM_CONFIG_DRY_RUN === 'true') {
        // npm pack and npm install need to write to the temporary test directory.
        const childEnv = { ...env };
        delete childEnv.npm_config_dry_run;
        delete childEnv.NPM_CONFIG_DRY_RUN;
        tools.run('pnpm', ['run', 'release:check'], { stdio: 'inherit', env: childEnv });
        return;
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-release-'));
    try {
        await publish(directory, tools);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    await release(process.argv.slice(2), { root: process.cwd(), run: execFileSync, bump: versionBump, packArchive: pack });
}
