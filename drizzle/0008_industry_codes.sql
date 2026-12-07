-- The sector column is a code from the platform list, but some rows were written with the Arabic
-- label instead, so a lookup by code found nothing and the screen could not preselect the sector.
-- Normalise the rows that hold a label; the list itself lives in platform settings.
UPDATE "brands" SET "industry" = 'FURNITURE_HOME' WHERE "industry" = 'أثاث ومنزل';--> statement-breakpoint
UPDATE "brands" SET "industry" = 'FOOD_BEVERAGE' WHERE "industry" = 'أغذية ومشروبات';--> statement-breakpoint
UPDATE "brands" SET "industry" = 'BEAUTY_CARE' WHERE "industry" = 'تجميل وعناية';
