---
channels: [odata]
---
# OData query basics for F&O entities

> Rules that hold for every public data entity at `/data/<PublicCollectionName>`. Entity-specific recipes build on these.

- **Company scope.** A request reads the caller's default company only. Add `cross-company=true` to read every
  company, and filter on `dataAreaId` to pick some: `/data/CustomersV3?cross-company=true&$filter=dataAreaId eq 'usmf'`.
- **Keys.** Company-specific entities have `dataAreaId` in their key. Address one record with every key field:
  `/data/CustomersV3(dataAreaId='usmf',CustomerAccount='US-001')`. Get the key with `check_entity_odata_readiness`.
- **Enum values** are filtered with the enum's AOT name and the value's name, not its label or number:
  `$filter=SalesOrderStatus eq Microsoft.Dynamics.DataEntities.SalesStatus'Backorder'`. Get value names with
  `get_enum_values`.
- **Dates and times** are unquoted ISO 8601 in UTC: `$filter=CreatedDateTime ge 2026-01-01T00:00:00Z`.
- **Strings.** `eq` with `*` as a wildcard matches patterns: `$filter=Name eq '*Contoso*'`. Quote doubling escapes
  a single quote (`'O''Brien'`).
- **Select and expand.** Always send `$select` with the fields the code needs; entities are wide. `$expand` takes
  a navigation property, which is the role name of a relation declared on the entity (`get_entity_relationships`,
  source `entity-relation`). Table relations are not navigation properties.
- **Paging.** The service returns at most 10,000 records per page and an `@odata.nextLink` for the rest; follow
  it rather than computing `$skip`. `$top` and `$count=true` work as usual.
- **Not for bulk.** OData is for transactional reads and writes. Use Data management (DMF) packages or
  recurring integrations for large volumes.
