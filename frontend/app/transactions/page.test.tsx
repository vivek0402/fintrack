import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within, fireEvent } from '@testing-library/react';
import { renderWithQuery as render, createTestQueryClient } from '@/lib/test-utils';
import TransactionsPage from './page';
import { transactionsAPI } from '@/lib/api';
import { getCachedTransactions, cacheTransactions } from '@/lib/offlineCache';

// Page-level composition: the layer above the component tests. What is asserted
// here is what only exists at this level -- the month/year params the page
// sends, and the offline-cache fallback, which is a resilience path users only
// reach when the backend is failing and which therefore rots silently.

const push = vi.fn();
let searchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
    useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
    useSearchParams: () => searchParams,
}));

vi.mock('@/store/authStore', () => ({
    useAuthStore: () => ({
        user: { id: 'u1', currency: 'INR' },
        isLoading: false,
        loadFromStorage: vi.fn(),
    }),
}));

vi.mock('@/hooks/useWindowSize', () => ({ useIsMobile: () => false }));

vi.mock('@/lib/api', () => ({
    transactionsAPI: { getAll: vi.fn(), delete: vi.fn(), create: vi.fn(), update: vi.fn(), search: vi.fn() },
    aiAPI:           { getInsights: vi.fn().mockResolvedValue({ data: {} }) },
    accountsAPI:     { getAll: vi.fn().mockResolvedValue({ data: { accounts: [] } }) },
    creditCardsAPI:  { getAll: vi.fn().mockResolvedValue({ data: { cards: [] } }) },
    categoriesAPI:   { getAll: vi.fn().mockResolvedValue({ data: { categories: [] } }), create: vi.fn() },
    goalsAPI:        { getAll: vi.fn().mockResolvedValue({ data: { goals: [] } }) },
    marketDataAPI:   { searchMutualFunds: vi.fn(), getLatestNav: vi.fn() },
}));

vi.mock('@/lib/apiWithCache', () => ({
    apiWithCache: { getDashboardSummary: vi.fn().mockResolvedValue({ data: {} }) },
}));

vi.mock('@/lib/offlineCache', () => ({
    cacheTransactions: vi.fn().mockResolvedValue(undefined),
    getCachedTransactions: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/store/toastStore', () => ({
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), undo: vi.fn() },
}));

const rows = [
    { id: 'a', description: 'Coffee', amount: '250',  date: '2026-08-10', type: 'expense' },
    { id: 'b', description: 'Salary', amount: '50000', date: '2026-08-05', type: 'income' },
];

const thisMonthDay = (day: number) => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

// The Largest stat repeats the biggest spend's description, so look rows up
// inside the list box rather than the whole page.
const inList = async (text: string) => within(await screen.findByTestId('tx-list-box')).findByText(text);

const getAll = transactionsAPI.getAll as ReturnType<typeof vi.fn>;
const cached = getCachedTransactions as ReturnType<typeof vi.fn>;

beforeEach(() => {
    vi.clearAllMocks();
    searchParams = new URLSearchParams();
    getAll.mockResolvedValue({ data: { transactions: rows } });
    cached.mockResolvedValue([]);
});

