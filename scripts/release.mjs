import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { versionBump } from 'bumpp';
import { pack } from './pack.mjs';

function git(...args) {
    return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function cleanHead() {
    if (git('status', '--porcelain')) throw new Error('Commit your changes before releasing.');
    return git('rev-parse', 'HEAD');
}

async function publish(directory) {
    const head = cleanHead();
    const branch = git('symbolic-ref', '--short', 'HEAD');
    execSync('pnpm run check', { stdio: 'inherit' });

    // Choose the version in isolation. A failed check must leave the working tree untouched.
    for (const file of ['package.json', 'README.md', 'README.zh-CN.md', 'LICENSE', 'dist']) {
        fs.cpSync(file, path.join(directory, file), { recursive: true });
    }
    const { oldVersion, newVersion } = await versionBump({
        cwd: directory, files: ['package.json'], ignoreScripts: true,
    });
    const tag = `v${newVersion}`;
    const ref = `refs/tags/${tag}`;
    if (git('tag', '--list', tag) || git('ls-remote', '--tags', 'origin', ref)) {
        throw new Error(`Tag ${tag} already exists.`);
    }

    const archive = pack(directory, directory);
    execFileSync(process.execPath, ['test/compat.mjs', '--tarball', archive], { stdio: 'inherit' });
    if (cleanHead() !== head || git('symbolic-ref', '--short', 'HEAD') !== branch) {
        throw new Error('The checkout changed during the release checks.');
    }
    // After a failed upload, choose "as-is" in bumpp to retry the existing version commit.
    if (oldVersion !== newVersion) {
        fs.copyFileSync(path.join(directory, 'package.json'), 'package.json');
        git('commit', '-m', `release ${tag}`, '--', 'package.json');
    }
    const commit = cleanHead();
    const channel = newVersion.includes('-') ? 'next' : 'latest';
    execFileSync('npm', ['publish', archive, '--ignore-scripts', '--tag', channel], { stdio: 'inherit' });

    try {
        git('tag', '-a', tag, commit, '-m', `release ${tag}`);
        git('push', '--atomic', 'origin', `${commit}:refs/heads/${branch}`, ref);
    } catch (cause) {
        throw new Error(`npm already published ${tag}. Check the tag at ${commit} and push ${branch} and ${tag} to origin without republishing.`, { cause });
    }
}

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--dry-run')) throw new Error('Usage: pnpm release [--dry-run]');
if (args.includes('--dry-run') || process.env.npm_config_dry_run === 'true' || process.env.NPM_CONFIG_DRY_RUN === 'true') {
    // npm pack and npm install need to write to the temporary test directory.
    delete process.env.npm_config_dry_run;
    delete process.env.NPM_CONFIG_DRY_RUN;
    execSync('pnpm run release:check', { stdio: 'inherit' });
} else {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-release-'));
    try {
        await publish(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
