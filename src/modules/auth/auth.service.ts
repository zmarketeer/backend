import { ConflictException, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { randomToken, sha256 } from '../../common/crypto.js';
import { hashPassword, verifyPassword } from '../../common/password.js';
import { loadConfig } from '../../config.js';
import { DB, schema, type Db } from '../../db/db.js';
import { BrandsService } from '../brands/brands.service.js';

export const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().min(1),
  organizationName: z.string().min(1),
  // Optional: an institution signs up with its own name, and its first brand takes that name.
  brandName: z.string().min(1).optional(),
  countryCode: z.string().length(2).default('EG'),
  // Kept loose on purpose: the same number is stored in several formats across the two countries.
  mobile: z.string().min(6).max(24).optional(),
});
export const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });
export const refreshSchema = z.object({ refreshToken: z.string().min(1) });

/** The wire shape of a signed-in session. Never built from the user row: passwordHash stays home. */
export const tokenPairSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  // A bounded integer with a realistic example: unbounded renders as 9007199254740991 and
  // bounded-but-exampleless renders as the ceiling, both of which read like a bug in the docs.
  expiresIn: z.number().int().min(0).max(31_536_000).meta({ examples: [900] }),
});

export const signupResponseSchema = tokenPairSchema.extend({ brandId: z.string().uuid() });

export const currentUserSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'INFLUENCER', 'PLATFORM_ADMIN']),
  email: z.string().email(),
  fullName: z.string(),
  mobile: z.string().nullable(),
});
export const updateMeSchema = z
  .object({
    fullName: z.string().trim().min(1).max(120).optional(),
    // Spaces are stripped before the check, so "+20 100 000 0000" is accepted and stored without
    // them; the leading + is kept so the country code survives.
    mobile: z
      .preprocess(
        (value) => (typeof value === 'string' ? value.replace(/\s+/g, '') : value),
        z.string().regex(/^\+?[0-9]{8,15}$/, 'mobile must be digits, optionally with a leading +').nullable(),
      )
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update' });

export type SignupInput = z.infer<typeof signupSchema>;



@Injectable()
export class AuthService {
  private readonly cfg = loadConfig();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly jwt: JwtService,
    private readonly brands: BrandsService,
  ) {}

  /**
   * The signed-in person's own record. The token carries the id and the role only, so the account
   * screen reads the name, email and mobile from here rather than printing a dash for its own user.
   */
  async profile(userId: string) {
    const [row] = await this.db
      .select({ id: schema.users.id, role: schema.users.role, email: schema.users.email, fullName: schema.users.fullName, mobile: schema.users.mobile })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!row) throw new NotFoundException('User not found');
    return row;
  }

  /** A person may change their own name and mobile. The email is the login and stays put. */
  async updateOwnProfile(userId: string, input: { fullName?: string; mobile?: string | null }) {
    const [row] = await this.db
      .update(schema.users)
      .set({
        ...(input.fullName !== undefined ? { fullName: input.fullName.trim() } : {}),
        ...(input.mobile !== undefined ? { mobile: input.mobile?.replace(/\s+/g, '') || null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id, role: schema.users.role, email: schema.users.email, fullName: schema.users.fullName, mobile: schema.users.mobile });
    if (!row) throw new NotFoundException('User not found');
    return row;
  }

  /** Self-serve brand signup: user, organization, brand and the default branch. */
  async signup(input: SignupInput) {
    const [existing] = await this.db.select({ id: schema.users.id }).from(schema.users).where(sql`lower(${schema.users.email}) = lower(${input.email})`);
    if (existing) throw new ConflictException('Email already registered');

    const passwordHash = await hashPassword(input.password);
    const created = await this.db.transaction(async (tx) => {
      const [user] = await tx.insert(schema.users).values({ email: input.email, passwordHash, fullName: input.fullName, mobile: input.mobile ?? null, role: 'ORG_OWNER' }).returning();
      const [org] = await tx.insert(schema.organizations).values({ name: input.organizationName, ownerUserId: user.id }).returning();
      // The default is applied here, before the brand row is written, so a caller that sends only the
      // institution name still gets a brand with a real name rather than an empty one.
      const brand = await this.brands.createBrandWithDefaultBranch(tx as unknown as Db, { organizationId: org.id, name: input.brandName ?? input.organizationName, countryCode: input.countryCode });
      await tx.insert(schema.brandMembers).values({ userId: user.id, brandId: brand.id, role: 'ORG_OWNER' });
      return { user, brandId: brand.id };
    });
    return { ...(await this.issueTokens(created.user.id, created.user.role)), brandId: created.brandId };
  }

  async login(email: string, password: string) {
    const [user] = await this.db.select().from(schema.users).where(sql`lower(${schema.users.email}) = lower(${email})`);
    if (!user || !user.isActive || !(await verifyPassword(password, user.passwordHash))) throw new UnauthorizedException('Invalid credentials');
    return this.issueTokens(user.id, user.role);
  }

  async refresh(refreshToken: string) {
    const tokenHash = sha256(refreshToken);
    const [row] = await this.db
      .select()
      .from(schema.refreshTokens)
      .where(and(eq(schema.refreshTokens.tokenHash, tokenHash), isNull(schema.refreshTokens.revokedAt)));
    if (!row || row.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');
    await this.db.update(schema.refreshTokens).set({ revokedAt: new Date() }).where(eq(schema.refreshTokens.id, row.id));
    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, row.userId));
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid refresh token');
    return this.issueTokens(user.id, user.role);
  }

  /** Issues an access/refresh pair. Public so invite acceptance can sign the user in. */
  async issueTokens(userId: string, role: string) {
    const accessToken = await this.jwt.signAsync({ sub: userId, role }, { expiresIn: this.cfg.JWT_ACCESS_TTL_SECONDS });
    const refreshToken = randomToken();
    await this.db.insert(schema.refreshTokens).values({
      userId,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + this.cfg.JWT_REFRESH_TTL_SECONDS * 1000),
    });
    return { accessToken, refreshToken, expiresIn: this.cfg.JWT_ACCESS_TTL_SECONDS };
  }
}
