const REPOSITORY = "https://github.com/pudding240611/t3code/blob/personal/remote-workspace/";

function resolveMarketingSiteUrl(override: string | undefined): URL | undefined {
  try {
    const url = new URL(override?.trim() ?? "");
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return undefined;
    }

    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    return url;
  } catch {
    return undefined;
  }
}

const MARKETING_SITE_URL = resolveMarketingSiteUrl(process.env.EXPO_PUBLIC_MARKETING_SITE_URL);

function marketingSiteDocumentUrl(path: string, file: string): string {
  return MARKETING_SITE_URL ? new URL(path, MARKETING_SITE_URL).toString() : REPOSITORY + file;
}

const PRIVACY_POLICY_URL = marketingSiteDocumentUrl("privacy-policy", "docs/user/telemetry.md");
const SECURITY_POLICY_URL = marketingSiteDocumentUrl("security-policy", "SECURITY.md");
const TERMS_OF_SERVICE_URL = marketingSiteDocumentUrl("terms-of-service", "LICENSE");
export const LEGAL_URL = marketingSiteDocumentUrl("legal", "README.md");

const ALLOWED_LEGAL_DOCUMENT_URLS = [
  LEGAL_URL,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
  SECURITY_POLICY_URL,
] as const;

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.map(webDocumentIdentity).filter(
    (value): value is string => value !== null,
  ),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
