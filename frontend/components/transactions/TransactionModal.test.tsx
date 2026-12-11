import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { renderWithQuery as render, createTestQueryClient } from '@/lib/test-utils';
import { TransactionModal } from './TransactionModal';
import { invalidateCategories } from '@/hooks/useCategories';
import { transactionsAPI, creditCardsAPI, accountsAPI, categoriesAPI } from '@/lib/api';

// Integration coverage for the highest-traffic write path in the app. The
// primitives are unit-tested elsewhere; what matters here is the composed
// behaviour -- what actually reaches the API, and the two guards that sit in
// front of it (duplicate detection, and the transfer double-write).

vi.mock('@/lib/api', () => ({
    transactionsAPI: {
        create: vi.fn().mockResolvedValue({ data: {} }),
        update: vi.fn().mockResolvedValue({ data: {} }),
        suggest: vi.fn().mockResolvedValue({ data: { ready: false, trained: 0, category: [], payment_method: [] } }),
        entryContext: vi.fn().mockResolvedValue({ data: { signals: [] } }),
    },
    categoriesAPI: {
        getAll: vi.fn().mockResolvedValue({ data: { categories: [{ id: 'c1', name: 'Food', color: '#f00', icon: '🍔' }] } }),
        create: vi.fn(),
    },
    accountsAPI:    { getAll: vi.fn().mockResolvedValue({ data: { accounts: [
        { id: 1, name: 'HDFC', is_default: true }, { id: 2, name: 'ICICI' },
    ] } }) },
    creditCardsAPI: {
        getAll: vi.fn().mockResolvedValue({ data: { cards: [] } }),
        convertToEmi: vi.fn().mockResolvedValue({ data: { emi: {}, schedule: [] } }),
    },
    goalsAPI:       { getAll: vi.fn().mockResolvedValue({ data: { goals: [] } }) },
    marketDataAPI:  { searchMutualFunds: vi.fn(), getLatestNav: vi.fn() },
    analyticsAPI:   { paymentMethods: vi.fn().mockResolvedValue({ data: { breakdown: [] } }) },
}));

vi.mock('@/store/toastStore', () => ({
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), undo: vi.fn() },
}));

vi.mock('@/store/authStore', () => ({
    useAuthStore: () => ({ user: { id: 'u1', currency: 'INR' } }),
}));

// NOTE (jsdom): getAllByRole clones nodes internally, and jsdom's CSS shorthand
// parser throws on a `background` shorthand containing color-mix() while
// cloning. Since the glass tokens made color-mix ubiquitous, role queries can
// crash on some subtrees -- query the DOM directly there instead.

function open(props: Partial<React.ComponentProps<typeof TransactionModal>> = {}) {
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    render(
        <TransactionModal isOpen onClose={onClose} onSuccess={onSuccess} {...props} />
    );
    return { onSuccess, onClose };
}

// The amount field is the only spinbutton in the default (collapsed) form.
const amountField = () => screen.getByRole('spinbutton');
const submit = () => fireEvent.submit(amountField().closest('form')!);

async function fillBasics(amount = '250', description = 'Coffee') {
    fireEvent.change(amountField(), { target: { value: amount } });
    // The description placeholder changes with the selected type, so match on
    // role rather than pinning one type's copy.
    const desc = document.querySelector<HTMLInputElement>('input[type="text"]')!;
    fireEvent.change(desc, { target: { value: description } });
}

// The From/To selects are rendered from fetched accounts, so they appear only
// after accountsAPI.getAll() resolves.
async function transferSelects() {
    await waitFor(() => expect(document.querySelectorAll('select').length).toBeGreaterThanOrEqual(2));
    return Array.from(document.querySelectorAll('select'));
}

// Each test starts with no remembered bank accounts (lib/accountMemory).
beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

