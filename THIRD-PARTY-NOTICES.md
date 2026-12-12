# Third-party notices

This file lists third-party components distributed with or required by PHPTer, with their versions and license identifiers. The full license texts are in the vendor or node_modules directories noted below, or in each package's own distribution.

## PHP runtime packages (sso-hub/composer.lock, "packages")

| Package | Version | License | License file |
|---|---|---|---|
| fig/http-message-util | 1.1.5 | MIT | vendor/fig/http-message-util/LICENSE |
| nikic/fast-route | 1.4.0 | BSD-3-Clause | vendor/nikic/fast-route/LICENSE |
| psr/container | 2.0.2 | MIT | vendor/psr/container/LICENSE |
| psr/http-factory | 1.1.0 | MIT | vendor/psr/http-factory/LICENSE |
| psr/http-message | 2.0 | MIT | vendor/psr/http-message/LICENSE |
| psr/http-server-handler | 1.0.2 | MIT | vendor/psr/http-server-handler/LICENSE |
| psr/http-server-middleware | 1.0.2 | MIT | vendor/psr/http-server-middleware/LICENSE |
| psr/log | 3.0.2 | MIT | vendor/psr/log/LICENSE |
| ralouphie/getallheaders | 3.0.3 | MIT | vendor/ralouphie/getallheaders/LICENSE |
| slim/psr7 | 1.8.2 | MIT | vendor/slim/psr7/LICENSE.md |
| slim/slim | 4.16.1 | MIT | vendor/slim/slim/LICENSE.md |
| webonyx/graphql-php | 15.52.5 | MIT | vendor/webonyx/graphql-php/LICENSE |

## Web frontend runtime dependencies (sso-hub/web/package-lock.json)

| Package | Version | License | License file |
|---|---|---|---|
| @angular/common | 22.3.3 | MIT | node_modules/@angular/common/LICENSE |
| @angular/compiler | 22.3.3 | MIT | node_modules/@angular/compiler/LICENSE |
| @angular/core | 22.3.3 | MIT | node_modules/@angular/core/LICENSE |
| @angular/forms | 22.3.3 | MIT | node_modules/@angular/forms/LICENSE |
| @angular/platform-browser | 22.3.3 | MIT | node_modules/@angular/platform-browser/LICENSE |
| @angular/router | 22.3.3 | MIT | node_modules/@angular/router/LICENSE |
| qrcode | 1.5.4 | MIT | node_modules/qrcode/license (no LICENSE file; license from package.json) |
| rxjs | 7.8.2 | Apache-2.0 | node_modules/rxjs/LICENSE.txt |
| tslib | 2.9.1 | 0BSD | node_modules/tslib/LICENSE.txt |

## Word lists

| Component | Source | License | Status |
|---|---|---|---|
| BIP-39 English word list (sso-hub/data/bip39-english.txt and sso-hub/web/src/app/bip39-words.ts) | BIP-0039 specification, bitcoin/bips project (authors: Marek Palatinus, Pavol Rusnak, Aaron Voisine, Sean Bowe) | MIT, as stated in the BIP-39 header ("License: MIT") and its copyright section ("This BIP falls under the MIT License."), added to bitcoin/bips in PR #1680 (merged 2025-02-04). The BIP does not license the word list separately. | Confirmed for the specification. The word list is covered by the specification text. |
