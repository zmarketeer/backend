import { writeLine } from '../common/json-logger.js';
/**
 * Closes the campaigns whose end date has passed, so their release does not wait for a person.
 *
 * Runs as its own process from the api image (a Coolify scheduled task), the same way the nightly backup
 * does. The work itself lives in `CampaignsService.closeDueCampaigns`, which takes the same path a brand's
 * own close takes - one implementation, so a scheduled close and a manual one cannot disagree about what a
 * release is.
 *
 * Safe to run as often as anybody likes: a campaign that is already closed is not picked up, the release
 * refuses to release twice, and a campaign whose end date passed before the first run is closed on that run.
 *
 *   node dist/scripts/close-campaigns.js
 *
 * A campaign that cannot close does not stop the others; each failure is printed and the process exits
 * non-zero, so a broken close is visible rather than a green run over nothing.
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { CampaignsService } from '../modules/campaigns/campaigns.service.js';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule.forRoot({} as never), { logger: ['error', 'warn'] });
  try {
    const campaigns = app.get(CampaignsService);
    const result = await campaigns.closeDueCampaigns();
    writeLine('zmarketeer-close-campaigns', 'INFO', 'campaigns closed', {
      at: new Date().toISOString(),
      closed: result.closed.length,
      ids: result.closed,
      failed: result.failed,
    });
    if (result.failed.length) process.exitCode = 1;
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  writeLine('zmarketeer-close-campaigns', 'ERROR', error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
