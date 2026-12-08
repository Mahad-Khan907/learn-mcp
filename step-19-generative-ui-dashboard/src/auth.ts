import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";

export interface TokenClaims {
  userId: string;
  orgId: string;
  email: string;
  name: string;
  role?: "admin" | "member";
}

export interface SessionInfo {
  sessionId: string;
  token: string;
  userId: string;
  email: string;
  name: string;
  activeOrganizationId: string | null;
}

export interface AuthUiOptions {
  stepLabel: string;
  footerText: string;
}

const SESSION_COOKIE_NAME = "stockroom_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function base64UrlEncode(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.byteLength; i++) binary += String.fromCharCode(data[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  let padded = str.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) padded += "=";
  const binary = atob(padded);
  const buf = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getCryptoKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function createBetterAuth(db: D1Database, secret: string, baseURL: string) {
  if (!secret || secret.length < 16) {
    throw new Error("BETTER_AUTH_SECRET is required and must be at least 16 characters");
  }
  const { betterAuth } = await import("better-auth/minimal");
  const { organization } = await import("better-auth/plugins/organization");
  return betterAuth({
    database: {
      db: new Kysely({ dialect: new D1Dialect({ database: db }) }),
      type: "sqlite",
    },
    secret,
    baseURL,
    emailAndPassword: { enabled: true },
    plugins: [organization()],
  });
}

export async function createAccessToken(
  payload: TokenClaims & { exp?: number; iss?: string; aud?: string | string[]; scope?: string },
  secret: string
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error("BETTER_AUTH_SECRET is required");
  }
  const header = { alg: "HS256", typ: "JWT" };
  const exp = payload.exp || Math.floor(Date.now() / 1000) + 86400;
  if (!payload.iss) {
    throw new Error("Token issuer (iss) is required");
  }
  const iss = payload.iss;
  const aud = payload.aud || `${iss}/mcp`;
  const scope = payload.scope || "openid profile email mcp:all mcp:read mcp:write mcp:admin offline_access";
  const fullPayload = { ...payload, iss, aud, scope, exp };
  const enc = new TextEncoder();
  const dataToSign = `${base64UrlEncode(enc.encode(JSON.stringify(header)))}.${base64UrlEncode(enc.encode(JSON.stringify(fullPayload)))}`;
  const key = await getCryptoKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(dataToSign));
  return `${dataToSign}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function verifyAccessToken(
  token: string,
  secret: string
): Promise<TokenClaims | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const key = await getCryptoKey(secret);
    const enc = new TextEncoder();
    const isValid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(sigB64),
      enc.encode(`${headerB64}.${payloadB64}`)
    );
    if (!isValid) return null;
    const payload = JSON.parse(
      new TextDecoder().decode(base64UrlDecode(payloadB64))
    ) as TokenClaims & { exp?: number };
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (!payload.userId || !payload.orgId) return null;
    return {
      userId: payload.userId,
      orgId: payload.orgId,
      email: payload.email || "",
      name: payload.name || "",
      role: payload.role,
    };
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return `pbkdf2:${toHex(salt)}:${toHex(new Uint8Array(derived))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const [scheme, saltHex, hashHex] = stored.split(":");
    if (scheme !== "pbkdf2" || !saltHex || !hashHex) return false;
    const salt = fromHex(saltHex);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const derived = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
      keyMaterial,
      256
    );
    const computedHex = toHex(new Uint8Array(derived));
    if (computedHex.length !== hashHex.length) return false;
    let diff = 0;
    for (let i = 0; i < computedHex.length; i++) {
      diff |= computedHex.charCodeAt(i) ^ hashHex.charCodeAt(i);
    }
    return diff === 0;
  } catch {
    return false;
  }
}

export function escapeHtml(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("Cookie") || "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function buildSessionCookie(token: string, isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(isHttps: boolean): string {
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export async function getSessionFromRequest(
  request: Request,
  db: D1Database
): Promise<SessionInfo | null> {
  const cookies = parseCookies(request);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;

  try {
    const row = await db
      .prepare(
        `SELECT s.id as sessionId, s.token, s.expiresAt, s.userId, s.activeOrganizationId, u.email, u.name
         FROM session s
         JOIN user u ON s.userId = u.id
         WHERE s.token = ?`
      )
      .bind(token)
      .first<{
        sessionId: string;
        token: string;
        expiresAt: number;
        userId: string;
        activeOrganizationId: string | null;
        email: string;
        name: string;
      }>();

    if (!row || row.expiresAt < Date.now()) return null;
    return {
      sessionId: row.sessionId,
      token: row.token,
      userId: row.userId,
      email: row.email,
      name: row.name,
      activeOrganizationId: row.activeOrganizationId,
    };
  } catch {
    return null;
  }
}

export async function createD1Session(
  db: D1Database,
  userId: string,
  activeOrganizationId: string | null,
  request: Request
): Promise<string> {
  const now = Date.now();
  const id = `sess_${crypto.randomUUID()}`;
  const token = `stk_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const ua = request.headers.get("User-Agent") || "";

  await db
    .prepare(
      `INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, ipAddress, userAgent, userId, activeOrganizationId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, now + SESSION_TTL_MS, token, now, now, ip, ua, userId, activeOrganizationId)
    .run();

  return token;
}

