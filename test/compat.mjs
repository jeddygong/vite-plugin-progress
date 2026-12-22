import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pack } from '../scripts/pack.mjs';

const defaults = ['5.0.0', '5.4.21', '6.0.1', '6.4.6', '7.0.0', '7.1.4', '7.3.8', '8.0.0', '8.4.1', '8.4.3', '8.4.5'];
const compressionVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).devDependencies['vite-plugin-compression'];
const buildTests = ['build.test.mjs', 'late-output.test.mjs', 'output-validation.test.mjs', 'worker-output.test.mjs'];
const args = process.argv.slice(2);
const archive = args[0] === '--tarball' ? args.splice(0, 2)[1] : undefined;
if (process.argv[2] === '--tarball' && !archive) throw new Error('Provide a path after --tarball');
const exact = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
const requested = args.length ? args : defaults;
// A scheduled job tests dist-tags such as latest and beta before the peer range includes them.
const tags = requested.every(name => exact.test(name)) ? {} : JSON.parse(execSync('npm view vite dist-tags --json', { encoding: 'utf8' }));

// Compare release numbers only: a prerelease of the latest version is behind it.
function ahead(version, latest) {
    const [current, newest] = [version, latest].map(name => exact.exec(name).slice(1, 4).map(Number));
    const index = current.findIndex((part, i) => part !== newest[i]);
    return index >= 0 && current[index] > newest[index];
}

const versions = new Set();
// Exact versions must satisfy the peer range. A dist-tag can point beyond it.
const unpinned = new Set();
for (const name of requested) {
    const version = exact.test(name) ? name : tags[name];
    if (!version) throw new Error(`Expected an exact Vite version or a dist-tag, got ${name}`);
    if (Number(exact.exec(version)[1]) < 5) throw new Error(`Vite ${version} predates the supported range`);
    if (version !== name) {
        // A prerelease tag stays behind latest between release cycles.
        if (exact.exec(version)[4] && tags.latest && !ahead(version, tags.latest)) {
            process.stdout.write(`Skipping ${name} (${version}), which is behind latest (${tags.latest})\n`);
            continue;
        }
        process.stdout.write(`Resolved ${name} to Vite ${version}\n`);
        unpinned.add(version);
    }
    versions.add(version);
}

function checkTypes(cwd, standalone) {
    const tsc = ['node_modules/typescript/bin/tsc', '--strict', '--noEmit', '--target', 'ESNext'];
    const options = { cwd, stdio: 'inherit' };
    execFileSync(process.execPath, [...tsc, '--module', 'ESNext', '--moduleResolution', 'bundler', 'config.mts'], options);
    execFileSync(process.execPath, [...tsc, '--module', 'NodeNext', 'config.mts', 'config.cts'], options);
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--project', standalone], options);
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-compat-'));
try {
    const tarball = archive || pack(directory);
    fs.copyFileSync(tarball, path.join(directory, 'plugin.tgz'));
    // Install outside the Vite projects so neither Vite nor its Node types can
    // satisfy an accidental dependency in the plugin's public declarations.
    const standalone = path.join(directory, 'standalone');
    fs.cpSync('test/consumer/standalone-types', standalone, { recursive: true });
    fs.writeFileSync(path.join(standalone, 'package.json'), JSON.stringify({ private: true }));
    execSync('npm install --legacy-peer-deps --ignore-scripts --no-audit --no-fund ../plugin.tgz', { cwd: standalone, stdio: 'inherit' });
    for (const version of versions) {
        process.stdout.write(`Testing Vite ${version}\n`);
        const cwd = path.join(directory, version);
        fs.cpSync('test/consumer', cwd, { recursive: true });
        for (const test of buildTests) fs.copyFileSync(path.join('test', test), path.join(cwd, test));
        // Vite 5.0.0's FSWatcher declaration predates the ref/unref methods in newer Node types.
        const types = version === '5.0.0'
            ? { typescript: '5.3.3', '@types/node': '18.17.19' }
            : { typescript: '5.9.3', '@types/node': '22.19.3' };
        fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
            private: true,
            // Only Vite's esbuild dependency needs to run its binary installer in the test project.
            allowScripts: { esbuild: true },
            dependencies: { vite: version, 'vite-plugin-progress': 'file:../plugin.tgz', 'vite-plugin-compression': compressionVersion, ...types },
        }));
        const peers = unpinned.has(version) ? '--legacy-peer-deps' : '--strict-peer-deps';
        execSync(`npm install ${peers} --no-audit --no-fund`, { cwd, stdio: 'inherit' });
        checkTypes(cwd, standalone);
        execFileSync(process.execPath, ['--test', ...buildTests, 'watch.test.mjs'], { cwd, stdio: 'inherit' });
    }
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
