ALTER TABLE "Task" ADD COLUMN stage text, ADD COLUMN "seatEmail" text;
CREATE INDEX "Task_status_updatedAt_idx" ON "Task"(status,"updatedAt");
CREATE INDEX "Task_familyGroupId_seatEmail_idx" ON "Task"("familyGroupId","seatEmail");
CREATE INDEX "Task_createdAt_id_idx" ON "Task"("createdAt",id);

-- Serialize admission with roster refreshes. A reservation belongs to the task
-- and survives process death. A visible invitation already occupies its seat.
CREATE UNIQUE INDEX task_one_live_seat ON "Task"(lower("seatEmail"))
 WHERE "seatEmail" IS NOT NULL AND status IN ('PENDING','RUNNING','FAILED_RETRYABLE','MANUAL_REVIEW');
CREATE FUNCTION family_admit() RETURNS trigger LANGUAGE plpgsql AS $$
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
       WHERE id=gid AND NOT EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=gid AND lower(m.email)=lower(target) AND m.status IN ('ACTIVE','PENDING'));
   END IF;
 END IF;
 IF needed AND (NOT held OR OLD."familyGroupId" IS DISTINCT FROM NEW."familyGroupId") THEN
   gid := NEW."familyGroupId"; target := NEW."seatEmail";
   PERFORM 1 FROM "FamilyGroup" WHERE id=gid AND status <> 'DISABLED' FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'FAMILY_DISABLED'; END IF;
   IF NOT EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=gid AND lower(m.email)=lower(target) AND m.status IN ('ACTIVE','PENDING')) THEN
     UPDATE "FamilyGroup" SET "availableSlots"="availableSlots"-1 WHERE id=gid AND "availableSlots">0;
     IF NOT FOUND THEN RAISE EXCEPTION 'FAMILY_FULL'; END IF;
   END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER family_task_seat BEFORE INSERT OR DELETE OR UPDATE OF status,"familyGroupId","seatEmail" ON "Task" FOR EACH ROW EXECUTE FUNCTION family_admit();

CREATE FUNCTION family_clamp_slots() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE outstanding integer;
BEGIN
 SELECT count(*) INTO outstanding FROM "Task" t WHERE t."familyGroupId"=NEW.id AND t."seatEmail" IS NOT NULL
   AND t.status IN ('PENDING','RUNNING','FAILED_RETRYABLE','MANUAL_REVIEW')
   AND NOT EXISTS (SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=NEW.id AND lower(m.email)=lower(t."seatEmail") AND m.status IN ('ACTIVE','PENDING'));
 NEW."availableSlots":=least(NEW."availableSlots",greatest(0,least(5,NEW."maxMembers")-NEW."memberCount"-NEW."pendingInviteCount"-outstanding));
 RETURN NEW;
END $$;
CREATE TRIGGER family_preserve_seats BEFORE UPDATE OF "memberCount","pendingInviteCount","lastSyncedAt" ON "FamilyGroup" FOR EACH ROW EXECUTE FUNCTION family_clamp_slots();