export async function verifyPkceS256(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  if (!codeVerifier || !codeChallenge) return false;
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const computed = base64UrlEncode(new Uint8Array(digest));
  if (computed.length !== codeChallenge.length) return false;
  let diff = 0;
  for (let i = 0; i < computed.length; i++) {
    diff |= computed.charCodeAt(i) ^ codeChallenge.charCodeAt(i);
  }
  return diff === 0;
}

interface OAuthParams {
  clientId: string;
  redirectUri: string;
  responseType: string;
  scope: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
}

function extractOAuthParams(url: URL, formData?: FormData): OAuthParams {
  const get = (k: string, fallback = "") =>
    (formData ? (formData.get(k) as string | null) : null) || url.searchParams.get(k) || fallback;
  return {
    clientId: get("client_id", "claude_or_chatgpt"),
    redirectUri: get("redirect_uri", ""),
    responseType: get("response_type", "code"),
    scope: get("scope", "openid profile email mcp:all"),
    state: get("state", ""),
    codeChallenge: get("code_challenge", ""),
    codeChallengeMethod: get("code_challenge_method", "S256"),
  };
}

function buildOAuthQuery(p: OAuthParams): string {
  const qs = new URLSearchParams();
  if (p.clientId) qs.set("client_id", p.clientId);
  if (p.redirectUri) qs.set("redirect_uri", p.redirectUri);
  if (p.responseType) qs.set("response_type", p.responseType);
  if (p.scope) qs.set("scope", p.scope);
  if (p.state) qs.set("state", p.state);
  if (p.codeChallenge) qs.set("code_challenge", p.codeChallenge);
  if (p.codeChallengeMethod) qs.set("code_challenge_method", p.codeChallengeMethod);
  return qs.toString();
}

function resolveClientDisplayName(clientId: string, redirectUri: string): string {
  const lower = `${clientId} ${redirectUri}`.toLowerCase();
  if (lower.includes("claude")) return "Anthropic Claude";
  if (lower.includes("chatgpt") || lower.includes("openai")) return "OpenAI ChatGPT";
  if (clientId.startsWith("http")) {
    try {
      return new URL(clientId).hostname;
    } catch {
      return clientId;
    }
  }
  if (!clientId.startsWith("client_")) return clientId;
  return "MCP Client";
}

function renderHiddenOAuthInputs(p: OAuthParams): string {
  return `
    <input type="hidden" name="client_id" value="${escapeHtml(p.clientId)}">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(p.redirectUri)}">
    <input type="hidden" name="response_type" value="${escapeHtml(p.responseType)}">
    <input type="hidden" name="scope" value="${escapeHtml(p.scope)}">
    <input type="hidden" name="state" value="${escapeHtml(p.state)}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(p.codeChallenge)}">
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(p.codeChallengeMethod)}">`;
}

