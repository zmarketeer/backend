import { z } from 'zod';

/**
 * The guarantee period: how long money waits after its campaign ends before she can ask for it.
 *
 * The admin read exposes the value in force and the last change to it, not the whole history: a settings
 * card is not an audit log, and the history exists so a line's release time can be worked out as of its
 * own campaign's end, not so a card can draw it.
 *
 * `updatedAt` and `updatedBy` are null until someone changes the value, because the seed is not a change:
 * an invented author and a 1970 date would both read as one.
 */
export const guaranteePeriodSchema = z.object({
  hours: z.number().int(),
  updatedAt: z.coerce.date().nullable(),
  updatedBy: z
    .object({
      id: z.string().uuid(),
      // A money control that names who changed it and then prints a uuid tells an admin nothing.
      name: z.string(),
    })
    .nullable(),
});

/**
 * A change. Hours rather than days, because the wait is measured from an instant; zero is allowed and
 * means money is withdrawable the moment it becomes payable.
 */
export const setGuaranteePeriodSchema = z.object({ hours: z.number().int().min(0).max(8760) });
