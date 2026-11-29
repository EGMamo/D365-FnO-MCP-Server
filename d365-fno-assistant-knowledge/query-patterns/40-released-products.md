---
entities: [EcoResReleasedProductV2Entity]
tables: [InventTable, EcoResProduct]
terms: [released product, item, product]
channels: [odata, xpp]
---
# Read released products

> Items released to a company: `ReleasedProductsV2` or `InventTable`. The shared definition is `EcoResProduct`.

**OData**

```http
GET /data/ReleasedProductsV2?$filter=ItemNumber eq 'A0001'&$select=ItemNumber,ProductName,ItemModelGroupId
```

**X++**

```xpp
InventTable inventTable = InventTable::find(_itemId);
EcoResProduct product = EcoResProduct::find(inventTable.Product);
```

**Pitfalls**

- `InventTable` is per company (`ItemId`); `EcoResProduct` is shared across companies (`DisplayProductNumber`).
- A product master's variants are separate records; variant dimensions are on the variant entity, not the released product.
