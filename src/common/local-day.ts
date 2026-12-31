import { BadRequestException } from '@nestjs/common';

/**
 * The two enabled countries and the zone a brand's day means in each. A brand picking a date picks
 * the whole day in its own country, so a deadline is the end of that day there, not midnight UTC.
 */
export const COUNTRY_TIMEZONE: Record<string, string> = { EG: 'Africa/Cairo', SA: 'Asia/Riyadh' };

/**
 * The zone the platform's own calendar day is read in.
 *
 * Every calendar comparison in the product - is this deadline in the past, which day does the seed start
 * today, is this row inside a window - has to agree on what "today" means. When they did not, they did not
 * fail together: the server compared UTC days while the tests and the screens meant Cairo days, so between
 * midnight and two in the morning a deadline of "yesterday" was accepted as "today". Main went red every
 * night in that window and nothing in the code had changed.
 *
 * This is configured rather than hardcoded so it can be set to the zone the business actually operates in.
 * Per-brand timezones are the real answer - a Riyadh brand's day is three hours ahead of UTC, not two - and
 * that is a bigger change than one function: it needs the zone on the brand or branch and every caller to
 * pass it. Until then, one configured default beats two implicit ones.
 */
export const OPERATING_TIMEZONE = process.env.PLATFORM_TIMEZONE?.trim() || 'Africa/Cairo';

