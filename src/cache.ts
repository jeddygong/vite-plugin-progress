import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface BuildCounts {
    cacheTransformCount: number;
    cacheChunkCount: number;
}

export function getCachePath(root: string, cacheDir: string, environment: string, workerInput?: unknown): string {
    // Keep the original single-environment cache for Vite 5 and client builds.
    let identity = environment === 'client' ? root : `${root}\0${environment}`;
    if (workerInput !== undefined) identity += `\0worker\0${JSON.stringify(workerInput)}`;
    const key = createHash('sha256').update(identity).digest('hex').slice(0, 16);
    return path.join(cacheDir, 'vite-plugin-progress', key + '.json');
}

export function getCacheData(filePath: string, root?: string): BuildCounts {
    try {
        // Reuse counts from the previous plugin version on the first build after upgrading.
        const source = !root || fs.existsSync(filePath) ? filePath : path.join(root, 'node_modules', '.progress', 'index.json');
        const { cacheTransformCount, cacheChunkCount } = JSON.parse(fs.readFileSync(source, 'utf8'));
        if (Number.isSafeInteger(cacheTransformCount) && cacheTransformCount >= 0 &&
            Number.isSafeInteger(cacheChunkCount) && cacheChunkCount >= 0) {
            return { cacheTransformCount, cacheChunkCount };
        }
    } catch {
        // Missing, inaccessible and incomplete caches all use the first-build estimate.
    }
    return { cacheTransformCount: 0, cacheChunkCount: 0 };
}

export function setCacheData(filePath: string, data: BuildCounts): void {
    // Rename a complete file so a concurrent build never reads a partial write.
    const temporary = filePath + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify(data));
        fs.renameSync(temporary, filePath);
    } catch {
        // A read-only cache must not turn a successful build into a failure.
        fs.unlink(temporary, () => {
            // Cleanup is best effort, including when the write never created a file.
        });
    }
}
