import { expect, it } from "vitest";
import {
  familyBrowserProxy,
  familyProxySessionForAccount,
  familyProxyUrl,
} from "./family-proxy";

it("keeps legacy global settings out of AdsPower", () => {
  expect(familyBrowserProxy({ GLOBAL_PROXY_URL: "http://global.invalid" })).toBeUndefined();
});
it.each(["http", "https", "socks5h", "socks5"])("converts %s credentials once", scheme => {
  const env = { GFA_PROXY_URL: scheme + "://test:a%3Db@proxy.invalid:7085" };
  expect(familyBrowserProxy(env)).toEqual({
    proxy_type: scheme.replace("5h", "5"), proxy_soft: "other", proxy_host: "proxy.invalid",
    proxy_port: "7085", proxy_user: "test", proxy_password: "a=b",
  });
});
it("rejects invalid config without disclosing credentials", () => {
  expect(() => familyProxyUrl({ GFA_PROXY_URL: "ftp://secret@proxy.invalid" })).toThrow(/^Invalid GFA_PROXY_URL\./);
});
it("expands {session} templates with deterministic account sessions or random fallback", () => {
  const env = { GFA_PROXY_URL: "socks5h://acct-region-US-sid-{session}-t-120:secret@sg.example.invalid:443" };
  const s1 = familyProxySessionForAccount(" Child@Example.COM ");
  const s2 = familyProxySessionForAccount("child@example.com");
  const sOther = familyProxySessionForAccount("mother@example.com");
  expect(s1).toMatch(/^[a-f0-9]{12}$/);
  expect(s1).toBe(s2);
  expect(s1).not.toBe(sOther);
  expect(familyProxyUrl(env, s1)).toBe(
    `socks5h://acct-region-US-sid-${s1}-t-120:secret@sg.example.invalid:443`,
  );
  expect(familyBrowserProxy(env, s1)).toEqual({
    proxy_soft: "other",
    proxy_type: "socks5",
    proxy_host: "sg.example.invalid",
    proxy_port: "443",
    proxy_user: `acct-region-US-sid-${s1}-t-120`,
    proxy_password: "secret",
  });
  const auto1 = familyProxyUrl(env);
  const auto2 = familyProxyUrl(env);
  expect(auto1).not.toContain("{session}");
  expect(auto1).not.toBe(auto2);
  expect(() => familyProxyUrl(env, "bad@session")).toThrow(/^Invalid GFA_PROXY_URL session\./);
});