/** Today's calendar day, YYYY-MM-DD, in the operating zone. The one answer to "what day is it". */
export function todayInOperatingZone(now: Date = new Date(), zone: string = OPERATING_TIMEZONE): string {
  const parts = zonedParts(now, zone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * The operating day `days` before now, for a window that ends today.
 *
 * A window written as `current_date - 30` inside SQL takes its day from Postgres, which is the UTC day, while
 * the rows it reads were written on the operating day. Between midnight and 02:00 in Cairo the two disagree, so
 * a 30-day window quietly covers a 31st day - the same class of bug as a UTC comparison in TypeScript, only
 * harder to see because it lives in a string.
 */
export function operatingDayAgo(days: number, now: Date = new Date(), zone: string = OPERATING_TIMEZONE): string {
  return todayInOperatingZone(new Date(now.getTime() - days * 86_400_000), zone);
}

/**
 * A day key in UTC, for the buckets that are still read and written in UTC. There are three, and each is
 * named here with its reason so the next person does not have to guess which side of the line it is on:
 *
 *   * `social/spend.service.ts` asks the provider for the usage of a date (`?date=`) and reconciles it
 *     against a month-to-date figure the provider computes itself. That day is the provider's, so it is read
 *     in UTC rather than ours: moving it would ask for a day the provider does not bill in.
 *   * `social/scraping-pool-statistics.service.ts` windows the fetch log by day to tell an operator how many
 *     calls the pools made. Both ends of that interval are computed here, so writer and reader agree, and it
 *     is a count of calls over an interval rather than a number a customer reads.
 *   * `influencers/forecast.ts` adds whole days to a date key it read out of a table. That is calendar
 *     arithmetic on an existing key, not a boundary decided in a zone.
 *
 * **`metric_snapshots.day` is not one of these.** The sweep writes it on the operating day
 * (`todayInOperatingZone`), because both of its readers window on the operating day - the brand dashboard,
 * whose comment records exactly why: read on the UTC day, its window started a day early for the first two
 * hours of every Cairo night, and the influencer profile figures. A bucket whose writer and readers disagree
 * is not a design, it is two designs sharing a table, so the writer moved to meet the readers.
 *
 * This docstring used to say that every metric and spend bucket is UTC deliberately, and warned the next
 * person off the operating day. That was true of the three above and false of the snapshots, and it is what
 * sent a reader of this file looking for the wrong bug. Keep the list accurate when a bucket moves.
 */
export function utcDayKey(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

/**
 * A date a person reads, in the day they are living in.
 *
 * A stored instant printed as `toISOString().slice(0,10)` is the UTC date, so anything that happened before
 * 02:00 in Cairo prints as yesterday: a closure request sent at half past midnight reads as the previous
 * day, and an export named after it carries the wrong date. This is the same operating day the rest of the
 * platform compares against, so a sentence, a filename and a rule all agree about what "today" is.
 */
export function dateKeyInOperatingZone(at: Date, zone: string = OPERATING_TIMEZONE): string {
  const parts = zonedParts(at, zone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * A stored visit time as HH:MM, the way a window is written and a slot is offered. Postgres hands a
 * `time` column back as HH:MM:SS, so a boundary comparison against a visit slot has to drop the
 * seconds first: otherwise a visit at the window's own start reads as earlier than the window.
 */
export const asHHMM = (time: string): string => time.slice(0, 5);

function zonedParts(at: Date, zone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const out: Record<string, string> = {};
  for (const part of parts) if (part.type !== 'literal') out[part.type] = part.value;
  return out;
}

/** How far the zone is ahead of UTC at that instant, in milliseconds. */
function offsetMs(zone: string, at: Date): number {
  const p = zonedParts(at, zone);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - (at.getTime() - at.getMilliseconds());
}

/**
 * The instant that ends the day `daysFromNow` in the country's own zone. A brand that picks a date
 * means that whole day; two in the morning is never what it meant. The offset is applied twice so a
 * deadline that falls across a daylight-saving change still lands on the right wall clock.
 */
export function endOfDayInZone(countryCode: string | null | undefined, daysFromNow: number, now: Date = new Date()): Date {
  const zone = countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined;
  if (!zone) {
    throw new BadRequestException(`No timezone is configured for country ${countryCode ?? '(none)'}, so the deadline day is undefined`);
  }
  const today = zonedParts(now, zone);
  const target = Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) + daysFromNow, 23, 59, 59, 999);
  let instant = target - offsetMs(zone, new Date(target));
  instant = target - offsetMs(zone, new Date(instant));
  return new Date(instant);
}

/**
 * The first instant of the month that `now` falls in, read in the operating zone.
 *
 * A monthly figure has a boundary like every other calendar comparison in the product: at 00:30 Cairo on the
 * first of the month, the UTC month is still the last one, and a "this month" total taken from UTC would report
 * the previous month's money for two hours - the same fault as the daily ones, one unit up.
 */
export function startOfMonthInOperatingZone(now: Date = new Date(), zone: string = OPERATING_TIMEZONE): Date {
  const p = zonedParts(now, zone);
  const target = Date.UTC(Number(p.year), Number(p.month) - 1, 1, 0, 0, 0, 0);
  let instant = target - offsetMs(zone, new Date(target));
  instant = target - offsetMs(zone, new Date(instant));
  return new Date(instant);
}

/** The first instant of the month after the one `now` falls in, read in the operating zone. */
export function startOfNextMonthInOperatingZone(now: Date = new Date(), zone: string = OPERATING_TIMEZONE): Date {
  const p = zonedParts(now, zone);
  const target = Date.UTC(Number(p.year), Number(p.month), 1, 0, 0, 0, 0);
  let instant = target - offsetMs(zone, new Date(target));
  instant = target - offsetMs(zone, new Date(instant));
  return new Date(instant);
}

/**
 * The first instant of a given calendar day in the country's own zone. An invitation expires the moment
 * its campaign starts, and a campaign starts at the beginning of its own first day where the branch is,
 * which is the only instant a date column can mean.
 */
export function startOfDayOn(countryCode: string | null | undefined, isoDate: string): Date {
  const zone = countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined;
  if (!zone) {
    throw new BadRequestException(`No timezone is configured for country ${countryCode ?? '(none)'}, so the start of the campaign day is undefined`);
  }
  const [year, month, day] = isoDate.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let instant = target - offsetMs(zone, new Date(target));
  instant = target - offsetMs(zone, new Date(instant));
  return new Date(instant);
}

/**
 * The first instant of today in the country's own zone.
 *
 * A campaign's start is a date, not an instant, so "has it started" is a question about days: between midnight
 * and the end of the day in Cairo, a campaign starting tomorrow is still in the future, while its first instant
 * (22:00Z tonight) is already behind the clock. Comparing instants made a brand's invitation for tomorrow's
 * campaign refuse itself every night for two hours.
 */
export function startOfTodayOn(countryCode: string | null | undefined, now: Date = new Date()): Date {
  const zone = countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined;
  if (!zone) {
    throw new BadRequestException(`No timezone is configured for country ${countryCode ?? '(none)'}, so the start of today is undefined`);
  }
  return startOfDayOn(countryCode, dateKeyInOperatingZone(now, zone));
}

/**
 * The last instant of a given calendar day in the country's own zone. Used where the day is already
 * known as a date (a campaign's end date) rather than as an offset from today.
 */
export function endOfDayOn(countryCode: string | null | undefined, isoDate: string): Date {
  const zone = countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined;
  if (!zone) {
    throw new BadRequestException(`No timezone is configured for country ${countryCode ?? '(none)'}, so the deadline day is undefined`);
  }
  const [year, month, day] = isoDate.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  let instant = target - offsetMs(zone, new Date(target));
  instant = target - offsetMs(zone, new Date(instant));
  return new Date(instant);
}

/**
 * The instant at a wall-clock time on a day counted from today in the country's own zone. This is
 * the inverse of zonedVisitSlot: seeded data is written as the local time a person reads on the
 * branch's clock, so it can never fall outside the window the branch publishes.
 */
export function instantInZone(input: {
  countryCode: string | null | undefined;
  daysFromNow: number;
  hour: number;
  minute?: number;
  now?: Date;
}): Date {
  const { countryCode, daysFromNow, hour, minute = 0, now = new Date() } = input;
  const zone = countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined;
  if (!zone) {
    throw new BadRequestException(`No timezone is configured for country ${countryCode ?? '(none)'}, so a local time is undefined`);
  }
  const today = zonedParts(now, zone);
  const target = Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) + daysFromNow, hour, minute, 0, 0);
  let instant = target - offsetMs(zone, new Date(target));
  instant = target - offsetMs(zone, new Date(instant));
  return new Date(instant);
}

/**
 * The zone a branch's own day is read in: its country's, or the platform's operating zone when there is no
 * country to read. A missing field must not quietly become a third clock - it falls back to the same answer
 * everything else uses, never to UTC and never to whatever the server's clock happens to be.
 */
export function branchZone(countryCode: string | null | undefined): string {
  return (countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined) ?? OPERATING_TIMEZONE;
}

/**
 * The day and wall-clock time a visit falls on in the branch's own country. Bookings are held
 * against the branch's visit windows, which are written as local days and local times, so an
 * instant has to be read in that zone before it can be matched to one.
 */
export function zonedVisitSlot(
  countryCode: string | null | undefined,
  at: Date,
): { dateKey: string; dayOfWeek: number; hhmm: string } {
  const zone = countryCode ? COUNTRY_TIMEZONE[countryCode] : undefined;
  if (!zone) {
    throw new BadRequestException(`No timezone is configured for country ${countryCode ?? '(none)'}, so a visit time is undefined`);
  }
  return slotInZone(zone, at);
}

/**
 * Whether a booked visit falls on today, both read on the branch's own clock.
 *
 * The slot was written on that clock by zonedVisitSlot - a booking is the local day and local time a person
 * reads on the branch's wall - so the day it is checked against is read on that same clock, through the same
 * function, and the two cannot drift apart again. Read on the server's UTC day instead, a visit booked just
 * after midnight was refused for the rest of its own day, and a visit from the previous evening was accepted
 * just after midnight.
 *
 * This is the first place a check-in reads a per-brand zone rather than the platform's operating zone. The note
 * on OPERATING_TIMEZONE above explains why that is the exception and what the general answer would be: the zone
 * belongs to the brand or the branch, and every caller that has one should pass it. Here it is the branch's own
 * country, because the slot being checked was created in that zone.
 */
export function isVisitToday(countryCode: string | null | undefined, visitAt: Date, now: Date = new Date()): boolean {
  const zone = branchZone(countryCode);
  return slotInZone(zone, visitAt).dateKey === todayInOperatingZone(now, zone);
}

function slotInZone(zone: string, at: Date): { dateKey: string; dayOfWeek: number; hhmm: string } {
  const p = zonedParts(at, zone);
  const dateKey = `${p.year}-${p.month}-${p.day}`;
  const dayOfWeek = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))).getUTCDay();
  // Some ICU builds report midnight as 24:00; a visit window is written from 00:00.
  const hour = p.hour === '24' ? '00' : p.hour;
  return { dateKey, dayOfWeek, hhmm: `${hour}:${p.minute}` };
}
