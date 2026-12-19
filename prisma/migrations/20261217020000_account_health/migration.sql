ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "health" JSONB;
-- A probe belongs to a specific Google identity and authorization.
CREATE OR REPLACE FUNCTION reset_account_health() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."loginEmail" IS DISTINCT FROM NEW."loginEmail" OR OLD."refreshToken" IS DISTINCT FROM NEW."refreshToken" THEN
    NEW.health := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS reset_account_health ON "Account";
CREATE TRIGGER reset_account_health BEFORE UPDATE OF "loginEmail","refreshToken" ON "Account"
FOR EACH ROW EXECUTE FUNCTION reset_account_health();
