---
entities: [SalesOrderHeaderV2Entity, SalesOrderLineV2Entity]
tables: [SalesTable, SalesLine]
terms: [sales order, open sales order, sales order line]
channels: [odata, xpp]
---
# Read sales orders and their lines

> Sales order headers (`SalesOrderHeadersV2`, `SalesTable`) and lines (`SalesOrderLinesV2`, `SalesLine`), filtered by status.

**OData**

```http
GET /data/SalesOrderHeadersV2?$filter=SalesOrderStatus eq Microsoft.Dynamics.DataEntities.SalesStatus'Backorder'&$select=SalesOrderNumber,OrderingCustomerAccountNumber,SalesOrderStatus
GET /data/SalesOrderLinesV2?$filter=SalesOrderNumber eq 'SO-000123'&$select=SalesOrderNumber,ItemNumber,OrderedSalesQuantity
```

**X++**

```xpp
SalesTable salesTable;
SalesLine salesLine;

while select salesTable
    where salesTable.SalesStatus == SalesStatus::Backorder
    join salesLine
        where salesLine.SalesId == salesTable.SalesId
{
    // one row per open order line
}
```

**Pitfalls**

- "Open" means `SalesStatus::Backorder` (label "Open order"); there is no `Open` value.
- Return orders are `SalesTable` rows with `SalesType::ReturnItem`; exclude or include them on purpose.
- Read lines with a filter on the order number rather than expanding from the header when the header set is large.
