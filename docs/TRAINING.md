# Training

## Pipeline (`node training/train.js`)

1. **Generate** labelled synthetic UAL records (`training/synthetic.js`): 300 users, 35 days each, 1 to 3 injected scenarios per user after a 12 day learning period.
2. **Round trip** through CSV: records are written in the native export layout and parsed back with `src/ual.js`, so training uses the exact code path of the app.
3. **Extract** the 27 features with `src/features.js` (hour features in each user's local time zone).
4. **Split by user** 70 / 15 / 15 (train / validation / test).
5. **Fit the scaler** (mean, std) on the training split only.
6. **Train**, on identical splits: the FT-Transformer with 1 block (primary, AdamW), a 2 block FT-Transformer (depth check), the 27-16-8-3 MLP and a logistic regression. All use balanced class weights and early stopping on validation macro F1 with best weights restored.
7. **Write** `src/weights.js`, `docs/WEIGHTS.md`, `docs/WEIGHTS_MLP.md`, `docs/EVALUATION.md` and the `examples/` files.

Options: `--users 300 --seed 1337 --epochs 80 --skip-deep 1` (skip the 2 block run). A full run takes about 4 minutes (the 2 block Transformer is most of it) and is deterministic for a given seed.

After retraining run:

```bash
node training/export_features.js   # example features + JS probabilities
node training/build.js             # embeds examples, rebuilds dist/ single file
python3 training/export_excel.py   # regenerates the Transformer workbook
python3 training/export_excel_mlp.py   # regenerates the MLP baseline workbook
node tests/run-tests.js
```

## Simulated normal behavior

Each synthetic user has a home city and time zone, working hours, a corporate laptop (registered, compliant), a phone, sometimes an unregistered home PC, an office IP, a home IP (occasional DHCP change) and a mobile carrier pool. Normal logins happen in working hours (weekends rarely), with MFA on 10 to 35% of logins (`50074`/`50076` interrupt then `SAS:EndAuth`), occasional `50126` typos followed by success, and `50140` KMSI prompts.

## Injected scenarios

| Scenario | Label | What is simulated | Based on |
|---|---|---|---|
| `benign_business_trip` | benign | Foreign country 22 h after last login, corporate laptop, MFA | Hard negative for "new country" |
| `benign_new_phone` | benign | New registered phone from home IP with MFA | Hard negative for "new device" |
| `benign_late_night` | benign | Known device, home IP, 22:00 to 24:00 | Hard negative for "off hours" |
| `susp_new_country_mfa` | suspicious | Plausible travel to an unusual country, unregistered device, MFA completed | |
| `susp_offhours_new_device` | suspicious | 01:00 to 05:00, new residential IP in home country, unregistered device, no MFA | |
| `susp_vpn_known_device` | suspicious | Known laptop via commercial VPN egress | Huntress VPN statistics |
| `susp_few_bad_passwords` | suspicious | 2 to 4 `50126` from a new residential IP | |
| `susp_legacy_auth_fail` | suspicious | Failed `BAV2ROPC` attempt | Elastic legacy auth rule |
| `susp_mfa_denied` | suspicious | MFA prompt then `500121`, new IP | |
| `susp_ca_block_new_country` | suspicious | `53003` from a new country (password correct) | Huntress |
| `susp_device_code_home_country` | suspicious | `Cmsi:Cmsi` via broker from a new home country IP | |
| `mal_impossible_travel` | malicious | Success from far away minutes after a home login, mostly hosting IPs | Elastic 800 km/h, 500 km |
| `mal_aitm_token_replay` | malicious | Victim's MFA interrupt, then proxy success from hosting IP with axios / node UA and the **same SessionId**, then token use | Proofpoint, Splunk, Expel |
| `mal_device_code_phish` | malicious | `50199` then `Cmsi:Cmsi` success, Authentication Broker app, hosting IP, Graph | Elastic, Volexity / Microsoft reporting |
| `mal_password_spray` | malicious | 6 to 40 `50126` (later `50053`) from rotating hosting IPs with scripted UAs | Splunk, Proofpoint |
| `mal_bruteforce_success` | malicious | Burst of failures then success from the same IP | |
| `mal_mfa_fatigue` | malicious | 4 to 12 alternating `50074` / `500121` then success | Splunk |
| `mal_legacy_auth_success` | malicious | Successful `BAV2ROPC` from abroad | Elastic |
| `mal_tor_login` | malicious | Success from a Tor exit | |

About 5% of IPs have their enrichment dropped so the network learns to handle `geo_unknown`.

## Labelling philosophy

* **Malicious** = matches a documented attack technique with high confidence.
* **Suspicious** = anomalous but plausibly legitimate; would be worth a human look.
* **Benign** = consistent with the user's history, including the hard negatives above.

These boundaries are judgment calls. A different SOC might call `susp_ca_block_new_country` malicious. Encode your own policy by relabelling.

## Retraining on real data (recommended)

1. Export UAL sign-ins for a set of users over 30+ days (native layout) and enrichment for every IP.
2. Produce features with the app (**Download results CSV**) or `F.extract()` in Node.
3. Label rows from closed incidents and analyst triage (benign / suspicious / malicious). Keep the user split: never put one user's records in both train and test.
4. Replace `buildDataset()` in `train.js` with a loader for your labelled feature rows (the rest of the pipeline is unchanged).
5. Compare the Transformer with the MLP and logistic regression baselines, measure recall at the analyst review budget you can afford, and recalibrate probabilities (temperature scaling on validation) if you will threshold them.
6. Consider keeping a share of synthetic attack scenarios to cover rare techniques you have no labels for, and validate against attacks injected in a test tenant.
