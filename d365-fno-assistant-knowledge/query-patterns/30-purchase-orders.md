---
entities: [PurchPurchaseOrderHeaderV2Entity, PurchPurchaseOrderLineV2Entity]
tables: [PurchTable, PurchLine]
terms: [purchase order, open purchase order, purchase order line]
channels: [odata, xpp]
---
# Read purchase orders and their lines

> Purchase order headers (`PurchaseOrderHeadersV2`, `PurchTable`) and lines (`PurchaseOrderLinesV2`, `PurchLine`), filtered by status.

**OData**

```http
GET /data/PurchaseOrderHeadersV2?$filter=PurchaseOrderStatus eq Microsoft.Dynamics.DataEntities.PurchStatus'Backorder'&$select=PurchaseOrderNumber,OrderVendorAccountNumber,PurchaseOrderStatus
GET /data/PurchaseOrderLinesV2?$filter=PurchaseOrderNumber eq 'PO-000123'
```

**X++**

```xpp
PurchTable purchTable;
PurchLine purchLine;

while select purchTable
    where purchTable.PurchStatus == PurchStatus::Backorder
    join purchLine
        where purchLine.PurchId == purchTable.PurchId
{
}
```

**Pitfalls**

- "Open" means `PurchStatus::Backorder` (label "Open order").
- Confirmation and approval state are separate fields from `PurchStatus`; check `get_data_entity_details` for them.
