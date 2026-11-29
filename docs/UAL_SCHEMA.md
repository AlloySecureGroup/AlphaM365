# UAL sign-in schema reference

Scope: Microsoft 365 **Unified Audit Log** records with `RecordType 15` (`AzureActiveDirectoryStsLogon`) and `Operation` `UserLoggedIn` or `UserLoginFailed`. Entra ID sign-in logs are a different (richer) schema and are out of scope. Sources and confidence levels: [RESEARCH.md](RESEARCH.md).

## Export layouts accepted by `src/ual.js`

| Layout | Columns | Notes |
|---|---|---|
| Native (Purview / `Search-UnifiedAuditLog`) | `CreationDate`, `UserIds`, `Operations`, `AuditData` (+ `RecordType`, `RecordId`, `Operation`, `UserId`, ... in newer exports) | `AuditData` is a JSON string; all useful fields are inside it |
| Flattened | `CreationTime`, `UserId`, `Operation`, `ClientIP`, `ActorIpAddress`, `UserAgent`, `RequestType`, `ErrorNumber`, `DeviceProperties.OS`, ... | Lookups are case insensitive and ignore an `AuditData.` prefix |
| Either + enrichment | add `Country`, `City`, `Latitude`, `Longitude`, `ASN`, `ASNOrg`, `IsHosting`, `IsVPN`, `IsTor` | Row values override the enrichment CSV |

Rows that are not sign-ins are counted and skipped. Purview exports are capped (50,000 rows for Audit Standard), and Excel's own JSON expansion only discovers properties from the first 1,000 rows, so prefer the native layout.

## Fields used

| Field (as found in real records) | Example | Used for |
|---|---|---|
| `CreationTime` | `2026-09-17T21:24:28` (UTC, no `Z`) | Time features, ordering, velocity windows |
| `Operation` | `UserLoggedIn`, `UserLoginFailed` | Filter, failure detection |
| `UserId` | `user01@example.com` | Per user history |
| `ActorIpAddress` (fallback `ClientIP`) | `62.67.251.130` | IP novelty, enrichment key |
| `ErrorNumber` | `0`, `50126`, `50074` | Outcome. **Docs call it `ErrorCode`; real records use `ErrorNumber`.** |
| `LogonError` | `InvalidUserNameOrPassword` | Outcome detail |
| `ApplicationId` | `29d9ed98-a469-4536-ade2-f981bc1d605e` | Device code / broker detection |
| `ObjectId` | `00000003-0000-0000-c000-000000000000` (Graph) | Resource being accessed (kept for context) |
| `InterSystemsId` | GUID | Groups the steps of one sign-in (equals Entra `correlationId`); used to infer completed MFA |
| `ExtendedProperties[]` `{Name, Value}` | | Array of string pairs |
| &nbsp;&nbsp;`UserAgent` | `axios/1.7.7` | Scripted / legacy client detection |
| &nbsp;&nbsp;`RequestType` | `Login:login`, `SAS:EndAuth`, `Cmsi:Cmsi`, `Kmsi:kmsi`, `OAuth2:Authorize` | MFA step and device code detection (undocumented by Microsoft) |
| &nbsp;&nbsp;`ResultStatusDetail` | `Success`, `Redirect` | Context |
| &nbsp;&nbsp;`UserAuthenticationMethod` | `16` | Bitfield of primary methods (reverse engineered by Sekoia; second factors like push are not included) |
| &nbsp;&nbsp;`KeepMeSignedIn` | `True` | Context |
| `DeviceProperties[]` `{Name, Value}` | | |
| &nbsp;&nbsp;`Id`, `DisplayName` | GUID, `CORP-4F21A9` | Registered device, device novelty |
| &nbsp;&nbsp;`OS`, `BrowserType` | `Windows10`, `Edge` | Device novelty when there is no Id. **Docs say `Browser`.** |
| &nbsp;&nbsp;`IsCompliant`, `IsCompliantAndManaged` | `True` / `False` | Managed device (verify semantics in your tenant) |
| &nbsp;&nbsp;`TrustType` | `0` registered, `1` joined, `2` hybrid joined | **Docs say `DeviceTrustType`.** |
| &nbsp;&nbsp;`SessionId` | GUID | Token replay across IPs |

`ResultStatus` is **not** used to decide success: a `UserLoggedIn` with `ResultStatus Success` can still carry a non zero `ErrorNumber` (for example `UserAccountNotFound`).

## ErrorNumber groups (AADSTS codes)

| Group | Codes | Meaning for the classifier |
|---|---|---|
| Success | 0 | Successful step |
| Benign interrupt (not a failure) | 50140 KMSI prompt, 50158 external challenge, 50125 password reset / registration interrupt, 50199 CMSI confirmation, 81010 / 81012 Seamless SSO | Normal flow steps |
| MFA required / pending | 50074, 50076, 50072, 50079 | Password was likely correct; MFA prompted (feature `mfa_interrupt`) |
| MFA failed | 500121 | Denied or timed out (feature `err_mfa_failed`) |
| Credential failure | 50126 bad password, 50034 user not found, 50020, 50056 | Feature `err_bad_credential` |
| Lockout / malicious IP | 50053 | Feature `err_lockout` |
| Account state | 50055 expired password, 50057 disabled | Counted as failures |
| Policy block | 53003, 530032, 53000 to 53002 | Password was correct (feature `ca_blocked`) |

## Inferences the UAL forces

* **Location:** none in the UAL. Use IP enrichment.
* **MFA:** no explicit flag. Infer from `SAS:EndAuth` / `SAS:ProcessAuth` records, or an MFA interrupt followed by success in the same `InterSystemsId` group.
* **Device code flow:** no protocol field (Entra logs have `authenticationProtocol = deviceCode`; the UAL does not). Infer from `RequestType Cmsi:Cmsi` plus Authentication Broker / VS Code `ApplicationId` and an unregistered device.
* **Non interactive sign-ins** are not in the UAL at all.

## Example record (synthetic, abbreviated)

```json
{
  "CreationTime": "2026-09-26T17:40:12",
  "Operation": "UserLoggedIn",
  "RecordType": 15,
  "UserId": "user01@example.com",
  "ActorIpAddress": "11.3.41.77",
  "ClientIP": "11.3.41.77",
  "ApplicationId": "29d9ed98-a469-4536-ade2-f981bc1d605e",
  "ObjectId": "00000003-0000-0000-c000-000000000000",
  "InterSystemsId": "0f3b...",
  "ExtendedProperties": [
    { "Name": "ResultStatusDetail", "Value": "Success" },
    { "Name": "UserAgent", "Value": "python-requests/2.32.3" },
    { "Name": "RequestType", "Value": "Cmsi:Cmsi" }
  ],
  "DeviceProperties": [
    { "Name": "OS", "Value": "Linux" },
    { "Name": "BrowserType", "Value": "Other" },
    { "Name": "SessionId", "Value": "6a1c..." }
  ],
  "ErrorNumber": "0"
}
```

This record (device code flow, broker app, scripted UA, no device Id, hosting IP from enrichment) is the shape of the `mal_device_code_phish` scenario.
