import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RecurringInvestmentNote, RECURRING_INVESTMENT_NOTE } from './RecurringInvestmentNote';

const cats = [{ id: 'inv', is_investment_category: true }, { id: 'food', is_investment_category: false }];

describe('RecurringInvestmentNote', () => {
    it('explains an expense in an investment category', () => {
        render(<RecurringInvestmentNote type="expense" categoryId="inv" categories={cats} />);
        expect(screen.getByText(RECURRING_INVESTMENT_NOTE)).toBeTruthy();
        expect(RECURRING_INVESTMENT_NOTE).toBe('This logs the amount as invested each time. It does not add units to a holding or take money from a bank. To track units, add each purchase from Investments.');
    });
    it.each([['expense', 'food'], ['expense', ''], ['income', 'inv']])('stays quiet for %s in %s', (type, categoryId) => {
        const { container } = render(<RecurringInvestmentNote type={type} categoryId={categoryId} categories={cats} />);
        expect(container.textContent).toBe('');
    });
});
