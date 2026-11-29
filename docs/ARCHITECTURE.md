# Architecture

The primary model is an **FT-Transformer** (Feature Tokenizer + Transformer; Gorishniy, Rubachev, Khrulkov and Babenko, *Revisiting Deep Learning Models for Tabular Data*, NeurIPS 2021), the standard way to apply the Transformer architecture to tabular data such as engineered login features. An MLP and a logistic regression are kept as baselines and trained on identical data. Sources: [RESEARCH.md](RESEARCH.md).

Implementation: `src/transformer.js` (forward pass, hand written backpropagation, AdamW), verified against finite differences in `tests/run-tests.js`.

## 1. Problem framing

* **Unit of classification:** one UAL sign-in record (`RecordType 15`, `UserLoggedIn` / `UserLoginFailed`).
* **Context:** the same user's earlier records, turned into 27 behavioral features by `src/features.js` (see [FEATURES.md](FEATURES.md)).
* **Output:** benign (0), suspicious (1), malicious (2). Mutually exclusive, so softmax + cross entropy.

## 2. Why a Transformer on tabular features

A Transformer works on a *set of tokens*. FT-Transformer turns **each feature into its own token**, so self-attention can model interactions between features *per login*, for example "a new IP range matters a lot when MFA was not completed and the device is unregistered, and much less when the corporate laptop completed MFA". An MLP has to learn such interactions implicitly in its hidden layers; a Transformer represents them through attention and residual token updates. On tabular benchmarks FT-Transformer is among the strongest deep models (Gorishniy et al., 2021), though no architecture wins everywhere (Grinsztajn et al., 2022), which is why baselines are reported side by side.

## 3. Layer diagram (shipped configuration)

```
 27 raw features x ──► standardize x' = (x - mean) / std
                         │
                         ▼
 ┌──────────────────────────────────────────────────────────────────┐
 │ Feature tokenizer   T_j = x'_j * Wtok[j] + btok[j]   j = 1..27    │  27 tokens x 16
 │ [CLS] token         T_0 = cls (learned)                           │  + 1 token  x 16
 └──────────────────────────────────────────────────────────────────┘
                         │ 28 x 16
 ┌───────────────────────▼──────── Transformer block (x 1) ─────────┐
 │ Multi-head self-attention, 4 heads x 4 dims                       │
 │   Q = Wq T_0 + bq   (query: [CLS] row only, last block)           │
 │   K = Wk T + bk,  V = Wv T + bv   (keys / values: all 28 tokens)  │
 │   A_h = softmax( Q_h K_h^T / sqrt(4) )      Z = concat_h A_h V_h   │
 │   U = T_0 + Wo Z + bo                         (residual)          │
 │ Feed forward, pre LayerNorm                                       │
 │   Y = U + W2 ReLU( W1 LayerNorm(U) + b1 ) + b2   16 -> 32 -> 16    │
 └───────────────────────────────────────────────────────────────────┘
                         │ [CLS] state, 16
 Head                    z = Wh ReLU( LayerNorm(Y) ) + bh               3 logits
 Output                  p = softmax(z)    verdict = argmax(p)
```

Two details follow the FT-Transformer paper exactly:

* **No LayerNorm before attention in the first block.** Tokens enter attention directly; later blocks (when `blocks > 1`) use pre-norm on both sublayers.
* **The last block computes only the [CLS] row.** Only [CLS] is read out, so the other 27 output rows of the last block are never needed. This is mathematically identical to computing all 28 rows and taking row 0.

## 4. Parameters

| Component | Tensors | Shape | Count |
|---|---|---|---:|
| Feature tokenizer | Wtok, btok | 27 x 16 each | 864 |
| [CLS] token | cls | 16 | 16 |
| Attention | Wq, Wk, Wv, Wo (+ biases) | 16 x 16 (+16) each | 1,088 |
| Feed forward | LN gain/bias, W1 + b1, W2 + b2 | 16+16, 32 x 16 + 32, 16 x 32 + 16 | 1,104 |
| Head | LN gain/bias, Wh + bh | 16+16, 3 x 16 + 3 | 83 |
| **Total** | | | **3,155** |

Every value is listed in [WEIGHTS.md](WEIGHTS.md), browsable on the app's **Network** tab, and laid out on the layer worksheets of `excel/AlphaM365_Transformer_Model.xlsx`.

## 5. Why this size

