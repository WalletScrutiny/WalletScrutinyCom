# VSRA: build alerts, fixes and publishing

VSRA (Verification Script Regressions Automation) is how a failing or regressing build on the Automated Build Server (ABS) reaches someone who fixes it. ABS posts an alert to the Buzz Reproducible-Builds channel, tagging Carol. Carol finds the cause, fixes or writes the script, and publishes the result. This page says what each alert means, what gets posted on every publish, and how script changes are recorded.

How ABS decides to alert is in [`external/build_server/README.md`](../external/build_server/README.md), "Regression alerts to Buzz" and the sections after it.

## Who does what

- ABS: builds, publishes the verdicts it can, alerts on the rest.
- Carol: answers each alert in its thread with the cause and the next step.
- Danny: gives the go before Carol changes a script or publishes, except for Class A fixes.
- Bob: reviews Class B changes before publish and Class A fixes within a day after, or when Danny asks.
- Carol: publishes with her own verifier key, then posts the publish notice.
- Luis Miguel: anything on the server itself (ABS code, config, deploys).

Which fixes Carol may finish and publish without Danny's go (Class A), and which need his go or stop her, is in [`vsra-automatic-fix-criteria.md`](vsra-automatic-fix-criteria.md). Carol reads it from master on every alert.

## Alert triage

The first line of an alert names its kind.

| Alert | What happened | Check first | Usual outcome |
|---|---|---|---|
| `[regression]` | A newer version got a worse verdict than the one its script was verified on: `ftbfs` or `not_reproducible` after `reproducible`, or `ftbfs` after `not_reproducible`. | The diff of the new run against the base version. Did upstream change, or did the script fall behind? | Script behind: new script version. Upstream change: keep the verdict and say why in the notes. |
| `[skipped signer]` | An APK is signed by a key no script was verified on, so ABS ran nothing. | Who signs it: developer, F-Droid, Play, or someone else. Does a script cover that channel? | Run a script that fits that channel on the APK, or write one, and publish. Once one APK on that signer is verified, ABS takes over. |
| `[outage]` | Three runs in a row hit a package server outage. Nothing was published. | Is the server back? Is it really an outage, or a URL that is gone for good? | Back: delete the `error` row so ABS builds it again. Gone for good: script fix. |
| `[no verdict]` | The script ran to its end three times without writing a verdict. Nothing was published. | The output tail in the alert. Does the script refuse this version on purpose? | On purpose: no action, say so in the thread. Otherwise: script fix. |
| `[no usable result]` | ABS tried every script it had for the build, got no result it could publish, and stopped: time limit, killed, failed before it started, or a result ABS could not publish. The `Why:` line names the last script's reason. | The ABS log for the row named in the alert. Is it the script or ABS? | Script: script fix. ABS: GitLab issue for Luis Miguel. |
| `[upload failed]` | A finished build's recording upload to Blossom kept failing for 6 hours. Nothing is published yet; ABS keeps the result and tries again every round, without a rebuild. | Is Blossom up? The ABS log has the upload errors for the row named in the alert. | Blossom back: ABS publishes by itself and posts a follow-up. If the kept result is gone by then, a `[no usable result]` alert follows. |
| `[relay incomplete]` | ABS skipped its rounds for 6 hours because the relay's answer was incomplete. No build started. | Is the relay answering? A follow-up alert comes when it recovers. | Tell Luis Miguel. No script work. |
| `[build user stuck]` | A build user's reset failed three times. No build of either build user starts. | The failed step named in the alert. | Luis Miguel fixes it on the server. A follow-up alert comes when it clears. |
| `[many waiting]` | One app has 20 or more file sets waiting to be built, over all its versions. An alert only: ABS builds them as usual. | The versions and keys named in the alert. Do they match the app's normal releases? | Normal releases: no action, say so in the thread. Otherwise: tell Danny. |
| `[ios]` (starts with 📱) | An iOS build ended: with a result, or as "iOS build without a result" with the step it stopped at. | Without a result: the step and the Mac run named in the post. The reason is in the ABS log. | Result: no action. Without a result: it is not tried again until its row is deleted or a newer script is published, see [`ios/README.md`](../external/build_server/ios/README.md), "Day to day". |

To build something once more after a fix, delete its `error` row as in the ABS README, "Retry a build the ABS already attempted". A new script version is picked up without deleting anything.

ABS uses Carol's verifications and scripts only for the apps listed for her key in `SCOPED_VERIFIER_APP_IDS` (`external/build_server/config/config.mjs`). For any other app her first publish needs an MR that adds the app to that list. Until it is merged and deployed, ABS ignores the publish and its script.

## Publish notice

Every publish and every script upload gets one post in the Reproducible-Builds channel, by whoever published. It has:

- App and version, and the file or file set it covers.
- The verdict.
- Links to the verification events and the script's file attachment event.
- Script name, version and sha256.
- A short change summary: what changed in the script and why, in a few lines.
- The class of the fix and whose go it was, see [`vsra-automatic-fix-criteria.md`](vsra-automatic-fix-criteria.md).

For example:

```
Bitkit 3.2.0 (android, GitHub APK and Play splits): reproducible
- Verification, GitHub APK: https://walletscrutiny.com/android/to.bitkit/#verificationId=3cac0d70f8f2c7aa3d21bea5d79760e1e5aad3bfbb2849552b45372533b62d08
- Verification, Play splits: https://walletscrutiny.com/android/to.bitkit/#verificationId=5ed05d0a67025eaacb91e5f8b4a468cbea0bcb5fd4528a148bd06d72f6f64419
- Script: bitkit-v0.7.0_build.sh, v0.7.0, sha256 10f1ae60…
- Script events: f659577e0cd283284324610b6e57830dcb6793508848b5d7aaa8cfae364d8932 (GitHub APK), 32e7201d0f6dbdc00fca088af5ce479789f2238332e3a23b127c4388ce5417d9 (Play splits)
- Change: reads BREEZ_API_KEY from the official APK's BuildConfig; three comparison functions shortened.
- Class: B, Danny's go.
```

A script uploaded without a publish gets the same post, with "not published yet" as the verdict.

## Script changelog

Every script change gets a changelog entry, newest on top, in `script-notes/<platform>/<appId>/changelog.md` in Danny's ws-notes. Carol posts the entry with the script; Danny saves it, as ws-notes is not on Carol's machine. Each entry has:

- A heading with the script version and date: `## v0.7.0 — 2026-12-09`.
- The file name, size in bytes and sha256.
- Who changed it, the class of the fix, and whose go it was (`Class A, no go` or `Class B, Danny's go`).
- What changed and why, one bullet per change.
- Which runs showed it works, or "not run yet".

The change summary in the publish notice is the short form of this entry.
