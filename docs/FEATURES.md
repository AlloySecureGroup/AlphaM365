# Input features

The network has **27 inputs**. In the FT-Transformer each input becomes one **token** (token `i + 1`; token 0 is [CLS]). Index `i` below is input `x_i`, column `F + i` on the Excel `Input` sheet, and position `i` in `src/features.js FEATURES`. Train mean and std (used for standardization) are in [WEIGHTS.md](WEIGHTS.md).

## Encoding rules

| Rule | Why |
|---|---|
| Raw identifiers (IP, user agent, device id, country) are **never** fed directly | They have huge cardinality and do not generalize between users. They are converted to *novelty relative to this user* instead, which is what an analyst actually reasons about. |
| History uses only the user's earlier **successful** logins | An attacker's 40 failed attempts must not "teach" the baseline that their IP is normal. |
| History is updated **after** computing the current record's features | No leakage of the record into its own baseline. |
| Hour of day is encoded as `sin` and `cos` of `2 pi hour / 24` | 23:00 and 00:00 are neighbours on a circle, not 23 units apart. |
| Counts and speeds use `log1p`, then are clipped | Heavy tailed values (a 40 attempt spray) would otherwise dominate. |
| Binary flags are 0/1 | Then all inputs are standardized `(x - mean) / std` with training set statistics. |
| Missing enrichment is an explicit feature (`geo_unknown`) | Lets the net tell "location missing" from "location normal". |
| **Cold start:** novelty features are 0 until the user has 5 prior successful logins | Every login of a brand new user would otherwise look "new". Similar to the learning period Defender for Cloud Apps applies to new users. Cold start rows are flagged in the app. |

## Feature reference

### Time (0 to 3)

| # | Feature | Definition | UAL source | Rationale |
|---|---|---|---|---|
| 0 | `hour_sin` | `sin(2 pi h / 24)`, `h` = local hour (UTC offset set in the app) | `AuditData.CreationTime` (UTC, no `Z`) | Cyclical time of day |
| 1 | `hour_cos` | `cos(2 pi h / 24)` | same | Pairs with `hour_sin` |
| 2 | `is_weekend` | 1 on local Saturday / Sunday | same | Weak signal on its own; research found AiTM kits mostly operate on weekdays |
| 3 | `hour_rarity` | `1 - share of prior successful logins within +/- 1 hour of this hour` | same | Per user "off hours", instead of a global 9 to 5 assumption |

### Authentication outcome (4 to 10)

UAL records each step of a sign-in separately. The outcome is in `ErrorNumber` (an AADSTS code, 0 = success), not in `ResultStatus`, which only says the event was logged.

| # | Feature | Definition | UAL source | Rationale |
|---|---|---|---|---|
| 4 | `login_failed` | `ErrorNumber` not 0 and not a benign interrupt, or `Operation = UserLoginFailed` | `Operation`, `ErrorNumber` | Interrupts (50140 KMSI, 50074/50076 MFA required, 50199 confirmation, 50125, 50158, 81010/81012) are normal flow steps, not failures |
| 5 | `err_bad_credential` | `ErrorNumber` in 50126, 50034, 50020, 50056 or `LogonError` InvalidUserNameOrPassword / UserAccountNotFound | `ErrorNumber`, `LogonError` | Password guessing and spraying |
| 6 | `err_lockout` | `ErrorNumber` 50053 | `ErrorNumber` | Smart lockout or sign-in from an IP Microsoft flags as malicious |
| 7 | `err_mfa_failed` | `ErrorNumber` 500121 | `ErrorNumber` | MFA denied or not completed (UAL cannot tell denial from timeout) |
| 8 | `mfa_interrupt` | `ErrorNumber` 50074, 50076, 50072, 50079 | `ErrorNumber` | An MFA prompt was triggered |
| 9 | `mfa_completed` | Success with `RequestType` `SAS:EndAuth` / `SAS:ProcessAuth`, or success in an `InterSystemsId` group that had an MFA interrupt | `ExtendedProperties.RequestType`, `InterSystemsId` | UAL has no "MFA satisfied" flag; this is the documented inference. Note AiTM attacks also show completed MFA, so this lowers risk only in combination with other signals |
| 10 | `ca_blocked` | `ErrorNumber` 53003 family | `ErrorNumber` | Conditional Access block: **the password was correct** (Huntress), so credentials may be compromised |

### Client and protocol (11 to 13)

