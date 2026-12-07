import { hashPassword, verifyPassword } from '../src/common/password.js';

describe('password hashing', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const h = await hashPassword('s3cret-pass');
    expect(await verifyPassword('s3cret-pass', h)).toBe(true);
    expect(await verifyPassword('other', h)).toBe(false);
  });
  it('rejects malformed hashes', async () => {
    expect(await verifyPassword('x', 'plain')).toBe(false);
  });
});
