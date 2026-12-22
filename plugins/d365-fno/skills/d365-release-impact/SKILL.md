---
name: d365-release-impact
description: Prepare a Dynamics 365 Finance and Operations environment for a service update or an upcoming feature. Reads what Microsoft changed, removed or plans (What's new pages on Microsoft Learn, the public Microsoft roadmap) and maps each feature to indexed AOT objects and to the custom code that extends or uses them. Use for questions about a 10.0.x version, a release wave, the roadmap, deprecated features, or what to regression test after an update.
---
# Checking the impact of a release on custom code

Microsoft's pages say what changes; the d365-fno tools say which of your objects sit in the same area. The link between
the two is a judgement from names, not a Microsoft impact analysis, so every result is a place to review and test.

## Privacy

Search the web, Microsoft Learn and the roadmap only with public words: product, version, feature name, standard object
names. Never put custom object names, prefixes, customer names or code into those searches.

## 1. Read what changes

Settle the scope first: the products in use, and the version now and the version after the update.
The index has its application version: `local_index_status` gives it when d365-fno is the gateway (`standardIndex.appVersion`),
`get_index_stats` on a hosted server. A gateway without a hosted server refuses `get_index_stats`.

| Question | Source |
| --- | --- |
| What a version contains | The "What's new" page of that version, one per product, plus the platform updates page |
| What is removed or deprecated | The "Removed or deprecated features" pages |
| What is planned | The Microsoft roadmap |

Read Learn pages with the Microsoft Learn MCP server (or any web fetch tool). Start from the lists of versions, all under
`https://learn.microsoft.com/dynamics365/`:

- Finance: `finance/get-started/whats-new-home-page`
- Supply Chain Management: `supply-chain/get-started/whats-new-home-page`
- Commerce: `commerce/get-started/whats-new-home-page`
- Platform: `fin-ops-core/fin-ops/get-started/whats-new-home-page`
- Removed or deprecated: `fin-ops-core/fin-ops/get-started/removed-deprecated-features-home-page`

An update over several versions brings the changes of every version in between, so read each page. The "Enabled by" column
matters: a feature that is on by default or mandatory reaches you with the update, one under feature management only
when someone turns it on. Pages also list features removed from feature management, which can no longer be turned off.

**Planned features.** Microsoft published its last release plans on Learn for 2026 release wave 1 (to September 2026) and
retired releaseplans.microsoft.com in November 2026. The old plans under `release-plan/` are history: do not present them
as current. New plans are on the roadmap at <https://aka.ms/AIatWorkroadmap>, which Microsoft's public Release
Communications MCP server also answers (`https://www.microsoft.com/releasecommunications/mcp`, no sign-in):

- If its tools are in this chat, list roadmap items with the filter `products/any(p: p eq 'Dynamics 365 Finance')`. Other
  products: `Dynamics 365 Supply Chain Management`, `Dynamics 365 Commerce`, `Dynamics 365 Project Operations`,
  `Dynamics 365 Human Resources`, `Dynamics 365 Finance and Operations cross-app`. Lists hold 50 items a page and
  cut the descriptions, so page on and get an item by its ID before you judge it.
- If they are not, say that you did not check planned features and offer the server's address. Do not answer from
  memory: dates move.

## 2. Map each feature to objects

1. Take two to six AOT name fragments from the feature's own words. Business words usually map to a prefix:

   | Words | Prefix | Words | Prefix |
   | --- | --- | --- | --- |
   | vendor, supplier | `Vend` | warehouse | `WHS` |
   | customer | `Cust` | transportation | `TMS` |
   | inventory, item | `Invent` | production, manufacturing | `Prod` |
   | purchase, procurement | `Purch` | planning | `ReqPlan` |
   | sales | `Sales` | quality | `InventQuality` |
   | ledger | `Ledger` | project | `Proj` |
   | payment | `Payment`, `Paym` | expense | `TrvExp` |
   | commerce, retail | `Retail` | worker, employee | `HcmWorker` |
   | subscription billing | `SubBill` | intercompany | `InterCompany` |

   `resolve_business_term` and `search_labels_fts` find objects from other words.
2. Run `search_symbols` for each fragment, with `type` for tables, classes, forms and data entities. Prefer combined
   fragments (`VendInvoice`) over a bare prefix, which matches hundreds of objects. Keep the few objects the feature
   description really concerns, and drop names that only share a word.

## 3. Find the custom code that touches them

1. `list_models` shows the indexed models. Which are the customer's own or an ISV's is often clear from the name; ask when
   it is not.
2. For each standard object kept, collect what comes from those models:
   - `find_extensions`: Chain of Command classes and event handlers. These are the first to break or to be skipped.
   - `find_references`: table, form and entity extensions, relations and data sources.
   - `analyze_impact`: dependents of dependents, for a central table or class.
   - `find_usages` for compiler call sites, when an XRef snapshot is imported.
3. For a removed or deprecated feature or API, `search_code` for its class, method or table name.
4. Read the custom method with `get_method_source` before you call it affected.

If no object matches, say so. That means no name matched, not that nothing is affected. If the index holds only standard
or only custom models, say which half is missing.

## Answer

Group by version and product. For each feature give its name with a link, how it is enabled, its date or status with the
source, the custom objects to review with their model and the reason, and what to test. List features with no custom match in
one line. Keep what the sources state apart from what you inferred from names. End with a short regression-test list, most
exposed processes first, and advise testing in a sandbox on the new version with the feature on.
