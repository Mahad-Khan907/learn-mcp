https://learn-mcp-step-05.mahadkhan.workers.dev/mcp

# Step 05 Notes: Relational Databases and Normal Forms with Neon

## Defence Video
- URL: <PENDING_DEFENCE_VIDEO_URL>

---

## Architecture & Relational Database Overview

In this step, we introduced a serverless relational database (**Neon PostgreSQL**) as our system of record for business sales data, while retaining **Cloudflare D1** for authentication and tenant memberships.

All sales queries run via safe, pre-compiled, fixed SQL statements inside three read-only tools:
1. `describe_schema`: Inspects tables, columns, primary keys, and foreign keys.
2. `answer_business_question`: Answers 10 parameterized executive questions (`monthly_revenue`, `top_products`, `best_customers`, etc.).
3. `compare_designs`: Directly compares flat spreadsheet anomalies against 3NF normalized results.

---

## Walkthrough of Normal Forms (1NF, 2NF, 3NF)

### 1. The Flat Sales Spreadsheet (`staging.flat_sales`)
A raw spreadsheet containing order lines repeated customer and product information on every row.
- **Update Anomaly:** If a customer changes their city (e.g. Alpha Corp moving to Chicago), updating only one row leaves earlier orders showing Austin, creating conflicting addresses.
- **Insert Anomaly:** A new product cannot be added to the catalog until a customer actually purchases it, because rows require an `order_id`.
- **Delete Anomaly:** If the only order placed by a small customer is cancelled and deleted, all history of that customer's address and email is lost forever.
- **Multi-Product Cell Anomaly:** Cells containing comma-separated product lists (e.g., `'SKU-001, SKU-002'`) prevent arithmetic aggregation and price lookups.

### 2. First Normal Form (1NF: `nf1.sales_1nf`)
- **Rule:** Every cell must contain a single, atomic value; no repeating groups or composite values; uniquely identifiable rows.
- **Implementation:** Split multi-product entries into separate individual order line rows. Formed a composite primary key: `(org_id, order_id, line_number)`.

### 3. Second Normal Form (2NF: `nf2.orders_2nf`, `nf2.order_items_2nf`)
- **Rule:** Must be in 1NF, and every non-key column must depend on the *entire* candidate key (no partial functional dependencies).
- **Implementation:**
  - In `(org_id, order_id, line_number)`, customer details (`customer_name`, `customer_email`, `customer_city`) depended only on `(org_id, order_id)`.
  - Split into:
    - `orders_2nf`: `(org_id, order_id)` -> `order_date`, `customer_name`, `customer_email`, `customer_city`
    - `order_items_2nf`: `(org_id, order_id, line_number)` -> `product_id`, `product_name`, `category`, `unit_price`, `quantity`, `line_total`

### 4. Third Normal Form (3NF: Production Schema)
- **Rule:** Must be in 2NF, and no non-key column may depend on another non-key column (no transitive dependencies).
- **Implementation:**
  - `customer_city` depended on `customer_id` (not the order itself).
  - `category` depended on `product_id` (not the order line).
  - Created 5 distinct tables:
    1. `customers`: `(org_id, customer_id)` -> `name`, `email`, `city`
    2. `categories`: `(org_id, category_id)` -> `name`, `description`
    3. `products`: `(org_id, product_id)` -> `category_id`, `name`, `catalog_price`
    4. `orders`: `(org_id, order_id)` -> `customer_id`, `order_date`
    5. `order_items`: `(org_id, order_id, line_number)` -> `product_id`, `unit_price`, `quantity`, `line_total`

### 5. The Copy We Keep on Purpose: `unit_price`
`order_items.unit_price` deliberately copies the catalog price at the exact moment of purchase. If the catalog price changes next month, historical sales revenue must not change retroactively.

### 6. Tenant-Isolated Multi-Tenancy
Every table and every foreign key incorporates `org_id`. A foreign key from `orders` to `customers` references `(org_id, customer_id)`, guaranteeing that an order belonging to tenant A can never link to a customer belonging to tenant B.

---

## Mermaid Entity-Relationship (ER) Diagram

```mermaid
erDiagram
    ORGANIZATION ||--o{ CUSTOMER : owns
    ORGANIZATION ||--o{ CATEGORY : owns
    ORGANIZATION ||--o{ PRODUCT : owns
    ORGANIZATION ||--o{ ORDER : owns
    ORGANIZATION ||--o{ ORDER_ITEM : owns

    CUSTOMER ||--o{ ORDER : places
    CATEGORY ||--o{ PRODUCT : classifies
    ORDER ||--|{ ORDER_ITEM : contains
    PRODUCT ||--o{ ORDER_ITEM : referenced_in

    CUSTOMER {
        text org_id PK
        text customer_id PK
        text name
        text email
        text city
        timestamp created_at
    }

    CATEGORY {
        text org_id PK
        text category_id PK
        text name
        text description
    }

    PRODUCT {
        text org_id PK
        text product_id PK
        text category_id FK
        text name
        numeric catalog_price
        text description
    }

    ORDER {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        timestamp created_at
    }

    ORDER_ITEM {
        text org_id PK
        text order_id PK, FK
        integer line_number PK
        text product_id FK
        numeric unit_price "Copy on purpose"
        integer quantity
        numeric line_total
    }
```

## Reflection
- **What I learned:** Designing a 3NF relational schema in Neon Postgres so customer, product, and order facts never duplicate.
- **What was hard and how I got past it:** Writing clean parameterized SQL queries without leaking raw database errors; solved by centralizing query helpers and error sanitization.
- **What I will learn next on my own:** Enforcing database-level row isolation with PostgreSQL Row-Level Security.
