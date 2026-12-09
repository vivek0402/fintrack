import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { BulkOpsPanel } from './BulkOpsPanel';
import { transactionsAPI } from '@/lib/api';
import { toast } from '@/store/toastStore';

vi.mock('@/lib/api', () => ({
    transactionsAPI: { delete: vi.fn().mockResolvedValue({}), update: vi.fn() },
    categoriesAPI: { getAll: vi.fn().mockResolvedValue({ data: { categories: [{ id: 'c1', name: 'Food', color: '#f00', icon: '🍔' }] } }) },
}));

vi.mock('@/store/toastStore', () => ({
    toast: { undo: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const UNDO_WINDOW_MS = 4200;

function renderPanel(overrides: Partial<React.ComponentProps<typeof BulkOpsPanel>> = {}) {
    const props = {
        selectedIds: new Set(['tx-1', 'tx-2']),
        allTransactions: [
            { id: 'tx-1', description: 'Coffee' },
            { id: 'tx-2', description: 'Groceries' },
        ],
        currency: 'INR',
        selectedYear: 2026,
        selectedMonth: 8,
        onSelectAll: vi.fn(),
        onExit: vi.fn(),
        onRefresh: vi.fn(),
        onRemoveIds: vi.fn(),
        onPendingDeleteChange: vi.fn(),
        ...overrides,
    };
    render(<BulkOpsPanel {...props} />);
    return props;
}

function confirmBulkDelete() {
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2' }));
}

describe('BulkOpsPanel bulk delete', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        (transactionsAPI.delete as ReturnType<typeof vi.fn>).mockResolvedValue({});
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('optimistically hides rows and shows an undo toast immediately', () => {
        const props = renderPanel();
        confirmBulkDelete();

        expect(props.onPendingDeleteChange).toHaveBeenCalledTimes(1);
        const updater = (props.onPendingDeleteChange as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(updater(new Set())).toEqual(new Set(['tx-1', 'tx-2']));
        expect(props.onExit).toHaveBeenCalled();
        expect(toast.undo).toHaveBeenCalledWith(expect.stringContaining('Deleted 2'), expect.any(Function));
        expect(transactionsAPI.delete).not.toHaveBeenCalled();
    });

    it('commits the delete after the undo window elapses', async () => {
        const props = renderPanel();
        confirmBulkDelete();

        await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });

        expect(transactionsAPI.delete).toHaveBeenCalledWith('tx-1');
        expect(transactionsAPI.delete).toHaveBeenCalledWith('tx-2');
        expect(props.onRemoveIds).toHaveBeenCalledWith(['tx-1', 'tx-2']);
        expect(props.onRefresh).toHaveBeenCalled();
    });

    it('cancels the delete when undo is clicked before the window elapses', async () => {
        const props = renderPanel();
        confirmBulkDelete();

        // Simulate the user clicking "Undo" on the toast -- the component
        // passes its cancel callback as toast.undo's second argument.
        const onUndo = (toast.undo as ReturnType<typeof vi.fn>).mock.calls[0][1] as () => void;
        onUndo();

        await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });

        expect(transactionsAPI.delete).not.toHaveBeenCalled();
        expect(props.onRemoveIds).not.toHaveBeenCalled();
    });

    it('reports an error and still refreshes if the delete call fails', async () => {
        (transactionsAPI.delete as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
        const props = renderPanel();
        confirmBulkDelete();

        await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });

        expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('failed'));
        expect(props.onRefresh).toHaveBeenCalled();
    });
});

const SOLD_SINCE = 'Some of these units have been sold since this purchase. Delete the sale first, then delete this.';
const refusal = { response: { status: 409, data: { error: SOLD_SINCE, code: 'SOLD_SINCE' } } };
const mockDelete = () => transactionsAPI.delete as ReturnType<typeof vi.fn>;

describe('BulkOpsPanel and transactions linked to a holding', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        mockDelete().mockResolvedValue({});
    });
    afterEach(() => vi.useRealTimers());

    const linked = { id: 'tx-1', description: 'Bought TCS', type: 'expense', investment_transaction_id: 'l1' };

    it('does not offer Split for a linked row, and says why', () => {
        renderPanel({ selectedIds: new Set(['tx-1']), allTransactions: [linked] });
        expect(screen.queryByRole('button', { name: 'Split' })).toBeNull();
        expect(screen.getByText("Transactions linked to a holding can't be split.")).toBeTruthy();
    });

    it('offers Split for an ordinary row, with no note', () => {
        renderPanel({ selectedIds: new Set(['tx-2']), allTransactions: [linked, { id: 'tx-2', description: 'Coffee' }] });
        expect(screen.getByRole('button', { name: 'Split' })).toBeTruthy();
        expect(screen.queryByText(/linked to a holding/)).toBeNull();
    });

    it("removes what was deleted, restores what was refused and shows the server's reason", async () => {
        mockDelete().mockImplementation((id: string) => (id === 'tx-1' ? Promise.reject(refusal) : Promise.resolve({})));
        const props = renderPanel();
        confirmBulkDelete();
        await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });

        expect(props.onRemoveIds).toHaveBeenCalledWith(['tx-2']);
        const restore = (props.onPendingDeleteChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
        expect(restore(new Set(['tx-1', 'tx-2']))).toEqual(new Set());
        expect(toast.error).toHaveBeenCalledWith(`1 of 2 not deleted. ${SOLD_SINCE}`, expect.any(Number));
        expect(props.onRefresh).toHaveBeenCalled();
    });

    it('deletes sales before purchases, so selecting both works', async () => {
        const order: string[] = [];
        let saleGone = false;
        mockDelete().mockImplementation(async (id: string) => {
            order.push(id);
            if (id === 'tx-1' && !saleGone) throw refusal;
            if (id === 'tx-2') { await Promise.resolve(); saleGone = true; }
            return {};
        });
        renderPanel({ allTransactions: [linked, { id: 'tx-2', description: 'Sold TCS', type: 'income', investment_transaction_id: 'l2' }] });
        confirmBulkDelete();
        await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });

        expect(order).toEqual(['tx-2', 'tx-1']);
        expect(toast.error).not.toHaveBeenCalled();
    });
});

describe('BulkOpsPanel bulk categorize', () => {
    const update = () => transactionsAPI.update as ReturnType<typeof vi.fn>;
    const LINKED = "This is linked to an investment, so its type and category can't change. Delete it and add it again.";

    beforeEach(() => vi.clearAllMocks());

    async function categorize() {
        const props = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'Categorize' }));
        fireEvent.click(await screen.findByText('Food'));
        await waitFor(() => expect(props.onRefresh).toHaveBeenCalled());
    }

    it("shows the server's reason for a row it refused to change", async () => {
        update().mockImplementation((id: string) => id === 'tx-1'
            ? Promise.reject({ response: { status: 409, data: { error: LINKED, code: 'LINKED_INVESTMENT' } } })
            : Promise.resolve({}));
        await categorize();
        expect(toast.error).toHaveBeenCalledWith(`1 of 2 not updated. ${LINKED}`, expect.any(Number));
    });

    it('keeps the plain count for other failures', async () => {
        update().mockRejectedValue(new Error('network'));
        await categorize();
        expect(toast.error).toHaveBeenCalledWith('Updated 0 of 2. 2 failed.');
    });
});