| # | Feature | Definition | UAL source | Rationale |
|---|---|---|---|---|
| 11 | `legacy_auth` | UA matches BAV2ROPC, CBAInPROD, IMAP, POP, SMTP, ActiveSync, Office 2013 or older | `ExtendedProperties.UserAgent` | Legacy / basic auth cannot do MFA; Elastic flags successful BAV2ROPC logins |
| 12 | `device_code_flow` | `RequestType = Cmsi:Cmsi`, or `ApplicationId` = Microsoft Authentication Broker `29d9ed98-a469-4536-ade2-f981bc1d605e` / VS Code `aebc6443-996d-45c2-90f0-388ff96faa56` from a device without an Id | `RequestType`, `ApplicationId`, `DeviceProperties.Id` | Device code phishing (Storm-2372 style campaigns, 2025) |
| 13 | `ua_scripted` | Empty UA, or UA is an HTTP library / tool: axios, node-fetch, undici, bare `node`, python-requests, aiohttp, Go-http-client, go-resty, okhttp, curl, PowerShell, azsdk-python, ... | `ExtendedProperties.UserAgent` | Proofpoint and Huntress tie these UAs to AiTM relays and spraying |

### Device (14 to 16)

| # | Feature | Definition | UAL source | Rationale |
|---|---|---|---|---|
| 14 | `device_unregistered` | No `DeviceProperties.Id` | `DeviceProperties` | Corporate devices are Entra registered or joined |
| 15 | `device_unmanaged` | Neither `IsCompliant` nor `IsCompliantAndManaged` is True, and no `TrustType` | `DeviceProperties` | Verify flag semantics in your tenant (a reported inversion exists) |
| 16 | `device_new` | Device Id (or `OS|BrowserType` when there is no Id) not in prior successful logins | `DeviceProperties.Id`, `OS`, `BrowserType` | New device for this user |

### Network and location (17 to 22)

| # | Feature | Definition | Source | Rationale |
|---|---|---|---|---|
| 17 | `ip_prefix_new` | IPv4 /24 (IPv6 /48) not in prior successful logins | `ActorIpAddress`, fallback `ClientIP` | Prefix rather than exact IP tolerates DHCP churn |
| 18 | `country_new` | Country not in prior successful logins | IP enrichment | |
| 19 | `ip_anonymizer` | Enrichment says hosting/datacenter, VPN or Tor, or ASN org matches the hosting list in `geo.js` | IP enrichment | Huntress: under 1% of benign logins but about 75% of account takeovers come from VPNs; Proofpoint lists hosting providers used by AiTM kits |
| 20 | `geo_unknown` | No country or coordinates for the IP | IP enrichment | Missing data indicator |
| 21 | `travel_speed_log` | `log1p(km/h)` from the previous successful login with coordinates; distance below 100 km counts as 0; capped at 20,000 km/h | IP enrichment lat/lon, `CreationTime` | Continuous version of impossible travel |
| 22 | `impossible_travel` | Speed over 800 km/h **and** distance over 500 km | derived | Thresholds from Elastic's prebuilt rule; no vendor publishes an official cutoff |

### Velocity and sequence (23 to 26)

| # | Feature | Definition | Source | Rationale |
|---|---|---|---|---|
| 23 | `failures_60m_log` | `log1p(failed records for the user in the previous 60 minutes)`, capped at 200 | `ErrorNumber` sequence | Brute force and spraying against this account |
| 24 | `distinct_ips_24h_log` | `log1p(distinct other IPs in the previous 24 hours)` | `ActorIpAddress` | IP rotation |
| 25 | `mfa_challenges_10m_log` | `log1p(MFA interrupts + MFA failures in previous 10 minutes)` | `ErrorNumber` | MFA fatigue proxy (UAL cannot see push denials directly) |
| 26 | `session_multi_ip` | Same `SessionId` seen from a different IP in 24 hours, or another success from a different /24 within 5 minutes | `DeviceProperties.SessionId`, `ActorIpAddress` | AiTM / token replay: Splunk (SessionId across IPs), Expel (two MFA satisfied logins from different IPs within seconds) |

## Human readable reasons

Alongside the network, `features.js` emits plain language reasons (for example "Impossible travel: 7712 km at 9254 km/h", "Scripted user agent: axios/1.7.7"). They are shown in the **Why** column. They are not used by the network; they help analysts check its reasoning.

## Adding a feature

1. Add an entry to `FEATURES` in `src/features.js` and compute `f.<name>` in `extract()`.
2. Retrain (`node training/train.js`). The number of tokens (and the MLP input width) follows `N_FEATURES` automatically.
3. Regenerate the example features and workbook (`node training/export_features.js`, `node training/build.js`, `python3 training/export_excel.py`).
