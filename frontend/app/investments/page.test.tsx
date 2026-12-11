import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, fireEvent } from '@testing-library/react';
import { renderWithQuery } from '@/lib/test-utils';
import { ToastContainer } from '@/components/ui/ToastContainer';
import { useToastStore } from '@/store/toastStore';
import { investmentAPI, accountsAPI } from '@/lib/api';
import InvestmentsPage from './page';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/store/authStore', () => {
    const state = { user: { id: 'u1', currency: 'INR' }, isLoading: false, loadFromStorage: () => {} };
    return { useAuthStore: (select?: (s: typeof state) => unknown) => (select ? select(state) : state) };
});
vi.mock('@/hooks/useWindowSize', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/api', () => ({
    investmentAPI: { getAll: vi.fn(), getSummary: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), sell: vi.fn() },
    accountsAPI: { getAll: vi.fn() },
    marketDataAPI: { refreshPrices: vi.fn(() => Promise.resolve({ data: { updated: 0 } })) },
}));

const mocked = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

// The default bank is second in the API's order on purpose: it must be shown first.
const banks = [{ id: 2, name: 'ICICI', is_default: false }, { id: 1, name: 'HDFC', is_default: true }];

const holding = {
    id: 'inv-1', type: 'mutual_fund', name: 'Reliance', units: '10.000000', purchase_price_per_unit: '100.00',
    current_nav_or_price: '120.00', purchase_date: '2026-01-01', current_value: 1200, total_invested: 1000,
    unrealized_gain: 200, unrealized_gain_pct: 20, price_source: 'manual',
};

const summary = { total_invested: 1000, total_current_value: 1200, total_unrealized_gain: 200, total_unrealized_gain_pct: 20, by_type: [], top_holdings: [] };

const render = () => renderWithQuery(<><InvestmentsPage /><ToastContainer /></>);
const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
const type = (id: string, value: string) => fireEvent.change(byId(id), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByText(name, { selector: 'button, button *' }));
const chip = (name: string) => screen.getByText(name, { selector: 'button span' }).closest('button')!;
const chipLabels = (labelId: string) => Array.from(document.querySelectorAll(`[aria-labelledby="${labelId}"] button`)).map(b => b.textContent);

beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.getState().clear();
    mocked(investmentAPI.getAll).mockResolvedValue({ data: { investments: [holding] } });
    mocked(investmentAPI.getSummary).mockResolvedValue({ data: summary });
    mocked(investmentAPI.create).mockResolvedValue({ data: { investment: holding } });
    mocked(investmentAPI.sell).mockResolvedValue({ data: { investment: holding, transaction: null } });
    mocked(accountsAPI.getAll).mockResolvedValue({ data: { accounts: banks } });
});
afterEach(() => vi.useRealTimers());

async function openAdd() {
    render();
    await screen.findByText('Reliance');
    click('Add investment');
}

function fillAdd() {
    type('inv-name', 'TCS');
    type('inv-units', '4');
    type('inv-buy', '250.5');
}
const submitAdd = () => fireEvent.submit(byId('add-investment-form'));

describe('units', () => {
    it.each([
        ['10.000000', '10 units'],
        ['2.500000', '2.5 units'],
        ['0.000001', '0.000001 units'],
    ])('shows %s without trailing zeros', async (units, text) => {
        mocked(investmentAPI.getAll).mockResolvedValue({ data: { investments: [{ ...holding, units }] } });
        render();
        await screen.findByText('Reliance');
        expect(screen.getByText(`${text} · bought at ₹100`)).toBeTruthy();
    });
});

describe('page actions', () => {
    it('offers adding a holding, and no CAMS statement import', async () => {
        render();
        await screen.findByText('Reliance');
        expect(screen.getByText('Add investment')).toBeTruthy();
        expect(screen.queryByText(/CAMS/i)).toBeNull();
    });
});

