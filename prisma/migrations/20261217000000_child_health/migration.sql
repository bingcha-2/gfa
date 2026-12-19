ALTER TABLE "AgentAccount" ADD COLUMN "health" JSONB;
-- A probe belongs to a specific Google identity and authorization.
CREATE FUNCTION reset_child_health() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."loginEmail" IS DISTINCT FROM NEW."loginEmail" OR OLD."refreshToken" IS DISTINCT FROM NEW."refreshToken" THEN
    NEW.health := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reset_child_health BEFORE UPDATE OF "loginEmail","refreshToken" ON "AgentAccount"
FOR EACH ROW EXECUTE FUNCTION reset_child_health();
