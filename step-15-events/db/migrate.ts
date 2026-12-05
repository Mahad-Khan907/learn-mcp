import { neon } from "@neondatabase/serverless";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper to read local .dev.vars file for DATABASE_URL if not present in process.env
function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("DATABASE_URL=")) {
        return trimmed.replace(/^DATABASE_URL=/, "").replace(/^["']|["']$/g, "").trim();
      }
    }
  }
  throw new Error(
    "DATABASE_URL is not set. Please set DATABASE_URL in .dev.vars or your environment variables."
  );
}

function splitSqlStatements(sqlText: string): string[] {
  const stripped = sqlText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => {
      const idx = line.indexOf("--");
      return idx !== -1 ? line.slice(0, idx) : line;
    })
    .join("\n");

  return stripped
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function runMigrations() {
  const connectionString = getDatabaseUrl();
  console.log("Connecting to Neon Postgres...");
  const sql = neon(connectionString);

  // Create schema_migrations table
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `;

  const migrationsDir = path.resolve(__dirname, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  console.log(`Found ${files.length} migration file(s).`);

  const appliedRows = await sql`SELECT name FROM schema_migrations;`;
  const appliedNames = new Set(appliedRows.map((r: any) => r.name));

  for (const file of files) {
    if (appliedNames.has(file)) {
      console.log(`- Skipping ${file} (already applied)`);
      continue;
    }

    console.log(`> Applying migration: ${file}...`);
    const filePath = path.join(migrationsDir, file);
    const content = fs.readFileSync(filePath, "utf-8");

    const statements = splitSqlStatements(content);
    for (const stmt of statements) {
      await sql(stmt);
    }

    await sql`INSERT INTO schema_migrations (name) VALUES (${file});`;
    console.log(`✓ Migration ${file} applied successfully.`);
  }

  console.log("\nAll Neon migrations are up to date!");
}

runMigrations().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
