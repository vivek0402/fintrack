import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { DateChoice } from './DateChoice';

// 10 Dec 2026, midday IST.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-10T06:30:00Z')); });
afterEach(() => { vi.useRealTimers(); });

const setup = (value = '2026-12-10', extra: Partial<React.ComponentProps<typeof DateChoice>> = {}) => {
    const onChange = vi.fn();
    render(<DateChoice label="Purchase date" value={value} onChange={onChange} {...extra} />);
    return onChange;
};

describe('DateChoice', () => {
    it('marks today on when the value is today', () => {
        setup('2026-12-10');
        expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('picks yesterday in one tap', () => {
        const onChange = setup('2026-12-10');
        fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }));
        expect(onChange).toHaveBeenCalledWith('2026-12-09');
    });

    it('shows another day as its own chosen chip', () => {
        setup('2026-11-03');
        expect(screen.getByRole('button', { name: '3 Nov 2026' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('opens a calendar from "Pick a date" and picks a day', async () => {
        const onChange = setup('2026-12-10');
        fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }));
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByText('December 2026')).toBeTruthy();
        fireEvent.click(within(dialog).getByRole('button', { name: '4 December 2026' }));
        expect(onChange).toHaveBeenCalledWith('2026-12-04');
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('does not let a day after max be picked', () => {
        const onChange = setup('2026-12-10', { max: '2026-12-10' });
        fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }));
        const dialog = screen.getByRole('dialog');
        const future = within(dialog).getByRole('button', { name: '11 December 2026' });
        expect(future).toBeDisabled();
        fireEvent.click(future);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('moves between months', () => {
        setup('2026-12-10');
        fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }));
        const dialog = screen.getByRole('dialog');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Previous month' }));
        expect(within(dialog).getByText('November 2026')).toBeTruthy();
    });
});
