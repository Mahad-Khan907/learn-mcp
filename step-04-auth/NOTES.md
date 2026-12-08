https://learn-mcp-step-04.mahadkhan.workers.dev/mcp

# Step 04 Notes: Adding Authorization with Better Auth and D1 (Milestone 1)

## Live Remote MCP Server
- **Live Endpoint URL:** `https://learn-mcp-step-04.mahadkhan.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-04.mahadkhan.workers.dev/`
- **Protected Resource Metadata:** `https://learn-mcp-step-04.mahadkhan.workers.dev/.well-known/oauth-protected-resource`
- **Authorization Server Metadata:** `https://learn-mcp-step-04.mahadkhan.workers.dev/.well-known/oauth-authorization-server`
- **Worker Name:** `learn-mcp-step-04`
- **Database (Cloudflare D1):** `learn-mcp-auth` (`97603bf4-d3b6-4aa2-8a3c-c2b73480a674`)
- **Storage (Cloudflare KV):** `NOTES` (`fea96b7d89b045fa941e93ef09862500`)

---

## 1. Authentication & Multi-Tenant Architecture Overview

This server fulfills **Milestone 1** by transforming the notes connector into an enterprise-grade, multi-tenant remote MCP server protected by OAuth 2.1, with user and organization state persisted in **Cloudflare D1**:

```
┌──────────────┐     1. POST /mcp (no token)     ┌───────────────────────────────────┐
│              │ ──────────────────────────────> │                                   │
│  Claude or   │ <── 401 WWW-Authenticate ────── │      Cloudflare Worker            │
│  ChatGPT     │     (resource_metadata URL)     │       (learn-mcp-step-04)         │
│              │                                 │                                   │
│              │     2. Discovery & Authorize    │  /.well-known/oauth-*-metadata    │
│              │ ──────────────────────────────> │  /oauth/authorize (Sign in & org) │
│              │ <── 302 Redirect with Code ──── │                                   │
│              │                                 │                                   │
│              │     3. Exchange Code for Token  │                                   │
│              │ ──────────────────────────────> │  /oauth/token                     │
│              │ <── 200 { access_token } ────── │  (Issues signed JWT)              │
│              │                                 │                                   │
│              │     4. Authenticated Tools      │  /mcp (Bearer Token verified)     │
│              │ ──────────────────────────────> │  - D1 verifies member role live   │
│              │ <── 200 MCP Response ────────── │  - Scoped to org:<org>:user:<usr> │
└──────────────┘                                 └───────────────────────────────────┘
```

### Core Architecture Components:
1. **OAuth 2.1 & RFC 9470 Resource Server:**
   - Any unauthenticated request to `/mcp` returns HTTP 401 with a `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource`.
   - Claude and ChatGPT automatically inspect this metadata, discover the authorization server endpoints, and prompt the user to sign in.
2. **Better Auth & Cloudflare D1:**
   - 15 relational tables generated and migrated onto Cloudflare D1 (`learn-mcp-auth`), including `user`, `session`, `organization`, `member`, `verification`, and `oauthClient`.
   - The user selects their tenant company upon sign-in.
3. **Live Membership & Role Verification on Every Request:**
   - The access token encapsulates `userId` and `orgId`.
   - On **every incoming tool call**, the server queries D1:
     ```sql
     SELECT m.role, o.name AS orgName, u.name AS userName, u.email
     FROM member m
     JOIN organization o ON m.organizationId = o.id
     JOIN user u ON m.userId = u.id
     WHERE m.userId = ? AND m.organizationId = ?
     ```
   - If an admin revokes a user's membership or downgrades their role in the database, the very next request reflects that change immediately without waiting for token expiration.
4. **Tenant-Scoped KV Data Isolation:**
   - All note records stored in Cloudflare KV follow the strict key hierarchy:
     `org:<orgId>:user:<userId>:note:<noteId>`
   - `list_notes`: Prefix-filtered to `org:<orgId>:user:<userId>:note:`.
   - `get_note` & `delete_note`: Can only access notes matching the caller's specific `orgId` and `userId`. A user in Acme Corp cannot read another Acme user's notes, nor can anyone from Beta Industries access Acme Corp data.
