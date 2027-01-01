import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { recordAudit } from '../platform/audit.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { StorageService } from '../storage/storage.service.js';

/**
 * Self-serve top-ups on a brand's wallet.
 *
 * The shape, and the reason for each part of it:
 *
 * - The brand sends money and uploads the receipt in one action. The row lands SUBMITTED, and **the wallet does
 *   not move**: no ledger row exists yet, so nothing has to be excluded from a balance read and a screen cannot
 *   show money the platform has not checked.
 * - An admin reads the receipt and either confirms - which writes exactly one TRANSFER_IN row, in the same
 *   transaction that flips the state - or cancels with a reason the brand reads on its own row. A cancellation
 *   writes nothing at all, so there is nothing to reverse and no orphan in the ledger.
 * - Three guards, all in the database rather than in a check: the reference is unique, one top-up may become only
 *   one TRANSFER_IN row (a partial unique index on `topup_id`), and the state change is an `UPDATE ... WHERE
 *   status = 'SUBMITTED' RETURNING`, so a second press updates zero rows instead of paying twice.
 *
 * The floor and the staleness window are settings, not constants: neither number has been decided, so both come
 * from `platform_settings` with a recommended default behind them.
 */

export const TOPUP_METHODS = ['BANK_TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET'] as const;
export const TOPUP_STATES = ['SUBMITTED', 'CONFIRMED', 'CANCELLED'] as const;
export const TOPUP_PROVIDERS = ['VODAFONE_CASH', 'ORANGE_CASH', 'WE_PAY', 'ETISALAT_CASH', 'BANK_WALLET'] as const;

export const createTopupSchema = z
  .object({
    amount: z.number().int().positive(),
    currency: z.string().trim().toUpperCase().length(3),
    method: z.enum(TOPUP_METHODS).default('BANK_TRANSFER'),
    // The key the upload route returned, under this brand's own receipt area. The service checks the prefix:
    // a key is not a permission, and a top-up that pointed at another brand's object would leak it to an admin.
    receiptKey: z.string().trim().min(1).max(300),
    // Where the money came from, for the rails that need it. A bank transfer carries neither.
    instapayAddress: z.string().trim().min(3).max(120).optional(),
    walletProvider: z.enum(TOPUP_PROVIDERS).optional(),
    walletPhone: z.string().trim().min(6).max(20).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.method === 'INSTAPAY' && !value.instapayAddress) {
      ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'اكتب عنوان إنستاباي اللي حوّلت منه' });
    }
    if (value.method === 'DIGITAL_WALLET' && (!value.walletProvider || !value.walletPhone)) {
      ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'اختار المحفظة واكتب الرقم اللي حوّلت منه' });
    }
    if (value.method === 'BANK_TRANSFER' && (value.instapayAddress || value.walletProvider || value.walletPhone)) {
      ctx.addIssue({ code: 'custom', path: ['method'], message: 'التحويل البنكي مش محتاج بيانات محفظة أو إنستاباي' });
    }
  });

export const confirmTopupSchema = z.object({
  // The bank's own reference, as the person reading the statement saw it. Optional because a statement line is
  // not always typed in; when it is, it is the proof the confirmation is attached to.
  statementReference: z.string().trim().min(1).max(120).optional(),
});

export const cancelTopupSchema = z.object({
  // Required, not optional. A brand whose transfer is refused and told nothing sees money it sent disappear,
  // which reads as theft rather than as process - so the reason is part of the feature.
  reason: z.string().trim().min(1).max(500),
});

export const topupSchema = z.object({
  id: z.string().uuid(),
  amount: z.number().int(),
  currency: z.string().length(3),
  method: z.enum(TOPUP_METHODS),
  reference: z.string(),
  status: z.enum(TOPUP_STATES),
  receiptKey: z.string(),
  submittedAt: z.coerce.date(),
  decidedAt: z.coerce.date().nullable(),
  // The words the admin refused it in, shown to the brand on its own row. Null unless it was cancelled.
  cancelReason: z.string().nullable(),
  // Derived, never stored: a submitted top-up nobody has looked at within the platform's window. It is a flag
  // for the operator, not a state - money that arrived does not stop being real because a clock passed.
  stale: z.boolean(),
  ledgerEntryId: z.string().uuid().nullable(),
});

export const topupListSchema = z.object({ items: z.array(topupSchema) });

export const adminTopupSchema = topupSchema.extend({
  brandId: z.string().uuid(),
  brandName: z.string(),
  statementReference: z.string().nullable(),
  decidedByName: z.string().nullable(),
});

