'use client';

import { useState } from 'react';
import { type } from '@/lib/typography';
import { chipStyle, chipRow } from '@/lib/chipStyle';
import { dateChoice, yesterdayOf } from '@/lib/addTx';
import { Modal } from '@/components/ui/Modal';
import { TextAction } from '@/components/ui/CardParts';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;
const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

// A 6-week grid starting on Sunday; days outside the month have their real date.
function monthCells(year: number, month: number): { date: string; day: number; inMonth: boolean }[] {
    const lead = new Date(year, month, 1).getDay();
    return Array.from({ length: 42 }, (_, i) => {
        const d = new Date(year, month, 1 - lead + i);
        return { date: iso(d.getFullYear(), d.getMonth(), d.getDate()), day: d.getDate(), inMonth: d.getMonth() === month };
    });
}

const navBtn: React.CSSProperties = { ...type.body, background: 'var(--glass-fill-1)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-md)', color: 'var(--text-secondary)', cursor: 'pointer', width: 34, height: 34, lineHeight: 1 };

/**
 * A date as the Add transaction dialog asks for it: Today and Yesterday in one
 * tap, any other day as its own chosen chip, and "Pick a date" for a calendar.
 * `max` (YYYY-MM-DD) greys out and blocks later days.
 */
export function DateChoice({ label, value, onChange, max, id = 'date-choice' }: {
    label: string;
    value: string;
    onChange: (date: string) => void;
    max?: string;
    id?: string;
}) {
    const today = todayIST();
    const yesterday = yesterdayOf(today);
    const chosen = dateChoice(value, today);
    const selected = value ? new Date(value + 'T00:00:00') : null;
    const otherLabel = selected ? `${selected.getDate()} ${SHORT_MONTHS[selected.getMonth()]} ${selected.getFullYear()}` : '';

    const [open, setOpen] = useState(false);
    const start = selected ?? new Date(today + 'T00:00:00');
    const [month, setMonth] = useState(start.getMonth());
    const [year, setYear] = useState(start.getFullYear());

    const openCalendar = () => {
        const d = value ? new Date(value + 'T00:00:00') : new Date(today + 'T00:00:00');
        setMonth(d.getMonth()); setYear(d.getFullYear());
        setOpen(true);
    };
    const pick = (date: string) => { onChange(date); setOpen(false); };
    const shift = (by: number) => {
        const d = new Date(year, month + by, 1);
        setMonth(d.getMonth()); setYear(d.getFullYear());
    };

    return (
        <div>
            <span id={`${id}-label`} style={{ ...type.label, display: 'block', marginBottom: 6 }}>{label}</span>
            <div role="group" aria-labelledby={`${id}-label`} style={chipRow}>
                <button type="button" aria-pressed={chosen === 'today'} onClick={() => pick(today)} style={chipStyle(chosen === 'today')}>Today</button>
                <button type="button" aria-pressed={chosen === 'yesterday'} onClick={() => pick(yesterday)} style={chipStyle(chosen === 'yesterday')}>Yesterday</button>
                {chosen === 'other' && selected && (
                    <button type="button" aria-pressed onClick={openCalendar} style={chipStyle(true)}>{otherLabel}</button>
                )}
                <TextAction onClick={openCalendar}>Pick a date</TextAction>
            </div>

            <Modal isOpen={open} onClose={() => setOpen(false)} title="Date" maxWidth="360px" opaque forceDialog zIndexBase={10010}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                    <button type="button" aria-label="Previous month" onClick={() => shift(-1)} style={navBtn}>‹</button>
                    <span style={type.bodyStrong}>{MONTHS[month]} {year}</span>
                    <button type="button" aria-label="Next month" onClick={() => shift(1)} style={navBtn}>›</button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', marginBottom: 4 }}>
                    {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map(d => (
                        <div key={d} style={{ ...type.meta, textAlign: 'center', padding: '4px 0' }}>{d}</div>
                    ))}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 2 }}>
                    {monthCells(year, month).map(cell => {
                        const isSelected = cell.date === value;
                        const blocked = !!max && cell.date > max;
                        const [cy, cm, cd] = cell.date.split('-').map(Number);
                        return (
                            <button key={cell.date} type="button" disabled={blocked}
                                aria-label={`${cd} ${MONTHS[cm - 1]} ${cy}`} aria-pressed={isSelected}
                                onClick={() => pick(cell.date)}
                                style={{
                                    ...type.num, width: 38, height: 38, borderRadius: '50%', margin: '0 auto', padding: 0,
                                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                                    border: 'none', cursor: blocked ? 'default' : 'pointer',
                                    background: isSelected ? 'var(--accent)' : 'transparent',
                                    color: isSelected ? '#fff' : 'var(--text-secondary)',
                                    opacity: blocked ? 0.3 : cell.inMonth || isSelected ? 1 : 0.4,
                                    outline: !isSelected && cell.date === today ? '2px solid var(--accent)' : 'none', outlineOffset: -2,
                                }}>{cell.day}</button>
                        );
                    })}
                </div>
            </Modal>
        </div>
    );
}
