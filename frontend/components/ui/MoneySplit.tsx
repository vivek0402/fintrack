'use client';

import { fmt } from '@/lib/utils';

export const SPLIT_COLORS = { in: 'var(--color-inc)', spent: 'var(--color-exp)', invested: 'var(--color-info)', left: 'var(--text-muted)' };

/** A stat label with the colour that stands for it in the bar. */
export function Keyed({ color, children }: { color: string; children: React.ReactNode }) {
    return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 2, background: color, flexShrink: 0 }} />
            {children}
        </span>
    );
}

/** Where the month's income went: spent, invested, and what is left. */
export function MoneySplitBar({ income, spent, invested, currency, height = 8 }: {
    income: number; spent: number; invested: number; currency?: string; height?: number;
}) {
    const left = Math.max(0, income - spent - invested);
    // Overspent months have nothing left: spent and invested then fill the bar.
    if (spent + invested + left <= 0) return null;
    const parts = [
        { key: 'spent', value: spent, color: SPLIT_COLORS.spent },
        { key: 'invested', value: invested, color: SPLIT_COLORS.invested },
        { key: 'left', value: left, color: SPLIT_COLORS.left },
    ].filter(p => p.value > 0);
    return (
        <div role="img" aria-label={`${fmt(spent, currency)} spent, ${fmt(invested, currency)} invested, ${fmt(left, currency)} left`}
            style={{ display: 'flex', gap: 2, height, borderRadius: 'var(--radius-sm)', overflow: 'hidden' }}>
            {parts.map(p => <div key={p.key} data-part={p.key} style={{ flexGrow: p.value, flexBasis: 0, background: p.color }} />)}
        </div>
    );
}
