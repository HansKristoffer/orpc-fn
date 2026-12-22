# Changelog

## [0.19.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.18.0...v0.19.0) (2026-12-22)


### Features

* classify cancellations as aborted, not defects ([a8f25e3](https://github.com/HansKristoffer/orpc-fn/commit/a8f25e38fefc29c788a59c747a8cacd600b0f2f3))
* classify cancellations as aborted, not defects ([e4781e0](https://github.com/HansKristoffer/orpc-fn/commit/e4781e0e51729cf2d3e808ff18534d790925f90a))
* isolate live queries by access scope and validate tool outputs ([#63](https://github.com/HansKristoffer/orpc-fn/issues/63)) ([f027c9b](https://github.com/HansKristoffer/orpc-fn/commit/f027c9b63292c2859232b6177d4d3271ceffd326))


### Bug Fixes

* **vue,react:** infer stream event types on TypeScript 7.1+ ([e75b4c3](https://github.com/HansKristoffer/orpc-fn/commit/e75b4c35944595d488bbff950021daef3f12dc5e))


### Performance Improvements

* **adapters:** stop counting request bodies that declare a small enough length ([#64](https://github.com/HansKristoffer/orpc-fn/issues/64)) ([21886ed](https://github.com/HansKristoffer/orpc-fn/commit/21886ed2a7ef713fd2cde61369c0b4ccca3100cd))

## [0.18.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.17.0...v0.18.0) (2026-12-10)


### Features

* **mcp:** add progressHeartbeatMs and progress reporter in MCP context ([04c6cb7](https://github.com/HansKristoffer/orpc-fn/commit/04c6cb788843799410c748a320360889730843d0))
* **mcp:** add progressHeartbeatMs and progress reporter in MCP context ([6a311d2](https://github.com/HansKristoffer/orpc-fn/commit/6a311d208a4ae669c9781f07a051657013e580f3))

## [0.17.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.16.0...v0.17.0) (2026-12-10)


### Features

* **mcp,meta:** add MCP v2 authInfo, annotations, structured output, McpServer target, and typed erased readMeta ([#57](https://github.com/HansKristoffer/orpc-fn/issues/57)) ([d82c364](https://github.com/HansKristoffer/orpc-fn/commit/d82c36411359675b9868fa7e46c6ff3019755fc9))

## [0.16.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.15.1...v0.16.0) (2026-12-09)


### Features

* **live,mcp:** harden live stream authorization and add per-caller MCP tool filtering ([#55](https://github.com/HansKristoffer/orpc-fn/issues/55)) ([dbc7ae8](https://github.com/HansKristoffer/orpc-fn/commit/dbc7ae8a8b87a9180ef0fa804aa4fad34276bc6b))

## [0.15.1](https://github.com/HansKristoffer/orpc-fn/compare/v0.15.0...v0.15.1) (2026-12-06)


### Bug Fixes

* simplify internals and fix lost audit channels, skipped onError and live-query cache bugs ([#53](https://github.com/HansKristoffer/orpc-fn/issues/53)) ([06e03e4](https://github.com/HansKristoffer/orpc-fn/commit/06e03e463eb96ae80a2c30fb030b5d890c25b316))

## [0.15.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.14.2...v0.15.0) (2026-12-02)


### ⚠ BREAKING CHANGES

* add opt-in audit logging, orpc-fn/audit helpers, and audit-manifest CLI ([#51](https://github.com/HansKristoffer/orpc-fn/issues/51))

### Features

* add opt-in audit logging, orpc-fn/audit helpers, and audit-manifest CLI ([#51](https://github.com/HansKristoffer/orpc-fn/issues/51)) ([6eb9f2d](https://github.com/HansKristoffer/orpc-fn/commit/6eb9f2d6f4e5cbe3d0dfe4e2cce9e1c1ce65df33))

## [0.14.2](https://github.com/HansKristoffer/orpc-fn/compare/v0.14.1...v0.14.2) (2026-11-28)


### Performance Improvements

* simplify core pipeline, speed up HTTP/live paths, and reduce type-checking overhead ([#49](https://github.com/HansKristoffer/orpc-fn/issues/49)) ([083f860](https://github.com/HansKristoffer/orpc-fn/commit/083f860b996b7e742d69ab29163b67153ebf20b4))

## [0.14.1](https://github.com/HansKristoffer/orpc-fn/compare/v0.14.0...v0.14.1) (2026-11-28)


### Bug Fixes

* let apps emit declarations for routes, routers and createFn exports ([#47](https://github.com/HansKristoffer/orpc-fn/issues/47)) ([e98d69d](https://github.com/HansKristoffer/orpc-fn/commit/e98d69d032afff2ab683a82dfa233eeb8b7a0db0))

## [0.14.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.13.0...v0.14.0) (2026-11-26)


### Features

* maxBodySize per procedure, and batch timing that reports wall-clock ([#45](https://github.com/HansKristoffer/orpc-fn/issues/45)) ([7655ca9](https://github.com/HansKristoffer/orpc-fn/commit/7655ca91bc3c0d727f5116ebcc6ae2490b607330))

## [0.13.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.12.0...v0.13.0) (2026-11-26)


### Features

* batch mode and queries-only batching on the link, maxBodySize on the HTTP adapters, wire helpers for tests ([#43](https://github.com/HansKristoffer/orpc-fn/issues/43)) ([364c636](https://github.com/HansKristoffer/orpc-fn/commit/364c636bb95c47002c496db96e701a1ddff0f282))


### Bug Fixes

* check a TypeScript 5.4 Next.js consumer and one context per batch; correct README requirements ([#42](https://github.com/HansKristoffer/orpc-fn/issues/42)) ([91e6ac3](https://github.com/HansKristoffer/orpc-fn/commit/91e6ac3a83a61143793489e5459cb233d4e44269))

## [0.12.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.11.0...v0.12.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* fnLive runs the subscribe route's guards before every live update, so a stream whose guard now refuses ends with the guard's error. Pass live.rerunGuards: false to keep 0.9.2-0.11.0's open-only check.
* MountOrpcOptions['openapi'] is now a surface or an array of them; use the exported OpenApiMountOptions<R> type.
* listTools and prepareMcpTools leave out streams their filter accepts (pass streams: 'throw' for the old error) and drop a string pattern beside a standard format such as uuid or email (pass keepFormatPatterns: true to keep it).
* useQuery and useLiveQuery no longer take a TQueryKey type parameter; type a helper's query options with ApiQueryOptions.

### Features

* errorStatusOf, walkProcedures and withFnMeta from the root entry ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))
* filter combinators allOf, anyOf, not and hasTags, and CLIENT_REQUEST_HEADERS from the HTTP adapters ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))
* MCP tool listings skip streaming procedures and drop patterns that repeat a standard format ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))
* rerun the route's guards before every live update ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))
* responseStatusOf and operationPath in orpc-fn/client, and createRpcLink accepts any string url path ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))
* several OpenAPI surfaces and docs pages, named components, generateOpenApiDocument in orpc-fn/openapi, and errorResponseBodyEncoder ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))


### Bug Fixes

* Vue useQuery and useLiveQuery typecheck with recursive outputs such as z.json() ([c103122](https://github.com/HansKristoffer/orpc-fn/commit/c1031222c2ab31d473194fcc331cfb416a3ad73e))

## [0.11.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.10.0...v0.11.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* move to oRPC 2 ([#38](https://github.com/HansKristoffer/orpc-fn/issues/38))

### Features

* move to oRPC 2 ([#38](https://github.com/HansKristoffer/orpc-fn/issues/38)) ([2c3ae6e](https://github.com/HansKristoffer/orpc-fn/commit/2c3ae6e4a9b6f4dba0b587442a7138f59d07c254))

## [0.10.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.9.2...v0.10.0) (2026-11-26)


### Features

* add orpc-fn/fetch and orpc-fn/node HTTP adapters ([#36](https://github.com/HansKristoffer/orpc-fn/issues/36)) ([d3fd7be](https://github.com/HansKristoffer/orpc-fn/commit/d3fd7be8216f0a92735313728922ec8ccf895757))

## [0.9.2](https://github.com/HansKristoffer/orpc-fn/compare/v0.9.1...v0.9.2) (2026-11-23)


### Bug Fixes

* shrink emitted types, speed up hot paths, and fix live/client/adapter bugs ([#33](https://github.com/HansKristoffer/orpc-fn/issues/33)) ([8bec0db](https://github.com/HansKristoffer/orpc-fn/commit/8bec0dbf9c9786998e4bde00a1759e98d3b14648))

## [0.9.1](https://github.com/HansKristoffer/orpc-fn/compare/v0.9.0...v0.9.1) (2026-11-14)


### Bug Fixes

* ship CHANGELOG.md in the npm package ([5717b3e](https://github.com/HansKristoffer/orpc-fn/commit/5717b3e827e49dcca782540de58143c5c150a287))
* ship CHANGELOG.md in the npm package ([64396b5](https://github.com/HansKristoffer/orpc-fn/commit/64396b567e03301ece9e5a26471ef8ca0b21bc9b))

## [0.9.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.8.0...v0.9.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* createPubSub requires authFn (authFn: true keeps a bus open). mountOrpc's openapi requires filter (() => true publishes every route). Expected errors no longer set ERROR span status or record an exception. Tool adapters hide unexpected error text from the model (MCP result text, Mastra thrown message). An async generator handler without stream: true throws at definition. readFnMeta().description prefers description over summary (Mastra tool and CLI help text). Removed: getChannelName on PubSub and fnLive returns, throwInitialSnapshotError, createBoundedEventQueue from the root entry (still in orpc-fn/live). safePublish failures log at warn.

### Features

* explicit pub/sub access and REST exposure, safe tool errors, server-side bus reads ([#29](https://github.com/HansKristoffer/orpc-fn/issues/29)) ([9f8e0d7](https://github.com/HansKristoffer/orpc-fn/commit/9f8e0d7b2dd5d095d9a1ac8959001c047430d805))

## [0.8.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.7.0...v0.8.0) (2026-11-09)


### Features

* **mastra:** createMastraTool reads the oRPC context through a context option ([d97ad1f](https://github.com/HansKristoffer/orpc-fn/commit/d97ad1f239828e6b8c888063434b2ce927b6362d))
* **mastra:** createMastraTool reads the oRPC context through a context option ([57dacba](https://github.com/HansKristoffer/orpc-fn/commit/57dacba4a2ad36f617fb6ee6af039a9bcdee17e0))

## [0.7.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.6.1...v0.7.0) (2026-10-27)


### Features

* **hono:** gzip JSON and batch streams in mountOrpc ([2259ded](https://github.com/HansKristoffer/orpc-fn/commit/2259deddefaa9a90ed92dcc3c6c871c04c40971f))
* **hono:** gzip JSON and batch streams in mountOrpc ([fb247f6](https://github.com/HansKristoffer/orpc-fn/commit/fb247f6da57d9312ccd73db93e542188772264f5))

## [0.6.1](https://github.com/HansKristoffer/orpc-fn/compare/v0.6.0...v0.6.1) (2026-10-21)


### Bug Fixes

* **cli:** restore the stream-manifest usage text on hanzio 3.3 ([#21](https://github.com/HansKristoffer/orpc-fn/issues/21)) ([b40396c](https://github.com/HansKristoffer/orpc-fn/commit/b40396ce9003e99f30ba1e2387f6a88f8667d062))

## [0.6.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.5.1...v0.6.0) (2026-10-21)


### Features

* **live:** default a change bus's inputSchema and add channelFor(scope) ([#19](https://github.com/HansKristoffer/orpc-fn/issues/19)) ([89a5148](https://github.com/HansKristoffer/orpc-fn/commit/89a5148fb8f37c6d224b4997a182820f6f4d051f))


### Bug Fixes

* **vue:** type useApiClient's composables from the route and the registered utils ([#18](https://github.com/HansKristoffer/orpc-fn/issues/18)) ([fbb7984](https://github.com/HansKristoffer/orpc-fn/commit/fbb79843b26e720c9b1d95f2b0e533b93ce00572))

## [0.5.1](https://github.com/HansKristoffer/orpc-fn/compare/v0.5.0...v0.5.1) (2026-10-21)


### Miscellaneous Chores

* release 0.5.1 ([6de3f4c](https://github.com/HansKristoffer/orpc-fn/commit/6de3f4ceac70657e0ea1e3ab2e049beffcf303b6))

## [0.5.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.4.0...v0.5.0) (2026-10-20)


### Features

* add orpc-fn/vue, orpc-fn/vue/testing and orpc-fn/react client subpaths ([#12](https://github.com/HansKristoffer/orpc-fn/issues/12)) ([7cc5393](https://github.com/HansKristoffer/orpc-fn/commit/7cc5393c29c244a7bde693f2d2b422d26c617632))
* **cli:** procedureCommands turns fn() routes into hanzio/cli commands ([#15](https://github.com/HansKristoffer/orpc-fn/issues/15)) ([7caa3a9](https://github.com/HansKristoffer/orpc-fn/commit/7caa3a9013b13112217a47c23e9fcbd20db0e210))
* **live:** scoped change buses, invalidation streams and transport stats ([71393d4](https://github.com/HansKristoffer/orpc-fn/commit/71393d42e225ef2ddbc226c3c88bf1eee8a08c33))
* **live:** scoped change buses, invalidation streams and transport stats ([b926145](https://github.com/HansKristoffer/orpc-fn/commit/b92614535e3fd0c8714aafd6ba291e5d1e498b55))

## [0.4.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.3.0...v0.4.0) (2026-10-10)


### ⚠ BREAKING CHANGES

* pub/sub log output changed. `Subscribing to <channel>`, `Subscribed to <channel>`, `Unsubscribed from <channel>`, `Failed to subscribe to <channel>`, `Subscription to <channel> lost`, `Scheduling resubscribe for <channel>`, `Dropped malformed message on <channel>` and `Failed to replay backlog for <channel>` are now `pubsub.subscribing`, `pubsub.subscribed`, `pubsub.unsubscribed`, `pubsub.subscribe_failed`, `pubsub.subscription_lost`, `pubsub.resubscribe_scheduled`, `pubsub.message_dropped` and `pubsub.replay_failed`, with the channel in a `channel` attribute and errors in `error_type`/`error_message` instead of `error`. The first three log at debug instead of info. Update log queries and alerts that match the old text.

### Bug Fixes

* log pub/sub events under constant names with the channel as an attribute ([28771aa](https://github.com/HansKristoffer/orpc-fn/commit/28771aa423a6841bcb800e8da18b95bf9352759d))

## [0.3.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.2.1...v0.3.0) (2026-10-03)


### Features

* **cli:** add orpc-fn stream-manifest generator with --check ([109072a](https://github.com/HansKristoffer/orpc-fn/commit/109072a0c1cc2bc85710bf96e9fe00ff572822ea))
* **cli:** add stream manifest CLI and MCP SDK v2 adapter ([560660f](https://github.com/HansKristoffer/orpc-fn/commit/560660f7a2850d9513c25d27164fc61a7987fc62))
* **live:** accept a lazy pubsub transport factory ([1f79354](https://github.com/HansKristoffer/orpc-fn/commit/1f793543876a00a3776bbdc77777a2b03f8a71f9))
* **live:** let stateSchema and emitSchema transform their input ([6b80b69](https://github.com/HansKristoffer/orpc-fn/commit/6b80b692ea2a0725690aa335dd47302e233b57dc))
* **mcp:** add orpc-fn/mcp/server adapter for MCP SDK v2 ([2134b32](https://github.com/HansKristoffer/orpc-fn/commit/2134b32d173fe3bd483c4f5444d2387fc2e9a478))


### Bug Fixes

* **types:** infer mixed zero-argument and context-reading scoped extras ([d464855](https://github.com/HansKristoffer/orpc-fn/commit/d46485554e99596b7e00e0b89e413af694155ffc))

## [0.2.1](https://github.com/HansKristoffer/orpc-fn/compare/v0.2.0...v0.2.1) (2026-10-03)


### Bug Fixes

* **ci:** build release artifacts before checking examples ([f88e980](https://github.com/HansKristoffer/orpc-fn/commit/f88e9806114c81ce12d0b7b3d6398d574f884ce6))
* **ci:** build release artifacts before checking examples ([0b02a6a](https://github.com/HansKristoffer/orpc-fn/commit/0b02a6a0596e158b7f8511cf951bdea2af767f22))

## [0.2.0](https://github.com/HansKristoffer/orpc-fn/compare/v0.1.0...v0.2.0) (2026-10-03)


### Features

* strengthen adapters, live queries, and route contracts ([8efa9ab](https://github.com/HansKristoffer/orpc-fn/commit/8efa9ab0454ce704b39e6bacdb172f503dde014e))
* strengthen adapters, live queries, and route contracts ([96a09db](https://github.com/HansKristoffer/orpc-fn/commit/96a09dba03cc6f728c2f934c449fc318760392b9))


### Bug Fixes

* **ci:** build package before checking adoption examples ([33e174f](https://github.com/HansKristoffer/orpc-fn/commit/33e174f1f38767f2721b1f9a176abf4cd06db12b))

## 0.1.0 (2026-10-03)


### Features

* client and Expo links ([d42c97d](https://github.com/HansKristoffer/orpc-fn/commit/d42c97d5158f898401a32b92c13a86eb44ec01d2))
* createFn with guards, extras, typed meta and bound calls ([3573c15](https://github.com/HansKristoffer/orpc-fn/commit/3573c15d0b93781350a24007e43cd0535c1d93eb))
* Init ([a193c5c](https://github.com/HansKristoffer/orpc-fn/commit/a193c5c7d0ceb291a131076aa8cc18b5e8c23e3b))
* **live:** Redis transports for pub/sub and live queries ([d184a34](https://github.com/HansKristoffer/orpc-fn/commit/d184a34370e28f20921145257bcbbaf67c86af00))
* Mastra, MCP and Hono adapters ([788b91b](https://github.com/HansKristoffer/orpc-fn/commit/788b91b209788cd7d60a81f44b6834093de5d2a9))
* optional default procedure; fix stream tracing and Redis reconnects ([8c403e3](https://github.com/HansKristoffer/orpc-fn/commit/8c403e32629236717db3806c4e925e89d8b80740))


### Bug Fixes

* address the TypeScript review findings ([22fbd64](https://github.com/HansKristoffer/orpc-fn/commit/22fbd640bcc4a91ba91dc4995c974cec985d0e31))
* **types:** readable fn() errors via a last catch-all overload ([0ce9855](https://github.com/HansKristoffer/orpc-fn/commit/0ce9855c145f2923234542b2bf06c9893b448432))

## Changelog
