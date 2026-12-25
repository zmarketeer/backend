import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * The five system workers, and the pool each one draws from.
 *
 * A worker is a job the platform runs on a schedule, and the job's own row already says which pools it may
 * spend from - that mapping existed with no route to read or change it, so a pool could be configured and
 * then nothing would use it. The five codes are the console's names for the jobs, and the mapping between
 * them is written here rather than stored, because a second copy in a table would be a second thing to keep
 * in step with the collectors that actually call these job names.
 *
 * A worker whose job row does not exist yet is not an error: it is a job nobody has assigned a pool to, and
 * the screen says unassigned rather than hiding the worker or inventing a pool for it.
 */
export const SCRAPING_WORKERS = [
  { code: 'instagram_profiles', label: 'ملفات إنستجرام', job: 'instagram-profile' },
  { code: 'tiktok_profiles', label: 'ملفات تيك توك', job: 'tiktok-profile' },
  { code: 'comments_sentiment', label: 'تحليل التعليقات', job: 'post-engagement' },
  { code: 'coverage_tracking', label: 'متابعة التغطيات', job: 'coverage-sync' },
  { code: 'brand_snapshots', label: 'لقطات العلامات', job: 'brand-snapshot' },
] as const;

export type ScrapingWorkerCode = (typeof SCRAPING_WORKERS)[number]['code'];

export type ScrapingWorkerView = {
  code: string;
  label: string;
  /** The collector job this worker runs, as the adapter asks for it by name. */
  job: string;
  poolId: string | null;
  poolName: string | null;
};

@Injectable()
export class ScrapingWorkersService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list(): Promise<ScrapingWorkerView[]> {
    const jobs = await this.db.select().from(schema.scrapingJobs);
    const pools = await this.db
      .select({ id: schema.scrapingPools.id, name: schema.scrapingPools.name })
      .from(schema.scrapingPools);
    const poolByName = new Map(pools.map((pool) => [pool.name, pool]));
    return SCRAPING_WORKERS.map((worker) => {
      const job = jobs.find((row) => row.name === worker.job);
      // The first pool in the job's list is the one it tries first, and the one the screen names. A job that
      // names several is a failover chain, which the pool screen shows in order rather than as one answer.
      const first = job?.pools?.[0] ? poolByName.get(job.pools[0]) : undefined;
      return {
        code: worker.code,
        label: worker.label,
        job: worker.job,
        poolId: first?.id ?? null,
        poolName: first?.name ?? null,
      };
    });
  }

  /**
   * Point a worker at one pool, or at none.
   *
   * Assigning replaces the job's pool list rather than appending: the screen offers one pool per worker, and
   * a chain that grew every time somebody saved would be a list nobody could read or intend.
   */
  async assign(code: string, poolId: string | null): Promise<ScrapingWorkerView> {
    const worker = SCRAPING_WORKERS.find((entry) => entry.code === code);
    if (!worker) throw new NotFoundException(`no scraping worker with code ${code}`);

    let poolName: string | null = null;
    if (poolId !== null) {
      const [pool] = await this.db
        .select({ id: schema.scrapingPools.id, name: schema.scrapingPools.name })
        .from(schema.scrapingPools)
        .where(eq(schema.scrapingPools.id, poolId));
      if (!pool) throw new BadRequestException('no scraping pool with that id');
      poolName = pool.name;
    }

    const pools = poolName === null ? [] : [poolName];
    const [existing] = await this.db
      .select({ id: schema.scrapingJobs.id })
      .from(schema.scrapingJobs)
      .where(eq(schema.scrapingJobs.name, worker.job));
    if (existing) {
      await this.db
        .update(schema.scrapingJobs)
        .set({ pools, updatedAt: new Date() })
        .where(eq(schema.scrapingJobs.id, existing.id));
    } else {
      // A worker nobody has ever assigned is a job with no row. Creating it here is what makes the first
      // assignment possible without a second door.
      await this.db.insert(schema.scrapingJobs).values({ name: worker.job, pools });
    }

    const [view] = await this.list();
    void view;
    return (await this.list()).find((entry) => entry.code === code)!;
  }
}
