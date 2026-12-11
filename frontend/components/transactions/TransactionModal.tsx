'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import { ChevronDown, Check, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { transactionsAPI, categoriesAPI, creditCardsAPI, marketDataAPI } from '@/lib/api';
import {
    useAccounts, useCreditCards, useGoals, usePaymentMethodUsage,
    upsertTransactionInCache, invalidateAfterTransactionWrite,
} from '@/hooks/queries';
import { addToQueue } from '@/lib/txQueue';
import { batchTransactionWrites } from '@/lib/queryClient';
import { Button } from '@/components/ui/Button';
import { TextAction } from '@/components/ui/CardParts';
import { type } from '@/lib/typography';
import { Modal } from '@/components/ui/Modal';
import { CategoryPickerDialog, CategoryIcon, findCategory } from '@/components/categories/CategoryPickerDialog';
import { EntryFeedback, EntrySignal } from '@/components/transactions/EntryFeedback';
import { useCategories } from '@/hooks/useCategories';
import { toast } from '@/store/toastStore';
import { useAuthStore } from '@/store/authStore';
import { INVESTMENT_TYPES, GROUP_LABELS, MfSearchResult } from '@/types/investments';
import { randomCategoryColor } from '@/lib/categoryColors';
import { usesBankAccount, suggestAccount, rememberAccount } from '@/lib/accountMemory';
import { haptics } from '@/lib/haptics';
import { chipStyle as chipS, chipRow } from '@/lib/chipStyle';
import { formatCurrency, fmtUnit, unitWord } from '@/lib/utils';
import { ctaLabel as buildCtaLabel, canSubmit as canSubmitTx, topChoices, dateChoice, yesterdayOf, trimAmount } from '@/lib/addTx';
import type { Transaction } from '@/types/finance';

const NO_ITEMS: never[] = [];
const NO_USAGE: Record<string, number> = {};

// ─── Calendar grid helper ────────────────────────────────────────────────────

function buildCalDays(month: number, year: number) {
    const first = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const daysInPrev  = new Date(year, month, 0).getDate();
    const cells: { day: number; month: 'prev' | 'cur' | 'next' }[] = [];
    for (let i = first - 1; i >= 0; i--)  cells.push({ day: daysInPrev - i, month: 'prev' });
    for (let d = 1; d <= daysInMonth; d++) cells.push({ day: d, month: 'cur' });
    const remaining = 42 - cells.length;
    for (let d = 1; d <= remaining; d++)   cells.push({ day: d, month: 'next' });
    return cells;
}

const PAYMENT_METHOD_ICONS: Record<string, string> = {
    'Cash': '💵', 'UPI': '📱', 'Credit Card': '💳', 'Debit Card': '🏧', 'Net Banking': '🏦', 'Wallet': '👛',
};

type MlSuggest = {
    ready: boolean;
    category: { id: string; prob: number }[];
    payment_method: { method: string; prob: number }[];
};
const EMPTY_SUGGEST: MlSuggest = { ready: false, category: [], payment_method: [] };
const CATEGORY_CHIP_MIN_PROB = 0.25;
const PAYMENT_AUTO_MIN_PROB = 0.6;