5. **Role-Based Access Control (RBAC):**
   - Tool `list_company_members` checks `store.auth.role === "admin"`.
   - If a member calls this tool, a structured error is returned with `isError: true`:
     `"Unauthorized: Only company admins can list company members. Your current role is 'member'."`

---

## 2. SSO vs Enterprise-Managed Authorization (EMA)

In enterprise customer deployments:
- **Single Sign-On (SSO):** A human employee signs in using their corporate Identity Provider (IdP) via OIDC or SAML (e.g. Okta or Entra ID). The IdP proves *who the employee is*, and Better Auth maps them to an organization and issues a token.
- **Enterprise-Managed Authorization (EMA - MCP Extension):** Designed for autonomous agents running in enterprise environments where no human is present to click a consent button. The enterprise IT admin configures a trust relationship between their IdP and the MCP server once. The IdP issues an Identity Assertion (ID-JAG) directly to the AI agent, which trades it with our authorization server for an access token without human interaction.

---

## 3. Pre-Seeded Test Accounts for Evaluation

| User | Email | Role | Company / Tenant | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **Alice Admin** | `alice@acme.com` | `admin` | Acme Corporation (`org_acme`) | Tests admin privileges (`list_company_members`) and isolated notes. |
| **Bob Sales** | `bob@acme.com` | `member` | Acme Corporation (`org_acme`) | Tests member role rejection on admin tools, and user-level isolation within the same company. |
| **Charlie Beta** | `charlie@beta.com` | `member` | Beta Industries (`org_beta`) | Tests cross-tenant isolation (cannot see or read Acme Corp data). |
| **Custom User** | Dynamic | `admin`/`member` | Dynamic New Company | Test creating brand new companies on the fly during OAuth consent. |

---

## 4. Verification & Testing

### Running Automated Test Suite
```bash
npm run typecheck
npm test
```
All 6 test suites pass, verifying:
1. Health check & metadata responses.
2. RFC 9470 and RFC 8414 discovery compliance.
3. 401 Unauthorized handling on missing tokens.
4. Token invalidation handling.
5. Strict cross-tenant and cross-user data isolation.
6. Role-based access control on `list_company_members`.

### Connecting & Testing in Claude (claude.ai / Claude Desktop)
1. In settings, under **MCP Connectors**, add:
   - **Name:** Stockroom Enterprise Step 04
   - **URL:** `https://learn-mcp-step-04.mahadkhan.workers.dev/mcp`
2. Claude will detect the 401 challenge and show a **Connect / Sign In** button.
3. Clicking it opens the authorization consent page. Select **Alice Admin (Acme Corporation)**.
4. After redirecting back to Claude:
   - **Test 1 (Admin RBAC):** `"Call list_company_members to see my team in Acme Corporation."` -> Returns Alice and Bob.
   - **Test 2 (Tenant note creation):** `"Create a customer note titled 'Enterprise Deal' with content 'Renewal terms approved at $1.5M' and tag 'pricing'."`
   - **Test 3 (Prompt summary):** `"Summarize my customer notes for Acme Corporation."`

### Connecting & Testing in ChatGPT
1. Add Custom MCP Server:
   - **URL:** `https://learn-mcp-step-04.mahadkhan.workers.dev/mcp`
2. Authenticate through the OAuth prompt and run the test prompts.

---

## Milestone 1 Defence Video
- **Video URL:** https://youtu.be/rSLuMvZDI0U?si=Ct6OXvLpeh7CwZbX
- **Walkthrough Duration:** Under 5 minutes
- **Topics Covered:** Working demo, end-to-end tool trace, tenant-isolation architectural decision, and live database role check.

## Reflection
- **What I learned:** How OAuth 2.1 + PKCE binds a caller's user and organization identity to every MCP request via Cloudflare D1.
- **What was hard and how I got past it:** Ensuring PKCE S256 verification and strict refresh-token rotation without leaving any demo shortcuts; solved by enforcing server-side verification rows.
- **What I will learn next on my own:** Modeling normalized relational business data in Neon Postgres.