describe('data fetching', () => {
    it('requests the current month and year rather than the whole history', async () => {
        render(<TransactionsPage />);
        await waitFor(() => expect(getAll).toHaveBeenCalled());

        const params = getAll.mock.calls[0][0];
        expect(params).toHaveProperty('month');
        expect(params).toHaveProperty('year');
        expect(typeof params.month).toBe('number');
    });

    it('renders what came back', async () => {
        render(<TransactionsPage />);
        expect(await inList('Coffee')).toBeInTheDocument();
        expect(screen.getByText('Salary')).toBeInTheDocument();
    });

    it('writes successful results to the offline cache', async () => {
        render(<TransactionsPage />);
        await waitFor(() => expect(cacheTransactions).toHaveBeenCalledWith(rows));
    });

    it('reads from/to from the URL and passes them through, overriding month/year', async () => {
        // Reached from the new cycle-history page's "tap a cycle" navigation.
        searchParams = new URLSearchParams('credit_card_id=7&from=2026-08-06&to=2026-09-05');
        render(<TransactionsPage />);

        await waitFor(() => {
            const scoped = getAll.mock.calls.map(([p]) => p).find(p => p?.from);
            expect(scoped).toBeDefined();
            expect(scoped.from).toBe('2026-08-06');
            expect(scoped.to).toBe('2026-09-05');
            expect(scoped.month).toBeUndefined();
            expect(scoped.year).toBeUndefined();
        });
    });

    it('passes from without to for a half-open (current cycle) range', async () => {
        searchParams = new URLSearchParams('credit_card_id=7&from=2026-09-06');
        render(<TransactionsPage />);

        await waitFor(() => {
            const scoped = getAll.mock.calls.map(([p]) => p).find(p => p?.from);
            expect(scoped).toBeDefined();
            expect(scoped.from).toBe('2026-09-06');
            expect(scoped.to).toBeUndefined();
        });
    });

    it('scopes to one card and widens to all-time when the URL says so', async () => {
        // Reached from the Accounts page's per-card "History" button. Two
        // things happen together: the id is coerced to a number, and the month
        // pager is cleared, because a card's history is only useful whole --
        // scoping to a card but still showing one month would look empty.
        searchParams = new URLSearchParams('credit_card_id=7');
        render(<TransactionsPage />);

        // The id lands in state via an effect, so a first fetch goes out
        // before it -- assert the eventual request, not the first.
        await waitFor(() => {
            const scoped = getAll.mock.calls.map(([p]) => p).find(p => p?.credit_card_id);
            expect(scoped).toBeDefined();
            expect(scoped.credit_card_id).toBe(7);
            expect(scoped.month).toBeUndefined();
        });
    });
});

