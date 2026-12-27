/**
 * The campaign's short code, derived from its id rather than counted.
 *
 * The frame draws «#CMP-2048». A sequential number would need a counter, a uniqueness guarantee, and a story for two
 * campaigns created in the same instant; a derivation from the id needs none of those and can never collide with
 * itself or need renumbering. It is not four digits like the frame's example, and that is the trade: the frame's
 * number is an illustration, and a code nobody has to maintain is worth more than one that matches it.
 *
 * Eight hexadecimal characters of the id, which is a v4 uuid: 4.3 billion values, so two campaigns sharing a code is
 * not a thing anyone will see, and the code is a pure function of a value that never changes.
 */
export function campaignCode(id: string): string {
  const hex = id.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `CMP-${hex}`;
}
