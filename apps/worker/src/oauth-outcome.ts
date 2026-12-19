import type { AgentAccountStatus } from "@prisma/client";

export function oauthOutcome(probe: { hasRestrictedAge?: boolean; needsVerification: boolean }) {
  const review = probe.hasRestrictedAge
    ? { code: "RESTRICTED_AGE", message: "OAuth completed but age restrictions apply" }
    : probe.needsVerification
      ? { code: "VERIFICATION_REQUIRED", message: "OAuth completed but Antigravity still requires verification" }
      : undefined;
  return {
    review,
    accountStatus(current: AgentAccountStatus): AgentAccountStatus {
      if (current !== "REGISTERED" && current !== "PHONE_VERIFIED") return current;
      if (probe.needsVerification) return "REGISTERED";
      return review ? current : "PHONE_VERIFIED";
    },
  };
}
