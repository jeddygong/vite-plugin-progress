import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Rolldown } from 'vite';
import { wrapHooks } from './hooks';
import { createWatchFilter } from './watch-filter';
import { legacyPollChanges } from './watch-poll';

function watchesDirectoriesRecursively(version: string) {
    // Rolldown 1.2.10 added recursive addWatchFile directory subscriptions.
    const [major, minor, patch] = version.split(/[.-]/, 3).map(Number);
    return major > 1 || (major === 1 && (minor > 2 || (minor === 2 && patch >= 10)));
}

function* containingPaths(id: string) {
    for (;;) {
        yield id;
        const parent = path.dirname(id);
        if (id === parent) return;
        id = parent;
    }
}

function physicalPath(id: string): string {
    try {
        return realpathSync.native(id);
    } catch {
        // A removal is reported after the file disappears. Its parent can
        // still resolve an alias or the filesystem's actual letter case.
        const parent = path.dirname(id);
        return parent === id ? id : path.join(physicalPath(parent), path.basename(id));
    }
}

function watchAliases() {
    const registrations = new Set<string>();
    const aliases = new Set<string>();
    const recursiveRoots = new Set<string>();
    const scanned = new Map<string, string>();

    function under(id: string, directory: string) {
        const prefix = directory.endsWith(path.sep) ? directory : directory + path.sep;
        return id === directory || id.startsWith(prefix);
    }

    function remember(id: string, target: string) {
        if (id === target || aliases.has(id)) return;
        const parent = path.dirname(id);
        if (id === parent) return;
        const physicalParent = physicalPath(parent);
        if (path.join(physicalParent, path.basename(id)) !== target) aliases.add(id);
        remember(parent, physicalParent);
    }

    function spellings(id: string) {
        const names = new Set([id]);
        if (!aliases.size) return names;
        const target = physicalPath(id);
        names.add(target);
        for (const alias of aliases) {
            // Polling follows the current target, including after a symlink
            // has been redirected or removed between builds.
            const base = physicalPath(alias);
            if (base === target) names.add(alias);
            else if (under(target, base)) names.add(path.join(alias, path.relative(base, target)));
        }
        return names;
    }

    function stat(id: string) {
        try { return statSync(id, { bigint: true, throwIfNoEntry: false }); }
        catch { return undefined; }
    }

    function fileIdentity(id: string) {
        const info = stat(id);
        return info?.isFile() && info.nlink > 1n ? `${info.dev}:${info.ino}` : undefined;
    }

    // A recursive poller traverses directory links beneath a registered
    // root as well as links named explicitly by addWatchFile. Inspect a
    // root lazily when an edit outside its spelling could reach it.
    function inspectLinks(root: string) {
        const pending = [{ dir: root, target: physicalPath(root) }];
        const seen = new Set<string>();
        while (pending.length) {
            const { dir, target } = pending.pop()!;
            if (seen.has(target) || (dir !== root && scanned.get(dir) === target)) continue;
            seen.add(target);
            let entries;
            try { entries = readdirSync(dir, { withFileTypes: true }); }
            catch { continue; }
            scanned.set(dir, target);
            for (const entry of entries) {
                const id = path.join(dir, entry.name);
                if (entry.isDirectory()) pending.push({ dir: id, target: path.join(target, entry.name) });
                else if (entry.isSymbolicLink()) {
                    const physical = physicalPath(id);
                    remember(id, physical);
                    if (stat(id)?.isDirectory()) pending.push({ dir: id, target: physical });
                }
            }
        }
    }

    return {
        register(id: string, polling: boolean, recursive: boolean) {
            if (registrations.has(id)) return;
            registrations.add(id);
            if (polling) {
                remember(id, physicalPath(id));
                if (recursive && stat(id)?.isDirectory()) recursiveRoots.add(id);
            }
        },
        spellings,
        changes(id: string, polling: boolean, needsRoot: (root: string) => boolean) {
            if (polling) {
                remember(id, physicalPath(id));
                for (const root of recursiveRoots) {
                    if (!scanned.has(root) && !under(id, root) && needsRoot(root)) inspectLinks(root);
                    else if (scanned.has(root) && under(id, root) && stat(id)?.isDirectory()) inspectLinks(id);
                }
            }
            const names = polling ? spellings(id) : new Set([id]);
            // A replacement separates hard links; an in-place change still
            // belongs to each registered name for the same live inode.
            if (polling || process.platform === 'darwin') {
                const identity = fileIdentity(id);
                if (identity) {
                    for (const key of registrations) if (fileIdentity(key) === identity) names.add(key);
                }
            }
            return names;
        },
    };
}

