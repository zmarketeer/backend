import type { Capability, Platform } from '../capabilities.js';
import type { NormalizedCoverageMetrics, NormalizedPostContent, NormalizedProfile, ProviderResult, SocialProvider } from './contract.js';
import { providerOk } from './contract.js';

/**
 * Fake providers, and the fence around them (WORK.md items 38-39).
 *
 * Everything left in this block needs a real provider to be exercised, and the real one waits on an account. The
 * answer is fakes - and a fake is one step from the exact failure this lane was caught on: a number that moved
 * because a job moved it. A mock that can satisfy a test asserting a real provider works is worse than no mock,
 * because it turns an untested path green.
 *
 * So the fence is built from three things, and none of them is a comment:
 *
 * 1. **A mock is a strategy of its own.** `strategy: 'mock'` is not `scraper`, `official_api` or `manual`, so the
 *    provenance a caller reads back can never say a real route served a fact when a fake did. A test that asserts
 *    "the scraper answered" fails on a mock instead of passing quietly.
 * 2. **The registry refuses a mock unless the switch is on**, and refuses it in production whatever the switch
 *    says. An invented follower count must not reach a brand, and a deployment is where that would happen.
 * 3. **The switch is read once, by name.** `SCRAPER_USE_MOCKS` is the only way in, and it is read where the
 *    providers are built, not somewhere a caller can pass a flag through.
 */
export const MOCK_SWITCH = 'SCRAPER_USE_MOCKS';

/** The strategies that mean a real platform answered. A mock is deliberately absent. */
export const REAL_STRATEGIES = ['official_api', 'scraper', 'manual'] as const;

/**
 * Whether this process may serve invented facts.
 *
 * Off unless `SCRAPER_USE_MOCKS` is exactly `true`, and never in production: a mock in a deployment would hand a
 * brand a follower count nobody measured, which is the failure the whole lane exists to stop.
 */
export function mocksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === 'production') return false;
  return env[MOCK_SWITCH] === 'true';
}

/** Why a mock may not be registered, in a sentence that names the switch and the environment. */
export function mockRefusalReason(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NODE_ENV === 'production') {
    return `A mock provider cannot be registered in production: an invented fact would reach a brand. ${MOCK_SWITCH} does not override this.`;
  }
  return `A mock provider was registered while ${MOCK_SWITCH} is not 'true'.`;
}

/**
 * What a mock answers, per platform.
 *
 * Everything is optional and anything absent refuses as UNSUPPORTED, so a test says only what the case needs and
 * a capability nobody configured cannot accidentally answer.
 */
export type MockFacts = {
  profile?: NormalizedProfile;
  coverageMetrics?: NormalizedCoverageMetrics;
  postContent?: NormalizedPostContent;
};

/**
 * A provider that answers what a test told it to, and says so in its own name.
 *
 * The strategy is `mock` and the name is `mock:<platform>`, so every attempt a chain records, every `servedBy` a
 * caller reads, and every log line names the fake rather than a route that does not exist.
 */
export class MockSocialProvider implements SocialProvider {
  readonly strategy = 'mock' as const;
  readonly priority: number;
  readonly name: string;

  constructor(
    readonly platform: Platform,
    private readonly facts: MockFacts = {},
    priority = 100,
  ) {
    this.priority = priority;
    this.name = `mock:${platform}`;
  }

  capabilities(): readonly Capability[] {
    const held: Capability[] = [];
    if (this.facts.profile) held.push('PROFILE');
    if (this.facts.coverageMetrics) held.push('ENGAGEMENT');
    if (this.facts.postContent) held.push('POST_CONTENT');
    return held;
  }

  async fetchProfile(): Promise<ProviderResult<NormalizedProfile>> {
    if (!this.facts.profile) return { ok: false, refusal: { type: 'UNSUPPORTED', reason: 'mock has no profile configured' } };
    return providerOk(this.facts.profile);
  }

  async fetchCoverageMetrics(): Promise<ProviderResult<NormalizedCoverageMetrics>> {
    if (!this.facts.coverageMetrics) {
      return { ok: false, refusal: { type: 'UNSUPPORTED', reason: 'mock has no coverage metrics configured' } };
    }
    return providerOk(this.facts.coverageMetrics);
  }

  async fetchPostContent(): Promise<ProviderResult<NormalizedPostContent>> {
    if (!this.facts.postContent) {
      return { ok: false, refusal: { type: 'UNSUPPORTED', reason: 'mock has no post content configured' } };
    }
    return providerOk(this.facts.postContent);
  }
}

/** The platforms the mocks cover, so a test can register one per platform without naming a literal. */
export const MOCK_PLATFORMS = ['INSTAGRAM', 'TIKTOK', 'YOUTUBE'] as const;
