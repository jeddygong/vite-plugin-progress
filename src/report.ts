import colors from 'picocolors';
import type { ResolvedConfig } from 'vite';
import { setCacheData } from './cache';
import type { Round } from './round';
import type { Settings } from './settings';
import type { ProgressBar } from './types';

export interface ReportTarget {
    logLevel: string;
    watching: boolean;
    logger: Pick<ResolvedConfig['logger'], 'error'>;
    outDir: string;
    resolvedOutDir: string;
}

function label(round: Round) {
    return round.format ? ` (${round.format})` : '';
}

export function createReporter({ callback, stream }: Settings) {
    let lastCached = 0;

    function reportFailure(bar: ProgressBar, round: Round, target: ReportTarget) {
        bar.terminate();
        if (target.logLevel === 'silent') return;
        const message = `Build failed${label(round)}. Please check the error message`;
        stream.write((round.interactive ? colors.red(colors.bold(message)) : message) + '\n');
    }

    async function completeBuild(bar: ProgressBar, round: Round, target: ReportTarget) {
        if (callback) {
            // Keep the callback's completed bar and receiver. Render 100% only
            // once the callback has accepted this build.
            bar.curr = bar.total;
            bar.complete = true;
            try {
                await callback.call(bar, bar);
            } catch (error) {
                reportFailure(bar, round, target);
                if (!target.watching) throw error;
                // Before 8.4.5, Vite starts a watch result's close without awaiting the promise.
                // Deliver the original diagnostic through Vite and allow the next edit.
                const diagnostic = error instanceof Error ? error : new Error(String(error), { cause: error });
                target.logger.error(diagnostic.message, { error: diagnostic });
                return;
            }
        }

        bar.update(1, round.tokens());
        // An older overlapping rebuild must not replace newer counts.
        if (round.cachePath && round.id > lastCached) {
            lastCached = round.id;
            setCacheData(round.cachePath, { cacheTransformCount: round.transformCount, cacheChunkCount: round.chunkCount });
        }
        if (target.logLevel !== 'info') return;
        const directories = [...round.outputDirs].sort();
        let message = `Build successful${label(round)}.`;
        if (directories.length === 1) {
            const directory = directories[0] === target.resolvedOutDir ? target.outDir : directories[0];
            message += ` Please see ${directory} directory`;
        } else if (directories.length > 1) {
            message += ` Output written to ${directories.join(', ')}`;
        }
        stream.write((round.interactive ? colors.cyan(colors.bold(message)) : message) + '\n');
    }

    return {
        /**
         * Report one outcome per round even when multiple hooks report the same failure.
         * @param success Whether every output completed.
         */
        finish(round: Round, success: boolean, target: ReportTarget) {
            const bar = round.take();
            if (!bar) return;
            return success ? completeBuild(bar, round, target) : reportFailure(bar, round, target);
        },

        // Later options hooks can add a post close or an asset that Rollup
        // validates after generateBundle. Neither error reaches closeBundle.
        unconfirmed(round: Round, target: ReportTarget) {
            const bar = round.take();
            if (!bar) return;
            bar.terminate();
            if (target.logLevel === 'info' || target.logLevel === 'warn') {
                stream.write('Worker result unconfirmed. Enable progress in the parent Vite 5 build to track dynamically added plugins.\n');
            }
        },
    };
}
