import { statSync, unwatchFile, watchFile, type Stats } from 'node:fs';
import path from 'node:path';

function modifiedSecond(id: string) {
    try {
        const stat = statSync(id, { bigint: true, throwIfNoEntry: false });
        return stat && stat.mtimeNs / 1_000_000_000n;
    } catch {
        // An unreadable timestamp is not evidence of a deletion.
        return null;
    }
}

// Older Rolldown pollers report only the registered path. A rename can
// therefore report both a directory and its direct child in separate builds.
export function legacyPollChanges(interval = 100, spellings: (id: string) => Iterable<string>) {
    const watched = new Set<string>();
    const children = new Map<string, string[]>();
    const snapshots = new Map<string, { second: ReturnType<typeof modifiedSecond>; matches: Set<string> }>();
    const observers = new Map<string, (current: Stats, previous: Stats) => void>();

    function neighbors(id: string) {
        const result = new Set<string>();
        for (const name of spellings(id)) {
            const parent = path.dirname(name);
            if (parent !== name && watched.has(parent)) result.add(parent);
            for (const child of children.get(name) ?? []) result.add(child);
        }
        return result;
    }

    function observe(id: string) {
        if (snapshots.has(id)) return;
        const snapshot = { second: modifiedSecond(id), matches: new Set([id]) };
        snapshots.set(id, snapshot);
        if (snapshot.second === null) return;
        // The native poller silently adopts a timestamp that moves backwards.
        // Follow only those rewinds. Forward changes belong to onInvalidate so
        // neither format consumes the change before the other can join it.
        function rewound(current: Stats, previous: Stats) {
            if (!current.nlink || current.mtimeMs >= previous.mtimeMs) return;
            const second = modifiedSecond(id);
            if (second != null && snapshot.second != null && second < snapshot.second) {
                snapshot.second = second;
                snapshot.matches = new Set([id]);
            }
        }
        watchFile(id, { persistent: false, interval }, rewound);
        observers.set(id, rewound);
    }

    return {
        register(id: string) {
            if (watched.has(id)) return;
            watched.add(id);
            const parent = path.dirname(id);
            if (parent !== id) {
                const entries = children.get(parent);
                if (entries) entries.push(id);
                else children.set(parent, [id]);
            }
            // Most module IDs have no watched parent or child and need no stat.
            const adjacent = neighbors(id);
            if (!adjacent.size) return;
            observe(id);
            for (const key of adjacent) observe(key);
        },
        close() {
            for (const [id, listener] of observers) unwatchFile(id, listener);
            observers.clear();
        },
        related(id: string): Iterable<string> {
            const source = snapshots.get(id);
            if (!source) return [id];
            const second = modifiedSecond(id);
            // A later watcher can report a path already included by the first.
            if (second === null) return [id];
            if (second === source.second) return source.matches;
            const matches = new Set([id]);
            source.second = second;
            source.matches = matches;
            for (const key of matches) {
                for (const neighbor of neighbors(key)) {
                    if (matches.has(neighbor)) continue;
                    observe(neighbor);
                    const snapshot = snapshots.get(neighbor)!;
                    const next = modifiedSecond(neighbor);
                    if (next === null || next === snapshot.second) continue;
                    // The native poller emits for creation, deletion or a
                    // strictly newer whole second. A timestamp can go backwards.
                    const changed = snapshot.second !== null && (next === undefined || snapshot.second === undefined || next > snapshot.second);
                    snapshot.second = next;
                    snapshot.matches = changed ? matches : new Set([neighbor]);
                    if (changed) matches.add(neighbor);
                }
            }
            return matches;
        },
    };
}
