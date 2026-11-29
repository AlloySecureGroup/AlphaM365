# AlphaM365

**Championship-grade AI, built to defend Microsoft 365.**

AlphaM365 is an open, fully inspectable deep learning defender for Microsoft 365 sign-ins. A Transformer reads Unified Audit Log (UAL) login records and classifies every login as **benign**, **suspicious** or **malicious**, then shows exactly why. The goal is a defender with the strength that game-playing AI reached at Go and chess. Today's release is the first step toward that goal.

![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

---

AlphaM365 is built on an **FT-Transformer** (the Feature Tokenizer Transformer architecture for tabular data) and ships three ways:

1. **Single page web app** (`index.html`, or the one-file `dist/alpham365.html`). Drop in a user's UAL CSV export, get a verdict and an explanation for every login. Runs 100% in the browser, no server, no CDN, no data leaves the page.
2. **Excel workbooks** (`excel/AlphaM365_Transformer_Model.xlsx`, plus `excel/AlphaM365_MLP_Baseline.xlsx`). The same trained Transformer as live formulas: paste k rows into `Input`, each layer (tokenizer, attention, attention output, feed forward, head) is a worksheet with its weights and biases, `Output` is the last tab.
3. **Plain JavaScript library + Node training pipeline** (`src/`, `training/`) with zero dependencies and hand written, gradient checked backpropagation, so you can retrain on your own labelled data.

```
UAL CSV ─► ual.js ─► geo.js ─► features.js ─► standardize ─► 27 feature tokens + [CLS] ─► self-attention (4 heads) ─► FFN ─► [CLS] head ─► 3 softmax
(parse)    (normalize) (IP enrich) (27 behavioral features)               (transformer.js, weights.js; MLP baseline alongside)
```

> **Read [Limitations](#limitations) first.** The shipped weights were trained on *synthetic* UAL data built from public attack research. Treat it as a reference implementation and a triage aid. Retrain on analyst labelled data from your own tenant before relying on it.

---

## Vision and honest status

Game-playing AI became superhuman by combining deep networks with self-play: millions of games against itself, learning from every win and loss. AlphaM365 aims to bring that recipe to identity defense, where the "game" is attacker versus defender over a Microsoft 365 tenant.

| Stage | What it means | Status |
|---|---|---|
| 1. See the board | Parse UAL sign-ins correctly, engineer 27 behavioral features per login | **Done** |
| 2. Evaluate positions | A Transformer that scores each login benign / suspicious / malicious, explainable to analysts | **Done** (this release, trained on synthetic data) |
| 3. Learn from real games | Retrain on analyst labelled tenant data; calibrate; measure recall at a fixed review budget | Next |
| 4. Self-play | An attacker model generates new evasive login sequences, the defender learns from them, repeat | Planned |
| 5. Plan ahead | Model whole sessions and user histories, not single logins; recommend responses | Planned |

Be clear about where it stands: today's model is a supervised classifier trained on simulated attacks. It is strong on the patterns it was taught (test macro F1 0.979 on held-out synthetic users) but it has not yet faced real adversaries, and it should be used as a triage aid, not an automated control.

---

## Quick start

| I want to... | Do this |
|---|---|
| Try it now | Open `dist/alpham365.html` in any modern browser and click **Load example**. |
| Classify a real user | Export the user's audit log (below), open the app, drop the CSV, optionally drop an IP enrichment CSV, set the user's UTC offset, click **Classify logins**. |
| Inspect the math in Excel | Open `excel/AlphaM365_Transformer_Model.xlsx`, start at the `README` tab. |
| Retrain | `npm run all` (train, export features, build app, regenerate both workbooks) |
| Run tests | `node tests/run-tests.js` |

Requirements: a browser for the app. Node 18+ for training, build and tests (no `npm install` needed). Python 3 with `openpyxl` only to regenerate the workbook.

### Getting a UAL export for one user

Purview portal: **Audit > Search**, set the date range, **Users** = the account, **Record types** = `AzureActiveDirectoryStsLogon` (or **Operations** = `UserLoggedIn`, `UserLoginFailed`), run the search, then **Export**. Other record types in the file are skipped automatically.

PowerShell (Exchange Online Management):

```powershell
Connect-ExchangeOnline
Search-UnifiedAuditLog -StartDate (Get-Date).AddDays(-30) -EndDate (Get-Date) `
  -UserIds user01@example.com -RecordType AzureActiveDirectoryStsLogon `
  -Operations UserLoggedIn,UserLoginFailed -ResultSize 5000 |
  Select-Object CreationDate,UserIds,Operations,RecordType,AuditData |
  Export-Csv .\ual_user01.csv -NoTypeInformation -Encoding UTF8
```

The parser also accepts "flattened" exports (AuditData expanded into columns, for example by Excel Power Query) and extra enrichment columns. Details: [docs/UAL_SCHEMA.md](docs/UAL_SCHEMA.md).

### IP enrichment (strongly recommended)

**The UAL contains no geolocation.** Location, ASN and hosting/VPN/Tor flags must come from an IP intelligence source (MaxMind GeoLite2, ipinfo, IP2Location, your SIEM). Provide a CSV:

```
ip,country,city,latitude,longitude,asn,asn_org,is_hosting,is_vpn,is_tor
11.2.0.82,US,Seattle,47.61,-122.33,AS7922,Comcast Cable,false,false,false
```

`ip` may be an exact address or an IPv4 CIDR. Without enrichment the network is told `geo_unknown = 1` and the travel features are zero.

---

## Repository layout

```
alpham365/
├── index.html                  SPA entry point (classic scripts, works from file://)
├── dist/alpham365.html   Same app, everything inlined into one file
├── src/
│   ├── csv.js                  RFC 4180 CSV parser (handles JSON inside quoted fields)
│   ├── ual.js                  UAL row -> normalized login event
│   ├── geo.js                  IP enrichment lookup, hosting ASN heuristics, haversine
│   ├── features.js             27 feature definitions and extraction (per user history)
│   ├── transformer.js          FT-Transformer: tokenizer, multi-head attention, LayerNorm, FFN, backprop, AdamW
│   ├── model.js                MLP baseline: forward, backprop, Adam, dropout, L2, attribution
│   ├── weights.js              GENERATED trained Transformer + MLP, scaler, metadata
│   ├── examples.js             GENERATED embedded example data for the demo button
│   ├── app.js                  UI
│   └── styles.css
├── training/
│   ├── synthetic.js            Labelled synthetic UAL generator (18 scenarios)
│   ├── train.js                Trains Transformer (1 and 2 blocks), MLP, LogReg; writes docs
│   ├── export_features.js      Example features + JS probabilities (Excel cross check)
│   ├── build.js                Embeds examples, builds dist/ single file
│   ├── export_excel.py         Builds the Transformer workbook
│   └── export_excel_mlp.py     Builds the MLP baseline workbook
├── excel/
│   ├── AlphaM365_Transformer_Model.xlsx     Primary model, one worksheet per layer
│   └── AlphaM365_MLP_Baseline.xlsx          Baseline model
├── examples/
│   ├── sample_ual_user01.csv     31 days of one user's sign-ins (native UAL layout)
│   ├── sample_ip_enrichment.csv       Matching IP enrichment
│   ├── sample_answer_key.csv          Ground truth label + scenario for every record
│   └── sample_features.csv            The 27 features per record (paste into Excel)
├── docs/
│   ├── ARCHITECTURE.md         Layers, connections, init, loss, optimizer, why
│   ├── FEATURES.md             Every input: definition, source field, rationale
│   ├── WEIGHTS.md              GENERATED: every Transformer parameter, scaler, attention stats
│   ├── WEIGHTS_MLP.md          GENERATED: every MLP baseline parameter
│   ├── EVALUATION.md           GENERATED: all four models compared, per scenario
│   ├── TRAINING.md             Synthetic scenarios, labelling, retraining on real data
│   ├── UAL_SCHEMA.md           UAL fields, error codes, MFA and device code semantics
│   ├── EXCEL.md                Workbook design and how to use it
│   ├── RESEARCH.md             Research report behind the design, with sources
│   └── research_notes/         Raw research notes
└── tests/run-tests.js          MLP and Transformer gradient checks, parser tests, end to end tests
```

---

## The model at a glance

| Item | Value | Why (details in [ARCHITECTURE.md](docs/ARCHITECTURE.md)) |
|---|---|---|
| Architecture | FT-Transformer (Gorishniy et al., NeurIPS 2021) | The Transformer formulation for tabular features: every feature is a token |
| Tokens | 27 feature tokens + 1 learned [CLS], width d = 16 | `T_j = x'_j * Wtok[j] + btok[j]`; the verdict is read from [CLS] |
| Attention | Multi-head self-attention, 4 heads x 4 dims, residual | Lets features be weighed against each other per login |
| Feed forward | Pre-LayerNorm, 16 -> 32 ReLU -> 16, residual | Position wise FFN of the Transformer block |
| Depth | 1 block (2 blocks tested, overfit at this data size) | Validation macro F1 0.986 vs 0.973 |
| Head | LayerNorm -> ReLU -> linear -> softmax (3 classes) | benign / suspicious / malicious |
| Parameters | 3,155 | Tokenizer 880, attention 1,088, FFN 1,104, head 83 |
| Loss | Class weighted cross entropy | Classes are heavily imbalanced (95% benign) |
| Optimizer | AdamW, lr 1e-3, weight decay 1e-4, batch 64, early stopping | As in the FT-Transformer paper |
| Explanation | gradient x input on the verdict logit, plus [CLS] attention maps | "Why" and "where it looked" |
| Baselines | MLP 27-16-8-3 (611 params) and logistic regression | Reported side by side; MLP verdict shown in the app |

Every weight and bias is listed in [docs/WEIGHTS.md](docs/WEIGHTS.md), browsable on the app's **Network** tab, and laid out on the layer worksheets of the Excel model.

### The 27 inputs

| Group | Features |
|---|---|
| Time | `hour_sin`, `hour_cos`, `is_weekend`, `hour_rarity` |
| Authentication outcome | `login_failed`, `err_bad_credential`, `err_lockout`, `err_mfa_failed`, `mfa_interrupt`, `mfa_completed`, `ca_blocked` |
| Client / protocol | `legacy_auth`, `device_code_flow`, `ua_scripted` |
| Device | `device_unregistered`, `device_unmanaged`, `device_new` |
| Network / location | `ip_prefix_new`, `country_new`, `ip_anonymizer`, `geo_unknown`, `travel_speed_log`, `impossible_travel` |
| Velocity / sequence | `failures_60m_log`, `distinct_ips_24h_log`, `mfa_challenges_10m_log`, `session_multi_ip` |

These map directly onto the attributes you asked for: **IP address** (`ip_prefix_new`, `ip_anonymizer`, `distinct_ips_24h_log`), **location** (`country_new`, `travel_speed_log`, `impossible_travel`, `geo_unknown`), **time** (`hour_*`, `is_weekend`), **browser** (`ua_scripted`, `legacy_auth`, device OS/browser novelty), **MFA prompt** (`mfa_interrupt`, `mfa_completed`, `err_mfa_failed`, `mfa_challenges_10m_log`), **device code** (`device_code_flow`), plus the additions research showed matter most: error code semantics, device registration and compliance, password spray velocity and session token replay. Full definitions: [docs/FEATURES.md](docs/FEATURES.md).

---

## Results (synthetic data)

Held-out **users** (not just held-out rows), 4,282 test records, same splits for every model:

| Model | Parameters | Test macro F1 | Suspicious F1 | Malicious F1 |
|---|---:|---:|---:|---:|
| **FT-Transformer, 1 block (primary)** | 3,155 | **0.979** | 0.949 | 0.990 |
| FT-Transformer, 2 blocks | 5,379 | 0.976 | | |
| MLP 27-16-8-3 | 611 | 0.951 | 0.881 | 0.974 |
| Logistic regression | 84 | 0.949 | | |

The Transformer's gain is mostly on the hard suspicious class (precision 0.925 vs 0.804 for the MLP). Full numbers and the per scenario breakdown: [docs/EVALUATION.md](docs/EVALUATION.md).

The bundled example (one user, 107 records, 10 injected scenarios) is classified 100% in line with its answer key by both models, and the Excel workbooks reproduce the JavaScript probabilities to within 6e-16 on every row.

---

## Limitations

- **Synthetic training labels.** No public labelled UAL attack dataset exists. Scores measure agreement with the simulated scenarios in `training/synthetic.js`, not real world detection rates. Some learned weights are synthetic artifacts (for example `geo_unknown` and time of day rank higher than they should, because of how the simulation drops enrichment and schedules attacks). Retrain on your own data.
- **UAL only.** The UAL has interactive sign-ins only, no Entra risk scores, no explicit "MFA satisfied" flag, and no device code protocol field. Some signals are therefore inferred (MFA from `SAS:EndAuth` and error 50074/50076 sequences; device code from `Cmsi:Cmsi` and the Authentication Broker app id).
- **Undocumented fields.** Microsoft does not document `RequestType` values or the `UserAuthenticationMethod` bitfield; meanings come from practitioner research. One report says UAL `IsCompliant` / `IsCompliantAndManaged` may be inverted relative to Entra; verify against your tenant.
- **Cold start.** Novelty features are forced to 0 until the user has 5 prior successful logins in the file. Export at least two to four weeks of history.
- **Attention is not explanation.** The [CLS] attention is fairly diffuse; use the contribution bars, not attention weights, to explain a verdict.
- **Triage, not control.** Use alongside Defender for Cloud Apps / Entra ID Protection, not as an automated block.

---

## Security notes

- The app treats every CSV value as untrusted and HTML escapes it before display.
- No network requests are made. You can verify with the browser dev tools network tab.
- Audit logs contain personal data. Handle exports according to your organization's data handling policy.

## License

AlphaM365 is released under the MIT License. See [LICENSE](LICENSE).