export const adminTopupListSchema = z.object({ items: z.array(adminTopupSchema) });

/** What the brand needs to make the transfer, read from the same settings row campaign payments read. */
export const topupTermsSchema = z.object({
  minimumAmount: z.number().int(),
  /**
   * What `minimumAmount` is a number of.
   *
   * The floor is a policy the platform owns, and until this field existed it was denominated in nothing a client
   * could read: the panel had to guess a currency for a new brand whose wallet is empty, and a guess that arrived
   * as an empty string was refused by the three-letter check before the request ever left the screen.
   */
  currency: z.string(),
  staleAfterHours: z.number().int(),
  bank: z.object({ bankName: z.string(), accountName: z.string(), iban: z.string() }),
  /**
   * The InstaPay address a brand transfers to, or null when nobody has set one.
   *
   * Null is not "no address": it is "this method is not available yet", and a panel that draws a destination block
   * for it would be promising a transfer nobody can complete. Same for an empty `wallets` list.
   */
  instapay: z.string().nullable(),
  wallets: z.array(z.object({ provider: z.string(), number: z.string() })),
  /** The methods a brand can actually complete today: the ones with a destination behind them. */
  availableMethods: z.array(z.enum(['BANK_TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET'])),
  /**
   * The largest receipt file the picker should accept, in megabytes.
   *
   * The same number the upload route enforces, read from the same setting, so a brand learns the limit before
   * choosing a file rather than from a refusal at the last step of paying.
   */
  maxUploadMb: z.number().int(),
});