describe('offline fallback', () => {
    it('falls back to cached transactions when the request fails', async () => {
        // Deliberately not routed through apiWithCache, so that a failing
        // backend stays distinguishable from an empty month.
        getAll.mockRejectedValue(new Error('network down'));
        cached.mockResolvedValue([{ ...rows[0], date: thisMonthDay(10) }]);

        render(<TransactionsPage />);
        expect(await inList('Coffee')).toBeInTheDocument();
    });

    it('shows only the selected month from the cache, not every month ever cached', async () => {
        // The offline cache holds rows from every month the app has fetched
        // (and from "All time" views), so the fallback must filter them.
        getAll.mockRejectedValue(new Error('timeout'));
        cached.mockResolvedValue([
            { ...rows[0], date: thisMonthDay(10) },
            { id: 'old', description: 'Old rent', amount: '9000', date: '2020-01-05', type: 'expense' },
        ]);

        render(<TransactionsPage />);
        expect(await inList('Coffee')).toBeInTheDocument();
        expect(screen.queryByText('Old rent')).not.toBeInTheDocument();
    });

    it('surfaces an error state only when the cache is empty too', async () => {
        getAll.mockRejectedValue(new Error('network down'));
        cached.mockResolvedValue([]);

        render(<TransactionsPage />);
        await waitFor(() => expect(cached).toHaveBeenCalled());
        // Nothing to show and nothing cached -- the user must be told, not
        // shown an empty list that looks like "no transactions this month".
        await waitFor(() =>
            expect(document.body.textContent).toMatch(/couldn't load|could not load|try again|something went wrong/i));
    });

    it('does not claim an error when the request merely returns nothing', async () => {
        getAll.mockResolvedValue({ data: { transactions: [] } });
        render(<TransactionsPage />);
        await waitFor(() => expect(getAll).toHaveBeenCalled());
        expect(document.body.textContent).not.toMatch(/couldn't load|could not load/i);
    });
});

describe('cached data', () => {
    it('shows the cached list at once, with no skeleton, while the refresh is still in flight', async () => {
        const queryClient = createTestQueryClient();
        const now = new Date();
        queryClient.setQueryData(
            ['transactions', 'u1', { month: now.getMonth() + 1, year: now.getFullYear() }], rows,
            { updatedAt: 0 },  // stale, so the page still refreshes it
        );
        getAll.mockImplementation(() => new Promise(() => {}));  // refresh never lands

        render(<TransactionsPage />, { queryClient });
        expect(await inList('Coffee')).toBeInTheDocument();
        await waitFor(() => expect(getAll).toHaveBeenCalled());
        expect(await inList('Coffee')).toBeInTheDocument();
    });
});

describe('list layout', () => {
    it('clips the list box instead of hiding overflow, so date headers can pin', async () => {
        // overflow: hidden made the box the sticky headers' scroll container,
        // pushing each header down by the Android status-bar height onto its
        // first row. jsdom can't lay out sticky, so guard the property itself.
        render(<TransactionsPage />);
        expect(await inList('Coffee')).toBeInTheDocument();
        expect(screen.getByTestId('tx-list-box').style.overflow).toBe('clip');
    });
});

describe('URL params', () => {
    it('clears ?add=true without handing Next its own history state back', async () => {
        // Next only syncs useSearchParams with a replaceState call whose state
        // lacks its __NA marker. Passing window.history.state (which carries
        // it) left Next believing ?add=true was still current, so a second
        // "+" tap pushed the same URL and the form never reopened.
        window.history.replaceState({ __NA: true }, '', '/transactions?add=true');
        const spy = vi.spyOn(window.history, 'replaceState');
        searchParams = new URLSearchParams('add=true');
        render(<TransactionsPage />);

        await waitFor(() => expect(spy).toHaveBeenCalled());
        for (const [state] of spy.mock.calls) {
            expect((state as { __NA?: boolean } | null)?.__NA).toBeUndefined();
        }
        spy.mockRestore();
    });
});

describe('summary and describe-it line', () => {
    it('shows the month as the title with what is left and the four stats', async () => {
        render(<TransactionsPage />);
        expect(await inList('Coffee')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Previous month' })).toBeInTheDocument();
        expect(screen.getByText('In')).toBeInTheDocument();
        expect(screen.getByText('Spent')).toBeInTheDocument();
        expect(screen.getAllByText('Transactions')).toHaveLength(2); // page meta line + stat label
        expect(screen.getByText('Invested')).toBeInTheDocument();
        expect(screen.getByText(/^Left in /)).toBeInTheDocument();
    });

    it('nets money coming back from investments off Invested, not into In', async () => {
        getAll.mockResolvedValue({ data: { transactions: [
            { id: 'a', description: 'Coffee', amount: '250', date: thisMonthDay(2), type: 'expense' },
            { id: 'b', description: 'Salary', amount: '50000', date: thisMonthDay(1), type: 'income' },
            { id: 'c', description: 'SIP', amount: '1000', date: thisMonthDay(1), type: 'expense', is_investment_category: true },
            { id: 'd', description: 'Sold Reliance', amount: '8000', date: thisMonthDay(1), type: 'income', is_investment_category: true },
        ] } });
        render(<TransactionsPage />);
        await inList('Coffee');
        const stat = screen.getByText('Taken out').closest('.dash-stat') as HTMLElement;
        expect(stat.textContent).toContain('₹7,000');
        expect(stat.textContent).not.toContain('%');
        expect(screen.queryByText('Invested')).not.toBeInTheDocument();
        expect((screen.getByText('In').closest('.dash-stat') as HTMLElement).textContent).toContain('₹50,000');
        expect(screen.getByText('+₹56,750')).toBeInTheDocument();
    });

    it('has a describe-it input that stays disabled until something is typed, and no Quick add FAB', async () => {
        render(<TransactionsPage />);
        await inList('Coffee');
        expect(screen.queryByTestId('quick-add-fab')).not.toBeInTheDocument();
        const fill = screen.getByRole('button', { name: 'Fill in' });
        expect(fill).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Describe a transaction'), { target: { value: 'coffee 120' } });
        expect(fill).not.toBeDisabled();
    });

    it('focuses the describe-it input for ?quickAdd=1', async () => {
        searchParams = new URLSearchParams('quickAdd=1');
        render(<TransactionsPage />);
        await waitFor(() => expect(screen.getByLabelText('Describe a transaction')).toHaveFocus());
    });
});
