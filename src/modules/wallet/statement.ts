/**
 * The arithmetic of a settlement statement, in one place.
 *
 * The live statement and the frozen one have to agree, so neither of them does its own sums: the same helper
 * computes the tax on an amount, the gross it adds up to, and the number the line is filed under.
 */

/**
 * Tax on one line, and the gross it makes.
 *
 * The rate comes from the country setting and is a basis-point integer, so the tax is computed here rather than
 * left to whoever reads the statement: a rate with no tax beside it is a number nobody can use, and two readers
 * multiplying for themselves is two answers to one question.
 *
 * An unset rate is not a rate of zero. When there is no rate there is no tax to compute and no gross to claim,
 * so both are null and the statement says the rate is not set, in words.
 */
export function taxOf(amount: number, rateBp: number | null): { taxAmount: number | null; gross: number | null } {
  if (rateBp === null) return { taxAmount: null, gross: null };
  const taxAmount = Math.round((amount * rateBp) / 10_000);
  return { taxAmount, gross: amount + taxAmount };
}

/**
 * An invoice number, derived from the row and stored nowhere.
 *
 * A number that is a function of the settlement's own id cannot repeat (the id is unique), cannot skip
 * (nothing is allocated in sequence, so a rolled-back transaction leaves no gap) and cannot change (the
 * id and the agreement date are written once). Ten hex characters of the id rather than six: six is a
 * 16.7-million space, which is roughly a one-in-nine chance of two lines sharing a number by two
 * thousand lines, and a repeated invoice number is worse than a long one.
 *
 * The year is the platform's own (Cairo), not the branch's country: the number belongs to one book, and
 * it must not change if a branch's country is ever corrected.
 */
export const invoiceNumber = (row: { id: string; agreedAt: Date }) =>
  `INV-${invoiceYear(row.agreedAt)}-${row.id.replace(/-/g, '').slice(-10).toUpperCase()}`;

/** The platform's year for a date, in its own zone rather than the server's. */
export function invoiceYear(at: Date): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', year: 'numeric' }).format(at));
}