describe('add transaction', () => {
    it('sends the entered amount and description to the API', async () => {
        const { onSuccess } = open();
        await fillBasics('250', 'Coffee');
        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledOnce());
        expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ amount: 250, description: 'Coffee', type: 'expense' })
        );
        await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    });

    it('puts the saved row straight into the cached list for its month, with no list refetch', async () => {
        const queryClient = createTestQueryClient();
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
        const [y, m] = today.split('-').map(Number);
        const key = ['transactions', 'u1', { month: m, year: y }];
        queryClient.setQueryData(key, []);
        vi.mocked(transactionsAPI.create).mockResolvedValueOnce({
            data: { transaction: { id: 'new1', amount: '250', description: 'Coffee', type: 'expense', date: today } },
        } as never);

        render(<TransactionModal isOpen onClose={vi.fn()} />, { queryClient });
        await fillBasics('250', 'Coffee');
        submit();

        await waitFor(() => expect(queryClient.getQueryData<any[]>(key)?.map(t => t.id)).toEqual(['new1']));
    });

    it('picks a category through the dialog and sends its id', async () => {
        // The category field is a dialog now, not an inline dropdown: open it,
        // search, then select. What matters is that category_id still reaches
        // the API unchanged. Queried through the DOM rather than by role, per
        // the jsdom/color-mix note above.
        const { onSuccess } = open();
        await fillBasics('250', 'Coffee');

        // "More" under the category chips opens the full picker.
        fireEvent.click(screen.getByRole('button', { name: 'More categories' }));

        const search = await waitFor(() =>
            document.querySelector<HTMLInputElement>('input[aria-label="Search categories"]')!
        );
        fireEvent.change(search, { target: { value: 'foo' } });

        // Two rows: the match, plus the inline "Create" offer allowCreate adds
        // when nothing matches exactly.
        const option = await waitFor(() => {
            const els = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
            expect(els).toHaveLength(2);
            const hit = els.find(e => e.textContent?.includes('Food'));
            expect(hit).toBeTruthy();
            return hit!;
        });
        fireEvent.click(option);

        // Dialog closes, and the Food chip is the chosen one.
        await waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeNull());
        expect(screen.getByRole('button', { name: 'Food' })).toHaveAttribute('aria-pressed', 'true');

        submit();
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledOnce());
        expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ category_id: 'c1' })
        );
        await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    });

    it('defaults to expense and can switch to income', async () => {
        open();
        await fillBasics('900', 'Refund');
        fireEvent.click(screen.getByRole('button', { name: /income/i }));
        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledOnce());
        expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'income' })
        );
    });
});

describe('transfer', () => {
    it('writes two rows -- an expense out and an income in -- both tagged transfer', async () => {
        // A transfer is not one row with a type; it is a matched pair, and the
        // `transfer` tag is what keeps both out of real spending and income
        // (see isNonSavingsExpense / isRealIncome).
        open();
        fireEvent.click(screen.getByRole('button', { name: /transfer/i }));
        await fillBasics('5000', 'Move to savings');

        const selects = await transferSelects();
        fireEvent.change(selects[0], { target: { value: '1' } });
        fireEvent.change(selects[1], { target: { value: '2' } });
        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledTimes(2));
        const [first, second] = (transactionsAPI.create as ReturnType<typeof vi.fn>).mock.calls;
        expect(first[0]).toMatchObject({ type: 'expense', tags: expect.arrayContaining(['transfer']) });
        expect(second[0]).toMatchObject({ type: 'income', tags: expect.arrayContaining(['transfer']) });
    });

    it('keeps the source account out of the destination list', async () => {
        // handleSubmit still carries a "From and To must differ" guard, but the
        // UI makes it unreachable: the To select is built from accounts minus
        // whichever one From holds. Asserting the reachable behaviour rather
        // than the defensive branch, so this test tracks what users can do.
        open();
        fireEvent.click(screen.getByRole('button', { name: /transfer/i }));
        await fillBasics('5000', 'Move');

        const [from, to] = await transferSelects();
        fireEvent.change(from, { target: { value: '1' } });

        const toOptions = Array.from(to.querySelectorAll('option')).map(o => o.value);
        expect(toOptions).not.toContain('1');
        expect(toOptions).toContain('2');
    });
});