describe('add investment: where the money came from', () => {
    it('defaults to "already owned" and sends no bank account', async () => {
        await openAdd();
        await screen.findByText('Where did the money come from?');
        expect(chipLabels('inv-source-label')).toEqual(['I already owned this', 'Paid from HDFC', 'Paid from ICICI']);
        expect(chip('I already owned this').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByText("Your bank and this month's totals stay as they are.")).toBeTruthy();

        fillAdd();
        submitAdd();
        await waitFor(() => expect(investmentAPI.create).toHaveBeenCalled());
        expect(mocked(investmentAPI.create).mock.calls[0][0].paid_from_account_id).toBeUndefined();
    });

    it('says what leaves the chosen bank and sends its id', async () => {
        await openAdd();
        await screen.findByText('Where did the money come from?');
        fillAdd();
        fireEvent.click(chip('Paid from ICICI'));
        expect(screen.getByText('₹1,002 comes out of ICICI and counts as Invested.')).toBeTruthy();

        submitAdd();
        await waitFor(() => expect(investmentAPI.create).toHaveBeenCalledWith(expect.objectContaining({ paid_from_account_id: 2, units: 4 })));
    });

    it('does not ask when there are no bank accounts', async () => {
        mocked(accountsAPI.getAll).mockResolvedValue({ data: { accounts: [] } });
        await openAdd();
        await waitFor(() => expect(accountsAPI.getAll).toHaveBeenCalled());
        expect(screen.queryByText('Where did the money come from?')).toBeNull();
    });

    it("accepts today's date in India before 5:30am", async () => {
        // 01:30 on 10 Dec in India, still 9 Dec in UTC.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-09T20:00:00Z'));
        await openAdd();
        fillAdd();
        fireEvent.click(screen.getByRole('button', { name: 'Today' }));
        expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true');
        submitAdd();
        await waitFor(() => expect(investmentAPI.create).toHaveBeenCalledWith(expect.objectContaining({ purchase_date: '2026-12-10' })));
    });
});

async function openSell() {
    render();
    fireEvent.click(await screen.findByText('Reliance'));
    click('Sell or withdraw');
    await screen.findByText('Where did the money go?');
}
const submitSell = () => fireEvent.submit(byId('sell-form'));

describe('editing the ticker', () => {
    const open = async () => { render(); fireEvent.click(await screen.findByText('Reliance')); };

    it('sends the new ticker with the price, and only when it changed', async () => {
        mocked(investmentAPI.update).mockResolvedValue({ data: {} });
        await open();
        fireEvent.submit(byId('update-price-form'));
        await waitFor(() => expect(investmentAPI.update).toHaveBeenCalledWith('inv-1', { current_nav_or_price: 120 }));

        await open();
        type('inv-edit-ticker', ' RELIANCE ');
        fireEvent.submit(byId('update-price-form'));
        await waitFor(() => expect(investmentAPI.update).toHaveBeenLastCalledWith('inv-1', { current_nav_or_price: 120, ticker_or_folio: 'RELIANCE' }));
    });
});

