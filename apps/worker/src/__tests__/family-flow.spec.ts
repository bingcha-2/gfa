import { it, expect, vi } from "vitest";
import { runFamilyFlow, type RosterState } from "../family-flow";
function fixture(stage = "check") {
  let source: RosterState = "ACTIVE",
    target: RosterState = "ABSENT";
  const f = {
    move: true,
    replace: false,
    stage,
    save: vi.fn(async (s: string) => {
      f.stage = s;
    }),
    roster: vi.fn(async (old: boolean): Promise<RosterState> => (old ? source : target)),
    remove: vi.fn(async () => {
      source = "REMOVED";
    }),
    invite: vi.fn(async () => {
      target = "PENDING";
    }),
    accept: vi.fn(async () => {
      target = "ACTIVE";
    }),
    commit: vi.fn(async () => {}),
  };
  return {
    f,
    setTarget: (s: RosterState) => {
      target = s;
    },
  };
}
it("resumes a partial move without removing twice", async () => {
  const { f } = fixture();
  f.invite.mockRejectedValueOnce(Error("network"));
  await expect(runFamilyFlow(f)).rejects.toThrow("network");
  expect(f.stage).toBe("invite");
  await runFamilyFlow(f);
  expect(f.remove).toHaveBeenCalledTimes(1);
  expect(f.commit).toHaveBeenCalledTimes(1);
});
it("uses observed invitation and membership after a lost confirmation", async () => {
  const { f, setTarget } = fixture("invite");
  setTarget("PENDING");
  f.accept.mockRejectedValueOnce(Error("lost response"));
  await expect(runFamilyFlow(f)).rejects.toThrow();
  setTarget("ACTIVE");
  await runFamilyFlow(f);
  expect(f.invite).not.toHaveBeenCalled();
  expect(f.accept).toHaveBeenCalledTimes(1);
  expect(f.commit).toHaveBeenCalledOnce();
});
it("does not exit if destination is already occupied", async () => {
  const { f, setTarget } = fixture();
  setTarget("PENDING");
  await expect(runFamilyFlow(f)).rejects.toThrow();
  expect(f.remove).not.toHaveBeenCalled();
});
it("only verifies a completed replacement", async () => {
  const { f, setTarget } = fixture("verify");
  f.replace = true;
  f.move = false;
  setTarget("PENDING");
  await expect(runFamilyFlow(f)).rejects.toThrow();
  expect(f.remove).not.toHaveBeenCalled();
  expect(f.invite).not.toHaveBeenCalled();
  expect(f.accept).not.toHaveBeenCalled();
});
it("skips the final manager login only on positive child proof",async()=>{
 const {f,setTarget}=fixture("invite");
 setTarget("PENDING");
 await runFamilyFlow({...f,accept:async()=>true});
 expect(f.roster).toHaveBeenCalledTimes(1);
 expect(f.commit).toHaveBeenCalledOnce();
});
