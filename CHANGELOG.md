## [1.52.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.52.1...v1.52.2) (2026-12-20)


### Performance Improvements

* **knowledge:** run the vector and keyword search halves in parallel ([aa69139](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/aa69139a79e991f3e2fa8a2ff05e43fba2961682))

## [1.52.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.52.0...v1.52.1) (2026-12-20)


### Bug Fixes

* **knowledge:** filter HNSW vector candidates inside the scan ([572cb16](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/572cb1644c51f5aa2cd244f04e9bd0b2ff44bf26))

# [1.52.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.51.0...v1.52.0) (2026-12-20)


### Bug Fixes

* **knowledge:** reject empty host labels in endpointHosts; plan verified ([c025da5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c025da5ecb7305961ac5e3ae15af916b5597bc16))


### Features

* **knowledge:** client secret, id_token bearer and verification_url for knowledge login ([892a61a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/892a61a851b9544100a67651cf71184a923f5946))
* **knowledge:** login discovery accepts oidc.endpointHosts ([52f9c9f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/52f9c9f758e67e679c35eb1a9368c30dac528925))
* **knowledge:** OIDC_ISSUER_ALIASES for JWT issuers; pin that ungranted subjects reach nothing ([f9731f0](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/f9731f0518e4ca756006097eb0d72a28706bcde9))
* **knowledge:** oidc.endpointHosts + endpointAllowed ([cba92dc](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/cba92dc7e56e209c18e80179961ebc07dab9c661))
* **knowledge:** refresh re-checks the token endpoint against the current oidc config ([7d02451](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7d024519b3108eeffdaddd52611c66fd5268905e))

# [1.51.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.50.2...v1.51.0) (2026-12-19)


### Features

* **knowledge-server:** POST /usage and GET /v1/namespaces ([babaeaa](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/babaeaa06d3b4444b0f37fbfe97ee2867f717501))
* **knowledge:** client reports usage via POST /usage; assign offers server-listed namespaces ([6daf965](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/6daf9653e7dd910751e9e90a6a8896c95b96b572))
* **knowledge:** sentinal knowledge namespaces ([eee5624](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/eee5624923d3b0a7265e8c8f54fba36549d68075))
* **knowledge:** usage/namespace protocol schemas; storage markUsed, reads stop counting ([91c61ed](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/91c61ed65e76ac8ab95e240cec3a7f085fc465bb))

## [1.50.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.50.1...v1.50.2) (2026-12-19)


### Bug Fixes

* **knowledge:** pruned search scores with the bound's N; shared candidate filter ([a1ca0f1](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a1ca0f1e4e705cb063014da10ad905a9cacd43a5))


### Performance Improvements

* **knowledge:** BM25 corpus statistics kept on write (schema V3), search work_mem ([5670a84](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5670a841e25f3ec8acce797876bd2cc982b32ec4))
* **knowledge:** compute BM25 tf once per pool row and term ([c788ca1](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c788ca1b0ad1afbc0996c57937a6dcaf22014025))
* **knowledge:** exact-df MaxScore pruning of common terms for large projects ([753fd42](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/753fd42adbee418d63d182a7cf0f2ae8bbca3af4))
* **knowledge:** search profiling bench + baseline; plan revised after profiling ([d1d58e5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d1d58e58e085ae2274525495595c468146ad179d))

## [1.50.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.50.0...v1.50.1) (2026-12-19)


### Bug Fixes

* **opencode:** resolve relative tool paths against the workspace, not process.cwd() ([0aaeb2f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/0aaeb2fa672706102164f40639a74d1249a79f77))

# [1.50.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.49.3...v1.50.0) (2026-12-19)


### Bug Fixes

* **knowledge-cli:** report a forbidden/invalid project-local knowledge.json (D10 hard error) — knowledge servers exits 1, doctor/project-id name the key; un-pin the Phase 8 E2E case ([86e43a7](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/86e43a7b0075fd306dc8f382512680e72623d96b))


### Features

* **deploy:** Phase 7 — knowledge-server image (baked model, offline), compose (split api/embed, Caddy TLS, Postgres+pgvector), Helm chart (migrate hook, PDB, HPA, canary CronJob, ServiceMonitor), CI deploy workflow + gated image push, ops guide with isolated-cpuset load results ([fa6a6b4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/fa6a6b463cc80e65820bb64706e73410b5ef285c))
* **knowledge-auth:** Phase 3 — auth & tenancy (static tokens, OIDC JWT/JWKS, introspection, per-namespace grants) ([5f7ffca](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5f7ffca2cd56b4c9c68314a3ef3811a5aee65d46))
* **knowledge-client:** Phase 5 — client remote backend (V17 outbox + cache, D10 resolution + locate, write-through, SWR context, team visibility, local-mode invariance) ([3befb99](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3befb996c1090fe8b52724a844477c767c193aa2))
* **knowledge-client:** Phase 6 — client sync (specs, notifications, shared memory), V18 sync tables, drain-time scope re-check + dead letters, knowledge CLI (login/servers/assign/status/flush/push/promote/dead-letters), OIDC device login, remote maintain, doctor checks, shared.ts split ([1102a34](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/1102a344bade3f077457c8170477fa9ec6cbcab2))
* **knowledge-server:** Phase 2 — protocol + server core (Postgres/pgvector storage with FORCE RLS, embed queue, hybrid search, /v1 API, `sentinal knowledge-server serve|migrate`) ([7a4f5ba](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7a4f5ba17a0f9441c19671be957b1dc15c3bb5c3))
* **knowledge-server:** Phase 4 — server specs, notifications, shared memory, namespaces/aliases/tokens CLI, real auth (static + OIDC), caching, BM25 keyword rank, k6 load suite, recall canary, HA (write timeout, force-exit drain) ([deb942a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/deb942aae9f9b6d082c09514ccc39e8dd65a13fe))
* **memory:** Phase 10 — local retrieval upgrade (gte-small q8 v3 embedder, composed vectors, weighted RRF, identifier FTS, entities, citations, V16 + resumable re-embed) ([20c43e2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/20c43e23fe8120abd2452bdf013e85bd77e4bae9))
* **project:** Phase 1 — portable project id (pid1_ origin hash, trust rule, `sentinal project id`) ([b9ac447](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/b9ac4471126c9f612d467d97b427bab771875e4d))
* **retrieval:** Phase 9 — retrieval core (gte-small q8 via transformers v3, RRF, identifier FTS, citations) + eval harness ([3af0d90](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3af0d908e14db22347c4c7c9c9c34c4fc031d482))

