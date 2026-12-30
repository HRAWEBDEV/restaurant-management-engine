# Changelog

## [0.6.0](https://github.com/HRAWEBDEV/restaurant-management-engine/compare/restaurant-management-engine-v0.5.0...restaurant-management-engine-v0.6.0) (2026-12-30)


### Features

* **activity:** add workspace activity feed endpoint ([d5369b1](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/d5369b174067d0ad7593bb1abcd6613ff87c163e))
* **api:** add reorder routes for floor sections and kitchen stations ([5980e8a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/5980e8a30cfa5dc7801caa9a3acc892b6783b874))
* **api:** collect tenant headers in the swagger ui authorize dialog ([ae8680a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/ae8680aacf36957a72c41e1ea611436fea654943))
* **api:** persist swagger ui authorize values across reloads ([0649ef6](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/0649ef636b8629471d7e87203c6f883f7c7f794c))
* **auth:** add user session list and revoke routes ([30d56db](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/30d56dba97f5b74c1c4d195af2fc8a0c37550b71))
* **catalog:** add availability windows, price resolution, and the POS menu read ([d7feb89](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/d7feb89cffbd10fae4fc7e1b46e4411ac7ee6582))
* **catalog:** add item variants with signed price deltas ([b1cf137](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b1cf137e75e7319e06c1a3570b84d8f56f94d6d4))
* **catalog:** add kitchen stations and menu items with the 86 switch ([38acafc](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/38acafcb7c1573d2b1b0c438d1be63a548e8dd4d))
* **catalog:** add menu item image delete route ([e7a1373](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/e7a1373e335ed458d3afc4e6afd57c5a762b5488))
* **catalog:** add modifier groups with modifiers, attachments, and nesting ([fa211ed](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/fa211edfda636acd466d9778856d614147fdc199))
* **catalog:** expose the currency minor-unit exponent on money responses ([b46ff5b](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b46ff5bbc3d76f1eb97740d0235776ba2ddb0acc))
* **events:** add domain events scaffold with SSE stream and webhook delivery ([74b240a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/74b240a122c0bc00e9f17ebca3179613070b2631))
* **floor:** add restore routes for archived tables and sections ([a722d79](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/a722d79f782581453245cdcb84205fc1ec738a12))
* **floor:** add sections, tables, and reservations with the table state machine ([a33b15a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/a33b15aa2fb5cff02110c878b8ca6c3d622ccb48))
* **foundations:** add owner invariant, workspace settings, and index pay-down ([8831875](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/8831875b77349b05b1ed37253e291115d548aa3e))
* **foundations:** add tenant context helpers, domain permission catalog, and tenancy test factories ([fa2173a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/fa2173a95af00d534b7dc1934a0bf6c076c3e08d))
* **inventory:** add draft purchase order editing and list pagination/filters ([56a334c](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/56a334ca592f2a0991f2dc18b8c1e820afa5b931))
* **inventory:** add recipes and stock tracking with the append-only movement ledger ([96938a3](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/96938a3cb5041665d0d3bb3c259fc284101b0ea4))
* **inventory:** add system unit conversion seed data and bulk-add route ([fb8a6d6](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/fb8a6d6829804908fbdde496c92b9351c8d3a3a3))
* **invitations:** add decline invitation endpoint ([b4a1bf8](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b4a1bf81cfd378bb25c9fc60e5d3d9556ac24323))
* **kitchen:** add kitchen tickets with the KDS queue flow ([df77b18](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/df77b1851988eb1c9ffcf45d91c31f0d341bc183))
* **orders:** add order lifecycle with line items, courses, checks, and discounts ([a715e92](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/a715e92e3d5d1536061fc6b29291f2fe4a13b557))
* **permissions:** add GET /permissions permission catalog endpoint ([3b2cee2](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/3b2cee2c24984fe06a25f2333c1eb19e16439c9e))
* **users:** add organization-scoped direct user creation ([362817e](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/362817ed14b376bccd9f3c8d3d6c0d8b24cf93a5))
* **workspaces:** add leave workspace endpoint ([3973039](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/39730391e442ba704f253950cfb7cbd8a5d1ed3b))
* **workspaces:** add POST /workspaces/{id}/members route ([9a4d437](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/9a4d437a73a52891990180cff7f97e3ea033d97b))
* **workspaces:** set money-time settings at workspace creation ([7881cc0](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/7881cc0ef980b2b916c48b5f1ed26c2cf8864235))


### Bug Fixes

* **users:** show workspaceId in the Swagger request example ([b19007c](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b19007c217064cb9179b9eaddd4c7cb4ee1c9164))
* **workspaces:** list only workspaces the user can reach ([479abc6](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/479abc6c2f7b7d7e2102e82bbae3b1a56cbc6ae6))

## [0.5.0](https://github.com/HRAWEBDEV/restaurant-management-engine/compare/restaurant-manager-api-v0.4.0...restaurant-manager-api-v0.5.0) (2026-12-27)


### Features

