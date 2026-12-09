import { type } from '@/lib/typography';

// A choice chip (same chosen treatment as the filter chips): 32 high, the
// chosen one gets a 2px primary ring over a transparent border.
export const chipStyle = (active: boolean): React.CSSProperties => ({
    ...(active ? type.bodyStrong : type.meta),
    display: 'inline-flex', alignItems: 'center', height: 32, padding: '0 14px', maxWidth: '100%',
    borderRadius: 'var(--radius-full)', cursor: 'pointer', background: 'transparent', whiteSpace: 'nowrap',
    border: active ? '1px solid transparent' : '1px solid var(--glass-border)',
    boxShadow: active ? 'inset 0 0 0 2px var(--text-primary)' : 'none',
    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
});

export const chipRow: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 };