## [1.49.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.49.2...v1.49.3) (2026-12-18)


### Bug Fixes

* **orca:** tool hints carry the caller's coordinator_handle ([#20](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/20) follow-up) ([75f5944](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/75f5944050a2f64f9a0e87c61542b697e33b0e8a))
* **sidecar:** a compiled binary autostarts its sidecar from itself; gate D4a on OpenCode 1 ([e4c3bc9](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e4c3bc93f4320f179e6ea5c7d28ba67b8b140f24))

## [1.49.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.49.1...v1.49.2) (2026-12-18)


### Bug Fixes

* **orca:** act as the caller's coordinator terminal on OpenCode 2 ([#20](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/20)) ([1d59594](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/1d595942fe04b348620d0e107038481f65dbcb2e))

## [1.49.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.49.0...v1.49.1) (2026-12-16)


### Bug Fixes

* **doctor:** Claude Code floor for Claude Agent is 2.1.345, not 2.1.348 ([43f984e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/43f984ebc4c81eae018246617b1f967ebcf88b50))

# [1.49.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.48.0...v1.49.0) (2026-12-16)


### Features

* **opencode:** deliver OpenCode 2 context as session instruction entries ([5d1a9f2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5d1a9f26958b6948ae4d71bc737d12c9c6f67aa3))

# [1.48.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.47.2...v1.48.0) (2026-12-15)


### Features

* **opencode:** support OpenCode 2 alongside OpenCode 1 ([06cc9d5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/06cc9d5863f65c9aac50ee159dbd318126897886))

## [1.47.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.47.1...v1.47.2) (2026-11-09)


### Bug Fixes

* **stop-guard:** let a session yield to its own background work ([4046c73](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/4046c732b7f0be47eda6fc0004a3969b86581021))

## [1.47.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.47.0...v1.47.1) (2026-11-09)


### Bug Fixes

* **project:** resolve relative related.json and Repo: paths against the main checkout ([7a63f91](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7a63f91a87a51a7f88ddab095091c7dfdab67e30))

# [1.47.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.46.1...v1.47.0) (2026-11-08)


### Bug Fixes

* **install:** install.sh works without a token and verifies sha256 ([ce33c77](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ce33c77064441b7d9b1fcd56005bbb66ac17f608))
* **orca:** request --full from orchestration commands (Orca 1.4.253 concise output) ([409ff49](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/409ff49c687d495d48cf6bd1bd32ebd5e8a1e122))


### Features

* **project:** cross-project scope phase 1 — per-file project resolver and wiring ([921c634](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/921c6340bd9c3e3e9a8557209888d1ba1b7fb701))
* **project:** cross-project scope phase 2 — related projects and foreign context ([5166ca2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5166ca2c39032b56fe3e02e7ed23c6cba436abc9))
* **spec:** cross-project scope phase 3 — cross-repo master plans ([1889a92](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/1889a922f68c0d85183f84d6032dabc04cc7b67c))

## [1.46.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.46.0...v1.46.1) (2026-11-04)


### Bug Fixes

* **context:** size Claude 5 models at 1M and never tell the model to stop ([77c36dc](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/77c36dceec40621ff783a95b748c75b3fb85ef05))
* **stop-guard:** nudge once for a plan this session does not own ([aef5333](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/aef5333051c432477fe9c4192579706002796c10))

# [1.46.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.45.0...v1.46.0) (2026-10-12)


### Bug Fixes

* **opencode:** workspace adaptor runs sentinal without a shell and never acts without a project ([9e348fc](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/9e348fcef64609c528198d927266323040068f02))


### Features

* **spec:** spec_master_audit warns when a VERIFIED child has no code-review evidence ([6d4bc3b](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/6d4bc3bdfbac8eace48d78a1150f023d8c7f3d3b))

# [1.45.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.44.0...v1.45.0) (2026-10-02)


### Features

* **orca:** hide repeated question attention, retry a stale worktree removal, configurable worktree limit ([2a6d44e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2a6d44e9735a2222edff9a02491a25f7f4d990aa))

# [1.44.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.43.0...v1.44.0) (2026-10-02)


### Features

* **opencode:** spec-task agent and doc edit allowances for subagents ([6abae29](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/6abae295ed3115204ff5caae98b03234099eeb2a))
* **orca:** pre-warmed OpenCode workers read the coordinator and main checkouts without prompts ([634b88a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/634b88af975160718f883680d55c85e2ff827dae))

# [1.43.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.42.1...v1.43.0) (2026-09-30)


