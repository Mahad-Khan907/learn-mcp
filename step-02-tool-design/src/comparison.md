# Tool Design Comparison: Good vs. Bad Design

This document analyzes the differences between the production notes tools in `src/index.ts` and the anti-pattern in `src/bad-tool.ts`.

---

## 1. Tool Naming & Granularity

- **Good (`create_note`, `get_note`, `list_notes`, `delete_note`):**
  - Follows standard **Pattern A: One tool per action**.
  - Names are specific, unambiguous verbs describing exact functionality.
  - The model does not need to guess how to format a generic multi-purpose action flag.
- **Bad (`manageNote`):**
  - Overloaded "Swiss Army knife" tool trying to handle creation, retrieval, updates, and deletion under one name.
  - Causes frequent hallucinations where the model attempts to invoke sub-commands or pass nested parameters incorrectly.

---

## 2. Tool Descriptions as Prompts

- **Good:**
  - Every tool has an action-oriented description stating *what* it does, *when* to use it, and *what prerequisite tools* should be called first (e.g. "Use list_notes first before get_note to find the right note ID").
  - Descriptions guide LLM routing with zero ambiguity.
- **Bad:**
  - Empty or missing description (`""`).
  - The model only has the tool name `manageNote` to guess its purpose, causing tool selection failures or omission.

---

## 3. Schemas as Guardrails

- **Good:**
  - Strict Zod schemas with `.min()`, `.max()`, and `.describe()` on every field.
  - Rejects malformed requests (e.g. empty titles, oversized payloads) before execution.
- **Bad:**
  - `payload: z.any()`.
  - Gives the LLM no JSON Schema to inspect, leading to random object shapes, missing properties, and runtime crashes.

---

## 4. Safety & Host Annotations

- **Good:**
  - `readOnlyHint: true` on `list_notes` and `get_note`: Allows Claude Desktop and ChatGPT to auto-run queries without annoying confirmation prompts.
  - `destructiveHint: true` on `delete_note`: Informs the client host that data is being permanently deleted, triggering safe confirmation dialogues.
- **Bad:**
  - No annotations: The host assumes worst-case behavior or fails to protect critical user data.

---

## 5. Recoverable Error Handling

- **Good:**
  - Returns friendly, descriptive error messages explaining what went wrong and what the model should do next (e.g. `Note with ID "xyz" was not found. Call list_notes to check available note IDs.`).
- **Bad:**
  - Throws unhandled exceptions (`throw new Error("fail")`), resulting in HTTP 500 errors or terminated model sessions.
