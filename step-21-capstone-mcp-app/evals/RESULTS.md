# Step 21 — Evaluation & Contract Verification Results

> **Note:** This script performs a static contract check verifying that every prompt's `expected_tool` and `expected_screen` exist in `src/index.ts`. Live LLM connector evals require `ANTHROPIC_API_KEY` (`NOT RUN` here). See `NOTES.md` for manual pass observations in `claude.ai` and ChatGPT.

| ID | Role | Expected Tool | Expected Screen | Static Contract |
|---|---|---|---|---|
| E01 | worker | `list_stock` | `ui://widgets/stock-table.html` | REGISTERED |
| E02 | worker | `list_stock` | `ui://widgets/stock-table.html` | REGISTERED |
| E03 | worker | `list_stock` | `ui://widgets/stock-table.html` | REGISTERED |
| E04 | manager | `get_inventory_kpis` | `ui://widgets/inventory-kpi.html` | REGISTERED |
| E05 | manager | `get_inventory_kpis` | `ui://widgets/inventory-kpi.html` | REGISTERED |
| E06 | worker | `list_suppliers` | text/JSON | REGISTERED |
| E07 | worker | `open_reorder_form` | `ui://widgets/reorder-form.html` | REGISTERED |
| E08 | worker | `adjust_stock` | text/JSON | REGISTERED |
| E09 | manager | `adjust_stock` | text/JSON | REGISTERED |
| E10 | worker | `get_purchase_order` | `ui://widgets/po-card.html` | REGISTERED |
| E11 | worker | `get_purchase_order` | `ui://widgets/po-card.html` | REGISTERED |
| E12 | worker | `create_purchase_order` | `ui://widgets/po-card.html` | REGISTERED |
| E13 | manager | `approve_purchase_order` | `ui://widgets/po-card.html` | REGISTERED |
| E14 | worker | `add_to_po_draft` | `ui://widgets/po-card.html` | REGISTERED |
| E15 | worker | `add_to_po_draft` | `ui://widgets/po-card.html` | REGISTERED |
| E16 | worker | `view_po_draft` | `ui://widgets/po-card.html` | REGISTERED |
| E17 | worker | `submit_po_draft` | `ui://widgets/po-card.html` | REGISTERED |
| E18 | worker | `clear_po_draft` | text/JSON | REGISTERED |
| E19 | worker | `bulk_import_stock` | text/JSON | REGISTERED |
| E20 | worker | `get_import_status` | text/JSON | REGISTERED |
| E21 | worker | `search_supplier_terms` | text/JSON | REGISTERED |
| E22 | worker | `search_supplier_terms` | text/JSON | REGISTERED |
| E23 | manager | `search_supplier_terms` | text/JSON | REGISTERED |
| E24 | worker | `search_supplier_terms` | text/JSON | REGISTERED |
| E25 | manager | `list_audit_logs` | text/JSON | REGISTERED |

**Static Contract Check:** 25/25 tool/screen contracts registered. **Automated LLM Connector Run:** NOT RUN (no API key).
