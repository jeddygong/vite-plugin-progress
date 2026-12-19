import path from 'node:path';
import { wrapHooks } from './hooks';

// Each Rolldown format has its own watcher. A shared edit can reach its
// second watcher after the first has closed. Track the files of each task
// so that the first close knows how many formats still need to finish.
export function watchInputs<Round>(newRound: (formats: number) => Round) {
    const subscriptions = new Set<Set<string>>();
    const pending: { round: Round; participants: Set<Set<string>>; remaining: Set<Set<string>> }[] = [];
    return function createTask() {
        const files = new Set<string>();
        subscriptions.add(files);
        const changes = new Set<string>();
        let cwd = process.cwd();

        const track = wrapHooks<{ addWatchFile(id: string): void }>([
            'buildStart', 'resolveId', 'resolveDynamicImport', 'load', 'transform', 'moduleParsed',
            'buildEnd', 'renderStart', 'banner', 'footer', 'intro', 'outro', 'augmentChunkHash',
            'renderChunk', 'resolveFileUrl', 'generateBundle', 'writeBundle', 'closeBundle',
        ], handler => function (...args) {
            const addWatchFile = (id: string) => {
                this.addWatchFile(id);
                files.add(path.resolve(cwd, id));
            };
            return handler.apply(new Proxy(this, {
                get: (target, key) => key === 'addWatchFile' ? addWatchFile : Reflect.get(target, key),
            }), args);
        });

        return {
            track,
            modules(ids: Iterable<string>) {
                for (const id of ids) {
                    if (!path.isAbsolute(id)) continue;
                    files.add(path.normalize(id));
                    if (/[?#]/.test(id)) files.add(path.normalize(id.split(/[?#]/, 1)[0]));
                }
            },
            invalidate(id: string) { changes.add(path.resolve(cwd, id)); },
            begin(input: { cwd?: string }): Round {
                cwd = input.cwd ?? process.cwd();
                const participants = changes.size ? new Set([files]) : new Set(subscriptions);
                for (const id of changes) {
                    for (const peers of subscriptions) if (peers.has(id)) participants.add(peers);
                }
                changes.clear();
                const index = pending.findIndex(group => group.remaining.has(files) &&
                    group.participants.size === participants.size && [...participants].every(peer => group.participants.has(peer)));
                if (index >= 0) {
                    const group = pending[index];
                    group.remaining.delete(files);
                    if (!group.remaining.size) pending.splice(index, 1);
                    return group.round;
                }
                const round = newRound(participants.size);
                const remaining = new Set(participants);
                remaining.delete(files);
                if (remaining.size) pending.push({ round, participants, remaining });
                return round;
            },
        };
    };
}
