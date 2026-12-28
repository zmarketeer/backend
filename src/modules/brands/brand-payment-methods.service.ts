import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { IBAN_SHAPE, WALLET_PROVIDERS, ibanChecksumOk, normalizeIban, normalizeWalletPhone } from '../wallet/wallet.schema.js';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * The three rails a brand can save, in the payment's own words.
 *
 * `payment_funding_source` carries `TRANSFER` / `INSTAPAY` / `DIGITAL_WALLET` and the receipt route writes one
 * of them onto the payment row. A saved method that spoke the influencer store's words instead
 * (`BANK_TRANSFER` / `WALLET`) would be a second name for the same rail, and the two would drift apart the
 * first time somebody renamed one - so this list is the payment's, and a test holds a saved
 * `DIGITAL_WALLET` method against the receipt endpoint to keep it that way.
 */
export const BRAND_PAYMENT_METHODS = ['TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET'] as const;
export type BrandPaymentMethodValue = (typeof BRAND_PAYMENT_METHODS)[number];

export const addBrandPaymentMethodSchema = z
  .object({
    method: z.enum(BRAND_PAYMENT_METHODS),
    label: z.string().trim().min(1).max(60).optional(),
    iban: z.string().transform(normalizeIban).optional(),
    instapayAddress: z.string().trim().min(1).max(120).optional(),
    walletProvider: z.enum(WALLET_PROVIDERS).optional(),
    walletPhone: z.string().transform(normalizeWalletPhone).optional(),
    isDefault: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    // Exactly the rail's own destination, the same rule the table's check constraint enforces. The messages
    // are read by a person filling a form, not by a log.
    const missing = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (value.method === 'TRANSFER') {
      if (!value.iban) return missing('iban', 'اكتب رقم الآيبان اللي بتحوّل منه');
      if (!IBAN_SHAPE.test(value.iban)) return missing('iban', 'رقم الآيبان مش كامل: حرفين الدولة، وبعدهم الأرقام، من غير مسافات.');
      if (!ibanChecksumOk(value.iban)) return missing('iban', 'رقم الآيبان مش متطابق، فيه خانة غلط. راجعه من البنك.');
      return;
    }
    if (value.method === 'INSTAPAY') {
      if (!value.instapayAddress) return missing('instapayAddress', 'اكتب عنوان إنستاباي');
      if (!value.instapayAddress.includes('@')) return missing('instapayAddress', 'عنوان إنستاباي لازم يكون فيه @');
      return;
    }
    if (!value.walletProvider) return missing('walletProvider', 'اختار المحفظة');
    if (!value.walletPhone) missing('walletPhone', 'اكتب رقم المحفظة');
  });

/**
 * What a saved method shows on a screen, never the stored value itself.
 *
 * Masking is the server's decision, not the screen's: an IBAN comes back as its last four, an InstaPay address
 * keeps its first letter and its domain, a wallet phone keeps its first four and last three. Each is enough
 * for the brand to recognise the account and not enough to be a destination.
 */
export function maskedBrandDestination(row: {
  method: string;
  iban: string | null;
  instapayAddress: string | null;
  walletPhone: string | null;
}): string {
  const mask = (value: string, keepStart: number, keepEnd: number) => {
    if (value.length <= keepStart + keepEnd) return '•'.repeat(value.length);
    const end = keepEnd > 0 ? value.slice(-keepEnd) : '';
    return `${value.slice(0, keepStart)}${'•'.repeat(Math.max(3, value.length - keepStart - keepEnd))}${end}`;
  };
  if (row.method === 'TRANSFER' && row.iban) return mask(row.iban, 4, 4);
  if (row.method === 'INSTAPAY' && row.instapayAddress) {
    const at = row.instapayAddress.indexOf('@');
    return at > 0 ? `${row.instapayAddress.slice(0, 1)}•••${row.instapayAddress.slice(at)}` : mask(row.instapayAddress, 1, 0);
  }
  if (row.method === 'DIGITAL_WALLET' && row.walletPhone) return mask(row.walletPhone, 4, 3);
  return '';
}

