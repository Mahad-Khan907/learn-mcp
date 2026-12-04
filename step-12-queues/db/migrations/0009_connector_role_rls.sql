-- Migration 0009: Least-Privilege Connector Role (NOBYPASSRLS)
-- Ensures the runtime connector role cannot bypass PostgreSQL FORCE ROW LEVEL SECURITY.

CREATE ROLE mcp_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mcp_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM mcp_connector;
GRANT mcp_connector TO neondb_owner;
