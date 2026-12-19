-- Existing children have no pending check. A new import waits for its own RT.
ALTER TABLE "AgentAccount"
  ADD COLUMN "autoCheckAt" TIMESTAMP(3),
  ADD COLUMN "autoCheckGroup" TEXT,
  ADD COLUMN "autoCheckNote" TEXT;
CREATE INDEX "AgentAccount_autoCheckAt_idx" ON "AgentAccount"("autoCheckAt");

-- Some joins are confirmed by the roster before the worker commits the binding.
-- Both paths share one marker, cleared on leaving, so retries do not re-probe.
CREATE FUNCTION queue_child_binding_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."familyGroupId" IS DISTINCT FROM OLD."familyGroupId" AND NEW."familyGroupId" IS NOT NULL
     AND NEW."autoCheckGroup" IS DISTINCT FROM NEW."familyGroupId" AND NOT NEW.banned
     AND EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=NEW."familyGroupId"
                 AND lower(m.email)=lower(NEW."loginEmail") AND m.status='ACTIVE') THEN
    NEW."autoCheckGroup" := NEW."familyGroupId";
    NEW."autoCheckAt" := timezone('UTC', clock_timestamp()) + interval '5 seconds';
    NEW."autoCheckNote" := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER queue_child_binding_check BEFORE UPDATE OF "familyGroupId" ON "AgentAccount"
FOR EACH ROW EXECUTE FUNCTION queue_child_binding_check();

CREATE FUNCTION queue_child_roster_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status='ACTIVE' AND NEW.status<>'ACTIVE' THEN
    UPDATE "AgentAccount" SET "autoCheckGroup"=NULL, "autoCheckAt"=NULL, "autoCheckNote"=NULL
      WHERE lower("loginEmail")=lower(OLD.email) AND "autoCheckGroup"=OLD."familyGroupId";
  ELSIF OLD.status='PENDING' AND NEW.status='ACTIVE' THEN
    UPDATE "AgentAccount" SET "autoCheckGroup"=NEW."familyGroupId",
      "autoCheckAt"=timezone('UTC', clock_timestamp()) + interval '5 seconds', "autoCheckNote"=NULL
      WHERE lower("loginEmail")=lower(NEW.email) AND NOT banned
        AND "autoCheckGroup" IS DISTINCT FROM NEW."familyGroupId";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER queue_child_roster_check AFTER UPDATE OF status ON "FamilyMember"
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION queue_child_roster_check();
