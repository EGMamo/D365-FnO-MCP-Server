---
appliesTo:
  tools: [search_symbols, list_objects, find_references, find_usages]
match:
  names: ['VendTable', 'VendTrans*', 'VendInvoice*', 'CustTable', 'CustTrans*', 'CustInvoice*', 'LedgerJournal*', 'GeneralJournal*', 'MainAccount', 'PurchTable', 'PurchLine', 'SalesTable', 'SalesLine', 'InventTable', 'InventTrans', 'InventSum']
rank:
  prefer:
    - { field: name, pattern: 'VendTable' }
    - { field: name, pattern: 'VendTrans' }
    - { field: name, pattern: 'VendInvoiceJour' }
    - { field: name, pattern: 'VendInvoiceInfoTable' }
    - { field: name, pattern: 'CustTable' }
    - { field: name, pattern: 'CustTrans' }
    - { field: name, pattern: 'CustInvoiceJour' }
    - { field: name, pattern: 'CustInvoiceTable' }
    - { field: name, pattern: 'LedgerJournalTable' }
    - { field: name, pattern: 'LedgerJournalTrans' }
    - { field: name, pattern: 'GeneralJournalEntry' }
    - { field: name, pattern: 'GeneralJournalAccountEntry' }
    - { field: name, pattern: 'MainAccount' }
    - { field: name, pattern: 'PurchTable' }
    - { field: name, pattern: 'PurchLine' }
    - { field: name, pattern: 'SalesTable' }
    - { field: name, pattern: 'SalesLine' }
    - { field: name, pattern: 'InventTable' }
    - { field: name, pattern: 'InventTrans' }
    - { field: name, pattern: 'InventSum' }
    - { field: name, pattern: 'CustCustomerV3Entity' }
    - { field: name, pattern: 'VendVendorV2Entity' }
note: "Start from the primary table of the business area (VendTable, CustTable, LedgerJournalTable, PurchTable, SalesTable, InventTable...); look-alikes with Tmp, Staging, History or Archive in the name are working or copy tables. Know the document's stage: pending (VendInvoiceInfoTable, CustInvoiceTable for free text) or posted (VendInvoiceJour, CustInvoiceJour)."
---
# Primary Objects per Business Area

> Which standard object a consultant or tester means in each priority business area, so search
> results start from the primary table instead of a look-alike, and the right stage of a document
> (pending or posted) is used.

> **Verify before relying on it:** the names are from the curated business glossary
> (`resolve_business_term`), which drops any name the index does not hold. Confirm with
> `get_table_schema` on your version.

## When to use this

Searching for the object behind a business word in accounts payable, accounts receivable, general
ledger, procurement, sales or inventory, or deciding which table a test or query should read.

## Primary objects

| Area | Master or header | Pending document | Posted document or ledger |
| --- | --- | --- | --- |
| Accounts payable | `VendTable` (vendor, "supplier") | `VendInvoiceInfoTable` / `VendInvoiceInfoLine` ("supplier bill" being entered or approved) | `VendInvoiceJour` / `VendInvoiceTrans`; ledger `VendTrans`, open part `VendTransOpen` |
| Accounts receivable | `CustTable` (customer, "client") | `CustInvoiceTable` / `CustInvoiceLine` (free text invoice) | `CustInvoiceJour` / `CustInvoiceTrans`; ledger `CustTrans`, open part `CustTransOpen` |
| General ledger | `MainAccount` | `LedgerJournalTable` / `LedgerJournalTrans` (journal not yet posted) | `GeneralJournalEntry` / `GeneralJournalAccountEntry` ("accounting entry") |
| Procurement | `PurchTable` / `PurchLine` | | `VendPackingSlipJour` ("purchase receipt"), then the vendor invoice |
| Sales | `SalesTable` / `SalesLine` | | `CustPackingSlipJour` ("delivery note"), then `CustInvoiceJour` |
| Inventory and warehouse | `InventTable` (item) | | `InventTrans` ("stock movement"), `InventSum` with `InventDim` ("stock balance") |
| Data entities | `CustCustomerV3Entity`, `VendVendorV2Entity`, `SalesOrderHeaderV2Entity` | | |
| Security | roles, duties, privileges (search_symbols type `SecurityRole`, `SecurityDuty`) | | `analyze_sod_conflicts` presets for the standard conflict pairs |

## Pitfalls

- A posted document is never edited: correct it with a reversal or a credit note, and read the
  journal (`...Jour`) tables for what was posted.
- Names and addresses of customers and vendors live on the party (`DirPartyTable`), not on
  `CustTable` or `VendTable`.
- Search results prefer the primary tables above only when both the primary table and a look-alike
  are in the same result; other results keep their order.