* **Width d = 16, 4 heads of 4.** The FT-Transformer reference uses d = 192 for datasets with hundreds of thousands of rows. With about 19,500 training records and 27 binary-heavy features, d = 16 keeps the parameter count (3,155) roughly six times smaller than the training set while giving each head enough room to attend to different feature groups.
* **FFN width 32 (2 x d).** The paper uses about 4/3 x d with ReGLU; a plain ReLU FFN at 2 x d is simpler to audit and to express in Excel, with similar capacity.
* **Depth: 1 block, tested against 2.** Both were trained on identical splits. The 2 block model (5,379 parameters) peaked at epoch 3 with validation macro F1 0.973 and test 0.976; the 1 block model reached validation 0.986 and test 0.979. The extra depth overfit this data size, so 1 block is shipped. `train.js` keeps the 2 block run in every evaluation so this decision is rechecked when you retrain on real data. Set `TCFG.blocks` to change the shipped depth (the web app supports any depth; the Excel export requires 1 block, see [EXCEL.md](EXCEL.md)).

## 6. Initialization

| Tensor | Init | Source |
|---|---|---|
| Wtok, btok, cls | Uniform(-1/sqrt(d), 1/sqrt(d)) | FT-Transformer reference code |
| Wq, Wk, Wv, Wo, W2, Wh | Glorot normal N(0, 2/(fan_in+fan_out)) | Glorot and Bengio, 2010 |
| W1 (feeds ReLU) | He normal N(0, 2/fan_in) | He et al., 2015 |
| Biases | 0 | |
| LayerNorm gain / bias | 1 / 0 | Ba et al., 2016 |

Seeded PRNG (mulberry32): the same seed reproduces the same model.

## 7. Training

| Setting | Value | Notes |
|---|---|---|
| Loss | Class weighted cross entropy | Output gradient `p - y` scaled by the class weight |
| Class weights | `n / (k n_c)`: benign 0.349, suspicious 19.27, malicious 12.36 | 95% of records are benign |
| Optimizer | **AdamW**, lr 1e-3, beta1 0.9, beta2 0.999, eps 1e-8 | Loshchilov and Hutter, 2019; the FT-Transformer paper also uses AdamW |
| Weight decay | 1e-4, decoupled, on weight matrices and Wtok only | Not on biases, LayerNorm parameters or [CLS] |
| Batch | 64, reshuffled each epoch | |
| Dropout | none | Early stopping and weight decay were sufficient at this size; the paper's attention / FFN dropout can be added if retraining on larger data overfits |
| Early stopping | validation macro F1, patience 10, best weights restored | Best epoch 19 |
| Split | by **user**, 70 / 15 / 15 | No user appears in two splits |

## 8. Results (synthetic data, held-out users)

| Model | Parameters | Val macro F1 | Test macro F1 | Suspicious F1 | Malicious F1 |
|---|---:|---:|---:|---:|---:|
| **FT-Transformer, 1 block** | 3,155 | **0.986** | **0.979** | 0.949 | 0.990 |
| FT-Transformer, 2 blocks | 5,379 | 0.973 | 0.976 | | |
| MLP 27-16-8-3 | 611 | 0.974 | 0.951 | 0.881 | 0.974 |
| Logistic regression | 84 | 0.939 | 0.949 | | |

The Transformer's gain is mostly on the hard **suspicious** class (precision 0.925 vs 0.804 for the MLP), i.e. fewer benign logins escalated for review. Full tables: [EVALUATION.md](EVALUATION.md).

## 9. Explaining a verdict

Two complementary views, both in the app and documented per login:

* **Contributions (why):** gradient x input on the verdict class logit, `x'_i * dz_verdict / dx'_i`, computed by backpropagating through the whole Transformer to the standardized inputs. Logits are used instead of probabilities because probabilities saturate near 0 and 1.
* **Attention (where it looked):** the [CLS] query's softmax weights over the 28 tokens, per head.

Be careful with attention. In this model the [CLS] attention is fairly diffuse on average: averaged over the test set every token gets between 3.4% and 3.7% (uniform would be 3.6%). Individual heads do focus on specific logins (single head weights in the example file range from 0.6% to 18%), but no token dominates in general. The decision is carried mostly by *what* the value vectors contain (which depends on each feature value), not by sharp attention peaks. Attention weight is therefore not a measure of importance (Jain and Wallace, 2019); use the contribution bars for "why".

## 10. Decision rule and calibration

Verdict = `argmax(p)`; risk score = `0.5 p_suspicious + p_malicious` for sorting queues. Class weighting shifts probability mass toward rare classes, which favors recall in triage but means probabilities are not calibrated frequencies. Fit temperature scaling on validation data after retraining if you will threshold probabilities.

## 11. Baselines kept in the repo

* **MLP** 27-16-8-3, ReLU, He init, Adam, L2 1e-4, dropout 0.1 (`src/model.js`, weights in [WEIGHTS_MLP.md](WEIGHTS_MLP.md), workbook `excel/AlphaM365_MLP_Baseline.xlsx`). The app shows its verdict under every Transformer verdict.
* **Logistic regression** 27 to 3 (same code with no hidden layer), reported in evaluation only.

If, after retraining on your own labelled data, the Transformer does not clearly beat these baselines, prefer the simpler model.
