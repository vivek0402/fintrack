import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { invalidateAfterTransactionWrite, batchTransactionWrites } from './queryClient';

// Each invalidation refetches every on-screen query (~30 API calls on the
// dashboard), so repeated calls must collapse into one or users hit the
// API rate limit.
describe('invalidateAfterTransactionWrite coalescing', () => {
    let qc: QueryClient;
    let spy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.useFakeTimers();
        qc = new QueryClient();
        spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    });
    afterEach(() => { vi.useRealTimers(); });

    it('collapses calls made close together (API client + modal on one save) into one', () => {
        invalidateAfterTransactionWrite(qc);
        invalidateAfterTransactionWrite(qc);
        invalidateAfterTransactionWrite(qc);
        expect(spy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(spy).toHaveBeenCalledTimes(1);
    });

    it('refetches once after a batch of slow sequential writes', async () => {
        const slowWrite = () => new Promise<void>(r => setTimeout(() => { invalidateAfterTransactionWrite(qc); r(); }, 500));
        const run = batchTransactionWrites(async () => {
            for (let i = 0; i < 5; i++) await slowWrite();
            return 'done';
        });
        await vi.advanceTimersByTimeAsync(5 * 500);
        expect(await run).toBe('done');
        expect(spy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(spy).toHaveBeenCalledTimes(1);
    });

    it('still refetches when a batch throws partway', async () => {
        await expect(batchTransactionWrites(async () => {
            invalidateAfterTransactionWrite(qc);
            throw new Error('boom');
        })).rejects.toThrow('boom');
        await vi.advanceTimersByTimeAsync(100);
        expect(spy).toHaveBeenCalledTimes(1);
    });

    it('does nothing when a batch made no writes', async () => {
        await batchTransactionWrites(async () => undefined);
        await vi.advanceTimersByTimeAsync(100);
        expect(spy).not.toHaveBeenCalled();
    });
});