describe('sell or withdraw', () => {
    it('sits above "Delete this holding" in the price dialog', async () => {
        render();
        fireEvent.click(await screen.findByText('Reliance'));
        const sell = screen.getByText('Sell or withdraw');
        const del = screen.getByText('Delete this holding');
        expect(sell.compareDocumentPosition(del) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('opens prefilled, with the default bank selected', async () => {
        await openSell();
        expect(screen.getByText('Reliance: sell or withdraw')).toBeTruthy();
        expect(screen.getByText('Units to sell (you have 10)')).toBeTruthy();
        expect(byId('sell-price').value).toBe('120');
        expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true');
        expect(chipLabels('sell-to-label')).toEqual(['Into HDFC', 'Into ICICI', 'Not into a bank']);
        expect(chip('Into HDFC').getAttribute('aria-pressed')).toBe('true');
    });

    it('Sell all fills in everything held', async () => {
        await openSell();
        fireEvent.click(screen.getByText('Sell all 10 units'));
        expect((byId('sell-units') as HTMLInputElement).value).toBe('10');
        expect(screen.getByText('Sell 10 units')).toBeTruthy();
    });

    it('sells into the bank, then closes and says so', async () => {
        await openSell();
        type('sell-units', '2.5');
        expect(screen.getByText('₹300 goes into HDFC. It lowers Invested; it is not income.')).toBeTruthy();
        expect(screen.getByText('Sell 2.5 units')).toBeTruthy();
        submitSell();

        await waitFor(() => expect(investmentAPI.sell).toHaveBeenCalledWith('inv-1', {
            units: 2.5, price_per_unit: 120, date: byDateToday(), account_id: 1,
        }));
        await screen.findByText('Sale recorded');
        await waitFor(() => expect(screen.queryByText('Reliance: sell or withdraw')).toBeNull());
        // Holdings are refetched, as after other writes here.
        await waitFor(() => expect(mocked(investmentAPI.getAll).mock.calls.length).toBeGreaterThan(1));
    });

    it('keeps a sensible title while closing', async () => {
        await openSell();
        click('Cancel');
        expect(screen.queryByText(/undefined/)).toBeNull();
        expect(screen.queryByText('Units to sell (you have 0)')).toBeNull();
    });

    it('sends no account when the money did not go into a bank', async () => {
        await openSell();
        type('sell-units', '1');
        fireEvent.click(chip('Not into a bank'));
        expect(screen.getByText('Your bank stays as it is.')).toBeTruthy();
        expect(screen.getByText('Sell 1 unit')).toBeTruthy();
        submitSell();
        await waitFor(() => expect(investmentAPI.sell).toHaveBeenCalled());
        expect(mocked(investmentAPI.sell).mock.calls[0][1].account_id).toBeUndefined();
    });

    it.each([
        ['sell-units', '0', 'Units must be greater than 0.'],
        ['sell-units', '11', 'You only have 10 units.'],
        ['sell-price', '-1', 'Must be 0 or greater.'],
    ])('refuses %s = %s', async (field, value, message) => {
        await openSell();
        type('sell-units', '1');
        type(field, value);
        submitSell();
        expect(await screen.findByText(message)).toBeTruthy();
        expect(investmentAPI.sell).not.toHaveBeenCalled();
    });

    it("shows the server's refusal and stays open", async () => {
        mocked(investmentAPI.sell).mockRejectedValue({ response: { status: 400, data: { error: 'You only hold 3 units.', code: 'INSUFFICIENT_UNITS' } } });
        await openSell();
        type('sell-units', '5');
        submitSell();
        expect(await screen.findByText('You only hold 3 units.')).toBeTruthy();
        expect(screen.getByText('Reliance: sell or withdraw')).toBeTruthy();
    });
});

function byDateToday() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

describe('wording and notices', () => {
    it('calls the page stat "Cost of what you hold"', async () => {
        render();
        await screen.findByText('Reliance');
        expect(screen.getByText('Cost of what you hold')).toBeTruthy();
        expect(screen.queryByText('Invested', { selector: 'p, span, div' })).toBeNull();
    });

    it('shows unit prices to 4 decimals without trailing zeros, and totals whole', async () => {
        mocked(investmentAPI.getAll).mockResolvedValue({ data: { investments: [{ ...holding, purchase_price_per_unit: '45.6789', current_nav_or_price: '100.0000' }] } });
        render();
        await screen.findByText('Reliance');
        expect(screen.getByText('10 units · bought at ₹45.6789')).toBeTruthy();
        expect(screen.getByText('Price ₹100')).toBeTruthy();
    });

    it('uses "e.g." placeholders so examples do not look like values', async () => {
        await openAdd();
        expect(byId('inv-units').placeholder).toBe('e.g. 10');
        expect(byId('inv-buy').placeholder).toBe('e.g. 100');
        expect(byId('inv-now').placeholder).toBe('e.g. 120');
        expect(byId('inv-buy').step).toBe('any');
    });

    it('says an add went into the existing holding', async () => {
        mocked(investmentAPI.create).mockResolvedValue({ data: { investment: holding, is_new_holding: false } });
        await openAdd();
        fillAdd();
        submitAdd();
        expect(await screen.findByText('Added to your existing TCS holding')).toBeTruthy();
    });

    it('keeps the plain "Investment added" for a new holding', async () => {
        mocked(investmentAPI.create).mockResolvedValue({ data: { investment: holding, is_new_holding: true } });
        await openAdd();
        fillAdd();
        submitAdd();
        expect(await screen.findByText('Investment added')).toBeTruthy();
    });

    it("shows the server's plain refusal when adding", async () => {
        mocked(investmentAPI.create).mockRejectedValue({ response: { status: 400, data: { error: 'That amount is too large.' } } });
        await openAdd();
        fillAdd();
        submitAdd();
        expect(await screen.findByText('That amount is too large.')).toBeTruthy();
    });

    it("shows the server's plain refusal when selling before the purchase date", async () => {
        mocked(investmentAPI.sell).mockRejectedValue({ response: { status: 400, data: { error: 'You cannot sell before you bought it.' } } });
        await openSell();
        type('sell-units', '1');
        submitSell();
        expect(await screen.findByText('You cannot sell before you bought it.')).toBeTruthy();
    });

    it('tells you bank payments stay and to undo a purchase from Transactions', async () => {
        render();
        fireEvent.click(await screen.findByText('Reliance'));
        fireEvent.click(screen.getByText('Delete this holding'));
        expect(screen.getByText(/Your bank payments and transactions stay\. To undo a purchase, delete it from Transactions instead\./)).toBeTruthy();
    });

    async function deleteHolding(keptTransactions: number) {
        mocked(investmentAPI.delete).mockResolvedValue({ data: { message: 'Deleted', keptTransactions } });
        render();
        fireEvent.click(await screen.findByText('Reliance'));
        fireEvent.click(screen.getByText('Delete this holding'));
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        fireEvent.click(screen.getByText('Delete holding'));
        await vi.advanceTimersByTimeAsync(4100);
        vi.useRealTimers();
    }

    it('says how many transactions were kept', async () => {
        await deleteHolding(3);
        expect(await screen.findByText('Holding deleted. Its 3 transactions are still in Transactions.')).toBeTruthy();
    });

    it('stays quiet about transactions when none were kept', async () => {
        await deleteHolding(0);
        await waitFor(() => expect(investmentAPI.delete).toHaveBeenCalled());
        expect(screen.queryByText(/are still in Transactions/)).toBeNull();
    });
});
