import { ConflictException } from '@nestjs/common';
import { linearForecast } from '../src/modules/influencers/forecast.js';
import { objectUrl, presignUrl } from '../src/modules/storage/presign.js';
import { assertCampaignTransition, assertInvitationTransition } from '../src/modules/campaigns/state.js';

describe('forecast', () => {
  it('projects a rising series upward', () => {
    const points = Array.from({ length: 15 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, followers: 1000 + i * 100 }));
    const forecast = linearForecast(points, 7);
    expect(forecast).toHaveLength(7);
    expect(forecast[0].followers).toBeGreaterThan(points[points.length - 1].followers);
    expect(forecast[6].followers).toBeGreaterThan(forecast[0].followers);
  });

  it('returns nothing with fewer than two points', () => {
    expect(linearForecast([{ day: '2026-12-01', followers: 10 }])).toEqual([]);
    expect(linearForecast([])).toEqual([]);
  });

  it('flattens a flat series instead of inventing growth', () => {
    const points = Array.from({ length: 5 }, (_, i) => ({ day: `2026-11-0${i + 1}`, followers: 500 }));
    expect(linearForecast(points, 3).every((p) => p.followers === 500)).toBe(true);
  });
});

describe('presigned uploads', () => {
  const cfg = { endpoint: 'https://s3.example.com', region: 'auto', bucket: 'bucket', accessKey: 'AKIA', secretKey: 'secret' };

  it('signs a path-style PUT with an expiry', () => {
    const result = presignUrl(cfg, 'PUT', 'brands/a/coverage/file.jpg', 900, new Date('2026-12-07T08:00:00Z'));
    expect(result.url).toContain('/bucket/brands/a/coverage/file.jpg?');
    expect(result.url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(result.url).toContain('X-Amz-Expires=900');
    expect(result.url).toMatch(/X-Amz-Signature=[0-9a-f]{64}$/);
    expect(result.method).toBe('PUT');
  });

  it('changes the signature with the method and the key', () => {
    const put = presignUrl(cfg, 'PUT', 'a.jpg').url;
    const get = presignUrl(cfg, 'GET', 'a.jpg').url;
    const other = presignUrl(cfg, 'PUT', 'b.jpg').url;
    const signature = (u: string) => u.split('X-Amz-Signature=')[1];
    expect(signature(put)).not.toBe(signature(get));
    expect(signature(put)).not.toBe(signature(other));
  });
});

describe('object urls', () => {
  it('has no public url without a public host', () => {
    expect(objectUrl({ publicBaseUrl: '' }, 'brands/a/file.jpg')).toBeNull();
    expect(objectUrl({ publicBaseUrl: undefined }, 'brands/a/file.jpg')).toBeNull();
  });

  it('joins the public host and the key without doubling the slash', () => {
    expect(objectUrl({ publicBaseUrl: 'https://cdn.example.com/' }, 'brands/a/file.jpg')).toBe(
      'https://cdn.example.com/brands/a/file.jpg',
    );
  });

  it('encodes a key that carries spaces', () => {
    expect(objectUrl({ publicBaseUrl: 'https://cdn.example.com' }, 'brands/a/story cover.jpg')).toBe(
      'https://cdn.example.com/brands/a/story%20cover.jpg',
    );
  });
});

describe('state machines', () => {
  it('refuses illegal campaign moves', () => {
    expect(() => assertCampaignTransition('DRAFT', 'COMPLETED')).toThrow(ConflictException);
    expect(() => assertCampaignTransition('COMPLETED', 'ACTIVE')).toThrow(ConflictException);
    // A draft goes to approval, never straight to active: activation is what payment buys.
    expect(() => assertCampaignTransition('DRAFT', 'ACTIVE')).toThrow(ConflictException);
    expect(() => assertCampaignTransition('DRAFT', 'AWAITING_APPROVAL')).not.toThrow();
  });

  it('refuses skipping invitation steps', () => {
    expect(() => assertInvitationTransition('PENDING', 'CHECKED_IN')).toThrow(ConflictException);
    expect(() => assertInvitationTransition('CHECKED_IN', 'VISIT_BOOKED')).toThrow(ConflictException);
    expect(() => assertInvitationTransition('VISIT_BOOKED', 'CHECKED_IN')).not.toThrow();
  });

  it('only activates a campaign through approval and payment', () => {
    expect(() => assertCampaignTransition('AWAITING_APPROVAL', 'ACTIVE')).toThrow(ConflictException);
    expect(() => assertCampaignTransition('AWAITING_APPROVAL', 'AWAITING_PAYMENT')).not.toThrow();
    expect(() => assertCampaignTransition('AWAITING_PAYMENT', 'ACTIVE')).not.toThrow();
    expect(() => assertCampaignTransition('AWAITING_PAYMENT', 'PAUSED')).toThrow(ConflictException);
    expect(() => assertCampaignTransition('PAUSED', 'AWAITING_PAYMENT')).toThrow(ConflictException);
  });

  it('prices an offer before it can be booked, and publishes before completing', () => {
    expect(() => assertInvitationTransition('ACCEPTED', 'PRICED')).not.toThrow();
    expect(() => assertInvitationTransition('PENDING', 'PRICED')).toThrow(ConflictException);
    expect(() => assertInvitationTransition('CONTENT_SUBMITTED', 'COMPLETED')).toThrow(ConflictException);
    expect(() => assertInvitationTransition('CONTENT_SUBMITTED', 'PUBLISHED')).not.toThrow();
    expect(() => assertInvitationTransition('PUBLISHED', 'COMPLETED')).not.toThrow();
  });
});