@Injectable()
export class WalletTopupsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  private get limits() {
    return this.settings.get('walletTopup');
  }

  /** The floor, the window, and where to send the money - so the screen states them before anything is typed. */
  async terms(): Promise<z.infer<typeof topupTermsSchema>> {
    const [limits, billing, uploads] = await Promise.all([this.limits, this.settings.get('billing'), this.settings.get('uploads')]);
    const bank = { bankName: billing.bank.bankName, accountName: billing.bank.accountName, iban: billing.bank.iban };
    return {
      minimumAmount: limits.minimumAmount,
      currency: limits.currency,
      staleAfterHours: limits.staleAfterHours,
      bank,
      instapay: billing.instapay.trim() ? billing.instapay.trim() : null,
      wallets: billing.wallets,
      maxUploadMb: uploads.maxUploadMb,
      // The panel asks which methods it may draw, rather than inferring it from three fields and getting one wrong.
      availableMethods: [
        ...(bank.iban.trim() ? (['BANK_TRANSFER'] as const) : []),
        ...(billing.instapay.trim() ? (['INSTAPAY'] as const) : []),
        ...(billing.wallets.length > 0 ? (['DIGITAL_WALLET'] as const) : []),
      ],
    };
  }

  /**
   * The brand's own key prefix. A receipt key is checked against it, because the key is not a permission: an
   * admin opens whatever key the row carries, so a row pointing at another brand's object would hand it over.
   */
  private keyBelongsToBrand(brandId: string, key: string) {
    return key.toLowerCase().startsWith(`brands/${brandId.toLowerCase()}/receipt/`);
  }

  private async reference(): Promise<string> {
    // Short enough to read down a phone, unique by the index rather than by hope: the insert is what proves it.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = `TOP-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const [clash] = await this.db
        .select({ id: schema.walletTopups.id })
        .from(schema.walletTopups)
        .where(eq(schema.walletTopups.reference, candidate));
      if (!clash) return candidate;
    }
    throw new ConflictException({ code: 'TOPUP_REFERENCE_UNAVAILABLE', message: 'تعذّر توليد رقم مرجعي، جرّب تاني' });
  }

  private stale(limits: { staleAfterHours: number }, row: { status: string; submittedAt: Date }) {
    if (row.status !== 'SUBMITTED') return false;
    const age = Date.now() - new Date(row.submittedAt).getTime();
    return age > limits.staleAfterHours * 3600 * 1000;
  }

  async create(brandId: string, userId: string | null, input: z.infer<typeof createTopupSchema>) {
    const limits = await this.limits;
    // The rails decide the currency. A bank transfer to an Egyptian account, InstaPay and the mobile wallets all
    // settle in one currency, and there is no card or PSP behind any of them, so a row in another currency can never
    // be paid. Refusing it here matters for what comes after: `confirm` writes the ledger entry in the row's own
    // currency, so confirming one would credit a balance in money nobody sent.
    if (input.currency !== limits.currency) {
      throw new BadRequestException({
        code: 'TOPUP_CURRENCY_UNSUPPORTED',
        message: `الشحن بيتم بـ ${limits.currency} بس، لأن كل طرق الاستلام بتحوّل بـ ${limits.currency}`,
        currency: input.currency,
        // Named rather than implied: an operator reading a refusal needs to know what to do next, not only that they
        // were wrong.
        acceptedCurrencies: [limits.currency],
      });
    }
    // With the currency pinned to the platform's own, the floor and the amount are in the same unit and the
    // comparison means what it says. It did not before: an amount in another currency was weighed against an EGP
    // floor, and the refusal printed the caller's currency beside the platform's floor.
    if (input.amount < limits.minimumAmount) {
      throw new BadRequestException({
        code: 'TOPUP_BELOW_MINIMUM',
        message: `أقل مبلغ للشحن ${limits.minimumAmount} ${limits.currency}`,
        minimumAmount: limits.minimumAmount,
        currency: limits.currency,
      });
    }
    // A method with no destination is a method nobody can complete: it would take a receipt for money the brand was
    // never told where to send. Refused here rather than hidden in the panel, because a screen is not the only
    // caller and the rule belongs where the row is written.
    const terms = await this.terms();
    if (!terms.availableMethods.includes(input.method)) {
      throw new ConflictException({
        code: 'TOPUP_METHOD_UNAVAILABLE',
        message:
          input.method === 'INSTAPAY'
            ? 'التحويل عبر إنستاباي مش متاح لحد ما تُضاف بيانات الاستلام'
            : input.method === 'DIGITAL_WALLET'
              ? 'التحويل عبر محفظة إلكترونية مش متاح لحد ما تُضاف أرقام المحافظ'
              : 'التحويل البنكي مش متاح لحد ما تُضاف بيانات الحساب',
        method: input.method,
        availableMethods: terms.availableMethods,
      });
    }
    if (!this.keyBelongsToBrand(brandId, input.receiptKey)) {
      throw new BadRequestException({ code: 'TOPUP_RECEIPT_NOT_YOURS', message: 'الإيصال لازم يكون مرفوع من حساب البراند' });
    }
    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId));
    if (!brand) throw new NotFoundException({ code: 'BRAND_NOT_FOUND', message: 'البراند مش موجود' });
    const reference = await this.reference();
    const [row] = await this.db
      .insert(schema.walletTopups)
      .values({
        brandId,
        amount: input.amount,
        currency: input.currency,
        method: input.method,
        reference,
        instapayAddress: input.instapayAddress ?? null,
        walletProvider: input.walletProvider ?? null,
        walletPhone: input.walletPhone ?? null,
        receiptKey: input.receiptKey,
        status: 'SUBMITTED',
        submittedByUserId: userId,
      })
      .returning();
    await recordAudit(this.db as any, {
      scope: 'BRAND',
      // A brand-scoped audit row must name its organisation, which the database enforces rather than trusting
      // the caller to remember.
      organizationId: brand.organizationId,
      actorUserId: userId,
      action: 'WALLET_TOPUP_SUBMITTED',
      subjectKind: 'BRAND',
      subjectId: brandId,
      from: {},
      to: { topupId: row!.id, amount: row!.amount, currency: row!.currency, reference: row!.reference },
      metadata: { method: row!.method },
    });
    return this.shape(row!, limits);
  }

  async list(brandId: string) {
    const limits = await this.limits;
    const rows = await this.db
      .select()
      .from(schema.walletTopups)
      .where(eq(schema.walletTopups.brandId, brandId))
      .orderBy(desc(schema.walletTopups.submittedAt));
    return { items: rows.map((row) => this.shape(row, limits)) };
  }

  async queue() {
    const limits = await this.limits;
    const rows = await this.db
      .select({
        topup: schema.walletTopups,
        brandName: schema.brands.name,
        decidedByName: schema.users.fullName,
      })
      .from(schema.walletTopups)
      .innerJoin(schema.brands, eq(schema.brands.id, schema.walletTopups.brandId))
      .leftJoin(schema.users, eq(schema.users.id, schema.walletTopups.decidedByUserId))
      .orderBy(desc(schema.walletTopups.submittedAt));
    return {
      items: rows.map((row) => ({
        ...this.shape(row.topup, limits),
        brandId: row.topup.brandId,
        brandName: row.brandName,
        statementReference: row.topup.statementReference,
        decidedByName: row.decidedByName,
      })),
    };
  }

  /** A short-lived link to the receipt, for the person deciding. The same door campaign receipts use. */
  async receipt(id: string) {
    const [row] = await this.db
      .select({ receiptKey: schema.walletTopups.receiptKey })
      .from(schema.walletTopups)
      .where(eq(schema.walletTopups.id, id));
    if (!row) throw new NotFoundException({ code: 'TOPUP_NOT_FOUND', message: 'مفيش شحن بالرقم ده' });
    const link = await this.storage.download(row.receiptKey);
    return { url: link.url, expiresAt: typeof link.expiresAt === 'number' ? link.expiresAt : null };
  }

  /**
   * The money is in the account and a person checked it: write the one credit and flip the state, together.
   *
   * The claim comes first (`WHERE status = 'SUBMITTED'`), so a second press finds nothing to claim and answers a
   * conflict instead of crediting twice; the partial unique index on `topup_id` is the second line of defence,
   * and if it ever fires the whole transaction rolls back and the claim is undone.
   */
  async confirm(id: string, adminUserId: string, input: z.infer<typeof confirmTopupSchema>) {
    return this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(schema.walletTopups)
        .set({
          status: 'CONFIRMED',
          decidedByUserId: adminUserId,
          decidedAt: new Date(),
          statementReference: input.statementReference ?? null,
          updatedAt: new Date(),
        })
        .where(and(eq(schema.walletTopups.id, id), eq(schema.walletTopups.status, 'SUBMITTED')))
        .returning();
      if (!claimed) throw new ConflictException({ code: 'TOPUP_NOT_PENDING', message: 'الشحن ده اتحسم خلاص' });

      const [entry] = await tx
        .insert(schema.brandLedgerEntries)
        .values({
          brandId: claimed.brandId,
          currency: claimed.currency,
          kind: 'TRANSFER_IN',
          amount: claimed.amount,
          topupId: claimed.id,
          reason: `شحن رصيد — ${claimed.reference}`,
          externalRef: input.statementReference ?? null,
          actorUserId: adminUserId,
        })
        .onConflictDoNothing()
        .returning();
      if (!entry) throw new ConflictException({ code: 'TOPUP_ALREADY_CREDITED', message: 'الرصيد اتضاف للشحن ده قبل كده' });

      const [done] = await tx
        .update(schema.walletTopups)
        .set({ ledgerEntryId: entry.id, updatedAt: new Date() })
        .where(eq(schema.walletTopups.id, claimed.id))
        .returning();

      await recordAudit(tx as any, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'WALLET_TOPUP_CONFIRMED',
        subjectKind: 'BRAND',
        subjectId: claimed.brandId,
        from: { status: 'SUBMITTED' },
        to: { status: 'CONFIRMED', amount: claimed.amount, currency: claimed.currency, ledgerEntryId: entry.id },
        metadata: { topupId: claimed.id, statementReference: input.statementReference ?? null },
      });
      return done ?? claimed;
    });
  }

  /**
   * Refused, with the reason the brand will read. No ledger row is written, so nothing has to be reversed: the
   * wallet never contained this money, and a cancellation is the state saying so.
   */
  async cancel(id: string, adminUserId: string, input: z.infer<typeof cancelTopupSchema>) {
    const [row] = await this.db
      .update(schema.walletTopups)
      .set({
        status: 'CANCELLED',
        decidedByUserId: adminUserId,
        decidedAt: new Date(),
        cancelReason: input.reason,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.walletTopups.id, id), eq(schema.walletTopups.status, 'SUBMITTED')))
      .returning();
    if (!row) throw new ConflictException({ code: 'TOPUP_NOT_PENDING', message: 'الشحن ده اتحسم خلاص' });
    await recordAudit(this.db as any, {
      scope: 'PLATFORM',
      actorUserId: adminUserId,
      action: 'WALLET_TOPUP_CANCELLED',
      subjectKind: 'BRAND',
      subjectId: row.brandId,
      from: { status: 'SUBMITTED' },
      to: { status: 'CANCELLED', reason: input.reason },
      metadata: { topupId: row.id },
    });
    return row;
  }

  private shape(
    row: typeof schema.walletTopups.$inferSelect,
    limits: { staleAfterHours: number },
  ): z.infer<typeof topupSchema> {
    return {
      id: row.id,
      amount: row.amount,
      currency: row.currency,
      method: row.method,
      reference: row.reference,
      status: row.status,
      receiptKey: row.receiptKey,
      submittedAt: row.submittedAt,
      decidedAt: row.decidedAt,
      cancelReason: row.cancelReason,
      stale: this.stale(limits, { status: row.status, submittedAt: row.submittedAt }),
      ledgerEntryId: row.ledgerEntryId,
    };
  }
}
