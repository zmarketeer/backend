-- Tax is a per-country setting with no platform-wide default: a country nobody has set a rate for is
-- null, which a screen reads as "not set" rather than as zero. Basis points, so 14% is 1400.
ALTER TABLE "countries" ADD COLUMN "tax_rate_bp" integer;