describe('classifier suggestions', () => {
    it('shows a model-suggested category chip even when the name does not match, and sends its id', async () => {
        (transactionsAPI.suggest as any).mockResolvedValue({ data: {
            ready: true, trained: 40,
            category: [{ id: 'c1', prob: 0.82 }],
            payment_method: [],
        } });
        const { onSuccess } = open();
        await fillBasics('450', 'Zomato');

        const chip = await waitFor(() => {
            const el = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Food'));
            expect(el).toBeTruthy();
            return el!;
        });
        fireEvent.click(chip);
        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ category_id: 'c1' })
        ));
        await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    });

    it('auto-applies a confident payment method the user has not touched', async () => {
        (transactionsAPI.suggest as any).mockResolvedValue({ data: {
            ready: true, trained: 40, category: [],
            payment_method: [{ method: 'Cash', prob: 0.9 }],
        } });
        open();
        await fillBasics('120', 'Chai');

        await waitFor(() => expect(document.body.textContent).toContain('usual'));
        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ payment_method: 'Cash' })
        ));
    });

    it('ignores a low-confidence payment suggestion', async () => {
        (transactionsAPI.suggest as any).mockResolvedValue({ data: {
            ready: true, trained: 40, category: [],
            payment_method: [{ method: 'Cash', prob: 0.4 }],
        } });
        open();
        await fillBasics('120', 'Chai');
        await waitFor(() => expect(transactionsAPI.suggest).toHaveBeenCalled());
        // Give the resolved promise's .then a tick to run before asserting nothing changed.
        await waitFor(() => expect(document.body.textContent).not.toContain('usual'));
        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ payment_method: 'UPI' })
        ));
    });

    it('ignores a stale suggest response that resolves after a newer one', async () => {
        let resolveFirst: (v: any) => void;
        (transactionsAPI.suggest as any)
            .mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }))
            .mockResolvedValueOnce({ data: { ready: true, trained: 40, category: [], payment_method: [{ method: 'Cash', prob: 0.9 }] } });

        open();
        await fillBasics('120', 'Coffee');
        await waitFor(() => expect(transactionsAPI.suggest).toHaveBeenCalledTimes(1));

        // Change the description enough to trigger a second debounced call
        // while the first request is still pending.
        const desc = document.querySelector<HTMLInputElement>('input[type="text"]')!;
        fireEvent.change(desc, { target: { value: 'Chai' } });
        await waitFor(() => expect(transactionsAPI.suggest).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(document.body.textContent).toContain('usual'));

        // Now the slower first request resolves, for the old "Coffee" description.
        resolveFirst!({ data: { ready: true, trained: 40, category: [], payment_method: [{ method: 'UPI', prob: 0.95 }] } });

        // Give every pending microtask AND React's effect scheduling a full
        // real-time window to run. If the guard were broken, this is more
        // than enough time for setMlSuggest -> the payment auto-fill effect
        // -> setForm to have already flipped payment_method back to 'UPI'
        // by now -- a single setTimeout(0) tick was not, which is exactly
        // how the previous version of this test passed even against the bug.
        await new Promise(r => setTimeout(r, 100));

        // Hard assertion, not waitFor: we want to know the state RIGHT NOW,
        // not eventually -- waitFor would keep polling past the moment a
        // buggy cascade lands and could still report a stale pass.
        expect(document.body.textContent).toContain('usual');

        submit();

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ payment_method: 'Cash' })
        ));
    });
});

describe('entry feedback', () => {
    it('asks for context once amount is set and shows the top signal under the amount', async () => {
        (transactionsAPI.entryContext as any).mockResolvedValue({ data: { signals: [
            { kind: 'budget_pace', level: 'info', text: '₹6,200 of ₹8,000 Dining budget after this (78%).' },
        ] } });
        open();
        await fillBasics('400', 'Dinner');

        await waitFor(() => expect(screen.getByText('₹6,200 of ₹8,000 Dining budget after this (78%).')).toBeInTheDocument());
        expect(transactionsAPI.entryContext).toHaveBeenCalledWith(expect.objectContaining({
            type: 'expense', amount: 400, description: 'Dinner', payment_method: 'UPI',
        }));
    });

    it('does not ask for context without an amount', async () => {
        open();
        const desc = document.querySelector<HTMLInputElement>('input[type="text"]')!;
        fireEvent.change(desc, { target: { value: 'Dinner' } });
        await new Promise(r => setTimeout(r, 500));
        expect(transactionsAPI.entryContext).not.toHaveBeenCalled();
    });

    it('ignores a stale context response that resolves after a newer one', async () => {
        let resolveFirst: (v: any) => void;
        (transactionsAPI.entryContext as any)
            .mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }))
            .mockResolvedValueOnce({ data: { signals: [{ kind: 'budget_pace', level: 'info', text: 'Fresh signal' }] } });

        open();
        await fillBasics('400', 'Dinner');
        await waitFor(() => expect(transactionsAPI.entryContext).toHaveBeenCalledTimes(1));

        // Change a field enough to trigger a second debounced call while the
        // first request is still pending.
        const desc = document.querySelector<HTMLInputElement>('input[type="text"]')!;
        fireEvent.change(desc, { target: { value: 'Lunch' } });
        await waitFor(() => expect(transactionsAPI.entryContext).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.getByText('Fresh signal')).toBeInTheDocument());

        // Now the slower first request resolves, for the old "Dinner" key.
        resolveFirst!({ data: { signals: [{ kind: 'duplicate', level: 'warn', text: 'Stale signal' }] } });

        // Give every pending microtask and React's effect scheduling a full
        // real-time window to run -- if the guard were broken, this is more
        // than enough time for the stale response to have overwritten the
        // fresh one by now.
        await new Promise(r => setTimeout(r, 100));

        // Hard assertion, not waitFor: we want the state RIGHT NOW.
        expect(screen.getByText('Fresh signal')).toBeInTheDocument();
        expect(screen.queryByText('Stale signal')).toBeNull();
    });
});

