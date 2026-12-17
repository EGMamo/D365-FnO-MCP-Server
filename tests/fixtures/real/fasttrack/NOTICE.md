# Real Finance and Operations metadata (conformance corpus)

The files under this folder are Microsoft-authored X++ metadata (AOT XML and label files), copied
unchanged from the Dynamics 365 FastTrack Implementation Assets repository:

- Source: https://github.com/microsoft/Dynamics-365-FastTrack-Implementation-Assets
- Commit: 08dbb6952dd486680545f7613a92e6008ad4a27d (2026-12-16)
- License: MIT (reproduced below)

Only the folder layout changed, so the tree reads as a `PackagesLocalDirectory` (`<Package>/<Model>/<AxType>/<Name>.xml`):

| Here | Source folder |
|---|---|
| `SABatchTracing/SABatchTracing/` | `Administration/BatchTracing/Metadata/SABatchTracing/SABatchTracing/` |
| `CET/CET/` | `ERP/Commerce/Essentials/Telemetry/Metadata/CET/CET/` |
| `CreditCardTokenMigration/CreditCardTokenMigration/` | `ERP/Commerce/BetterTogether/CreditCardTokenMigration/ProjectItem/` (no package folder in the source) |

`tests/realCorpus.test.ts` indexes this tree and checks the result. Do not edit the files: they are
evidence of what real metadata looks like. To refresh them, copy a newer commit and update the
commit above and the counts in the test.

## License

MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE
