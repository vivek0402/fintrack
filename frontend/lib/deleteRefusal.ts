/** Long enough to read the server's explanation. */
export const REFUSAL_TOAST_MS = 9000;

/**
 * The server's reason when it refused to delete a transaction (409: the units it
 * bought have been sold since), or null for any other failure.
 */
export function deleteRefusal(err: unknown): string | null {
    const res = (err as { response?: { status?: number; data?: { error?: string } } })?.response;
    return res?.status === 409 ? res.data?.error ?? null : null;
}
