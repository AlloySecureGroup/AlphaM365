# Microsoft 365 Unified Audit Log (UAL) schema for sign-in events (CSV export, RecordType 15)

Scope: UAL only (Purview Audit search export / Search-UnifiedAuditLog / Office 365 Management Activity API). Entra ID sign-in logs are mentioned only for contrast. Research date: 2026-11-29. Note: learn.microsoft.com could only be read through WebFetch (direct curl was blocked by the proxy), and several long Microsoft pages were read only in part (see Gaps).

## 1. CSV export columns (Purview vs Search-UnifiedAuditLog)

### Takeaway
Microsoft's own export doc describes the portal CSV as **CreationDate, UserIds, Operations, AuditData** (and elsewhere refers to a **RecordType** column too), and its PowerShell example as **CreationDate, UserIds, RecordType, AuditData**. Everything useful for logins is in the **AuditData** JSON column, so a parser should key on the AuditData column and treat the outer column names as variable.

### Cited Findings
- Portal export, in the Power Query step: "You see four columns: CreationDate, UserIds, Operations, and AuditData." The same page also tells users to "Filter the RecordType column", so the doc is not consistent about which outer columns exist.: [MS Learn: Export, configure, and view audit log records](https://learn.microsoft.com/purview/audit-log-export-records)
- PowerShell export: "The search results are exported to a .csv file named PowerShellAuditlog that contains four columns: CreationDate, UserIds, RecordType, AuditData". The example selects these with `Select-Object`. `Search-UnifiedAuditLog` takes only one `-RecordType` value per call, so you run it again with `-Append`.: [same](https://learn.microsoft.com/purview/audit-log-export-records)
- Export limits: Audit (Standard) exports up to 50,000 records per search and Audit (Premium) up to 1,000,000. Above these limits the CSV "doesn't include all results and might omit some audit logs".: [same](https://learn.microsoft.com/purview/audit-log-export-records)
- In Excel Power Query, the AuditData column is parsed with Transform > JSON. Column discovery uses only "the first 1,000 rows", so properties that appear only in later rows get no column. Nested lists need "Expand to New Row".: [same](https://learn.microsoft.com/purview/audit-log-export-records)
- Inside AuditData, the common-schema fields are Id, RecordType, CreationTime, Operation, OrganizationId, UserType, UserKey, Workload, ResultStatus, ObjectId, UserId and ClientIP. CreationTime is in UTC. Note the spelling differences from the CSV columns: **CreationTime** vs CreationDate, **Operation** vs Operations, **UserId** vs UserIds.: [MS Learn: Management Activity API schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)
- RecordType values for Entra ID: 8 = AzureActiveDirectory (Entra events); 9 = AzureActiveDirectoryAccountLogon ("OrgId logon events (deprecated)"); **15 = AzureActiveDirectoryStsLogon** ("Secure Token Service (STS) logon events").: [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)

### Inferences
- The raw `Search-UnifiedAuditLog` objects usually also carry RunspaceId, Operations, ResultIndex, ResultCount, Identity, IsValid and ObjectState when they are exported without `Select-Object`. This comes from general practitioner knowledge, not a source fetched here.
- The newer Purview search CSV is often reported to have the headers RecordId, CreationDate, RecordType, Operation, UserId, AuditData, AssociatedAdminUnits and AssociatedAdminUnitsNames. I could not verify this on a fetched page (the export doc above does not list it).
- A parser should therefore map headers case-insensitively and accept these synonyms: {Operation, Operations}, {UserId, UserIds}, {CreationDate, CreationTime}. It should also always prefer the values inside AuditData.
- The outer RecordType column may be the string name "AzureActiveDirectoryStsLogon", while AuditData.RecordType is the integer 15. Handle both forms.
- The CreationDate format in the CSV depends on locale. AuditData.CreationTime is ISO-like UTC without a zone, for example `2023-07-19T10:31:42`.

### Gaps
- I found no authoritative Microsoft page that lists the current (2025-2026) Purview "new search" CSV header row exactly.
- Whether the Purview CSV writes RecordType as a name or a number was not confirmed.

## 2. Login-related Operations (RecordType 15)

### Takeaway
The main RecordType 15 Operations are **UserLoggedIn** and **UserLoginFailed**. ResultStatus on these does NOT reliably mean the logon succeeded. Every step of a multi-step sign-in (password, MFA, KMSI) produces its own record, and those records share a correlation ID (InterSystemsId).

### Cited Findings
- "for Microsoft Entra ID STS logon events, a value of Succeeded for ResultStatus indicates only that the HTTP operation was successful; it doesn't mean the logon was successful." Microsoft points to LogonError as the real outcome.: [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)
- The STS schema describes ErrorCode as "For failed logins (where the value for the Operation property is UserLoginFailed) … AADSTS error code … A value of 0 indicates a successful login.": [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)
- LevelBlue observed a `UserLoggedIn` record with ResultStatus Succeeded, ResultStatusDetail Success, RequestType Login:login and **LogonError UserAccountNotFound**. That is, a "UserLoggedIn" record that was actually a failure. LevelBlue says this "appears to be by design" and advises filtering for UserLoggedIn with an empty LogonError.: [LevelBlue docs](https://docs.levelblue.com/documentation/usm-anywhere/alienapps-guide/office-365/office-365-userloggedin-event-discrepancy)
- Each step of a sign-in creates a separate audit record with the same correlation ID. The examples show `Login:login` for the password step and `SAS:ProcessAuth` for the second factor.: [Sekoia blog](https://www.sekoia.com/blog/userauthenticationmethod-microsoft-365-decode)
- Splunk's hunting uses `Workload=AzureActiveDirectory` with `Operation=UserLoggedIn` / `UserLoginFailed`. It notes that in AiTM sessions two `UserLoggedIn` events share a SessionId.: [Splunk blog](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- Related operations that are not RecordType 15: Entra ID Protection writes `CompromisedSignIn` and `CompromisedUser` risk-detection activities to the UAL.: [MS Learn: audit log activities](https://learn.microsoft.com/en-us/purview/audit-log-activities)
- Sample ResultStatus: the example record shows `"ResultStatus":"Success"`, while the schema doc lists Succeeded / PartiallySucceeded / Failed.: [MS Q&A example](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo) vs [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)

### Inferences
- Label the outcome from ErrorNumber (0 means success) together with LogonError, not from Operation or ResultStatus alone. Treat "interrupt" codes (50140, 50074/50076, 50158, 50125, 50199, 50072) as intermediate steps, not as attacker failures.
- Group records into one sign-in session by InterSystemsId (the correlation ID). DeviceProperties.SessionId links sign-ins across a longer browser session.
- Accept both "Success" and "Succeeded" as ResultStatus values.

### Gaps
- I could not reach the "User sign-in / Microsoft Entra sign-in activities" table on the audit-log-activities page. The fetched portions (0-100k and 200-300k characters of 413k) did not include it, so I have no official friendly-name list. Other operations sometimes seen in RecordType 15, such as `UserLoginFailed` variants or `UserStrongAuthClientAuthNRequired`, were not verified.

## 3. AuditData fields for RecordType 15, with example values

### Takeaway
The login AuditData mixes three groups of fields: common-schema fields, Azure AD fields (Actor, ActorIpAddress, InterSystemsId, IntraSystemId…), and STS-logon fields (ApplicationId, DeviceProperties, ErrorNumber, LogonError). ExtendedProperties and DeviceProperties are **arrays of {Name, Value} pairs whose values are strings**, even for booleans and numbers. They must be pivoted into key/value maps.

### Cited Findings
- **Real example** (redacted by the poster, 2023):
  ```json
  {"CreationTime":"2023-07-19T10:31:42","Id":"ddd5f7e3-…","Operation":"UserLoggedIn","OrganizationId":"…","RecordType":15,"ResultStatus":"Success","UserKey":"…","UserType":0,"Version":1,"Workload":"AzureActiveDirectory","ClientIP":"…","ObjectId":"00000002-0000-0000-c000-000000000000","UserId":"…","AzureActiveDirectoryEventType":1,
   "ExtendedProperties":[{"Name":"ResultStatusDetail","Value":"Success"},{"Name":"UserAgent","Value":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.86"},{"Name":"UserAuthenticationMethod","Value":"16"},{"Name":"RequestType","Value":"Login:login"}],
   "ModifiedProperties":[],"Actor":[{"ID":"…","Type":0},{"ID":"…","Type":5}],"ActorContextId":"a72dda32-…","ActorIpAddress":"62.67.251.130","InterSystemsId":"dc7088bf-…","IntraSystemId":"ddd5f7e3-…","SupportTicketId":"","Target":[{"ID":"00000002-0000-0000-c000-000000000000","Type":0}],"TargetContextId":"a72dda32-…","ApplicationId":"a93d9727-9989-48a9-ac5a-11702e33732f",
   "DeviceProperties":[{"Name":"Id","Value":"54177c26-…"},{"Name":"DisplayName","Value":"BTA-L-PC0Z61DL"},{"Name":"OS","Value":"Windows 10"},{"Name":"BrowserType","Value":"Edge"},{"Name":"IsCompliantAndManaged","Value":"False"},{"Name":"TrustType","Value":"0"},{"Name":"SessionId","Value":"9e670809-…"}],
   "ErrorNumber":"0"}
  ```
  Note that IntraSystemId equals the record Id in this example.: [MS Q&A 1332954](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)
- Another observed ExtendedProperties set: `FlowTokenScenario: Login`, `RequestType: Login:login`, `ResultStatusDetail: Success`, with `LogonError: UserAccountNotFound` and Target `{ID:"Unknown",Type:0}`.: [LevelBlue](https://docs.levelblue.com/documentation/usm-anywhere/alienapps-guide/office-365/office-365-userloggedin-event-discrepancy)
- Official field definitions:
  - **ApplicationId**: the "GUID that represents the application that is requesting the login".
  - **Client**: "Client device information, provided by the browser".
  - **DeviceProperties**: "Id, Display name, OS, Browser, IsCompliant, IsCompliantAndManaged, SessionId, and DeviceTrustType". DeviceTrustType is "0 - Microsoft Entra registered, 1 - Microsoft Entra joined, 2 - Hybrid Microsoft Entra joined".
  - **ErrorCode**: the AADSTS code; 0 means success.
  - **LogonError**: "user-readable description of the reason for the failed login".

 : [MS Learn schema (STS Logon schema)](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)
- **Doc vs reality on field names:** the schema calls the field **ErrorCode**, but real records carry **ErrorNumber** (`"ErrorNumber":"0"`). The schema says **DeviceTrustType** and **Browser**, but records carry **TrustType** and **BrowserType**. The schema says **IntraSystemsId**, but records carry **IntraSystemId**.: compare [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema) with the [MS Q&A example](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)
- Azure AD schema fields:
  - Actor: a collection of IdentityTypeValuePair.
  - ActorContextId: "GUID of the organization that the actor belongs to".
  - ActorIpAddress: "The actor's IP address in IPV4 or IPV6 address format".
  - InterSystemsId: "GUID that track[s] the actions across components within the Office 365 service".
  - IntraSystemsId: "GUID that's generated by Azure Active Directory to track the action".
  - SupportTicketId, Target and TargetContextId.

  The IdentityType enum is Claim, Name, Other, PUID, SPN, UPN. The AzureActiveDirectoryEventType enum is AccountLogon and AzureApplicationAuditEvent; the example's value 1 is presumably AzureApplicationAuditEvent.: [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)
- **ClientIP caveat:** the schema says that "For Microsoft Entra ID-related events, the IP address isn't logged and the value for the ClientIP property is null". However, the real example has ClientIP populated (redacted) and ActorIpAddress `62.67.251.130`. Use ActorIpAddress first and fall back to ClientIP.: [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema); contradicted by the [MS Q&A example](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)
- InterSystemsId in the UAL equals `correlationId` in the Entra sign-in logs.: [Sekoia](https://www.sekoia.com/blog/userauthenticationmethod-microsoft-365-decode)
- ObjectId and Target.ID hold the **resource** being accessed. Example values:
  - `00000002-0000-0000-c000-000000000000`: legacy Azure AD Graph ([MS Q&A example](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)).
  - `00000003-0000-0000-c000-000000000000`: Microsoft Graph.
  - `00000002-0000-0ff1-ce00-000000000000`: Exchange Online.

  The Graph and Exchange IDs are used as ObjectId / Target.ID filters in [Elastic Tycoon2FA rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_tycoon_o365) and the [Elastic device-code rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_identity_oauth_device_code_grant_unusual_source_asn).
- ExtendedProperties.ResultStatusDetail example values: `Success`, `Redirect` (together with RequestType `OAuth2:Authorize`).: [Elastic OAuth code rule](https://www.elastic.co/guide/en/security/current/prebuilt-rule-8-19-4-suspicious-microsoft-365-userloggedin-via-oauth-code.html)
- RequestType values listed by a practitioner (no definitions): Kmsi:kmsi, SAS:BeginAuth, SAS:ProcessAuth, SAS:EndAuth, SSPR:end, Saml2, WsFederation, OAuth2:Authorize, OAuth2:Token, PermitSso, WindowsAuthenticationController. The poster says the field corresponds to **EndpointCall** in Defender XDR AADSignInEventsBeta, and that no official documentation exists.: [MS Q&A 5318094](https://learn.microsoft.com/en-us/answers/questions/5318094/what-does-the-requesttype-column-mean-in-m365-logs)
- The `DeviceProperties.Value: "False"` filter is used to mean a non-compliant or unmanaged device.: [Elastic device-code rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_identity_oauth_device_code_grant_unusual_source_asn)
- Actor.Type values filtered on: 0, 2, 3, 5, 10.: [Elastic device-code rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_identity_oauth_device_code_grant_unusual_source_asn)

### Inferences
- Plausible feature set for a classifier:
  - IP: ActorIpAddress, falling back to ClientIP.
  - From ExtendedProperties: UserAgent, RequestType, ResultStatusDetail and UserAuthenticationMethod.
  - ApplicationId and ObjectId.
  - From DeviceProperties: OS, BrowserType, IsCompliant, IsCompliantAndManaged, TrustType, a flag for whether Id/DisplayName are present (registered device), and SessionId.
  - ErrorNumber, LogonError, CreationTime, and the InterSystemsId group size.
- Fields are often missing. For example, DeviceProperties may contain only OS, BrowserType and SessionId for unregistered devices. KeepMeSignedIn and IsCompliant are absent from the sample. Model these as optional.
- In practice, the Actor array usually holds the user's object GUID (Type 0) and UPN (Type 5). This is consistent with the sample (Types 0 and 5), but no fetched source maps the numbers.

### Gaps
- I found no authoritative definitions for the RequestType values (`Login:login`, `SAS:EndAuth`, `Kmsi:kmsi`, `Cmsi:Cmsi`, `Login:reprocess`, etc.). They are undocumented by Microsoft; only practitioner usage exists.
- I found no fetched sample showing `KeepMeSignedIn` in ExtendedProperties (practitioners report `KeepMeSignedIn: "True"` accompanying `Kmsi:kmsi`, but this is unverified here), nor `IsCompliant` or `DeviceId`. Use "Id" as the device ID key.
- The numeric meaning of Actor.Type was not documented in fetched sources.

## 4. ErrorNumber (AADSTS) codes and MFA semantics

### Takeaway
0 means success. Several codes are flow *interrupts* rather than failures:
- 50140: KMSI prompt.
- 50074 / 50076: MFA required.
- 50158: external challenge.
- 50125: password reset/registration.
- 50199: CMSI confirmation.
- 50072 / 50079: MFA enrollment.

The code for MFA *failed* is 500121. Credential failure is 50126. Blocks are 50053 (locked or malicious IP), 50057 (account disabled), 50055 (expired password) and 53003 (Conditional Access).

### Cited Findings (from the official AADSTS reference)
- **50126** InvalidUserNameOrPassword: "Error validating credentials due to invalid username or password."
- **50074** UserStrongAuthClientAuthNRequiredInterrupt: "Strong authentication is required and the user did not pass the MFA challenge." This is an MFA-required interrupt.
- **50076** UserStrongAuthClientAuthNRequired: because of CA or per-user policy, or a new location, "the user must use multifactor authentication… Retry with a new authorize request". MFA was required and not yet satisfied.
- **50140** KmsiInterrupt: "Keep me signed in" interrupt, "an expected part of the sign in flow".
- **50053**: IdsLocked (too many attempts), "Or, sign-in was blocked because it came from an IP address with malicious activity."
- **50055** InvalidPasswordExpiredPassword: the password is expired.
- **50057** UserDisabled: the account is disabled.
- **50125** PasswordResetRegistrationRequiredInterrupt.
- **53003** BlockedByConditionalAccess.
- **50158**: "External security challenge not satisfied… (such as terms of use or a third party MFA provider). This code alone doesn't indicate a failure."
- Others:
  - 50079 UserStrongAuthEnrollmentRequired; 50072 UserStrongAuthEnrollmentRequiredInterrupt (must register MFA).
  - 50097 DeviceAuthenticationRequired.
  - 50199 CmsiInterrupt: "user confirmation is required… asked to confirm that this app is the application they intended to sign into".
  - 50089: flow token expired.
  - 50133 / 50132: session invalid because of a password change.
  - 70043: CA sign-in-frequency refresh-token expiry.
  - 700016: application not found in the tenant.
  - 50034 UserAccountNotFound; 50173: grant expired; 81010: Seamless SSO Kerberos invalid.
  - 50058 UserInformationNotProvided: no SSO session, "common… expected".
  - 530032: blocked by security policy.
  - 50144: on-prem AD password expired.
  - 65001 DelegationDoesNotExist (consent); 90094 AdminConsentRequired.
- Microsoft warns not to build logic on the message text, which can change. Current wording is available at `https://login.microsoftonline.com/error?code=<n>`.

All of the above: [MS Learn AADSTS error codes](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes)
- **500121**: "Authentication failed during strong authentication request". Splunk uses it as the failed-MFA code. It was not present in the fetched part of the MS reference.: [Splunk blog](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- 50126 can also reveal that a username exists. 50034 is described as not producing a sign-in log row. 53003 is reached only after the password has been verified.: [Netwrix](https://netwrix.com/ko/resources/blog/entra-id-error-codes-stolen-credentials/)

### Inferences
Suggested labels:
- 0: success (but check that LogonError is empty).
- 50126, 50053, 50057, 50055, 50034: primary-credential failure or block.
- 50074, 50076, 50079, 50072: MFA required / pending. The password was likely correct, so these are a valid-credential signal in spray or AiTM analysis.
- 500121: MFA failed.
- 53003, 530032: policy block, which also implies the password was correct.
- 50140, 50199, 50158, 50125: benign interrupts.

### Gaps
- The full text for 500121 on the official page was not retrieved (it was missing from the fetched content).

## 5. Inferring MFA, and what device-code / AiTM flows look like in the UAL

### Takeaway
The UAL has no explicit "MFA satisfied" flag. MFA is inferred from:
- an MFA step record with RequestType `SAS:ProcessAuth` / `SAS:EndAuth` in the same InterSystemsId group;
- interrupt ErrorNumbers 50074 / 50076 followed by a success;
- UserAuthenticationMethod bits.

UserAuthenticationMethod is a **bitfield of primary-capable methods** (reverse-engineered by Sekoia). Push notifications and OATH codes do not appear in it. Device-code grants show RequestType **`Cmsi:Cmsi`**, commonly with ApplicationId **29d9ed98-a469-4536-ade2-f981bc1d605e** (Microsoft Authentication Broker) targeting Graph.

### Cited Findings
- UserAuthenticationMethod bit mapping (Sekoia, derived by correlating InterSystemsId with Entra correlationId; not documented by Microsoft):

  | Bit | Value | Method |
  |---|---|---|
  | 0 | 1 | Password (cloud) |
  | 1 | 2 | Temporary Access Pass |
  | 2 | 4 | Seamless SSO |
  | 3 | 8 | Pass-through Authentication |
  | 4 | 16 | Password Hash Sync |
  | 6 | 64 | Passwordless phone sign-in |
  | 8 | 256 | Staged Rollout (combined with another method) |
  | 18 | 262144 | Windows Hello for Business |
  | 19 | 524288 | QR code |
  | 20 | 1048576 | SMS sign-in |
  | 21 | 2097152 | X.509 certificate |
  | 23 | 8388608 | macOS platform credential |
  | 24 | 16777216 | QR code PIN |
  | 25 | 33554432 | Passkey (device-bound) |
  | 26 | 67108864 | Passkey (synced) |
  | 27 | 134217728 | Email OTP |

  Bits 5, 7, 9-17 and 22 are unmapped. Examples: 272 = PHS + Staged Rollout; 33554704 = PHS + Staged Rollout + device-bound passkey as the second factor. The field excludes secondary-only factors (Authenticator push, software OATH). A primary-capable method used as a second factor does appear. The field does not indicate protocol or grant flow (device code, ROPC). The value accumulates across the flow (`Login:login`, then `SAS:ProcessAuth`).: [Sekoia blog](https://www.sekoia.com/blog/userauthenticationmethod-microsoft-365-decode); summarized also by [GBHackers](https://gbhackers.com/microsoft-365-audit-logs/)
- The sample `UserAuthenticationMethod: "16"` is Password Hash Sync. Microsoft Q&A answerers said some values are documented under "Enum AuthenticationMethod" in the Management API schema and others are not public.: [MS Q&A 1332954](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)
- Splunk says the UAL "does not provide this granularity" for MFA outcome (deny vs timeout), and that it "falls short" for device-code detection compared with Entra `authenticationProtocol = deviceCode`.: [Splunk blog](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- Elastic's UAL device-code rule: `ExtendedProperties.RequestType: "Cmsi:Cmsi"` AND `ApplicationId: "29d9ed98-a469-4536-ade2-f981bc1d605e"` AND `Target.ID: "00000003-0000-0000-c000-000000000000"` (Graph) AND `DeviceProperties.Value: "False"`, combined with an unusual source ASN. It notes that phishing kits complete MFA at the genuine Microsoft endpoint.: [Elastic rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_identity_oauth_device_code_grant_unusual_source_asn)
- Elastic's OAuth-code phishing rule: ApplicationId in (`aebc6443-996d-45c2-90f0-388ff96faa56` = VS Code, `29d9ed98-…` = Authentication Broker), ObjectId = Graph, and `RequestType == "OAuth2:Authorize"` with `ResultStatusDetail == "Redirect"` followed by `RequestType == "OAuth2:Token"` from multiple IPs within 30 minutes.: [Elastic rule](https://www.elastic.co/guide/en/security/current/prebuilt-rule-8-19-4-suspicious-microsoft-365-userloggedin-via-oauth-code.html)
- Elastic's Tycoon2FA AiTM rule: `UserLoggedIn` with either (ApplicationId `29d9ed98-…` and ObjectId Exchange `00000002-0000-0ff1-ce00-000000000000` or Graph) or (ApplicationId = ObjectId = `4765445b-32c6-49b0-83e6-1d93765276ca`, the Office web client), with a user agent of `node`, `axios*` or `undici`.: [Elastic rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_tycoon_o365)
- AiTM signal: two UserLoggedIn events sharing a SessionId from different IPs or user agents.: [Splunk blog](https://www.splunk.com/en_us/blog/security/hunting-m365-invaders-blue-team-s-guide-to-initial-access-vectors)
- CmsiInterrupt (50199) = the user was asked to confirm the app they are signing into. This is consistent with the device-code confirmation page.: [MS AADSTS](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes)

### Inferences
- A practical MFA heuristic per InterSystemsId group:
  - **"MFA satisfied"**: a SAS:EndAuth or SAS:ProcessAuth record with ErrorNumber 0, or a 50074/50076 interrupt followed by ErrorNumber 0.
  - **"MFA required, not completed"**: 50074/50076 with no later success.
  - **"MFA failed"**: 500121.
  - **"Single-factor"**: only Login:login with ErrorNumber 0 and no SAS step. This may be wrong when a session token or SSO already carried an MFA claim.
- Phishing-resistant method bits (262144 WHfB, 33554432/67108864 passkeys, 2097152 certificate) can serve as a strong "legitimate" feature.

### Gaps
- No official Microsoft definition exists for the SAS:* / Cmsi:Cmsi / Kmsi:kmsi RequestTypes.
- I did not find a fetched source documenting device-code-specific RequestType values beyond Cmsi:Cmsi, such as an "OAuth2:DeviceAuth"-style value.

## 6. Geolocation in the UAL

### Takeaway
None of the fetched schema or sample sources contain any location, city, country or ASN field in RecordType 15 AuditData. Location must be derived from ActorIpAddress / ClientIP with GeoIP/ASN enrichment. In contrast, the Entra sign-in logs include location.

### Cited Findings
- The STS Logon schema and the Azure AD schema list only IP fields (ClientIP, ActorIpAddress) and no location fields.: [MS Learn schema](https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema)
- The real sample record has no geo fields.: [MS Q&A example](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)
- Elastic's detections rely on `source.as.number` and `source.ip`, which their ingest pipeline enriches, not native UAL fields.: [Elastic rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/o365/initial_access_identity_oauth_device_code_grant_unusual_source_asn)
- Microsoft recommends the Entra sign-in logs (via Azure Monitor / Event Hub) for richer sign-in detail.: [MS Q&A 1332954](https://learn.microsoft.com/en-us/answers/questions/1332954/microsoft-office-365-workload-azure-active-directo)

### Inferences
- Use offline GeoIP/ASN databases (country, ASN, hosting/VPN flags) on ActorIpAddress. The IP may be IPv6. Note that ClientIP sometimes has a port appended or is null for Entra events.

### Gaps
- I found no official statement that explicitly says "the UAL has no geolocation". This conclusion comes from the absence of such fields in the schema and samples.
