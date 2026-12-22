import type { SocialProvider } from './contract.js';
import { MOCK_PLATFORMS, MockSocialProvider, mocksEnabled } from './mock-provider.js';

/**
 * The provider list this process registers (WORK.md items 38-39).
 *
 * Empty is the honest answer in a normal deployment: the first real provider is the RapidAPI one, and it waits on an
 * account. With `SCRAPER_USE_MOCKS=true` in a non-production process, one mock per platform is registered instead, so
 * a screen or a local run can be exercised without a key.
 *
 * The worker deliberately does not use this. Its mocks are the fakes its own tests hand it, and nothing else: the
 * worker writes to the database, and an invented number that reaches a row is exactly the failure this path exists to
 * stop. A mock in the API process shows a fake on a screen; a mock in the worker would store one.
 */
export function createSocialProviders(env: NodeJS.ProcessEnv = process.env): SocialProvider[] {
  if (!mocksEnabled(env)) return [];
  return MOCK_PLATFORMS.map(
    (platform) =>
      new MockSocialProvider(platform, {
        // Round numbers on purpose. A mock that looked like a measurement would be read as one, and the only thing
        // separating this from the drift that was deleted from `metrics-snapshot` is that it says it is a mock.
        profile: {
          platform,
          handle: 'mock-handle',
          displayName: `Mock ${platform}`,
          bio: null,
          avatarUrl: null,
          followers: 1000,
          following: 100,
          posts: 10,
          verified: false,
          averageViews: 250,
          fetchedAt: new Date(),
        },
        coverageMetrics: {
          platform,
          postUrl: 'https://mock.invalid/post',
          views: 500,
          likes: 50,
          comments: 5,
          shares: 1,
          saves: 2,
          fetchedAt: new Date(),
        },
        // No post content on purpose: a mock post would let the archive write a snapshot of something that never
        // existed. A test that needs one supplies it itself, which is the only place an invented post belongs.
      }),
  );
}
