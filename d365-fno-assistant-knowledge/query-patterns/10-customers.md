---
entities: [CustCustomerV3Entity]
tables: [CustTable, DirPartyTable]
terms: [customer, customer account]
channels: [odata, xpp]
---
# Read customers

> Customer accounts through the `CustomersV3` entity set or `CustTable` in X++. The name lives on the party.

**OData**

```http
GET /data/CustomersV3?cross-company=true&$filter=dataAreaId eq 'usmf' and CustomerGroupId eq '10'&$select=CustomerAccount,OrganizationName,CustomerGroupId
GET /data/CustomersV3(dataAreaId='usmf',CustomerAccount='US-001')
```

**X++**

```xpp
CustTable custTable = CustTable::find(_accountNum);
str name = custTable.name();            // the party name, from DirPartyTable

while select crossCompany custTable
    where custTable.CustGroup == _custGroup
{
    // custTable.DataAreaId says which company the row belongs to
}
```

**Pitfalls**

- `CustTable` has no name field: read `custTable.name()` or join `DirPartyTable` on `CustTable.Party == DirPartyTable.RecId`.
- Customer accounts are per company: the same `AccountNum` can exist in several companies, so key on `dataAreaId` too.
