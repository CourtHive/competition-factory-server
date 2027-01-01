# Changelog

## [5.9.1](https://github.com/CourtHive/competition-factory-server/compare/v5.9.0...v5.9.1) (2027-01-01)


### Bug Fixes

* **deps:** update @courthive/i18n to 0.13.7 ([#1542](https://github.com/CourtHive/competition-factory-server/issues/1542)) ([d9053f2](https://github.com/CourtHive/competition-factory-server/commit/d9053f21f3b19bd09c7becec686709bb65539211))

## [5.9.0](https://github.com/CourtHive/competition-factory-server/compare/v5.8.0...v5.9.0) (2026-12-31)


### Features

* **auth:** the signing method follows the key, so a P-384 key signs ES384 ([#1537](https://github.com/CourtHive/competition-factory-server/issues/1537)) ([9ce52ac](https://github.com/CourtHive/competition-factory-server/commit/9ce52acbaec540fe3f4c1d06bad2df0a95b745da))

## [5.8.0](https://github.com/CourtHive/competition-factory-server/compare/v5.7.6...v5.8.0) (2026-12-31)


### Features

* **sharding:** accept the all-tournaments list on a development host ([#1533](https://github.com/CourtHive/competition-factory-server/issues/1533)) ([34a6585](https://github.com/CourtHive/competition-factory-server/commit/34a658540cf31f3b2c8e6b180b51261a619a6d0e))


### Bug Fixes

* **sharding:** count the writes that skip the partial path and report the shadow sampler ([#1531](https://github.com/CourtHive/competition-factory-server/issues/1531)) ([b172d01](https://github.com/CourtHive/competition-factory-server/commit/b172d01b5dc431423df99c7a87e9f2b215e818ae))
* **sharding:** the shadow sampler no longer takes a write off the partial path ([#1532](https://github.com/CourtHive/competition-factory-server/issues/1532)) ([a4ea0fe](https://github.com/CourtHive/competition-factory-server/commit/a4ea0fe72db47324070c5b1d4210a3e9bb84671d))

## [5.7.6](https://github.com/CourtHive/competition-factory-server/compare/v5.7.5...v5.7.6) (2026-12-29)


### Bug Fixes

* **projection:** write a changed matchUp's competitor rows in inline delta mode too ([#1526](https://github.com/CourtHive/competition-factory-server/issues/1526)) ([dd13ec9](https://github.com/CourtHive/competition-factory-server/commit/dd13ec93a275a58170391e6ab669883fd130550f))

## [5.7.5](https://github.com/CourtHive/competition-factory-server/compare/v5.7.4...v5.7.5) (2026-12-29)


### Bug Fixes

* **operator:** wake desks when access changes and when the read model has the change ([#1522](https://github.com/CourtHive/competition-factory-server/issues/1522)) ([87a41e6](https://github.com/CourtHive/competition-factory-server/commit/87a41e6fcf480a39376abec5386ee13dcd361e9f))

## [5.7.4](https://github.com/CourtHive/competition-factory-server/compare/v5.7.3...v5.7.4) (2026-12-28)


### Bug Fixes

* **projection:** rebuild a tournament as a snapshot span so removed draws leave the read model ([#1518](https://github.com/CourtHive/competition-factory-server/issues/1518)) ([48884a3](https://github.com/CourtHive/competition-factory-server/commit/48884a337d7177bcde9f4baf65eab35a573a8c90))


### Documentation

* describe the package as part of the CourtHive platform ([#1516](https://github.com/CourtHive/competition-factory-server/issues/1516)) ([7263a3a](https://github.com/CourtHive/competition-factory-server/commit/7263a3ad16077d7044a74632975946e9c519ed7e))

## [5.7.3](https://github.com/CourtHive/competition-factory-server/compare/v5.7.2...v5.7.3) (2026-12-27)


### Bug Fixes

* **deps:** update competition-factory to 8.8.0 ([#1512](https://github.com/CourtHive/competition-factory-server/issues/1512)) ([95c9aed](https://github.com/CourtHive/competition-factory-server/commit/95c9aed2c0b8c760e63e6b3ace06e546c0c419b1))

## [5.7.2](https://github.com/CourtHive/competition-factory-server/compare/v5.7.1...v5.7.2) (2026-12-26)


### Bug Fixes

* **deps:** update competition-factory to 8.7.1 ([#1508](https://github.com/CourtHive/competition-factory-server/issues/1508)) ([5c1fff2](https://github.com/CourtHive/competition-factory-server/commit/5c1fff20f93d66331bf03a7c684759f656431224))

## [5.7.1](https://github.com/CourtHive/competition-factory-server/compare/v5.7.0...v5.7.1) (2026-12-25)


### Bug Fixes

* **deps:** update competition-factory to 8.7.0 ([#1502](https://github.com/CourtHive/competition-factory-server/issues/1502)) ([ea41bd8](https://github.com/CourtHive/competition-factory-server/commit/ea41bd81281409c590061d61db58363f6e4de9da))

## [5.7.0](https://github.com/CourtHive/competition-factory-server/compare/v5.6.0...v5.7.0) (2026-12-21)


### Features

* **auth:** authorize tournament provider feeds with a signed match roster ([#1492](https://github.com/CourtHive/competition-factory-server/issues/1492)) ([fdd4f4d](https://github.com/CourtHive/competition-factory-server/commit/fdd4f4dd56dc3d19ba43aba557e2631d2483e2bf))

## [5.6.0](https://github.com/CourtHive/competition-factory-server/compare/v5.5.0...v5.6.0) (2026-12-20)


### Features

* **operator:** thin-client desk endpoints for check-in, courts, calls, attendance and scorers ([#1486](https://github.com/CourtHive/competition-factory-server/issues/1486)) ([9450c41](https://github.com/CourtHive/competition-factory-server/commit/9450c41cf41ae9f56fd4f7905dce52e0398ed070))

## [5.5.0](https://github.com/CourtHive/competition-factory-server/compare/v5.4.0...v5.5.0) (2026-12-20)


### Features

* **sharding:** drift sentinel, quarantine fence and operator surface ([#1475](https://github.com/CourtHive/competition-factory-server/issues/1475)) ([99d0507](https://github.com/CourtHive/competition-factory-server/commit/99d0507446288daa6b1c46c047fcf4acce498d1a))
* **sharding:** operator script to opt a tournament in, check it and revert it, and the switch-on runbook ([#1472](https://github.com/CourtHive/competition-factory-server/issues/1472)) ([787ddf1](https://github.com/CourtHive/competition-factory-server/commit/787ddf16978d7cb77f46a79db552886736151f7f))
* **sharding:** partial-save counters on the admin surface; runbook covers the drift sentinel ([#1476](https://github.com/CourtHive/competition-factory-server/issues/1476)) ([aef24f7](https://github.com/CourtHive/competition-factory-server/commit/aef24f7b279caa5d9fed6b81dd6fe3645fbc37fa))
* **storage:** let the locked mutation fetch reuse revision-validated shard bodies ([#1477](https://github.com/CourtHive/competition-factory-server/issues/1477)) ([ddb5020](https://github.com/CourtHive/competition-factory-server/commit/ddb5020613f2ff328aaf106b6b6c1c8a59eb5c10))
* **storage:** shard body cache on by default at 64 MiB per worker ([#1471](https://github.com/CourtHive/competition-factory-server/issues/1471)) ([b735daa](https://github.com/CourtHive/competition-factory-server/commit/b735daabce038fd914d08d5ab60a6014ef947633))
* **storage:** shard cache gauges: bytes, evictions by cause, hit ratio, cold penalty per lifecycle class ([#1470](https://github.com/CourtHive/competition-factory-server/issues/1470)) ([621c534](https://github.com/CourtHive/competition-factory-server/commit/621c53486666d2f811df77ec831039f0dd46e851))
* **telemetry:** tournament profile builder with placement recommendations ([#1474](https://github.com/CourtHive/competition-factory-server/issues/1474)) ([6a37acc](https://github.com/CourtHive/competition-factory-server/commit/6a37acc2f462fc501e2ee385cc2984cec97bfea2))


### Bug Fixes

* **deps:** update @courthive/i18n to 0.13.5 ([#1483](https://github.com/CourtHive/competition-factory-server/issues/1483)) ([55003e7](https://github.com/CourtHive/competition-factory-server/commit/55003e793b5a32f173080ddf755a68429e1f85d4))
* **deps:** update competition-factory to 8.6.0 ([#1482](https://github.com/CourtHive/competition-factory-server/issues/1482)) ([e9b7bdb](https://github.com/CourtHive/competition-factory-server/commit/e9b7bdb98d00b6e0ede43a870eb8f2e4ed9025fe))
* **projection:** build the tournaments row with the factory's projected builder when present ([#1479](https://github.com/CourtHive/competition-factory-server/issues/1479)) ([b940392](https://github.com/CourtHive/competition-factory-server/commit/b940392bdf29bdace2447f3b49bbe519cede26c6))
* **sync:** mutation mirror rows commit with the command and carry its identity upstream ([#1473](https://github.com/CourtHive/competition-factory-server/issues/1473)) ([c89f64e](https://github.com/CourtHive/competition-factory-server/commit/c89f64eed9c362efb7232cf39cbdfe5279a41225))

## [5.4.0](https://github.com/CourtHive/competition-factory-server/compare/v5.3.0...v5.4.0) (2026-12-18)


### Features

* **router:** count placement decisions and in-pool moves by cause ([#1452](https://github.com/CourtHive/competition-factory-server/issues/1452)) ([93373e8](https://github.com/CourtHive/competition-factory-server/commit/93373e8c8a542bbcfea579db7747a5764265e599))
* **routing:** place a new tournament against current loads on its first route ([a924339](https://github.com/CourtHive/competition-factory-server/commit/a92433901b0208150b0aef95f37c81a1810d751b))
* **routing:** place a new tournament against current loads on its first route ([#1462](https://github.com/CourtHive/competition-factory-server/issues/1462)) ([a924339](https://github.com/CourtHive/competition-factory-server/commit/a92433901b0208150b0aef95f37c81a1810d751b))
* **routing:** the keep cap never falls below the average plus one tournament ([fbdac67](https://github.com/CourtHive/competition-factory-server/commit/fbdac67b5f752d6b286524e2800991b781ceba36))
* **routing:** the keep cap never falls below the average plus one tournament ([#1463](https://github.com/CourtHive/competition-factory-server/issues/1463)) ([fbdac67](https://github.com/CourtHive/competition-factory-server/commit/fbdac67b5f752d6b286524e2800991b781ceba36))
* **storage:** shard new tournaments by default with an operator script ([#1458](https://github.com/CourtHive/competition-factory-server/issues/1458)) ([9ba48d7](https://github.com/CourtHive/competition-factory-server/commit/9ba48d7e2393d702d06e4aa57c9c1acd91dde724))


### Bug Fixes

* **deps:** update competition-factory to 8.5.0 ([#1465](https://github.com/CourtHive/competition-factory-server/issues/1465)) ([03be266](https://github.com/CourtHive/competition-factory-server/commit/03be2661e5b9b91a8faa99a92f76854ab5a260f5))
* **factory:** /factory/generate reports a refused save instead of success ([#1453](https://github.com/CourtHive/competition-factory-server/issues/1453)) ([ad845a4](https://github.com/CourtHive/competition-factory-server/commit/ad845a4eb18a83930d79a8e471598bf443a65122))
* **providers:** archive a row with no readable record as its identity ([#1459](https://github.com/CourtHive/competition-factory-server/issues/1459)) ([baecdeb](https://github.com/CourtHive/competition-factory-server/commit/baecdeb15c105a9edf925b991c346b416448f9d0))
* **scripts:** the calendar backfills read records in either storage layout ([#1457](https://github.com/CourtHive/competition-factory-server/issues/1457)) ([755f8a4](https://github.com/CourtHive/competition-factory-server/commit/755f8a41eeb1e710cfcb067c84040d926d5be610))
* **scripts:** the record audits read records in either storage layout ([#1464](https://github.com/CourtHive/competition-factory-server/issues/1464)) ([47c29b6](https://github.com/CourtHive/competition-factory-server/commit/47c29b6f8a63c929458ee013f24f980553c3b46c))
* **storage:** make a conditional whole-record save decide in the writing statement ([#1455](https://github.com/CourtHive/competition-factory-server/issues/1455)) ([919e979](https://github.com/CourtHive/competition-factory-server/commit/919e97901f1abd61f21ef33a2a8869a16cd9923d))
* **storage:** sharding-default specs in both layouts; delete under the lock and of unreadable rows ([#1454](https://github.com/CourtHive/competition-factory-server/issues/1454)) ([c52136a](https://github.com/CourtHive/competition-factory-server/commit/c52136a753e74a115e1bc18caef7862dfd169ac3))

## [5.3.0](https://github.com/CourtHive/competition-factory-server/compare/v5.2.0...v5.3.0) (2026-12-16)


### Features

* **routing:** a tournament's dates outrank its activity when choosing a pool ([#1446](https://github.com/CourtHive/competition-factory-server/issues/1446)) ([17e18d9](https://github.com/CourtHive/competition-factory-server/commit/17e18d977fd86dbefca2687f4a60824f54a6d3c5))


### Bug Fixes

* **deps:** update competition-factory to 8.4.0 ([#1448](https://github.com/CourtHive/competition-factory-server/issues/1448)) ([169b356](https://github.com/CourtHive/competition-factory-server/commit/169b356fe7d0db8b2779afb11b9cc0bdb187dc9f))
* **routing:** a deposed process refuses the commands it queued before it was fenced ([#1445](https://github.com/CourtHive/competition-factory-server/issues/1445)) ([fb8ac25](https://github.com/CourtHive/competition-factory-server/commit/fb8ac2576e45c955c8c455d8c93c97cb42ac8c75))
* **routing:** keep each active tournament on the process that owns it ([#1447](https://github.com/CourtHive/competition-factory-server/issues/1447)) ([10eee65](https://github.com/CourtHive/competition-factory-server/commit/10eee65bc982ee35302a5669e01fa0256b561f3a))


### Performance

* **projection:** index projection_queue snapshot markers by snapshotId ([#1443](https://github.com/CourtHive/competition-factory-server/issues/1443)) ([2e8cf72](https://github.com/CourtHive/competition-factory-server/commit/2e8cf72a5b3b23fc030d7a882c1a1b5942d3f61e))

## [5.2.0](https://github.com/CourtHive/competition-factory-server/compare/v5.1.2...v5.2.0) (2026-12-15)


### Features

* **projection:** configurable outbox persistence, unlogged by default, with crash recovery ([#1433](https://github.com/CourtHive/competition-factory-server/issues/1433)) ([dd2017b](https://github.com/CourtHive/competition-factory-server/commit/dd2017b36f01b8d3a037f2f02ebe90fe1c0d9276))


### Bug Fixes

* **deps:** update competition-factory to 8.3.2 ([#1436](https://github.com/CourtHive/competition-factory-server/issues/1436)) ([9a3ce8b](https://github.com/CourtHive/competition-factory-server/commit/9a3ce8b8efdb710b556dd5202e2ad06032acc98b))
* **projection:** replace competitor rows on a flatten; re-flatten on tournament policy changes ([#1434](https://github.com/CourtHive/competition-factory-server/issues/1434)) ([7af8eef](https://github.com/CourtHive/competition-factory-server/commit/7af8eef60296f5c31e2f91950659a4dd7ea6cc01))
* **projection:** write a scored matchUp's competitor rows, so advanced players reach the next round ([#1432](https://github.com/CourtHive/competition-factory-server/issues/1432)) ([782885b](https://github.com/CourtHive/competition-factory-server/commit/782885b6b703b6ea5a9a9f0b54a953a33884d3a0))


### Performance

* **projection:** rebuild only the public participant documents a change names ([#1438](https://github.com/CourtHive/competition-factory-server/issues/1438)) ([01ab79c](https://github.com/CourtHive/competition-factory-server/commit/01ab79c89b56834d8045eec42069faa904fa13c5))
* **projection:** refresh entries per event and per participant, not per tournament ([#1431](https://github.com/CourtHive/competition-factory-server/issues/1431)) ([4eed372](https://github.com/CourtHive/competition-factory-server/commit/4eed3725091d6dbdd50e55d56b15ad671b3dafc6))
* **projection:** scope draw writes to the structures a draw notice names ([#1435](https://github.com/CourtHive/competition-factory-server/issues/1435)) ([7ca286e](https://github.com/CourtHive/competition-factory-server/commit/7ca286e6a3511195bd064396adf10342e38914a6))
* **projection:** scope position-assignment flattens to the named structure ([#1437](https://github.com/CourtHive/competition-factory-server/issues/1437)) ([6ca46bc](https://github.com/CourtHive/competition-factory-server/commit/6ca46bc74fcb9856934e15e99d7236f84107ef72))
* **projection:** slim result intents and send one cache DEL per key per mutation ([#1439](https://github.com/CourtHive/competition-factory-server/issues/1439)) ([91f0e55](https://github.com/CourtHive/competition-factory-server/commit/91f0e55e2449424825703a825d2f7f15e8dc1a82))

## [5.1.2](https://github.com/CourtHive/competition-factory-server/compare/v5.1.1...v5.1.2) (2026-12-15)


### Bug Fixes

* **deps:** update competition-factory to 8.3.1 ([#1427](https://github.com/CourtHive/competition-factory-server/issues/1427)) ([c332b93](https://github.com/CourtHive/competition-factory-server/commit/c332b932cc63a81c98aee612cfd9d0a861ec5598))

## [5.1.1](https://github.com/CourtHive/competition-factory-server/compare/v5.1.0...v5.1.1) (2026-12-14)


### Bug Fixes

* **deps:** update competition-factory to 8.3.0 ([#1422](https://github.com/CourtHive/competition-factory-server/issues/1422)) ([c15d741](https://github.com/CourtHive/competition-factory-server/commit/c15d7417133b0753ac2dd6d41c3af42bf43a5373))
* **router:** stop reusing an upstream connection the upstream is about to close ([#1421](https://github.com/CourtHive/competition-factory-server/issues/1421)) ([22880de](https://github.com/CourtHive/competition-factory-server/commit/22880de189f74c58f62448620cbfed6db91789b5))


### Documentation

* **readme:** point agents and integrators to the factory skills ([#1423](https://github.com/CourtHive/competition-factory-server/issues/1423)) ([5cd702b](https://github.com/CourtHive/competition-factory-server/commit/5cd702bff9fa7cf8ef7620d1e065108f22f9fde3))

## [5.1.0](https://github.com/CourtHive/competition-factory-server/compare/v5.0.5...v5.1.0) (2026-12-13)


### Features

* **projection:** build read-model deltas off the tournament lock ([#1405](https://github.com/CourtHive/competition-factory-server/issues/1405)) ([3fd584d](https://github.com/CourtHive/competition-factory-server/commit/3fd584d8e0bd49ac35604742e7e3f7ff4afa5577))
* **realtime:** Socket.IO Redis adapter behind SOCKET_IO_REDIS_ADAPTER ([#1408](https://github.com/CourtHive/competition-factory-server/issues/1408)) ([8aac277](https://github.com/CourtHive/competition-factory-server/commit/8aac2770c5f7658c13f45ab8ba7ee63d61ea6a1c))
* **routing:** bounded-load rendezvous placement within a pool ([#1410](https://github.com/CourtHive/competition-factory-server/issues/1410)) ([92c3da9](https://github.com/CourtHive/competition-factory-server/commit/92c3da93869bf40838f2b8737e8e52592d0732d2))
* **routing:** placement table and pool routing in the router ([#1414](https://github.com/CourtHive/competition-factory-server/issues/1414)) ([92e20d3](https://github.com/CourtHive/competition-factory-server/commit/92e20d3a609b620791cef5dc46d6a64658f24bba))
* **routing:** routing proxy in pass-through mode, and X-Tournament-Id allowed in CORS ([#1411](https://github.com/CourtHive/competition-factory-server/issues/1411)) ([14a496c](https://github.com/CourtHive/competition-factory-server/commit/14a496c8a50db903bc112e0be06d3c99898de102))
* **storage:** a sharded tournament's shards are its record ([#1391](https://github.com/CourtHive/competition-factory-server/issues/1391)) ([854d080](https://github.com/CourtHive/competition-factory-server/commit/854d08094b225ec19ccba289c773a3defc8e9ee4))
* **storage:** one participants row per sharded tournament, no record built in Postgres ([#1394](https://github.com/CourtHive/competition-factory-server/issues/1394)) ([153fedf](https://github.com/CourtHive/competition-factory-server/commit/153fedf3601ee13cd9ab052a8de2c13dd0afbe7c))
* **storage:** ownership grants behind CFS_OWNER_EPOCH_GRANTS ([#1409](https://github.com/CourtHive/competition-factory-server/issues/1409)) ([4fb8557](https://github.com/CourtHive/competition-factory-server/commit/4fb85571ebaac99218aa49b5b00d451a21f92529))
* **storage:** partial shard mutations load and save only the draws they touch ([#1392](https://github.com/CourtHive/competition-factory-server/issues/1392)) ([dcd1949](https://github.com/CourtHive/competition-factory-server/commit/dcd194963c83be17da3d632bd464ca13e92229b5))
* **storage:** partial shard saves write only the rows the mutation's notices name ([#1393](https://github.com/CourtHive/competition-factory-server/issues/1393)) ([8c06fcd](https://github.com/CourtHive/competition-factory-server/commit/8c06fcd9163ff2714c9f22c6eee4e9e9f7442087))


### Bug Fixes

* **audit:** report only confirmed scheduling changes ([#1403](https://github.com/CourtHive/competition-factory-server/issues/1403)) ([e906c58](https://github.com/CourtHive/competition-factory-server/commit/e906c5856b4c04c7711716f7c59a7115715146f0))
* **cache:** evict cached tournament reads after an admin provider move ([#1404](https://github.com/CourtHive/competition-factory-server/issues/1404)) ([fb9af48](https://github.com/CourtHive/competition-factory-server/commit/fb9af4849c559114534831437fb0bfdd86668181))
* **cache:** evict every structure of a draw on its draw notice ([#1413](https://github.com/CourtHive/competition-factory-server/issues/1413)) ([7309648](https://github.com/CourtHive/competition-factory-server/commit/73096481b90ecd1c25e12adc820036b6209dc200))
* **cache:** invalidate polling responses after wholesale saves ([#1400](https://github.com/CourtHive/competition-factory-server/issues/1400)) ([b9b0241](https://github.com/CourtHive/competition-factory-server/commit/b9b02415062fb28706fce053269b76c7eedd7d2f))
* **cache:** prevent stale fills after a tournament mutation ([#1401](https://github.com/CourtHive/competition-factory-server/issues/1401)) ([7e84727](https://github.com/CourtHive/competition-factory-server/commit/7e84727443fa53dd36bdb05313ff07c9671bc824))
* **deps:** update competition-factory to 8.2.0 ([#1415](https://github.com/CourtHive/competition-factory-server/issues/1415)) ([7d33dab](https://github.com/CourtHive/competition-factory-server/commit/7d33dab221e4a524c808745d47df7fd7597d3a33))
* **relay:** resume scheduled delivery after a queue read failure ([#1402](https://github.com/CourtHive/competition-factory-server/issues/1402)) ([170027d](https://github.com/CourtHive/competition-factory-server/commit/170027d6450504cff52ee451e70007f30e2860c3))
* **storage:** claim ownership before the read, not at save time ([#1412](https://github.com/CourtHive/competition-factory-server/issues/1412)) ([5a19545](https://github.com/CourtHive/competition-factory-server/commit/5a195453ac3504523b15c765343c72f923138061))
* **storage:** keep match_up_index in step without locking unchanged rows ([#1395](https://github.com/CourtHive/competition-factory-server/issues/1395)) ([a38de03](https://github.com/CourtHive/competition-factory-server/commit/a38de0337b02c501f390c3533540bdbd3dd8fba2))
* **storage:** keep participation history intact after a fenced save ([#1398](https://github.com/CourtHive/competition-factory-server/issues/1398)) ([7592eaf](https://github.com/CourtHive/competition-factory-server/commit/7592eaf60613df01e08b0dba6f07d980f467daad))
* **sync:** retain mirrored mutations on upstream refusal ([#1399](https://github.com/CourtHive/competition-factory-server/issues/1399)) ([afca1e0](https://github.com/CourtHive/competition-factory-server/commit/afca1e0def40838d94a4baeac52074bba73952cd))


### Documentation

* **readme:** point agents and integrators to the factory skills ([#1396](https://github.com/CourtHive/competition-factory-server/issues/1396)) ([6272dbc](https://github.com/CourtHive/competition-factory-server/commit/6272dbc03ca879a4b75325d09cf7f4c14bcd2801))

## [5.0.5](https://github.com/CourtHive/competition-factory-server/compare/v5.0.4...v5.0.5) (2026-12-12)


### Bug Fixes

* **deps:** update competition-factory to 8.1.1 ([#1387](https://github.com/CourtHive/competition-factory-server/issues/1387)) ([602353e](https://github.com/CourtHive/competition-factory-server/commit/602353e84e0f809078a40f88f513e20057c62100))

## [5.0.4](https://github.com/CourtHive/competition-factory-server/compare/v5.0.3...v5.0.4) (2026-12-11)


### Documentation

* **public-live:** the standard path's format can be INTENNSE ([#1380](https://github.com/CourtHive/competition-factory-server/issues/1380)) ([6041cd7](https://github.com/CourtHive/competition-factory-server/commit/6041cd71e2f813527add0f1a65f5bde672706fd7))

## [5.0.3](https://github.com/CourtHive/competition-factory-server/compare/v5.0.2...v5.0.3) (2026-12-11)


### Bug Fixes

* **storage:** answer no grants for a subject that cannot hold one ([#1375](https://github.com/CourtHive/competition-factory-server/issues/1375)) ([9642e1c](https://github.com/CourtHive/competition-factory-server/commit/9642e1c9c15e00990fb2f7ed5b91e09d18bc3e56))

## [5.0.2](https://github.com/CourtHive/competition-factory-server/compare/v5.0.1...v5.0.2) (2026-12-11)


### Bug Fixes

* **executionQueue:** run the engine on a copy of the methods (P69) ([#1371](https://github.com/CourtHive/competition-factory-server/issues/1371)) ([82b5e26](https://github.com/CourtHive/competition-factory-server/commit/82b5e26af5285303f6cc2d2d2640bf202e029653))

## [5.0.1](https://github.com/CourtHive/competition-factory-server/compare/v5.0.0...v5.0.1) (2026-12-10)


### Bug Fixes

* **authorization:** refuse a mutation when grant scope cannot be read ([#1366](https://github.com/CourtHive/competition-factory-server/issues/1366)) ([3d9a8d8](https://github.com/CourtHive/competition-factory-server/commit/3d9a8d8350f67d64457c5e1f114931a45201f4b1))
* **deps:** update competition-factory to 8.0.1 ([#1367](https://github.com/CourtHive/competition-factory-server/issues/1367)) ([15cc8fd](https://github.com/CourtHive/competition-factory-server/commit/15cc8fd8ac067c10379fbea00e45f765b6ad6a4d))

## [5.0.0](https://github.com/CourtHive/competition-factory-server/compare/v4.22.0...v5.0.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* migrate to competition-factory 8.0.0 ([#1349](https://github.com/CourtHive/competition-factory-server/issues/1349))

### Features

* migrate to competition-factory 8.0.0 ([#1349](https://github.com/CourtHive/competition-factory-server/issues/1349)) ([2280196](https://github.com/CourtHive/competition-factory-server/commit/2280196d6329f57e549de865332b07fa61d572e2))


### Bug Fixes

* **factory:** keep simulation commands behind the test-data opt-in ([#1359](https://github.com/CourtHive/competition-factory-server/issues/1359)) ([17ed423](https://github.com/CourtHive/competition-factory-server/commit/17ed423aa96528da716362a9cdfc1d20c45faa80))

## [4.22.0](https://github.com/CourtHive/competition-factory-server/compare/v4.21.2...v4.22.0) (2026-11-28)


### Features

* **sanctioning:** pin sanctioned policies with their name, version and source ([#1343](https://github.com/CourtHive/competition-factory-server/issues/1343)) ([d9d8d4d](https://github.com/CourtHive/competition-factory-server/commit/d9d8d4da480932eec3b78eae12ce434c12071b63))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.51.0 ([#1352](https://github.com/CourtHive/competition-factory-server/issues/1352)) ([57f5a6d](https://github.com/CourtHive/competition-factory-server/commit/57f5a6d2ee373c87c01b803150c055ec95e453eb))

## [4.21.2](https://github.com/CourtHive/competition-factory-server/compare/v4.21.1...v4.21.2) (2026-11-26)


### Bug Fixes

* **deps:** update tods-competition-factory to 7.50.0 ([#1344](https://github.com/CourtHive/competition-factory-server/issues/1344)) ([ca40b3b](https://github.com/CourtHive/competition-factory-server/commit/ca40b3b57a51547cf0a9cea007f00f337a22b0c9))
* **factory:** run a notice's external effects only after the records are saved ([#1338](https://github.com/CourtHive/competition-factory-server/issues/1338)) ([29440b2](https://github.com/CourtHive/competition-factory-server/commit/29440b2ab23feec1820cd5cdf03124083737839f))


### Performance

* **factory:** run queues with rollback off; a refused queue reports as rolled back ([#1342](https://github.com/CourtHive/competition-factory-server/issues/1342)) ([03b8613](https://github.com/CourtHive/competition-factory-server/commit/03b86138e6652ad5d7e174c766bedf3ee0acb30e))


### Documentation

* keep the agent guide self-contained and ignore CLAUDE.local.md ([#1339](https://github.com/CourtHive/competition-factory-server/issues/1339)) ([b40d0fb](https://github.com/CourtHive/competition-factory-server/commit/b40d0fb0ce26afd8d5863cacd5bf4c7bc4ab95e7))

## [4.21.1](https://github.com/CourtHive/competition-factory-server/compare/v4.21.0...v4.21.1) (2026-11-25)


### Bug Fixes

* **deps:** update tods-competition-factory to 7.49.0 ([#1334](https://github.com/CourtHive/competition-factory-server/issues/1334)) ([6e64f71](https://github.com/CourtHive/competition-factory-server/commit/6e64f71807d5142159b00d4ba360126d644024cb))


### Documentation

* **provisioning:** back up and restart with postgresql@18, the installed version ([#1332](https://github.com/CourtHive/competition-factory-server/issues/1332)) ([c1098dd](https://github.com/CourtHive/competition-factory-server/commit/c1098ddc04efe1f58c601c270f5bf83facf001fe))
* **storage:** connect sharding operations with the design and rollout evidence ([79c1e05](https://github.com/CourtHive/competition-factory-server/commit/79c1e05fe187068618287410fc86ffd172554ca5))
* **storage:** link the sharding roadmap and rollout evidence ([0c7df17](https://github.com/CourtHive/competition-factory-server/commit/0c7df1773d1ff4cbc1333227d9392b49e830194a))

## [4.21.0](https://github.com/CourtHive/competition-factory-server/compare/v4.20.0...v4.21.0) (2026-11-23)


### Features

* **storage:** read qualified tournament footprints from synchronized shards ([0c853f5](https://github.com/CourtHive/competition-factory-server/commit/0c853f5d8b97f98e1891ce3b27020783261687c6))
* **storage:** retain verified shard bodies within a worker byte budget ([4efb58b](https://github.com/CourtHive/competition-factory-server/commit/4efb58b082cbabd071a913ef104f1ff9ae9ec573))
* **storage:** retain verified shell, draw and participant shards per worker ([1c81f35](https://github.com/CourtHive/competition-factory-server/commit/1c81f35917100fffe4514cd962a6acdc74d4afa1))
* **telemetry:** measure bounded worker-local tournament and draw reuse ([fc26c08](https://github.com/CourtHive/competition-factory-server/commit/fc26c0880cad2d3393632c5223124fcb61ff9b85))


### Bug Fixes

* bound official scoring catalogue authorization reads per batch ([#1314](https://github.com/CourtHive/competition-factory-server/issues/1314)) ([c589a6c](https://github.com/CourtHive/competition-factory-server/commit/c589a6c45688c6932c5fc82aaac3d2bf4dcfab6f))
* **deps:** update tods-competition-factory to 7.47.0 ([#1322](https://github.com/CourtHive/competition-factory-server/issues/1322)) ([855f130](https://github.com/CourtHive/competition-factory-server/commit/855f13026a0ddc899a4d30880c9554b76904c0ca))
* **deps:** update tods-competition-factory to 7.48.0 ([c2cf74d](https://github.com/CourtHive/competition-factory-server/commit/c2cf74d46f0ff80a7622cc0cabbfb8f9f368b2b0))
* **deps:** update tods-competition-factory to 7.48.0 ([9f663c2](https://github.com/CourtHive/competition-factory-server/commit/9f663c2c8c8e1fb72ec3ea2742803b6b14217a20))
* **forge:** expose the request notification flag to previews ([#1323](https://github.com/CourtHive/competition-factory-server/issues/1323)) ([29e32f8](https://github.com/CourtHive/competition-factory-server/commit/29e32f8c73688c579fe51500a7f81badf8ac9bc0))
* **telemetry:** count shard reads within their measurement window ([5e21717](https://github.com/CourtHive/competition-factory-server/commit/5e2171710652f3fe24070480564b415752fa4f1b))


### Performance

* **storage:** transfer cold shard bodies without nested JSON encoding ([760b985](https://github.com/CourtHive/competition-factory-server/commit/760b985c65469f2f2654d526abb63715c194fa95))

## [4.20.0](https://github.com/CourtHive/competition-factory-server/compare/v4.19.1...v4.20.0) (2026-11-23)


### Features

* authorize official scoring catalogue reads through the CFS gate ([#1310](https://github.com/CourtHive/competition-factory-server/issues/1310)) ([d6f488f](https://github.com/CourtHive/competition-factory-server/commit/d6f488f361899fb1ec96a3ebba1e9790edc5ed7f))
* **support:** feedback from anyone signed in, scoped to provider or platform ([#1309](https://github.com/CourtHive/competition-factory-server/issues/1309)) ([948f950](https://github.com/CourtHive/competition-factory-server/commit/948f950bdd47b56dc406691bf5739f247fc06e15))
* **support:** notify the verified inbox owner for each new bug report ([#1311](https://github.com/CourtHive/competition-factory-server/issues/1311)) ([e6b269f](https://github.com/CourtHive/competition-factory-server/commit/e6b269f2f5b759449a4250dea0efff87de157c93))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.46.0 ([#1313](https://github.com/CourtHive/competition-factory-server/issues/1313)) ([f9361dc](https://github.com/CourtHive/competition-factory-server/commit/f9361dcbc8b4971820389cd07a2cfc47480dcdae))
* **throttle:** count signed-in requests per user and anonymous ones per client ([853f25d](https://github.com/CourtHive/competition-factory-server/commit/853f25d9c6632a274b0fd0a0fd93397143413418))


### Performance

* **query:** load fetched records for reads without a deep copy ([aaa0080](https://github.com/CourtHive/competition-factory-server/commit/aaa00805a9a8d48c74b6e83b64d390cffc5d6640))

## [4.19.1](https://github.com/CourtHive/competition-factory-server/compare/v4.19.0...v4.19.1) (2026-11-22)


### Bug Fixes

* **support:** name and log the reason for every refusal ([#1304](https://github.com/CourtHive/competition-factory-server/issues/1304)) ([8c96b67](https://github.com/CourtHive/competition-factory-server/commit/8c96b673d964e301f601844d8072223db79b4382))

## [4.19.0](https://github.com/CourtHive/competition-factory-server/compare/v4.18.0...v4.19.0) (2026-11-22)


### Features

* measure event loop and acquisition waits in load windows ([dde0355](https://github.com/CourtHive/competition-factory-server/commit/dde0355d6136d7a7f16ba7b76b1f0fd4716e07ec))
* measure event loop and acquisition waits in load windows ([1a9f06b](https://github.com/CourtHive/competition-factory-server/commit/1a9f06b871f63d673815d2687457d64de24f2a7c))
* serve guarded operator matches and durable score commands ([#1295](https://github.com/CourtHive/competition-factory-server/issues/1295)) ([16bb06a](https://github.com/CourtHive/competition-factory-server/commit/16bb06a1953043d5dca05684cade3d89e683507e))
* stamp modified draws in the server mutation engine ([#1296](https://github.com/CourtHive/competition-factory-server/issues/1296)) ([1c62012](https://github.com/CourtHive/competition-factory-server/commit/1c62012ae3e668f5549f1c1e154a9a29e985b30b))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.45.0 ([#1300](https://github.com/CourtHive/competition-factory-server/issues/1300)) ([4c13220](https://github.com/CourtHive/competition-factory-server/commit/4c132207b204565d92999e09a4adb83b63ccd627))
* preserve stored nulls in ShardShadow replay ([#1299](https://github.com/CourtHive/competition-factory-server/issues/1299)) ([155bb5e](https://github.com/CourtHive/competition-factory-server/commit/155bb5e5871741b6660257dfd12c22ea69ae45d1))


### Documentation

* **support:** record actual backup retention and link activation owner ([#1298](https://github.com/CourtHive/competition-factory-server/issues/1298)) ([c16ed8e](https://github.com/CourtHive/competition-factory-server/commit/c16ed8eb9915cf12171caddf8ebba81cf275070c))
* **support:** record the super-admin inbox owner ([#1294](https://github.com/CourtHive/competition-factory-server/issues/1294)) ([feeed5f](https://github.com/CourtHive/competition-factory-server/commit/feeed5f19844f72dc52f6e14712baaae78fbcb6b))

## [4.18.0](https://github.com/CourtHive/competition-factory-server/compare/v4.17.4...v4.18.0) (2026-11-21)


### Features

* **support:** accept provider-scoped bug reports and queue resolutions ([#1290](https://github.com/CourtHive/competition-factory-server/issues/1290)) ([347cd91](https://github.com/CourtHive/competition-factory-server/commit/347cd91938cf772fa210ad47d880dee7cb247ae9))
* **support:** checkpoint provider-scoped reports and resolution dispatch ([4284ba9](https://github.com/CourtHive/competition-factory-server/commit/4284ba92f9f6c16da7e2a264d24a6a3bc743e87b))

## [4.17.4](https://github.com/CourtHive/competition-factory-server/compare/v4.17.3...v4.17.4) (2026-11-21)


### Bug Fixes

* **projection:** repair a missed read-model enqueue with a snapshot request ([#1286](https://github.com/CourtHive/competition-factory-server/issues/1286)) ([a41048f](https://github.com/CourtHive/competition-factory-server/commit/a41048fb74964c8199818186d1334cf1e0d1b1b0))

## [4.17.3](https://github.com/CourtHive/competition-factory-server/compare/v4.17.2...v4.17.3) (2026-11-21)


### Bug Fixes

* **deps:** update tods-competition-factory to 7.44.0 ([#1280](https://github.com/CourtHive/competition-factory-server/issues/1280)) ([79b9c7d](https://github.com/CourtHive/competition-factory-server/commit/79b9c7d1db23982ac9931bfd8823e5637b2e6731))

## [4.17.2](https://github.com/CourtHive/competition-factory-server/compare/v4.17.1...v4.17.2) (2026-11-20)


### Bug Fixes

* **projection:** exclude exhausted requests before the batch limit ([#1273](https://github.com/CourtHive/competition-factory-server/issues/1273)) ([7eb23ee](https://github.com/CourtHive/competition-factory-server/commit/7eb23eefdd51f2e4ef84611223126b705ca1c7c5))

## [4.17.1](https://github.com/CourtHive/competition-factory-server/compare/v4.17.0...v4.17.1) (2026-11-20)


### Bug Fixes

* **sso:** bind handoff issuance to the provisioner's provider and the user's membership ([#1272](https://github.com/CourtHive/competition-factory-server/issues/1272)) ([305f15a](https://github.com/CourtHive/competition-factory-server/commit/305f15a3c127fc218787f64a84d0ba72915381d6))

## [4.17.0](https://github.com/CourtHive/competition-factory-server/compare/v4.16.0...v4.17.0) (2026-11-20)


### Features

* **factory:** a grace switch for the score-route authorization ([e307ed3](https://github.com/CourtHive/competition-factory-server/commit/e307ed3b674efb5dd4de1cd2c39380a507316447))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.41.0 ([#1259](https://github.com/CourtHive/competition-factory-server/issues/1259)) ([a994f72](https://github.com/CourtHive/competition-factory-server/commit/a994f7292bedd608ea9e6a816680fd0402c37c1f))
* **deps:** update tods-competition-factory to 7.43.0 ([#1266](https://github.com/CourtHive/competition-factory-server/issues/1266)) ([f785c5e](https://github.com/CourtHive/competition-factory-server/commit/f785c5ec25794bf08587eb383a76efcf4c1bff21))
* **factory:** apply /factory/matchups eventId and drawId, key its cache on every filter ([2daad0e](https://github.com/CourtHive/competition-factory-server/commit/2daad0efdb37739081fb2fe2a0a7fe8b78856161))
* **factory:** authorize /factory/score and /factory/matchups per tournament ([67a176e](https://github.com/CourtHive/competition-factory-server/commit/67a176ee58022a1b72aeaf4d56b8ea90320a645e))
* **factory:** make /factory/score submissions durable with commandId ([9d1faf0](https://github.com/CourtHive/competition-factory-server/commit/9d1faf092f494a313f0bd7b5f2f9c7447905280e))
* **factory:** the /factory/query route runs the per-tournament read gate ([1d10eab](https://github.com/CourtHive/competition-factory-server/commit/1d10eabac16a68fd7450c0835f67e55cfddcef91))


### Documentation

* **provisioner:** document commandId retries for /factory and /factory/score ([c144987](https://github.com/CourtHive/competition-factory-server/commit/c144987a4a7178f55a2f5233575c6d66f17ade68))
* **provisioner:** the 403 for a tournament outside X-Provider-Id's provider ([717ef9f](https://github.com/CourtHive/competition-factory-server/commit/717ef9f60fa6578f18634f8e9d1dde0d546c2123))

## [4.16.0](https://github.com/CourtHive/competition-factory-server/compare/v4.15.2...v4.16.0) (2026-11-17)


### Features

* **factory:** record wholesale saves in draw_integrity_findings and audit_log ([#1251](https://github.com/CourtHive/competition-factory-server/issues/1251)) ([3788535](https://github.com/CourtHive/competition-factory-server/commit/3788535b6511658c91f20e89ec1ab4099cd2e4c4))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.40.0 ([#1252](https://github.com/CourtHive/competition-factory-server/issues/1252)) ([bd94446](https://github.com/CourtHive/competition-factory-server/commit/bd944467de157302779b358ff583b2d74e152c2a))
* **factory:** a draw a wholesale save adds to an existing tournament is introduced, not baseline ([#1253](https://github.com/CourtHive/competition-factory-server/issues/1253)) ([1e02d3a](https://github.com/CourtHive/competition-factory-server/commit/1e02d3ad408ade7fea6037effa1059d2c16683e9))

## [4.15.2](https://github.com/CourtHive/competition-factory-server/compare/v4.15.1...v4.15.2) (2026-11-16)


### Bug Fixes

* **deps:** update tods-competition-factory to 7.39.0 ([#1245](https://github.com/CourtHive/competition-factory-server/issues/1245)) ([c9d5e06](https://github.com/CourtHive/competition-factory-server/commit/c9d5e061f5089eeca895528d06ad70e412467e3a))

## [4.15.1](https://github.com/CourtHive/competition-factory-server/compare/v4.15.0...v4.15.1) (2026-11-16)


### Bug Fixes

* **factory:** name the refused request in the engine-rejection log ([#1237](https://github.com/CourtHive/competition-factory-server/issues/1237)) ([d8c3a35](https://github.com/CourtHive/competition-factory-server/commit/d8c3a355e9a47419c61995827d60fff6a79a247d))
* **factory:** stamp provisioner ownership on /factory/save; branding reads the tournament provider ([#1239](https://github.com/CourtHive/competition-factory-server/issues/1239)) ([812d6ce](https://github.com/CourtHive/competition-factory-server/commit/812d6cebc4b95192dffccf2286ffff91ce95cb6c))

## [4.15.0](https://github.com/CourtHive/competition-factory-server/compare/v4.14.0...v4.15.0) (2026-11-13)


### Features

* only provider administrators may merge individual participants ([#1231](https://github.com/CourtHive/competition-factory-server/issues/1231)) ([db413f0](https://github.com/CourtHive/competition-factory-server/commit/db413f06f125d5ce3c567da274f5d8a9936fe6e0))


### Bug Fixes

* **deps:** update @courthive/provider-config to 1.2.0 ([#1230](https://github.com/CourtHive/competition-factory-server/issues/1230)) ([63e02f0](https://github.com/CourtHive/competition-factory-server/commit/63e02f0898c277521566d693e50cb773d2edd40d))
* **deps:** update tods-competition-factory to 7.38.0 ([#1233](https://github.com/CourtHive/competition-factory-server/issues/1233)) ([b7097f5](https://github.com/CourtHive/competition-factory-server/commit/b7097f56b7f53a0ab8c678ba08b492912a8bc6f3))
* keep merge recovery data out of the ack and run the merge specs ([#1227](https://github.com/CourtHive/competition-factory-server/issues/1227)) ([99ee141](https://github.com/CourtHive/competition-factory-server/commit/99ee141c7e4bf55c5550184e9dcf045e1268e9f7))
* refuse participant merge to API keys ([#1232](https://github.com/CourtHive/competition-factory-server/issues/1232)) ([87942cc](https://github.com/CourtHive/competition-factory-server/commit/87942cc77acc8e2face6ad63961c2f53f8e9955f))

## [4.14.0](https://github.com/CourtHive/competition-factory-server/compare/v4.13.1...v4.14.0) (2026-11-13)


### Features

* **presence:** keep satisfied check-in intentions out of the ack, broadcast and mirror ([#1224](https://github.com/CourtHive/competition-factory-server/issues/1224)) ([db709e0](https://github.com/CourtHive/competition-factory-server/commit/db709e08e8196a82e516184f9f1182321b495bab))
* support participant consolidation capabilities and projections ([#1221](https://github.com/CourtHive/competition-factory-server/issues/1221)) ([af2e57d](https://github.com/CourtHive/competition-factory-server/commit/af2e57d91ebd1e3a0d3b802326fc97413a8405ac))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.37.0 ([#1222](https://github.com/CourtHive/competition-factory-server/issues/1222)) ([e24b44b](https://github.com/CourtHive/competition-factory-server/commit/e24b44b87961087f9220d0754f611cae0d88fd51))
* **presence:** server-stamp occurredAt and attestationId on presence writes ([#1218](https://github.com/CourtHive/competition-factory-server/issues/1218)) ([7227e02](https://github.com/CourtHive/competition-factory-server/commit/7227e02494fce5315c395c9963ba58e9636b9246))

## [4.13.1](https://github.com/CourtHive/competition-factory-server/compare/v4.13.0...v4.13.1) (2026-11-12)


### Bug Fixes

* **deps:** update @courthive/i18n to 0.13.2 ([#1211](https://github.com/CourtHive/competition-factory-server/issues/1211)) ([8d6f104](https://github.com/CourtHive/competition-factory-server/commit/8d6f104ece4ae06f0745d78aecca1c98757078ec))

## [4.13.0](https://github.com/CourtHive/competition-factory-server/compare/v4.12.0...v4.13.0) (2026-11-11)


### Features

* persist scoped provider team display defaults ([#1202](https://github.com/CourtHive/competition-factory-server/issues/1202)) ([61aebe9](https://github.com/CourtHive/competition-factory-server/commit/61aebe95e0e9e6941e55bf2bb67f060c49eab4d2))


### Bug Fixes

* **assignments:** authorize against the tournament's own provider; check the list ([a580f52](https://github.com/CourtHive/competition-factory-server/commit/a580f526edfb713b1eaa16e53f26d6e3c0872581))
* **deps:** update tods-competition-factory to 7.36.0 ([#1204](https://github.com/CourtHive/competition-factory-server/issues/1204)) ([852e522](https://github.com/CourtHive/competition-factory-server/commit/852e522c63328c35359ac3eab0a9c566b7ed8cc9))
* **deps:** update tods-competition-factory to 7.36.1 ([#1206](https://github.com/CourtHive/competition-factory-server/issues/1206)) ([9671bf0](https://github.com/CourtHive/competition-factory-server/commit/9671bf0ab4d2bdcf28825abc7bfe62bd655bfa71))
* **sanctioning:** activate an approved record from the console, and tell ams it is active ([#1205](https://github.com/CourtHive/competition-factory-server/issues/1205)) ([b249a12](https://github.com/CourtHive/competition-factory-server/commit/b249a126d2508b67b3545cc44ff8681355dd80f9))


### Documentation

* add the MIT license file and bring the README up to date ([#1203](https://github.com/CourtHive/competition-factory-server/issues/1203)) ([d294301](https://github.com/CourtHive/competition-factory-server/commit/d29430116b1f9237f80f568a514da00fc63a3483))

## [4.12.0](https://github.com/CourtHive/competition-factory-server/compare/v4.11.0...v4.12.0) (2026-11-08)


### Features

* **admin:** super-admin move of a tournament between providers ([e5944f9](https://github.com/CourtHive/competition-factory-server/commit/e5944f9668c5f2c7957c6d431620e3e002fb6833))
* **admin:** super-admin move of a tournament between providers ([63fe7c4](https://github.com/CourtHive/competition-factory-server/commit/63fe7c45933caea35528c7e536562cc775cc6a1f))


### Bug Fixes

* **admin:** declare SUPER_ADMIN on the provider-move handler as well as the class ([051e7b0](https://github.com/CourtHive/competition-factory-server/commit/051e7b0986ccec99de45b9669378866f86acf7ae))
* **auth:** read class-level role metadata in the roles guard; guard three admin controllers ([7592289](https://github.com/CourtHive/competition-factory-server/commit/75922890c3f07ad8936bde2a8c8057f8e2fe1c18))
* **auth:** read class-level role metadata in the roles guard; guard three admin controllers ([4d4ad6b](https://github.com/CourtHive/competition-factory-server/commit/4d4ad6bcb6fbf70fdd17484d785e538578874004))
* **deps:** update tods-competition-factory to 7.33.0 ([6e2590f](https://github.com/CourtHive/competition-factory-server/commit/6e2590f0ee1f3852e7b76c17854ff4d54b751ab2))
* **deps:** update tods-competition-factory to 7.33.0 ([adcc097](https://github.com/CourtHive/competition-factory-server/commit/adcc09738af88cfca46a601f41945413db1ac407))

## [4.11.0](https://github.com/CourtHive/competition-factory-server/compare/v4.10.0...v4.11.0) (2026-11-07)


### Features

* **storage:** resolve a matchUpId-only score entry's draw from match_up_index before the fetch ([fe500bf](https://github.com/CourtHive/competition-factory-server/commit/fe500bf418478099498abbc4696dd530a6b7f027))

## [4.10.0](https://github.com/CourtHive/competition-factory-server/compare/v4.9.1...v4.10.0) (2026-11-06)


### Features

* **factory:** record modifying notice topics for the factory's stampScope ([6edd33f](https://github.com/CourtHive/competition-factory-server/commit/6edd33f8d6da73f4502e12556a72bd32f3359393))
* **factory:** sampled shard shadow check, report only and off by default ([001262d](https://github.com/CourtHive/competition-factory-server/commit/001262df5a35c2600662fc8af7c1da7e7ad59876))
* **storage:** an optional storage-layout seam, document by default ([ddc7e30](https://github.com/CourtHive/competition-factory-server/commit/ddc7e305359414429c94b951771af6d9a886aaa4))
* **storage:** optional shard dual-write and match-up index (off until enabled) ([0a55a7b](https://github.com/CourtHive/competition-factory-server/commit/0a55a7b86650e8b52290bcd24c5323eafe9164ee))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.32.0, shadow specs on the real footprint tools ([a5d5616](https://github.com/CourtHive/competition-factory-server/commit/a5d5616c04a625346b7b3f669da9040caf1837dc))
* **storage:** take the tournament lock for upstream pulls and lazy activation ([e1365b8](https://github.com/CourtHive/competition-factory-server/commit/e1365b83712b7dbe956be3f233748c9bafd227ca))

## [4.9.1](https://github.com/CourtHive/competition-factory-server/compare/v4.9.0...v4.9.1) (2026-11-06)


### Bug Fixes

* **storage:** set lz4 as an operator step, not at boot ([6f780f5](https://github.com/CourtHive/competition-factory-server/commit/6f780f59a582dc41ba9c1fea5e40c05ac67b8fd8))


### Performance

* **auth:** authorise a mutation from a projection, not a second whole-record fetch ([af7c2a0](https://github.com/CourtHive/competition-factory-server/commit/af7c2a08d3e5126e3d69f15bc52cd3ba4b5c1f12))
* **storage:** compress tournaments.data with lz4 ([53dc314](https://github.com/CourtHive/competition-factory-server/commit/53dc31465caf8ef5b46a6344f22a856b333c76f6))
* **storage:** write the participation index and calendar row only when they change ([dfdf47b](https://github.com/CourtHive/competition-factory-server/commit/dfdf47bae13114e7b31fc18b190bbd48765dd0e1))

## [4.9.0](https://github.com/CourtHive/competition-factory-server/compare/v4.8.1...v4.9.0) (2026-11-06)


### Features

* **validation:** validateL3 reads every stored matchUpFormat via getMatchUpFormatReport ([#1169](https://github.com/CourtHive/competition-factory-server/issues/1169)) ([7cf92c8](https://github.com/CourtHive/competition-factory-server/commit/7cf92c8b4b853f33bda1c4c67840cd3cbf62ab7b))


### Bug Fixes

* answer engine refusals with 400, not 500 ([#1167](https://github.com/CourtHive/competition-factory-server/issues/1167)) ([7b001fd](https://github.com/CourtHive/competition-factory-server/commit/7b001fd43ff7a505ba37a426b63c3ac1c64eb2a1))
* **deps:** update tods-competition-factory to 7.28.0 ([#1166](https://github.com/CourtHive/competition-factory-server/issues/1166)) ([c1023d8](https://github.com/CourtHive/competition-factory-server/commit/c1023d810b54d8d051fd2a815eea32243dcf448f))
* **deps:** update tods-competition-factory to 7.29.0 ([011dab2](https://github.com/CourtHive/competition-factory-server/commit/011dab2b6e9581d397d5211fa02bfe39633f340f))
* **deps:** update tods-competition-factory to 7.30.0 ([#1172](https://github.com/CourtHive/competition-factory-server/issues/1172)) ([ef88bf1](https://github.com/CourtHive/competition-factory-server/commit/ef88bf179b554fa435d0dfc664b770456d7a1485))


### Documentation

* **projectors:** name SCORE_RELAY_API_KEY as the score-relay bearer ([#1162](https://github.com/CourtHive/competition-factory-server/issues/1162)) ([df583dd](https://github.com/CourtHive/competition-factory-server/commit/df583ddccedf11bf68aeca3846f9ec9763a57dcf))

## [4.8.1](https://github.com/CourtHive/competition-factory-server/compare/v4.8.0...v4.8.1) (2026-11-02)


### Bug Fixes

* **deps:** update tods-competition-factory to 7.27.0 ([#1152](https://github.com/CourtHive/competition-factory-server/issues/1152)) ([c971f95](https://github.com/CourtHive/competition-factory-server/commit/c971f9599d1f97474e33abdd15a085782dd19ab5))
* **factory:** refuse test-data methods in executionQueue before the first write ([#1150](https://github.com/CourtHive/competition-factory-server/issues/1150)) ([d1412d9](https://github.com/CourtHive/competition-factory-server/commit/d1412d9f9509709b5819b5a974cca3d010938b22))

## [4.8.0](https://github.com/CourtHive/competition-factory-server/compare/v4.7.4...v4.8.0) (2026-10-31)


### Features

* **privacy:** backfill pins on tournaments with no attached privacy policy ([f8a16bd](https://github.com/CourtHive/competition-factory-server/commit/f8a16bd8c43068cd708dae404a277ee87b0efdcf))
* **projection:** public participant documents built off the tournament lock ([1ba9b04](https://github.com/CourtHive/competition-factory-server/commit/1ba9b045944197d719def1e790a4bd35f1064b6d))
* **projection:** public participant documents built off the tournament lock ([4da185b](https://github.com/CourtHive/competition-factory-server/commit/4da185b79aa0487df41d90c54dfac13fb18e9793))


### Bug Fixes

* **assistant-context:** read the fields getTournamentInfo returns; factory 7.25.0 ([#1141](https://github.com/CourtHive/competition-factory-server/issues/1141)) ([b60c9a6](https://github.com/CourtHive/competition-factory-server/commit/b60c9a641a2559786350338394f57b69f7de1262))
* **deps:** update tods-competition-factory to 7.26.0 ([#1146](https://github.com/CourtHive/competition-factory-server/issues/1146)) ([71052e3](https://github.com/CourtHive/competition-factory-server/commit/71052e34ebeb04d464e71d2b830b3e2327e5509c))


### Documentation

* **privacy:** keep the fail-closed contract on resolvePublicParticipantPolicy ([0625edc](https://github.com/CourtHive/competition-factory-server/commit/0625edc0d08c778f966eee239bfab83b6d8b80e5))

## [4.7.4](https://github.com/CourtHive/competition-factory-server/compare/v4.7.3...v4.7.4) (2026-10-30)


### Bug Fixes

* **projection:** a disabled producer no longer holds the singleton lock ([#1136](https://github.com/CourtHive/competition-factory-server/issues/1136)) ([55d2563](https://github.com/CourtHive/competition-factory-server/commit/55d2563995be4f939745dbdc29023f6a8322f9cd))
* **registrations:** attach sanctioned policies through the policy governor ([#1137](https://github.com/CourtHive/competition-factory-server/issues/1137)) ([f13089a](https://github.com/CourtHive/competition-factory-server/commit/f13089a2fe81ea0e8f2a880f7b53a51e9d81168a))

## [4.7.3](https://github.com/CourtHive/competition-factory-server/compare/v4.7.2...v4.7.3) (2026-10-29)


### Bug Fixes

* **deps:** update tods-competition-factory to 7.24.0 ([#1132](https://github.com/CourtHive/competition-factory-server/issues/1132)) ([960834c](https://github.com/CourtHive/competition-factory-server/commit/960834c6c46caf29fa298ebda9f70b5a58ed1048))
* **state:** record the tournaments a call modified, so only those take the factory stamp ([#1131](https://github.com/CourtHive/competition-factory-server/issues/1131)) ([c85f000](https://github.com/CourtHive/competition-factory-server/commit/c85f000b2305fd9630599b350697c736816de64f))

## [4.7.2](https://github.com/CourtHive/competition-factory-server/compare/v4.7.1...v4.7.2) (2026-10-27)


### Bug Fixes

* **deps:** update @courthive/i18n to 0.13.0 ([#1125](https://github.com/CourtHive/competition-factory-server/issues/1125)) ([1581f2b](https://github.com/CourtHive/competition-factory-server/commit/1581f2b5c792152e1f8c7a61a88c2b565fafec8c))

## [4.7.1](https://github.com/CourtHive/competition-factory-server/compare/v4.7.0...v4.7.1) (2026-10-26)


### Bug Fixes

* **deps:** update @courthive/i18n to 0.11.0 ([#1117](https://github.com/CourtHive/competition-factory-server/issues/1117)) ([a00ee1b](https://github.com/CourtHive/competition-factory-server/commit/a00ee1bb234b1c428cebee9e9d8d6682a3890078))
* **deps:** update tods-competition-factory to 7.22.0 ([#1115](https://github.com/CourtHive/competition-factory-server/issues/1115)) ([10b1767](https://github.com/CourtHive/competition-factory-server/commit/10b17673c3c2ba01532fb72cc200f23cac05f129))
* **deps:** update tods-competition-factory to 7.23.0 ([#1122](https://github.com/CourtHive/competition-factory-server/issues/1122)) ([ba4f50e](https://github.com/CourtHive/competition-factory-server/commit/ba4f50e3eafdeb10d87684a7d66d6ec8767c2e6c))

## [4.7.0](https://github.com/CourtHive/competition-factory-server/compare/v4.6.1...v4.7.0) (2026-10-24)


### Features

* **config:** a listen-host setting, an idempotent admin ensure, and three config fixes ([#1104](https://github.com/CourtHive/competition-factory-server/issues/1104)) ([3cde9f5](https://github.com/CourtHive/competition-factory-server/commit/3cde9f530b77eef729db415fa29e8a76fa494229))
* **engines:** per-request captured stamps ledger for the factory's one updatedAt per call ([#1102](https://github.com/CourtHive/competition-factory-server/issues/1102)) ([8872bbc](https://github.com/CourtHive/competition-factory-server/commit/8872bbc78e64b75d7ba5113f751412f9b3753f12))


### Bug Fixes

* **auth:** offer the dev super-admin only against a loopback database ([#1107](https://github.com/CourtHive/competition-factory-server/issues/1107)) ([cd485bc](https://github.com/CourtHive/competition-factory-server/commit/cd485bc3c7ba30b8316a1f6be056d95403ff86dd))
* **deps:** update tods-competition-factory to 7.21.0 ([#1103](https://github.com/CourtHive/competition-factory-server/issues/1103)) ([3e19353](https://github.com/CourtHive/competition-factory-server/commit/3e193532b78f7050c8deece8e8c86fe63b9571b5))
* **score:** broadcast the score as executed, so a matchUpId-only result reaches TMX ([#1108](https://github.com/CourtHive/competition-factory-server/issues/1108)) ([1d4a2a9](https://github.com/CourtHive/competition-factory-server/commit/1d4a2a9b1c1fcc44d7129cd4ca450b1193e67893))
* **sync:** say at boot when the mutation mirror cannot authenticate upstream ([#1105](https://github.com/CourtHive/competition-factory-server/issues/1105)) ([02bdf81](https://github.com/CourtHive/competition-factory-server/commit/02bdf81b62f52b1a99f2166670725021dd78e54e))


### Documentation

* **deploy:** node 24, migrations at boot, and say what the relay settings do not do ([#1106](https://github.com/CourtHive/competition-factory-server/issues/1106)) ([cb7a863](https://github.com/CourtHive/competition-factory-server/commit/cb7a8634bbe7b8318774e4b8d8652947862c3865))

## [4.6.1](https://github.com/CourtHive/competition-factory-server/compare/v4.6.0...v4.6.1) (2026-10-23)


### Bug Fixes

* **deps:** update @courthive/provider-config to 0.19.0 ([#1096](https://github.com/CourtHive/competition-factory-server/issues/1096)) ([7636ad8](https://github.com/CourtHive/competition-factory-server/commit/7636ad8ac84b9bae2453a3380240b0466b645ecd))

## [4.6.0](https://github.com/CourtHive/competition-factory-server/compare/v4.5.1...v4.6.0) (2026-10-23)


### Features

* **api:** take whole tournament records up to 64mb on the two import routes ([#1080](https://github.com/CourtHive/competition-factory-server/issues/1080)) ([2550870](https://github.com/CourtHive/competition-factory-server/commit/2550870b082c0081b137b35a02d0df225e5e75b3))
* **factory:** persist executionqueue draw-integrity findings (migration 056) ([#1091](https://github.com/CourtHive/competition-factory-server/issues/1091)) ([ed568e5](https://github.com/CourtHive/competition-factory-server/commit/ed568e5f8ab81df01e29b28fee8dba9caeb99c68))
* **factory:** report draw integrity on executionqueue mutations, deferred off the request path ([#1090](https://github.com/CourtHive/competition-factory-server/issues/1090)) ([89bc18f](https://github.com/CourtHive/competition-factory-server/commit/89bc18fd5a9708bed04b7ddca261d85e3c7b035b))
* **factory:** scan draw integrity on wholesale save, report mode by default ([#1077](https://github.com/CourtHive/competition-factory-server/issues/1077)) ([0c40527](https://github.com/CourtHive/competition-factory-server/commit/0c40527f46414fd06cd92aeac228d566012cdb7a))
* **storage:** migration 052 drops users.provider_id ([#1017](https://github.com/CourtHive/competition-factory-server/issues/1017)) ([ca34483](https://github.com/CourtHive/competition-factory-server/commit/ca34483f0711cec9745a5dcdb5498c26471ffb0f))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.19.0 ([6c17d4b](https://github.com/CourtHive/competition-factory-server/commit/6c17d4be88234774c93c86b866ec826910c8d4ee))
* **deps:** update tods-competition-factory to 7.20.0 ([#1093](https://github.com/CourtHive/competition-factory-server/issues/1093)) ([282e01f](https://github.com/CourtHive/competition-factory-server/commit/282e01f3bb9a1f6930e1eb4e42d97e67b6ca005e))
* **factory:** /factory/generate waits for the provisioner ownership row before answering ([#1083](https://github.com/CourtHive/competition-factory-server/issues/1083)) ([e033902](https://github.com/CourtHive/competition-factory-server/commit/e033902efcc8e5cf8a980d05fc68fd9967e674f4))
* **public:** public routes carry each individual's team, limited to id and names ([#1082](https://github.com/CourtHive/competition-factory-server/issues/1082)) ([52fb62e](https://github.com/CourtHive/competition-factory-server/commit/52fb62ef78c0defe8b48171d11a9bb2dda713205))

## [4.5.1](https://github.com/CourtHive/competition-factory-server/compare/v4.5.0...v4.5.1) (2026-10-21)


### Bug Fixes

* **factory:** a refused generate profile is a 400 that keeps the factory's reason ([#1074](https://github.com/CourtHive/competition-factory-server/issues/1074)) ([74b2e27](https://github.com/CourtHive/competition-factory-server/commit/74b2e2761e0d603ac40ea31b48f32c066555ae4b))

## [4.5.0](https://github.com/CourtHive/competition-factory-server/compare/v4.4.0...v4.5.0) (2026-10-21)


### Features

* **rankings-webhook:** send X-Service-Token on rankings writes ([#1069](https://github.com/CourtHive/competition-factory-server/issues/1069)) ([8bc62af](https://github.com/CourtHive/competition-factory-server/commit/8bc62afb49a860a630f9fb4fe0d4de7f4430f352))


### Bug Fixes

* **cache:** a Redis outage reads as a cache miss within a bound, not a hung request ([#1070](https://github.com/CourtHive/competition-factory-server/issues/1070)) ([caf62f7](https://github.com/CourtHive/competition-factory-server/commit/caf62f716f5dc5c0f382a645b7babd03c593eb92))
* **deps:** update @keyv/redis and keyv to v6, and keep a Redis drop from killing the server ([#1067](https://github.com/CourtHive/competition-factory-server/issues/1067)) ([bdf651a](https://github.com/CourtHive/competition-factory-server/commit/bdf651a1f7c8d32ddc314f22d083f54b1a6e714d))
* **deps:** update tods-competition-factory to 7.17.0, with a schema round-trip spec ([#1064](https://github.com/CourtHive/competition-factory-server/issues/1064)) ([e7a6837](https://github.com/CourtHive/competition-factory-server/commit/e7a683776521d50c1af818eb40df544eb75ebabc))
* **deps:** update tods-competition-factory to 7.18.0 ([#1073](https://github.com/CourtHive/competition-factory-server/issues/1073)) ([f22a0ba](https://github.com/CourtHive/competition-factory-server/commit/f22a0ba024a588462eca7cc2ebd7a406b845f65b))

## [4.4.0](https://github.com/CourtHive/competition-factory-server/compare/v4.3.0...v4.4.0) (2026-10-19)


### Features

* **engines:** per-request call random source hooks, so a seeded call mints the same ids ([#1061](https://github.com/CourtHive/competition-factory-server/issues/1061)) ([152c530](https://github.com/CourtHive/competition-factory-server/commit/152c53087e8087e014c268cb7acebd1932e75cf8))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.16.0 ([d4e1be1](https://github.com/CourtHive/competition-factory-server/commit/d4e1be10dfc1ab9609c43395c735132d9521f96a))
* **engines:** a thrown factory method is a refusal, not an empty result ([#1058](https://github.com/CourtHive/competition-factory-server/issues/1058)) ([dbf687c](https://github.com/CourtHive/competition-factory-server/commit/dbf687c17d84c214dfca917c92f91cefbd0444bb))
* **providers:** a record posted with a provider key is migrated before it is saved ([#1062](https://github.com/CourtHive/competition-factory-server/issues/1062)) ([5bb83bb](https://github.com/CourtHive/competition-factory-server/commit/5bb83bb8632c8c40b64cca38ea777e57173e04e4))


### Documentation

* **providers:** the provider-key migration comment no longer names an integrator's route ([#1063](https://github.com/CourtHive/competition-factory-server/issues/1063)) ([6f0662c](https://github.com/CourtHive/competition-factory-server/commit/6f0662ca17c98c929f46e136362545f5ca7aa359))

## [4.3.0](https://github.com/CourtHive/competition-factory-server/compare/v4.2.0...v4.3.0) (2026-10-17)


### Features

* **telemetry:** a /csp-report endpoint for the TMX web CSP ([#1057](https://github.com/CourtHive/competition-factory-server/issues/1057)) ([52b0dfc](https://github.com/CourtHive/competition-factory-server/commit/52b0dfcc020f542f859dfecb4dea65ba43ff7391))


### Bug Fixes

* **factory:** drawdata forwards hydrateParticipants to the factory ([#1054](https://github.com/CourtHive/competition-factory-server/issues/1054)) ([fdb02ac](https://github.com/CourtHive/competition-factory-server/commit/fdb02acc78601f766fe85e28b1a9c4ac7b3dc0cd))
* **storage:** archive a key-authenticated delete with a null user id ([#1056](https://github.com/CourtHive/competition-factory-server/issues/1056)) ([52121e3](https://github.com/CourtHive/competition-factory-server/commit/52121e3e8c7b629b54157b07660f6a3077fb964a))

## [4.2.0](https://github.com/CourtHive/competition-factory-server/compare/v4.1.0...v4.2.0) (2026-10-16)


### Features

* **projection:** build wholesale-save snapshots off the request path (P2, P3, P4 + producer) ([#1049](https://github.com/CourtHive/competition-factory-server/issues/1049)) ([deb98b6](https://github.com/CourtHive/competition-factory-server/commit/deb98b64a7050a0d1c0e9974a4571c05577e4a91))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.14.0 ([3c2e537](https://github.com/CourtHive/competition-factory-server/commit/3c2e537bb7c523c215d29e20e9fa32d225fc242e))
* **deps:** update tods-competition-factory to 7.14.1 ([8ef6b8c](https://github.com/CourtHive/competition-factory-server/commit/8ef6b8cfadc3ceabcec94ac8c587565e56dc19aa))
* **deps:** update tods-competition-factory to 7.15.0 ([9adfdad](https://github.com/CourtHive/competition-factory-server/commit/9adfdad358540d7d62cdb6bcb21ca00d8e660e19))
* durable command receipts, committed atomically with tournament writes (T9) ([#1050](https://github.com/CourtHive/competition-factory-server/issues/1050)) ([bf982ff](https://github.com/CourtHive/competition-factory-server/commit/bf982ff8fe08a947c528875e661c67a825516ccb))
* **factory:** let a provider DIRECTOR create a tournament through /factory/save ([#1045](https://github.com/CourtHive/competition-factory-server/issues/1045)) ([7b3107f](https://github.com/CourtHive/competition-factory-server/commit/7b3107fe3158ab158c64c450a7049680feeffdcf))
* **factory:** remove the async save-validation path and drop pending_saves ([#1048](https://github.com/CourtHive/competition-factory-server/issues/1048)) ([ee48b93](https://github.com/CourtHive/competition-factory-server/commit/ee48b939da10a2cb41109edc914f279f6d94dd26))
* **factory:** validate every saved record, whatever its size ([#1046](https://github.com/CourtHive/competition-factory-server/issues/1046)) ([59cbf80](https://github.com/CourtHive/competition-factory-server/commit/59cbf805d784857b29fe06bbb76a5b127481a161))
* **logging:** write Logger.log messages — the log level was left out of the list ([#1038](https://github.com/CourtHive/competition-factory-server/issues/1038)) ([26df758](https://github.com/CourtHive/competition-factory-server/commit/26df758d47151eb197b1505388afd4755995dc49))
* **projection:** a durable command's deltas commit with its record (transactional outbox, C2) ([#1051](https://github.com/CourtHive/competition-factory-server/issues/1051)) ([e390184](https://github.com/CourtHive/competition-factory-server/commit/e390184c7a969268023d9bea787d397899892439))
* **save:** a wholesale save can be durable and conditional (C3) ([#1052](https://github.com/CourtHive/competition-factory-server/issues/1052)) ([97af226](https://github.com/CourtHive/competition-factory-server/commit/97af22615823060d74f139e003a6698df3cc8207))


### Performance

* **factory:** stop copying the whole record on every mutation ([#1037](https://github.com/CourtHive/competition-factory-server/issues/1037)) ([361fbc5](https://github.com/CourtHive/competition-factory-server/commit/361fbc52b222bf4fb2b028a9107076b56984a802))
* **projection:** a snapshot loads and hydrates its record once, not once per draw ([#1047](https://github.com/CourtHive/competition-factory-server/issues/1047)) ([a522f02](https://github.com/CourtHive/competition-factory-server/commit/a522f0206b1be9b6640ef5848163ab7c6d418524))


### Documentation

* name vitest, not jest, as the test runner in CLAUDE.md ([#1039](https://github.com/CourtHive/competition-factory-server/issues/1039)) ([f44a040](https://github.com/CourtHive/competition-factory-server/commit/f44a0406b6504d05966439d7083ccad1f6574e8c))

## [4.1.0](https://github.com/CourtHive/competition-factory-server/compare/v4.0.0...v4.1.0) (2026-10-13)


### Features

* **factory:** competition clock hooks and a paused demo pin ([#1032](https://github.com/CourtHive/competition-factory-server/issues/1032)) ([9d9d986](https://github.com/CourtHive/competition-factory-server/commit/9d9d9866ee888495742649077121b205c2fc39e3))
* **factory:** stamp rotating-partner settlement audits at the identity boundary ([#1029](https://github.com/CourtHive/competition-factory-server/issues/1029)) ([649e805](https://github.com/CourtHive/competition-factory-server/commit/649e8050cadfc3f2460240efbb2bdd4afabe7738))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.10.0 ([f5ea5b4](https://github.com/CourtHive/competition-factory-server/commit/f5ea5b4ac678f681d078f12391a8144c8b1994a2))
* **deps:** update tods-competition-factory to 7.11.0 ([757de0c](https://github.com/CourtHive/competition-factory-server/commit/757de0cf7c9c86a86e98da0c3c9488c49ca5eec0))
* **deps:** update tods-competition-factory to 7.12.0 ([da5ffd5](https://github.com/CourtHive/competition-factory-server/commit/da5ffd59caf6ae48146fcf74eb10b6ae45494011))
* **deps:** update tods-competition-factory to 7.13.0 ([50c8242](https://github.com/CourtHive/competition-factory-server/commit/50c82428c4fe2433012c0df210048da8d3476d71))
* **deps:** update tods-competition-factory to 7.9.0 ([8762fe2](https://github.com/CourtHive/competition-factory-server/commit/8762fe25097f5c919c568385c4fa8f0d23128ebb))
* **factory:** give the async state provider the clock-capture hooks ([#1031](https://github.com/CourtHive/competition-factory-server/issues/1031)) ([dd6f26a](https://github.com/CourtHive/competition-factory-server/commit/dd6f26a1412856ac505191711cb018ed3093dda1))


### Documentation

* add AGENTS.md as a pointer to CLAUDE.md for agents that read it ([bf0053d](https://github.com/CourtHive/competition-factory-server/commit/bf0053db5cffef94b7dd799f093fb713a4f389ce))

## [4.0.0](https://github.com/CourtHive/competition-factory-server/compare/v3.2.0...v4.0.0) (2026-10-09)


### ⚠ BREAKING CHANGES

* **messaging:** the /tmx socket no longer accepts executionQueue and emits no ack. A TMX build older than 8.32.0, or one built with VITE_COMMANDS_OVER_HTTP=false, can no longer mutate. Deploy TMX#1576 first.

### Features

* **messaging:** retire the socket executionQueue; POST /factory is the one mutation path ([#1027](https://github.com/CourtHive/competition-factory-server/issues/1027)) ([89a74e5](https://github.com/CourtHive/competition-factory-server/commit/89a74e5da56319e5d7bc46af885c2b260ea56d1c))


### Bug Fixes

* **factory:** publishing evicts the draw and structure cache tiers ([#1025](https://github.com/CourtHive/competition-factory-server/issues/1025)) ([f7050b6](https://github.com/CourtHive/competition-factory-server/commit/f7050b6615a3d24f283d0e82b9206a7e3b84347b))

## [3.2.0](https://github.com/CourtHive/competition-factory-server/compare/v3.1.0...v3.2.0) (2026-10-08)


### Features

* **auth:** a user with several providers chooses one at login, and the session acts for it ([#1012](https://github.com/CourtHive/competition-factory-server/issues/1012)) ([95d157a](https://github.com/CourtHive/competition-factory-server/commit/95d157a71a23f1d6b0c1a99a235ef9c0ac4833d6))
* **factory:** a session touches only its provider's tournaments, and none without a provider ([#1013](https://github.com/CourtHive/competition-factory-server/issues/1013)) ([ce4b07f](https://github.com/CourtHive/competition-factory-server/commit/ce4b07f06afe40a3301ac10df1a7070a4142e552))
* **messaging:** POST /tmx/chat; one chat send for both transports ([#1023](https://github.com/CourtHive/competition-factory-server/issues/1023)) ([30ff527](https://github.com/CourtHive/competition-factory-server/commit/30ff5279097815d367e52aee549c5496dd178397))


### Bug Fixes

* **auth:** provider roles come from user_providers rows only; retire the legacy shim ([#1015](https://github.com/CourtHive/competition-factory-server/issues/1015)) ([45fd79e](https://github.com/CourtHive/competition-factory-server/commit/45fd79e7541db94601257d4ac007dd4df3cec2cd))
* **auth:** stop reading and writing users.provider_id; providers are association rows ([#1016](https://github.com/CourtHive/competition-factory-server/issues/1016)) ([1690600](https://github.com/CourtHive/competition-factory-server/commit/1690600a571e372578ca0f8d7fa981a897ec7974))
* **deps:** update tods-competition-factory to 7.2.0 ([8283226](https://github.com/CourtHive/competition-factory-server/commit/8283226acbe30ca8e50e9dcc7f5f0e7331f9c976))
* **deps:** update tods-competition-factory to 7.3.1 ([b6e0462](https://github.com/CourtHive/competition-factory-server/commit/b6e046289670757b74f80b2668d5226bf4f4cda9))
* **deps:** update tods-competition-factory to 7.4.0 ([d16b9a4](https://github.com/CourtHive/competition-factory-server/commit/d16b9a49d0aceb7dd269a45f19e08e1f686cdfe7))
* **deps:** update tods-competition-factory to 7.6.0 ([3c10348](https://github.com/CourtHive/competition-factory-server/commit/3c10348cbcb955b6b5a362695a11c70c1f26692e))
* **deps:** update tods-competition-factory to 7.7.0 ([ebd174e](https://github.com/CourtHive/competition-factory-server/commit/ebd174ed0c19d96786143af0eeed87c6a6f040a1))
* **deps:** update tods-competition-factory to 7.8.0 ([#1020](https://github.com/CourtHive/competition-factory-server/issues/1020)) ([4ac16bd](https://github.com/CourtHive/competition-factory-server/commit/4ac16bd25c583ed06555a0d949e9ef1d28156177))
* **factory:** POST /factory stamps identity like the socket path ([#1022](https://github.com/CourtHive/competition-factory-server/issues/1022)) ([7236958](https://github.com/CourtHive/competition-factory-server/commit/72369581f420b99492bf49ec098a3f99c646c314))
* **factory:** report when a tournament's row was written, as serverUpdatedAt (P49) ([#1024](https://github.com/CourtHive/competition-factory-server/issues/1024)) ([82b8a08](https://github.com/CourtHive/competition-factory-server/commit/82b8a08dad22ffee75bb576a542537c26268197a))
* **factory:** what a session stamps and attributes is its provider, never the legacy home column ([#1014](https://github.com/CourtHive/competition-factory-server/issues/1014)) ([6720f2d](https://github.com/CourtHive/competition-factory-server/commit/6720f2d8501cc926031b3d24437ef381a253001f))
* **messaging:** put socket.io behind a realtime port; hiveid joins its person room on connect ([#1019](https://github.com/CourtHive/competition-factory-server/issues/1019)) ([8c8e0c7](https://github.com/CourtHive/competition-factory-server/commit/8c8e0c7d7fc39b7475d5cfa04fe4dc04a9b68ce6))


### Documentation

* **caching:** drop the vendor platform name from ResponseCaching ([#997](https://github.com/CourtHive/competition-factory-server/issues/997)) ([af8bd5f](https://github.com/CourtHive/competition-factory-server/commit/af8bd5f9aa2a02cf59d91dc380352841979cd4e4))

## [3.1.0](https://github.com/CourtHive/competition-factory-server/compare/v3.0.0...v3.1.0) (2026-09-24)


### Features

* **factory:** the public info route withholds an embargoed tournament ([#994](https://github.com/CourtHive/competition-factory-server/issues/994)) ([d566185](https://github.com/CourtHive/competition-factory-server/commit/d5661859b4f3166376ea06020668cf802f4a45a5))
* **messaging:** the server decides who the operator was ([#992](https://github.com/CourtHive/competition-factory-server/issues/992)) ([7c2369c](https://github.com/CourtHive/competition-factory-server/commit/7c2369c1d61c705b22a96677db3647a51cfca16a))
* **providers:** carry provider policy lifecycle through to AMS ([#991](https://github.com/CourtHive/competition-factory-server/issues/991)) ([df69593](https://github.com/CourtHive/competition-factory-server/commit/df69593e7dafb5f34f9029f36b482001b4fb183d))


### Bug Fixes

* **deps:** update tods-competition-factory to 7.1.1 ([eec572b](https://github.com/CourtHive/competition-factory-server/commit/eec572beda4e18cb5f9c16c6afe5e5299451b656))

## [3.0.0](https://github.com/CourtHive/competition-factory-server/compare/v2.31.0...v3.0.0) (2026-09-23)


### ⚠ BREAKING CHANGES

* **policies:** CFS no longer serves /policies or /policies/catalog. TMX reads the catalog from AMS. The `policies` table is dropped by migration 049.

### Bug Fixes

* **migrations:** make 049 assert its own premise instead of trusting a census ([#990](https://github.com/CourtHive/competition-factory-server/issues/990)) ([4e5679d](https://github.com/CourtHive/competition-factory-server/commit/4e5679ddab1102628792c24e1eb3996dc4a4cfb4))


### Refactor

* **policies:** move policy hosting to AMS, and apply what it resolves ([#988](https://github.com/CourtHive/competition-factory-server/issues/988)) ([cc932df](https://github.com/CourtHive/competition-factory-server/commit/cc932df55cd5deda4af8adde145727da4b7dfd07))

## [2.31.0](https://github.com/CourtHive/competition-factory-server/compare/v2.30.3...v2.31.0) (2026-09-22)


### Features

* **calendar:** provider calendars become one row per tournament (047) ([#975](https://github.com/CourtHive/competition-factory-server/issues/975)) ([46959c5](https://github.com/CourtHive/competition-factory-server/commit/46959c55a09b691b327ae148f28eab71e80daaa7))
* **factory:** give the mutation engine a typed method surface ([#972](https://github.com/CourtHive/competition-factory-server/issues/972)) ([4921d76](https://github.com/CourtHive/competition-factory-server/commit/4921d76fbe4618fffc3ce74a2a641c497b72692f))
* **projection:** subscribe to the tournament information publish topics ([#983](https://github.com/CourtHive/competition-factory-server/issues/983)) ([4408ed6](https://github.com/CourtHive/competition-factory-server/commit/4408ed617f1a4d6ce91387825dcdf9c645a4fe5a))


### Bug Fixes

* **calendar:** a provisioner's calendars, and its directors' tournaments, were unreachable ([#978](https://github.com/CourtHive/competition-factory-server/issues/978)) ([15ba411](https://github.com/CourtHive/competition-factory-server/commit/15ba41162618beaf38048cd188e5e5d3adb285d1))
* **calendar:** a super-admin with no provider named gets nothing, not everything ([#974](https://github.com/CourtHive/competition-factory-server/issues/974)) ([81b6aed](https://github.com/CourtHive/competition-factory-server/commit/81b6aed9eed0bfae5c9e665df99cf539e087b7df))
* **factory:** public tournament info withholds unpublished tournaments ([#976](https://github.com/CourtHive/competition-factory-server/issues/976)) ([4f83bbd](https://github.com/CourtHive/competition-factory-server/commit/4f83bbd2f3f23bd29119ed651a5c0276e8ded4a3))
* **migrations:** 048 must assert the premise that made it safe ([#981](https://github.com/CourtHive/competition-factory-server/issues/981)) ([5048f4d](https://github.com/CourtHive/competition-factory-server/commit/5048f4d1e1879d00e5d92edbcba024bccd6ef036))
* **providers:** the decommission archive preserved the wrong calendar, then 048 drops it ([#980](https://github.com/CourtHive/competition-factory-server/issues/980)) ([bcfb5b3](https://github.com/CourtHive/competition-factory-server/commit/bcfb5b36631916363d21e1b01253a70560706665))
* **storage:** the migration runner must not report success from the wrong directory ([c16a441](https://github.com/CourtHive/competition-factory-server/commit/c16a44153544cd6517909813ff0ea691737ec97b))

## [2.30.3](https://github.com/CourtHive/competition-factory-server/compare/v2.30.2...v2.30.3) (2026-09-07)


### Bug Fixes

* **deps:** update tods-competition-factory to 6.37.1 ([e32f35a](https://github.com/CourtHive/competition-factory-server/commit/e32f35ae7a9d35259321595f8f3f1584a417cd66))
* **deps:** update tods-competition-factory to 6.37.2 ([fc6321a](https://github.com/CourtHive/competition-factory-server/commit/fc6321a7f2bc308b4f3d8255ae84a09194af545a))
* **rankings-proxy:** stream bodies and honour the upstream cache policy ([#964](https://github.com/CourtHive/competition-factory-server/issues/964)) ([6412f5c](https://github.com/CourtHive/competition-factory-server/commit/6412f5c2ae67286985a95067dcf0ab5d1c1d030a))

## [2.30.2](https://github.com/CourtHive/competition-factory-server/compare/v2.30.1...v2.30.2) (2026-09-04)


### Bug Fixes

* **deps:** drop the vestigial courthive-ingest dependency ([#959](https://github.com/CourtHive/competition-factory-server/issues/959)) ([7246643](https://github.com/CourtHive/competition-factory-server/commit/7246643f439c691d9b1ea14a9e347e149957a01e))

## [2.30.1](https://github.com/CourtHive/competition-factory-server/compare/v2.30.0...v2.30.1) (2026-09-01)


### Documentation

* **provisioner:** say that management moved to ams, and that writes 410 here ([525571e](https://github.com/CourtHive/competition-factory-server/commit/525571e5f8110376d6c8534c37cc3d975a2f0f15))

## [2.30.0](https://github.com/CourtHive/competition-factory-server/compare/v2.29.0...v2.30.0) (2026-08-31)


### Features

* **cache:** keep the participant roster when only a score changed ([#947](https://github.com/CourtHive/competition-factory-server/issues/947)) ([655de86](https://github.com/CourtHive/competition-factory-server/commit/655de865a19e6d0b4565ff516aa8fb0ed2ea4a9b))
* **projection:** produce the discovery row, keyed on the touched-tournament union ([#942](https://github.com/CourtHive/competition-factory-server/issues/942)) ([63ea13f](https://github.com/CourtHive/competition-factory-server/commit/63ea13f0f53d235b021e2efc8633886d719f2f1d))
* **storage:** separate calendar listing from ownership, and index participation ([#945](https://github.com/CourtHive/competition-factory-server/issues/945)) ([bf5c2a4](https://github.com/CourtHive/competition-factory-server/commit/bf5c2a4a8d536d1f661ea9c659c13fd7485fc912))


### Bug Fixes

* **deps:** update tods-competition-factory to 6.36.0 ([247c7ca](https://github.com/CourtHive/competition-factory-server/commit/247c7ca38390658d6bd5017eb04a1ce20efdb8db))
* **storage:** a dying connection must not kill the mutation server ([#948](https://github.com/CourtHive/competition-factory-server/issues/948)) ([5e0e80b](https://github.com/CourtHive/competition-factory-server/commit/5e0e80bf439ec03ba0491cf17674847f5289c61c))
* **storage:** stop the participation ROLLBACK masking the real error, and log the swallow ([#949](https://github.com/CourtHive/competition-factory-server/issues/949)) ([e6ca57e](https://github.com/CourtHive/competition-factory-server/commit/e6ca57e9ad0c5c78711f79211e6d69ce0fa7a682))

## [2.29.0](https://github.com/CourtHive/competition-factory-server/compare/v2.28.0...v2.29.0) (2026-08-31)


### Features

* **auth:** create and revoke scoped grants over rest ([#926](https://github.com/CourtHive/competition-factory-server/issues/926)) ([849fd4b](https://github.com/CourtHive/competition-factory-server/commit/849fd4b94c7f5c33061a82b450d2c5fa2fd60388))
* move the server to NestJS 12 ([#939](https://github.com/CourtHive/competition-factory-server/issues/939)) ([d846cfd](https://github.com/CourtHive/competition-factory-server/commit/d846cfda19bd5681dc7da9f09299ffc9fd4e4633))
* **persons:** send X-Service-Token to courthive-persons ([5461537](https://github.com/CourtHive/competition-factory-server/commit/54615377ad2cbc75c2209eae321b74fdeb5e52b3))


### Bug Fixes

* **auth:** derive the providerId JWT claim from the effective home provider ([#931](https://github.com/CourtHive/competition-factory-server/issues/931)) ([be0537e](https://github.com/CourtHive/competition-factory-server/commit/be0537e8e6d4d67121f343ecc04cb2f17dd30999))
* **auth:** name the instant when a lapsed grant denies everything ([#928](https://github.com/CourtHive/competition-factory-server/issues/928)) ([86997e4](https://github.com/CourtHive/competition-factory-server/commit/86997e4f90d56944a5c04f043e28be484b2d7152))
* **deps:** update tods-competition-factory to 6.31.0 ([#929](https://github.com/CourtHive/competition-factory-server/issues/929)) ([c52c1a1](https://github.com/CourtHive/competition-factory-server/commit/c52c1a1d8dedc141e4e6c0a6394a11f5e1f869b4))
* **deps:** update tods-competition-factory to 6.32.0 ([a43d27e](https://github.com/CourtHive/competition-factory-server/commit/a43d27edbe202a3f682e2f9f17982bcf26cb4288))
* **deps:** update tods-competition-factory to 6.33.0 ([23e01e7](https://github.com/CourtHive/competition-factory-server/commit/23e01e7e971c84e292dfd94c783898651c17d808))
* **deps:** update tods-competition-factory to 6.35.0 ([f49fc37](https://github.com/CourtHive/competition-factory-server/commit/f49fc378ea95217e7a9beebcbd46e9fa3412a9ed))
* **factory:** key cached payloads by shape — and a live TBD bug on eventdata ([#933](https://github.com/CourtHive/competition-factory-server/issues/933)) ([4943500](https://github.com/CourtHive/competition-factory-server/commit/4943500ca0b5f9a6182b2a0952a6766f3b47d40d))
* **providers:** harden the public provider calendar (fields + publish state) and add an authenticated operator feed ([#934](https://github.com/CourtHive/competition-factory-server/issues/934)) ([f972cdc](https://github.com/CourtHive/competition-factory-server/commit/f972cdcd01cc2a58d7e3079cb9678f79d6aefd62))
* **providers:** stop create-intennse-provider duplicating the provider it updates ([#930](https://github.com/CourtHive/competition-factory-server/issues/930)) ([387933e](https://github.com/CourtHive/competition-factory-server/commit/387933ee8b04352ac3bcd9f37c569833271e1619))

## [2.28.0](https://github.com/CourtHive/competition-factory-server/compare/v2.27.0...v2.28.0) (2026-08-23)


### Features

* **auth:** expose the caller's own scoped grants ([#923](https://github.com/CourtHive/competition-factory-server/issues/923)) ([2c17ad9](https://github.com/CourtHive/competition-factory-server/commit/2c17ad9f98eefadb29cc4529d0bdb93323853731))
* **auth:** scoped, time-bounded capability grants ([#921](https://github.com/CourtHive/competition-factory-server/issues/921)) ([863ecee](https://github.com/CourtHive/competition-factory-server/commit/863eceee428713ee805911fc08aa7686f343ebeb))


### Bug Fixes

* **auth:** a grant's capability now bounds what it authorizes ([#922](https://github.com/CourtHive/competition-factory-server/issues/922)) ([962d790](https://github.com/CourtHive/competition-factory-server/commit/962d7906176d81840ab531927d590575191732f1))
* **auth:** close three mutation-authorization defects ([#919](https://github.com/CourtHive/competition-factory-server/issues/919)) ([bd6c3ea](https://github.com/CourtHive/competition-factory-server/commit/bd6c3eaaf334803a1bd019ea9d0214278f1f3582))
* **deps:** update @courthive/provider-config to 0.17.0 ([e0eb5c9](https://github.com/CourtHive/competition-factory-server/commit/e0eb5c91cec13dda98246a5b654234426812f446))

## [2.27.0](https://github.com/CourtHive/competition-factory-server/compare/v2.26.0...v2.27.0) (2026-08-23)


### Features

* **factory:** forward participantsVersion so the payload saving is reachable ([#914](https://github.com/CourtHive/competition-factory-server/issues/914)) ([79ceea2](https://github.com/CourtHive/competition-factory-server/commit/79ceea20ecc68641daf7e2b3185f0bbaca27a973))


### Bug Fixes

* **deps:** update audit-worker to tods-competition-factory 6.29.1 ([58c3d07](https://github.com/CourtHive/competition-factory-server/commit/58c3d0715ac4d5d868b79ef709897bddb8a9926c))
* **deps:** update tods-competition-factory to 6.29.0 ([6e198d6](https://github.com/CourtHive/competition-factory-server/commit/6e198d691c0f4a38a5b5f6ddc43d906175e229bb))
* **deps:** update tods-competition-factory to 6.29.1 ([9eeab61](https://github.com/CourtHive/competition-factory-server/commit/9eeab6191839fa0e314f3e4ab34e967cc83c38df))
* **deps:** update tods-competition-factory to 6.30.0 ([53e2383](https://github.com/CourtHive/competition-factory-server/commit/53e238399254d3103ee71449f5fdda7b152fceba))
* **notices:** preserve identity across keyed notice de-dup on the server path ([#911](https://github.com/CourtHive/competition-factory-server/issues/911)) ([c2713f8](https://github.com/CourtHive/competition-factory-server/commit/c2713f88749d86ae70a624f0843581d5797220b6))
* **public:** one privacy resolver for all five public routes ([#916](https://github.com/CourtHive/competition-factory-server/issues/916)) ([b55b7f3](https://github.com/CourtHive/competition-factory-server/commit/b55b7f3f0569acd814ec682e498e360f9355b6da))
* **public:** serve only competitors from the public participants route ([#917](https://github.com/CourtHive/competition-factory-server/issues/917)) ([8f381ce](https://github.com/CourtHive/competition-factory-server/commit/8f381ce37e91674e0c2a5a6c8fd02a623ae295c9))
* **public:** stop mutating the shared privacy fixture; gate draw routes honestly ([5cdf381](https://github.com/CourtHive/competition-factory-server/commit/5cdf381c661a55d86bdef2574f02b5b05192dbfd))

## [2.26.0](https://github.com/CourtHive/competition-factory-server/compare/v2.25.0...v2.26.0) (2026-08-18)


### Features

* **cache:** opt-in warmCache re-seeds evicted event payloads ([#895](https://github.com/CourtHive/competition-factory-server/issues/895)) ([c24c454](https://github.com/CourtHive/competition-factory-server/commit/c24c454e7338efca8f35d557e09d61269bdd0dca))
* **factory:** add draw and structure data endpoints with per-tier cache eviction ([#906](https://github.com/CourtHive/competition-factory-server/issues/906)) ([e0d485f](https://github.com/CourtHive/competition-factory-server/commit/e0d485fb1d9d7fca272aa2024731ec694e6f4b79))
* **factory:** project a snapshot and take the lock on wholesale record saves ([#901](https://github.com/CourtHive/competition-factory-server/issues/901)) ([404f0bb](https://github.com/CourtHive/competition-factory-server/commit/404f0bb0654a81422ab5012b7d2049107abeff3a))
* **registrations:** carry the registration-reserved participantId at accept ([#890](https://github.com/CourtHive/competition-factory-server/issues/890)) ([e7e3260](https://github.com/CourtHive/competition-factory-server/commit/e7e326017f0a1a67f0b7f831e490ddd81df8f77e))
* **registrations:** stamp a foreign sanctioning body's participant id at accept ([#891](https://github.com/CourtHive/competition-factory-server/issues/891)) ([133bd96](https://github.com/CourtHive/competition-factory-server/commit/133bd96d0575580e1d0555203ca6d9c764a11355))
* **registrations:** stamp foreign ids onto participants already in the record ([#892](https://github.com/CourtHive/competition-factory-server/issues/892)) ([93ca13b](https://github.com/CourtHive/competition-factory-server/commit/93ca13bb390bb9ede1f14da4aff1cbe773cce5b9))
* **storage:** add owner_epoch fencing and per-tournament load telemetry ([#900](https://github.com/CourtHive/competition-factory-server/issues/900)) ([b59d730](https://github.com/CourtHive/competition-factory-server/commit/b59d73042527c29054baa2533d7569415b4b4be8))


### Bug Fixes

* **cache:** warm the cache on the websocket path, not just http ([#897](https://github.com/CourtHive/competition-factory-server/issues/897)) ([408941d](https://github.com/CourtHive/competition-factory-server/commit/408941d6bd2fd2891b8c4e99863291fa24b4f728))
* **deps:** update @courthive/i18n to 0.4.7 ([3b330bd](https://github.com/CourtHive/competition-factory-server/commit/3b330bd0e6cc7a526b1cd721419d95480da80c2d))
* **deps:** update @courthive/i18n to 0.4.8 ([#910](https://github.com/CourtHive/competition-factory-server/issues/910)) ([dd8cb12](https://github.com/CourtHive/competition-factory-server/commit/dd8cb12042b1d6307bd90c26cba0679ff3d273ef))
* **deps:** update tods-competition-factory to 6.27.0 ([24e6a2b](https://github.com/CourtHive/competition-factory-server/commit/24e6a2b990d30eef2a16bc6033d52728aeabbe60))
* **deps:** update tods-competition-factory to 6.28.0 ([3d733dd](https://github.com/CourtHive/competition-factory-server/commit/3d733ddb6e0c4709dee0cc9958bdf7e65e752e5d))
* **deps:** update tods-competition-factory to 6.28.1 ([caf6710](https://github.com/CourtHive/competition-factory-server/commit/caf67108675553630c442bfe50241a88e2ee03d7))
* **factory:** stop losing read-model deltas on non-socket mutation paths ([b59d730](https://github.com/CourtHive/competition-factory-server/commit/b59d73042527c29054baa2533d7569415b4b4be8))
* **factory:** sweep cache tiers whose changes cannot be attributed ([#907](https://github.com/CourtHive/competition-factory-server/issues/907)) ([4ee6bf3](https://github.com/CourtHive/competition-factory-server/commit/4ee6bf32ab6b8ad4b7f96b62f1ce4baa1416bf1b))
* **projection:** scope every read-model delete and update by tournament_id ([#888](https://github.com/CourtHive/competition-factory-server/issues/888)) ([04b3ca2](https://github.com/CourtHive/competition-factory-server/commit/04b3ca2bb283a8be575f7e75eadc929e64e355fa))
* **tests:** serialise the suite — parallel workers share one Postgres ([#894](https://github.com/CourtHive/competition-factory-server/issues/894)) ([620f78e](https://github.com/CourtHive/competition-factory-server/commit/620f78e37755f59a248c7257bd950c834bace8ab))


### Performance

* **cache:** evict only the affected event's cached payload ([#893](https://github.com/CourtHive/competition-factory-server/issues/893)) ([3ef81a2](https://github.com/CourtHive/competition-factory-server/commit/3ef81a2cd7fc414cb79438486d5f5bea3d8a6ee2))


### Documentation

* **cache:** document the response cache, narrowing and warmCache ([#896](https://github.com/CourtHive/competition-factory-server/issues/896)) ([22e4044](https://github.com/CourtHive/competition-factory-server/commit/22e4044bfe64763c25ebb67d91b593665fd3c8d4))

## [2.25.0](https://github.com/CourtHive/competition-factory-server/compare/v2.24.2...v2.25.0) (2026-08-15)


### Features

* **factory:** name author peers in the shared-facility coordination projection ([#886](https://github.com/CourtHive/competition-factory-server/issues/886)) ([c1697be](https://github.com/CourtHive/competition-factory-server/commit/c1697bee8ed26b87e6144665271de093046b7fe2))


### Bug Fixes

* **deps:** update @courthive/provider-config to 0.13.0 ([6e4a379](https://github.com/CourtHive/competition-factory-server/commit/6e4a3792973fa388feabe083431c8104be682e19))
* **deps:** update tods-competition-factory to 6.22.1 ([98f8d5b](https://github.com/CourtHive/competition-factory-server/commit/98f8d5b0c993eb99747ea36e28d5afacb5a3e433))
* **deps:** update tods-competition-factory to 6.24.0 ([5577dc1](https://github.com/CourtHive/competition-factory-server/commit/5577dc11074934c70a6b4ee04b8cb29fb33da16c))
* **deps:** update tods-competition-factory to 6.25.0 ([fe4b801](https://github.com/CourtHive/competition-factory-server/commit/fe4b8012275ff573279fa1688a1d593d9567694d))
* **sanctioning:** describe the ams tier snapshot as a tierclassification ([#884](https://github.com/CourtHive/competition-factory-server/issues/884)) ([8e69153](https://github.com/CourtHive/competition-factory-server/commit/8e691537e7b9674394f7c6d2d17d1343b3d3c57f))
* **tests:** disable http throttling in jest so login limits stop flaking the suite ([#885](https://github.com/CourtHive/competition-factory-server/issues/885)) ([7b19d92](https://github.com/CourtHive/competition-factory-server/commit/7b19d92f95f2b81e7825c1b81a434cad682f834b))

## [2.24.2](https://github.com/CourtHive/competition-factory-server/compare/v2.24.1...v2.24.2) (2026-08-13)


### Bug Fixes

* **factory:** scope every HTTP request in a factory engine-state store ([d94e817](https://github.com/CourtHive/competition-factory-server/commit/d94e81782822cef22666ef4eb66ae15cdabc6f82))

## [2.24.1](https://github.com/CourtHive/competition-factory-server/compare/v2.24.0...v2.24.1) (2026-08-12)


### Bug Fixes

* **deps:** update tods-competition-factory to 6.22.0 ([ef7c732](https://github.com/CourtHive/competition-factory-server/commit/ef7c7325a5193801586f722ebaf464b15f96848e))
* **projection:** scope the full rebuild in one async-state context ([38475b0](https://github.com/CourtHive/competition-factory-server/commit/38475b0a41feae359831180015effd2e628be07b))

## [2.24.0](https://github.com/CourtHive/competition-factory-server/compare/v2.23.1...v2.24.0) (2026-08-12)


### Features

* **projection:** derive progression edges in the incremental producer ([11eeb57](https://github.com/CourtHive/competition-factory-server/commit/11eeb576cc4b59f5596954e648176caed5d2df49))


### Bug Fixes

* **deps:** update tods-competition-factory to 6.21.0 ([20f1b78](https://github.com/CourtHive/competition-factory-server/commit/20f1b78ea382ecfc51323133c5f4d0ec6f820746))

## [2.23.1](https://github.com/CourtHive/competition-factory-server/compare/v2.23.0...v2.23.1) (2026-08-09)


### Bug Fixes

* **deps:** update tods-competition-factory to 6.20.0 ([2260bc3](https://github.com/CourtHive/competition-factory-server/commit/2260bc36a0a1daff4cafffc0b1283a97bd6725d1))
* **projection:** re-project competitor names on a participant rename ([7b77599](https://github.com/CourtHive/competition-factory-server/commit/7b77599d89844b40a011be6edbb75f5daa28d975))
* **projection:** resolve events.published via factory's shared cascade predicate ([c3bb4e2](https://github.com/CourtHive/competition-factory-server/commit/c3bb4e285c9e7522a70d56cf87a27892e31cfe5c))

## [2.23.0](https://github.com/CourtHive/competition-factory-server/compare/v2.22.0...v2.23.0) (2026-08-07)


### Features

* **projection:** project a courts read-model table under venues ([559e808](https://github.com/CourtHive/competition-factory-server/commit/559e8083e4305b51912ee73c4b37cc65f3714678))
* **projection:** project a seeds read-model table from modify-seed-assignments ([c4ada22](https://github.com/CourtHive/competition-factory-server/commit/c4ada2226f134e7d1f35740c4633431337cb9b53))
* **projection:** project an events read-model table from the event topics ([ab7a7eb](https://github.com/CourtHive/competition-factory-server/commit/ab7a7ebf2e9dafaa71d99c8ed58fb6d875e2d0df))
* **projection:** project draws + structures read-model tables from draw definitions ([18cf877](https://github.com/CourtHive/competition-factory-server/commit/18cf877c77781914966f5131eae9a3b66f4d4a76))
* **projection:** project nested round-robin group structures ([61810f0](https://github.com/CourtHive/competition-factory-server/commit/61810f094e595f8ed2bcd5472a1f6e11a026aea1))
* **projection:** project nested round-robin group structures ([c87645b](https://github.com/CourtHive/competition-factory-server/commit/c87645b5064537c7c560718bf11c634886f664f4))
* **projection:** project order-of-play + scheduling-profile read-model tables ([8452640](https://github.com/CourtHive/competition-factory-server/commit/8452640d809fc959197eed6718d8da8e46ca7148))
* **projection:** project participant-publish + tournaments.published (the last publish topics) ([0f67257](https://github.com/CourtHive/competition-factory-server/commit/0f672575cb0c28bff0a83ea1eab5ad0ee565cd69))
* **projection:** subscribe deleted-matchup-ids to delete individual match_ups rows ([bb835db](https://github.com/CourtHive/competition-factory-server/commit/bb835dbea585a8606c379b86238c3e9f4a3629ba))
* **projection:** subscribe entries topics to refresh the entries read-model ([76fd73d](https://github.com/CourtHive/competition-factory-server/commit/76fd73d1091b6bc177a531b5a8cb3b5c97ea924e))
* **projection:** subscribe entries topics to refresh the entries read-model ([d0a1dab](https://github.com/CourtHive/competition-factory-server/commit/d0a1dab3d9f1c3f4439438e4d528e9b46e105d0d))
* **projection:** super-admin endpoint for read-model rebuild ([6e5ef46](https://github.com/CourtHive/competition-factory-server/commit/6e5ef469c47c60ebba07f6de217d59aad658090d))
* **provisioner:** flag-gated retirement of CFS write endpoints (moved to AMS) ([3faf5f6](https://github.com/CourtHive/competition-factory-server/commit/3faf5f6bda11ec2a686add5d1e122ef84ce19a7e))


### Bug Fixes

* **deps:** update tods-competition-factory to 6.14.0 ([7b0c715](https://github.com/CourtHive/competition-factory-server/commit/7b0c7155f7def9b6c751544d846ac8506a781352))
* **deps:** update tods-competition-factory to 6.14.1 ([6258ee2](https://github.com/CourtHive/competition-factory-server/commit/6258ee27d65a2edacdf7e0e8be5e50b15d194dd2))
* **deps:** update tods-competition-factory to 6.15.0 ([4c7d324](https://github.com/CourtHive/competition-factory-server/commit/4c7d324a67d29711fee29b13dec76a489057f059))
* **deps:** update tods-competition-factory to 6.16.0 ([529ca2f](https://github.com/CourtHive/competition-factory-server/commit/529ca2f25b7f0295a38f330174f73eac2192e73f))
* **deps:** update tods-competition-factory to 6.17.0 ([e0cc5a5](https://github.com/CourtHive/competition-factory-server/commit/e0cc5a581f991a32b5d2919a973752a5da863fd7))
* **deps:** update tods-competition-factory to 6.18.0 ([b0d7dca](https://github.com/CourtHive/competition-factory-server/commit/b0d7dca3ab216fa19a43fd8d63c361527f1ca36e))
* **deps:** update tods-competition-factory to 6.19.0 ([4f3b953](https://github.com/CourtHive/competition-factory-server/commit/4f3b953e6a6d9292be8402c7e4e45ed9abb56992))
* **factory:** give each entry point its own engine state context ([#866](https://github.com/CourtHive/competition-factory-server/issues/866)) ([c431916](https://github.com/CourtHive/competition-factory-server/commit/c431916661c3b84d129a0d186574d1b0d8326d57))
* **projection:** entries delete-by-parent (no stale query_entries row) + read-model story ([fca9567](https://github.com/CourtHive/competition-factory-server/commit/fca95679926eaa98d7fd8ec9846ad033aae42db8))
* **projection:** re-project entries with delete-by-parent so a removed entry leaves no stale row ([30fa2e8](https://github.com/CourtHive/competition-factory-server/commit/30fa2e8de7200bbb1de2cbf5bd021817d3c237d5))
* **projection:** re-project events on event-seeding publish so query_events.published is not stale ([b893d92](https://github.com/CourtHive/competition-factory-server/commit/b893d929778bdb716d376e12c1692d06fa0bdfaf))
* **projection:** rebuild reads scheduling profile with the shared legacy fallback ([21ce7c2](https://github.com/CourtHive/competition-factory-server/commit/21ce7c215f75bae1f55e197110e4bc0d80e60a12))
* **projection:** rebuild reads scheduling profile with the shared legacy fallback ([#6](https://github.com/CourtHive/competition-factory-server/issues/6)) ([5383dd3](https://github.com/CourtHive/competition-factory-server/commit/5383dd3c1b0b579347ee54f22bc1c5650fbd4e1f))
* **projection:** subscribe event-seeding publish topics (query_events.published no longer stale) ([9dd8ea3](https://github.com/CourtHive/competition-factory-server/commit/9dd8ea376699d33ba175c81701c1c4221e87578b))
* **projection:** thread matchUp roundNumber into read-model publish resolution ([9d0d6fe](https://github.com/CourtHive/competition-factory-server/commit/9d0d6fe1ff4413e19227a91ceb565cca647f9829))
* **projection:** thread roundNumber into publish resolution (paired with factory embargo/roundLimit fix) ([288f4ff](https://github.com/CourtHive/competition-factory-server/commit/288f4ffddb1e412779de51dfa8d4c930fb4f9812))
* **projection:** thread scheduleEmbargo into match_ups context ([#9](https://github.com/CourtHive/competition-factory-server/issues/9)) ([a9578a7](https://github.com/CourtHive/competition-factory-server/commit/a9578a7ae84526d8158fec369f48e35abc1448c2))
* **projection:** thread scheduleEmbargo into the match_ups projection context ([dc514b3](https://github.com/CourtHive/competition-factory-server/commit/dc514b32a2631879571c47c14a44442c8a343956))


### Documentation

* **architecture:** describe the real per-request isolation mechanism ([#868](https://github.com/CourtHive/competition-factory-server/issues/868)) ([629592d](https://github.com/CourtHive/competition-factory-server/commit/629592d6d75916b74f45b40487ef0d85ec584f45))
* **projection:** add read-model projection storybook architecture story ([9b1a538](https://github.com/CourtHive/competition-factory-server/commit/9b1a5383d70a57e9c135336204c8865701766766))

## [2.22.0](https://github.com/CourtHive/competition-factory-server/compare/v2.21.0...v2.22.0) (2026-07-29)


### Features

* **throttle:** add env flag to disable http rate limiting for local/ci e2e ([#844](https://github.com/CourtHive/competition-factory-server/issues/844)) ([38cfa0b](https://github.com/CourtHive/competition-factory-server/commit/38cfa0b98a867aabc616b7ce4df77e485d013da0))


### Bug Fixes

* **deps:** update tods-competition-factory to 6.13.1 ([f59a90b](https://github.com/CourtHive/competition-factory-server/commit/f59a90bfa61f464b26af21e811beff67843891b5))
* **deps:** update tods-competition-factory to 6.13.2 ([aa09c63](https://github.com/CourtHive/competition-factory-server/commit/aa09c635e66b524826d99865a3558890e2f28004))
* **deps:** update tods-competition-factory to 6.13.2 ([bbc241f](https://github.com/CourtHive/competition-factory-server/commit/bbc241f110736a2f70ac721f2148704f3d5a0e9c))

## [2.21.0](https://github.com/CourtHive/competition-factory-server/compare/v2.20.0...v2.21.0) (2026-07-27)


### Features

* **projection:** person-claim → person_id producer handler + update delta op ([9637e2d](https://github.com/CourtHive/competition-factory-server/commit/9637e2d6b92f0ff34cb98fab4d24754fe1f12e1f))
* **projection:** read-model projection outbox producers (increment 2) ([35e1f34](https://github.com/CourtHive/competition-factory-server/commit/35e1f3485eea62e79c403be6d2bb853fc29f273f))
* **projection:** rebuild/backfill pipeline + byte-identical conformance test (increment 5) ([1c97292](https://github.com/CourtHive/competition-factory-server/commit/1c972929eae35379e329a66da78389f2c80e16b5))
* sign SPLIT tournament tokens via the hiveid IdP mint ([#834](https://github.com/CourtHive/competition-factory-server/issues/834)) ([08dc136](https://github.com/CourtHive/competition-factory-server/commit/08dc136381988e3955a7dec00e02a48677b8925a))


### Bug Fixes

* **app:** drop FederationDataModule import/registration (retire follow-up) ([e10dec8](https://github.com/CourtHive/competition-factory-server/commit/e10dec8e9f601c1887bfd679b3b77724fc1c0d88))
* **deps:** patch fast-uri to 3.1.4 (host confusion advisory) ([fd9b915](https://github.com/CourtHive/competition-factory-server/commit/fd9b9151820b46aff2815fddee975355404f6075))
* **deps:** update tods-competition-factory to 6.12.0 ([f4dde2c](https://github.com/CourtHive/competition-factory-server/commit/f4dde2c7aab6250041f4c6718914fe624e1e6280))
* **deps:** update tods-competition-factory to 6.13.0 ([f499dd7](https://github.com/CourtHive/competition-factory-server/commit/f499dd7ff668cff799295e0dca352871cf0bc8b8))
* **messaging:** never trust client-supplied user id in tmx audit attribution ([7e56106](https://github.com/CourtHive/competition-factory-server/commit/7e5610628bb2e15619a1fa32fda32596dd76cd8c))
* **projection:** don't double-project team-tie rubbers + ITA team validation ([f9cd7f5](https://github.com/CourtHive/competition-factory-server/commit/f9cd7f5bb2b504bcabed321b3360fc1f397cfca2))

## [2.20.0](https://github.com/CourtHive/competition-factory-server/compare/v2.19.0...v2.20.0) (2026-07-22)


### Features

* **auth:** collect birth date + sex + provider on hiveid signup to mint or dedupe a person ([77fa09f](https://github.com/CourtHive/competition-factory-server/commit/77fa09f6f870b822cc2931c8c855563eef46e966))
* **auth:** mint scoped score token for hiveid crowd scorers ([bdde5a7](https://github.com/CourtHive/competition-factory-server/commit/bdde5a787535638f09c753fd450e03ec4d4942b0))
* **broadcast:** opaque facilityScheduleChanged fan-out to linked facility peers ([5b35987](https://github.com/CourtHive/competition-factory-server/commit/5b359870a1a57b82e262dcb6d42170d0b4d1612e))
* **broadcast:** opaque facilityScheduleChanged fan-out to linked facility peers ([e8c5687](https://github.com/CourtHive/competition-factory-server/commit/e8c5687c24b0069033a0e862d72d8fa33ab4c8f4))
* **declarations:** availability pull endpoint + declarations client ([d67edc3](https://github.com/CourtHive/competition-factory-server/commit/d67edc398364a0f15cbf91a4dc2c5553803efdb1))
* **declarations:** client getRegistration(declarationId) for the accept read ([ca96a51](https://github.com/CourtHive/competition-factory-server/commit/ca96a51af855f55934e1225f176e0f0f165ac35d))
* **declarations:** client methods to list + transition registrations ([ada108a](https://github.com/CourtHive/competition-factory-server/commit/ada108a6a9a09d07ef9fc20e76bb946104f5c852))
* dual-accept es256 token verification + jwks endpoint ([a83d29f](https://github.com/CourtHive/competition-factory-server/commit/a83d29f9b37da104a53a34d04acdb1f49b48ec28))
* **factory:** coordination-view schedule projection with access flag ([2930b25](https://github.com/CourtHive/competition-factory-server/commit/2930b25acf0aa492b317e7dfbd5df52f92ab7d00))
* **factory:** coordination-view schedule projection with access flag ([d296668](https://github.com/CourtHive/competition-factory-server/commit/d296668b884ca899a755d978381459871b5247d6))
* flag-gated es256 signer + hs256-drop toggle (jwt migration steps 3-4) ([b16cf62](https://github.com/CourtHive/competition-factory-server/commit/b16cf627fd5fd5d61f7fade00e19b1e99fcdc814))
* **hiveid:** let a public user edit an unverified contact email ([10d4fb4](https://github.com/CourtHive/competition-factory-server/commit/10d4fb48e35a15169da39fa963c4259506694143))
* **registrations:** accept reads from declarations, off-CFS status ([fbb4563](https://github.com/CourtHive/competition-factory-server/commit/fbb4563868bdd433bb506e90f564200c04ec8361))
* **registrations:** bulk accept in one executionQueue + accept-pair path ([ba56eeb](https://github.com/CourtHive/competition-factory-server/commit/ba56eebd6c54bc667741abd1645bcdaf1f9d647e))
* **registrations:** lazy-activate tournamentRecord from sanctioning on first accept ([2c9d390](https://github.com/CourtHive/competition-factory-server/commit/2c9d39053c85ade585d038b877ec83dbf67d7252))
* **registrations:** resolve accepted events by stable id, warn on unresolved drop ([473b342](https://github.com/CourtHive/competition-factory-server/commit/473b3422b84545bca8f78d25a89b4ac398ca2984))


### Bug Fixes

* **declarations:** default declarations base url to port 3120 ([6ad6238](https://github.com/CourtHive/competition-factory-server/commit/6ad62381da857f83c74c85cec3b696c5b85ec454))
* **deps:** override brace-expansion to patched versions to clear audit ([79a4814](https://github.com/CourtHive/competition-factory-server/commit/79a481449f68916f0bf00dcd9a3c0cb479a63efe))
* **deps:** update tods-competition-factory to 6.10.0 ([e9bd6ee](https://github.com/CourtHive/competition-factory-server/commit/e9bd6eed1a955da94e558fb3b626d6f7a054a22e))
* **deps:** update tods-competition-factory to 6.11.0 ([52898aa](https://github.com/CourtHive/competition-factory-server/commit/52898aafc0800458e869de180a43621c35361573))
* **hiveid:** give the dev test super-admin a userId so its /me surface works ([7218af9](https://github.com/CourtHive/competition-factory-server/commit/7218af966301403a0937b7d4ccaa4b31c1f67514))
* **registrations:** set participantRole competitor on accepted participants ([44cd840](https://github.com/CourtHive/competition-factory-server/commit/44cd8407eef6e1126a3e3923775225ffb8e2ce63))

## [2.19.0](https://github.com/CourtHive/competition-factory-server/compare/v2.18.0...v2.19.0) (2026-07-14)


### Features

* **security:** add cors allowlist, rate limiting, and nosniff header ([965f60c](https://github.com/CourtHive/competition-factory-server/commit/965f60cecfe3f715459ff5f26840132b7d79e001))
* **security:** tighten rate limits on public auth endpoints ([f9ed3c7](https://github.com/CourtHive/competition-factory-server/commit/f9ed3c7255727e6d59aeea03cd265690f1f1bdf4))

## [2.18.0](https://github.com/CourtHive/competition-factory-server/compare/v2.17.1...v2.18.0) (2026-07-14)


### Features

* add run-unprocessed and rerun-from-date rankings republish endpoints ([043616a](https://github.com/CourtHive/competition-factory-server/commit/043616a34ae6ac94948e7cefc77ec500dc7c76e8))
* **factory:** authenticated schedule-projection endpoint for shared-facility view ([d0c07ec](https://github.com/CourtHive/competition-factory-server/commit/d0c07ec991621d16f9e3696deb117279ea3a4606))
* **factory:** authenticated schedule-projection endpoint for shared-facility view ([#818](https://github.com/CourtHive/competition-factory-server/issues/818)) ([1b1a6a2](https://github.com/CourtHive/competition-factory-server/commit/1b1a6a2c68de66af67d1cae1309b4d827f212315))


### Bug Fixes

* audit and identity-stamp score submissions on the score path ([a2badf2](https://github.com/CourtHive/competition-factory-server/commit/a2badf2f0398ace2bcc8e54deba7067c751edb20))
* **deps:** pin typescript to 6.0.3 to block native ts7 (unbreaks nest cli + eslint sonarjs) ([b4d1d28](https://github.com/CourtHive/competition-factory-server/commit/b4d1d28155c83a1f2ba8da8f14a2df46a781b705))
* **deps:** revert typescript to 6.0.3 (TS7 breaks nest CLI) ([#821](https://github.com/CourtHive/competition-factory-server/issues/821)) ([2f5f9c4](https://github.com/CourtHive/competition-factory-server/commit/2f5f9c4ba42b133ae0a1f3616fec674fbb6da61b))
* **deps:** update tods-competition-factory to 6.4.0 ([19ba04c](https://github.com/CourtHive/competition-factory-server/commit/19ba04cc5d64a7b7da312f06f44f9be9a27845d3))
* **deps:** update tods-competition-factory to 6.5.0 ([1e85a4b](https://github.com/CourtHive/competition-factory-server/commit/1e85a4be6ca7d6fd0ed81c4ea2aceb01a53aec85))
* **deps:** update tods-competition-factory to 6.6.0 ([7570327](https://github.com/CourtHive/competition-factory-server/commit/7570327102fbaf0f1c0e111b07fdd2a80ead42f5))
* **deps:** update tods-competition-factory to 6.7.0 ([4014c25](https://github.com/CourtHive/competition-factory-server/commit/4014c25e515b5059ebed7e6977492ba83f3303cc))
* stamp owning provider onto records during rankings recompute ([c6e1a89](https://github.com/CourtHive/competition-factory-server/commit/c6e1a8968e262812a21eae356e57ce0c46eae758))
* stamp provider on single-tournament rankings republish too ([36a79e2](https://github.com/CourtHive/competition-factory-server/commit/36a79e2f5eea18c60b10cdd934c182f098590d69))

## [2.17.1](https://github.com/CourtHive/competition-factory-server/compare/v2.17.0...v2.17.1) (2026-07-06)


### Bug Fixes

* **deps:** keep audit-worker on tods-competition-factory 5.9.0 (defer 6.x migration) ([5cf25e9](https://github.com/CourtHive/competition-factory-server/commit/5cf25e99720a7b7f2bbcc6bbe7c5f239746ac860))
* **deps:** migrate audit-worker to tods-competition-factory 6.1.1 ([1625d86](https://github.com/CourtHive/competition-factory-server/commit/1625d86abe4d20c0a4a09faaddacc5df89236c58))
* **deps:** update tods-competition-factory to 6.2.0 ([4dbcbf4](https://github.com/CourtHive/competition-factory-server/commit/4dbcbf48519e7db7438425e91d9bdee9de9b1143))
* **deps:** update tods-competition-factory to 6.3.0 ([698850d](https://github.com/CourtHive/competition-factory-server/commit/698850d91ef3cbb3b51d93e67893ca1984fc8875))

## [2.17.0](https://github.com/CourtHive/competition-factory-server/compare/v2.16.0...v2.17.0) (2026-07-04)


### Features

* **factory:** attach participant-privacy policy on create + apply-to-existing ([#801](https://github.com/CourtHive/competition-factory-server/issues/801)) ([d0969d3](https://github.com/CourtHive/competition-factory-server/commit/d0969d3517adc034f9fff164b1b4b44927c361a1))
* **rankings:** provider-scoped recompute (republish + snapshots) ([#803](https://github.com/CourtHive/competition-factory-server/issues/803)) ([3903fb1](https://github.com/CourtHive/competition-factory-server/commit/3903fb15f65b9332645c0a09f62dab5fbf151f51))


### Bug Fixes

* **auth:** allow super-admins to persist last-selected provider ([6d1e9a4](https://github.com/CourtHive/competition-factory-server/commit/6d1e9a4d78fc13aaa5eca0bf1e49202bdaf35e76))


### Documentation

* refresh storage/admin/architecture docs and add module docs ([11ce2fd](https://github.com/CourtHive/competition-factory-server/commit/11ce2fd12bb6b4d2c26eb70457cc495db8131605))

## [2.16.0](https://github.com/CourtHive/competition-factory-server/compare/v2.15.0...v2.16.0) (2026-07-03)


### Features

* **participants:** honor attached participant-privacy policy in getParticipants ([#799](https://github.com/CourtHive/competition-factory-server/issues/799)) ([04d3c25](https://github.com/CourtHive/competition-factory-server/commit/04d3c2545b21f9ef6d8b8be75f2bc88e9a7e6806))

## [2.15.0](https://github.com/CourtHive/competition-factory-server/compare/v2.14.0...v2.15.0) (2026-06-30)


### Features

* **account:** hiveid email verification and email_verified claim ([4fefe75](https://github.com/CourtHive/competition-factory-server/commit/4fefe75032a98f24a04b34d47213350efca842bb))
* **auth:** provider-scoring-token mint for relay clients ([a83f5b0](https://github.com/CourtHive/competition-factory-server/commit/a83f5b0ac3c27cadf884902d6f461c1b899891ca))
* **providers:** public scoring-launch endpoint by tournament ([33ab316](https://github.com/CourtHive/competition-factory-server/commit/33ab316a8cc5f780b7a8c7ce4e896ae7c77bec17))
* **scripts:** add idempotent intennse provider provisioning script ([fc79c95](https://github.com/CourtHive/competition-factory-server/commit/fc79c951d6d69d304f7c06fd5081e33f7d5d779c))


### Bug Fixes

* **cors:** allow PUT/PATCH/DELETE cross-origin ([51f877a](https://github.com/CourtHive/competition-factory-server/commit/51f877a6cbb4014b1f3213ce500b18f62c215eb9))
* **deps:** bump audit-worker tods-competition-factory to 5.9.0 ([8c88c6a](https://github.com/CourtHive/competition-factory-server/commit/8c88c6a64d12f6879db7458f4c1fe93c091325f7))

## [2.14.0](https://github.com/CourtHive/competition-factory-server/compare/v2.13.1...v2.14.0) (2026-06-27)


### Features

* **chat:** page admin chat monitor through full retention window ([#783](https://github.com/CourtHive/competition-factory-server/issues/783)) ([96cab4b](https://github.com/CourtHive/competition-factory-server/commit/96cab4b6cfc168c457c49fd0b127faf064e0c786))

## [2.13.1](https://github.com/CourtHive/competition-factory-server/compare/v2.13.0...v2.13.1) (2026-06-24)


### Bug Fixes

* **audit:** serialize error code, stamp rest-path identity, log info field ([4a58d09](https://github.com/CourtHive/competition-factory-server/commit/4a58d096d895cf55b14ae61aae868776319d3e24))
* **deps:** update courthive-components to 3.4.4 in admin-client ([fdf6776](https://github.com/CourtHive/competition-factory-server/commit/fdf6776c92453a4f94ee05556fc6b446c5bf72ef))
* **deps:** update tods-competition-factory to 5.7.1 ([8cf1895](https://github.com/CourtHive/competition-factory-server/commit/8cf1895421f49e340fb927de18aeb498cab3eedf))

## [2.11.0](https://github.com/CourtHive/competition-factory-server/compare/v2.10.0...v2.11.0) (2026-06-07)


### Features

* **policies:** seed TYPTI ranking-points policy ([6c89f1d](https://github.com/CourtHive/competition-factory-server/commit/6c89f1d0f59e0229682963e134ce05d614dcb6d1))
* **rankings-proxy:** expose courthive-rankings via /api/rankings/* ([217036f](https://github.com/CourtHive/competition-factory-server/commit/217036ffb8413e68aaa3f6c4565d341e601f2839))


### Bug Fixes

* **rankings-proxy:** mark catch-all @Public to bypass global AuthGuard ([7d7eaea](https://github.com/CourtHive/competition-factory-server/commit/7d7eaeac914b15ee9a899d50215bf654b24f72e0))

## [2.10.0](https://github.com/CourtHive/competition-factory-server/compare/v2.9.0...v2.10.0) (2026-06-03)


### Features

* **audit:** record PASSWORD_RESET for every password-mutation path ([b9207a9](https://github.com/CourtHive/competition-factory-server/commit/b9207a9260c65c5c80c9d381d912873f0fb747d6))


### Bug Fixes

* **sso:** bound redis initial connect so boot survives redis-down ([454638b](https://github.com/CourtHive/competition-factory-server/commit/454638bc6b80ca2ca22ed63c48a93b05e382bd7e))

## [2.9.0](https://github.com/CourtHive/competition-factory-server/compare/v2.8.0...v2.9.0) (2026-06-02)


### Features

* **account:** project standard_given_name into firstName on user reads ([d9fe115](https://github.com/CourtHive/competition-factory-server/commit/d9fe1152c4fd38fd1d05c854df0898ddcfb5220e))
* **admin-client:** first/last name fields in create + edit user modals — wip ([cf2819e](https://github.com/CourtHive/competition-factory-server/commit/cf2819e8b2ef10d386775a4ad2bdd4fb443afd79))
* **auth:** log audience-mismatch + refresh-health endpoint ([0060b4d](https://github.com/CourtHive/competition-factory-server/commit/0060b4d280e9f7ca609873b57882aeb0b9fcaca6))


### Bug Fixes

* **build:** stop pnpm at CFS root from deleting audit-worker lockfile ([547826f](https://github.com/CourtHive/competition-factory-server/commit/547826f3ec2c95a11395405dc50df01ba02fd135))


### Reverts

* **admin-client:** drop incomplete firstname/lastname wip from 0060b4d ([3c18113](https://github.com/CourtHive/competition-factory-server/commit/3c18113cfcf059129233461190aac74fdc6870fa))


### Documentation

* **readme:** drop pluggable-storage / LevelDB language ([dec52df](https://github.com/CourtHive/competition-factory-server/commit/dec52df1bc872a9d0ee2e6b30178176f299eb80f))
* **seeds:** drop pinned factory@3.x version from example metadata ([d1c8f16](https://github.com/CourtHive/competition-factory-server/commit/d1c8f1634c691bf7f6666074f945b139c5327370))

## [2.8.0](https://github.com/CourtHive/competition-factory-server/compare/v2.7.0...v2.8.0) (2026-06-01)


### Features

* **account:** add /auth/hiveid/* endpoints + audience-aware AuthGuard (PR-G) ([15c64f3](https://github.com/CourtHive/competition-factory-server/commit/15c64f320358b86eaa8130c06430c9583881de4c))
* **account:** add PersonsClient — HTTP + SSE consumer for courthive-persons (HiveID PR-F) ([0b61bcc](https://github.com/CourtHive/competition-factory-server/commit/0b61bccf0af578dfa7ecda65b649029ce8d5a275))
* **account:** audit events for contact-email change + verify ([369435f](https://github.com/CourtHive/competition-factory-server/commit/369435f5636fc52a45ee38de3402975c73522cc2))
* **account:** backfill nudge tile for recovery email coverage ([d2b4c54](https://github.com/CourtHive/competition-factory-server/commit/d2b4c54be619ac124a6bd8fffe059140b0060889))
* **account:** editable contactEmail in admin modifyUser path ([37746e8](https://github.com/CourtHive/competition-factory-server/commit/37746e8d70d21aab61ee2c067b6f0e9f7213b4dc))
* **account:** provider-admin scoping on modifyUser ([b530897](https://github.com/CourtHive/competition-factory-server/commit/b530897c368a4864f8f8cf276303bcee7d3cadcc))
* **admin-client:** /system Audit tab for restoring deleted draws ([1368d6c](https://github.com/CourtHive/competition-factory-server/commit/1368d6ca49e569e4edd4ffd1513a3094901a3278))
* **admin-client:** /system Audit tab for restoring deleted draws ([0db89c4](https://github.com/CourtHive/competition-factory-server/commit/0db89c44436fa345dd217840f643374bc479c472))
* **admin-client:** recovery email field in Edit User modal ([41e7ca4](https://github.com/CourtHive/competition-factory-server/commit/41e7ca4029ba664d429105e7605232367580aa3d))
* **admin-client:** themeTokens + stylesheetUrl in provider caps editor ([150af17](https://github.com/CourtHive/competition-factory-server/commit/150af17dfbc51327e0a76be65e5792479e6cb325))
* **audit:** add POST /audit/restore-draw + IAuditStorage.findById ([cadb25f](https://github.com/CourtHive/competition-factory-server/commit/cadb25f26c6ddbdbe2bdb2cf2059be52b1511739))
* **audit:** failure-counter persistence, actor query, hardened tests ([ee09a27](https://github.com/CourtHive/competition-factory-server/commit/ee09a27f1b5b8beb2db0713623a1fd653ec35ef9))
* **audit:** polymorphic actor + milestone-throttled failure logs ([9b656a3](https://github.com/CourtHive/competition-factory-server/commit/9b656a3d93cdcd7be23d8ab6a308667ff273c784))
* **auth:** /auth/tracker-token mints score-aud JWTs for score-relay ([fc1dc53](https://github.com/CourtHive/competition-factory-server/commit/fc1dc5302de74af67955791d900a9f2d9b54fd2f))
* capture draw-deletion audit trail via factory AUDIT topic (CODES Phase 6) ([7e09fd1](https://github.com/CourtHive/competition-factory-server/commit/7e09fd10b9afa4c4d42b115a85d4769abdffe3f0))
* capture draw-deletion audit trail via factory AUDIT topic (CODES Phase 6) ([fd51329](https://github.com/CourtHive/competition-factory-server/commit/fd513297d7e595fe107c8d0b9b9798f57d81647d))
* **config:** config-readiness service and admin endpoint ([2d3697c](https://github.com/CourtHive/competition-factory-server/commit/2d3697c1aa0dc27c25422494886283500fd62a1d))
* **factory:** invalidate per-tournament cache after writes ([835db6e](https://github.com/CourtHive/competition-factory-server/commit/835db6e69fa9f791c6d589c175e4dd84192e8e96))
* **factory:** synchronous L2 validation gate on /factory/save ([7e63321](https://github.com/CourtHive/competition-factory-server/commit/7e633212db7cccc63d8578aed6b2b01430d412bd))
* **hiveid:** participations + claimable + claim endpoints (PR-J.5) ([b719abb](https://github.com/CourtHive/competition-factory-server/commit/b719abbb59214ba708ee18e3cc610b0d4a440c8c))
* **messaging:** add /hiveid socket namespace + audience-aware SocketGuard (PR-H) ([6a7813b](https://github.com/CourtHive/competition-factory-server/commit/6a7813b79c75b5929b02c222a5f3f10b56afc8ed))
* **persons:** fan personMerged events out to /hiveid rooms (Phase 4.0 MVP) ([8d591f5](https://github.com/CourtHive/competition-factory-server/commit/8d591f5402d1056d72217424ef5b8b93996d6e26))
* **providers:** public branding-by-tournament endpoint + ITA seed script ([6be6b0c](https://github.com/CourtHive/competition-factory-server/commit/6be6b0ce6906372df1e0948e410614a300466159))
* **registrations:** /me/registrations applicant surface (hiveid phase 2-A) ([4614eb0](https://github.com/CourtHive/competition-factory-server/commit/4614eb0fa217db09e59f9092e2044576abeae566))
* **registrations:** director-side acceptance flow (hiveid phase 2-B) ([24afb77](https://github.com/CourtHive/competition-factory-server/commit/24afb77c46d4ccf55140089edee513ccb0a0b609))
* **registrations:** enrich admin list with applicant cached name + email ([bc9105e](https://github.com/CourtHive/competition-factory-server/commit/bc9105ecb4380c1d5887f85551efee3e3ba5dd36))
* **score:** resolve drawId server-side in setMatchUpStatus wrapper ([e0f9320](https://github.com/CourtHive/competition-factory-server/commit/e0f9320cfe2fa8764241aa176561aa651a46a9cd))
* **users:** add hiveid linkage columns + storage methods (PR-E) ([61c8033](https://github.com/CourtHive/competition-factory-server/commit/61c80335f1d1685200c9ee2ad67beb9736138750))


### Bug Fixes

* **admin-client:** dark-mode capable sanctioning + systemTab ([85b85c7](https://github.com/CourtHive/competition-factory-server/commit/85b85c78b3ae5c20c0f752242cdedfe60ce72cc8))
* **admin-client:** replace native window.prompt/confirm with themed cModal ([55f9f62](https://github.com/CourtHive/competition-factory-server/commit/55f9f6280ea87645f4c02466b571ed14e3bf6f4f))
* **auth:** override JwtModule's global expiresIn at the tracker-token call site ([97dca4c](https://github.com/CourtHive/competition-factory-server/commit/97dca4c37a66dfe7cb40eb9abcdebe94f6fcbbe5))
* **auth:** tracker-token attributes mints to provisioner + rejects null ttl ([68d9d1b](https://github.com/CourtHive/competition-factory-server/commit/68d9d1b3ee96d4f67973b7b53d1cd3d225d0ed12))
* close 4 HIGH items from the design-flaws punch list ([dcb7ceb](https://github.com/CourtHive/competition-factory-server/commit/dcb7ceb70533376e0354c62ff3d4ff0207ea17e3))
* **config-readiness:** emit summary at WARN (yellow) instead of ERROR (red) ([c1ce8e4](https://github.com/CourtHive/competition-factory-server/commit/c1ce8e4ed3a60eefec07e8cf666360edbc03969e))
* **config-readiness:** letter-boundary placeholder regex + env restored via replaceProperty ([a25c349](https://github.com/CourtHive/competition-factory-server/commit/a25c34970452803711450a4bdef273d2a7ab1301))
* **factory:** per-tournament cache invalidation, side-table cap, WS prefix extension ([3d6e717](https://github.com/CourtHive/competition-factory-server/commit/3d6e7175d580edb80a67532ef17ae63151dbdc27))
* **factory:** stamp provisioner ownership + await save in /factory/generate ([1ad525c](https://github.com/CourtHive/competition-factory-server/commit/1ad525c4b47c137c80be5d8bf29f90c9f1464f5a))
* **persons-client:** surface SSE connect + recovery at warn level ([41aecd2](https://github.com/CourtHive/competition-factory-server/commit/41aecd206ce3e0861c8f6581f83a86b875ad2686))
* **persons:** exponential backoff + log throttling + PERSONS_DISABLED opt-out ([d0ad805](https://github.com/CourtHive/competition-factory-server/commit/d0ad805e0cb504396983d37f274ccbde8b093a64))
* **provisioner:** jwt path synthesizes req.user and preserves super_admin ([57d9f5f](https://github.com/CourtHive/competition-factory-server/commit/57d9f5fef6f680a3b94d980eb21d857551afe34e))
* **socket-guard:** accept handshake.auth.token before authorization header ([9f7cdd7](https://github.com/CourtHive/competition-factory-server/commit/9f7cdd73fee019344b5da49774e1c99de77fd199))
* **types:** null-safety on tournamentEngine.allTournamentMatchUps spec ([7ce5dfa](https://github.com/CourtHive/competition-factory-server/commit/7ce5dfaf47e92f6915fb1c08c4ab582ee28940e1))


### Documentation

* add Provider Theming page ([5e3a934](https://github.com/CourtHive/competition-factory-server/commit/5e3a934eac54117fba034a9d8cf46691367cc969))
* **env:** surface PERSONS_DISABLED opt-out in .env.example ([176e539](https://github.com/CourtHive/competition-factory-server/commit/176e539b0ea38076b7fa2f563da68530666c956d))
* **factory:** strengthen comments + COALESCE-preserve last_failure_message ([a76075c](https://github.com/CourtHive/competition-factory-server/commit/a76075cab10561245cddd5f87417a1401843a5fd))

## [2.7.0](https://github.com/CourtHive/competition-factory-server/compare/v2.6.0...v2.7.0) (2026-05-25)


### Features

* **auth:** passwordless magic-link login ([142ca51](https://github.com/CourtHive/competition-factory-server/commit/142ca51bebae2dbceeae1766a1eb34158e88b3ab))

## [2.6.0](https://github.com/CourtHive/competition-factory-server/compare/v2.5.2...v2.6.0) (2026-05-25)


### Features

* **auth:** rotating refresh tokens for long-lived sessions ([4180e61](https://github.com/CourtHive/competition-factory-server/commit/4180e61b2cb07739e3c94f25690229e5666d0d6b))
* **fonts:** host PDF font catalog + binaries for Latin-2 support ([#702](https://github.com/CourtHive/competition-factory-server/issues/702)) ([939af8a](https://github.com/CourtHive/competition-factory-server/commit/939af8adf399e53453b28d334d7767080a423948))

## [2.5.2](https://github.com/CourtHive/competition-factory-server/compare/v2.5.1...v2.5.2) (2026-05-24)


### Bug Fixes

* **admin:** dark-mode delete modal + drive footer buttons via cModal setButtonState ([364abda](https://github.com/CourtHive/competition-factory-server/commit/364abda4c570d97b0ed6197698e95c8dc6734079))

## [2.5.1](https://github.com/CourtHive/competition-factory-server/compare/v2.5.0...v2.5.1) (2026-05-24)


### Bug Fixes

* **admin-client:** keep unauthenticated /admin landing; add e2e role-routing ([6000519](https://github.com/CourtHive/competition-factory-server/commit/60005195310a511292125d4eca9d968b664fef96))
* **admin-client:** keep unauthenticated /admin landing; add e2e role-routing matrix ([8ce1958](https://github.com/CourtHive/competition-factory-server/commit/8ce195867b8e5487ce61c0dce1e0b98a8a562a36))

## [2.5.0](https://github.com/CourtHive/competition-factory-server/compare/v2.4.0...v2.5.0) (2026-05-24)


### Features

* **auth:** provisioner-managed providers + scope /admin to real admins ([a5235f4](https://github.com/CourtHive/competition-factory-server/commit/a5235f4609606c03483fcc35b3cce821199a70b7))
* **auth:** provisioner-managed providers + scope /admin to real admins ([af50563](https://github.com/CourtHive/competition-factory-server/commit/af50563ed7b9070243e9fdb09e4ef5e9be79fad8))
* **providers:** admin-issued, provider-scoped API keys ([65576e8](https://github.com/CourtHive/competition-factory-server/commit/65576e83a4825731777fc2aec1755ad4920f5176))
* **providers:** admin-issued, provider-scoped API keys ([8ac75cc](https://github.com/CourtHive/competition-factory-server/commit/8ac75cc9d22c01173310bc32bbb3510efc9fa81f))
* **swagger:** gate /api docs by CFS account role ([a14da5c](https://github.com/CourtHive/competition-factory-server/commit/a14da5cfa61cbf5a7481e9dbf3fc6629e7b2c8d9))
* **swagger:** gate /api docs by CFS account role, not a shared secret ([668bd14](https://github.com/CourtHive/competition-factory-server/commit/668bd1462e8bfaa551e46c5d931fc081512b8bc5))
* **swagger:** gate /api explorer + spec behind Basic auth in production ([da20516](https://github.com/CourtHive/competition-factory-server/commit/da20516d291d9c37d15eeb885f57403dcdcf3160))
* **swagger:** gate /api explorer + spec behind Basic auth in production ([0f05af0](https://github.com/CourtHive/competition-factory-server/commit/0f05af06d4d78965ff4f76249536b8daaa65219a))
* **swagger:** gate /api on shared-DB hosts (SWAGGER_REQUIRE_AUTH) ([be169cb](https://github.com/CourtHive/competition-factory-server/commit/be169cba5d083fe001ec3645a20c89fe0d80c1c0))
* **swagger:** gate /api on shared-DB hosts via SWAGGER_REQUIRE_AUTH ([75a5b9d](https://github.com/CourtHive/competition-factory-server/commit/75a5b9d51864a692a7022e263d0042ed8706a823))


### Bug Fixes

* **admin-client:** dark-mode contact-email banner + modal padding ([b8ff8be](https://github.com/CourtHive/competition-factory-server/commit/b8ff8be3c4db9095ef236d082151cd177ad1fab6))
* **auth:** align SSO session lifetime with direct login ([be115d1](https://github.com/CourtHive/competition-factory-server/commit/be115d11129484c54f2047d4f33835ff22a2e921))
* **auth:** align SSO session lifetime with direct login ([e690cd4](https://github.com/CourtHive/competition-factory-server/commit/e690cd43d99feaf63a736ac4089d7e9486c91296))
* **factory:** make checkUser multi-provider aware ([8708d1d](https://github.com/CourtHive/competition-factory-server/commit/8708d1d7388ac86ca7e7cf422d96a3cb0d7afb7d))
* provider-scoped tournament delete safeguards (authz, archive, end-date guard, calendar detach) ([c1343ea](https://github.com/CourtHive/competition-factory-server/commit/c1343ead096a54396ef9240db549740bff332ce2))
* **storage:** provider-scope + archive + end-date guard on tournament delete ([740541e](https://github.com/CourtHive/competition-factory-server/commit/740541ed8817e2a6c27bd95a748e78599618dc82))


### Documentation

* document provider/provisioner API keys + Swagger; sunset LevelDB ([5d39f37](https://github.com/CourtHive/competition-factory-server/commit/5d39f377a3f3f68aef8b1b91d6c23ba3ec1c968d))
* provider/provisioner API keys + Swagger; sunset LevelDB ([8a9c221](https://github.com/CourtHive/competition-factory-server/commit/8a9c221114e4cc071cfa76a7643685e48de3df8c))
* **swagger:** clarify Authorize button vs page login ([ec9b9ce](https://github.com/CourtHive/competition-factory-server/commit/ec9b9ce670cd6556b4b0ea9d7e0601abb5cc90f4))
* **swagger:** explain the Authorize button vs the page login ([e9c944f](https://github.com/CourtHive/competition-factory-server/commit/e9c944f0495643a7e26720b1fe51817964431fca))

## [2.4.0](https://github.com/CourtHive/competition-factory-server/compare/v2.3.0...v2.4.0) (2026-05-22)


### Features

* **account:** admin-create-user emails the new user (Phase B4) ([ba010f6](https://github.com/CourtHive/competition-factory-server/commit/ba010f612eb0409550f5156918fe0c4cff035079))
* **account:** contact-email + verification flow (Phase B2) ([15dc9a0](https://github.com/CourtHive/competition-factory-server/commit/15dc9a0cb608c9203a5a7342691296d8458af97e))
* **account:** contact-email + verification flow (Phase B2) ([bfbb6c5](https://github.com/CourtHive/competition-factory-server/commit/bfbb6c50ffd5718f5b629fb0fc1bf3cd044a361d))
* **account:** module boundary + EmailService skeleton (Phase B1) ([1fc5c88](https://github.com/CourtHive/competition-factory-server/commit/1fc5c88c3c0f6a5637ef1e7021904638d681bf65))
* **account:** module boundary + EmailService skeleton (Phase B1) ([bbb1dec](https://github.com/CourtHive/competition-factory-server/commit/bbb1dec9cbcd084a45275f267e075bed4077193e))
* **account:** password reset via link-token + confirmation email (Phase B3) ([b7c2229](https://github.com/CourtHive/competition-factory-server/commit/b7c222988771faa3c6222ba2877153da5fb20368))
* **account:** password reset via link-token + confirmation email (Phase B3) ([ce069ef](https://github.com/CourtHive/competition-factory-server/commit/ce069ef24c723909f90b4f65a772a04751430ef7))
* **audit:** wire AuditService into TmxGateway socket path ([a20d28b](https://github.com/CourtHive/competition-factory-server/commit/a20d28bd338ea56236ca466c5f5ca0e9cc272f9a))
* **audit:** wire AuditService into TmxGateway socket path ([a3422c9](https://github.com/CourtHive/competition-factory-server/commit/a3422c92195d62b0c686352621bea51945302efc))
* **auth:** admin-create-user direct flow with first-login password change ([02f76e4](https://github.com/CourtHive/competition-factory-server/commit/02f76e4e5941ab6bc8a2ab3545083cadf677dd0b))
* **auth:** admin-create-user direct flow with first-login password change ([f66ef0e](https://github.com/CourtHive/competition-factory-server/commit/f66ef0e285bce2a657b5c5eaaf6e4cce0d1db360))
* **providers:** archive + delete + revive (Plan A) ([108b044](https://github.com/CourtHive/competition-factory-server/commit/108b04429bc25c36ddb530532241bbddcec5cb56))
* **providers:** archive + delete + revive (Plan A) ([69878d3](https://github.com/CourtHive/competition-factory-server/commit/69878d3f8446affe2ba80c0a547522ca96cdecfb))


### Bug Fixes

* **admin-client:** bump notification font-size from 0.9rem to 1rem ([7d4cc89](https://github.com/CourtHive/competition-factory-server/commit/7d4cc898c63e6f44126682dc2c9101ece7c98603))
* **admin-client:** satisfies on BUILTIN_POLICIES so check-types passes ([b03a1ec](https://github.com/CourtHive/competition-factory-server/commit/b03a1ecf53876e4a993d08e14d721309582deb5e))
* **audit:** don't fall back to email when stamping userId in TmxGateway ([54ba0fa](https://github.com/CourtHive/competition-factory-server/commit/54ba0fa1da3d4dd0641f97b6a66c8889243185b7))

## [2.3.0](https://github.com/CourtHive/competition-factory-server/compare/v2.2.0...v2.3.0) (2026-05-21)


### Features

* **admin:** Users column shows all providers + remove from provider on detail pane ([4856148](https://github.com/CourtHive/competition-factory-server/commit/485614843cd864fe0e66f8761e0ba24340bd3b7b))
* **auth:** multi-provider session context (Phase 1 — CFS) ([2d30ee5](https://github.com/CourtHive/competition-factory-server/commit/2d30ee5c6811d73884c39f0b4978a96cafc3216d))
* **policies:** add delivery endpoints + service + validator ([b071403](https://github.com/CourtHive/competition-factory-server/commit/b071403d6c3a285d2022704dd64e8a9dadb41921))
* **policies:** add IPolicyStorage + Postgres impl + migration 024 ([cf79da8](https://github.com/CourtHive/competition-factory-server/commit/cf79da8b9933a893dcf5be29d136b41879d5f6b6))
* **policies:** add seed loader + generation script ([7227ee9](https://github.com/CourtHive/competition-factory-server/commit/7227ee9b9bb8782e6c3f00c802922fbae5f4d511))
* **policies:** hydrate factory engine registry from POLICY_STORAGE ([30ec6f6](https://github.com/CourtHive/competition-factory-server/commit/30ec6f669c5b0d8f77fa775318140326e4865310))
* **policies:** seed global ranking-points policies ([51dab16](https://github.com/CourtHive/competition-factory-server/commit/51dab16e4c66831593a353f3b39cadd9ca1f1f7e))


### Bug Fixes

* **admin-client:** guard policy fixtures removed in factory 4.0.0 ([827077b](https://github.com/CourtHive/competition-factory-server/commit/827077b5b1bc9c819a131f5d20bd6eb051f62642))
* **admin:** dark-mode-readable API key modal + stabilise pnpm v11 config ([40c2550](https://github.com/CourtHive/competition-factory-server/commit/40c2550be6846a95d47a6d0fe7cb54895a7d14c6))
* **admin:** surface multi-provider associations in providers panel ([b7241cc](https://github.com/CourtHive/competition-factory-server/commit/b7241ccf6182a8d699e4d95e30e16ad221da4303))
* **auth:** provisioner inherits provider access for impersonation ([02e23e3](https://github.com/CourtHive/competition-factory-server/commit/02e23e3e6e26b4991370208e627ce09fec8d60d4))
* **cache:** invalidate ged|... on PUBLISH_EVENT instead of seeding wrong shape ([c6701ad](https://github.com/CourtHive/competition-factory-server/commit/c6701ad12945f530b62d260559a6623cbea9c731))
* **deps:** update dependency tods-competition-factory to v4.0.0 ([5bf7c71](https://github.com/CourtHive/competition-factory-server/commit/5bf7c71f40e85972e9aeda7fc50dee558d07cdce))
* **factory:** wire userContext through fetch/save/generate ([df5ad02](https://github.com/CourtHive/competition-factory-server/commit/df5ad029eaad464bd7eb4dbf08621373b8a39678))
* **policies:** mark /policies/catalog @Public so anon callers reach it ([a9fffe8](https://github.com/CourtHive/competition-factory-server/commit/a9fffe85b219c99b9aa61a709f9d869376f84cab))
* **provisioner:** scope provider listing + tighten providers panel UI ([17c777b](https://github.com/CourtHive/competition-factory-server/commit/17c777bc07e7f71bb67fadf3819d6f10c2b09123))


### Documentation

* **policies:** seeds/policies/README.md ([0a84775](https://github.com/CourtHive/competition-factory-server/commit/0a847758caa25cd26f7c9cacc5f2664887d73711))

## [2.2.0](https://github.com/CourtHive/competition-factory-server/compare/v2.1.0...v2.2.0) (2026-05-18)


### Features

* **i18n:** make /i18n/manifest + /i18n/locales/:code public ([d02fdd0](https://github.com/CourtHive/competition-factory-server/commit/d02fdd0db7f7c2ec75d4373dfb3ebdbd5666be0c))


### Bug Fixes

* **admin-client:** white-on-light button contrast + clearable search inputs ([de69c4e](https://github.com/CourtHive/competition-factory-server/commit/de69c4e328d86dd2f0a9c431a451b9a729234803))
* **cors:** expose ETag header so TMX i18n cache populates ([13606b1](https://github.com/CourtHive/competition-factory-server/commit/13606b16d9e6a3eb790cf501de3d9eb22a05fb1a))


### Documentation

* **migrations:** annotate 020/021/022 with AFFECTS headers ([263561d](https://github.com/CourtHive/competition-factory-server/commit/263561d7ddf35cd5ffdde5cc0ff45f9103feaba5))

## [2.1.0](https://github.com/CourtHive/competition-factory-server/compare/v2.0.2...v2.1.0) (2026-05-16)


### Features

* **admin-client:** settings redesign + templates + policies catalogs ([#605](https://github.com/CourtHive/competition-factory-server/issues/605)) ([09b57ee](https://github.com/CourtHive/competition-factory-server/commit/09b57ee5f652fd18ce24fa9d845a83b592b4590d))
* **admin:** boot-time version + build banner in browser console ([1994f9d](https://github.com/CourtHive/competition-factory-server/commit/1994f9dbe8d3fc849c3ee43bb635a5c0fe4b2fe7))
* **admin:** invite UI handles existing-email branch + providerRole picker ([2a9457e](https://github.com/CourtHive/competition-factory-server/commit/2a9457e0f55ebb943e615fe9e886d7e4e7c10603))
* **admin:** multi-provider associations panel on Edit User modal ([f3fff3d](https://github.com/CourtHive/competition-factory-server/commit/f3fff3d15bcb440a64ca871a469e36d4e33fee9f))
* **auth:** provider admin implies tournament delete ([7284ff5](https://github.com/CourtHive/competition-factory-server/commit/7284ff571052616887f34cf0d3b5134015271cf8))
* **auth:** provider-scoped admin reset + self-service change-password ([b49d044](https://github.com/CourtHive/competition-factory-server/commit/b49d044aacdd7066a39f264270bae9bf0ac420ae))
* **auth:** provider-scoped admin reset + self-service change-password ([e402aee](https://github.com/CourtHive/competition-factory-server/commit/e402aee07cdbd7146dd3f529ea665a0ce8d2b126))
* **errors:** propagate factory error context through REST + WS boundaries ([7e62ca7](https://github.com/CourtHive/competition-factory-server/commit/7e62ca7838a045a61a811a21a8ebbe3ed07e2f64))
* **i18n:** add CFS i18n module — manifest + locale endpoints ([1350771](https://github.com/CourtHive/competition-factory-server/commit/135077178edab22e038ec7ea06579b3f3cd01c0a))
* **i18n:** add POST /admin/i18n/refresh for hot-reload from disk ([b97d1d4](https://github.com/CourtHive/competition-factory-server/commit/b97d1d4f27a7f7074645cf8cf4530eaca5c6a6ce))
* **privacy:** provider-owned participantPrivacy + admin-client UI ([7e6dcdd](https://github.com/CourtHive/competition-factory-server/commit/7e6dcdd61f8467792c26bfa516e1a713e4a3bc42))
* **projectors:** matchup-finalized consumer for score-relay (Phase 3 slice 6) ([2cf2e26](https://github.com/CourtHive/competition-factory-server/commit/2cf2e261a30fd0c83c37e300f0bbb01f35c57eb4))
* **provider-config:** add printPolicies to ProviderPolicyDefaults ([c8349b8](https://github.com/CourtHive/competition-factory-server/commit/c8349b81a6a289df1769ee9c30aef47769ac5cb1))
* **provider-config:** consume @courthive/provider-config + executionQueue gating ([d7779ac](https://github.com/CourtHive/competition-factory-server/commit/d7779acefd4c8651300490924e30725f44e399b1))
* **providers:** granular participantPrivacy cap + getParticipants relaxation ([ed4bfa8](https://github.com/CourtHive/competition-factory-server/commit/ed4bfa8af5604282b7e219de7c116307e3cd0378))
* **provisioner:** user-provider association REST endpoints + invite-existing-email ([af74438](https://github.com/CourtHive/competition-factory-server/commit/af74438e8b7dc8294f84a90e05aca3aae0057e08))
* **rankings-webhook:** add CFS outbound webhook to courthive-rankings ([3ae08f9](https://github.com/CourtHive/competition-factory-server/commit/3ae08f9e32b82fc9c60eeeedd7e42d22ec393273))


### Bug Fixes

* **admin-client:** approve esbuild build script ([9655fb4](https://github.com/CourtHive/competition-factory-server/commit/9655fb4a39b4f37983b9364452be40a112644ac4))
* **admin:** pre-sort providers + users by lastAccess before Tabulator ([31ede5d](https://github.com/CourtHive/competition-factory-server/commit/31ede5d2bc8dcbb68656bf6dc47d69f7a69876ea))
* **admin:** re-apply lastAccess sort on tableBuilt ([ad3886c](https://github.com/CourtHive/competition-factory-server/commit/ad3886ceeb24955914aed8da7cdcbb25e3cb3de7))
* **admin:** rip out Tabulator initialSort — let pre-sorted data win ([57a8af3](https://github.com/CourtHive/competition-factory-server/commit/57a8af3b303779e5fad4d361eec8b59f348b7937))
* **admin:** show provider name (not UUID) in Edit User typeAhead ([b986f68](https://github.com/CourtHive/competition-factory-server/commit/b986f687d2cd361e7c8307a35b42ed10bfdf93af))
* **audit-worker:** replace axios with native fetch to stop Socket listener leak ([5e9bc81](https://github.com/CourtHive/competition-factory-server/commit/5e9bc8190a953527459193dfb3e3c82ea51b3ee1))
* pnpm 11 install — kebab-case .npmrc + ignoredBuiltDependencies ([0b48b74](https://github.com/CourtHive/competition-factory-server/commit/0b48b743ce1e2ad49c77f9f56f29405f7a5deb06))
* **sub-packages:** add pnpm.onlyBuiltDependencies to admin-client + audit-worker ([70c094d](https://github.com/CourtHive/competition-factory-server/commit/70c094da9f6c0ae65e67279ae42d8c33afd1c8d4))
* **sub-packages:** give admin-client + audit-worker their own .npmrc + workspace.yaml ([f383a03](https://github.com/CourtHive/competition-factory-server/commit/f383a033864c5c8b7eb39a7544d8dba5cabb1397))
* **test:** give each spec a unique tournamentId to stop parallel-worker races ([1925ec1](https://github.com/CourtHive/competition-factory-server/commit/1925ec1f40cb360b321c12dc4f894b80900a3679))
* **tests:** eliminate jest worker force-exit residual from CFS suite ([183cf24](https://github.com/CourtHive/competition-factory-server/commit/183cf246ad77c4e22c3fafa93ff981cab1a0ef4f))
* **test:** wire onModuleDestroy for PG_POOL, Keyv, and audit-prune timer ([5c3edfa](https://github.com/CourtHive/competition-factory-server/commit/5c3edfaaf3c1a8b4943b9065706a5b6644a0a1ca))
* **users:** normalize email to lowercase for case-insensitive auth ([cef5bc8](https://github.com/CourtHive/competition-factory-server/commit/cef5bc874f4d4e44a81a1c2ea5add21660fb85a2))


### Documentation

* **migrations:** document the -- AFFECTS: header convention ([f3a29e8](https://github.com/CourtHive/competition-factory-server/commit/f3a29e87ac963d533ab83c13e4c8d1d8d6e57042))
