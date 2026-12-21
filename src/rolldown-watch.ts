import type { Rolldown } from 'vite';
import { wrapHooks } from './hooks';
import type { Round } from './round';

// Hooks of progress and its observers that read the current round.
const roundHooks = [
    'buildStart', 'transform', 'buildEnd', 'outputOptions', 'renderStart', 'renderChunk', 'renderError',
    'generateBundle', 'writeBundle', 'closeBundle',
];

// Rolldown calls the options hook for each output and watches the outputs in
// concurrent tasks. Like Vite's own watch log, report each format separately.
export function watchFormats(newRound: (format?: string) => Round, activate: (round: Round) => void) {
    const watches = new Set<{ round: Round; format: string }>();
    const formatRounds = new WeakMap<object, Round>();

    function create() {
        const watch = { round: newRound(), format: 'es' };
        watches.add(watch);
        // Progress hooks are synchronous. Point them at this format's round on each call.
        const bind = wrapHooks(roundHooks, handler => function (...args) {
            activate(watch.round);
            return handler.apply(this, args);
        });
        return {
            current: () => watch.round,
            bind,
            start: {
                closeWatcher() { watches.delete(watch); },
                buildStart: {
                    order: 'pre' as const,
                    handler(input: object) {
                        watch.round = newRound(watch.format);
                        formatRounds.set(input, watch.round);
                        activate(watch.round);
                    },
                },
            },
            end: {
                outputOptions: {
                    order: 'post' as const,
                    handler(output: Rolldown.OutputOptions) {
                        // Rolldown resolves each task's output once, before its first build.
                        watch.format = output.format ?? 'es';
                        return output.plugins ? { ...output, plugins: bind(output.plugins) } : output;
                    },
                },
            },
        };
    }

    return {
        create,
        rounds: () => [...watches].map(watch => watch.round),
        roundFor: (input: object) => formatRounds.get(input),
    };
}
