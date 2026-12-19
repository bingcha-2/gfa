-- A new authorization needs its own probe even when group membership is unchanged.
-- Reuse the pending import/join check so one authorization is probed only once.
CREATE FUNCTION queue_child_rt_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.banned AND NULLIF(btrim(NEW."refreshToken"), '') IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW."refreshToken" IS DISTINCT FROM OLD."refreshToken") THEN
    NEW."autoCheckAt" := COALESCE(NEW."autoCheckAt", timezone('UTC', clock_timestamp()));
    NEW."autoCheckNote" := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER queue_child_rt_check BEFORE INSERT OR UPDATE OF "refreshToken" ON "AgentAccount"
FOR EACH ROW EXECUTE FUNCTION queue_child_rt_check();
