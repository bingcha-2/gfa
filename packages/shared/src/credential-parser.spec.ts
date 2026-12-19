import { describe, expect, it } from "vitest";
import { extractTotpSecret, parseCredentialLines } from "./credential-parser";

describe("parseCredentialLines", () => {
  it("extracts inline 1// refreshToken and strips noise tokens instead of dumping into notes or totp", () => {
    const res = parseCredentialLines([
      "atlanta@example.com----Pass123!----C7G77Q6EJDZBQMF2IVYLYORW53FDFKET----1----1//0gTEST_REFRESH_TOKEN_ALPHA_1234567890",
      "raquel@example.com----Hj7B7dXYh----VSCGNSO46WJBS2Q2RMUM46MV6AVK2H5S----US----rec@example.org",
      "no2fa@example.com----SecretPass%----null",
      "pipe@example.com|MyPass|rec2@example.org|idoz faw4 svbz 7w2r nwn7 uqou xkax irud|1//0gTEST_REFRESH_TOKEN_BETA_1234567890",
    ]);

    expect(res.errors).toEqual([]);
    expect(res.parsed).toHaveLength(4);

    expect(res.parsed[0]).toMatchObject({
      loginEmail: "atlanta@example.com",
      loginPassword: "Pass123!",
      totpSecret: "C7G77Q6EJDZBQMF2IVYLYORW53FDFKET",
      refreshToken: "1//0gTEST_REFRESH_TOKEN_ALPHA_1234567890",
      notes: undefined,
    });

    expect(res.parsed[1]).toMatchObject({
      loginEmail: "raquel@example.com",
      totpSecret: "VSCGNSO46WJBS2Q2RMUM46MV6AVK2H5S",
      recoveryEmail: "rec@example.org",
      refreshToken: undefined,
      notes: undefined,
    });

    expect(res.parsed[2]).toMatchObject({
      loginEmail: "no2fa@example.com",
      loginPassword: "SecretPass%",
      totpSecret: undefined,
      recoveryEmail: undefined,
      refreshToken: undefined,
      notes: undefined,
    });

    expect(res.parsed[3]).toMatchObject({
      loginEmail: "pipe@example.com",
      loginPassword: "MyPass",
      recoveryEmail: "rec2@example.org",
      totpSecret: "IDOZFAW4SVBZ7W2RNWN7UQOUXKAXIRUD",
      refreshToken: "1//0gTEST_REFRESH_TOKEN_BETA_1234567890",
    });
  });

  it("never misclassifies a 1// refreshToken as TOTP when account has no 2FA", () => {
    const res = parseCredentialLines([
      "onlyrt@example.com----Pass999----1//0gTEST_REFRESH_TOKEN_GAMMA_1234567890",
    ]);
    expect(res.errors).toEqual([]);
    expect(res.parsed[0].totpSecret).toBeUndefined();
    expect(res.parsed[0].refreshToken).toBe(
      "1//0gTEST_REFRESH_TOKEN_GAMMA_1234567890",
    );
  });

  it("supports 2fa.live and otpauth URLs", () => {
    expect(
      extractTotpSecret("https://2fa.live/tok/fg5nxcsrruy4pser6gidnmuhlqkw2uga"),
    ).toBe("FG5NXCSRRUY4PSER6GIDNMUHLQKW2UGA");
    expect(
      extractTotpSecret(
        "otpauth://totp/Google:user@example.com?secret=jbswy3dpehpk3pxp&issuer=Google",
      ),
    ).toBe("JBSWY3DPEHPK3PXP");
  });

  it("preserves empty tab fields and embedded otpauth URIs in colon-delimited records", () => {
    const emptyTab = parseCredentialLines([
      "alice@example.com\t\trecovery@example.org",
    ]);
    expect(emptyTab.parsed).toHaveLength(0);
    expect(emptyTab.errors[0]).toContain("密码不能为空");

    const colonOtpauth = parseCredentialLines([
      "bob@example.com:Pass123!:otpauth://totp/Google:bob@example.com?secret=jbswy3dpehpk3pxp&issuer=Google:rec@example.org",
    ]);
    expect(colonOtpauth.errors).toEqual([]);
    expect(colonOtpauth.parsed[0]).toMatchObject({
      loginEmail: "bob@example.com",
      loginPassword: "Pass123!",
      totpSecret: "JBSWY3DPEHPK3PXP",
      recoveryEmail: "rec@example.org",
    });
  });
});
