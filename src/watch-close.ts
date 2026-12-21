import type { Plugin } from 'vite';
import { wrapHooks } from './hooks';

// Before 8.4.5, Vite starts closing a successful watch result without waiting
// for the close before the next edit. Rollup creates fresh options for every
// rebuild, while Rolldown reuses one set of hooks per output throughout the
// watch session.
export function watchClose<Round>(current: () => Round, failed: (round: Round) => void, closed: (round: Round) => void | Promise<void>) {
    interface Closing {
        round: Round;
        withError: boolean;
        started: Set<symbol>;
        pending: number;
    }
    const closing = new Set<Closing>();
    let hookCount = 0;
    const start: Plugin = {
        name: 'vite-plugin-progress:watch-close',
        closeBundle: {
            order: 'pre',
            sequential: true,
            handler(error) {
                const round = current();
                closing.add({ round, withError: !!error, started: new Set(), pending: 0 });
                if (error) failed(round);
            },
        },
    };
    const track = wrapHooks(['closeBundle'], handler => {
        const hook = Symbol();
        hookCount++;
        return async function (...args) {
            // A sequential hook cannot run for a close still waiting on its
            // preceding hooks. Parallel siblings may start in the same close.
            const eligible = [...closing].filter(frame => frame.withError === !!args[0] && !frame.started.has(hook));
            const frame = eligible.find(frame => frame.pending === 0) ?? eligible[0];
            if (!frame) return handler.apply(this, args);
            frame.started.add(hook);
            frame.pending++;
            try {
                return await handler.apply(this, args);
            } catch (error) {
                if (closing.delete(frame)) failed(frame.round);
                throw error;
            } finally {
                frame.pending--;
            }
        };
    });
    const end = {
        order: 'post',
        sequential: true,
        handler() {
            for (const frame of closing) {
                if (frame.pending === 0 && frame.started.size === hookCount) {
                    closing.delete(frame);
                    return closed(frame.round);
                }
            }
        },
    } satisfies Plugin['closeBundle'];
    return { start, end, track };
}