describe('EMI conversion', () => {
    const oneCard = { id: 5, bank_name: 'HDFC', card_name: 'Millennia', last_four: '1234' };

    // Credit Card is one of the top three payment chips by default.
    async function selectCreditCardPaymentMethod() {
        fireEvent.click(await waitFor(() => screen.getByRole('button', { name: 'Credit Card' })));
    }

    it('does not show the EMI section for the default (non-card) payment method', async () => {
        open();
        await fillBasics('1000', 'Laptop');
        expect(screen.queryByLabelText(/convert to emi/i)).toBeNull();
    });

    it('does not show the EMI section while editing an existing transaction', async () => {
        (creditCardsAPI.getAll as any).mockResolvedValue({ data: { cards: [oneCard] } });
        open({ transaction: { id: 't1', type: 'expense', amount: 1000, description: 'Laptop', date: '2026-09-01', payment_method: 'Credit Card', credit_card_id: 5, category_id: null } });
        await waitFor(() => expect(creditCardsAPI.getAll).toHaveBeenCalled());
        expect(screen.queryByLabelText(/convert to emi/i)).toBeNull();
    });

    it('reveals tenure/interest/fee fields once "Convert to EMI" is toggled on', async () => {
        (creditCardsAPI.getAll as any).mockResolvedValue({ data: { cards: [oneCard] } });
        open();
        await fillBasics('1000', 'Laptop');
        await selectCreditCardPaymentMethod();

        const checkbox = await waitFor(() => screen.getByLabelText(/convert to emi/i));
        expect(screen.queryByPlaceholderText('Tenure (months)')).toBeNull();

        fireEvent.click(checkbox);

        expect(screen.getByPlaceholderText('Tenure (months)')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('Interest rate % p.a.')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('Processing fee (optional)')).toBeInTheDocument();
        expect(screen.getByLabelText(/no-cost emi/i)).toBeInTheDocument();
    });

    it('syncs is_no_cost with the typed interest rate', async () => {
        (creditCardsAPI.getAll as any).mockResolvedValue({ data: { cards: [oneCard] } });
        open();
        await fillBasics('1000', 'Laptop');
        await selectCreditCardPaymentMethod();
        fireEvent.click(await waitFor(() => screen.getByLabelText(/convert to emi/i)));

        const noCostToggle = screen.getByLabelText(/no-cost emi/i) as HTMLInputElement;
        expect(noCostToggle.checked).toBe(true);
        const rateField = screen.getByPlaceholderText('Interest rate % p.a.') as HTMLInputElement;
        expect(rateField.disabled).toBe(true);

        // Turning off "no-cost" enables the rate field.
        fireEvent.click(noCostToggle);
        expect((screen.getByPlaceholderText('Interest rate % p.a.') as HTMLInputElement).disabled).toBe(false);

        // Typing a non-zero rate keeps no-cost off; typing back to 0 flips it on.
        fireEvent.change(screen.getByPlaceholderText('Interest rate % p.a.'), { target: { value: '13' } });
        expect((screen.getByLabelText(/no-cost emi/i) as HTMLInputElement).checked).toBe(false);

        fireEvent.change(screen.getByPlaceholderText('Interest rate % p.a.'), { target: { value: '0' } });
        expect((screen.getByLabelText(/no-cost emi/i) as HTMLInputElement).checked).toBe(true);
    });

    it('calls creditCardsAPI.convertToEmi (not transactionsAPI.create) with the entered EMI details', async () => {
        (creditCardsAPI.getAll as any).mockResolvedValue({ data: { cards: [oneCard] } });
        const { onSuccess } = open();
        await fillBasics('12000', 'New phone');
        await selectCreditCardPaymentMethod();
        fireEvent.click(await waitFor(() => screen.getByLabelText(/convert to emi/i)));

        fireEvent.change(screen.getByPlaceholderText('Tenure (months)'), { target: { value: '6' } });
        fireEvent.change(screen.getByPlaceholderText('Processing fee (optional)'), { target: { value: '99' } });

        // Several number inputs are visible now (amount, tenure, interest,
        // fee), so the shared submit() helper's unique-spinbutton lookup no
        // longer applies -- submit the form directly instead.
        fireEvent.submit(document.querySelector('form')!);

        await waitFor(() => expect(creditCardsAPI.convertToEmi).toHaveBeenCalledOnce());
        expect(creditCardsAPI.convertToEmi).toHaveBeenCalledWith(5, expect.objectContaining({
            description: 'New phone',
            amount: 12000,
            tenure_months: 6,
            interest_rate_pct: 0,
            is_no_cost: true,
            processing_fee: 99,
        }));
        expect(transactionsAPI.create).not.toHaveBeenCalled();
        await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    });

    it('shows a validation error and does not submit when tenure is left blank', async () => {
        (creditCardsAPI.getAll as any).mockResolvedValue({ data: { cards: [oneCard] } });
        open();
        await fillBasics('12000', 'New phone');
        await selectCreditCardPaymentMethod();
        fireEvent.click(await waitFor(() => screen.getByLabelText(/convert to emi/i)));

        // Tenure left blank. Several number inputs are visible at this point,
        // so submit the form directly rather than via the shared submit()
        // helper (which assumes a single spinbutton).
        fireEvent.submit(document.querySelector('form')!);

        await waitFor(() => expect(screen.getByText(/valid emi tenure/i)).toBeInTheDocument());
        expect(creditCardsAPI.convertToEmi).not.toHaveBeenCalled();
        expect(transactionsAPI.create).not.toHaveBeenCalled();
    });
});