// Each Rolldown format has its own watcher. A shared edit can reach its
// second watcher after the first has closed. Track the files of each task
// so that the first close knows how many formats still need to finish.
export function watchInputs<Round extends { expectedCloses: number }>(newRound: (formats: number) => Round) {
    type Task = { files: Set<string>; changes: Set<string> };
    const tasks = new Set<Task>();
    let aliases = watchAliases();
    const pending: { round: Round; participants: Set<Task>; remaining: Set<Task> }[] = [];
    let poll: ReturnType<typeof legacyPollChanges> | undefined;
    const writing = new Set<() => void>();

    function createTask(watch: Rolldown.WatcherOptions) {
        const files = new Set<string>();
        const changes = new Set<string>();
        const task = { files, changes };
        tasks.add(task);
        const filter = createWatchFilter(watch);
        const requested = new Set<string>();
        const accepted = new Set<string>();
        const excluded = new Set<string>();
        let cwd = process.cwd();
        let recursive = false;
        const polling = !!watch.watcher?.usePolling;

        function request(raw: string) {
            // Newer Rolldown registers paths relative to input.cwd. Older versions
            // give the filesystem backend exactly the spelling supplied by the plugin.
            const id = recursive ? (path.isAbsolute(raw) ? path.normalize(raw) : path.join(cwd, raw)) : raw;
            if (!files.has(path.resolve(id)) && !excluded.has(id) && !accepted.has(id)) requested.add(id);
        }

        async function classify() {
            const paths = [...requested];
            requested.clear();
            if (filter) {
                const matches = await filter(paths, cwd);
                for (const id of paths) (matches.has(id) ? accepted : excluded).add(id);
            } else {
                for (const id of paths) accepted.add(id);
            }
        }

        function register() {
            // Native registration happens after scanning and again after output,
            // including failed output. An absent path can appear between phases.
            writing.delete(register);
            for (const id of accepted) {
                if (!existsSync(id)) continue;
                accepted.delete(id);
                const key = path.resolve(id);
                files.add(key);
                aliases.register(key, polling, recursive);
                poll?.register(key);
            }
        }

        async function synchronize() {
            await classify();
            register();
        }

        const outputObserver = {
            name: 'vite-plugin-progress:watch-inputs',
            generateBundle: { order: 'post', async handler(_options, _bundle, isWrite) {
                await classify();
                if (isWrite) writing.add(register);
                else register();
            } },
            writeBundle: { order: 'post', sequential: true, handler: synchronize },
        } satisfies Rolldown.Plugin;

        function scan(context: Rolldown.PluginContext) {
            // Even a module that failed to parse is watched for the next repair.
            for (const id of context.getModuleIds()) {
                if (!path.isAbsolute(id)) continue;
                request(id);
                if (/[?#]/.test(id)) request(id.split(/[?#]/, 1)[0]);
            }
            return synchronize();
        }

        const track = wrapHooks<Rolldown.PluginContext>([
            'buildStart', 'resolveId', 'resolveDynamicImport', 'load', 'transform', 'moduleParsed',
            'buildEnd', 'renderStart', 'banner', 'footer', 'intro', 'outro', 'augmentChunkHash',
            'renderChunk', 'resolveFileUrl', 'generateBundle', 'writeBundle', 'renderError',
        ], (handler, name) => {
            function call(this: Rolldown.PluginContext, ...args: unknown[]) {
                const addWatchFile = (id: string) => {
                    this.addWatchFile(id);
                    request(id);
                };
                return handler.apply(new Proxy(this, {
                    get: (target, key) => key === 'addWatchFile' ? addWatchFile : Reflect.get(target, key),
                }), args);
            }
            // A rejecting hook can bypass the final phase observer. Rolldown
            // still registers discovered paths before emitting its ERROR event.
            if (name !== 'buildEnd' && name !== 'generateBundle' && name !== 'writeBundle' && name !== 'renderError') return call;
            return async function (...args) {
                try {
                    return await call.apply(this, args);
                } catch (error) {
                    if (name === 'buildEnd') await scan(this);
                    else await synchronize();
                    throw error;
                }
            };
        });

        return {
            track,
            outputObserver,
            synchronize,
            close() {
                writing.delete(register);
                tasks.delete(task);
                if (!tasks.size) {
                    poll?.close();
                    poll = undefined;
                    aliases = watchAliases();
                }
            },
            scan,
            invalidate(id: string) { changes.add(path.resolve(cwd, id)); },
            begin(input: { cwd?: string }, rolldownVersion: string): Round {
                cwd = input.cwd ?? process.cwd();
                recursive = watchesDirectoriesRecursively(rolldownVersion);
                writing.delete(register);
                requested.clear();
                accepted.clear();
                if (!recursive && watch.watcher?.usePolling && !watch.watcher.compareContentsForPolling) {
                    poll ??= legacyPollChanges(watch.watcher.pollInterval, aliases.spellings);
                }
                // onInvalidate is per format. Collect the notifications already received
                // for this batch before any one format can finish (X, X+Y, Y).
                let group = pending.find(group => group.remaining.has(task));
                const participants = new Set<Task>(changes.size || group ? [task] : tasks);
                const batch = new Set(changes);
                if (!group) {
                    for (const peer of tasks) {
                        if (!peer.changes.size || pending.some(group => group.remaining.has(peer))) continue;
                        participants.add(peer);
                        for (const id of peer.changes) batch.add(id);
                    }
                }
                const needsRoot = (root: string) => [...tasks].some(peer => !participants.has(peer) && peer.files.has(root));
                for (const change of batch) {
                    for (const name of aliases.changes(change, polling, needsRoot)) {
                        const paths = recursive ? containingPaths(name) : poll?.related(name) ?? [name];
                        for (const id of paths) {
                            for (const peer of tasks) if (peer.files.has(id)) participants.add(peer);
                        }
                    }
                }
                changes.clear();
                // Late notifications can reveal another dependency of a format still
                // waiting to start. A format that already started gets a fresh round.
                group ??= pending.find(group => !group.participants.has(task) &&
                    [...group.remaining].some(peer => participants.has(peer)));
                if (!group) {
                    group = { round: newRound(participants.size), participants, remaining: new Set(participants) };
                    pending.push(group);
                } else {
                    for (const peer of participants) {
                        if (group.participants.has(peer)) continue;
                        group.participants.add(peer);
                        group.remaining.add(peer);
                    }
                    group.round.expectedCloses = group.participants.size;
                }
                group.remaining.delete(task);
                if (!group.remaining.size) pending.splice(pending.indexOf(group), 1);
                return group.round;
            },
        };
    }

    return {
        createTask,
        diskError() {
            // A native write error skips writeBundle and goes directly to
            // Vite's watcher logger. All filter results are ready at this point.
            for (const register of writing) register();
        },
    };
}
