// Synthetic settings shared by the database and app fixtures.
process.env.JWT_SECRET = 'test-secret-test-secret-123';
// The WhatsApp seal key is its own secret, so the tests set their own too.
process.env.WHATSAPP_CREDENTIAL_KEY = 'test-whatsapp-credential-key-0123456789';
process.env.DATABASE_URL = 'postgres://unused';
process.env.S3_ENDPOINT = 'https://r2.test.example';
process.env.S3_BUCKET = 'test-bucket';
process.env.S3_ACCESS_KEY = 'test-key';
process.env.S3_SECRET_KEY = 'test-secret';
// The seed reads its password from the environment; tests supply their own, never the published one.
process.env.SEED_DEMO_PASSWORD = 'test-seed-password-1';
