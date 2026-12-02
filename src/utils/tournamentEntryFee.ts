const MIN_ENTRY_CENTS = 50;
const MAX_ENTRY_CENTS = 99_999_999;

export function tournamentEntryFeeCents(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  return value >= MIN_ENTRY_CENTS && value <= MAX_ENTRY_CENTS ? value : undefined;
}

/** Blank and zero designate a free event. Invalid amounts never fall back to free. */
export function parseTournamentEntryFee(value: string): number | null {
  const input = value.trim();
  if (!input) return 0;
  if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(input)) return null;
  const [dollars, fraction = ''] = input.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  return cents === 0 ? 0 : (tournamentEntryFeeCents(cents) ?? null);
}
