---
appliesTo:
  tools: [search_symbols, get_table_schema, get_method_source, get_method_signature, search_code, get_data_entity_details]
match:
  names: ['SalesTable', 'SalesLine', 'SalesAutoCreate*', 'SalesTableType*', 'LogisticsPostalAddress', 'DirParty']
note: "One sales order for a customer, delivery date and delivery address, as SalesAutoCreate.setSalesTable does: initValue, SalesId from NumberSeq (insert throws without one), CustAccount then initFromCustTable, ShippingDateRequested (insert derives DeliveryDate from it), DeliveryPostalAddress = a LogisticsPostalAddress RecId, insert inside ttsbegin."
reference:
  - SalesAutoCreate.setSalesTable
  - SalesTable.insert
  - SalesTable.initFromCustTable
  - DirParty.createOrUpdatePostalAddress
rank:
  prefer:
    - { field: name, pattern: 'SalesTable' }
    - { field: name, pattern: 'SalesAutoCreate' }
---
# Creating a Sales Order in X++

> One sales order header from code, for a customer, a requested delivery date and a delivery
> address. Facts below were read from the standard method source in application 10.0.2790.105;
> confirm them on your version with `get_method_source`.

## When to use this

A developer asks to create a sales order in code: from a custom form, a service, an integration or a
batch job, with the customer, the date the goods are wanted and where they go.

## Pattern

`SalesAutoCreate.setSalesTable` is the standard method that does this job; read it first and copy its
call order.

1. `salesTable.clear()` and `salesTable.initValue(SalesType::Sales)`.
2. Take the order number from the number sequence:
   `NumberSeq::newGetNum(SalesParameters::numRefSalesId())`, assign `num()` to `SalesId`, and call
   `used()` once the number is assigned. `SalesTable.insert` throws when `SalesId` is empty; it does
   not draw a number itself.
3. Set `CustAccount`, then call `initFromCustTable()`. It copies payment, delivery mode, tax group,
   dimensions and contact data from the customer, so call it before setting anything those overwrite.
4. **Delivery date:** set `ShippingDateRequested` (mandatory on `SalesTable`), or
   `ReceiptDateRequested` when the order is planned on receipt dates. Do not set `DeliveryDate`:
   `insert` overwrites it with `ShippingDateConfirmed`, else `ShippingDateRequested`.
5. **Delivery address:** `DeliveryPostalAddress` holds the `RecId` of a `LogisticsPostalAddress`.
   Use one of the customer's addresses, or create one first with
   `DirParty::constructFromPartyRecId(custTable.Party).createOrUpdatePostalAddress(view, roles)`, which
   returns a `DirPartyPostalAddressView`. `SalesTable.deliveryAddress()` only reads the address.
   Set `DeliveryName` too, as `setSalesTable` does.
6. `validateWrite()`, then `insert()`, inside `ttsbegin`/`ttscommit`: `insert` throws at tts level 0.
7. Lines: `salesLine.initFromSalesTable(salesTable)`, item, quantity, then `SalesLine.createLine(...)`.

## Gotchas / notes

- Names that look right but are not in the standard application (seen in model answers):
  `LogisticsPostalAddress::addressCreate`, `LogisticsPostalAddress::addAddress`,
  `DirParty::createPostalAddress`, `SalesSalesOrderHeaderV2Entity`. Check every name with
  `search_symbols Object.member` before using it.
- An integration from outside F&O usually needs no X++: the `SalesOrderHeaderV2Entity` and
  `SalesOrderLineV2Entity` data entities take the same fields over OData or Data management.
- Excel uploads: see d365kb://26-sales-orders-from-excel.

## Related

- d365kb://10-transactions
- d365kb://26-sales-orders-from-excel
- d365kb://27-business-area-primary-objects
