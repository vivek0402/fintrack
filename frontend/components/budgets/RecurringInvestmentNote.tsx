import { type } from '@/lib/typography';

export const RECURRING_INVESTMENT_NOTE = 'This logs the amount as invested each time. It does not add units to a holding or take money from a bank. To track units, add each purchase from Investments.';

export function RecurringInvestmentNote({ type: txType, categoryId, categories }: { type: string; categoryId: string; categories: { id: string | number; is_investment_category?: boolean | null }[] }) {
    const cat = categoryId ? categories.find(c => String(c.id) === String(categoryId)) : undefined;
    if (txType !== 'expense' || !cat?.is_investment_category) return null;
    return <p style={{ ...type.meta, margin: 0, gridColumn: '1 / -1' }}>{RECURRING_INVESTMENT_NOTE}</p>;
}
