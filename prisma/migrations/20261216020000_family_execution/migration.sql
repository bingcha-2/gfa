ALTER TABLE "Task" ADD COLUMN "leaseId" text, ADD COLUMN "leaseUntil" timestamp(3), ADD COLUMN "replacesEmail" text;
CREATE UNIQUE INDEX task_one_exchange ON "Task"("familyGroupId",lower("replacesEmail")) WHERE "replacesEmail" IS NOT NULL AND status IN ('PENDING','RUNNING','FAILED_RETRYABLE','MANUAL_REVIEW');
CREATE TABLE "TaskExecution" (
 id serial PRIMARY KEY, "taskId" text NOT NULL REFERENCES "Task"(id) ON DELETE CASCADE,
 attempt integer NOT NULL, "workerId" text, status text NOT NULL,
 "startedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"finishedAt" timestamp(3),
 UNIQUE ("taskId",attempt));
CREATE TABLE "TaskStep" (
 id serial PRIMARY KEY, "executionId" integer NOT NULL REFERENCES "TaskExecution"(id) ON DELETE CASCADE,
 stage text NOT NULL, "startedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"finishedAt" timestamp(3));
CREATE INDEX "TaskStep_executionId_idx" ON "TaskStep"("executionId");
CREATE FUNCTION record_family_execution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE eid int;
BEGIN
 IF TG_OP='UPDATE' AND OLD.status='RUNNING' AND (NEW.status<>'RUNNING' OR NEW.attempt<>OLD.attempt) THEN
   UPDATE "TaskExecution" SET status=CASE WHEN NEW.status='RUNNING' THEN 'INTERRUPTED' ELSE NEW.status::text END,"finishedAt"=clock_timestamp()
    WHERE "taskId"=OLD.id AND attempt=OLD.attempt RETURNING id INTO eid;
   UPDATE "TaskStep" SET "finishedAt"=clock_timestamp() WHERE "executionId"=eid AND "finishedAt" IS NULL;
 END IF;
 IF NEW.status='RUNNING' AND (TG_OP='INSERT' OR OLD.status<>'RUNNING' OR NEW.attempt<>OLD.attempt OR NEW.stage IS DISTINCT FROM OLD.stage) THEN
   INSERT INTO "TaskExecution" ("taskId",attempt,"workerId",status) VALUES (NEW.id,NEW.attempt,NEW."workerId",'RUNNING')
     ON CONFLICT ("taskId",attempt) DO UPDATE SET status='RUNNING',"finishedAt"=NULL RETURNING id INTO eid;
   UPDATE "TaskStep" SET "finishedAt"=clock_timestamp() WHERE "executionId"=eid AND "finishedAt" IS NULL;
   INSERT INTO "TaskStep" ("executionId",stage) VALUES(eid,coalesce(NEW.stage,NEW.type::text));
 END IF;
 IF NEW.status<>'RUNNING' THEN NEW."leaseId":=NULL; NEW."leaseUntil":=NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER task_execution BEFORE UPDATE OF status,stage,attempt ON "Task" FOR EACH ROW EXECUTE FUNCTION record_family_execution();
CREATE TRIGGER task_execution_insert AFTER INSERT ON "Task" FOR EACH ROW EXECUTE FUNCTION record_family_execution();
CREATE OR REPLACE FUNCTION family_admit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE held boolean := false; needed boolean := false; gid text; target text;
BEGIN
 IF TG_OP <> 'INSERT' THEN
   held := OLD."seatEmail" IS NOT NULL AND OLD.status IN ('PENDING','RUNNING','FAILED_RETRYABLE','MANUAL_REVIEW');
 END IF;
 IF TG_OP <> 'DELETE' THEN
   needed := NEW."seatEmail" IS NOT NULL AND NEW.status IN ('PENDING','RUNNING','FAILED_RETRYABLE','MANUAL_REVIEW');
 END IF;
 IF held AND (NOT needed OR OLD."familyGroupId" IS DISTINCT FROM NEW."familyGroupId") THEN
   gid := OLD."familyGroupId"; target := OLD."seatEmail";
   IF TG_OP='DELETE' OR NEW.status IN ('FAILED_FINAL','CANCELLED') OR NEW."familyGroupId" IS DISTINCT FROM gid THEN
     UPDATE "FamilyGroup" SET "availableSlots"=least("availableSlots"+1,greatest(0,least(5,"maxMembers")-"memberCount"-"pendingInviteCount"))
       WHERE id=gid AND NOT EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=gid AND lower(m.email) IN (lower(target),lower(OLD."replacesEmail")) AND m.status IN ('ACTIVE','PENDING'));
   END IF;
 END IF;
 IF needed AND (NOT held OR OLD."familyGroupId" IS DISTINCT FROM NEW."familyGroupId") THEN
   gid := NEW."familyGroupId"; target := NEW."seatEmail";
   PERFORM 1 FROM "FamilyGroup" WHERE id=gid AND status <> 'DISABLED' FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'FAMILY_DISABLED'; END IF;
   IF NOT EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=gid AND lower(m.email) IN (lower(target),lower(NEW."replacesEmail")) AND m.status IN ('ACTIVE','PENDING')) THEN
     UPDATE "FamilyGroup" SET "availableSlots"="availableSlots"-1 WHERE id=gid AND "availableSlots">0;
     IF NOT FOUND THEN RAISE EXCEPTION 'FAMILY_FULL'; END IF;
   END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION family_clamp_slots() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE outstanding integer;
BEGIN
 SELECT count(*) INTO outstanding FROM "Task" t WHERE t."familyGroupId"=NEW.id AND t."seatEmail" IS NOT NULL
   AND t.status IN ('PENDING','RUNNING','FAILED_RETRYABLE','MANUAL_REVIEW')
   AND NOT EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=NEW.id AND lower(m.email) IN (lower(t."seatEmail"),lower(t."replacesEmail")) AND m.status IN ('ACTIVE','PENDING'));
 NEW."availableSlots":=least(NEW."availableSlots",greatest(0,least(5,NEW."maxMembers")-NEW."memberCount"-NEW."pendingInviteCount"-outstanding));
 RETURN NEW;
END $$;
CREATE FUNCTION transfer_progress() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE left_count int; sent int; removed int;
BEGIN
 IF NEW."transferBatchId" IS NULL OR NEW.type<>'AGENT_MIGRATE' THEN RETURN NEW; END IF;
 PERFORM 1 FROM "TransferBatch" WHERE id=NEW."transferBatchId" FOR UPDATE;
 SELECT count(*) FILTER (WHERE status IN ('PENDING','RUNNING','FAILED_RETRYABLE')),
        count(*) FILTER (WHERE status IN ('SUCCESS','INVITE_SENT')),
        count(*) FILTER (WHERE stage IN ('invite','commit','done'))
 INTO left_count,sent,removed FROM "Task" WHERE "transferBatchId"=NEW."transferBatchId";
 UPDATE "TransferBatch" SET "updatedAt"=clock_timestamp(),phase=(CASE
   WHEN left_count>0 THEN CASE WHEN removed>0 THEN 'INVITING' ELSE 'REMOVING' END
   WHEN sent="totalMembers" THEN 'COMPLETED' WHEN sent>0 THEN 'PARTIALLY_FAILED' ELSE 'FAILED' END)::"TransferPhase"
 WHERE id=NEW."transferBatchId";
 RETURN NEW;
END $$;
CREATE TRIGGER update_transfer_progress AFTER UPDATE OF status,stage ON "Task" FOR EACH ROW EXECUTE FUNCTION transfer_progress();