// The Android widget add sheet (app/widget-add) opens this form on its own,
// with nothing loaded yet.
describe('holdUntilReady', () => {
    it('shows a loading state in the sheet until accounts (and categories) are in', async () => {
        let resolveAccounts: (v: Awaited<ReturnType<typeof accountsAPI.getAll>>) => void = () => {};
        vi.mocked(accountsAPI.getAll).mockImplementationOnce(
            () => new Promise(r => { resolveAccounts = r; }) as ReturnType<typeof accountsAPI.getAll>,
        );
        open({ holdUntilReady: true });
        expect(screen.getByText('Loading your categories…')).toBeInTheDocument();
        expect(document.querySelector('form')).toBeNull();

        resolveAccounts({ data: { accounts: [{ id: 1, name: "HDFC", is_default: true }] } } as never);
        await waitFor(() => expect(document.querySelector('form')).not.toBeNull());
        expect(screen.queryByText('Loading your categories…')).toBeNull();
    });

    it('reopens straight to the form from the cached accounts, without holding again', async () => {
        const props = { onClose: vi.fn(), onSuccess: vi.fn(), holdUntilReady: true };
        const { rerender } = render(<TransactionModal isOpen {...props} />);
        await waitFor(() => expect(document.querySelector('form')).not.toBeNull());

        rerender(<TransactionModal isOpen={false} {...props} />);
        // Even if a background refresh were slow, the cached list is shown.
        vi.mocked(accountsAPI.getAll).mockImplementationOnce(
            () => new Promise(() => {}) as ReturnType<typeof accountsAPI.getAll>,
        );
        rerender(<TransactionModal isOpen {...props} />);
        expect(document.querySelector('form')).not.toBeNull();
        expect(screen.queryByText('Loading your categories…')).toBeNull();
    });

    it('shows the form straight away without it', () => {
        open();
        expect(document.querySelector('form')).not.toBeNull();
    });
});