function renderSignInSignUpPage(
  p: OAuthParams,
  options: AuthUiOptions,
  activeTab: "signin" | "signup" = "signin",
  errorMsg = ""
): string {
  const clientDisplayName = resolveClientDisplayName(p.clientId, p.redirectUri);
  const hiddenInputs = renderHiddenOAuthInputs(p);
  const errorHtml = errorMsg
    ? `<div class="error-banner">${escapeHtml(errorMsg)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">
  <title>Sign In • Stockroom Enterprise MCP</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: radial-gradient(ellipse at 50% -20%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%);
      color: #0f172a; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem;
    }
    .container {
      max-width: 480px; width: 100%; background: #ffffff; border: 1px solid #e2e8f0;
      border-radius: 20px; box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.08); overflow: hidden;
    }
    .header { padding: 2rem 2rem 1.35rem; border-bottom: 1px solid #f1f5f9; text-align: center; }
    .brand-icon {
      width: 48px; height: 48px; border-radius: 14px; background: linear-gradient(135deg, #2563eb, #3b82f6);
      display: inline-flex; align-items: center; justify-content: center; margin-bottom: 0.85rem;
      box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.35);
    }
    .brand-icon svg { width: 26px; height: 26px; fill: white; }
    .title { font-size: 1.35rem; font-weight: 700; color: #0f172a; margin-bottom: 0.2rem; }
    .subtitle { font-size: 0.86rem; color: #64748b; }
    .client-card {
      background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;
      padding: 0.7rem 1rem; margin: 1.15rem 2rem 0; display: flex; align-items: center; justify-content: space-between;
    }
    .client-badge {
      background: #ffffff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 0.72rem;
      font-weight: 700; padding: 0.22rem 0.6rem; border-radius: 6px; text-transform: uppercase;
    }
    .body { padding: 1.5rem 2rem 2rem; }
    .tabs {
      display: grid; grid-template-columns: 1fr 1fr; gap: 0.35rem; background: #f1f5f9;
      padding: 0.3rem; border-radius: 10px; margin-bottom: 1.25rem;
    }
    .tab-btn {
      border: none; background: transparent; padding: 0.55rem; border-radius: 8px;
      font-size: 0.88rem; font-weight: 600; color: #64748b; cursor: pointer;
    }
    .tab-btn.active { background: #ffffff; color: #0f172a; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    .error-banner {
      background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; border-radius: 10px;
      padding: 0.7rem 0.9rem; font-size: 0.84rem; margin-bottom: 1rem;
    }
    .field { margin-bottom: 0.9rem; }
    .field label { display: block; font-size: 0.8rem; font-weight: 600; color: #334155; margin-bottom: 0.35rem; }
    .input-field {
      width: 100%; background: #ffffff; border: 1px solid #cbd5e1; color: #0f172a;
      padding: 0.68rem 0.85rem; border-radius: 9px; font-size: 0.9rem; font-family: inherit;
    }
    .input-field:focus { outline: none; border-color: #2563eb; box-shadow: 0 0 0 3px rgba(37,99,235,0.12); }
    .btn-submit {
      width: 100%; background: linear-gradient(135deg, #2563eb, #1d4ed8); color: white; border: none;
      padding: 0.82rem 1.25rem; border-radius: 10px; font-size: 0.95rem; font-weight: 700; cursor: pointer; margin-top: 0.35rem;
    }
    .footer { margin-top: 1.25rem; text-align: center; font-size: 0.76rem; color: #94a3b8; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand-icon"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
      <h1 class="title">Stockroom Enterprise</h1>
      <p class="subtitle">${escapeHtml(options.stepLabel)}</p>
    </div>
    <div class="client-card">
      <span style="font-size:0.86rem;font-weight:600;color:#334155;">Connecting Client:</span>
      <span class="client-badge">${escapeHtml(clientDisplayName)}</span>
    </div>
    <div class="body">
      <div class="tabs">
        <button type="button" id="tab-signin" class="tab-btn ${activeTab === "signin" ? "active" : ""}" onclick="switchTab('signin')">Sign In</button>
        <button type="button" id="tab-signup" class="tab-btn ${activeTab === "signup" ? "active" : ""}" onclick="switchTab('signup')">Create Account</button>
      </div>
      ${errorHtml}

      <form id="form-signin" method="POST" action="/oauth/signin" class="${activeTab === "signin" ? "" : "hidden"}">
        ${hiddenInputs}
        <div class="field">
          <label>Work Email</label>
          <input type="email" name="email" class="input-field" placeholder="you@company.com" required>
        </div>
        <div class="field">
          <label>Password</label>
          <input type="password" name="password" class="input-field" placeholder="••••••••" required>
        </div>
        <button type="submit" class="btn-submit">Sign In &amp; Continue</button>
      </form>

      <form id="form-signup" method="POST" action="/oauth/signup" class="${activeTab === "signup" ? "" : "hidden"}">
        ${hiddenInputs}
        <div class="field">
          <label>Full Name</label>
          <input type="text" name="name" class="input-field" placeholder="Jane Doe" required>
        </div>
        <div class="field">
          <label>Company / Workspace Name</label>
          <input type="text" name="company_name" class="input-field" placeholder="Zenith Distributors (optional)">
        </div>
        <div class="field">
          <label>Work Email</label>
          <input type="email" name="email" class="input-field" placeholder="jane@zenith.com" required>
        </div>
        <div class="field">
          <label>Password (min 6 characters)</label>
          <input type="password" name="password" class="input-field" minlength="6" placeholder="Create a password" required>
        </div>
        <button type="submit" class="btn-submit">Create Account &amp; Continue</button>
      </form>
      <div class="footer">${escapeHtml(options.footerText)}</div>
    </div>
  </div>
  <script>
    function switchTab(tab) {
      document.getElementById('tab-signin').classList.toggle('active', tab === 'signin');
      document.getElementById('tab-signup').classList.toggle('active', tab === 'signup');
      document.getElementById('form-signin').classList.toggle('hidden', tab !== 'signin');
      document.getElementById('form-signup').classList.toggle('hidden', tab !== 'signup');
    }
  </script>
</body>
</html>`;
}

