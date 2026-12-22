import path from 'node:path';
import type { ResolvedConfig } from 'vite';

type Logger = ResolvedConfig['logger'];

export function observeWatchErrors(logger: Logger, observe: (error: unknown) => void): Logger['error'] {
    const original = logger.error;
    return function (...args) {
        observe(args[1]?.error);
        return original.apply(logger, args);
    };
}

// Vite 5 reads the logger from the resolved config. Its custom logger may be
// shared across builds or rely on class methods with private fields.
export function withLoggerHooks(logger: Logger, { beforeOutput, error }: { beforeOutput?: () => void; error?: Logger['error'] }): Logger {
    function forward(method: 'info' | 'warn' | 'warnOnce' | 'error'): Logger['error'] {
        return (...args) => {
            beforeOutput?.();
            if (method === 'error' && error) return error.apply(logger, args);
            return logger[method](...args);
        };
    }
    return {
        error: forward('error'),
        info: forward('info'),
        warn: forward('warn'),
        warnOnce: forward('warnOnce'),
        clearScreen: type => { beforeOutput?.(); logger.clearScreen(type); },
        hasErrorLogged: (...args) => logger.hasErrorLogged(...args),
        get hasWarned() { return logger.hasWarned; },
        set hasWarned(value) { logger.hasWarned = value; },
    };
}

export function isWriteError(error: unknown, directories: Iterable<string>): boolean {
    if (!(error instanceof Error)) return false;
    const { syscall, path: file, errno } = error as NodeJS.ErrnoException;
    const ioError = ['mkdir', 'open', 'write', 'close'].includes(syscall ?? '') && typeof errno === 'number';
    // Rolldown wraps native I/O errors in a diagnostic that contains the output path.
    const { errors } = error as Error & { errors?: { kind?: string; message?: string }[] };
    for (const dir of directories) {
        if (ioError) {
            // A write to an open file descriptor may report only the syscall and errno.
            if (!file) return syscall === 'write' || syscall === 'close';
            const failed = path.resolve(file);
            if (failed === dir || failed.startsWith(dir + path.sep) || dir.startsWith(failed + path.sep)) return true;
        } else if (Array.isArray(errors) && errors.some(item => item?.kind === 'UNHANDLEABLE_ERROR' &&
            typeof item.message === 'string' && item.message.includes('os error ') && item.message.includes(dir))) {
            return true;
        }
    }
    return false;
}
