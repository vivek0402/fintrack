import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MoneySplitBar, investedStat } from './MoneySplit';
import { isInvestment } from '@/lib/utils';

const parts = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>('[data-part]')).map(e => `${e.dataset.part}:${e.style.flexGrow}`);

describe('MoneySplitBar', () => {
    it('splits income into spent, invested and left', () => {
        const { container } = render(<MoneySplitBar income={80000} spent={18500} invested={12000} />);
        expect(parts(container)).toEqual(['spent:18500', 'invested:12000', 'left:49500']);
        expect(screen.getByRole('img').getAttribute('aria-label')).toContain('49,500 left');
    });

    it('has nothing left when the month is overspent', () => {
        const { container } = render(<MoneySplitBar income={1000} spent={900} invested={600} />);
        expect(parts(container)).toEqual(['spent:900', 'invested:600']);
    });

    it('draws no invested part when more was taken out than put in, and says so', () => {
        const { container } = render(<MoneySplitBar income={80000} spent={18500} invested={-5000} />);
        expect(parts(container)).toEqual(['spent:18500', 'left:66500']);
        const label = screen.getByRole('img').getAttribute('aria-label')!;
        expect(label).toBe('₹18,500 spent, ₹5,000 taken out of investments, ₹66,500 left');
    });

    it('still draws a month with no income that was paid for by selling', () => {
        const { container } = render(<MoneySplitBar income={0} spent={100} invested={-5000} />);
        expect(parts(container)).toEqual(['spent:100', 'left:4900']);
    });

    it('draws nothing for an empty month', () => {
        const { container } = render(<MoneySplitBar income={0} spent={0} invested={0} />);
        expect(container.firstChild).toBeNull();
    });
});

describe('isInvestment', () => {
    it('is an investment-category expense, not money coming back or a transfer', () => {
        expect(isInvestment({ type: 'expense', is_investment_category: true })).toBe(true);
        expect(isInvestment({ type: 'income', is_investment_category: true })).toBe(false);
        expect(isInvestment({ type: 'expense', is_investment_category: true, tags: ['transfer'] })).toBe(false);
        expect(isInvestment({ type: 'expense' })).toBe(false);
    });
});

describe('investedStat', () => {
    it('names money put in and money taken out, always with a positive amount', () => {
        expect(investedStat(12000)).toEqual({ out: false, label: 'Invested', amount: 12000 });
        expect(investedStat(-5000)).toEqual({ out: true, label: 'Taken out', amount: 5000 });
        // Float noise from equal buys and sells is not a withdrawal.
        expect(investedStat(-1e-9).label).toBe('Invested');
    });
});
