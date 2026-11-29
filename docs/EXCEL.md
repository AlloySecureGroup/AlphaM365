# Excel models

| Workbook | Model | Formulas | Size |
|---|---|---:|---:|
| `excel/AlphaM365_Transformer_Model.xlsx` | **FT-Transformer (primary)** | 446,505 | 3.5 MB |
| `excel/AlphaM365_MLP_Baseline.xlsx` | MLP 27-16-8-3 (baseline) | 70,033 | 0.6 MB |

Both are live formulas only: no macros, no add-ins, no external links. Paste k logins into `Input` and every layer recalculates. Both were verified against the JavaScript models on all 107 example rows: maximum probability difference 6e-16, zero verdict mismatches, zero formula errors.

## Transformer workbook tabs

| # | Tab | Layer | What is on it |
|---|---|---|---|
| 1 | `README` | | How to use, sheet map, colour legend, model card, limitations |
| 2 | `Feature_Dictionary` | | 27 inputs (tokens): definition, UAL source, scaler stats, importance rank |
| 3 | `Input` | | **Paste k logins**, rows 8 to 1007. Pre-filled with 107 example rows |
| 4 | `L0_Standardize` | preprocessing | `x' = (x - mean)/std`; column B is the [CLS] slot (= 1) so column position = token index |
| 5 | `L1_Tokenizer` | feature tokenizer | Wtok (27 x 16), btok (27 x 16), [CLS] (16), plus a **Token Inspector**: type a login number, see its 28 x 16 token matrix |
| 6 | `L2_Attention` | self-attention scores | Per login: 4 heads x 28 scores, max, softmax denominator, 4 x 28 attention weights. Right: Wq, Wk, and derived tables q_cls, K_cls, KA, KC, alpha, beta |
| 7 | `L3_Attn_Output` | attention output + residual | Per login: Z (16), O = Wo Z + bo (16), U = cls + O (16). Right: Wv, Wo, derived VA, VC |
| 8 | `L4_FeedForward` | LayerNorm + FFN + residual | Per login: mean, variance, LN(U) (16), ReLU hidden (32), F (16), Y = U + F (16). Right: LN gain/bias, eps, W1 + b1, W2 + b2 |
| 9 | `L5_Head` | classification head | Per login: LN(Y), ReLU, 3 logits. Right: LN gain/bias, Wh + bh |
| 10 | `Output` | softmax | P(benign), P(suspicious), P(malicious), verdict, confidence, risk score, match vs expected label, summary, chart |

### How attention fits in Excel exactly

A naive layout would compute 28 tokens x 16 dims x 3 projections (Q, K, V) for every login, about 1,300 cells per row before attention even starts. Two properties of the FT-Transformer make a compact, **exact** layout possible:

1. The tokenizer is affine in each scalar input: `T_j = x'_j Wtok[j] + btok[j]`.
2. The first block has no LayerNorm before attention.

So keys and values are affine in `x'_j` as well:

```
K_j = x'_j (Wk Wtok[j]) + (Wk btok[j] + bk)  =  x'_j KA[j] + KC[j]
V_j = x'_j (Wv Wtok[j]) + (Wv btok[j] + bv)  =  x'_j VA[j] + VC[j]
```

and, because the [CLS] query is fixed in a 1 block model, every attention score is a straight line in its feature value:

```
s_h,j = Q_cls,h . K_j,h / sqrt(4)  =  x'_j * alpha[h,j] + beta[h,j]
```

The workbook computes `q_cls`, `K_cls`, `KA`, `KC`, `alpha`, `beta`, `VA`, `VC` **once, by formula, from the raw trained weights** (green cells next to the grey weight matrices). Each login then needs only 112 scores, 112 attention weights, 16 value sums, and so on. If you change a weight in a grey cell, the derived tables and every login update.

This is also why the Excel export requires the shipped 1 block configuration: in a deeper model the [CLS] query depends on the login and the first block's outputs pass through LayerNorm, so the folding no longer applies. The web app and JavaScript library support any depth.

### Reading one login across the layers

Row 8 is login #1 on every per row sheet (`L0`, `L2` to `L5`, `Output`), row 9 is login #2, and so on. For example, for row 8:

* `L0_Standardize!C8:AC8` holds the 27 standardized features.
* `L2_Attention` row 8 shows how strongly each head's [CLS] query attends to each token.
* `L3_Attn_Output` row 8 shows what the attention gathered (Z) and the updated [CLS] state (U).
* `L4_FeedForward` row 8 shows the FFN refining that state (Y).
* `L5_Head` row 8 gives the three logits, and `Output` row 8 the probabilities and verdict.

## Conventions (both workbooks)

* **k is any number up to 1000.** Every formula is wrapped in `IF(Input!$A{row}="","",...)`; rows without a RowID stay blank and are not counted.
* **Colours.** Yellow fill + blue text: your inputs. Grey fill + blue text: trained parameters. Green fill: derived parameter tables (formulas over parameters, not per login). Green text: links to another sheet. Black: same sheet formulas. Signed values use a blue (negative) to white to red (positive) scale; attention weights and ReLU outputs use white to blue.
* **Header comments** define every column; weight matrices are labelled `out \ in` with head membership (`q5 (h1)` = query dimension 5, head 1).
* **Frozen panes** keep RowID and headers in view; **data validation** on `Input!E` offers benign / suspicious / malicious.

## Getting features into Input

History based features (novelty, velocity, travel) need the user's earlier logins, so they are computed by `src/features.js`:

1. Web app: load the UAL CSV (and enrichment), **Classify logins**, **Download results CSV**.
2. Copy the 27 `f_hour_sin` ... `f_session_multi_ip` columns.
3. Clear `Input!A8:AF1007`, put a RowID in column A for each row, paste the 27 columns at `F8`.

`examples/sample_features.csv` has the same layout plus the JavaScript probabilities of both models for checking.

## More than 1000 rows

Fill row 1007 down on every per row sheet and widen the `Output` summary ranges, or change `MAX_ROWS` in `training/export_excel.py` / `training/export_excel_mlp.py` and regenerate. Each additional 1000 logins adds about 440,000 formulas to the Transformer workbook.

## Regenerating

```bash
node training/train.js            # retrain (writes src/weights.js)
node training/export_features.js  # example features + reference probabilities
python3 training/export_excel.py      # Transformer workbook
python3 training/export_excel_mlp.py  # MLP baseline workbook
```
