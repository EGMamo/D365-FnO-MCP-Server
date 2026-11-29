---
tables: [InventSum, InventDim]
terms: [on-hand, on hand inventory, available stock]
channels: [xpp]
---
# Read on-hand inventory

> Quantities on hand per item and inventory dimensions, from `InventSum` through the `InventOnhand` class.

**X++**

```xpp
InventDim inventDim;
inventDim.InventSiteId = _siteId;
inventDim.InventLocationId = _warehouseId;
inventDim = InventDim::findOrCreate(inventDim);

InventDimParm inventDimParm;
inventDimParm.initFromInventDim(inventDim);

InventOnhand onhand = InventOnhand::newItemDim(_itemId, inventDim, inventDimParm);
InventQty available = onhand.availPhysical();
```

**Pitfalls**

- Never write `InventSum`; it is maintained by inventory posting.
- Summing `InventSum` yourself must group by the dimensions you care about through `InventDim` (join on
  `InventDimId`); `InventOnhand` does this for you.
- For OData, resolve the on-hand entity with `resolve_business_term` ("on-hand") and check its key first.
