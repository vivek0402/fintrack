import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, act } from '@testing-library/react';
import { useState } from 'react';
import { renderWithQuery } from '@/lib/test-utils';
import { TransactionList } from './TransactionList';
import { transactionsAPI } from '@/lib/api';
import { toast } from '@/store/toastStore';
import type { Transaction } from '@/types/finance';

const mobile = vi.hoisted(() => ({ value: false }));

vi.mock('@/lib/api', () => ({ transactionsAPI: { delete: vi.fn() } }));
vi.mock('@/store/toastStore', () => ({ toast: { undo: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/store/authStore', () => ({
    useAuthStore: (select?: (s: { user: { id: string } }) => unknown) => {
        const state = { user: { id: 'u1' } };
        return select ? select(state) : state;
    },
}));
vi.mock('@/hooks/useWindowSize', () => ({ useIsMobile: () => mobile.value }));
// The gesture itself is covered by SwipeableRow.test; here only what it triggers.
vi.mock('@/components/ui/SwipeableRow', () => ({
    SwipeableRow: ({ children, onSwipeLeft }: { children: React.ReactNode; onSwipeLeft: () => void }) => (
        <div><button type="button" onClick={onSwipeLeft}>swipe</button>{children}</div>
    ),
}));

const bought: Transaction = { id: 'a', description: 'Bought TCS', amount: '1000', date: '2026-08-10', type: 'expense', category_id: null, investment_transaction_id: 'l1' };
const SOLD_SINCE = 'Some of these units have been sold since this purchase. Delete the sale first, then delete this.';

function Harness() {
    const [pending, setPending] = useState<Set<string>>(new Set());
    return <TransactionList transactions={[bought]} onEdit={vi.fn()} onRefresh={vi.fn()} pendingDelete={pending} onPendingDeleteChange={setPending} />;
}

const afterUndoWindow = () => act(async () => { await vi.advanceTimersByTimeAsync(4200); });

const paths = [
    ['the delete button', false, () => {
        fireEvent.click(document.querySelector('.lucide-trash-2')!.closest('button')!);
        fireEvent.click(screen.getByText('Delete'));
    }],
    ['a swipe', true, () => fireEvent.click(screen.getByText('swipe'))],
] as const;

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
afterEach(() => vi.useRealTimers());

describe.each(paths)('a refused delete by %s', (_name, isMobile, remove) => {
    beforeEach(() => { mobile.value = isMobile; });

    it("shows the server's reason and puts the row back", async () => {
        vi.mocked(transactionsAPI.delete).mockRejectedValue({ response: { status: 409, data: { error: SOLD_SINCE, code: 'SOLD_SINCE' } } });
        renderWithQuery(<Harness />);
        remove();
        expect(screen.queryByText('Bought TCS')).toBeNull();

        await afterUndoWindow();

        expect(toast.error).toHaveBeenCalledWith(SOLD_SINCE, expect.any(Number));
        expect(screen.getByText('Bought TCS')).toBeTruthy();
    });

    it('keeps the plain message for other failures', async () => {
        vi.mocked(transactionsAPI.delete).mockRejectedValue(new Error('network'));
        renderWithQuery(<Harness />);
        remove();
        await afterUndoWindow();
        expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Failed to delete'));
        expect(screen.getByText('Bought TCS')).toBeTruthy();
    });
});