function renderConsentPage(
  p: OAuthParams,
  session: SessionInfo,
  orgs: Array<{ orgId: string; orgName: string; role: string }>,
  options: AuthUiOptions
): string {
  const clientDisplayName = resolveClientDisplayName(p.clientId, p.redirectUri);
  const hiddenInputs = renderHiddenOAuthInputs(p);
  const logoutUrl = `/oauth/logout?${buildOAuthQuery(p)}`;

  const orgCards = orgs
    .map((o, idx) => {
      const checked =
        (session.activeOrganizationId ? o.orgId === session.activeOrganizationId : idx === 0) ? "checked" : "";
      const initials = o.orgName
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() || "")
        .join("") || "CO";
      const badgeClass = o.role === "admin" ? "badge-admin" : "badge-member";
      return `
        <label class="option-card">
          <input type="radio" name="org_id" value="${escapeHtml(o.orgId)}" ${checked}>
          <div class="avatar">${escapeHtml(initials)}</div>
          <div class="user-info">
            <div class="user-name-row">
              <span class="user-name">${escapeHtml(o.orgName)}</span>
              <span class="badge ${badgeClass}">${escapeHtml(o.role)}</span>
            </div>
            <div class="user-company">${escapeHtml(o.orgId)}</div>
          </div>
        </label>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">
  <title>Authorize • Stockroom Enterprise MCP</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: radial-gradient(ellipse at 50% -20%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%);
      color: #0f172a; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem;
    }
    .container {
      max-width: 500px; width: 100%; background: #ffffff; border: 1px solid #e2e8f0;
      border-radius: 20px; box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.08); overflow: hidden;
    }
    .header { padding: 2rem 2rem 1.35rem; border-bottom: 1px solid #f1f5f9; text-align: center; }
    .brand-icon {
      width: 48px; height: 48px; border-radius: 14px; background: linear-gradient(135deg, #2563eb, #3b82f6);
      display: inline-flex; align-items: center; justify-content: center; margin-bottom: 0.85rem;
    }
    .brand-icon svg { width: 26px; height: 26px; fill: white; }
    .title { font-size: 1.35rem; font-weight: 700; color: #0f172a; margin-bottom: 0.2rem; }
    .subtitle { font-size: 0.86rem; color: #64748b; }
    .client-card {
      background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;
      padding: 0.7rem 1rem; margin: 1.15rem 2rem 0; display: flex; align-items: center; justify-content: space-between;
    }
    .client-badge {
      background: #ffffff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 0.72rem;
      font-weight: 700; padding: 0.22rem 0.6rem; border-radius: 6px; text-transform: uppercase;
    }
    .body { padding: 1.5rem 2rem 2rem; }
    .signed-in-pill {
      background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; border-radius: 10px;
      padding: 0.65rem 0.9rem; font-size: 0.84rem; margin-bottom: 1.15rem; display: flex; justify-content: space-between; align-items: center;
    }
    .section-label { font-size: 0.76rem; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 0.65rem; }
    .option-group { display: flex; flex-direction: column; gap: 0.6rem; margin-bottom: 1.15rem; }
    .option-card {
      background: #ffffff; border: 1.5px solid #e2e8f0; border-radius: 12px;
      padding: 0.8rem 1rem; display: flex; align-items: center; gap: 0.85rem; cursor: pointer;
    }
    .option-card:has(input[type="radio"]:checked) { border-color: #2563eb; background: #f8faff; }
    .avatar {
      width: 36px; height: 36px; border-radius: 10px; background: linear-gradient(135deg, #2563eb, #1d4ed8);
      display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 0.8rem; color: white; flex-shrink: 0;
    }
    .user-info { flex: 1; }
    .user-name-row { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.1rem; }
    .user-name { font-size: 0.92rem; font-weight: 600; color: #0f172a; }
    .badge { font-size: 0.65rem; font-weight: 800; text-transform: uppercase; padding: 0.14rem 0.48rem; border-radius: 4px; }
    .badge-admin { background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; }
    .badge-member { background: #f0fdf4; color: #15803d; border: 1px solid #bbf7d0; }
    .user-company { font-size: 0.76rem; color: #64748b; }
    .scopes-box {
      background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 0.65rem 0.9rem;
      font-size: 0.8rem; color: #475569; margin-bottom: 1.2rem;
    }
    .btn-row { display: grid; grid-template-columns: 1fr 2fr; gap: 0.65rem; }
    .btn-deny {
      background: #ffffff; color: #475569; border: 1px solid #cbd5e1; padding: 0.8rem; border-radius: 10px;
      font-size: 0.9rem; font-weight: 600; cursor: pointer;
    }
    .btn-submit {
      background: linear-gradient(135deg, #2563eb, #1d4ed8); color: white; border: none;
      padding: 0.8rem 1.25rem; border-radius: 10px; font-size: 0.94rem; font-weight: 700; cursor: pointer;
    }
    .switch-link { margin-top: 1rem; text-align: center; font-size: 0.82rem; }
    .switch-link a { color: #2563eb; text-decoration: none; font-weight: 600; }
    .switch-link a:hover { text-decoration: underline; }
    .footer { margin-top: 0.85rem; text-align: center; font-size: 0.75rem; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand-icon"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
      <h1 class="title">Stockroom Enterprise</h1>
      <p class="subtitle">${escapeHtml(options.stepLabel)}</p>
    </div>
    <div class="client-card">
      <span style="font-size:0.86rem;font-weight:600;color:#334155;">Authorize Access For:</span>
      <span class="client-badge">${escapeHtml(clientDisplayName)}</span>
    </div>
    <div class="body">
      <div class="signed-in-pill">
        <span>Signed in as <strong>${escapeHtml(session.name)}</strong> (${escapeHtml(session.email)})</span>
      </div>
      <form method="POST" action="/oauth/authorize">
        ${hiddenInputs}
        <div class="section-label">Company Workspace</div>
        <div class="option-group">${orgCards}</div>
        <div class="scopes-box">
          <strong>Requested Scopes:</strong> ${escapeHtml(p.scope || "openid profile email mcp:all")}
        </div>
        <div class="btn-row">
          <button type="submit" name="action" value="deny" class="btn-deny">Deny</button>
          <button type="submit" name="action" value="authorize" class="btn-submit">Authorize Connection</button>
        </div>
      </form>
      <div class="switch-link">
        <a href="${escapeHtml(logoutUrl)}">Switch account / Sign out</a>
      </div>
      <div class="footer">${escapeHtml(options.footerText)}</div>
    </div>
  </div>
</body>
</html>`;
}

export async function handleOAuthRoutes(
  request: Request,
  db: D1Database,
  secret: string,
  origin: string,
  corsHeaders: Record<string, string>,
  options: AuthUiOptions
): Promise<Response | null> {
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";

  if (!secret || secret.length < 16) {
    return new Response(
      JSON.stringify({ error: "server_error", error_description: "BETTER_AUTH_SECRET is not configured" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  if (url.pathname.startsWith("/api/auth/")) {
    const auth = await createBetterAuth(db, secret, origin);
    return auth.handler(request);
  }

  if (
    url.pathname === "/.well-known/oauth-protected-resource" ||
    url.pathname === "/.well-known/oauth-protected-resource/mcp"
  ) {
    return new Response(
      JSON.stringify(
        {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["openid", "profile", "email", "mcp:all", "offline_access"],
          bearer_methods_supported: ["header"],
        },
        null,
        2
      ),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  if (
    url.pathname === "/.well-known/oauth-authorization-server" ||
    url.pathname === "/.well-known/openid-configuration"
  ) {
    return new Response(
      JSON.stringify(
        {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: [
            "none",
            "private_key_jwt",
            "client_secret_post",
            "client_secret_basic",
          ],
          scopes_supported: ["openid", "profile", "email", "mcp:all", "read", "write", "offline_access"],
        },
        null,
        2
      ),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  if (url.pathname === "/oauth/register" && request.method === "POST") {
    try {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const clientId = `client_${crypto.randomUUID()}`;
      const clientSecret = `secret_${crypto.randomUUID()}`;
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      const clientName =
        typeof body.client_name === "string" && body.client_name ? body.client_name : "MCP Client";
      const tokenEndpointAuthMethod =
        typeof body.token_endpoint_auth_method === "string" && body.token_endpoint_auth_method
          ? body.token_endpoint_auth_method
          : "client_secret_post";
      const grantTypes = Array.isArray(body.grant_types)
        ? body.grant_types
        : ["authorization_code", "refresh_token"];
      const responseTypes = Array.isArray(body.response_types) ? body.response_types : ["code"];

      try {
        await db
          .prepare(
            `INSERT INTO oauthClient (id, clientId, clientSecret, redirectUris, name, createdAt) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(clientId, clientId, clientSecret, JSON.stringify(redirectUris), clientName, Date.now())
          .run();
      } catch {
        // Non-fatal
      }

      const responsePayload: Record<string, unknown> = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: grantTypes,
        response_types: responseTypes,
        token_endpoint_auth_method: tokenEndpointAuthMethod,
      };
      if (tokenEndpointAuthMethod !== "none") {
        responsePayload.client_secret = clientSecret;
        responsePayload.client_secret_expires_at = 0;
      }
      return new Response(JSON.stringify(responsePayload, null, 2), {
        status: 201,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    } catch (err: unknown) {
      return new Response(
        JSON.stringify({
          error: "invalid_client_metadata",
          error_description: err instanceof Error ? err.message : String(err),
        }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
  }

  if (url.pathname === "/oauth/signin" && request.method === "POST") {
    const formData = await request.formData();
    const params = extractOAuthParams(url, formData);
    const email = ((formData.get("email") as string | null) || "").trim().toLowerCase();
    const password = (formData.get("password") as string | null) || "";

    const userRow = await db
      .prepare(`SELECT id, email, name FROM user WHERE LOWER(email) = ?`)
      .bind(email)
      .first<{ id: string; email: string; name: string }>();

    const accRow = userRow
      ? await db
          .prepare(`SELECT password FROM account WHERE userId = ? AND providerId = 'credential'`)
          .bind(userRow.id)
          .first<{ password: string | null }>()
      : null;

    if (!userRow || !accRow?.password || !(await verifyPassword(password, accRow.password))) {
      return new Response(
        renderSignInSignUpPage(params, options, "signin", "Invalid email or password. Please try again."),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        }
      );
    }

    const userId = userRow.id;
    const firstOrg = await db
      .prepare(`SELECT organizationId FROM member WHERE userId = ? LIMIT 1`)
      .bind(userId)
      .first<{ organizationId: string }>();
    const activeOrgId = firstOrg?.organizationId || null;

    const sessionToken = await createD1Session(db, userId, activeOrgId, request);
    const nextUrl = `${origin}/oauth/authorize?${buildOAuthQuery(params)}`;
    return new Response(null, {
      status: 302,
      headers: {
        ...corsHeaders,
        Location: nextUrl,
        "Set-Cookie": buildSessionCookie(sessionToken, isHttps),
      },
    });
  }

  if (url.pathname === "/oauth/signup" && request.method === "POST") {
    const formData = await request.formData();
    const params = extractOAuthParams(url, formData);
    const name = ((formData.get("name") as string | null) || "").trim();
    const email = ((formData.get("email") as string | null) || "").trim().toLowerCase();
    const password = (formData.get("password") as string | null) || "";
    const companyInput = ((formData.get("company_name") as string | null) || "").trim();

    if (!name || !email || password.length < 6) {
      return new Response(
        renderSignInSignUpPage(
          params,
          options,
          "signup",
          "Please provide your name, a valid email, and a password of at least 6 characters."
        ),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        }
      );
    }

    const existing = await db
      .prepare(`SELECT id FROM user WHERE LOWER(email) = ?`)
      .bind(email)
      .first<{ id: string }>();

    if (existing) {
      return new Response(
        renderSignInSignUpPage(
          params,
          options,
          "signup",
          "An account with this email already exists. Please sign in instead."
        ),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        }
      );
    }

    const now = Date.now();
    const userId = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const orgId = `org_${crypto.randomUUID().slice(0, 12)}`;
    const companyName = companyInput || `${name}'s Workspace`;
    const slug = `${companyName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace"}-${orgId.slice(-4)}`;
    const passwordHash = await hashPassword(password);

    await db
      .prepare(
        `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
      )
      .bind(userId, name, email, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)`
      )
      .bind(`acc_${crypto.randomUUID().slice(0, 12)}`, email, userId, passwordHash, now, now)
      .run();

    await db
      .prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
      .bind(orgId, companyName, slug, now)
      .run();

    await db
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`)
      .bind(`mem_${crypto.randomUUID().slice(0, 12)}`, orgId, userId, now)
      .run();

    const sessionToken = await createD1Session(db, userId, orgId, request);
    const nextUrl = `${origin}/oauth/authorize?${buildOAuthQuery(params)}`;
    return new Response(null, {
      status: 302,
      headers: {
        ...corsHeaders,
        Location: nextUrl,
        "Set-Cookie": buildSessionCookie(sessionToken, isHttps),
      },
    });
  }

  if (url.pathname === "/oauth/logout") {
    const cookies = parseCookies(request);
    const token = cookies[SESSION_COOKIE_NAME];
    if (token) {
      try {
        await db.prepare(`DELETE FROM session WHERE token = ?`).bind(token).run();
      } catch {}
    }
    const params = extractOAuthParams(url);
    const nextUrl = `${origin}/oauth/authorize?${buildOAuthQuery(params)}`;
    return new Response(null, {
      status: 302,
      headers: {
        ...corsHeaders,
        Location: nextUrl,
        "Set-Cookie": clearSessionCookie(isHttps),
      },
    });
  }

  if (url.pathname === "/oauth/authorize" && request.method === "GET") {
    const params = extractOAuthParams(url);
    const session = await getSessionFromRequest(request, db);

    if (!session) {
      return new Response(renderSignInSignUpPage(params, options, "signin"), {
        headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    const orgRows = await db
      .prepare(
        `SELECT o.id as orgId, o.name as orgName, m.role
         FROM member m
         JOIN organization o ON m.organizationId = o.id
         WHERE m.userId = ?
         ORDER BY o.name ASC`
      )
      .bind(session.userId)
      .all<{ orgId: string; orgName: string; role: string }>();

    const orgs = orgRows.results || [];
    if (orgs.length === 0) {
      return new Response(renderSignInSignUpPage(params, options, "signin", "No organization found for this account."), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    return new Response(renderConsentPage(params, session, orgs, options), {
      headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  if (url.pathname === "/oauth/authorize" && request.method === "POST") {
    const formData = await request.formData();
    const params = extractOAuthParams(url, formData);
    const action = (formData.get("action") as string | null) || "authorize";

    if (action === "deny") {
      if (params.redirectUri) {
        const target = new URL(params.redirectUri);
        target.searchParams.set("error", "access_denied");
        if (params.state) target.searchParams.set("state", params.state);
        return Response.redirect(target.toString(), 302);
      }
      return new Response("Authorization denied", { status: 403 });
    }

    let userId = "";
    let orgId = "";
    let email = "";
    let name = "";
    let role: "admin" | "member" = "member";

    const session = await getSessionFromRequest(request, db);
    const requestedOrgId = (formData.get("org_id") as string | null) || "";

    if (!session) {
      return new Response("Unauthorized: Please sign in first", { status: 401, headers: corsHeaders });
    }

    userId = session.userId;
    email = session.email;
    name = session.name;

    const targetOrgId = requestedOrgId || session.activeOrganizationId || "";
    const membership = targetOrgId
      ? await db
          .prepare(`SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ?`)
          .bind(userId, targetOrgId)
          .first<{ organizationId: string; role: string }>()
      : await db
          .prepare(`SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1`)
          .bind(userId)
          .first<{ organizationId: string; role: string }>();

    if (!membership) {
      return new Response("Forbidden: Not a member of selected organization", { status: 403, headers: corsHeaders });
    }
    orgId = membership.organizationId;
    role = membership.role === "admin" || membership.role === "owner" ? "admin" : "member";

    const authCode = `code_${crypto.randomUUID()}`;
    await db
      .prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        `ver_${crypto.randomUUID()}`,
        authCode,
        JSON.stringify({ userId, orgId, email, name, role, codeChallenge: params.codeChallenge }),
        Date.now() + 600000,
        Date.now(),
        Date.now()
      )
      .run();

    if (params.redirectUri) {
      const target = new URL(params.redirectUri);
      target.searchParams.set("code", authCode);
      if (params.state) target.searchParams.set("state", params.state);
      return Response.redirect(target.toString(), 302);
    }
    return new Response(`Authorization code generated: ${authCode}`, { status: 200 });
  }

  if (url.pathname === "/oauth/token" && request.method === "POST") {
    try {
      let code = "";
      let grantType = "authorization_code";
      let refreshTokenParam = "";
      let codeVerifier = "";
      const contentType = request.headers.get("content-type") || "";
      const bodyText = await request.text();

      if (contentType.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(bodyText);
        code = params.get("code") || url.searchParams.get("code") || "";
        grantType = params.get("grant_type") || url.searchParams.get("grant_type") || "authorization_code";
        refreshTokenParam = params.get("refresh_token") || url.searchParams.get("refresh_token") || "";
        codeVerifier = params.get("code_verifier") || url.searchParams.get("code_verifier") || "";
      } else {
        try {
          const json = JSON.parse(bodyText);
          code = json.code || url.searchParams.get("code") || "";
          grantType = json.grant_type || url.searchParams.get("grant_type") || "authorization_code";
          refreshTokenParam = json.refresh_token || url.searchParams.get("refresh_token") || "";
          codeVerifier = json.code_verifier || url.searchParams.get("code_verifier") || "";
        } catch {
          const params = new URLSearchParams(bodyText);
          code = params.get("code") || url.searchParams.get("code") || "";
          grantType = params.get("grant_type") || url.searchParams.get("grant_type") || "authorization_code";
          refreshTokenParam = params.get("refresh_token") || url.searchParams.get("refresh_token") || "";
          codeVerifier = params.get("code_verifier") || url.searchParams.get("code_verifier") || "";
        }
      }

      if (grantType === "refresh_token" || (!code && refreshTokenParam)) {
        if (!refreshTokenParam) {
          return new Response(
            JSON.stringify({ error: "invalid_request", error_description: "refresh_token is required" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const stored = await db
          .prepare(`SELECT value, expiresAt FROM verification WHERE identifier = ?`)
          .bind(refreshTokenParam)
          .first<{ value: string; expiresAt: number }>();

        if (!stored || stored.expiresAt < Date.now()) {
          return new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Invalid or expired refresh_token" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const parsed = JSON.parse(stored.value) as { userId?: string; orgId?: string; email?: string; name?: string; role?: "admin" | "member"; scope?: string };
        if (!parsed.userId || !parsed.orgId) {
          return new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Malformed refresh_token payload" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        await db.prepare(`DELETE FROM verification WHERE identifier = ?`).bind(refreshTokenParam).run();

        const resolvedScope =
          parsed.scope ||
          (parsed.role === "admin"
            ? "openid profile email mcp:read mcp:write mcp:admin offline_access"
            : "openid profile email mcp:read mcp:write offline_access");

        const accessToken = await createAccessToken(
          {
            userId: parsed.userId,
            orgId: parsed.orgId,
            email: parsed.email || "",
            name: parsed.name || "",
            role: parsed.role,
            iss: origin,
            aud: `${origin}/mcp`,
            scope: resolvedScope,
          },
          secret
        );
        const newRefreshToken = `ref_${crypto.randomUUID()}`;
        await db
          .prepare(
            `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(
            `ver_${crypto.randomUUID()}`,
            newRefreshToken,
            JSON.stringify({ userId: parsed.userId, orgId: parsed.orgId, email: parsed.email, name: parsed.name, role: parsed.role, scope: resolvedScope }),
            Date.now() + 30 * 86400000,
            Date.now(),
            Date.now()
          )
          .run();

        return new Response(
          JSON.stringify({
            access_token: accessToken,
            refresh_token: newRefreshToken,
            token_type: "Bearer",
            expires_in: 86400,
            scope: resolvedScope,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (!code) {
        return new Response(JSON.stringify({ error: "invalid_request", error_description: "code is required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const row = await db
        .prepare(`SELECT value, expiresAt FROM verification WHERE identifier = ?`)
        .bind(code)
        .first<{ value: string; expiresAt: number }>();

      if (!row || row.expiresAt < Date.now()) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const data = JSON.parse(row.value);
      if (data.codeChallenge && !(await verifyPkceS256(codeVerifier, String(data.codeChallenge)))) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "PKCE code_verifier verification failed" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      await db.prepare(`DELETE FROM verification WHERE identifier = ?`).bind(code).run();

      const grantedScope =
        data.role === "admin"
          ? "openid profile email mcp:read mcp:write mcp:admin offline_access"
          : "openid profile email mcp:read mcp:write offline_access";

      const accessToken = await createAccessToken(
        {
          userId: data.userId,
          orgId: data.orgId,
          email: data.email,
          name: data.name,
          role: data.role,
          iss: origin,
          aud: `${origin}/mcp`,
          scope: grantedScope,
        },
        secret
      );
      const refreshToken = `ref_${crypto.randomUUID()}`;
      await db
        .prepare(
          `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(
          `ver_${crypto.randomUUID()}`,
          refreshToken,
          JSON.stringify({ userId: data.userId, orgId: data.orgId, email: data.email, name: data.name, role: data.role, scope: grantedScope }),
          Date.now() + 30 * 86400000,
          Date.now(),
          Date.now()
        )
        .run();

      return new Response(
        JSON.stringify({
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "Bearer",
          expires_in: 86400,
          scope: grantedScope,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    } catch {
      return new Response(JSON.stringify({ error: "server_error" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  return null;
}

export function isMcpRequestPath(request: Request, url: URL): boolean {
  return (
    url.pathname === "/mcp" ||
    url.pathname === "/mcp/" ||
    url.pathname === "/sse" ||
    url.pathname === "/message" ||
    (url.pathname === "/" &&
      (request.method === "POST" ||
        Boolean(request.headers.get("accept")?.includes("text/event-stream")) ||
        request.headers.has("authorization")))
  );
}

export async function invokeMcpWithCompat<E>(
  request: Request,
  env: E,
  ctx: ExecutionContext,
  corsHeaders: Record<string, string>,
  mcpHandler: (req: Request, env: E, ctx: ExecutionContext) => Promise<Response>,
  health: { service: string; user: string; company: string; role: string }
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && !request.headers.get("accept")?.includes("text/event-stream")) {
    return new Response(
      JSON.stringify({
        status: "ok",
        endpoint: "/mcp",
        service: health.service,
        transport: "streamable-http",
        authenticated: true,
        user: health.user,
        company: health.company,
        role: health.role,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  const incomingAccept = request.headers.get("accept") || "*/*";
  const prefersSSE = incomingAccept.includes("text/event-stream");
  const reqHeaders = new Headers(request.headers);
  reqHeaders.set("accept", "application/json, text/event-stream");

  let bodyText = "";
  if (request.method === "POST") {
    try {
      bodyText = await request.clone().text();
      if (bodyText) {
        const parsed = JSON.parse(bodyText);
        const claimedVersion = parsed?.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
        if (claimedVersion && !reqHeaders.has("mcp-protocol-version")) {
          reqHeaders.set("mcp-protocol-version", claimedVersion);
        }
        if (parsed?.method && !reqHeaders.has("mcp-method")) {
          reqHeaders.set("mcp-method", parsed.method);
        }
        const targetName = parsed?.params?.name || parsed?.params?.uri || parsed?.params?.taskId;
        if (targetName && !reqHeaders.has("mcp-name")) {
          reqHeaders.set("mcp-name", targetName);
        }
      }
    } catch {}
  }

  const targetUrl = url.pathname === "/" ? `${url.origin}/mcp${url.search}` : request.url;
  const mcpRequest = new Request(targetUrl, {
    method: request.method,
    headers: reqHeaders,
    body: request.method === "POST" && bodyText ? bodyText : undefined,
  });

  const response = await mcpHandler(mcpRequest, env, ctx);

  if (!prefersSSE && response.headers.get("content-type")?.includes("text/event-stream")) {
    const text = await response.text();
    const jsonStr = text
      .split("\n")
      .filter((l: string) => l.startsWith("data:"))
      .map((l: string) => l.replace(/^data:\s*/, ""))
      .join("\n")
      .trim();
    if (jsonStr) {
      return new Response(jsonStr, {
        status: response.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  const newHeaders = new Headers(response.headers);
  Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}
