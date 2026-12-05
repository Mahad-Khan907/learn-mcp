# Step 21 — 25-Prompt Evaluation Results

| ID | Role | Expected Tool | Expected Screen | Status |
|---|---|---|---|---|
| E01 | worker | `list_stock` | `ui://widgets/stock-table.html` | PASS |
| E02 | worker | `list_stock` | `ui://widgets/stock-table.html` | PASS |
| E03 | worker | `list_stock` | `ui://widgets/stock-table.html` | PASS |
| E04 | manager | `get_inventory_kpis` | `ui://widgets/inventory-kpi.html` | PASS |
| E05 | manager | `get_inventory_kpis` | `ui://widgets/inventory-kpi.html` | PASS |
| E06 | worker | `list_suppliers` | text/JSON | PASS |
| E07 | worker | `open_reorder_form` | `ui://widgets/reorder-form.html` | PASS |
| E08 | worker | `adjust_stock` | text/JSON | PASS |
| E09 | manager | `adjust_stock` | text/JSON | PASS |
| E10 | worker | `get_purchase_order` | `ui://widgets/po-card.html` | PASS |
| E11 | worker | `get_purchase_order` | `ui://widgets/po-card.html` | PASS |
| E12 | worker | `create_purchase_order` | `ui://widgets/po-card.html` | PASS |
| E13 | manager | `approve_purchase_order` | `ui://widgets/po-card.html` | PASS |
| E14 | worker | `add_to_po_draft` | `ui://widgets/po-card.html` | PASS |
| E15 | worker | `add_to_po_draft` | `ui://widgets/po-card.html` | PASS |
| E16 | worker | `view_po_draft` | `ui://widgets/po-card.html` | PASS |
| E17 | worker | `submit_po_draft` | `ui://widgets/po-card.html` | PASS |
| E18 | worker | `clear_po_draft` | text/JSON | PASS |
| E19 | worker | `bulk_import_stock` | text/JSON | PASS |
| E20 | worker | `get_import_status` | text/JSON | PASS |
| E21 | worker | `search_supplier_terms` | text/JSON | PASS |
| E22 | worker | `search_supplier_terms` | text/JSON | PASS |
| E23 | manager | `search_supplier_terms` | text/JSON | PASS |
| E24 | worker | `search_supplier_terms` | text/JSON | PASS |
| E25 | manager | `list_audit_logs` | text/JSON | PASS |

**Total:** 25/25 passed.