describe('bank account (several accounts)', () => {
    it('suggests the account last used for this description and sends it', async () => {
        localStorage.setItem('fintrack-account-memory-u1', JSON.stringify({ byDesc: { swiggy: 2 }, byMethod: {} }));
        open();
        await fillBasics('450', 'Swiggy');
        const line = await screen.findByTestId('account-line');
        await waitFor(() => expect(line).toHaveTextContent('from ICICI'));
        expect(line).toHaveTextContent('last used for Swiggy');
        submit();
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(expect.objectContaining({ account_id: 2, payment_method: 'UPI' })));
        // ...and remembers it for UPI in general.
        expect(JSON.parse(localStorage.getItem('fintrack-account-memory-u1')!).byMethod.UPI).toBe(2);
    });

    it('lets you change it, and keeps your pick', async () => {
        open();
        await fillBasics('450', 'Groceries');
        fireEvent.click(await screen.findByRole('button', { name: 'Change the account it was paid from' }));
        fireEvent.click(await screen.findByTestId('account-option-2'));
        await waitFor(() => expect(screen.getByTestId('account-line')).toHaveTextContent('from ICICI'));
        submit();
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(expect.objectContaining({ account_id: 2 })));
    });

    it('cash spending carries no bank account, so it never moves a bank balance', async () => {
        (transactionsAPI.suggest as any).mockResolvedValue({ data: { ready: true, trained: 40, category: [], payment_method: [{ method: 'Cash', prob: 0.9 }] } });
        open();
        await fillBasics('120', 'Chai');
        await waitFor(() => expect(document.body.textContent).toContain("Cash doesn't touch a bank balance"));
        expect(screen.queryByTestId('account-line')).toBeNull();
        submit();
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(expect.objectContaining({ payment_method: 'Cash', account_id: null })));
    });
});

describe('faster to fill', () => {
    it('keeps the button off until there is an amount and a description, and says what it will do', async () => {
        open();
        const btn = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect(btn()).toBeDisabled();
        expect(btn()).toHaveTextContent('Add expense');
        fireEvent.change(amountField(), { target: { value: '450' } });
        expect(btn()).toBeDisabled();
        expect(btn()).toHaveTextContent('Add ₹450 expense');
        fireEvent.change(document.querySelector<HTMLInputElement>('input[type="text"]')!, { target: { value: 'Lunch' } });
        expect(btn()).not.toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Income' }));
        expect(btn()).toHaveTextContent('Add ₹450 income');
    });

    it('sends yesterday when the Yesterday chip is chosen', async () => {
        open();
        await fillBasics('80', 'Tea');
        fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }));
        expect(screen.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'false');
        submit();
        const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(
            expect.objectContaining({ date: yesterday.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) })
        ));
    });

    it('shows an older date as its own chosen chip', () => {
        open({ transaction: { id: 't1', type: 'expense', amount: 10, description: 'Old', date: '2026-01-05', payment_method: 'UPI', category_id: null } as never });
        expect(screen.getByRole('button', { name: '5 Jan 2026' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('picks a payment method from the chips, and the rest from More', async () => {
        open();
        await fillBasics('120', 'Chai');
        fireEvent.click(screen.getByRole('button', { name: 'Cash' }));
        expect(screen.getByRole('button', { name: 'Cash' })).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(screen.getByRole('button', { name: 'More payment methods' }));
        fireEvent.click(await screen.findByRole('button', { name: /Wallet/ }));
        expect(screen.getByRole('button', { name: 'Wallet' })).toHaveAttribute('aria-pressed', 'true');
        submit();
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledWith(expect.objectContaining({ payment_method: 'Wallet' })));
    });

    it('"Add and enter another" saves, stays open and clears amount and description but keeps the rest', async () => {
        const { onSuccess, onClose } = open();
        await fillBasics('250', 'Coffee');
        fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cash' }));
        fireEvent.click(screen.getByRole('button', { name: 'Add and enter another' }));

        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalledOnce());
        expect(transactionsAPI.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 250, description: 'Coffee', payment_method: 'Cash' }));
        await waitFor(() => expect(onSuccess).toHaveBeenCalled());
        await waitFor(() => expect((amountField() as HTMLInputElement).value).toBe(''));
        expect(document.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe('');
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Cash' })).toHaveAttribute('aria-pressed', 'true');
        await waitFor(() => expect(document.activeElement).toBe(amountField()));
    });

    it('a normal save still closes the dialog, and editing has no "Add and enter another"', async () => {
        const { onClose } = open();
        await fillBasics('250', 'Coffee');
        submit();
        await waitFor(() => expect(onClose).toHaveBeenCalled());
    });

    it('hides "Add and enter another" when editing and says Save changes', () => {
        open({ transaction: { id: 't1', type: 'expense', amount: 10, description: 'Old', date: '2026-01-05', payment_method: 'UPI', category_id: null } as never });
        expect(screen.queryByRole('button', { name: 'Add and enter another' })).toBeNull();
        expect(document.querySelector('button[type="submit"]')).toHaveTextContent('Save changes');
        expect(document.querySelector('button[type="submit"]')).not.toBeDisabled();
    });

    it('puts the cursor in the amount field and shows a text Close', async () => {
        open();
        await waitFor(() => expect(document.activeElement).toBe(amountField()));
        expect(screen.getByRole('button', { name: 'Close' })).toHaveTextContent('Close');
    });
});