### Features

* **orca:** pre-warmed start for OpenCode, orca_reply and orca_rebind ([80d1247](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/80d1247ce02bc4311855b9f0cd18d67c2678be26))

## [1.42.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.42.0...v1.42.1) (2026-09-30)


### Bug Fixes

* **orca:** surface dropped briefs when Orca's agent liveness is unverifiable ([576ae78](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/576ae786e9c05fafc232191b6d5e16c6647a50c4)), closes [#12](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/12)

# [1.42.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.41.1...v1.42.0) (2026-09-29)


### Features

* **orca:** detect never-started workers and recover them with retry_of ([4c5a963](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/4c5a9634b1645cf598579a6329ad7d25c9e982d8))
* **spec:** Orca Mode recovers dropped briefs and defers to Orca's guide ([71e6eb3](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/71e6eb34460e6c577c592cce822c81a75a2d1978))

## [1.41.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.41.0...v1.41.1) (2026-09-28)


### Bug Fixes

* **orca:** orca_status reports only the orchestration capabilities ([388394e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/388394e8e6fd34c2a410ea8087f854797b9ef117))

# [1.41.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.40.0...v1.41.0) (2026-09-28)


### Features

* **orca:** run spec work as supervised Orca workers ([7ca2338](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7ca2338e8cc88af4efa9b5e6b756dd7b8b1bb708))
* **runtime:** a once-per-worktree `setup` command in runtime.json ([e01b529](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e01b529ab7da5d0f388c5c96127dc383bc284de7))
* **spec:** choose between Orca workers and subagents per plan ([33ac7e5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/33ac7e56a9beca595db51e62a97f50e60d6c8093))
* **spec:** master plans and opt-in waves can run through Orca ([9ea7106](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/9ea710665ef78e4d7cceebac4d5795c21c45554c))
* **worktree:** adopt worktrees another tool created, and never delete them ([426d6e8](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/426d6e862c514d81332990575ace28466aa563b5))

# [1.40.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.39.2...v1.40.0) (2026-09-28)


### Bug Fixes

* **tdd:** scope bulk transitions to the tests that ran; require a project on set ([a9ac441](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a9ac441eb1348a47b3c674f151e7fb06a7b4449b))


### Features

* **release:** bake the release version into the Claude Code plugin.json ([d5c19b0](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d5c19b09e92f616c859462082207e7eb288345ac))

## [1.39.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.39.1...v1.39.2) (2026-09-25)


### Bug Fixes

* **memory:** a passing test summary no longer hides compiler errors or FAIL lines ([ef2165f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ef2165fe6f59f70e527efc1cecd1d3bab4e4da4a))

## [1.39.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.39.0...v1.39.1) (2026-09-25)


### Bug Fixes

* canonical project keys, project-qualified spec ids, restore split, real fixes only ([7356669](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/735666923adc2fd612d51acf67cf89f8cdc5156e))
* **quality:** quality_report never rewrites files it was not asked about ([b9e2082](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/b9e20821228a7ad35430c3c915f630e9278bb6b8))

# [1.39.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.38.0...v1.39.0) (2026-09-24)


### Bug Fixes

* **build:** bake the release version into the OpenCode plugin ([26b97a2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/26b97a24159ca6e15dcb5f8479ac844c7007ee4e))
* **cli:** restart the sidecar in the background, detached ([da609b4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/da609b4ce162a900c4a3cb927c84cfd83ff9e9c5))
* **hooks:** read Claude Code's real Bash output and capture failed tool calls ([d022e04](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d022e043d3369ed9ba43cd30ec9482c6a9780add))
* **memory:** make the V13 migration message readable and name the backup ([7a311ea](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7a311ea15924a7604994ef3872d08e9bd377bb4f))
* **tdd:** stop reading a passing test run's " 0 fail" as a failure ([387ee0f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/387ee0ffb406bda2378a5fb7890dbc3e99e71bf8))
* **worktree:** create spec worktrees under the main checkout from any checkout ([d040680](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d04068005e60fe3d9fda69b32e4e7d703fb7c7d3))


### Features

* **cli:** warn after an update when the running sidecar is older ([e40bba1](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e40bba12a5c9a3afbeca36f239e4f197f75751f8))
* **memory:** classify tool failures and de-duplicate error observations ([4ee0594](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/4ee0594a96622b6157c239c5a1ef3dc238df2ab9))
* **opencode:** capture failed tool calls as error observations ([3f96f52](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3f96f52fbd6618a41cbd7c58537df56a24c62da3))

# [1.38.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.37.1...v1.38.0) (2026-09-24)


### Bug Fixes

* **opencode:** make the compaction RED-state pause fire in linked worktrees ([c4ace02](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c4ace029d8ce42a4c202a14a07c7cee705770df6))
* **tdd:** scope TDD cycles by project so one project cannot clear another's RED state ([9ebf2aa](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/9ebf2aa8653094520cbe1e2060caf1882535e0d1))


### Features

* **memory:** project-scope tdd_cycles and notifications (schema V13) ([91a28e5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/91a28e5d8587f3d2b3de16953c9da0b31fa29f31))
* **notifications:** surface unread notifications to the agent at session start ([69a6118](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/69a611859206f9188665cb09c2bc4379a61f9ac7))
* **sidecar:** retire a stale sidecar once it is idle ([bd39274](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bd3927464618521ac2b6725c4a3e1fdd79fd1dee))

## [1.37.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.37.0...v1.37.1) (2026-09-23)


