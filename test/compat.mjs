import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pack } from '../scripts/pack.mjs';

const defaults = ['5.0.0', '5.4.21', '6.4.0', '6.4.6', '7.3.0', '7.3.8', '8.0.0', '8.4.1', '8.4.3'];
const buildTests = ['build.test.mjs', 'late-output.test.mjs', 'output-validation.test.mjs', 'worker-output.test.mjs'];
const args = process.argv.slice(2);
const archive = args[0] === '--tarball' ? args.splice(0, 2)[1] : undefined;
if (process.argv[2] === '--tarball' && !archive) throw new Error('Provide a path after --tarball');
const versions = args.length ? args : defaults;
for (const version of versions) {
    if (!/^[5-8]\.\d+\.\d+$/.test(version)) throw new Error(`Expected an exact Vite version, got ${version}`);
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
    for (const version of new Set(versions)) {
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
            dependencies: { vite: version, 'vite-plugin-progress': 'file:../plugin.tgz', ...types },
        }));
        execSync('npm install --strict-peer-deps --no-audit --no-fund', { cwd, stdio: 'inherit' });
        checkTypes(cwd, standalone);
        execFileSync(process.execPath, ['--test', ...buildTests, 'watch.test.mjs'], { cwd, stdio: 'inherit' });
    }
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