/** The four moves a brand makes on its own saved methods, and nothing else. */
@Injectable()
export class BrandPaymentMethodsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** The brand's saved methods, default first, so a form fills itself instead of asking again. */
  async list(brandId: string) {
    const rows = await this.db
      .select()
      .from(schema.brandPaymentMethods)
      .where(eq(schema.brandPaymentMethods.brandId, brandId))
      .orderBy(desc(schema.brandPaymentMethods.isDefault), asc(schema.brandPaymentMethods.createdAt));
    return { items: rows.map((row) => this.shape(row)) };
  }

  /**
   * Saving one. The first a brand saves becomes the default by itself, because a saved method nobody uses is a
   * row the brand has to think about; asking for another default turns the old one off in the same transaction,
   * since the partial unique index allows only one.
   */
  async add(brandId: string, body: z.infer<typeof addBrandPaymentMethodSchema>) {
    const created = await this.db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: schema.brandPaymentMethods.id })
        .from(schema.brandPaymentMethods)
        .where(eq(schema.brandPaymentMethods.brandId, brandId));
      const makeDefault = body.isDefault === true || existing.length === 0;
      if (makeDefault) {
        await tx
          .update(schema.brandPaymentMethods)
          .set({ isDefault: false })
          .where(and(eq(schema.brandPaymentMethods.brandId, brandId), eq(schema.brandPaymentMethods.isDefault, true)));
      }
      const [row] = await tx
        .insert(schema.brandPaymentMethods)
        .values({
          brandId,
          method: body.method,
          label: body.label ?? null,
          iban: body.method === 'TRANSFER' ? (body.iban ?? null) : null,
          instapayAddress: body.method === 'INSTAPAY' ? (body.instapayAddress ?? null) : null,
          walletProvider: body.method === 'DIGITAL_WALLET' ? (body.walletProvider ?? null) : null,
          walletPhone: body.method === 'DIGITAL_WALLET' ? (body.walletPhone ?? null) : null,
          isDefault: makeDefault,
        })
        .returning();
      return row;
    });
    return this.shape(created);
  }

  /** Removing one. Removing the default leaves none, and the form goes back to asking - it does not promote. */
  async remove(brandId: string, id: string) {
    const [gone] = await this.db
      .delete(schema.brandPaymentMethods)
      .where(and(eq(schema.brandPaymentMethods.brandId, brandId), eq(schema.brandPaymentMethods.id, id)))
      .returning({ id: schema.brandPaymentMethods.id });
    if (!gone) throw new NotFoundException({ code: 'BRAND_PAYMENT_METHOD_NOT_FOUND', message: 'الطريقة دي مش موجودة.' });
    return { id: gone.id, removed: true };
  }

  /** Making one the default, in one transaction so the old default is off before the new one is on. */
  async setDefault(brandId: string, id: string) {
    const row = await this.db.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(schema.brandPaymentMethods)
        .where(and(eq(schema.brandPaymentMethods.brandId, brandId), eq(schema.brandPaymentMethods.id, id)));
      if (!target) throw new NotFoundException({ code: 'BRAND_PAYMENT_METHOD_NOT_FOUND', message: 'الطريقة دي مش موجودة.' });
      await tx
        .update(schema.brandPaymentMethods)
        .set({ isDefault: false })
        .where(and(eq(schema.brandPaymentMethods.brandId, brandId), eq(schema.brandPaymentMethods.isDefault, true)));
      const [updated] = await tx
        .update(schema.brandPaymentMethods)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(schema.brandPaymentMethods.id, id))
        .returning();
      return updated;
    });
    return this.shape(row);
  }

  /** The default method, when a caller needs to know what the brand pays with next. Null when it saved none. */
  async defaultMethod(brandId: string) {
    const [row] = await this.db
      .select()
      .from(schema.brandPaymentMethods)
      .where(and(eq(schema.brandPaymentMethods.brandId, brandId), eq(schema.brandPaymentMethods.isDefault, true)));
    return row ?? null;
  }

  /** One saved method, read only through its owner, so an id from another brand finds nothing. */
  private shape(row: typeof schema.brandPaymentMethods.$inferSelect) {
    return {
      id: row.id,
      method: row.method,
      // The wallet's own code, so two rows that mask to the same shape can still be told apart. Null on the
      // rails that have no provider, and the store's vocabulary rather than a second one made for the screen.
      walletProvider: row.walletProvider,
      label: row.label,
      display: maskedBrandDestination(row),
      isDefault: row.isDefault,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