### Bug Fixes

* **project:** resolve a canonical project identity inside linked worktrees ([be053fc](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/be053fc5f874a50598123ff97a96db3e376c69e7))

# [1.37.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.36.5...v1.37.0) (2026-09-17)


### Features

* **spec:** reconcile master plans against their children with spec_master_audit ([188ee42](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/188ee42bb5091434aeb193fabf608bbcf1ec2715)), closes [#11](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/11)

## [1.36.5](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.36.4...v1.36.5) (2026-09-10)


### Bug Fixes

* **context:** base context monitor on real tokens + inferred window ([d7ad87f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d7ad87fe52b44d8d5d7c3b1ca0b7f0b239e21e89))

## [1.36.4](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.36.3...v1.36.4) (2026-09-07)


### Bug Fixes

* **sidecar:** report a destructive-route timeout as unknown, not unreachable ([c4f3950](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c4f3950d416349e5aa7faa36adbc446f4b89da87)), closes [#9](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/9)

## [1.36.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.36.2...v1.36.3) (2026-09-02)


### Bug Fixes

* close out the v1.36.1 audit — deferred items and all medium-severity findings ([3a7c64a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3a7c64a6f54d390843589327ea7d2b9bafb26556))

## [1.36.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.36.1...v1.36.2) (2026-09-02)


### Bug Fixes

* remediate the v1.36.1 audit's critical and high-severity findings ([e3f9194](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e3f9194e78ce13c0ddae25ac056c1ccee5d52c78)), closes [hi#severity](https://github.com/hi/issues/severity)

## [1.36.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.36.0...v1.36.1) (2026-09-01)


### Bug Fixes

* **mcp:** report a missing required enum as missing rather than an invalid value ([bcd0156](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bcd0156112fca1b1edf1c901ce4a9289da29ab64))

# [1.36.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.35.0...v1.36.0) (2026-08-26)


### Features

* **analysis:** add plan_impact, multi-source reach injection, and code-exploration capability catalogue ([ab7068e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ab7068ef7ea223f7ba3f89ffc2d78afd031182bb))

# [1.35.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.34.0...v1.35.0) (2026-08-24)


### Bug Fixes

* **analysis:** score impact_analysis on reach, not file length ([ec642c6](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ec642c637d9940ba45f1dc8fca7a3d4694da19d7))


### Features

* **sync:** detect MCP servers at both scopes for both targets, wire graph-tool reach into impact_analysis ([bbd74b8](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bbd74b8beab10f868ec0f3e0f4bb08c39e7e9041))

# [1.34.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.33.0...v1.34.0) (2026-08-23)


### Features

* **worktree:** runtime isolation for worktrees (closes [#2](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/2)) ([13d23e6](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/13d23e68fabe43f678a81c0acb5399ccd0464014))

# [1.33.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.32.0...v1.33.0) (2026-07-24)


### Bug Fixes

* **opencode:** stop spec-worktree adaptor silently editing the main checkout ([f016621](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/f016621c8efee6901ad3ec607dab82d2531f0762))
* **worktree:** cleanup can remove orphaned worktrees whose dir still exists ([79d3c32](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/79d3c32514c79973d5b05871ca954e8f468f8490))


### Features

* **memory:** auto-run throttled quality decay on sidecar startup ([de081ad](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/de081ad538ac4f0f0c0327f89f907f0bbfbcdbd7))
* **memory:** track .sentinal/skills and rules in generated .gitignore ([d4feb14](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d4feb1431bdc344156ed2ee96f508d6ca9b7d766))
* **memory:** update/delete observations and rank FTS by freshness ([c8dda84](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c8dda842500a73f3de4362f3968b3a3cb4c2e05d))

# [1.32.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.6...v1.32.0) (2026-07-18)


### Bug Fixes

* **build:** embed-assets consumers must build the plugin bundle first ([eb81f5e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/eb81f5ee7b32cdb2bb79c1104e2818acb22ec449))
* **build:** generate embedded-assets.ts instead of committing it ([1788dc3](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/1788dc3e5c75ff2961adfe081bfc635e23a7e172))
* **e2e:** make Layer B actually drive real binaries; verified live with subscription OAuth ([ebb01d2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ebb01d270044bebc9961ba1a37d73717560f8c1a))
* **rules:** correct stale memory tool references + add recall cues ([800ab0b](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/800ab0b7b2dc60b5fca43348dddb16b375a1726a))
* **spec:** add name: frontmatter so master skills load on OpenCode ([70a2a82](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/70a2a821175329abcd87c4554b3db3e2ce3d6fad))


### Features

* **changelog:** adopt top-4 CC/OC changelog recommendations ([50a90ce](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/50a90ce4757c94802cce6e818f2385189ce89e20))
* **e2e:** harness binary override + config knobs (release-gate task 1) ([05cab2f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/05cab2fb2dc392a6405b16b5ee1445794a673205)), closes [#1](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/1)
* **e2e:** isolated sandbox harness (task 1) ([6dcbe34](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/6dcbe3479d3de99db218914cb1393fcf7db0b621))
* **e2e:** opt-in real-binary smoke layer (task 8) ([85c432d](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/85c432d5cb55637979ec30b298b6770b36a5bbed))
* **e2e:** pre-release gate runner + docs (task 5) ([3bb9d87](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3bb9d87a557c68243e288d77dac3f2d35d704843))
* **e2e:** release-gate tests + download helper (wave 2, tasks 2/3/4/6) ([7c96aa5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7c96aa5ee835aea099a521df3c0ff2c2a71d3d83))
* **e2e:** runner scripts + docs (task 7) ([4137e1c](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/4137e1c39bad3012bbf1d423e25ab01f8eeea0b5))
* **e2e:** Wave 2 deterministic layers (tasks 2-6) ([d146fce](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d146fce950cd6989ad497147ef6868a420fd904b))
* **spec:** use memory_search/memory_save at planning and pivot points ([3d05208](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3d05208d21a64b90e9cea0224de386527f10aa85))

## [1.31.6](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.5...v1.31.6) (2026-06-11)


### Bug Fixes

* **spec:** session-aware stop-guard + liveness tracking + worktree plan placement ([7f0e858](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7f0e858cc270e8731ccb51d680eaf0e67b9b7b7e))
* **tests:** remove process.exit(2) leaking test — caused CI exit code 2 ([414bd37](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/414bd371269861cb340a17a15d2ddca3acc55e45))

## [1.31.5](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.4...v1.31.5) (2026-06-10)


### Bug Fixes

* **opencode:** plugin module must export ONLY the plugin function ([7be3909](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7be3909b2c41213c077a0726c8bb05fff3747cb6))

## [1.31.4](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.3...v1.31.4) (2026-06-10)


### Bug Fixes

* **opencode:** harden plugin version read — runtime TypeError killed plugin load on OSX ([c940faf](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c940fafdf370da664807d971a210e87301d134cf))

## [1.31.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.2...v1.31.3) (2026-06-10)


### Bug Fixes

* **opencode:** restore plugin config entry — v1.31.2 silently disabled the plugin ([b1be5e1](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/b1be5e12d81aa25943d393ad975234e8d8894e7f))

## [1.31.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.1...v1.31.2) (2026-06-10)


### Bug Fixes

* **opencode:** prevent plugin double-load and bogus version-mismatch respawn ([82f046a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/82f046a2b99ce8a18af40bb2d205bee0a0928a01))

## [1.31.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.31.0...v1.31.1) (2026-06-10)


### Bug Fixes

* **opencode:** bundle zod into plugin — bare external import crashed OpenCode at startup ([f0cbfbd](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/f0cbfbd9c2b76b3d96be0e46da99f7facfa13f6c))

# [1.31.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.30.1...v1.31.0) (2026-06-10)


### Features

* **dashboard:** idempotent serve, version-aware plugin, README refresh ([45f0af2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/45f0af2a8b4c7bb71ae45f9e5d1361816be22e7e))

## [1.30.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.30.0...v1.30.1) (2026-06-10)


### Bug Fixes

* **dashboard:** stop dashboard when sidecar shuts down; add lifecycle logging ([1e7b422](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/1e7b422178d8a4a96847d11c947fcb1229b42c9e))

# [1.30.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.29.2...v1.30.0) (2026-06-10)


### Bug Fixes

* **test:** Bun cannot reset process.exitCode to undefined — CI exited 1 with all tests passing ([6d26afe](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/6d26afe552c88960df901b5659aa21de6dbd2f6b))


### Features

* **memory:** wire semantic vector search into the sidecar ([01d1507](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/01d1507e599cac35aa86c4d7682c322b0c8de96f)), closes [#131](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/131) [#1](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/1)
* **memory:** zero-touch semantic search for compiled binaries via setup-time bundling ([e4927d5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e4927d5c28cd6801d6983615b7f23c6cb9a3b063)), closes [#1](https://github.com/Endpoint-Esports-Ltd/sentinal/issues/1)

## [1.29.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.29.1...v1.29.2) (2026-06-09)


### Bug Fixes

* **update:** run post-update plugin reinstall via the new binary ([5f83df4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5f83df4af1277db569cb1db46834c3a59ae586de))

## [1.29.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.29.0...v1.29.1) (2026-06-09)


### Bug Fixes

* **opencode:** plugin failed to load — undefined 'context' binding in workspace adaptor registration ([b644bf2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/b644bf2e224ee4f39ac4166219e5f7bb9f26ff17))
* **sidecar:** create state directory before writing pid/port files ([bace87a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bace87a13e2fbb9ab55051405426ec51a3399261))

# [1.29.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.28.0...v1.29.0) (2026-06-09)


### Bug Fixes

* **build:** resolve build:claude TS6059 and TS2339 errors ([2b718c3](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2b718c3020c8aa830aff7a1590b5e25b350e1a3f))
* **hooks:** wire blockExit into CLI file-checker dispatch path ([2cb63c4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2cb63c43088af02b43e1d938f53d7df3b14c48a2))
* **sidecar:** self-heal cached SidecarClient and reconcile worktree index with disk ([fe7a05d](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/fe7a05d17acab182e2a01d655ac5cf684ae514ed))


### Features

* **hooks:** add 7 new Claude Code lifecycle hook handlers ([4e1b203](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/4e1b2038003f983f8b9884065dbeba4867bb85e8))
* **hooks:** extend HookInput type and wire 7 new CC lifecycle hook events ([93e4c38](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/93e4c3877d8e0c84402258175860f061ed54f0ad))
* **hooks:** Phase 4 — alwaysLoad, args exec form, baseline benchmark + transport decision ([8736af7](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/8736af73862c3a0a8873f3a3f780b476c64a0e56))
* **opencode:** add OC parity for InstructionsLoaded, PostCompact, TaskCreated ([5d19177](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5d1917761635035631a4c8a8a93aa442e679df94))
* **opencode:** Phase 3 — OC plugin hooks + src/opencode/ extraction ([24f69ce](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/24f69ce63682e6174fa2f5e32f62b5893c47facb))
* **opencode:** Phase 5 — workspace adaptor + file-checker continueOnBlock ([e17e00b](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e17e00bc3b363da82bc6a81f9f95e5bfea2bd803))
* **sidecar:** add POST /project-context/invalidate route for CwdChanged hook ([69e347a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/69e347aff34f6e0ec3b21824239030dccf8b6b38))
* **sidecar:** lifecycle logging, log rotation, and 'sidecar logs' CLI ([9296e93](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/9296e9352f7c1d1198097b2614d1d996636cb08f))

# [1.28.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.27.3...v1.28.0) (2026-05-26)


### Bug Fixes

* **worktree:** add abandon/cleanup MCP tools and self-healing detect ([d46f249](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d46f2492da167fd65a1ab7a636f64ca6690dc7b2))


### Features

* **ux:** adopt 13 Claude Code + OpenCode changelog improvements (Phase 1) ([a4d3e38](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a4d3e38f2facb449cd64503b2b6c8e6a56636ff1))

## [1.27.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.27.2...v1.27.3) (2026-04-20)

### Bug Fixes

- **spec-verify:** mandate full tsc --noEmit as pre-commit gate ([d8e69f4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d8e69f4f2fb9636d7fa12341bd0cb93f560ebbdf))
- **worktree:** defer spec_id linkage to avoid FK constraint failure on create ([15a9692](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/15a96926a3ef7083256c69de987228fd84f7649b))

## [1.27.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.27.1...v1.27.2) (2026-04-09)

### Bug Fixes

- **opencode:** catch EACCES in ObservationQueue.writeQueue when HOME=/ ([2fc8e08](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2fc8e08227afb0f3e02ee2d1efb732f220f2a9e7))

## [1.27.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.27.0...v1.27.1) (2026-04-09)

### Bug Fixes

- **opencode:** guard against filesystem-root projectRoot in non-git dirs ([d1b3f29](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/d1b3f29248c6073b0bd59605f3336efb948d8a50))
- replace stale .opencode/ and .claude/ path refs with .sentinal/ ([a0f453a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a0f453a8fc87a6547f6fe154bd9f9c3482aac754))

# [1.27.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.26.1...v1.27.0) (2026-04-08)

### Bug Fixes

- **opencode:** remove leaked sentinal: namespace prefix from reviewer references ([3852d11](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3852d1165735ce81f82a9c71dc5b932ee640a069))
- **spec:** document playwright-cli install and add soft prereq check ([30085da](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/30085da6fae1ec5c6a090beeda8584cb0f76daac))

### Features

- **file-length:** exempt auto-generated files from line-count limits ([f0468f8](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/f0468f860aba20e3b74eaa8d6300075f25a5414b))

## [1.26.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.26.0...v1.26.1) (2026-04-04)

### Bug Fixes

- write hook deny/block reason to stderr for Claude Code exit code 2 ([32bbcd5](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/32bbcd5bf037c58cad572f1045cef244f0a01e7f))

# [1.26.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.25.0...v1.26.0) (2026-04-03)

### Bug Fixes

- add sentinal: namespace prefix to all Skill() calls in Claude Code commands ([3624a70](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3624a70f311772ca8fadb73d58d8ecbfc77c9282))

### Features

- adopt Claude Code latest features — rate_limits fix, effort, agent maxTurns, conditional hooks ([e61ca4d](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e61ca4d93c760b8b995b4a3e0c27655e0eafc2ff))

# [1.25.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.24.0...v1.25.0) (2026-04-02)

### Features

- add OpenCode system prompt injection via experimental.chat.system.transform ([2f24ab7](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2f24ab783d3e37b4a237f5be4b4679f13a2de5f3))

# [1.24.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.23.0...v1.24.0) (2026-03-26)

### Features

- wire model routing config to Claude Code skill frontmatter ([35df380](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/35df380af4041a09bfb3cd233a92cb3d6836ddd0))

# [1.23.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.22.0...v1.23.0) (2026-03-26)

### Features

- detect competing statusline plugins and yield gracefully ([bb32a57](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bb32a578236b0dc90e608b59f39a43840dca59c0))

# [1.22.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.21.3...v1.22.0) (2026-03-23)

### Features

- add project memory ([c561c63](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c561c63a4a2e2e172ac6efecea057c3516faca7c))

## [1.21.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.21.2...v1.21.3) (2026-03-21)

### Bug Fixes

- handle duplicate session insert on resume without error ([c18df8d](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/c18df8d830d7068e578d71e67d72dec3c88bc8ef))

## [1.21.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.21.1...v1.21.2) (2026-03-20)

### Bug Fixes

- use Claude Code's rate_limit data for accurate statusline usage ([8431135](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/8431135beff8b3a2fcf4cfb67d580537dbdfd302))

## [1.21.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.21.0...v1.21.1) (2026-03-19)

### Bug Fixes

- auto-detect plan tier from Claude Code session context window size ([33cfa17](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/33cfa179b9bd1651a636de97a52e9c9d12e8ac8a))

# [1.21.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.20.2...v1.21.0) (2026-03-19)

### Bug Fixes

- stop hook no longer blocks on PENDING plans ([66d7bff](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/66d7bffcd2f859f500bc1120dd0d3df260f97d51))

### Features

- add execution wave grouping and parallel task implementation to spec workflow ([685403b](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/685403b374cada82d437e9b3d69e0e5a4777d2f9))

## [1.20.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.20.1...v1.20.2) (2026-03-18)

### Bug Fixes

- add timeout and progress indicator to sentinal update downloads ([405d23e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/405d23ed683ad1c26fcf587e3659ab8d081af818))

## [1.20.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.20.0...v1.20.1) (2026-03-18)

### Bug Fixes

- dashboard stale version, empty memories, and missing fragment routes ([1c603cc](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/1c603cc9465f8bbb480306e66e1e9549b7623170))

# [1.20.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.19.2...v1.20.0) (2026-03-18)

### Features

- add /quick command, /pause with resume detection, and spec_metrics ([5c6f8bd](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5c6f8bdbef718940e341758333e8c8c9b67ceb14))

## [1.19.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.19.1...v1.19.2) (2026-03-18)

### Bug Fixes

- add verification action prompt for COMPLETE plans in prompt-context ([a027382](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a027382b4ee956d7fa2d3c6bf7e7ac0ff90cc980))

## [1.19.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.19.0...v1.19.1) (2026-03-18)

### Bug Fixes

- resolve cross-platform parity issues and stale references from audit ([0314c8d](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/0314c8d0c31761e91a059d3717d3cf4953ab5eff))

# [1.19.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.18.0...v1.19.0) (2026-03-18)

### Features

- add GSD-inspired quality guards and compound spec_init MCP tool ([f9ca385](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/f9ca3852469ef5e562e6256f323a9925fe683ea5))

# [1.18.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.17.0...v1.18.0) (2026-03-18)

### Features

- add IN_PROGRESS status lifecycle and master plans with wave execution ([bac3009](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bac30097701f076f00b724d0703b264ae3ac36ee))

# [1.17.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.16.0...v1.17.0) (2026-03-17)

### Bug Fixes

- add per-test timeouts to quality-check tests for CI reliability ([0fd2ec7](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/0fd2ec7549a143592b937733de1b629ad05ba110))
- use dynamic timestamps in getUsageSummary tests to avoid rolling window expiry ([309e81b](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/309e81b7043667a2258cf07f042c4808edb337f0))

### Features

- async hooks, subagent-scoped MCP, and prompt context injection ([80c7f11](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/80c7f11b73e3ae9153e30d6347a84ff6a886fb8f))

# [1.16.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.15.0...v1.16.0) (2026-03-16)

### Features

- make all quality checks on-demand instead of per-edit ([de2a53d](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/de2a53d296391f8cb272a3e0906fe651d62e934f))

# [1.15.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.14.1...v1.15.0) (2026-03-16)

### Features

- push out a release ([2484ee2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2484ee27dce45c54f808d3ab5772302bbdd2eb09))

## [1.14.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.14.0...v1.14.1) (2026-03-16)

### Bug Fixes

- return JSON errors from sidecar and prefer local tool binaries ([32e2f6e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/32e2f6e843f8d72a100628bfcd2598272a1f8651))

# [1.14.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.13.0...v1.14.0) (2026-03-16)

### Features

- replace idle timeout with session-aware sidecar lifecycle ([92e9b3e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/92e9b3eb1e22190eb7280e994aa8526716a3f76d))

# [1.13.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.12.0...v1.13.0) (2026-03-16)

### Features

- add cross-session conflict detection, OpenCode TDD parity, and LSP diagnostics ([0a6f1ad](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/0a6f1adf247b0b4e168ffb775977637c13534ecd))
- add project_context MCP tool and pre-edit guidance hook ([afba4b8](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/afba4b8826c3fe0a5843c0e866ea130e4572b0b6))
- add shareable project memory via .sentinal/project-memory.json ([2c046c0](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2c046c0dfee93347996923f23922adfd923b9ecc))
- add smart memory with semantic restore, quality scoring, and failed approach detection ([49cf331](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/49cf33138b0f6642e477bc028cf6c982dceb7c4a))
- move quality checks into sidecar with incremental tsc and quality_report MCP tool ([749d25b](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/749d25b8f5e4bbe866c0ab6c8946d51c54b83aab))

# [1.12.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.11.2...v1.12.0) (2026-03-15)

### Features

- add offline observation queue and fix memory capture parity ([facc656](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/facc65643b0b9f26672b8d4145f9ef7560d85405))

## [1.11.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.11.1...v1.11.2) (2026-03-15)

### Bug Fixes

- read tool_response output in Claude Code memory-observer hook ([84a2728](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/84a2728ed2e8e54834a0e660cb9e38ac62165fd1))

## [1.11.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.11.0...v1.11.1) (2026-03-14)

### Bug Fixes

- stabilize sidecar port file and improve plugin auto-capture reliability ([2633ce0](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2633ce057f8a75e5e0e3daecccb4c5bd8156acab))

# [1.11.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.10.1...v1.11.0) (2026-03-14)

### Bug Fixes

- support .tsx/.jsx files in TDD guard test detection and companion path resolution ([0fb700e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/0fb700ec0ed6a05ffd4debe120281d5ad4d6364a))

### Features

- extend TDD guard to support Go, Python, Rust, and C/C++ languages ([207c45a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/207c45a6f0df3f04b91887f08a3d2bfb5a09ab0a))

## [1.10.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.10.0...v1.10.1) (2026-03-14)

### Bug Fixes

- dual-write skills to both .claude/skills/ and .opencode/skills/ in learn and sync commands ([b34de87](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/b34de871da1f3fb261f321f2f2ec3410f935988a))

# [1.10.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.9.2...v1.10.0) (2026-03-12)

### Bug Fixes

- prevent sidecar idle-shutdown mid-session via MCP keepalive ping loop ([2690b04](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/2690b04ecea407bb412bb48ff5f57cb44d8963f3))

### Features

- add LSP integration — rules, analysis MCP tools, and skill updates ([0909da4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/0909da4515d01bcb59dfe89d796e6aba566241bc))

## [1.9.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.9.1...v1.9.2) (2026-03-12)

### Bug Fixes

- prevent stale sidecar processes via idle auto-shutdown and cleanup handlers ([632cea6](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/632cea6d4744ca24484cbc2932e61c307a6f1af6))

## [1.9.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.9.0...v1.9.1) (2026-03-12)

### Bug Fixes

- add mandatory verification handoff to spec-implement skill ([07ef101](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/07ef10194ad13512e2fe6e08cf44c43070559a74))
- isolate sidecar client tests from live sidecar via path mocks ([175fa99](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/175fa990db403a359168a3d3ad2b82f243d3e80c))

# [1.9.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.8.0...v1.9.0) (2026-03-12)

### Bug Fixes

- replace hardcoded cwd in worktree test with dynamic project root ([ee11e98](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ee11e98b4f49686885a53fa91361b3da7b3f678a))

### Features

- add 10 MCP tools for spec/worktree workflows and move worktree domain ([9aa69de](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/9aa69de330e078104f2052b415a60838702f98ea))
- add TDD guard MCP tools and refactor spec/worktree tools for sidecar-first ([ebe84c7](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ebe84c7cc1c642ed91acf5552910001dabc9c8e9))

# [1.8.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.7.0...v1.8.0) (2026-03-12)

### Features

- deep-merge install config, smart uninstall cleanup, and plan-adjacent reviewer output ([e8fe092](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/e8fe092be680e18cdd39da3ce17f70179ca2ec82))

# [1.7.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.6.0...v1.7.0) (2026-03-12)

### Features

- exempt NestJS convention files from TDD guard and expand agent permissions ([99fa887](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/99fa8871b16a2505b4165636762f7479a77fe620))

# [1.6.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.5.1...v1.6.0) (2026-03-11)

### Features

- preserve binary during uninstall, auto-reinstall plugins on update ([df24cf2](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/df24cf295f1c5a5861b07d7001beeea26b0cf62d))

## [1.5.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.5.0...v1.5.1) (2026-03-11)

### Bug Fixes

- incorrect opencode agent fields causing crash to terminal and fix sidecar cleanup race condition ([8dded54](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/8dded5450102d2126c5917de04ab9c664c92dd9e))

# [1.5.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.4.4...v1.5.0) (2026-03-11)

### Features

- market research feature parity - rules, commands, agents upgrade ([999cc5f](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/999cc5fa39c283ca307231ac002718fb4ed0bdd0))

## [1.4.4](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.4.3...v1.4.4) (2026-03-11)

### Bug Fixes

- claude status line updates and permission relaxing ([f556ed3](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/f556ed3fce4687383b1ae5ef47ad5085f798c2d9))
- claude status line updates and permission relaxing ([a0a6ff8](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a0a6ff89d4260832b743ece27adeb8a4af47a589))

## [1.4.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.4.2...v1.4.3) (2026-03-11)

### Bug Fixes

- opencode permissions ([04ede1e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/04ede1e84af4f723d19302155353a8cc06c779bc))

## [1.4.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.4.1...v1.4.2) (2026-03-11)

### Bug Fixes

- multiple sidecars spawning ([ad0e3a4](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/ad0e3a409e4120f76087844df47a289bdb32959a))

## [1.4.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.4.0...v1.4.1) (2026-03-11)

### Bug Fixes

- sentinal update CLI command not working ([a90984a](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a90984ae8b5add0965da417a9ab2ad599c4ade3e))

# [1.4.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.3.1...v1.4.0) (2026-03-10)

### Features

- **cli:** add usage stats statusline and detailed usage report ([3c626dd](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/3c626dd0e3ff8223161077f3c3c145e64349aa86))

## [1.3.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.3.0...v1.3.1) (2026-03-10)

### Bug Fixes

- opencode agents and overall skills being broken ([bc11bf1](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/bc11bf184b2556d62b7381b52ee39c3c7faa5f74))

# [1.3.0](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.2.3...v1.3.0) (2026-03-10)

### Features

- **cli:** add support for GITHUB_TOKEN to the update CLI command ([5f20dde](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/5f20dde6f0791870b2ed1771e15f7dd566aa65e7))

## [1.2.3](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.2.2...v1.2.3) (2026-03-10)

### Bug Fixes

- installer to use embedded plugin assets ([7b5d3b1](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/7b5d3b1b59406aa21a1e4dbaa78a8579d243000f))

## [1.2.2](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.2.1...v1.2.2) (2026-03-10)

### Bug Fixes

- installer and uninstaller ([a0fedef](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a0fedef77c25719d512667fdf4bdb9806478a0f7))

## [1.2.1](https://github.com/Endpoint-Esports-Ltd/sentinal/compare/v1.2.0...v1.2.1) (2026-03-10)

### Bug Fixes

- **ci:** update Bun test timeout to 30s ([fe66b5e](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/fe66b5ec2b0eb8c3b1177c19136e0dd02f6692e8))
- release process and installer issues ([a197736](https://github.com/Endpoint-Esports-Ltd/sentinal/commit/a1977362182dbef1fe0b0f43639b8384fd478a29))

# Changelog

All notable changes to this project will be automatically documented in this file.
See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.
