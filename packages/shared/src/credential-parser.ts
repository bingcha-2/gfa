export type ParsedCredentialLine = {
  lineIndex: number;
  loginEmail: string;
  loginPassword: string;
  totpSecret?: string;
  recoveryEmail?: string;
  refreshToken?: string;
  notes?: string;
};

export type ParseCredentialLinesResult = {
  parsed: ParsedCredentialLine[];
  errors: string[];
  rawCount: number;
};

const NOISE_TOKENS = new Set([
  "null",
  "none",
  "nil",
  "n/a",
  "na",
  "-",
  "--",
  "0",
  "1",
  "true",
  "false",
  "us",
  "usa",
  "uk",
  "gb",
  "jp",
  "kr",
  "sg",
  "hk",
  "tw",
  "de",
  "fr",
  "ca",
  "au",
  "nl",
  "in",
  "br",
]);

/**
 * Extract normalized Base32 TOTP secret from:
 * - https://2fa.live/tok/XXXXX
 * - otpauth://totp/...?secret=XXXXX
 * - Raw Base32 key with optional spaces/hyphens/padding ("idoz faw4 svbz ...")
 * Returns undefined if the value is not a plausible TOTP secret.
 */
export function extractTotpSecret(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("1//")) {
    return undefined;
  }

  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const secret = new URL(trimmed).searchParams.get("secret");
      if (secret) {
        const cleaned = secret.replace(/[\s\-=]/g, "").toUpperCase();
        return /^[A-Z2-7]{12,128}$/.test(cleaned) ? cleaned : undefined;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  if (trimmed.includes("@")) {
    return undefined;
  }

  const liveMatch = trimmed.match(/2fa\.live\/tok\/([a-z0-9\s%\-_=]+)/i);
  if (liveMatch) {
    let decoded = liveMatch[1];
    try {
      decoded = decodeURIComponent(liveMatch[1]);
    } catch {
      return undefined;
    }
    const cleaned = decoded
      .replace(/[\s\-_=]/g, "")
      .toUpperCase();
    return /^[A-Z2-7]{12,128}$/.test(cleaned) ? cleaned : undefined;
  }

  if (NOISE_TOKENS.has(trimmed.toLowerCase())) {
    return undefined;
  }

  const collapsed = trimmed.replace(/[\s\-=]/g, "").toUpperCase();
  // Standard Google TOTP secrets are 16..64 Base32 chars (A-Z, 2-7).
  // Also tolerate 12..128 Base32 chars for non-standard issuers.
  if (/^[A-Z2-7]{12,128}$/.test(collapsed)) {
    return collapsed;
  }
  return undefined;
}

export function isRefreshTokenField(raw: string): boolean {
  const trimmed = raw.trim();
  return /^1\/\/[A-Za-z0-9._\-+/=]{16,}$/.test(trimmed);
}

export function isEmailField(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.includes("://") || trimmed.includes("/")) return false;
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed);
}

function normalizeSpacedLine(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return "";
  const spaceCount = (trimmed.match(/ /g) || []).length;
  const nonSpaceCount = trimmed.replace(/ /g, "").length;
  if (
    spaceCount > 0 &&
    nonSpaceCount > 0 &&
    spaceCount / (spaceCount + nonSpaceCount) >= 0.35
  ) {
    const collapsed = trimmed.replace(/ /g, "");
    if (
      collapsed.includes("@") &&
      (collapsed.includes("---") ||
        collapsed.includes("——") ||
        collapsed.includes("|"))
    ) {
      trimmed = collapsed;
    }
  }
  return trimmed;
}

function splitCredentialFields(line: string): string[] | null {
  if (line.includes("---")) {
    return line.split(/-{3,}/).map((p) => p.trim());
  }
  if (line.includes("——")) {
    return line.split(/——+/).map((p) => p.trim());
  }
  if (line.includes("|")) {
    return line.split("|").map((p) => p.trim());
  }
  if (line.includes("\t")) {
    return line.split("\t").map((p) => p.trim());
  }
  // Colon-separated fallback ONLY when first token is an email and line is not a URL.
  // Preserve embedded otpauth:// or https:// URIs so colons inside URIs are not split.
  if (!/^[a-z]+:\/\//i.test(line) && line.includes(":")) {
    const uriHolders: string[] = [];
    const masked = line.replace(
      /otpauth:\/\/[^?\s|]+\?[^\s|:]+|otpauth:\/\/[^\s|:]+|https?:\/\/[^\s|:]+/gi,
      (match) => {
        const idx = uriHolders.push(match) - 1;
        return `\0URI_${idx}\0`;
      },
    );
    const parts = masked
      .split(":")
      .map((p) =>
        p
          .replace(/\0URI_(\d+)\0/g, (_m, n) => uriHolders[Number(n)] ?? "")
          .trim(),
      );
    if (parts.length >= 2 && isEmailField(parts[0])) {
      return parts;
    }
  }
  return null;
}

/**
 * Universal credential line parser for both Mother (Account) and Child (AgentAccount) imports.
 * Supports:
 * - Separators: ----, ---, ——, |, Tab, or :
 * - Any ordering of optional trailing fields: 2FA/TOTP, recoveryEmail, 1//... refresh_token
 * - Automatic stripping of placeholder/country-code noise ("US", "1", "null", etc.)
 * - Accounts without 2FA (email----password)
 */
export function parseCredentialLines(rawLines: string[]): ParseCredentialLinesResult {
  const lines = rawLines
    .map(normalizeSpacedLine)
    .filter((l) => l && !l.startsWith("#"));

  const parsed: ParsedCredentialLine[] = [];
  const errors: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parts = splitCredentialFields(line);
    if (!parts || parts.length < 2) {
      errors.push(
        `第 ${i + 1} 行格式无法识别（需包含 邮箱 与 密码，支持 ---- / —— / | / Tab 分隔）`,
      );
      continue;
    }

    const loginEmail = parts[0].trim();
    const loginPassword = parts[1].trim();
    if (!isEmailField(loginEmail)) {
      errors.push(`第 ${i + 1} 行邮箱无效: "${loginEmail}"`);
      continue;
    }
    if (!loginPassword) {
      errors.push(`第 ${i + 1} 行密码不能为空 (${loginEmail})`);
      continue;
    }

    let totpSecret: string | undefined;
    let recoveryEmail: string | undefined;
    let refreshToken: string | undefined;
    const extraNotes: string[] = [];

    for (const rawField of parts.slice(2)) {
      const field = rawField.trim();
      if (!field || NOISE_TOKENS.has(field.toLowerCase())) {
        continue;
      }
      if (isRefreshTokenField(field)) {
        if (!refreshToken) {
          refreshToken = field;
        }
        continue;
      }
      if (!recoveryEmail && isEmailField(field)) {
        if (field.toLowerCase() !== loginEmail.toLowerCase()) {
          recoveryEmail = field;
        }
        continue;
      }
      if (!totpSecret) {
        const extracted = extractTotpSecret(field);
        if (extracted) {
          totpSecret = extracted;
          continue;
        }
      }
      // Keep genuine free-form notes, skip short country-like codes (2-3 uppercase letters)
      if (!/^[A-Z]{2,3}$/.test(field)) {
        extraNotes.push(field);
      }
    }

    parsed.push({
      lineIndex: i,
      loginEmail,
      loginPassword,
      totpSecret,
      recoveryEmail,
      refreshToken,
      notes: extraNotes.length ? extraNotes.join("; ") : undefined,
    });
  }

  return {
    parsed,
    errors,
    rawCount: lines.length,
  };
}