describe('investment entries', () => {
    const investments = { data: { categories: [{ id: 'inv', name: 'Investments', color: '#0f0', icon: '📈', is_investment_category: true }] } };

    it('offers holding details on an expense', async () => {
        invalidateCategories();
        vi.mocked(categoriesAPI.getAll).mockResolvedValueOnce(investments as never);
        open({ prefill: { type: 'expense', category: 'Investments' } });
        expect(await screen.findByText('Track it as an investment')).toBeTruthy();
    });

    it('does not offer them on income, so money coming back is not recorded as a purchase', async () => {
        invalidateCategories();
        vi.mocked(categoriesAPI.getAll).mockResolvedValueOnce(investments as never);
        open({ prefill: { type: 'income', category: 'Investments' } });
        await waitFor(() => expect(document.querySelector('[aria-pressed="true"]')?.closest('form')?.textContent).toContain('Investments'));
        expect(screen.queryByText('Track it as an investment')).toBeNull();
    });

    it('says income under Investments counts as taken out, and points to Other for dividends', async () => {
        invalidateCategories();
        vi.mocked(categoriesAPI.getAll).mockResolvedValueOnce(investments as never);
        open({ prefill: { type: 'income', category: 'Investments' } });
        expect(await screen.findByText(/counts as taken out of your investments, not as income/)).toBeTruthy();
        expect(screen.getByText(/For dividends or interest, use Other\./)).toBeTruthy();
    });

    async function openBuy() {
        invalidateCategories();
        vi.mocked(categoriesAPI.getAll).mockResolvedValueOnce(investments as never);
        open({ prefill: { type: 'expense', category: 'Investments' } });
        await screen.findByText('Track it as an investment');
        const typeSelect = Array.from(document.querySelectorAll('select')).find(el => el.value === 'mutual_fund')!;
        fireEvent.change(typeSelect, { target: { value: 'stock' } });
        fireEvent.change(screen.getByPlaceholderText('e.g. Reliance, SBI FD…'), { target: { value: 'Reliance' } });
    }
    // With holding fields open there are three spinbuttons; the amount is first.
    const amt = () => screen.getAllByRole('spinbutton')[0];
    const fill = (amount: string) => {
        fireEvent.change(amt(), { target: { value: amount } });
        fireEvent.change(document.querySelector<HTMLInputElement>('input[type="text"]')!, { target: { value: 'SIP' } });
    };
    const send = () => fireEvent.submit(amt().closest('form')!);
    const unitsPrice = (u: string, p: string) => {
        fireEvent.change(screen.getByPlaceholderText('Shares'), { target: { value: u } });
        fireEvent.change(screen.getByPlaceholderText('Price / share'), { target: { value: p } });
    };

    it('explains what is lost without holding details', async () => {
        await openBuy();
        expect(screen.getByText("Without these, it won't show in Investments or your net worth. It is only left out of your spending.")).toBeTruthy();
    });

    it('blocks a half-filled holding with a plain message and saves nothing', async () => {
        await openBuy();
        fill('1000');
        unitsPrice('4', '');
        send();
        expect(await screen.findByText('Fill in the name, units and price, or clear them to save without tracking it.')).toBeTruthy();
        expect(transactionsAPI.create).not.toHaveBeenCalled();
    });

    it('still saves with the holding section left empty', async () => {
        invalidateCategories();
        vi.mocked(categoriesAPI.getAll).mockResolvedValueOnce(investments as never);
        open({ prefill: { type: 'expense', category: 'Investments' } });
        await screen.findByText('Track it as an investment');
        fill('1000');
        send();
        await waitFor(() => expect(transactionsAPI.create).toHaveBeenCalled());
    });

    it('says what cost it will record when the amount differs from units x price', async () => {
        await openBuy();
        fill('1010');
        unitsPrice('4', '250');
        expect(screen.getByText("Your amount is ₹10 more than shares × price. We'll record the cost as ₹252.5 a share, fees included.")).toBeTruthy();
        fireEvent.change(amt(), { target: { value: '990' } });
        expect(screen.getByText("Your amount is ₹10 less than shares × price. We'll record the cost as ₹247.5 a share, fees included.")).toBeTruthy();
    });

    it('stays quiet when the amount matches within 50 paise', async () => {
        await openBuy();
        fill('1000.40');
        unitsPrice('4', '250');
        expect(screen.queryByText(/shares × price\. We'll record/)).toBeNull();
    });

    it('does not print a stray 0 when the amount matches', async () => {
        await openBuy();
        fill('1000');
        unitsPrice('4', '250');
        expect(screen.queryByText('0')).toBeNull();
    });

    it("shows the server's plain refusal", async () => {
        await openBuy();
        fill('1000');
        unitsPrice('4', '250');
        vi.mocked(transactionsAPI.create).mockRejectedValueOnce({ response: { data: { error: 'That amount is too large.' } } });
        send();
        expect(await screen.findByText('That amount is too large.')).toBeTruthy();
    });
});

describe('entry dated before the bank balance date', () => {
    const withBalanceDate = (balance_as_of: string | null) =>
        vi.mocked(accountsAPI.getAll).mockResolvedValueOnce({ data: { accounts: [{ id: 1, name: 'HDFC', is_default: true, balance_as_of }] } } as never);

    it('says the bank balance will not change', async () => {
        withBalanceDate('2999-01-05T00:00:00.000Z');
        open();
        const note = await screen.findByTestId('balance-date-note');
        expect(note.textContent).toContain('HDFC');
        expect(note.textContent).toContain('won’t change');
    });

    it('stays quiet when the entry is on or after that date', async () => {
        withBalanceDate('2000-01-01');
        open();
        await fillBasics();
        await waitFor(() => expect(accountsAPI.getAll).toHaveBeenCalled());
        await new Promise(r => setTimeout(r, 50));
        expect(screen.queryByTestId('balance-date-note')).toBeNull();
    });
});

describe('editing a transaction linked to a holding', () => {
    const NOTE = 'Linked to a holding. To change this, delete it and add it again.';
    const row = { id: 't1', type: 'expense' as const, amount: '1000', description: 'Bought TCS', date: '2026-08-10', category_id: 'c1', category_name: 'Food' };
    const typeButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Transaction type"] button'));
    const categoryButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-labelledby="tx-category-label"] button'));

    it('locks type and category and says why', async () => {
        invalidateCategories(); // earlier tests leave another list cached
        open({ transaction: { ...row, investment_transaction_id: 'l1' } });
        expect(screen.getByText(NOTE)).toBeTruthy();
        expect(typeButtons().every(b => b.disabled)).toBe(true);
        await waitFor(() => expect(categoryButtons().map(b => b.textContent)).toEqual(['Food']));
        expect(categoryButtons()[0].disabled).toBe(true);
        expect(document.querySelector('[aria-label="More categories"]')).toBeNull();
    });

    it('still saves the rest, with type and category unchanged', async () => {
        open({ transaction: { ...row, investment_transaction_id: 'l1' } });
        fireEvent.change(amountField(), { target: { value: '1100' } });
        submit();
        await waitFor(() => expect(transactionsAPI.update).toHaveBeenCalledWith('t1',
            expect.objectContaining({ amount: 1100, type: 'expense', category_id: 'c1' })));
    });

    it('leaves an ordinary transaction editable', () => {
        open({ transaction: row });
        expect(screen.queryByText(NOTE)).toBeNull();
        expect(typeButtons().some(b => b.disabled)).toBe(false);
        expect(document.querySelector('[aria-label="More categories"]')).toBeTruthy();
    });
});
