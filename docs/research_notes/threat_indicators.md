# Threat Indicators for Malicious/Suspicious Microsoft 365 Logins in UAL Data (as of late 2026)

Scope: indicators you can compute from Unified Audit Log (UAL) `AzureActiveDirectoryStsLogon` records (Operation `UserLoggedIn` / `UserLoginFailed`; fields such as ClientIP, UserId, ApplicationId, ObjectId, ExtendedProperties.{UserAgent, RequestType, ResultStatusDetail}, DeviceProperties, LogonError/ErrorNumber, SessionId), plus IP enrichment (geo, ASN, VPN/Tor/hosting flags). Labels used below: **M** = strongly malicious, **S** = suspicious (needs context), **B** = usually benign / false-positive source.

Important UAL coverage caveats (affect every feature below):
- The UAL holds only interactive logins. Non-interactive and service-principal sign-ins are missing, so the UAL alone isn't enough for identity investigations: [Microsoft Tech Community "Good UAL Hunting"](https://techcommunity.microsoft.com/blog/microsoft-defender-experts/good-ual-hunting/3718421)
- UAL is weaker than Entra sign-in logs for device code (`authenticationProtocol=deviceCode` is only in Entra logs) and for MFA-failure detail: the UAL can't tell an MFA denial from a timeout: [Splunk](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- UAL `DeviceProperties` compliance flags can be wrong. One report seen in several tenants: `IsCompliant` seems to reflect *managed* and `IsCompliantAndManaged` seems to reflect *compliant*, unlike Entra `deviceDetail`. Microsoft has not answered the thread: [Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/2103534/m365-audit-log-incorrectly-reflects-compliant-mana)

## Impossible travel: speed thresholds and vendor definitions

### Takeaway
Vendors don't publish a single km/h cutoff. Microsoft works at country level, skips neighbouring countries, and uses ML to suppress VPN and cloud egress. The only explicit public threshold found is Elastic's: implied speed above 800 km/h with at least 500 km separation. A reasonable feature is implied speed above about 800-1,000 km/h (commercial-flight speed) with a minimum distance of about 500 km, excluding hosting and VPN IPs.

