import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { eq, sql } from 'drizzle-orm';
import type { AuthUser, Role } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';

export const PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(PUBLIC_KEY, true);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    @Inject(DB) private readonly db: Db,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException();
    let payload: { sub: string; role: Role; ep?: number; bid?: string; br?: string };
    try {
      payload = await this.jwt.verifyAsync<{ sub: string; role: Role; ep?: number; bid?: string; br?: string }>(header.slice(7));
    } catch {
      throw new UnauthorizedException();
    }
    // A signature is not a session. The token also has to belong to the session the account is
    // currently in: a password change bumps the epoch, and every token issued under an older epoch is
    // refused here rather than living until it expires. Tokens minted before this column existed carry
    // no epoch and read as 0, which is where every account starts.
    const [user] = await this.db
      .select({ sessionEpoch: schema.users.sessionEpoch, isActive: schema.users.isActive })
      .from(schema.users)
      .where(eq(schema.users.id, payload.sub));
    if (!user || !user.isActive) throw new UnauthorizedException();
    if ((payload.ep ?? 0) !== user.sessionEpoch) throw new UnauthorizedException();
    // The same rule as login, on every request: a suspended organization's accounts stop working the
    // moment the switch moves, rather than when their access token happens to expire. One query, and
    // only for accounts that belong to an organization at all.
    const orgs = (await this.db.execute(sql`
      select
        exists (
          select 1 from organizations o
          where o.owner_user_id = ${payload.sub}::uuid
             or exists (select 1 from brand_members m join brands b on b.id = m.brand_id
                        where m.user_id = ${payload.sub}::uuid and b.organization_id = o.id)
        ) as "hasOrg",
        exists (
          select 1 from organizations o
          where o.is_active and (
            o.owner_user_id = ${payload.sub}::uuid
            or exists (select 1 from brand_members m join brands b on b.id = m.brand_id
                       where m.user_id = ${payload.sub}::uuid and b.organization_id = o.id)
          )
        ) as "hasActiveOrg"
    `)) as unknown as { rows?: { hasOrg: boolean; hasActiveOrg: boolean }[] };
    const orgRow = (orgs.rows ?? (orgs as unknown as { hasOrg: boolean; hasActiveOrg: boolean }[]))[0];
    if (orgRow?.hasOrg && !orgRow.hasActiveOrg) throw new UnauthorizedException();
    // The scope travels with the session, so a route that needs a brand reads it from here rather
    // than guessing the first brand of the organization.
    req.user = { id: payload.sub, role: payload.role, brandId: payload.bid, branchId: payload.br } satisfies AuthUser;
    return true;
  }
}