* **api:** add reorder routes for floor sections and kitchen stations ([5980e8a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/5980e8a30cfa5dc7801caa9a3acc892b6783b874))
* **api:** collect tenant headers in the swagger ui authorize dialog ([ae8680a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/ae8680aacf36957a72c41e1ea611436fea654943))
* **api:** persist swagger ui authorize values across reloads ([0649ef6](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/0649ef636b8629471d7e87203c6f883f7c7f794c))
* **catalog:** add menu item image delete route ([e7a1373](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/e7a1373e335ed458d3afc4e6afd57c5a762b5488))
* **floor:** add restore routes for archived tables and sections ([a722d79](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/a722d79f782581453245cdcb84205fc1ec738a12))
* **inventory:** add system unit conversion seed data and bulk-add route ([fb8a6d6](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/fb8a6d6829804908fbdde496c92b9351c8d3a3a3))
* **kitchen:** add kitchen tickets with the KDS queue flow ([df77b18](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/df77b1851988eb1c9ffcf45d91c31f0d341bc183))
* **workspaces:** set money-time settings at workspace creation ([7881cc0](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/7881cc0ef980b2b916c48b5f1ed26c2cf8864235))

## [0.4.0](https://github.com/HRAWEBDEV/restaurant-management-engine/compare/restaurant-manager-api-v0.3.0...restaurant-manager-api-v0.4.0) (2026-12-12)


### Features

* **catalog:** expose the currency minor-unit exponent on money responses ([b46ff5b](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b46ff5bbc3d76f1eb97740d0235776ba2ddb0acc))
* **floor:** add sections, tables, and reservations with the table state machine ([a33b15a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/a33b15aa2fb5cff02110c878b8ca6c3d622ccb48))
* **inventory:** add recipes and stock tracking with the append-only movement ledger ([96938a3](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/96938a3cb5041665d0d3bb3c259fc284101b0ea4))
* **orders:** add order lifecycle with line items, courses, checks, and discounts ([a715e92](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/a715e92e3d5d1536061fc6b29291f2fe4a13b557))

## [0.3.0](https://github.com/HRAWEBDEV/restaurant-management-engine/compare/restaurant-manager-api-v0.2.0...restaurant-manager-api-v0.3.0) (2026-12-10)


### Features

* **activity:** add workspace activity feed endpoint ([d5369b1](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/d5369b174067d0ad7593bb1abcd6613ff87c163e))
* **catalog:** add availability windows, price resolution, and the POS menu read ([d7feb89](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/d7feb89cffbd10fae4fc7e1b46e4411ac7ee6582))
* **catalog:** add item variants with signed price deltas ([b1cf137](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b1cf137e75e7319e06c1a3570b84d8f56f94d6d4))
* **catalog:** add kitchen stations and menu items with the 86 switch ([38acafc](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/38acafcb7c1573d2b1b0c438d1be63a548e8dd4d))
* **catalog:** add modifier groups with modifiers, attachments, and nesting ([fa211ed](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/fa211edfda636acd466d9778856d614147fdc199))
* **events:** add domain events scaffold with SSE stream and webhook delivery ([74b240a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/74b240a122c0bc00e9f17ebca3179613070b2631))
* **foundations:** add owner invariant, workspace settings, and index pay-down ([8831875](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/8831875b77349b05b1ed37253e291115d548aa3e))
* **foundations:** add tenant context helpers, domain permission catalog, and tenancy test factories ([fa2173a](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/fa2173a95af00d534b7dc1934a0bf6c076c3e08d))
* **invitations:** add decline invitation endpoint ([b4a1bf8](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b4a1bf81cfd378bb25c9fc60e5d3d9556ac24323))
* **permissions:** add GET /permissions permission catalog endpoint ([3b2cee2](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/3b2cee2c24984fe06a25f2333c1eb19e16439c9e))
* **users:** add organization-scoped direct user creation ([362817e](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/362817ed14b376bccd9f3c8d3d6c0d8b24cf93a5))
* **workspaces:** add leave workspace endpoint ([3973039](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/39730391e442ba704f253950cfb7cbd8a5d1ed3b))
* **workspaces:** add POST /workspaces/{id}/members route ([9a4d437](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/9a4d437a73a52891990180cff7f97e3ea033d97b))


### Bug Fixes

* **users:** show workspaceId in the Swagger request example ([b19007c](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/b19007c217064cb9179b9eaddd4c7cb4ee1c9164))
* **workspaces:** list only workspaces the user can reach ([479abc6](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/479abc6c2f7b7d7e2102e82bbae3b1a56cbc6ae6))

## [0.2.0](https://github.com/HRAWEBDEV/restaurant-management-engine/compare/restaurant-manager-api-v0.1.0...restaurant-manager-api-v0.2.0) (2026-11-30)


### Features

* **auth:** add user session list and revoke routes ([30d56db](https://github.com/HRAWEBDEV/restaurant-management-engine/commit/30d56dba97f5b74c1c4d195af2fc8a0c37550b71))

## Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Release sections are generated by [release-please](https://github.com/googleapis/release-please) from [Conventional Commits](https://www.conventionalcommits.org). To cut a release, merge the release PR that the bot opens.