### Cited Findings
- MDCA definition: two activities from distant locations in less time than travel between them would take, "indicating that a different user is using the same credentials." ML ignores obvious false positives "such as VPNs and locations regularly used by other users in the organization": [MS Learn MDCA anomaly policies](https://learn.microsoft.com/defender-cloud-apps/anomaly-detection-policy)
- MDCA works out locations at country/region level, so two actions in the same country or in neighbouring countries never alert. It also suppresses "activity from cloud providers that don't indicate a physical location": [MS Learn](https://learn.microsoft.com/defender-cloud-apps/anomaly-detection-policy)
- MDCA learns a new user's pattern over 7 days. After that, each session is compared with the past month (times active, IPs, devices, risk scores). Trusted or corporate-tagged IPs on both ends are excluded unless sensitivity is High. Impossible travel, infrequent country, anonymous IP and suspicious IP "don't apply on failed logins and non-interactive logins": [MS Learn](https://learn.microsoft.com/defender-cloud-apps/anomaly-detection-policy)
- Several MDCA anomaly policies were disabled in June 2025 and moved to a "dynamic threat detection model". Anonymous IP was replaced by "Activity from a TOR IP address" and "Anonymous proxy activity". Suspicious IP was replaced by "Successful logon from a suspicious IP address" and "Activity from a password-spray associated IP address": [MS Learn](https://learn.microsoft.com/defender-cloud-apps/anomaly-detection-policy)
- Entra ID Protection has two detections:
  - "Atypical travel" (`unlikelyTravel`, real-time, P2) weighs the time between sign-ins against travel time. At least one of the locations may also be atypical for the user. No numeric threshold is published.
  - "Impossible travel" (`mcasImpossibleTravel`, offline, from MDCA) is the stricter of the two.
 : [MS Learn ID Protection risks](https://learn.microsoft.com/en-us/entra/identity/id-protection/concept-identity-protection-risks)
- Elastic's UAL rule "M365 Identity Login from Impossible Travel Location" just looks for successful UserLoggedIn from two different countries in a short window, with a 15-minute lookback. It excludes several app IDs, including Microsoft Authentication Broker 29d9ed98-…, and RequestTypes `Cmsi:Cmsi`, `Consent:Set`, `Login:reprocess`, `Login:resume`, `MessagePrompt:MessagePrompt` and `SAS:EndAuth`: [Elastic](https://www.elastic.co/guide/en/security/8.19/m365-identity-login-from-impossible-travel-location.html)
- Elastic Security Labs (Tycoon 2FA research) implements impossible travel with `st_distance`: implied speed **> 800 km/h with ≥ 500 km separation**. Geolocation is unreliable for kit IPs, so it recommends enriching with ASN: [Elastic Security Labs](https://www.elastic.co/es/security-labs/threat-command/tycoon-2fa-aitm-detection-engineering)
- Huntress example: Virginia and Delhi logins within 4 hours. The Delhi login came through a Zscaler proxy, which shows how corporate proxies cause false positives: [Huntress](https://www.huntress.com/blog/combating-emerging-microsoft-365-tradecraft-initial-access)

### Inferences
- Feature ideas:
  - `implied_speed_kmh` between consecutive successful logins
  - `distance_km`
  - `prev_ip_is_hosting/vpn`, `curr_ip_is_hosting/vpn`
  - `same_session_id_diff_ip`
  - `countries_bordering` flag
- **B**: either side is a corporate proxy (Zscaler etc.), a mobile carrier, or a cloud egress.
- **S**: speed > 800 km/h and distance > 500 km, both residential IPs.
- **M**: the second IP is hosting/VPN, or it's a new ASN for the user, combined with mailbox activity.
- Since MDCA skips failed and non-interactive logins, a model may want to follow suit, or treat failed-login impossible travel as spray noise.

### Gaps
- No Microsoft-published km/h threshold was found. The 500-1,000 km/h figures in many blogs are community heuristics. Only Elastic's 800 km/h / 500 km is documented.

## AiTM / token theft indicators

### Takeaway
AiTM shows up in UAL as two MFA-satisfied successful logins for the same user from different IPs/ASNs within seconds (proxy, then victim), or as one SessionId shared by several IPs. It often comes with HTTP-library user agents (axios, node-fetch, undici, bare `node`) from datacenter ASNs. Later replay comes from a different ASN, often residential proxy, followed by inbox rules and mailbox recon.

### Cited Findings
- Expel: two consecutive logins to the same account from different IPs, both MFA-satisfied, within about 30 seconds (often a couple of seconds). The first is the AiTM server, the second is the user's real IP. Later attacker logins come from yet another IP. Post-compromise signs:
  - "User registered security info" (new MFA method)
  - MoveToDeletedItems then SoftDelete/HardDelete of the phish
  - Update operations with AttachmentCollection during recon
  - New-InboxRule/Set-InboxRule moving mail to Deleted Items, Archive or RSS Feeds
 : [Expel](https://expel.com/blog/aitm-business-email-compromise-attacks-what-to-watch-for/)
- Splunk UAL hunt "Concurrent sessions": UserLoggedIn grouped by user and SessionId, flagged when more than one source IP shares a SessionId: [Splunk](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- Proofpoint (H2 2024):
  - axios versions 0.21.1, 0.21.4, 1.4.0, 1.6.5, 1.6.8 and 1.7.2-1.7.5 were tied to AiTM.
  - Monthly average success rate was 38%, with 43% of targeted accounts compromised and over 51% of targeted orgs affected.
  - Infrastructure was datacenter hosting: Namecheap, LLC Internet Tehnologii, LLC Baxet, Global Internet Solutions LLC, MT6 LLC. It moved from US proxies to Russia-only proxies.
  - Mostly weekdays, aimed at executives and finance staff.
  - 78% of M365 tenants saw at least one HTTP-client ATO attempt in H2 2024.
 : [Proofpoint](https://www.proofpoint.com/us/blog/threat-insight/http-client-tools-exploitation-account-takeover-attacks?web_view=true)
- Elastic (Tycoon 2FA / device-code kits):
  - Relay tier UAs: bare `node`, `axios/1.15.2`, `node-fetch/1.0`, `undici`.
  - Operator tier: one fixed Firefox-on-Windows UA across all IPs.
  - Relay egress is cloud VPS rotating across several /16s. Operator egress is residential-shaped, several IPs in one /24.
  - Key signal: "two distinct ASNs (one cloud-VPS, one residential-shaped) authenticating as the same user principal within minutes."
  - Operator recon starts about 10-20 minutes after the first token is issued. Automated Graph recon makes 20-30+ calls in 30-60 seconds.
  - An Entra `aiConfirmedSafe` label was seen during relay activity, so filtering on it can hide true positives.
 : [Elastic Security Labs](https://www.elastic.co/es/security-labs/threat-command/tycoon-2fa-aitm-detection-engineering)
- Entra ID Protection risk detections:
  - "Anomalous token" (`anomalousToken`): unusual token lifetime, or use from an unexpected location, app, IP or UA, suggesting replay. Noisy at low/medium risk.
  - "Attacker in the Middle" (user risk, offline, high precision, sets the user to High).
  - "Unfamiliar sign-in properties" compares IP, ASN, location, device, browser and tenant subnet. Minimum 5-day learning period.
 : [MS Learn](https://learn.microsoft.com/en-us/entra/identity/id-protection/concept-identity-protection-risks)

### Inferences
- Feature ideas:
  - `n_distinct_ip_per_session_id`
  - `n_distinct_asn_per_user_5min`
  - `delta_seconds_between_successes_diff_ip`
  - `ua_is_http_library` (regex `axios|node-fetch|undici|^node$|python-requests|Go-http-client|okhttp|go-resty`)
  - `asn_is_hosting`
  - `ua_mismatch_vs_user_baseline`
- **M**: two MFA-satisfied successes from different ASNs within 60 seconds where one is hosting, or any successful login with an axios/node UA.
- **S**: a new ASN and a new UA for the user.
- Heuristic, not sourced: in Entra sign-in logs, "MFA requirement satisfied by claim in the token" on a login from a new IP/ASN is the classic replay sign. In UAL, the closest field is the auth-method detail in ExtendedProperties, which needs checking.

### Gaps
- No primary source found that documents the exact UAL field/value for "MFA satisfied by claim in token" (ExtendedProperties `UserAuthenticationMethod` or similar). Needs checking against sample data.
- Evilginx default UA artifacts: Evilginx passes the victim's UA through, so it has no distinctive UA. No source found that says otherwise.

## Device code phishing indicators

### Takeaway
Main UAL signals:
- ApplicationId `29d9ed98-a469-4536-ade2-f981bc1d605e` (Microsoft Authentication Broker), sometimes VS Code `aebc6443-…`, targeting Graph/Exchange.
- RequestType `Cmsi:Cmsi` (error 50199 CmsiInterrupt) followed by success within minutes.
- OAuth2:Authorize and OAuth2:Token from ≥2 IPs within 30 minutes.
- Hosting ASNs (Railway, BL Networks AS399629, HZ Hosting, DigitalOcean).
- Device registration minutes later.

### Cited Findings
- Storm-2372 (Microsoft, Feb 2025):
  - From 14 Feb 2025, it used the Microsoft Authentication Broker client ID in device code flow to get a refresh token.
  - It then requested a token for the device registration service, registered a device in Entra ID, and got a PRT.
  - Detection: error **50199 followed by success (0) within about 5 minutes**.
  - It used proxies regionally matched to targets.
  - It ran Graph mail searches for "username, password, admin, teamviewer, anydesk, credentials, secret, ministry, gov".
  - Now assessed as a Midnight Blizzard sub-cluster (31 Jul 2026 update).
 : [Microsoft Security Blog](https://www.microsoft.com/security/blog/2025/02/13/storm-2372-conducts-device-code-phishing-campaign/)
- AI-enabled device code campaign (Microsoft, Apr 2026):
  - 50199 followed by 0 within the same hour. The `Call` field contains `Cmsi:cmsi`.
  - Sign-in IPs: Railway.com 162.220.232.0 and 162.220.234.0; HZ Hosting 89.150.45.0 and 185.81.113.0. Backend on Railway, Cloudflare and DigitalOcean.
  - GetCredentialType recon 10-15 days before the lure.
  - Device registration within about 10 minutes for a PRT.
  - Inbox rules with names made only of special characters.
  - MailItemsAccessed from uncommon ISPs.
  - Targets: finance, executive and admin staff.
 : [Microsoft Security Blog](https://www.microsoft.com/en-us/security/blog/2026/04/06/ai-enabled-device-code-phishing-campaign/)
- Elastic UAL rule "Suspicious Microsoft 365 UserLoggedIn via OAuth Code":
  - UserLoggedIn with ApplicationId 29d9ed98-a469-4536-ade2-f981bc1d605e (Auth Broker) or aebc6443-996d-45c2-90f0-388ff96faa56 (VS Code).
  - ObjectId = Graph `00000003-0000-0000-c000-000000000000`.
  - RequestType `OAuth2:Authorize` with ResultStatusDetail `Redirect`, plus `OAuth2:Token`.
  - Fires when there are **≥2 unique IPs in a 30-minute bucket**. Developers and admins can trigger false positives.
 : [Elastic](https://www.elastic.co/guide/en/security/8.19/prebuilt-rule-8-19-1-suspicious-microsoft-365-userloggedin-via-oauth-code.html)
- Huntress (2026):
  - BL Networks / BitLaunch, AS399629. IP 216.203.20[.]95 produced 533 events (13-30 Apr 2026), 113 of them successful logins in a 48-hour burst.
  - Later IPs: 193.149.176[.]151 and [.]238, 45.61.136[.]129.
  - Huntress classed the ASN as adversary infrastructure because of its disproportionate device-code logins.
  - The earlier Railway wave was attributed to the EvilTokens PhaaS.
 : [Huntress](https://www.huntress.com/blog/device-code-phishing-evolving-threats)
- Elastic Labs:
  - Auth Broker device-code grants lead to device registration. Token progression: none → refreshToken (rotating IPs) → rogue device → primaryRefreshToken.
  - An empty DeviceId means an unmanaged/unregistered device.
  - Device registrations whose UA isn't Dsreg, DeviceRegistrationClient or Dalvik are suspicious.
 : [Elastic Security Labs](https://www.elastic.co/es/security-labs/threat-command/tycoon-2fa-aitm-detection-engineering)
- Error 70016 AuthorizationPending is the device-flow polling error. 50199 is CmsiInterrupt, a user confirmation of the app being signed into: [MS Learn error codes](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes)

### Inferences
- Feature ideas:
  - `app_is_auth_broker`
  - `request_type == Cmsi:Cmsi`
  - `has_50199_then_success_within_5min`
  - `oauth_authorize_and_token_distinct_ips_30min`
  - `asn in {Railway, BL Networks AS399629, HZ Hosting, DigitalOcean, …}`
  - `device_id_empty`
- **B**: Auth Broker from the user's usual corporate IP on a managed device (normal Windows/mobile broker use).
- **M**: Auth Broker plus Cmsi from a hosting ASN with no prior history for the user.

### Gaps
- Volexity's 2025 device-code research was not fetched, so its specific indicators aren't included.

## Password spray / brute force indicators

### Takeaway
Spray shows as many distinct users failing with 50126 from one IP or ASN, or many low-volume IPs across many users (about 1.8 attempts per account). The tools are typically node-fetch, python-requests, Go-http-client or BAV2ROPC. 50053 lockouts and a success after a string of failures are strong signals.

### Cited Findings
- Splunk thresholds:
  - Single-source spray: >30 unique accounts failing from one IP per 5-minute bucket.
  - Multi-source spray: >20 each of unique user-IP pairs, distinct users and distinct IPs per 5 minutes.
  - MFA-coverage enumeration (UAL): >5 failures, >5 distinct UAs and >2 distinct app IDs per user+IP per 5 minutes.
  - A normal user has 2-3 UAs.
 : [Splunk](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- Splunk on error codes: 50126 works on both UAL and Entra logs for spray. 50034 (user not found) is not logged in the UAL, so it can't be used there: [Splunk](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- Error code definitions:
  - 50126: invalid username or password ("expect to see some number of these errors").
  - 50053: account locked after too many attempts, **or** sign-in blocked because the IP had malicious activity.
  - 50057: user disabled.
  - 50055: password expired.
  - 53003: blocked by Conditional Access.
  - 50056: invalid or null password.
 : [MS Learn](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes)
- Proofpoint:
  - node-fetch spray: >13M attempts since June 2024, about 66k per day, about 1.8 attempts per account, >178k accounts across 3,000+ orgs (mostly Education), about 2% of orgs affected. Hosting: Hurricane Electric, Black Mesa, M247.
  - python-requests brute force used millions of hijacked residential IPs.
  - Go-http-client 1.1/2.0 and go-resty/2.14.0 were also seen. okhttp was used for user enumeration.
 : [Proofpoint](https://www.proofpoint.com/us/blog/threat-insight/http-client-tools-exploitation-account-takeover-attacks?web_view=true)
- Entra "Password spray" detection fires only once a password is validated. "Malicious IP address" flags IPs with high invalid-credential failure rates: [MS Learn](https://learn.microsoft.com/en-us/entra/identity/id-protection/concept-identity-protection-risks)
- Huntress: LogonError `BlockedByConditionalAccess` means the first factor passed and CA then blocked it, i.e. the password is known. That's a key credential-stuffing signal. There were over 23k CA blocks in 14 days across their fleet: [Huntress](https://www.huntress.com/blog/combating-emerging-microsoft-365-tradecraft-initial-access)
- Huntress (2023): the UA substring `azsdk-python` (Azure CLI Python SDK) had 85 hits, mostly failed. All 4 successes were judged malicious, e.g. a Belgium-based account logging in from Korea: [Huntress](https://www.huntress.com/blog/threat-hunting-for-business-email-compromise-through-user-agents)

### Inferences
- Feature ideas, per IP/ASN in 5-minute windows:
  - `ip_distinct_users_failed_5m`
  - `ip_fail_ratio`
  - `asn_distinct_users_failed_1h`
- Feature ideas, per user:
  - `user_fail_count_before_success_1h`
  - `success_after_50126_burst`
  - `logon_error == BlockedByConditionalAccess` (password known)
  - `has_50053`
- **B**: a single user with a few 50126s from their usual IP (typos), or 50055 expired-password errors.

### Gaps
- No source gave per-account brute-force cutoffs, i.e. N failures against one account. MDCA uses a learned baseline rather than a fixed number.

## MFA fatigue indicators

### Takeaway
Mostly an Entra sign-in-log signal. The Splunk threshold is >9 denied or failed MFA events per user, app and UA in 10 minutes. In UAL, you can at best approximate it from repeated UserLoginFailed events with MFA-interrupt errors (50074/50076) from one IP followed by a success.

### Cited Findings
- Splunk MFA fatigue: >9 denied/failed MFA events per user, app and UA per 10 minutes. This is Entra-only. 500121 is MFA failure, and the UAL can't separate denials from timeouts: [Splunk](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- 50074 means strong auth required and the user didn't pass MFA. 50076 means MFA required (CA, policy or new location). 50079 means MFA enrollment required. 50158 means an external challenge was not satisfied. 50140 KMSI interrupt is an expected part of the flow and benign: [MS Learn](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes)
- Entra "Suspicious MFA authentication approval" (`authenticatorPhishing`, real-time, High) and "User reported suspicious activity" (the user denies a prompt and reports it): [MS Learn](https://learn.microsoft.com/en-us/entra/identity/id-protection/concept-identity-protection-risks)

### Inferences
- Feature ideas: `user_mfa_interrupt_count_10m` (50074/50076/500121) and `success_after_mfa_failures_from_same_ip`.
- **B**: a single 50076 or 50140 (normal flow).
- **S/M**: ≥10 MFA failures in 10 minutes then a success, especially from a non-baseline IP.
- Microsoft's number matching has probably reduced classic push fatigue. That is inference, not sourced here.

### Gaps
- The 500121 description wasn't on the current MS error-code reference page (the fetch returned no entry). Its meaning is cited from Splunk only.

## Hosting/VPN/Tor ASN, new country/device, unmanaged device, off-hours, legacy auth

### Takeaway
VPN, proxy and hosting egress is rare among benign logins (under 1%) but common in ATO (about 75%, per Huntress). Successful logins with BAV2ROPC (legacy auth translated to ROPC, which bypasses MFA) for a user with no recent history are high-signal. New country or new ASN relative to a per-user baseline (≥5-7 days learning, 30-day comparison) is the standard design.

### Cited Findings
- Huntress fleet:
  - About 1.8M logins per 24 hours, of which about 15k (under 1%) came from VPNs.
  - About 75% of observed ATOs came from VPNs/proxies.
  - Two-week incident mix: anomalous location 37%, VPN evasion 15%, credential stuffing 11%.
  - Location-percentile flags at 10% and 1%.
  - Ipxo Limited is an ISP with unusually many logins from low-percentile locations.
  - Spur enrichment attributes: VPN provider (e.g. Surfshark), Tor, botnet, cloud provider, anonymized.
  - About 100 events used to build a user's usual location.
 : [Huntress](https://www.huntress.com/blog/combating-emerging-microsoft-365-tradecraft-initial-access)
- Entra detections:
  - "Anonymous IP address" (Tor/anonymous VPN, real-time, Free/P1).
  - "Verified threat actor IP" (`nationStateIP`).
  - "New country" (MDCA history).
  - "Suspicious browser": same browser, multiple tenants, different countries.
  - "Unfamiliar sign-in properties": IP, ASN, location, device, browser, subnet; 5-day minimum learning. It also runs on legacy auth, with more false positives.
 : [MS Learn](https://learn.microsoft.com/en-us/entra/identity/id-protection/concept-identity-protection-risks)
- MDCA "infrequent country" alerts on locations not visited recently or ever, suppressing "common preferences to the user": [MS Learn](https://learn.microsoft.com/defender-cloud-apps/anomaly-detection-policy)
- Elastic BAV2ROPC rule:
  - UAL `AzureActiveDirectoryStsLogon`, UserLoggedIn, UA exactly `BAV2ROPC`, success.
  - New-terms logic: no such activity for the user in the last 10 days.
  - Entra translates legacy basic auth (SMTP AUTH, IMAP, POP, EAS) into single-factor ROPC grants that bypass MFA, which suits spraying and ATO.
 : [Elastic](https://www.elastic.co/guide/en/security/8.19/prebuilt-rule-8-19-28-m365-identity-oauth-ropc-grant-via-legacy-authentication-client.html)
- Device code / AiTM token replay comes from hosting: Railway, HZ Hosting, DigitalOcean, BL Networks AS399629: [Microsoft](https://www.microsoft.com/en-us/security/blog/2026/04/06/ai-enabled-device-code-phishing-campaign/); [Huntress](https://www.huntress.com/blog/device-code-phishing-evolving-threats)
- Empty DeviceId means an unmanaged/unregistered device, one of the AiTM operator traits: [Elastic Security Labs](https://www.elastic.co/es/security-labs/threat-command/tycoon-2fa-aitm-detection-engineering)
- Proofpoint found axios AiTM activity mostly on weekdays, which runs against a simple "off-hours = malicious" assumption: [Proofpoint](https://www.proofpoint.com/us/blog/threat-insight/http-client-tools-exploitation-account-takeover-attacks?web_view=true)

### Inferences
- Feature ideas:
  - `ip_is_vpn`, `ip_is_tor`, `ip_is_hosting`, `ip_is_residential_proxy` (Spur/IPinfo-style)
  - `asn_seen_for_user_30d`, `country_seen_for_user_30d`
  - `country_percentile_for_user`
  - `device_id_empty`
  - `is_compliant` (validate first, given the UAL bug)
  - `ua_is_BAV2ROPC`
  - `hour_of_day_zscore_vs_user`
- Off-hours should be a weak feature to combine with others, not a standalone rule.

### Gaps
- No source quantified off-hours login rates for malicious vs benign M365 sign-ins.
- No authoritative ASN blocklist was found. The named providers are campaign-specific and change over time.

## Known suspicious user-agent strings in BEC / ATO campaigns

### Takeaway
High-signal UAs on *successful* logins:
- HTTP libraries: axios/*, node-fetch*, undici, bare `node`, python-requests/*, Go-http-client/*, go-resty/*, okhttp/*.
- Azure SDK: `azsdk-python`.
- Legacy auth: `BAV2ROPC`.

UAs are trivially spoofed, but attackers often keep tool defaults.

### Cited Findings
- Proofpoint UA versions:
  - axios 0.21.1, 0.21.4, 1.4.0, 1.6.5, 1.6.8, 1.7.2-1.7.5 (AiTM)
  - `node-fetch`, `node-fetch/1.0 (+https://github.com/bitinn/node-fetch)` (spray)
  - Go-http-client/1.1 and 2.0, python-requests 2.20.0-2.32.3 (brute force)
  - go-resty/2.14.0
  - okhttp (enumeration)
 : [Proofpoint](https://www.proofpoint.com/us/blog/threat-insight/http-client-tools-exploitation-account-takeover-attacks?web_view=true)
- Elastic: `node`, `axios/1.15.2`, `node-fetch/1.0`, `undici` from the kit relay tier against Auth Broker/OfficeHome. Operator tier: a fixed Firefox/Windows UA: [Elastic Security Labs](https://www.elastic.co/es/security-labs/threat-command/tycoon-2fa-aitm-detection-engineering)
- Huntress: example full UA `AZURECLI/2.47.0 (DEB) azsdk-python-azure-mgmt-resource/22.0.0 Python/3.10.10 (Linux-…)`, detected on the substring `azsdk-python`. Attackers often keep tool defaults even though UAs are easy to change: [Huntress](https://www.huntress.com/blog/threat-hunting-for-business-email-compromise-through-user-agents)
- `BAV2ROPC` is the legacy basic-auth ROPC marker: [Elastic](https://www.elastic.co/guide/en/security/8.19/prebuilt-rule-8-19-28-m365-identity-oauth-ropc-grant-via-legacy-authentication-client.html)
- Device registration UAs other than Dsreg, DeviceRegistrationClient or Dalvik are suspicious: [Elastic Security Labs](https://www.elastic.co/es/security-labs/threat-command/tycoon-2fa-aitm-detection-engineering)

### Inferences
- Encode UA as:
  - a library-family category (browser, library, legacy, sdk, empty)
  - version-staleness flags
  - `ua_new_for_user`
  - `n_distinct_ua_user_5m`: >5 is anomalous, given the 2-3 UA baseline per Splunk
- **B**: legitimate automation (service accounts, dev tooling) using python/axios. Allow-list by UserType, app ID or known IPs.
- curl, PowerShell and similar UAs are commonly cited, but no primary 2025-2026 source here ties them specifically to BEC.

### Gaps
- Invictus IR's UA research was not retrieved. Mandiant and Volexity UA lists were not checked.