// Identity key for an entry-context request -- shared by the debounce effect
// (to tag its own in-flight request) and the render-body ref-sync (to know
// what "current" means when that request's response comes back), so the two
// can never drift out of sync the way two hand-written JSON.stringify calls
// could.
function computeContextKey(form: {
    type: 'income' | 'expense' | 'transfer';
    amount: string;
    description: string;
    date: string;
    category_id: string;
    payment_method: string;
    credit_card_id: number | null;
    account_id: number | null;
    goal_id: string | null;
}) {
    return JSON.stringify([
        form.type, parseFloat(form.amount), form.description.trim(), form.date, form.category_id,
        form.payment_method, form.credit_card_id, form.account_id, form.goal_id,
    ]);
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
    isOpen: boolean;
    onClose: () => void;
    /** Optional: the modal updates the shared query cache itself. */
    onSuccess?: () => void;
    onOfflineSave?: (tx: any) => void;
    transaction?: Transaction | null;
    prefill?: any;
    defaultDate?: string;
    // The Android widget add sheet (app/widget-add): no dimming layer (its
    // window dims the home screen), and a small loading state in the sheet
    // until categories and accounts are in, instead of an empty form.
    scrim?: boolean;
    holdUntilReady?: boolean;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function TransactionModal({ isOpen, onClose, onSuccess, onOfflineSave, transaction, prefill, defaultDate, scrim = true, holdUntilReady = false }: Props) {
    const isEditing = !!transaction;
    // The row paid for (or received) a holding's units: the server refuses a
    // new type or category for it.
    const isLinked = !!transaction?.investment_transaction_id;
    const { user } = useAuthStore();
    const [form, setForm] = useState({
        type: 'expense' as 'income' | 'expense' | 'transfer',
        amount: '', description: '', notes: '',
        date: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        category_id: '', tags: [] as string[],
        payment_method: 'UPI',
        account_id: null as number | null,
        to_account_id: null as number | null,
        credit_card_id: null as number | null,
        goal_id: null as string | null,
        investment: {
            type: 'mutual_fund' as string,
            name: '', ticker_or_folio: '', units: '', price_per_unit: '',
            scheme_code: '', account_label: '',
        },
        emi: {
            enabled: false,
            tenure_months: '',
            interest_rate_pct: '0',
            is_no_cost: true,
            processing_fee: '',
            markup_suspected: false,
        },
    });
    const [tagInput, setTagInput] = useState('');
    const { categories, loading: categoriesLoading, refresh: refreshCategories, addLocal: addLocalCategory } = useCategories();
    // Picker data comes from the shared query cache: the first open fetches
    // it, later opens show it instantly (refreshing in the background if stale).
    const queryClient = useQueryClient();
    const accountsQuery = useAccounts({ enabled: isOpen });
    const accounts = accountsQuery.data ?? NO_ITEMS;
    const accountsLoaded = !accountsQuery.isPending;
    const cards = useCreditCards({ enabled: isOpen }).data ?? NO_ITEMS;
    const goals = useGoals({ enabled: isOpen }).data ?? NO_ITEMS;
    const paymentUsage: Record<string, number> = usePaymentMethodUsage({ enabled: isOpen }).data ?? NO_USAGE;
    const [loading, setLoading]       = useState(false);
    const [error, setError]           = useState('');
    const [holdingError, setHoldingError] = useState('');

    const [mfResults, setMfResults]       = useState<MfSearchResult[]>([]);
    const [mfDropdownOpen, setMfDropdownOpen] = useState(false);
    const [mfLoading, setMfLoading]       = useState(false);
    const mfSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const [pendingNewCategory, setPendingNewCategory]         = useState('');
    const [showNewCategoryPrompt, setShowNewCategoryPrompt]   = useState(false);
    const [approvingCat, setApprovingCat]                     = useState(false);

    const [calOpen, setCalOpen]   = useState(false);
    const [calMonth, setCalMonth] = useState(new Date().getMonth());
    const [calYear, setCalYear]   = useState(new Date().getFullYear());

    const [paymentSheetOpen, setPaymentSheetOpen] = useState(false);
    const [cardSheetOpen, setCardSheetOpen] = useState(false);
    const [accountSheetOpen, setAccountSheetOpen] = useState(false);
    // Why the bank account was picked ("last used for Swiggy"); null once the
    // user picks one themselves, or when editing.
    const [accountWhy, setAccountWhy] = useState<string | null>(null);
    // Once the user picks an account, stop re-suggesting for this entry.
    const accountTouched = useRef(false);
    const [goalSheetOpen, setGoalSheetOpen] = useState(false);
    const [catPickerOpen, setCatPickerOpen] = useState(false);
    const [amountFocused, setAmountFocused] = useState(false);
    // Set by "Add and enter another": the next save keeps the dialog open.
    const addAnotherRef = useRef(false);

    // Four fields by default (amount, description, category, date) --
    // payment method, card, investment details, goal, tags and notes
    // collapse behind "More details" instead of always showing 8-14 groups.
    const [showMore, setShowMore] = useState(false);

    const [mlSuggest, setMlSuggest] = useState<MlSuggest>(EMPTY_SUGGEST);
    // Once the user picks a payment method themselves, the model stops
    // overriding it for the rest of this entry.
    const paymentTouched = useRef(false);
    const [paymentAutoSet, setPaymentAutoSet] = useState(false);
    // Kept in sync every render so an in-flight suggest() response can check
    // whether it's still current -- reading form.description here would just
    // be the same stale closure the response callback already has.
    const latestDescriptionRef = useRef(form.description);
    latestDescriptionRef.current = form.description;

    const [entrySignals, setEntrySignals] = useState<EntrySignal[]>([]);

    // Populate form
     
    const blankInvestment = { type: 'mutual_fund', name: '', ticker_or_folio: '', units: '', price_per_unit: '', scheme_code: '', account_label: '' };
    const blankEmi = { enabled: false, tenure_months: '', interest_rate_pct: '0', is_no_cost: true, processing_fee: '', markup_suspected: false };

    useEffect(() => {
        if (transaction) {
            const rawDate = (transaction.date || '').split('T')[0];
            setForm({ type: transaction.type, amount: trimAmount(transaction.amount), description: transaction.description, notes: transaction.notes || '', date: rawDate || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), category_id: transaction.category_id || '', tags: Array.isArray(transaction.tags) ? transaction.tags : [], payment_method: transaction.payment_method || 'Cash', account_id: transaction.account_id ?? null, to_account_id: null, credit_card_id: transaction.credit_card_id ?? null, goal_id: transaction.goal_id ?? null, investment: blankInvestment, emi: blankEmi });
        } else if (prefill) {
            setForm({ type: prefill.type === 'income' ? 'income' : 'expense', amount: prefill.amount ? String(prefill.amount) : '', description: prefill.description || '', notes: prefill.notes || '', date: prefill.date || defaultDate || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), category_id: '', tags: [], payment_method: 'UPI', account_id: null, to_account_id: null, credit_card_id: null, goal_id: null, investment: blankInvestment, emi: blankEmi });
            setTagInput('');
        } else {
            setForm({ type: 'expense', amount: '', description: '', notes: '', date: defaultDate || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), category_id: '', tags: [], payment_method: 'UPI', account_id: null, to_account_id: null, credit_card_id: null, goal_id: null, investment: blankInvestment, emi: blankEmi });
            setTagInput('');
        }
        setError('');
        setShowNewCategoryPrompt(false);
        setPendingNewCategory('');
        setMfResults([]);
        setMfDropdownOpen(false);
        setMlSuggest(EMPTY_SUGGEST);
        paymentTouched.current = false;
        // Editing keeps the transaction's own account; a new entry gets suggestions.
        accountTouched.current = !!transaction;
        setAccountWhy(null);
        setPaymentAutoSet(false);
        setEntrySignals([]);
        // Editing an existing transaction defaults open -- its payment method,
        // tags or notes may already be filled in, and collapsing them behind a
        // toggle the instant you open to edit would read as data going missing.
        setShowMore(!!transaction);
        addAnotherRef.current = false;
    }, [transaction, isOpen, defaultDate, prefill]);

    // Bank account: suggested from what this person used before for this
    // description, then this payment method, then the default -- re-suggested
    // as the description and method change, until they pick one themselves.
    // Transfers keep the plain default for "From". See lib/accountMemory.ts.
    useEffect(() => {
        if (!isOpen || accounts.length === 0 || isEditing || accountTouched.current) return;
        if (form.type === 'transfer') {
            const def = accounts.find(a => a.is_default)?.id ?? accounts[0]?.id ?? null;
            setForm(prev => prev.account_id === null ? { ...prev, account_id: def } : prev);
            return;
        }
        const sug = suggestAccount(user?.id, { description: form.description, type: form.type, paymentMethod: form.payment_method }, accounts);
        if (!sug) return;
        setAccountWhy(sug.why);
        setForm(prev => prev.account_id === sug.id ? prev : { ...prev, account_id: sug.id });
    }, [accounts, isOpen, isEditing, form.type, form.description, form.payment_method, user?.id]);

    // Credit card selection: auto-pick when there's only one card, clear whenever
    // payment method moves away from 'Credit Card' so a stale card id never gets
    // submitted alongside a different payment method.
    useEffect(() => {
        if (!isOpen) return;
        if (form.payment_method !== 'Credit Card') {
            if (form.credit_card_id !== null) setForm(prev => ({ ...prev, credit_card_id: null }));
            return;
        }
        if (cards.length === 1 && form.credit_card_id === null) {
            setForm(prev => ({ ...prev, credit_card_id: cards[0].id }));
        }
    }, [form.payment_method, cards, isOpen]);

    // Units x price, and how far the typed amount is from it (the server records the cost from the amount at 50 paise or more).
    const filledHolding = [form.investment.name.trim(), form.investment.units, form.investment.price_per_unit].filter(Boolean).length;
    const halfFilled = filledHolding > 0 && filledHolding < 3;
    const holdingTotal = Number(form.investment.units) * Number(form.investment.price_per_unit);
    const amountNum = Number(form.amount);
    const holdingGap = holdingTotal > 0 && amountNum > 0 && Math.round(Math.abs(amountNum - holdingTotal) * 100) / 100 >= 0.5 ? amountNum - holdingTotal : 0;
    // EMI conversion only makes sense for a new expense charged to a specific
    // card -- if any of those conditions stop holding (payment method changed,
    // card cleared, switched to editing), drop a stale "enabled" flag so a
    // hidden section can never sneak an EMI conversion into a plain submit.
    useEffect(() => {
        if (!isOpen || !form.emi.enabled) return;
        const stillApplies = form.type === 'expense' && form.payment_method === 'Credit Card' && !!form.credit_card_id && !isEditing;
        if (!stillApplies) setForm(prev => ({ ...prev, emi: { ...prev.emi, enabled: false } }));
    }, [isOpen, form.type, form.payment_method, form.credit_card_id, form.emi.enabled, isEditing]);

    useEffect(() => {
        if (!isOpen || form.type === 'transfer') { setMlSuggest(EMPTY_SUGGEST); return; }
        const description = form.description.trim();
        if (description.length < 3) { setMlSuggest(EMPTY_SUGGEST); return; }
        const timer = setTimeout(() => {
            const requestedFor = description;
            transactionsAPI.suggest({
                description,
                amount: form.amount || undefined,
                date: form.date,
                type: form.type,
                hour: new Date().getHours(),
            })
                .then(res => {
                    // A slower earlier request can resolve after a faster later
                    // one; only apply the response if it's still what's typed.
                    if (requestedFor !== latestDescriptionRef.current.trim()) return;
                    setMlSuggest({
                        ready: !!res.data.ready,
                        category: res.data.category || [],
                        payment_method: res.data.payment_method || [],
                    });
                })
                .catch(() => setMlSuggest(EMPTY_SUGGEST));
        }, 350);
        return () => clearTimeout(timer);
    }, [isOpen, form.type, form.description, form.amount, form.date]);

    // Kept in sync every render, the same way latestDescriptionRef guards the
    // classifier's suggest() call above -- an in-flight /context response
    // needs a live snapshot to check itself against, not one captured in its
    // own closure (which can never differ from what it's compared to).
    const latestContextKeyRef = useRef('');

    useEffect(() => {
        if (!isOpen || form.type === 'transfer') { setEntrySignals([]); return; }
        const amount = parseFloat(form.amount);
        if (!Number.isFinite(amount) || amount <= 0) { setEntrySignals([]); return; }
        const contextKey = computeContextKey(form);
        const timer = setTimeout(() => {
            const requestedFor = contextKey;
            transactionsAPI.entryContext({
                type: form.type,
                amount,
                description: form.description.trim(),
                date: form.date,
                category_id: form.category_id || undefined,
                payment_method: form.type === 'expense' ? form.payment_method : undefined,
                credit_card_id: form.credit_card_id ?? undefined,
                account_id: form.account_id ?? undefined,
                goal_id: form.goal_id ?? undefined,
                exclude_id: transaction?.id,
                hour: new Date().getHours(),
            })
                .then(res => {
                    if (requestedFor !== latestContextKeyRef.current) return;
                    setEntrySignals(res.data.signals || []);
                })
                .catch(() => setEntrySignals([]));
        }, 400);
        return () => clearTimeout(timer);
    }, [isOpen, form.type, form.amount, form.description, form.date, form.category_id, form.payment_method,
        form.credit_card_id, form.account_id, form.goal_id, transaction?.id]);

    latestContextKeyRef.current = computeContextKey(form);

    useEffect(() => {
        if (!isOpen || isEditing || paymentTouched.current || form.type !== 'expense') return;
        const top = mlSuggest.ready ? mlSuggest.payment_method[0] : undefined;
        if (!top || top.prob < PAYMENT_AUTO_MIN_PROB || top.method === form.payment_method) return;
        setForm(prev => ({ ...prev, payment_method: top.method }));
        setPaymentAutoSet(true);
    }, [mlSuggest, isOpen, isEditing, form.type, form.payment_method]);

    const suggestedCats = useMemo(() => {
        if (mlSuggest.ready) {
            const fromModel = mlSuggest.category
                .filter(s => s.prob >= CATEGORY_CHIP_MIN_PROB && s.id !== form.category_id)
                .map(s => categories.find((c: any) => String(c.id) === s.id))
                .filter(Boolean)
                .slice(0, 2);
            if (fromModel.length) return fromModel;
        }
        const desc = form.description.trim().toLowerCase();
        if (desc.length < 3 || !categories.length) return [];
        const words = desc.split(/\s+/).filter((w: string) => w.length >= 3);
        const scored = categories
            .filter((c: any) => !form.category_id || String(c.id) !== form.category_id)
            .map((c: any) => {
                const cn = c.name.toLowerCase();
                let score = 0;
                if (cn === desc) score = 100;
                else if (cn.includes(desc) || desc.includes(cn)) score = 50;
                else for (const w of words) { if (cn.includes(w)) score += 10; }
                return { ...c, score };
            })
            .filter((c: any) => c.score > 0)
            .sort((a: any, b: any) => b.score - a.score || (Number(b.usage_count) || 0) - (Number(a.usage_count) || 0));
        return scored.slice(0, 2);
    }, [form.description, form.category_id, categories, mlSuggest]);

    useEffect(() => {
        if (!prefill?.category || !categories.length) return;
        const matched = findCategory(categories, prefill.category);
        if (matched) setForm(prev => ({ ...prev, category_id: String(matched.id) }));
    }, [prefill, categories]);

    const handleApproveNewCategory = async () => {
        if (!pendingNewCategory) return;
        setApprovingCat(true);
        try {
            const color = randomCategoryColor();
            const res = await categoriesAPI.create({ name: pendingNewCategory, color, icon: '📦' });
            const newCat = res.data.category;
            addLocalCategory(newCat);
            setForm(prev => ({ ...prev, category_id: String(newCat.id) }));
            setShowNewCategoryPrompt(false);
            setPendingNewCategory('');
        } catch {
            setShowNewCategoryPrompt(false);
        } finally {
            setApprovingCat(false);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const another = addAnotherRef.current && !isEditing && !isTransfer;
        addAnotherRef.current = false;
        setError(''); setHoldingError(''); setLoading(true);
        if (isTransfer) {
            if (!form.account_id || !form.to_account_id) { setError(accounts.length < 2 ? 'Moving money needs at least two bank accounts.' : 'Select both From and To accounts.'); setLoading(false); return; }
            if (form.account_id === form.to_account_id) { setError('From and To accounts must differ.'); setLoading(false); return; }
            const amount = parseFloat(form.amount);
            const transferTags = [...(form.tags.length > 0 ? form.tags : []), 'transfer'];
            const base = { amount, description: form.description, notes: form.notes || undefined, date: form.date, tags: transferTags };
            try {
                // Two writes, one screen refetch (see batchTransactionWrites).
                const [out, into] = await batchTransactionWrites(async () => [
                    await transactionsAPI.create({ ...base, type: 'expense', account_id: form.account_id }),
                    await transactionsAPI.create({ ...base, type: 'income',  account_id: form.to_account_id }),
                ] as const);
                for (const saved of [out.data?.transaction, into.data?.transaction]) {
                    if (saved) upsertTransactionInCache(queryClient, saved, categories);
                }
                invalidateAfterTransactionWrite(queryClient);
                haptics.success();
                toast.success('Transfer recorded');
                onSuccess?.(); onClose();
            } catch { haptics.error(); setError('Transfer failed. Please try again.'); }
            finally { setLoading(false); }
            return;
        }
        if (!isEditing && form.emi.enabled) {
            const tenureNum = Number(form.emi.tenure_months);
            if (!form.emi.tenure_months || !Number.isInteger(tenureNum) || tenureNum <= 0) {
                setError('Enter a valid EMI tenure in months.');
                setLoading(false);
                return;
            }
        }
        if (isInvestmentCategory && !isEditing && halfFilled) {
            setHoldingError('Fill in the name, units and price, or clear them to save without tracking it.');
            setLoading(false);
            return;
        }
        const investmentDetails = (isInvestmentCategory && !isEditing && form.investment.units && form.investment.price_per_unit && form.investment.name)
            ? {
                type: form.investment.type,
                name: form.investment.name,
                ticker_or_folio: form.investment.ticker_or_folio || undefined,
                units: parseFloat(form.investment.units),
                price_per_unit: parseFloat(form.investment.price_per_unit),
                scheme_code: form.investment.scheme_code || undefined,
                account_label: form.investment.account_label || undefined,
            }
            : undefined;
        const payload = { type: form.type as 'income' | 'expense', amount: parseFloat(form.amount), description: form.description, notes: form.notes || undefined, date: form.date, category_id: form.category_id || undefined, tags: form.tags.length > 0 ? form.tags : undefined, payment_method: form.type === 'expense' ? (form.payment_method || 'Cash') : undefined, account_id: usesBankAccount(form.type, form.payment_method) ? (form.account_id ?? null) : null, credit_card_id: (form.type === 'expense' && form.payment_method === 'Credit Card') ? form.credit_card_id : null, goal_id: form.goal_id, investment_details: investmentDetails };
        const submittingEmi = !isEditing && form.emi.enabled;
        let createdInvestment: { is_new_holding: boolean } | undefined;
        let savedTx: any;
        try {
            if (isEditing) savedTx = (await transactionsAPI.update(transaction.id, payload)).data?.transaction;
            else if (submittingEmi) {
                // 0% interest is the derivation the backend itself uses for
                // is_no_cost -- computed fresh here rather than trusted from the
                // "No-cost EMI" toggle, so the two can never disagree and trip
                // the server's 400 validation.
                const interestRate = parseFloat(form.emi.interest_rate_pct) || 0;
                const isNoCost = interestRate === 0;
                await creditCardsAPI.convertToEmi(form.credit_card_id as number, {
                    description: form.description,
                    amount: parseFloat(form.amount),
                    date: form.date,
                    category_id: form.category_id || undefined,
                    tenure_months: parseInt(form.emi.tenure_months, 10),
                    interest_rate_pct: interestRate,
                    is_no_cost: isNoCost,
                    processing_fee: form.emi.processing_fee ? parseFloat(form.emi.processing_fee) : undefined,
                    markup_suspected: isNoCost ? form.emi.markup_suspected : undefined,
                    notes: form.notes || undefined,
                });
            }
            else { const res = await transactionsAPI.create(payload); createdInvestment = res.data.investment; savedTx = res.data.transaction; }
            if (usesBankAccount(form.type, form.payment_method) && form.account_id && !submittingEmi) {
                rememberAccount(user?.id, { description: form.description, type: form.type, paymentMethod: form.payment_method, accountId: form.account_id });
            }
            // Show the saved row in every cached list right away, then refresh
            // everything the write touched (totals, budgets, goals, balances)
            // in the background -- no list reload, no skeleton.
            if (savedTx) upsertTransactionInCache(queryClient, savedTx, categories);
            invalidateAfterTransactionWrite(queryClient);
            if (user) {
                const now = new Date(); const cm = now.getMonth() + 1; const cy = now.getFullYear();
                localStorage.removeItem(`analytics-cache-${user.id}-${cm}-${cy}`);
                // A transaction can move a bank balance, this month's investment
                // ratio, and DTI (income-driven) -- none of these are month-keyed
                // like the caches above, so just one unconditional bust each.
                // (The daily brief is deliberately NOT busted here: the backend
                // only regenerates its narrative via the intraday cron or a manual
                // refresh, never on-demand -- clearing the client cache would just
                // force an extra round trip that returns the same, still-stale
                // server row, with no actual freshness gain.)
                localStorage.removeItem(`accounts-cache-${user.id}`);
                localStorage.removeItem(`investment-ratio-cache-${user.id}`);
                localStorage.removeItem(`dti-cache-${user.id}`);
                if (form.date) {
                    const [txYear, txMonth] = form.date.split('-');
                    const tm = parseInt(txMonth); const ty = parseInt(txYear);
                    if (tm !== cm || ty !== cy) {
                        localStorage.removeItem(`analytics-cache-${user.id}-${tm}-${ty}`);
                    }
                }
            }
            // Invalidate forecast cache since spending data changed
            try {
                const now = new Date();
                const fKey = `forecast-cache-${user?.id}-${now.getFullYear()}-${now.getMonth() + 1}`;
                localStorage.removeItem(fKey);
            } catch { /* silent */ }
            haptics.success();
            if (submittingEmi) toast.success('EMI purchase recorded');
            else if (createdInvestment) toast.success(createdInvestment.is_new_holding ? 'Transaction added, new holding tracked' : 'Transaction added, holding updated');
            else toast.success(isEditing ? 'Transaction updated' : 'Transaction added');
            onSuccess?.();
            if (another) startAnother(); else onClose();
        } catch (err: any) {
            const isNetworkErr = !err.response;
            // An EMI conversion isn't a plain transaction create -- there's no
            // sensible way to replay it from the offline queue, so it always
            // surfaces as an error rather than silently queuing a payload the
            // sync path doesn't know how to submit.
            if (isNetworkErr && !isEditing && !submittingEmi) {
                try {
                    const tempId = await addToQueue('create', payload as Record<string, any>);
                    toast.info('Saved offline, will sync when reconnected');
                    onOfflineSave?.({ ...(payload as Record<string, any>), id: tempId, _pending: true });
                    if (another) startAnother(); else onClose();
                } catch {
                    haptics.error();
                    setError('Something went wrong. Please try again.');
                }
            } else {
                haptics.error();
                setError(err.response?.data?.error || 'Something went wrong.');
            }
        } finally { setLoading(false); }
    };

    // "Add and enter another": clear what changes from one purchase to the next
    // and keep what usually repeats (date, method, account, type, category).
    const startAnother = () => {
        setForm(prev => ({ ...prev, amount: '', description: '', notes: '', tags: [], goal_id: null, investment: blankInvestment, emi: blankEmi }));
        setTagInput('');
        setEntrySignals([]);
        setMlSuggest(EMPTY_SUGGEST);
        setPaymentAutoSet(false);
        accountTouched.current = true;
        paymentTouched.current = true;
        setTimeout(() => document.getElementById('tx-amount')?.focus(), 0);
    };

    const requestAddAnother = () => {
        addAnotherRef.current = true;
        (document.getElementById('transaction-form') as HTMLFormElement | null)?.requestSubmit();
    };

    const addTag = () => {
        const tag = tagInput.trim().replace('#', '');
        if (tag && !form.tags.includes(tag)) setForm({ ...form, tags: [...form.tags, tag] });
        setTagInput('');
    };

    const handleMfNameChange = (value: string) => {
        setForm(prev => ({ ...prev, investment: { ...prev.investment, name: value, scheme_code: '' } }));
        if (mfSearchTimer.current) clearTimeout(mfSearchTimer.current);
        if (value.trim().length < 2) { setMfResults([]); setMfDropdownOpen(false); return; }
        mfSearchTimer.current = setTimeout(async () => {
            setMfLoading(true);
            try {
                const res = await marketDataAPI.searchMutualFunds(value.trim());
                setMfResults(res.data.results || []);
                setMfDropdownOpen(true);
            } catch {
                setMfResults([]);
                setMfDropdownOpen(false);
                toast.error('Fund search failed, try again');
            } finally { setMfLoading(false); }
        }, 300);
    };

    const handleMfSelect = async (result: MfSearchResult) => {
        setForm(prev => ({ ...prev, investment: { ...prev.investment, name: result.schemeName, scheme_code: result.schemeCode } }));
        setMfDropdownOpen(false);
        try {
            const res = await marketDataAPI.getLatestNav(result.schemeCode);
            const nav = res.data.nav?.nav;
            if (nav) setForm(prev => ({ ...prev, investment: { ...prev.investment, price_per_unit: String(nav) } }));
        } catch { /* soft-fail: price stays manual */ }
    };

    const isIncome = form.type === 'income';
    const isTransfer = form.type === 'transfer';
    // Ordering, grouping and search all live in CategoryPickerDialog now.
    const safeCats = categories || [];
    const selectedCat = safeCats.find(c => String(c.id) === form.category_id);
    // Expense only: holding details describe a purchase, not money coming back.
    const isInvestmentCategory = form.type === 'expense' && !!selectedCat?.is_investment_category;
    // EMI conversion only makes sense for a new expense being charged to a
    // specific card -- not for editing an existing transaction, matching how
    // the investment section above also excludes isEditing.
    const showEmiSection = form.type === 'expense' && form.payment_method === 'Credit Card' && !!form.credit_card_id && !isEditing;

    const MONTHS       = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const SHORT_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const selectedDate = form.date ? new Date(form.date + 'T00:00:00') : null;
    const todayStr     = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const handleDayClick = (day: number, monthType: 'prev' | 'cur' | 'next') => {
        let m = calMonth, y = calYear;
        if (monthType === 'prev') { m--; if (m < 0)  { m = 11; y--; } }
        if (monthType === 'next') { m++; if (m > 11) { m = 0;  y++; } }
        const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        setForm((prev: any) => ({ ...prev, date: dateStr }));
        setCalMonth(m); setCalYear(y); setCalOpen(false);
    };

    // Most entries are today or yesterday, so these skip the grid entirely.
    const quickDates = useMemo(() => {
        const mk = (offset: number, label: string) => {
            const d = new Date();
            d.setDate(d.getDate() - offset);
            return { label, value: d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) };
        };
        return [mk(0, 'Today'), mk(1, 'Yesterday'), mk(2, '2 days ago')];
    }, []);

    const dateLabel = (() => {
        if (!selectedDate) return 'Select a date';
        const quick = quickDates.find(q => q.value === form.date);
        if (quick) return quick.label;
        return `${selectedDate.getDate()} ${SHORT_MONTHS[selectedDate.getMonth()]} ${selectedDate.getFullYear()}`;
    })();

    const dateChosen = dateChoice(form.date, todayStr);
    const yesterdayStr = yesterdayOf(todayStr);

    const pickDate = (value: string) => {
        setForm((prev: any) => ({ ...prev, date: value }));
        const d = new Date(value + 'T00:00:00');
        setCalMonth(d.getMonth()); setCalYear(d.getFullYear());
        setCalOpen(false);
    };

    const labelStyle: React.CSSProperties = { ...type.label, display: 'block', marginBottom: 6 };
    // Glass field: the shared glass wash and border, body type. Every select,
    // input and trigger in the dialog builds on this one.
    const inputBase: React.CSSProperties = { background: 'var(--glass-fill-1)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-md)', ...type.body, color: 'var(--text-primary)', outline: 'none' };
    // Single-line field: 40 high, 12 of side padding.
    const field: React.CSSProperties = { ...inputBase, height: 40, padding: '0 12px', width: '100%', boxSizing: 'border-box' };
    // A field that opens a sheet instead of taking text.
    const triggerField: React.CSSProperties = { ...field, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, cursor: 'pointer', userSelect: 'none' };
    // A hairline-topped group of fields.
    const groupStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 'var(--space-4)', borderTop: '1px solid var(--glass-border)' };
    // A row in one of the pick-one sheets.
    const sheetRow = (active: boolean): React.CSSProperties => ({
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, width: '100%',
        padding: '12px 14px', borderRadius: 'var(--radius-md)', border: 'none', cursor: 'pointer', textAlign: 'left',
        ...(active ? type.bodyStrong : type.body),
        background: active ? 'var(--glass-fill-3)' : 'transparent', color: 'var(--text-primary)',
    });
    const emiLabel: React.CSSProperties = { ...type.body, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' };
    const hiddenLabel: React.CSSProperties = { position: 'absolute', width: 1, height: 1, margin: -1, padding: 0, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 };

    // Rendered alongside the main sheet rather than inside the form, so it
    // portals to the body and can never be clipped by the form's own scroll.
    const dateSheet = (
        <Modal isOpen={calOpen} onClose={() => setCalOpen(false)} title="Date" maxWidth="360px" opaque forceDialog zIndexBase={10010}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
                <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
                    {quickDates.map(q => {
                        const active = form.date === q.value;
                        return (
                            <button key={q.value} type="button" onClick={() => pickDate(q.value)}
                                style={{ height: 32, padding: '0 14px', borderRadius: 'var(--radius-full)', cursor: 'pointer', border: '1px solid var(--glass-border)', ...type.label, background: active ? 'var(--glass-fill-3)' : 'transparent', color: 'var(--text-primary)' }}>
                                {q.label}
                            </button>
                        );
                    })}
                </div>

                <div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
                        <button type="button" aria-label="Previous month" onClick={() => { let m = calMonth - 1, y = calYear; if (m < 0) { m = 11; y--; } setCalMonth(m); setCalYear(y); }}
                            style={{ ...type.body, background: 'var(--glass-fill-1)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-md)', color: 'var(--text-secondary)', cursor: 'pointer', width: 34, height: 34, lineHeight: 1 }}>‹</button>
                        <span style={{ ...type.bodyStrong }}>{MONTHS[calMonth]} {calYear}</span>
                        <button type="button" aria-label="Next month" onClick={() => { let m = calMonth + 1, y = calYear; if (m > 11) { m = 0; y++; } setCalMonth(m); setCalYear(y); }}
                            style={{ ...type.body, background: 'var(--glass-fill-1)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-md)', color: 'var(--text-secondary)', cursor: 'pointer', width: 34, height: 34, lineHeight: 1 }}>›</button>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', marginBottom: '4px' }}>
                        {['Su','Mo','Tu','We','Th','Fr','Sa'].map(d => (<div key={d} style={{ ...type.meta, textAlign: 'center', padding: '4px 0' }}>{d}</div>))}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: '2px' }}>
                        {buildCalDays(calMonth, calYear).map((cell, i) => {
                            const cy = cell.month === 'prev' ? (calMonth === 0 ? calYear - 1 : calYear) : cell.month === 'next' ? (calMonth === 11 ? calYear + 1 : calYear) : calYear;
                            const cm = cell.month === 'prev' ? (calMonth === 0 ? 12 : calMonth) : cell.month === 'next' ? (calMonth === 11 ? 1 : calMonth + 2) : calMonth + 1;
                            const dateStr  = `${cy}-${String(cm).padStart(2,'0')}-${String(cell.day).padStart(2,'0')}`;
                            const isSelected = form.date === dateStr;
                            const isToday    = todayStr === dateStr;
                            const isOtherMonth = cell.month !== 'cur';
                            return (
                                <div key={i} onClick={() => handleDayClick(cell.day, cell.month)}
                                    style={{ ...type.num, width: '38px', height: '38px', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', margin: '0 auto', backgroundColor: isSelected ? 'var(--accent)' : 'transparent', color: isSelected ? '#fff' : 'var(--text-secondary)', opacity: isOtherMonth && !isSelected ? 0.4 : 1, outline: (!isSelected && isToday) ? '2px solid var(--accent)' : 'none', outlineOffset: '-2px', transition: 'background-color 0.1s' }}
                                    onMouseEnter={e => { if (!isSelected) (e.currentTarget as HTMLDivElement).style.backgroundColor = 'var(--glass-fill-2)'; }}
                                    onMouseLeave={e => { if (!isSelected) (e.currentTarget as HTMLDivElement).style.backgroundColor = 'transparent'; }}
                                >{cell.day}</div>
                            );
                        })}
                    </div>
                </div>
            </div>
        </Modal>
    );

    // A plain native <select> here hands the whole picker over to the OS --
    // on Android/Chrome that's an unstyled grey radio list dropped wherever
    // the trigger sits, nothing like the rest of the form. A small themed
    // list keeps it consistent with Category's own picker.
    const sortedPaymentMethods = useMemo(() => {
        return ['Cash', 'UPI', 'Credit Card', 'Debit Card', 'Net Banking', 'Wallet']
            .slice()
            .sort((a, b) => (paymentUsage[b] || 0) - (paymentUsage[a] || 0));
    }, [paymentUsage]);

    const paymentSheet = (
        <Modal isOpen={paymentSheetOpen} onClose={() => setPaymentSheetOpen(false)} title="Payment method" maxWidth="360px" opaque forceDialog zIndexBase={10010}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {sortedPaymentMethods.map(m => {
                    const active = form.payment_method === m;
                    const count = paymentUsage[m] || 0;
                    return (
                        <button key={m} type="button" onClick={() => { paymentTouched.current = true; setPaymentAutoSet(false); setForm({ ...form, payment_method: m }); setPaymentSheetOpen(false); }}
                            style={{ ...sheetRow(active), justifyContent: 'flex-start', gap: 9 }}>
                            <span style={{ flexShrink: 0 }}>{PAYMENT_METHOD_ICONS[m]}</span>
                            <span style={{ flex: 1, minWidth: 0 }}>{m}</span>
                            {count > 0 && <span style={type.numSmall}>{count}×</span>}
                            {active && <Check size={16} style={{ flexShrink: 0 }} />}
                        </button>
                    );
                })}
            </div>
        </Modal>
    );

    const cardSheet = (
        <Modal isOpen={cardSheetOpen} onClose={() => setCardSheetOpen(false)} title="Which card?" maxWidth="360px" opaque forceDialog zIndexBase={10010}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {cards.map(c => {
                    const active = form.credit_card_id === c.id;
                    const label = `${c.bank_name} ${c.card_name}${c.last_four ? ` ••${c.last_four}` : ''}`;
                    return (
                        <button key={c.id} type="button" onClick={() => { setForm({ ...form, credit_card_id: c.id }); setCardSheetOpen(false); }}
                            style={sheetRow(active)}>
                            {label}
                            {active && <Check size={16} />}
                        </button>
                    );
                })}
            </div>
        </Modal>
    );

    const accountSheet = (
        <Modal isOpen={accountSheetOpen} onClose={() => setAccountSheetOpen(false)} title={form.type === 'income' ? 'Received in' : 'Paid from'} maxWidth="360px" opaque forceDialog zIndexBase={10010}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {accounts.map(a => {
                    const active = form.account_id === a.id;
                    return (
                        <button key={a.id} type="button" data-testid={`account-option-${a.id}`}
                            onClick={() => { accountTouched.current = true; setAccountWhy(null); setForm(prev => ({ ...prev, account_id: a.id })); setAccountSheetOpen(false); }}
                            style={sheetRow(active)}>
                            <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                                <span>{a.name}</span>
                                {a.is_default && <span style={type.meta}>Default</span>}
                            </span>
                            <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                                {a.current_balance != null && (
                                    <span style={type.numSmall}>
                                        ₹{Math.round(Number(a.current_balance)).toLocaleString('en-IN')}
                                    </span>
                                )}
                                {active && <Check size={16} />}
                            </span>
                        </button>
                    );
                })}
            </div>
        </Modal>
    );

    const goalSheet = (
        <Modal isOpen={goalSheetOpen} onClose={() => setGoalSheetOpen(false)} title="Add to a goal" maxWidth="360px" opaque forceDialog zIndexBase={10010}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                <button type="button" onClick={() => { setForm({ ...form, goal_id: null }); setGoalSheetOpen(false); }}
                    style={sheetRow(!form.goal_id)}>
                    None
                    {!form.goal_id && <Check size={16} />}
                </button>
                {goals.map(g => {
                    const active = form.goal_id === String(g.id);
                    return (
                        <button key={g.id} type="button" onClick={() => { setForm({ ...form, goal_id: String(g.id) }); setGoalSheetOpen(false); }}
                            style={sheetRow(active)}>
                            {g.name}
                            {active && <Check size={16} />}
                        </button>
                    );
                })}
            </div>
        </Modal>
    );

    // Shared between the Category+Date row (expense/income) and the transfer's
    // Description+Date row -- the two are mutually exclusive per render.
    const dateTrigger = (
        <div style={{ width: '100%' }}>
            <div onClick={() => setCalOpen(true)} role="button" tabIndex={0}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCalOpen(true); } }}
                style={{ ...triggerField, color: selectedDate ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                <span>{dateLabel}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" style={{ stroke: 'var(--text-secondary)', flexShrink: 0 }} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" />
                </svg>
            </div>
        </div>
    );

    // Whole rupees read cleanly ("₹450"); keep the paise when there are some.
    const currency = user?.currency || 'INR';
    const formatAmount = (n: number) => {
        const whole = Math.trunc(n);
        const frac = Math.round((n - whole) * 100);
        return frac === 0 ? formatCurrency(whole, currency) : `${formatCurrency(whole, currency)}.${String(frac).padStart(2, '0')}`;
    };
    const ctaLabel = buildCtaLabel({ editing: isEditing, type: form.type, amount: form.amount, format: formatAmount });
    const submitReady = canSubmitTx({ amount: form.amount, description: form.description, editing: isEditing });

    const modalTitle = isEditing
        ? `Edit ${form.type}`
        : isTransfer ? 'Move money between accounts' : isIncome ? 'Add income' : 'Add expense';

    // The person's most-used categories, in the picker's own "Frequent" order
    // (usage_count, then the API's order); the chosen one rides along as an extra.
    const categoryChoices = topChoices(
        safeCats.map(c => ({ key: String(c.id), cat: c })),
        Object.fromEntries(safeCats.map(c => [String(c.id), Number(c.usage_count) || 0])),
        4,
        form.category_id,
    );
    // A linked row shows only the category it has.
    const shownCategoryChoices = isLinked ? categoryChoices.filter(c => c.key === form.category_id) : categoryChoices;
    const shownCategoryIds = new Set(categoryChoices.map(c => c.key));
    const extraSuggestedCats = suggestedCats.filter((c: any) => !shownCategoryIds.has(String(c.id)));
    const paymentChoices = topChoices(sortedPaymentMethods.map(m => ({ key: m })), paymentUsage, 3, form.payment_method);

    const waitingForData = holdUntilReady && (categoriesLoading || !accountsLoaded);

    // The bank-account line: one line, only when there's a choice to make.
    const accountLine = (!isTransfer && usesBankAccount(form.type, form.payment_method) && accounts.length > 1) ? (() => {
        const acct = accounts.find(a => a.id === form.account_id);
        return (
            <div data-testid="account-line" style={{ ...type.meta, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {isIncome ? 'into' : 'from'} <span style={type.bodyStrong}>{acct?.name ?? 'Choose an account'}</span>
                {accountWhy && acct && <span>· {accountWhy}</span>}
                <span aria-hidden>·</span>
                <TextAction onClick={() => setAccountSheetOpen(true)} aria-label={isIncome ? 'Change the account it went into' : 'Change the account it was paid from'}>
                    change
                </TextAction>
            </div>
        );
    })() : null;

    // A balance "as of" a date already includes everything before it, so such an
    // entry leaves the bank figure alone. Say so rather than let it look broken.
    const bankAccount = accounts.find(a => a.id === form.account_id);
    const balanceDate = String(bankAccount?.balance_as_of ?? '').split('T')[0];
    const balanceDateNote = (!isTransfer && usesBankAccount(form.type, form.payment_method) && balanceDate && form.date < balanceDate) ? (
        <p data-testid="balance-date-note" style={{ ...type.meta, margin: 0, color: 'var(--color-warn-text)' }}>
            Dated before {bankAccount?.name}&apos;s balance date ({new Date(balanceDate + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}), so its balance won’t change.
        </p>
    ) : null;

    const showCardField = form.payment_method === 'Credit Card' && cards.length > 1;

    return (
      <>
        {dateSheet}
        {paymentSheet}
        {cardSheet}
        {accountSheet}
        {goalSheet}
        <CategoryPickerDialog
            isOpen={catPickerOpen}
            onClose={() => setCatPickerOpen(false)}
            value={form.category_id}
            onChange={v => setForm(prev => ({ ...prev, category_id: v }))}
            categories={safeCats}
            allowCreate
            onCreated={() => { void refreshCategories(); }}
        />
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            scrim={scrim}
            title={modalTitle}
            closeLabel="Close"
            initialFocusId="tx-amount"
            footer={waitingForData ? undefined :
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {error && (
                        <p role="alert" style={{ ...type.meta, margin: 0, color: 'var(--color-exp-text)' }}>{error}</p>
                    )}
                    {/* By the button, so it is seen without scrolling. */}
                    {balanceDateNote}
                    <button type="submit" form="transaction-form" disabled={loading || !submitReady}
                        onClick={() => { addAnotherRef.current = false; }}
                        style={{
                            width: '100%', height: '48px', border: 'none', borderRadius: 'var(--radius-md)',
                            background: 'var(--accent)', ...type.bodyStrong, color: '#fff',
                            cursor: loading ? 'wait' : submitReady ? 'pointer' : 'default', opacity: loading ? 0.7 : submitReady ? 1 : 0.5,
                            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
                        }}>
                        {loading ? 'Saving…' : ctaLabel}
                    </button>
                    {!isEditing && !isTransfer && (
                        <div style={{ display: 'flex', justifyContent: 'center' }}>
                            <TextAction quiet onClick={requestAddAnother} disabled={loading || !submitReady}>Add and enter another</TextAction>
                        </div>
                    )}
                </div>
            }
        >
            {waitingForData ? (
                <div role="status" style={{ ...type.body, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 'var(--space-3)', padding: 'var(--space-8) 0 var(--space-6)', color: 'var(--text-muted)' }}>
                    <span aria-hidden="true" style={{ width: 16, height: 16, borderRadius: '50%', border: '2px solid var(--border-visible)', borderTopColor: 'var(--accent)', animation: 'spin 0.7s linear infinite' }} />
                    Loading your categories…
                </div>
            ) : (
            <form id="transaction-form" onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>

                {/* ── Type: a neutral segmented control ── */}
                <div role="group" aria-label="Transaction type"
                    style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 2, padding: 2, borderRadius: 'var(--radius-md)', background: 'var(--glass-fill-1)' }}>
                    {([['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer']] as const).map(([t, text]) => {
                        const active = form.type === t;
                        return (
                            <button key={t} type="button" aria-pressed={active} disabled={isLinked} onClick={() => setForm({ ...form, type: t })}
                                style={{ height: 32, border: 'none', borderRadius: 'var(--radius-sm)', cursor: isLinked ? 'default' : 'pointer', opacity: isLinked && !active ? 0.5 : 1, ...type.label, background: active ? 'var(--glass-fill-3)' : 'transparent', color: active ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
                                {text}
                            </button>
                        );
                    })}
                </div>

                {isLinked && (
                    <p style={{ ...type.meta, margin: 0 }}>Linked to a holding. To change this, delete it and add it again.</p>
                )}

                {/* ── Amount: the hero figure, with the cursor in it ── */}
                <div style={{ display: 'flex', justifyContent: 'center', padding: 'var(--space-2) 0' }}>
                    <label htmlFor="tx-amount" style={hiddenLabel}>Amount</label>
                    <div onClick={() => document.getElementById('tx-amount')?.focus()}
                        style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 'var(--space-2)', maxWidth: '100%', minWidth: 240, boxSizing: 'border-box',
                            padding: 'var(--space-3) var(--space-6)', borderRadius: 'var(--radius-lg)', cursor: 'text',
                            background: 'var(--glass-fill-1)', border: '1px solid var(--glass-border)',
                            ...(amountFocused ? { boxShadow: 'inset 0 0 0 2px var(--text-primary)', borderColor: 'transparent' } : null) }}>
                        <span aria-hidden="true" className="type-display" style={{ ...type.display, color: 'var(--text-secondary)' }}>₹</span>
                        <input id="tx-amount" className="type-display" type="number" inputMode="decimal" placeholder="0" min="0.01" step="any"
                            value={form.amount === '0' ? '' : form.amount} onChange={e => setForm({ ...form, amount: e.target.value })} required
                            onFocus={() => setAmountFocused(true)} onBlur={() => setAmountFocused(false)}
                            style={{
                                ...type.display, background: 'transparent', border: 'none', outline: 'none', borderRadius: 0, textAlign: 'left',
                                minWidth: 60, maxWidth: '100%', width: `calc(${Math.max(form.amount.length, 1)}ch + 8px)`,
                                padding: 0, boxSizing: 'content-box',
                            }}
                        />
                    </div>
                </div>

                {!isTransfer && <EntryFeedback signals={entrySignals} />}

                {/* ── Transfer: from, to, what it is for, date ── */}
                {isTransfer && (
                    <>
                        {!accountsQuery.isPending && accounts.length < 2 && (
                            <p style={{ ...type.meta, color: 'var(--text-muted)', margin: 0 }}>
                                Moving money needs at least two bank accounts. Add another one in Accounts first.
                            </p>
                        )}
                        {accounts.length > 0 && (
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                                <div>
                                    <label style={labelStyle}>From</label>
                                    <select value={form.account_id ?? ''} onChange={e => setForm({ ...form, account_id: e.target.value ? Number(e.target.value) : null })}
                                        style={{ ...field, cursor: 'pointer' }}>
                                        <option value="">Select account</option>
                                        {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                                    </select>
                                </div>
                                <div>
                                    <label style={labelStyle}>To</label>
                                    <select value={form.to_account_id ?? ''} onChange={e => setForm({ ...form, to_account_id: e.target.value ? Number(e.target.value) : null })}
                                        style={{ ...field, cursor: 'pointer' }}>
                                        <option value="">Select account</option>
                                        {accounts.filter(a => a.id !== form.account_id).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                                    </select>
                                </div>
                            </div>
                        )}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                            <div>
                                <label style={labelStyle} htmlFor="tx-description">What is it for?</label>
                                <input id="tx-description" type="text" placeholder="Monthly SIP, savings" value={form.description}
                                    onChange={e => setForm({ ...form, description: e.target.value })} required style={field} />
                            </div>
                            <div>
                                <label style={labelStyle}>Date</label>
                                {dateTrigger}
                            </div>
                        </div>
                    </>
                )}

                {/* ── Description and the new-category offer ── */}
                {!isTransfer && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div>
                            <label style={labelStyle} htmlFor="tx-description">What was it for?</label>
                            <input id="tx-description" type="text" placeholder="e.g. Swiggy order, monthly salary" value={form.description}
                                onChange={e => setForm({ ...form, description: e.target.value })} required style={field} />
                        </div>

                        {showNewCategoryPrompt && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
                                <span style={type.meta}>New category suggested: &quot;{pendingNewCategory}&quot;</span>
                                <TextAction onClick={handleApproveNewCategory} disabled={approvingCat}>Add it</TextAction>
                                <TextAction quiet onClick={() => setShowNewCategoryPrompt(false)}>Skip</TextAction>
                            </div>
                        )}
                    </div>
                )}

                {/* ── Category: your most-used as chips, the rest behind More ── */}
                {!isTransfer && (
                    <div>
                        <span id="tx-category-label" style={labelStyle}>Category</span>
                        <div role="group" aria-labelledby="tx-category-label" style={chipRow}>
                            {shownCategoryChoices.map(({ key, cat }) => (
                                <button key={key} type="button" aria-pressed={form.category_id === key} disabled={isLinked}
                                    onClick={() => setForm(prev => ({ ...prev, category_id: key }))}
                                    style={isLinked ? { ...chipS(true), cursor: 'default' } : chipS(form.category_id === key)}>
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{cat.name}</span>
                                </button>
                            ))}
                            {!isLinked && <TextAction onClick={() => setCatPickerOpen(true)} aria-label="More categories">More</TextAction>}
                        </div>
                        {!isLinked && extraSuggestedCats.length > 0 && (
                            <div style={{ ...chipRow, marginTop: 8 }}>
                                <span style={type.meta}>Suggested:</span>
                                {extraSuggestedCats.map((c: any) => (
                                    <button key={c.id} type="button" onClick={() => setForm(prev => ({ ...prev, category_id: String(c.id) }))}
                                        style={chipS(false)}>
                                        {c.name}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {/* ── Date: today, yesterday, or pick one ── */}
                {!isTransfer && (
                    <div>
                        <span id="tx-date-label" style={labelStyle}>Date</span>
                        <div role="group" aria-labelledby="tx-date-label" style={chipRow}>
                            <button type="button" aria-pressed={dateChosen === 'today'} onClick={() => pickDate(todayStr)} style={chipS(dateChosen === 'today')}>Today</button>
                            <button type="button" aria-pressed={dateChosen === 'yesterday'} onClick={() => pickDate(yesterdayStr)} style={chipS(dateChosen === 'yesterday')}>Yesterday</button>
                            {dateChosen === 'other' && selectedDate && (
                                <button type="button" aria-pressed onClick={() => setCalOpen(true)} style={chipS(true)}>{dateLabel}</button>
                            )}
                            <TextAction onClick={() => setCalOpen(true)}>Pick a date</TextAction>
                        </div>
                    </div>
                )}

                {/* ── Investment details (shown when an Investments category is selected) ── */}
                {isInvestmentCategory && !isEditing && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 'var(--space-3)', background: 'var(--glass-fill-1)', borderRadius: 'var(--radius-md)' }}>
                        <p style={{ ...type.label, margin: 0 }}>Track it as an investment</p>
                        <p style={{ ...type.meta, margin: 0 }}>
                            Without these, it won't show in Investments or your net worth. It is only left out of your spending.
                        </p>
                        <select value={form.investment.type}
                            onChange={e => setForm(prev => ({ ...prev, investment: { ...prev.investment, type: e.target.value, name: '', ticker_or_folio: '', scheme_code: '' } }))}
                            style={{ ...field, cursor: 'pointer' }}>
                            {INVESTMENT_TYPES.map(t => <option key={t} value={t}>{GROUP_LABELS[t]}</option>)}
                        </select>

                        {form.investment.type === 'mutual_fund' ? (
                            <div style={{ position: 'relative' }}>
                                <input style={field}
                                    value={form.investment.name}
                                    onChange={e => handleMfNameChange(e.target.value)}
                                    placeholder="Search fund name, e.g. Axis Bluechip" />
                                {mfDropdownOpen && (mfLoading || mfResults.length > 0) && (
                                    <div style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, background: 'var(--glass-sheet-surface)', backdropFilter: 'var(--glass-blur)', WebkitBackdropFilter: 'var(--glass-blur)', boxShadow: 'var(--glass-edge)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-md)', zIndex: 60, maxHeight: '200px', overflowY: 'auto' }}>
                                        {mfLoading ? (
                                            <div style={{ ...type.meta, padding: '10px 14px', color: 'var(--text-muted)' }}>Searching…</div>
                                        ) : mfResults.map(r => (
                                            <div key={r.schemeCode} onClick={() => handleMfSelect(r)}
                                                style={{ ...type.body, padding: '9px 14px', color: 'var(--text-primary)', cursor: 'pointer' }}
                                                onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--glass-fill-2)'}
                                                onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                                                {r.schemeName}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <>
                                <input style={field}
                                    value={form.investment.name}
                                    onChange={e => setForm(prev => ({ ...prev, investment: { ...prev.investment, name: e.target.value } }))}
                                    placeholder="e.g. Reliance, SBI FD…" />
                                <input style={field}
                                    value={form.investment.ticker_or_folio}
                                    onChange={e => setForm(prev => ({ ...prev, investment: { ...prev.investment, ticker_or_folio: e.target.value } }))}
                                    placeholder="Ticker / Folio (optional)" />
                            </>
                        )}

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                            <input type="number" min="0" step="any" style={field}
                                value={form.investment.units}
                                onChange={e => setForm(prev => ({ ...prev, investment: { ...prev.investment, units: e.target.value } }))}
                                placeholder={unitWord(form.investment.type).Units} />
                            <input type="number" min="0" step="any" style={field}
                                value={form.investment.price_per_unit}
                                onChange={e => setForm(prev => ({ ...prev, investment: { ...prev.investment, price_per_unit: e.target.value } }))}
                                placeholder={`Price / ${unitWord(form.investment.type).unit}`} />
                        </div>
                        <input style={field}
                            value={form.investment.account_label}
                            onChange={e => setForm(prev => ({ ...prev, investment: { ...prev.investment, account_label: e.target.value } }))}
                            placeholder="Account label, e.g. Zerodha (optional)" />
                        {holdingError && halfFilled && <p role="alert" style={{ ...type.meta, margin: 0, color: 'var(--color-exp-text)' }}>{holdingError}</p>}
                        {holdingTotal > 0 && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                                {holdingGap !== 0 && (
                                    <p style={{ ...type.meta, margin: 0 }}>
                                        Your amount is {fmtUnit(Math.abs(holdingGap))} {holdingGap > 0 ? 'more' : 'less'} than {unitWord(form.investment.type).units} × price. We&apos;ll record the cost as {fmtUnit(Number(form.amount) / Number(form.investment.units))} a {unitWord(form.investment.type).unit}, fees included.
                                    </p>
                                )}
                                <TextAction onClick={() => setForm(prev => ({ ...prev, amount: holdingTotal.toFixed(2) }))}>
                                    Use {unitWord(form.investment.type).units} × price (₹{holdingTotal.toFixed(2)}) as amount
                                </TextAction>
                            </div>
                        )}
                    </div>
                )}

                {isIncome && selectedCat?.is_investment_category && !isEditing && (
                    <p style={{ ...type.meta, margin: 0, padding: 'var(--space-3)', background: 'var(--glass-fill-1)', borderRadius: 'var(--radius-md)' }}>
                        Money coming in under Investments counts as taken out of your investments, not as income. For dividends or interest, use Other.
                    </p>
                )}

                {/* ── Paid with (expenses); income shows just its account line ── */}
                {!isTransfer && !isIncome && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        <div>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' }}>
                                <span id="tx-paid-label" style={labelStyle}>Paid with</span>
                                {paymentAutoSet && <span style={{ ...type.meta, marginBottom: 6 }}>Your usual</span>}
                            </div>
                            <div role="group" aria-labelledby="tx-paid-label" style={chipRow}>
                                {paymentChoices.map(({ key: m }) => (
                                    <button key={m} type="button" aria-pressed={form.payment_method === m}
                                        onClick={() => { paymentTouched.current = true; setPaymentAutoSet(false); setForm(prev => ({ ...prev, payment_method: m })); }}
                                        style={chipS(form.payment_method === m)}>
                                        {m}
                                    </button>
                                ))}
                                <TextAction onClick={() => setPaymentSheetOpen(true)} aria-label="More payment methods">More</TextAction>
                            </div>
                        </div>

                        {showCardField && (
                            <div>
                                <label style={labelStyle}>Card</label>
                                <div onClick={() => setCardSheetOpen(true)} role="button" tabIndex={0}
                                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCardSheetOpen(true); } }}
                                    style={{ ...triggerField, color: form.credit_card_id ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{(() => { const c = cards.find(c => c.id === form.credit_card_id); return c ? `${c.bank_name} ${c.card_name}${c.last_four ? ` ••${c.last_four}` : ''}` : 'Select card'; })()}</span>
                                    <ChevronDown size={16} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                                </div>
                            </div>
                        )}

                        {accountLine}
                        {accounts.length > 0 && (form.payment_method === 'Cash' || form.payment_method === 'Wallet') && (
                            <div style={type.meta}>
                                {form.payment_method === 'Cash' ? 'Cash' : 'Wallet spending'} doesn&apos;t touch a bank balance.
                            </div>
                        )}

                        {/* ── EMI conversion (shown when charging a new expense to a credit card) ── */}
                        {showEmiSection && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 'var(--space-3)', background: 'var(--glass-fill-1)', borderRadius: 'var(--radius-md)' }}>
                                <label style={{ ...emiLabel, ...type.bodyStrong }}>
                                    <input type="checkbox" style={{ accentColor: 'var(--accent)' }} checked={form.emi.enabled}
                                        onChange={e => setForm(prev => ({ ...prev, emi: { ...prev.emi, enabled: e.target.checked } }))} />
                                    Convert to EMI
                                </label>

                                {form.emi.enabled && (
                                    <>
                                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                                            <input type="number" min="1" step="1" style={field}
                                                value={form.emi.tenure_months}
                                                onChange={e => setForm(prev => ({ ...prev, emi: { ...prev.emi, tenure_months: e.target.value } }))}
                                                placeholder="Tenure (months)" />
                                            <input type="number" min="0" step="any" disabled={form.emi.is_no_cost}
                                                style={{ ...field, opacity: form.emi.is_no_cost ? 0.5 : 1 }}
                                                value={form.emi.is_no_cost ? '0' : form.emi.interest_rate_pct}
                                                onChange={e => {
                                                    const val = e.target.value;
                                                    const num = parseFloat(val);
                                                    // Keeps is_no_cost in sync with the typed rate client-side,
                                                    // the same way the backend derives is_no_cost from whether
                                                    // interest_rate_pct is 0.
                                                    setForm(prev => ({ ...prev, emi: { ...prev.emi, interest_rate_pct: val, is_no_cost: !val || num === 0 } }));
                                                }}
                                                placeholder="Interest rate % p.a." />
                                        </div>

                                        <label style={emiLabel}>
                                            <input type="checkbox" style={{ accentColor: 'var(--accent)' }} checked={form.emi.is_no_cost}
                                                onChange={e => {
                                                    const checked = e.target.checked;
                                                    setForm(prev => ({ ...prev, emi: { ...prev.emi, is_no_cost: checked, interest_rate_pct: checked ? '0' : prev.emi.interest_rate_pct, markup_suspected: checked ? prev.emi.markup_suspected : false } }));
                                                }} />
                                            No-cost EMI (0% interest)
                                        </label>

                                        {form.emi.is_no_cost && (
                                            <label style={emiLabel}>
                                                <input type="checkbox" style={{ accentColor: 'var(--accent)' }} checked={form.emi.markup_suspected}
                                                    onChange={e => setForm(prev => ({ ...prev, emi: { ...prev.emi, markup_suspected: e.target.checked } }))} />
                                                I think this might be marked up
                                            </label>
                                        )}

                                        <input type="number" min="0" step="any" style={field}
                                            value={form.emi.processing_fee}
                                            onChange={e => setForm(prev => ({ ...prev, emi: { ...prev.emi, processing_fee: e.target.value } }))}
                                            placeholder="Processing fee (optional)" />
                                    </>
                                )}
                            </div>
                        )}
                    </div>
                )}
                {!isTransfer && isIncome && accountLine}

                {/* ── More details: goal, tags, notes ── */}
                {!isTransfer && (
                    <div style={groupStyle}>
                        <button type="button" aria-expanded={showMore} onClick={() => setShowMore(v => !v)}
                            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)', width: '100%', padding: 0, border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left', ...type.bodyStrong }}>
                            <span>More details</span>
                            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                {!showMore && <span style={type.meta}>Goal, tags, notes</span>}
                                <ChevronDown size={16} style={{ color: 'var(--text-secondary)', transform: showMore ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
                            </span>
                        </button>

                        {showMore && (
                            <>
                                {goals.length > 0 && (
                                    <div>
                                        <label style={labelStyle}>Add to a goal</label>
                                        <div onClick={() => setGoalSheetOpen(true)} role="button" tabIndex={0}
                                            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setGoalSheetOpen(true); } }}
                                            style={{ ...triggerField, color: form.goal_id ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                                            <span>{goals.find(g => String(g.id) === form.goal_id)?.name ?? 'None'}</span>
                                            <ChevronDown size={16} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                                        </div>
                                    </div>
                                )}

                                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                    <label style={{ ...labelStyle, marginBottom: 0 }}>Tags</label>
                                    {form.tags.length > 0 && (
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                            {form.tags.map(tag => (
                                                <span key={tag}
                                                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 8px 0 10px', borderRadius: 'var(--radius-full)', background: 'var(--glass-fill-2)', ...type.label, color: 'var(--text-primary)' }}>
                                                    {tag}
                                                    <button type="button" aria-label={`Remove tag ${tag}`} onClick={() => setForm({ ...form, tags: form.tags.filter(t => t !== tag) })}
                                                        style={{ display: 'flex', alignItems: 'center', padding: 0, border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-secondary)' }}>
                                                        <X size={12} />
                                                    </button>
                                                </span>
                                            ))}
                                        </div>
                                    )}
                                    <div style={{ display: 'flex', gap: 8 }}>
                                        <input type="text" placeholder="Add a tag" value={tagInput} onChange={e => setTagInput(e.target.value.replace(/\s/g, ''))} onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTag(); } }}
                                            style={{ ...field, flex: 1, width: 'auto', minWidth: 0 }} />
                                        <Button type="button" variant="secondary" size="sm" onClick={addTag} style={{ height: 40 }}>Add</Button>
                                    </div>
                                </div>

                                <div>
                                    <label style={labelStyle} htmlFor="tx-notes">Notes</label>
                                    <textarea id="tx-notes" placeholder="Optional" value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} rows={2}
                                        style={{ ...inputBase, width: '100%', padding: '10px 12px', resize: 'vertical', boxSizing: 'border-box' }} />
                                </div>
                            </>
                        )}
                    </div>
                )}
            </form>
            )}
        </Modal>
      </>
    );
}
