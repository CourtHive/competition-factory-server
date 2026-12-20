# Tournament profiles

A tournament profile (CFS hive scale program item 3.1) describes one tournament: its size, events, draws,
matchUps, courts and schedule, the load it has produced (the `tournament_load_profile` rollup, migration 043) and
the load it is predicted to produce at its peak. Each profile ends with a placement recommendation. The builder
recommends and never places. An administrator approves a recommendation by writing a placement override row
(migration 074, `src/scripts/routing/placement.mjs`).

The model is in `tournamentProfile.ts`, and the rebuilds and storage are in `tournament-profile.service.ts`.
Profiles are stored one row per tournament in `tournament_profile` (migration 082).

## Fields

| field                                      | meaning                                                                                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordBytes`                              | the serialised size of the stored record                                                                                                                                                  |
| `events`, `draws`, `venues`, `courts`      | counts from the record                                                                                                                                                                    |
| `matchUps`                                 | `total`, `completed`, `remaining` and `scheduled`. BYEs are not counted. Round robin groups and team ties' line matchUps are                                                              |
| `scheduledByDay`, `peakDay`                | for each scheduled day, the matchUps scheduled, those remaining, and the courts in use (distinct assigned courts plus scheduled matchUps without a court, capped at the courts available) |
| `expectedConcurrentScorers`, `scorerBasis` | the courts in use on the peak day (`schedule`). With no schedule, the courts (`courts`). With no courts, one desk (`desk`). With nothing left to score, zero (`none`)                     |
| `observed`                                 | the rollup over the trailing window (default 7 days): mutations, the busiest hour, the mean and maximum time under the lock, and the largest record saved                                 |
| `lifecycleClass`                           | `lifecycleClass.ts` at the time the profile was built                                                                                                                                     |
| `prediction`                               | the time a score holds the lock, the scores per second at peak, lock utilisation, CPU share, the time a score waits for the lock, and the predicted ack                                   |
| `recommendation`                           | `kind` (`none`, `premium` or `lock-bound`), `pool` (`premium` or null) and the reasons                                                                                                    |

## The prediction

Every mutation of a tournament runs under that tournament's lock, so its scores are served one at a time. The lock is
modelled as a closed queue. The scorers are the clients, each sending a score some time after its last ack (two a
minute by default, which is point-by-point tennis). The lock is the single server, holding each score for `lockHoldMs`.

`lockHoldMs` comes from the observed mean once the rollup has at least 20 mutations. Until then it comes from the
record's size, using the Hecaton stringify-and-save curve for whole-record saves (70, 386 and 571 ms at 200 KB, 1 MB
and 2 MB). The CPU share equals the lock utilisation. This is an upper bound, because the wait on Postgres during a
save is counted as CPU. The CPU share is also the tournament's weight for bounded-load placement (routing design
§4.3).

## The recommendation

1. If nothing remains to be scored, the recommendation is `none`.
2. If the predicted ack is at least 1000 ms, or the lock is at least 70% busy and a score waits at least as long as
   it holds the lock, the recommendation is `lock-bound`, with no pool. The scorers are queueing on the tournament's
   own lock, and a dedicated process does not shorten that queue. Hecaton measured p99 ≈1.5 s for a hot tournament
   on a shared process and on a dedicated one alike. The remedy is less time under the lock per score (sharded and
   partial saves, a smaller record) or fewer concurrent writers. A premium placement would only protect the other
   tournaments on the process.
3. If the CPU share is at least 25% of one process, the recommendation is `premium`, because the tournament would
   crowd the other tournaments on a shared process.
4. Otherwise the recommendation is `none`.

When the observed busiest hour implies a higher utilisation than the prediction, the observed figure is used, and the
reasons say so.

## When profiles are rebuilt

The builder is off by default. It runs only when `LOAD_PROFILE_BUILDER_ENABLED=true`. When it is off, no trigger is
noted, no timer runs and nothing is written.

When it is on, each committed mutation is checked after its save with one lookup per method and one size comparison.
It is never checked on a refused or failed save. The following changes mark a tournament's profile stale:

- dates: tournament and event dates
- draws: draws and events added, deleted, reset or pruned
- entries: entries, pairs and participants
- schedule: venues, courts, court availability, bulk scheduling and court assignments
- size: a change of at least 25% and 50 KB from the size at the last profile, or from the first save this process
  saw. The bytes of a partial shard save are ignored, because they are not the record's size.

Scores never mark a profile stale. A stale profile is rebuilt on the builder's own timer, off the tournament lock,
once the tournament has had no new trigger for `LOAD_PROFILE_BUILDER_DEBOUNCE_MS` (default 60 s). A tournament that
keeps changing is still rebuilt `LOAD_PROFILE_BUILDER_MAX_WAIT_MS` (default 10 min) after its first trigger. At most
four profiles are rebuilt every 5 s, one at a time. At most 1000 tournaments wait at once, and further triggers are
dropped and counted. A rebuild reads the record through the storage facade, as every reader does. A sharded
tournament's rows are placed in the server, and nothing is combined in Postgres.

## Admin routes (super-admin)

- `GET /admin/load-profile/recommendations?kind=premium|lock-bound&limit=50` lists the tournaments with a
  recommendation, heaviest first. Each row shows the placement override already written under the tournament's own
  id. A linked group's row is under its group key.
- `GET /admin/load-profile/profile/:tournamentId` returns the stored profile. With `?compute=true` it builds a profile
  now and returns it without storing it.
- `POST /admin/load-profile/profile/:tournamentId/regenerate` rebuilds the profile and stores it. It is refused while
  the builder is off.
- `GET /admin/load-profile/status` includes `profileBuilder`: pending rebuilds, rebuilds done, failures and dropped
  triggers.

## Printing profiles for a set of tournaments

`src/scripts/profiles/tournament-profiles.mjs` prints profiles from the database named by `.env`. Run `pnpm build`
first. It is read-only unless `--save` is given.

```sh
node src/scripts/profiles/tournament-profiles.mjs <tournamentId> ...
node src/scripts/profiles/tournament-profiles.mjs --file corpus-ids.txt
node src/scripts/profiles/tournament-profiles.mjs --all --limit 200 --json
node src/scripts/profiles/tournament-profiles.mjs --file corpus-ids.txt --scores-per-court-per-minute 600
```

The Hecaton rig scores in a closed loop, far faster than two a minute per court. To compare a prediction with a rig
run, pass the rig's rate with `--scores-per-court-per-minute`.
