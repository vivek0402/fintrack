import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MoneySplitBar } from './MoneySplit';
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
