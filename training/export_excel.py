#!/usr/bin/env python3
"""
export_excel.py
---------------
Builds excel/AlphaM365_Transformer_Model.xlsx: the trained FT-Transformer as a live
Excel model. Paste k rows of features into Input and every layer recomputes
with ordinary formulas (no macros, no add-ins).

Sheets (left to right)
  README              how to use, sheet map, colour legend, maths, model card
  Feature_Dictionary  the 27 inputs (tokens): meaning, UAL source, scaler stats
  Input               paste up to MAX_ROWS logins (27 raw features each)
  L0_Standardize      x' = (x - mean) / std, plus the constant [CLS] slot = 1
  L1_Tokenizer        Wtok, btok, [CLS] parameters + a token inspector for one row
  L2_Attention        Wq, Wk (+ derived q_cls, alpha, beta) and per row attention
                      scores and softmax weights for 4 heads x 28 tokens
  L3_Attn_Output      Wv, Wo (+ derived value tables) and per row Z, Wo Z, residual U
  L4_FeedForward      LayerNorm, W1, W2 and per row FFN + residual Y
  L5_Head             LayerNorm, ReLU, Wh and per row logits
  Output              softmax, verdict, risk score, summary, chart

Row alignment: data row 8 is login #1 on every per row sheet.

Why some tables are "derived": the feature tokenizer is affine in each scalar
x'_j (T_j = x'_j Wtok[j] + btok[j]) and the first Transformer block has no
LayerNorm before attention (as in the FT-Transformer paper), so keys and
values are affine in x'_j too:
    K_j = x'_j (Wk Wtok[j]) + (Wk btok[j] + bk)
    V_j = x'_j (Wv Wtok[j]) + (Wv btok[j] + bv)
The workbook computes those products ONCE with formulas from the raw weights,
then each login only needs 28 x 4 scores instead of 28 x 16 x 3 projections.
The result is mathematically identical to the JavaScript forward pass; the
build verifies this on every example row.

Inputs: src/weights.js and examples/sample_features.csv
Run:    python3 training/export_excel.py
"""
import csv
import json
import os
import re

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.chart.series import DataPoint
from openpyxl.comments import Comment
from openpyxl.formatting.rule import CellIsRule, ColorScaleRule, DataBarRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter as L
from openpyxl.worksheet.datavalidation import DataValidation

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "excel", "AlphaM365_Transformer_Model.xlsx")
MAX_ROWS = 1000
R0 = 8
R1 = R0 + MAX_ROWS - 1

# ------------------------------------------------------------------ model
src = open(os.path.join(ROOT, "src", "weights.js"), encoding="utf8").read()
P = json.loads(re.search(r"NS\.pretrained = (\{.*\});\n", src, re.S).group(1))
META, SCALER = P["meta"], P["scaler"]
TM = P["transformer"]
CFG, PR = TM["cfg"], TM["p"]
if CFG["blocks"] != 1:
    raise SystemExit("The Excel export supports the shipped 1 block configuration (blocks=%d)." % CFG["blocks"])
FEATS = META["features"]
CLASSES = META["classes"]
NF, D, H, FF = len(FEATS), CFG["d"], CFG["heads"], CFG["ffn"]
DH = D // H
NT = NF + 1  # tokens incl. [CLS]
BLK = PR["blocks"][0]
HEAD = PR["head"]
TOK = ["[CLS]"] + FEATS
TSHORT = ["cls"] + FEATS

fsrc = open(os.path.join(ROOT, "src", "features.js"), encoding="utf8").read()
FDOC = {m.group(1): (m.group(2), m.group(3), m.group(4).replace("\\'", "'"))
        for m in re.finditer(r"\{ name: '([a-z0-9_]+)', group: '(\w+)', kind: '(\w+)', desc: '((?:[^'\\]|\\.)*)' \}", fsrc)}
assert len(FDOC) == NF
EXAMPLE = list(csv.DictReader(open(os.path.join(ROOT, "examples", "sample_features.csv"), encoding="utf8")))
UAL_SOURCE = {
    "hour_sin": "CreationTime (UTC) shifted by the user's UTC offset", "hour_cos": "CreationTime (UTC) shifted by the user's UTC offset",
    "is_weekend": "CreationTime, local day of week", "hour_rarity": "CreationTime of this and earlier successful logins",
    "login_failed": "Operation, ErrorNumber", "err_bad_credential": "ErrorNumber 50126/50034/50020/50056, LogonError",
    "err_lockout": "ErrorNumber 50053", "err_mfa_failed": "ErrorNumber 500121", "mfa_interrupt": "ErrorNumber 50074/50076/50072/50079",
    "mfa_completed": "RequestType SAS:EndAuth / SAS:ProcessAuth, InterSystemsId", "ca_blocked": "ErrorNumber 53003 family",
    "legacy_auth": "ExtendedProperties.UserAgent", "device_code_flow": "RequestType Cmsi:Cmsi, ApplicationId (Auth Broker)",
    "ua_scripted": "ExtendedProperties.UserAgent", "device_unregistered": "DeviceProperties.Id",
    "device_unmanaged": "DeviceProperties.IsCompliant / IsCompliantAndManaged / TrustType", "device_new": "DeviceProperties.Id or OS|BrowserType vs history",
    "ip_prefix_new": "ActorIpAddress /24 vs history", "country_new": "IP enrichment country vs history", "ip_anonymizer": "IP enrichment hosting / VPN / Tor",
    "geo_unknown": "IP enrichment missing", "travel_speed_log": "IP enrichment lat/lon + CreationTime", "impossible_travel": "derived from travel speed",
    "failures_60m_log": "failed records in prior 60 min", "distinct_ips_24h_log": "distinct ActorIpAddress in prior 24 h",
    "mfa_challenges_10m_log": "MFA interrupts / failures in prior 10 min", "session_multi_ip": "DeviceProperties.SessionId across IPs",
}

# ------------------------------------------------------------------ styles
FONT = "Arial"
f_base = Font(name=FONT, size=10)
f_title = Font(name=FONT, size=16, bold=True, color="1F3A5F")
f_sub = Font(name=FONT, size=10, italic=True, color="555555")
f_h = Font(name=FONT, size=10, bold=True, color="FFFFFF")
f_h2 = Font(name=FONT, size=12, bold=True, color="1F3A5F")
f_sec = Font(name=FONT, size=10, bold=True, color="1F3A5F")
f_bold = Font(name=FONT, size=10, bold=True)
f_input = Font(name=FONT, size=10, color="0000FF")
f_link = Font(name=FONT, size=10, color="008000")
f_calc = Font(name=FONT, size=10, color="000000")
f_mono = Font(name="Consolas", size=10)
fill_h = PatternFill("solid", fgColor="1F3A5F")
fill_h2 = PatternFill("solid", fgColor="D9E2F3")
fill_in = PatternFill("solid", fgColor="FFF2CC")
fill_param = PatternFill("solid", fgColor="F2F2F2")
fill_derived = PatternFill("solid", fgColor="E2EFDA")
fill_note = PatternFill("solid", fgColor="EEF3FA")
thin = Side(style="thin", color="BFBFBF")
box = Border(left=thin, right=thin, top=thin, bottom=thin)
wrap = Alignment(wrap_text=True, vertical="top")
center = Alignment(horizontal="center", vertical="center", wrap_text=True)
NUM = "0.0000;-0.0000;0.0000"

wb = Workbook()
wb.remove(wb.active)


def ws_new(name, tab):
    ws = wb.create_sheet(name)
    ws.sheet_properties.tabColor = tab
    ws.sheet_view.showGridLines = False
    return ws


def title(ws, text, sub, formula=None):
    ws["A1"], ws["A2"] = text, sub
    ws["A1"].font, ws["A2"].font = f_title, f_sub
    if formula:
        ws["A3"] = formula
        ws["A3"].font = Font(name="Consolas", size=10, bold=True, color="1F3A5F")


def header(ws, row, col, text, comment=None, fill=fill_h, font=f_h):
    c = ws.cell(row=row, column=col, value=text)
    c.font, c.fill, c.alignment, c.border = font, fill, center, box
    if comment:
        c.comment = Comment(comment, "AlphaM365")
        c.comment.width, c.comment.height = 330, 150
    return c


def put(ws, row, col, value, font=f_calc, fmt=None, fill=None, align=None):
    c = ws.cell(row=row, column=col, value=value)
    c.font, c.border = font, box
    if fmt:
        c.number_format = fmt
    if fill:
        c.fill = fill
    if align:
        c.alignment = align
    return c


def diverging(ws, rng):
    ws.conditional_formatting.add(rng, ColorScaleRule(start_type="min", start_color="5B8BD9", mid_type="num", mid_value=0, mid_color="FFFFFF", end_type="max", end_color="E06666"))


def heat(ws, rng):
    ws.conditional_formatting.add(rng, ColorScaleRule(start_type="num", start_value=0, start_color="FFFFFF", end_type="max", end_color="6FA8DC"))


def guard(r, expr):
    return '=IF(Input!$A{r}="","",{e})'.format(r=r, e=expr)


def rowid(ws):
    header(ws, 7, 1, "RowID")
    ws.column_dimensions["A"].width = 9
    for r in range(R0, R1 + 1):
        put(ws, r, 1, '=IF(Input!$A{r}="","",Input!$A{r})'.format(r=r), font=f_link)


def section(ws, row, col, text):
    c = ws.cell(row=row, column=col, value=text)
    c.font = f_sec
    return row + 1


def matrix_block(ws, row, col, M, row_names, col_names, fill=fill_param, font=f_input, corner=""):
    """Write a labelled matrix; returns (first data row, first data col)."""
    header(ws, row, col, corner, fill=fill_h2, font=Font(name=FONT, size=9, bold=True, color="1F3A5F"))
    for i, n in enumerate(col_names):
        header(ws, row, col + 1 + i, n, fill=fill_h2, font=Font(name=FONT, size=9, bold=True, color="1F3A5F"))
    for r, rn in enumerate(row_names):
        put(ws, row + 1 + r, col, rn, font=f_bold, fill=fill_h2)
        for c in range(len(col_names)):
            v = M[r][c] if M is not None else None
            put(ws, row + 1 + r, col + 1 + c, v, font=font, fmt=NUM, fill=fill)
    return row + 1, col + 1


def widths(ws, c0, c1, w):
    for c in range(c0, c1 + 1):
        ws.column_dimensions[L(c)].width = w


DIMS = ["e%d" % e for e in range(D)]
HID = ["f%d" % k for k in range(FF)]

# ===================================================================== README
ws = ws_new("README", "1F3A5F")
title(ws, "AlphaM365: FT-Transformer as a spreadsheet",
      "Classifies Microsoft 365 Unified Audit Log sign-ins as benign, suspicious or malicious with a Feature Tokenizer Transformer. Every parameter and every intermediate value is a visible cell.")
for c, w in (("A", 26), ("B", 66), ("C", 66)):
    ws.column_dimensions[c].width = w
r = 5


def sec(text):
    global r
    ws.cell(row=r, column=1, value=text).font = f_h2
    r += 1


def para(a, b, c=None, bold=True):
    global r
    ca = ws.cell(row=r, column=1, value=a)
    ca.font, ca.alignment = (f_bold if bold else f_base), wrap
    cb = ws.cell(row=r, column=2, value=b)
    cb.font, cb.alignment = f_base, wrap
    if c is not None:
        cc = ws.cell(row=r, column=3, value=c)
        cc.font, cc.alignment = Font(name="Consolas", size=9), wrap
    r += 1


m = META["transformer"]
sec("How to use (k rows, any k up to %d)" % MAX_ROWS)
para("Step 1", "Produce features: open the web app (index.html), load the user's UAL CSV export (+ optional IP enrichment), click 'Download results CSV'. Columns starting with f_ are the 27 raw features, in Input sheet order.")
para("Step 2", "On the Input sheet clear A8:AF%d, then paste your k rows from A8: RowID in column A, the 27 features in F:AF. Columns B:E are optional context (time, user, IP, expected label)." % R1)
para("Step 3", "Excel recalculates. Read verdicts on the Output sheet (last tab). Rows with an empty RowID are ignored, so k can be anything from 1 to %d." % MAX_ROWS)
para("Step 4", "Trace a login by staying on the same row number: row 8 is login #1 on every per row sheet. L1_Tokenizer has a Token Inspector: type a login number to see its 28 x 16 token matrix.")
para("More rows", "Fill the last formula row (1007) down on L0_Standardize, L2_Attention, L3_Attn_Output, L4_FeedForward, L5_Head and Output, and widen the Output summary ranges. Or set MAX_ROWS in training/export_excel.py and regenerate.")
r += 1
sec("Sheet map (one worksheet per layer)")
header(ws, r, 1, "Sheet")
header(ws, r, 2, "What it does")
header(ws, r, 3, "Formula (one login)")
r += 1
for a, b, c in [
    ("Feature_Dictionary", "Definitions of the 27 inputs. In a Transformer each feature becomes one token.", ""),
    ("Input", "Paste k logins. Yellow cells are yours.", "raw x (27)"),
    ("L0_Standardize", "Training set scaler. Column B is the [CLS] slot, fixed at 1.", "x'_j = (x_j - mean_j) / std_j"),
    ("L1_Tokenizer", "Feature tokenizer: one learned %d-dim weight and bias vector per feature, plus the learned [CLS] token." % D, "T_0 = cls;  T_j = x'_j * Wtok[j] + btok[j]"),
    ("L2_Attention", "Multi-head self-attention scores. The [CLS] token queries all 28 tokens in %d heads of %d dims; softmax gives the attention weights." % (H, DH), "s_h,j = Q_0,h . K_j,h / sqrt(%d);  A_h,j = softmax_j(s_h,j)" % DH),
    ("L3_Attn_Output", "Weighted sum of value vectors, output projection Wo and the residual connection.", "Z_h = sum_j A_h,j V_j,h;  U = cls + Wo Z + bo"),
    ("L4_FeedForward", "LayerNorm, position wise feed forward network (%d -> %d ReLU -> %d) and residual." % (D, FF, D), "Y = U + W2 ReLU(W1 LN(U) + b1) + b2"),
    ("L5_Head", "Classification head on the [CLS] output: LayerNorm, ReLU, linear to 3 logits.", "z = Wh ReLU(LN(Y)) + bh"),
    ("Output", "Softmax, verdict, confidence, risk score, comparison with an expected label, summary and chart.", "p_k = exp(z_k - max z) / sum exp(z - max z)"),
]:
    para(a, b, c)
r += 1
sec("Colour legend")
for fill, font, a, b in [
    (fill_in, f_input, "Yellow fill, blue text", "Your inputs: the Input data area and the Token Inspector row number."),
    (fill_param, f_input, "Grey fill, blue text", "Trained parameters (weights, biases, LayerNorm gains, [CLS], scaler). Change only when retraining."),
    (fill_derived, f_calc, "Green fill, black text", "Derived parameter tables computed by formula from the raw weights once (e.g. Wk x Wtok). Not per login."),
    (None, f_link, "Green text", "Formula pulling a value from another sheet."),
    (None, f_calc, "Black text", "Formula on this sheet."),
    (None, f_base, "Red / blue shading", "Weights and signed values: red positive, blue negative. Attention weights and ReLU outputs: white to blue."),
]:
    c = ws.cell(row=r, column=1, value=a)
    c.font, c.border = font, box
    if fill:
        c.fill = fill
    cb = ws.cell(row=r, column=2, value=b)
    cb.font, cb.alignment = f_base, wrap
    r += 1
r += 1
sec("The network")
comp = META["comparison"]
para("Architecture", "FT-Transformer (Gorishniy et al., NeurIPS 2021): feature tokenizer -> [CLS] token -> %d Transformer block (multi-head self-attention, residual, LayerNorm, feed forward, residual) -> LayerNorm -> ReLU -> linear head -> softmax." % CFG["blocks"])
para("Sizes", "27 feature tokens + 1 [CLS] = 28 tokens, model width d = %d, %d attention heads of %d dims, feed forward width %d, 3 classes." % (D, H, DH, FF))
para("Parameters", "Tokenizer %d (Wtok %dx%d, btok %dx%d, cls %d); attention %d (Wq, Wk, Wv, Wo %dx%d + biases); feed forward %d (LN %d, W1 %dx%d + %d, W2 %dx%d + %d); head %d (LN %d, Wh 3x%d + 3). Total %d." % (
    2 * NF * D + D, NF, D, NF, D, D, 4 * D * D + 4 * D, D, D, 2 * D + FF * D + FF + D * FF + D, 2 * D, FF, D, FF, D, FF, D, 2 * D + 3 * D + 3, 2 * D, D, m["params"]))
para("Why a Transformer", "Each feature is a token, so self-attention lets the model weigh features against each other per login (for example, 'new country' matters more when 'mfa_completed' is 0 and 'ip_anonymizer' is 1). The attention weights on L2_Attention show where the [CLS] summary looked for every login.")
para("Why 1 block", "Depth was tested: a 2 block version was trained on identical data (see docs/EVALUATION.md). 1 block is shipped because it matched or beat the deeper model on validation and keeps this workbook exact and compact (the last block only needs the [CLS] query, so each login costs 28 x 4 scores).")
para("Training", "Weighted cross entropy (balanced class weights %s), AdamW lr %s, weight decay %s on weight matrices, batch %d, early stopping on validation macro F1 (best epoch %d)." % (
    " / ".join("%.3f" % w for w in META["classWeights"]), META["config"]["lr"], META["config"]["weightDecay"], META["config"]["batchSize"], m["bestEpoch"]))
para("Results", "Test macro F1 %.4f, accuracy %.4f on held-out synthetic users. Comparison: %s." % (
    m["macroF1"], m["accuracy"], "; ".join("%s %.4f (%d params)" % (v["label"], v["testMacroF1"], v["params"]) for v in comp.values())))
para("Verdict rule", "Verdict = class with the highest probability. Risk score = 0.5 x P(suspicious) + P(malicious), for sorting a triage queue.")
para("Exactness", "The workbook reproduces the JavaScript model (src/transformer.js) to floating point precision; this was verified on all %d example rows when the file was built." % len(EXAMPLE))
r += 1
sec("Limitations (read before use)")
for a, b in [
    ("Synthetic labels", "Trained on simulated logins with attack patterns from public incident research. Scores show agreement with those scenarios, not real world detection. Retrain on analyst labelled data (node training/train.js) and regenerate this workbook."),
    ("UAL only", "UAL RecordType 15 sign-ins only; no Entra risk scores, no non-interactive sign-ins."),
    ("No location in UAL", "Location / ASN / hosting flags come from IP enrichment; without it geo_unknown = 1."),
    ("History features", "Novelty and velocity features need the user's earlier logins, so they are computed by the web app; this workbook starts from the 27 feature values."),
    ("Attention is not explanation", "High attention means the model gathered information from that token, not that the token caused the verdict. Use the web app's contribution bars for 'why'."),
]:
    para(a, b)
ws.freeze_panes = "A5"

# ========================================================== Feature_Dictionary
ws = ws_new("Feature_Dictionary", "7F7F7F")
title(ws, "Feature dictionary (tokens)", "The 27 network inputs in token order. Token 0 is [CLS]; feature #0 is token 1.")
cols = [("#", 5), ("Feature / token", 24), ("Input column", 12), ("Group", 11), ("Type", 11), ("Definition", 70), ("UAL source fields", 46), ("Train mean", 12), ("Train std", 12), ("Importance rank", 12)]
ev = open(os.path.join(ROOT, "docs", "EVALUATION.md"), encoding="utf8").read()
rank = {mm.group(2): int(mm.group(1)) for mm in re.finditer(r"\| (\d+) \| `([a-z0-9_]+)` \| [\d.]+ \| [\d.]+ \| [\d.]+ \|", ev)}
for i, (h, w) in enumerate(cols, 1):
    header(ws, 4, i, h)
    ws.column_dimensions[L(i)].width = w
ws.row_dimensions[4].height = 30
for i, f in enumerate(FEATS):
    g, k, d = FDOC[f]
    for j, v in enumerate([i, f, L(6 + i), g, k, d, UAL_SOURCE[f], SCALER["mean"][i], SCALER["std"][i], rank.get(f, "")], 1):
        put(ws, 5 + i, j, v, font=f_base, align=wrap)
    ws.cell(row=5 + i, column=2).font = f_mono
    for j in (8, 9):
        c = ws.cell(row=5 + i, column=j)
        c.font, c.fill, c.number_format = f_input, fill_param, "0.0000"
ws.cell(row=5 + NF + 1, column=1, value="Mean / std: training split (src/weights.js scaler). Importance: mean |gradient x input| on the predicted logit, test split (docs/EVALUATION.md).").font = f_sub
ws.freeze_panes = "C5"

# ======================================================================= Input
ws = ws_new("Input", "BF9000")
title(ws, "Input: paste k logins here (row 8 onward)", "Yellow cells are yours. RowID (column A) must be non-empty for a row to be scored. F:AF = 27 raw features (web app 'Download results CSV', f_ columns).")
FC0 = 6
for c, t in (("A4", "Group"), ("A5", "Type"), ("A6", "Train mean")):
    ws[c] = t
    ws[c].font = f_bold
for i, (h, cm, w) in enumerate([("RowID", "Any identifier. Leave empty to skip the row.", 8), ("CreationTimeUTC", "Optional context.", 19), ("User", "Optional context.", 26), ("IP", "Optional context.", 15), ("ExpectedLabel", "Optional: benign / suspicious / malicious.", 13)], 1):
    header(ws, 7, i, h, cm)
    ws.column_dimensions[L(i)].width = w
for i, f in enumerate(FEATS):
    col = FC0 + i
    header(ws, 7, col, f, "#%d %s\n%s" % (i, f, FDOC[f][2]))
    put(ws, 4, col, FDOC[f][0], font=f_sub, align=center)
    put(ws, 5, col, FDOC[f][1], font=f_sub, align=center)
    put(ws, 6, col, "=Feature_Dictionary!H%d" % (5 + i), font=f_link, fmt="0.000", align=center)
    ws.column_dimensions[L(col)].width = 12
for rr in range(R0, R1 + 1):
    for col in range(1, FC0 + NF):
        c = ws.cell(row=rr, column=col)
        c.fill, c.font, c.border = fill_in, f_input, box
        if col >= FC0:
            c.number_format = "0.0000"
for n, ex in enumerate(EXAMPLE):
    rr = R0 + n
    for col, key in ((1, "RowID"), (2, "CreationTimeUTC"), (3, "User"), (4, "IP"), (5, "ExpectedLabel")):
        ws.cell(row=rr, column=col, value=int(ex[key]) if key == "RowID" else ex[key])
    for i, f in enumerate(FEATS):
        ws.cell(row=rr, column=FC0 + i, value=float(ex["f_" + f]))
dv = DataValidation(type="list", formula1='"benign,suspicious,malicious"', allow_blank=True)
dv.add("E%d:E%d" % (R0, R1))
ws.add_data_validation(dv)
ws.cell(row=3, column=1, value="Pre-filled with %d example logins for user01@example.com (examples/sample_features.csv). Clear A8:AF%d before pasting your own." % (len(EXAMPLE), R1)).font = Font(name=FONT, size=10, bold=True, color="BF9000")
ws.freeze_panes = ws.cell(row=R0, column=2)

# ============================================================== L0_Standardize
ws = ws_new("L0_Standardize", "2E75B6")
title(ws, "Layer 0: standardisation", "Each raw feature is centred and scaled with TRAINING set statistics (rows 5, 6). Column B is the [CLS] slot: always 1, so the [CLS] token can share the token formulas.",
      "x'[i,j] = ( Input!x[i,j] - mean_j ) / std_j        x'[i,0] = 1 for [CLS]")
ws["A5"], ws["A6"] = "mean_j", "std_j"
ws["A5"].font = ws["A6"].font = f_bold
rowid(ws)
header(ws, 7, 2, "[CLS]", "Constant 1. Token 0 is the learned [CLS] vector; this slot keeps column positions = token index.")
ws.column_dimensions["B"].width = 8
XC0 = 2  # column of token 0 (CLS); token j at column XC0 + j
for i, f in enumerate(FEATS):
    col = XC0 + 1 + i
    header(ws, 7, col, f, "token %d: %s\n%s" % (i + 1, f, FDOC[f][2]))
    put(ws, 5, col, SCALER["mean"][i], font=f_input, fmt="0.0000", fill=fill_param)
    put(ws, 6, col, SCALER["std"][i], font=f_input, fmt="0.0000", fill=fill_param)
    ws.column_dimensions[L(col)].width = 12
ws.cell(row=4, column=3, value="Grey rows 5 and 6: trained scaler (src/weights.js scaler), fit on %d training records." % META["data"]["train"]).font = f_sub
for rr in range(R0, R1 + 1):
    put(ws, rr, XC0, guard(rr, "1"), font=f_calc)
    for i in range(NF):
        col = XC0 + 1 + i
        put(ws, rr, col, guard(rr, "(Input!{c}{r}-{m}$5)/{m}$6".format(c=L(FC0 + i), r=rr, m=L(col))), font=f_link, fmt=NUM)
diverging(ws, "C%d:%s%d" % (R0, L(XC0 + NF), R1))
ws.freeze_panes = ws.cell(row=R0, column=2)
XR = lambda r: "L0_Standardize!$%s%d:$%s%d" % (L(XC0), r, L(XC0 + NF), r)  # 28 wide x' row incl CLS

# ================================================================ L1_Tokenizer
ws = ws_new("L1_Tokenizer", "548235")
title(ws, "Layer 1: feature tokenizer + [CLS] token",
      "Each standardized feature x'_j becomes a %d-dim token: its scalar times a learned weight vector plus a learned bias vector. A learned [CLS] token is prepended; the classifier reads only [CLS] at the end." % D,
      "T_0 = cls        T_j = x'_j * Wtok[j] + btok[j]        (j = 1..27, %d dims each)" % D)
ws.cell(row=5, column=1, value="Parameters: Wtok %d x %d, btok %d x %d, cls %d = %d. Source: src/weights.js transformer.p.tokW / tokB / cls." % (NF, D, NF, D, D, 2 * NF * D + D)).font = f_bold
TW_R, TW_C = matrix_block(ws, 7, 1, PR["tokW"], FEATS, DIMS, corner="Wtok: feature \\ dim")
TB_R, TB_C = matrix_block(ws, 7, 2 + D + 1, PR["tokB"], FEATS, DIMS, corner="btok: feature \\ dim")
CLS_ROW = 7 + NF + 3
CLS_R, CLS_C = matrix_block(ws, CLS_ROW, 1, [PR["cls"]], ["cls"], DIMS, corner="[CLS] token")
ws.column_dimensions["A"].width = 24
ws.column_dimensions[L(2 + D + 1)].width = 24
widths(ws, 2, 1 + D, 9)
widths(ws, 3 + D + 1, 3 + 2 * D, 9)
diverging(ws, "%s%d:%s%d" % (L(TW_C), TW_R, L(TW_C + D - 1), TW_R + NF - 1))
diverging(ws, "%s%d:%s%d" % (L(TB_C), TB_R, L(TB_C + D - 1), TB_R + NF - 1))
TOKW = lambda j: "L1_Tokenizer!$%s$%d:$%s$%d" % (L(TW_C), TW_R + j, L(TW_C + D - 1), TW_R + j)   # feature index j (0 based), 16 wide
TOKB = lambda j: "L1_Tokenizer!$%s$%d:$%s$%d" % (L(TB_C), TB_R + j, L(TB_C + D - 1), TB_R + j)
CLSR = "L1_Tokenizer!$%s$%d:$%s$%d" % (L(CLS_C), CLS_R, L(CLS_C + D - 1), CLS_R)
CLSE = lambda e: "L1_Tokenizer!$%s$%d" % (L(CLS_C + e), CLS_R)
# Token inspector
ir = CLS_ROW + 4
ws.cell(row=ir, column=1, value="Token Inspector").font = f_h2
ws.cell(row=ir + 1, column=1, value="Login number (1 = first data row):").font = f_bold
put(ws, ir + 1, 2, 1, font=f_input, fill=fill_in)
ws.cell(row=ir + 1, column=3, value="Shows the 28 x %d token matrix the attention layer sees for that login." % D).font = f_sub
k_ref = "$B$%d" % (ir + 1)
hr = ir + 3
header(ws, hr, 1, "token \\ dim")
header(ws, hr, 2, "x'")
for e in range(D):
    header(ws, hr, 3 + e, DIMS[e])
for j in range(NT):
    rr = hr + 1 + j
    put(ws, rr, 1, TOK[j], font=f_bold, fill=fill_h2)
    if j == 0:
        put(ws, rr, 2, "n/a", font=f_sub)
        for e in range(D):
            put(ws, rr, 3 + e, "=" + CLSE(e), font=f_calc, fmt=NUM)
    else:
        xcol = L(XC0 + j)
        put(ws, rr, 2, "=INDEX(L0_Standardize!$%s$%d:$%s$%d,%s)" % (xcol, R0, xcol, R1, k_ref), font=f_link, fmt=NUM)
        for e in range(D):
            put(ws, rr, 3 + e, "=$B{r}*{w}+{b}".format(r=rr, w="L1_Tokenizer!$%s$%d" % (L(TW_C + e), TW_R + j - 1), b="L1_Tokenizer!$%s$%d" % (L(TB_C + e), TB_R + j - 1)), font=f_calc, fmt=NUM)
diverging(ws, "C%d:%s%d" % (hr + 1, L(2 + D), hr + NT))
ws.freeze_panes = "B8"

# ================================================================ L2_Attention
ws = ws_new("L2_Attention", "C55A11")
title(ws, "Layer 2: multi-head self-attention (scores and weights)",
      "[CLS] is the query; all 28 tokens are keys. Per head h (dims 4h..4h+3): score = Q_0,h . K_j,h / sqrt(%d), then softmax over the 28 tokens. Because keys are affine in x'_j, score_h,j = x'_j * alpha[h,j] + beta[h,j] with alpha, beta derived once from Wq, Wk, Wtok, btok, cls (green tables, right)." % DH,
      "s[i,h,j] = x'[i,j]*alpha[h,j] + beta[h,j]      A[i,h,j] = EXP(s - max_h) / SUM_j EXP(s - max_h)")
rowid(ws)
S0 = 2                      # scores start column
MX0 = S0 + H * NT           # max per head
DN0 = MX0 + H               # softmax denominator per head
A0 = DN0 + H                # attention weights start
END = A0 + H * NT - 1
PC = END + 3                # parameter block start column
for h in range(H):
    ws.cell(row=6, column=S0 + h * NT, value="Head %d scores s (dims %d..%d)" % (h, 4 * h, 4 * h + 3)).font = f_sec
    ws.cell(row=6, column=A0 + h * NT, value="Head %d attention weights A (sum to 1)" % h).font = f_sec
    for j in range(NT):
        header(ws, 7, S0 + h * NT + j, "s%d %s" % (h, TSHORT[j]))
        header(ws, 7, A0 + h * NT + j, "A%d %s" % (h, TSHORT[j]), "Head %d weight on token %s" % (h, TOK[j]))
    header(ws, 7, MX0 + h, "max s%d" % h, "Max score of head %d, subtracted before EXP for numerical stability." % h)
    header(ws, 7, DN0 + h, "sum e%d" % h, "Softmax denominator of head %d: SUM_j EXP(s - max)." % h)
widths(ws, S0, END, 9)
# ---- parameter block
ws.cell(row=5, column=PC, value="Trained parameters (grey) and derived tables (green). Wq and Wk: %d x %d + bias, stored W[out][in]. Source: src/weights.js transformer.p.blocks[0]." % (D, D)).font = f_bold
ws.cell(row=6, column=PC, value="Block 1 has no LayerNorm before attention (FT-Transformer design), so tokens enter attention directly.").font = f_sub
qn = ["%s%d (h%d)" % ("q", e, e // DH) for e in range(D)]
kn = ["%s%d (h%d)" % ("k", e, e // DH) for e in range(D)]
WQ_R, WQ_C = matrix_block(ws, 7, PC, [BLK["Wq"][e] + [BLK["bq"][e]] for e in range(D)], qn, DIMS + ["bias"], corner="Wq: out \\ in")
WK_ROW = 7 + D + 2
WK_R, WK_C = matrix_block(ws, WK_ROW, PC, [BLK["Wk"][e] + [BLK["bk"][e]] for e in range(D)], kn, DIMS + ["bias"], corner="Wk: out \\ in")
diverging(ws, "%s%d:%s%d" % (L(WQ_C), WQ_R, L(WQ_C + D - 1), WQ_R + D - 1))
diverging(ws, "%s%d:%s%d" % (L(WK_C), WK_R, L(WK_C + D - 1), WK_R + D - 1))
wrow = lambda R, e: "$%s$%d:$%s$%d" % (L(WQ_C), R + e, L(WQ_C + D - 1), R + e)     # 16 wide weight row e
bcell = lambda R, e: "$%s$%d" % (L(WQ_C + D), R + e)
# derived: q_cls and K_cls
QC_ROW = WK_ROW + D + 3
ws.cell(row=QC_ROW - 1, column=PC, value="Derived: q_cls = Wq cls + bq (query of the [CLS] token)").font = f_sec
put(ws, QC_ROW, PC, "q_cls", font=f_bold, fill=fill_h2)
for e in range(D):
    put(ws, QC_ROW, PC + 1 + e, "=%s+SUMPRODUCT(%s,%s)" % (bcell(WQ_R, e), wrow(WQ_R, e), CLSR), fill=fill_derived, fmt=NUM)
KC_ROW = QC_ROW + 2
ws.cell(row=KC_ROW - 1, column=PC, value="Derived: K_cls = Wk cls + bk (key of the [CLS] token)").font = f_sec
put(ws, KC_ROW, PC, "K_cls", font=f_bold, fill=fill_h2)
for e in range(D):
    put(ws, KC_ROW, PC + 1 + e, "=%s+SUMPRODUCT(%s,%s)" % (bcell(WK_R, e), wrow(WK_R, e), CLSR), fill=fill_derived, fmt=NUM)
KA_ROW = KC_ROW + 3
ws.cell(row=KA_ROW - 1, column=PC, value="Derived: KA[j] = Wk Wtok[j]   (key slope per feature: K_j = x'_j KA[j] + KC[j])").font = f_sec
KB_ROW = KA_ROW + NF + 2
ws.cell(row=KB_ROW - 1, column=PC, value="Derived: KC[j] = Wk btok[j] + bk   (key intercept per feature)").font = f_sec
for j in range(NF):
    put(ws, KA_ROW + j, PC, FEATS[j], font=f_bold, fill=fill_h2)
    put(ws, KB_ROW + j, PC, FEATS[j], font=f_bold, fill=fill_h2)
    for e in range(D):
        put(ws, KA_ROW + j, PC + 1 + e, "=SUMPRODUCT(%s,%s)" % (wrow(WK_R, e), TOKW(j)), fill=fill_derived, fmt=NUM)
        put(ws, KB_ROW + j, PC + 1 + e, "=%s+SUMPRODUCT(%s,%s)" % (bcell(WK_R, e), wrow(WK_R, e), TOKB(j)), fill=fill_derived, fmt=NUM)
SC_ROW = KB_ROW + NF + 2
ws.cell(row=SC_ROW, column=PC, value="head size d_h").font = f_bold
put(ws, SC_ROW, PC + 1, DH, font=f_input, fill=fill_param)
ws.cell(row=SC_ROW + 1, column=PC, value="scale 1/sqrt(d_h)").font = f_bold
put(ws, SC_ROW + 1, PC + 1, "=1/SQRT(%s)" % ("$%s$%d" % (L(PC + 1), SC_ROW)), fmt="0.0000", fill=fill_derived)
SCALE = "$%s$%d" % (L(PC + 1), SC_ROW + 1)
AL_ROW = SC_ROW + 4
ws.cell(row=AL_ROW - 1, column=PC, value="Derived: alpha[h,j] = scale * q_cls,h . KA[j],h   (score slope; 0 for [CLS])").font = f_sec
BE_ROW = AL_ROW + H + 2
ws.cell(row=BE_ROW - 1, column=PC, value="Derived: beta[h,j] = scale * q_cls,h . KC[j],h   (score intercept; [CLS] uses K_cls)").font = f_sec
for h in range(H):
    c0, c1 = L(PC + 1 + h * DH), L(PC + DH + h * DH)
    qs = "$%s$%d:$%s$%d" % (c0, QC_ROW, c1, QC_ROW)
    put(ws, AL_ROW + h, PC, "head %d" % h, font=f_bold, fill=fill_h2)
    put(ws, BE_ROW + h, PC, "head %d" % h, font=f_bold, fill=fill_h2)
    for j in range(NT):
        if j == 0:
            put(ws, AL_ROW + h, PC + 1 + j, 0, fill=fill_derived, fmt=NUM)
            put(ws, BE_ROW + h, PC + 1 + j, "=%s*SUMPRODUCT(%s,$%s$%d:$%s$%d)" % (SCALE, qs, c0, KC_ROW, c1, KC_ROW), fill=fill_derived, fmt=NUM)
        else:
            put(ws, AL_ROW + h, PC + 1 + j, "=%s*SUMPRODUCT(%s,$%s$%d:$%s$%d)" % (SCALE, qs, c0, KA_ROW + j - 1, c1, KA_ROW + j - 1), fill=fill_derived, fmt=NUM)
            put(ws, BE_ROW + h, PC + 1 + j, "=%s*SUMPRODUCT(%s,$%s$%d:$%s$%d)" % (SCALE, qs, c0, KB_ROW + j - 1, c1, KB_ROW + j - 1), fill=fill_derived, fmt=NUM)
# token labels over alpha / beta columns (row above each table would clash with titles, so label in a dedicated row)
LBL_ROW = BE_ROW + H + 1
put(ws, LBL_ROW, PC, "token (alpha / beta columns)", font=f_bold, fill=fill_h2)
for j in range(NT):
    put(ws, LBL_ROW, PC + 1 + j, TOK[j], font=Font(name=FONT, size=8, bold=True), fill=fill_h2, align=center)
widths(ws, PC, PC, 22)
widths(ws, PC + 1, PC + NT + 1, 10)
# ---- per row formulas
for rr in range(R0, R1 + 1):
    for h in range(H):
        for j in range(NT):
            al = "$%s$%d" % (L(PC + 1 + j), AL_ROW + h)
            be = "$%s$%d" % (L(PC + 1 + j), BE_ROW + h)
            put(ws, rr, S0 + h * NT + j, guard(rr, "L0_Standardize!%s%d*%s+%s" % (L(XC0 + j), rr, al, be)), font=f_link, fmt=NUM)
        srng = "%s%d:%s%d" % (L(S0 + h * NT), rr, L(S0 + h * NT + NT - 1), rr)
        put(ws, rr, MX0 + h, guard(rr, "MAX(%s)" % srng), fmt=NUM)
        put(ws, rr, DN0 + h, guard(rr, "SUMPRODUCT(EXP(%s-$%s%d))" % (srng, L(MX0 + h), rr)), fmt=NUM)
        for j in range(NT):
            put(ws, rr, A0 + h * NT + j, guard(rr, "EXP(%s%d-$%s%d)/$%s%d" % (L(S0 + h * NT + j), rr, L(MX0 + h), rr, L(DN0 + h), rr)), fmt="0.0%")
diverging(ws, "%s%d:%s%d" % (L(S0), R0, L(MX0 - 1), R1))
heat(ws, "%s%d:%s%d" % (L(A0), R0, L(END), R1))
ws.freeze_panes = ws.cell(row=R0, column=2)
AREF = lambda h, r: "L2_Attention!$%s%d:$%s%d" % (L(A0 + h * NT), r, L(A0 + h * NT + NT - 1), r)

# ============================================================== L3_Attn_Output
ws = ws_new("L3_Attn_Output", "C55A11")
title(ws, "Layer 2 (cont.): attention output, projection Wo and residual",
      "Z = attention weighted sum of value vectors (per head), O = Wo Z + bo, U = [CLS] + O (residual). Values are affine in x'_j, so V_j = x'_j VA[j] + VC[j] with VA, VC derived from Wv, Wtok, btok, cls (green tables, right).",
      "Z[i,e] = SUM_j A[i,h(e),j] * ( x'[i,j]*VA[e,j] + VC[e,j] )     O = Wo Z + bo     U = cls + O")
rowid(ws)
Z0, O0, U0 = 2, 2 + D, 2 + 2 * D
for e in range(D):
    header(ws, 7, Z0 + e, "Z e%d (h%d)" % (e, e // DH), "Attention output dim %d (head %d)." % (e, e // DH))
    header(ws, 7, O0 + e, "O e%d" % e, "Wo row %d . Z + bo_%d" % (e, e))
    header(ws, 7, U0 + e, "U e%d" % e, "cls_%d + O_%d (residual)" % (e, e))
ws.cell(row=6, column=Z0, value="Z: concatenated head outputs").font = f_sec
ws.cell(row=6, column=O0, value="O = Wo Z + bo").font = f_sec
ws.cell(row=6, column=U0, value="U = cls + O  (residual)").font = f_sec
widths(ws, 2, U0 + D - 1, 9)
PC3 = U0 + D + 2
ws.cell(row=5, column=PC3, value="Trained Wv, Wo (%d x %d + bias, grey) and derived value tables (green, rows = dims e, columns = tokens j)." % (D, D)).font = f_bold
vn = ["v%d (h%d)" % (e, e // DH) for e in range(D)]
WV_R, WV_C = matrix_block(ws, 7, PC3, [BLK["Wv"][e] + [BLK["bv"][e]] for e in range(D)], vn, DIMS + ["bias"], corner="Wv: out \\ in")
WO_ROW = 7 + D + 2
WO_R, WO_C = matrix_block(ws, WO_ROW, PC3, [BLK["Wo"][e] + [BLK["bo"][e]] for e in range(D)], ["o%d" % e for e in range(D)], ["z%d (h%d)" % (e, e // DH) for e in range(D)] + ["bias"], corner="Wo: out \\ in")
diverging(ws, "%s%d:%s%d" % (L(WV_C), WV_R, L(WV_C + D - 1), WV_R + D - 1))
diverging(ws, "%s%d:%s%d" % (L(WO_C), WO_R, L(WO_C + D - 1), WO_R + D - 1))
vrow = lambda R, e: "$%s$%d:$%s$%d" % (L(WV_C), R + e, L(WV_C + D - 1), R + e)
vb = lambda R, e: "$%s$%d" % (L(WV_C + D), R + e)
VA_ROW = WO_ROW + D + 3
VC_ROW = VA_ROW + D + 3
ws.cell(row=VA_ROW - 2, column=PC3, value="Derived: VA[e,j] = (Wv Wtok[j])_e   (value slope; 0 for [CLS])").font = f_sec
ws.cell(row=VC_ROW - 2, column=PC3, value="Derived: VC[e,j] = (Wv btok[j] + bv)_e   ([CLS]: Wv cls + bv)").font = f_sec
for t, R in ((VA_ROW - 1, None), (VC_ROW - 1, None)):
    put(ws, t, PC3, "dim \\ token", font=f_bold, fill=fill_h2)
    for j in range(NT):
        put(ws, t, PC3 + 1 + j, TOK[j], font=Font(name=FONT, size=8, bold=True), fill=fill_h2, align=center)
for e in range(D):
    put(ws, VA_ROW + e, PC3, "e%d (h%d)" % (e, e // DH), font=f_bold, fill=fill_h2)
    put(ws, VC_ROW + e, PC3, "e%d (h%d)" % (e, e // DH), font=f_bold, fill=fill_h2)
    for j in range(NT):
        if j == 0:
            put(ws, VA_ROW + e, PC3 + 1, 0, fill=fill_derived, fmt=NUM)
            put(ws, VC_ROW + e, PC3 + 1, "=%s+SUMPRODUCT(%s,%s)" % (vb(WV_R, e), vrow(WV_R, e), CLSR), fill=fill_derived, fmt=NUM)
        else:
            put(ws, VA_ROW + e, PC3 + 1 + j, "=SUMPRODUCT(%s,%s)" % (vrow(WV_R, e), TOKW(j - 1)), fill=fill_derived, fmt=NUM)
            put(ws, VC_ROW + e, PC3 + 1 + j, "=%s+SUMPRODUCT(%s,%s)" % (vb(WV_R, e), vrow(WV_R, e), TOKB(j - 1)), fill=fill_derived, fmt=NUM)
widths(ws, PC3, PC3, 14)
widths(ws, PC3 + 1, PC3 + NT + 1, 10)
for rr in range(R0, R1 + 1):
    for e in range(D):
        h = e // DH
        va = "$%s$%d:$%s$%d" % (L(PC3 + 1), VA_ROW + e, L(PC3 + NT), VA_ROW + e)
        vc = "$%s$%d:$%s$%d" % (L(PC3 + 1), VC_ROW + e, L(PC3 + NT), VC_ROW + e)
        put(ws, rr, Z0 + e, guard(rr, "SUMPRODUCT(%s,%s,%s)+SUMPRODUCT(%s,%s)" % (AREF(h, rr), XR(rr), va, AREF(h, rr), vc)), font=f_link, fmt=NUM)
    zr = "$%s%d:$%s%d" % (L(Z0), rr, L(Z0 + D - 1), rr)
    for e in range(D):
        wo = "$%s$%d:$%s$%d" % (L(WO_C), WO_R + e, L(WO_C + D - 1), WO_R + e)
        put(ws, rr, O0 + e, guard(rr, "$%s$%d+SUMPRODUCT(%s,%s)" % (L(WO_C + D), WO_R + e, wo, zr)), fmt=NUM)
        put(ws, rr, U0 + e, guard(rr, "%s+%s%d" % (CLSE(e), L(O0 + e), rr)), fmt=NUM)
diverging(ws, "B%d:%s%d" % (R0, L(U0 + D - 1), R1))
ws.freeze_panes = ws.cell(row=R0, column=2)
UREF = lambda r: "L3_Attn_Output!$%s%d:$%s%d" % (L(U0), r, L(U0 + D - 1), r)
UCELL = lambda e, r: "L3_Attn_Output!$%s%d" % (L(U0 + e), r)


# ============================================================== LayerNorm helper
def layernorm_cols(ws, rr, src_range, src_cell, c_mean, c_var, c_ln, g_cells, b_cells, eps_cell):
    put(ws, rr, c_mean, guard(rr, "AVERAGE(%s)" % src_range), font=f_link, fmt=NUM)
    put(ws, rr, c_var, guard(rr, "SUMPRODUCT((%s-$%s%d)^2)/%d" % (src_range, L(c_mean), rr, D)), font=f_link, fmt="0.000000")
    for e in range(D):
        put(ws, rr, c_ln + e, guard(rr, "(%s-$%s%d)/SQRT($%s%d+%s)*%s+%s" % (src_cell(e), L(c_mean), rr, L(c_var), rr, eps_cell, g_cells[e], b_cells[e])), fmt=NUM)


# ============================================================== L4_FeedForward
ws = ws_new("L4_FeedForward", "7030A0")
title(ws, "Layer 3: LayerNorm + feed forward network + residual",
      "The [CLS] state U is layer normalised, passed through a %d -> %d ReLU -> %d feed forward network, and added back (residual)." % (D, FF, D),
      "N = LN(U) = (U - mean)/sqrt(var + eps) * g + b     H = MAX(0, W1 N + b1)     F = W2 H + b2     Y = U + F")
rowid(ws)
cM, cV, cN = 2, 3, 4
cH = cN + D
cF = cH + FF
cY = cF + D
header(ws, 7, cM, "mean U")
header(ws, 7, cV, "var U", "Biased (population) variance, as in LayerNorm.")
for e in range(D):
    header(ws, 7, cN + e, "LN e%d" % e)
    header(ws, 7, cF + e, "F e%d" % e, "W2 row %d . H + b2" % e)
    header(ws, 7, cY + e, "Y e%d" % e, "U + F (residual)")
for k in range(FF):
    header(ws, 7, cH + k, "H f%d" % k, "ReLU(W1 row %d . LN + b1)" % k)
for c, t in ((cN, "LN(U)"), (cH, "FFN hidden, ReLU (%d)" % FF), (cF, "FFN output F"), (cY, "Block output Y = U + F")):
    ws.cell(row=6, column=c, value=t).font = f_sec
widths(ws, 2, cY + D - 1, 9)
PC4 = cY + D + 2
ws.cell(row=5, column=PC4, value="Trained LayerNorm gain / bias, W1 (%d x %d) + b1, W2 (%d x %d) + b2. LayerNorm eps below." % (FF, D, D, FF)).font = f_bold
LN_R, LN_C = matrix_block(ws, 7, PC4, [BLK["ln2G"], BLK["ln2B"]], ["gain g", "bias b"], DIMS, corner="LayerNorm")
EPS_ROW = 11
ws.cell(row=EPS_ROW, column=PC4, value="eps").font = f_bold
put(ws, EPS_ROW, PC4 + 1, 1e-5, font=f_input, fill=fill_param, fmt="0.00000")
EPS = "$%s$%d" % (L(PC4 + 1), EPS_ROW)
W1_ROW = 13
W1_R, W1_C = matrix_block(ws, W1_ROW, PC4, [BLK["W1"][k] + [BLK["b1"][k]] for k in range(FF)], HID, DIMS + ["bias"], corner="W1: hidden \\ in")
W2_ROW = W1_ROW + FF + 2
W2_R, W2_C = matrix_block(ws, W2_ROW, PC4, [BLK["W2"][e] + [BLK["b2"][e]] for e in range(D)], DIMS, HID + ["bias"], corner="W2: out \\ hidden")
diverging(ws, "%s%d:%s%d" % (L(W1_C), W1_R, L(W1_C + D - 1), W1_R + FF - 1))
diverging(ws, "%s%d:%s%d" % (L(W2_C), W2_R, L(W2_C + FF - 1), W2_R + D - 1))
widths(ws, PC4, PC4, 16)
widths(ws, PC4 + 1, PC4 + FF + 1, 9)
g4 = ["$%s$%d" % (L(LN_C + e), LN_R) for e in range(D)]
b4 = ["$%s$%d" % (L(LN_C + e), LN_R + 1) for e in range(D)]
for rr in range(R0, R1 + 1):
    layernorm_cols(ws, rr, UREF(rr), lambda e, rr=rr: UCELL(e, rr), cM, cV, cN, g4, b4, EPS)
    nr = "$%s%d:$%s%d" % (L(cN), rr, L(cN + D - 1), rr)
    for k in range(FF):
        w1 = "$%s$%d:$%s$%d" % (L(W1_C), W1_R + k, L(W1_C + D - 1), W1_R + k)
        put(ws, rr, cH + k, guard(rr, "MAX(0,$%s$%d+SUMPRODUCT(%s,%s))" % (L(W1_C + D), W1_R + k, w1, nr)), fmt=NUM)
    hr_ = "$%s%d:$%s%d" % (L(cH), rr, L(cH + FF - 1), rr)
    for e in range(D):
        w2 = "$%s$%d:$%s$%d" % (L(W2_C), W2_R + e, L(W2_C + FF - 1), W2_R + e)
        put(ws, rr, cF + e, guard(rr, "$%s$%d+SUMPRODUCT(%s,%s)" % (L(W2_C + FF), W2_R + e, w2, hr_)), fmt=NUM)
        put(ws, rr, cY + e, guard(rr, "%s+%s%d" % (UCELL(e, rr), L(cF + e), rr)), font=f_link, fmt=NUM)
diverging(ws, "%s%d:%s%d" % (L(cN), R0, L(cN + D - 1), R1))
heat(ws, "%s%d:%s%d" % (L(cH), R0, L(cH + FF - 1), R1))
diverging(ws, "%s%d:%s%d" % (L(cF), R0, L(cY + D - 1), R1))
ws.freeze_panes = ws.cell(row=R0, column=2)
YREF = lambda r: "L4_FeedForward!$%s%d:$%s%d" % (L(cY), r, L(cY + D - 1), r)
YCELL = lambda e, r: "L4_FeedForward!$%s%d" % (L(cY + e), r)

# ===================================================================== L5_Head
ws = ws_new("L5_Head", "C00000")
title(ws, "Layer 4: classification head on [CLS]",
      "LayerNorm, ReLU, then a linear layer to 3 logits (one per class). Softmax is on the Output sheet.",
      "z = Wh ReLU( LN(Y) ) + bh")
rowid(ws)
hM, hV, hN = 2, 3, 4
hR = hN + D
hZ = hR + D
header(ws, 7, hM, "mean Y")
header(ws, 7, hV, "var Y")
for e in range(D):
    header(ws, 7, hN + e, "LN e%d" % e)
    header(ws, 7, hR + e, "ReLU e%d" % e)
for k, c in enumerate(CLASSES):
    header(ws, 7, hZ + k, "z_" + c, "Logit for %s: Wh row %d . ReLU + bh_%d" % (c, k, k))
for c, t in ((hN, "LN(Y)"), (hR, "ReLU(LN(Y))"), (hZ, "Logits z")):
    ws.cell(row=6, column=c, value=t).font = f_sec
widths(ws, 2, hZ + 2, 10)
PC5 = hZ + 3 + 2
ws.cell(row=5, column=PC5, value="Trained head LayerNorm gain / bias and Wh (3 x %d) + bh." % D).font = f_bold
HL_R, HL_C = matrix_block(ws, 7, PC5, [HEAD["lnG"], HEAD["lnB"]], ["gain g", "bias b"], DIMS, corner="LayerNorm")
ws.cell(row=11, column=PC5, value="eps").font = f_bold
put(ws, 11, PC5 + 1, 1e-5, font=f_input, fill=fill_param, fmt="0.00000")
EPS5 = "$%s$11" % L(PC5 + 1)
WH_R, WH_C = matrix_block(ws, 13, PC5, [HEAD["W"][k] + [HEAD["b"][k]] for k in range(3)], CLASSES, DIMS + ["bias"], corner="Wh: class \\ in")
diverging(ws, "%s%d:%s%d" % (L(WH_C), WH_R, L(WH_C + D - 1), WH_R + 2))
widths(ws, PC5, PC5, 14)
widths(ws, PC5 + 1, PC5 + D + 1, 9)
g5 = ["$%s$%d" % (L(HL_C + e), HL_R) for e in range(D)]
b5 = ["$%s$%d" % (L(HL_C + e), HL_R + 1) for e in range(D)]
for rr in range(R0, R1 + 1):
    layernorm_cols(ws, rr, YREF(rr), lambda e, rr=rr: YCELL(e, rr), hM, hV, hN, g5, b5, EPS5)
    for e in range(D):
        put(ws, rr, hR + e, guard(rr, "MAX(0,%s%d)" % (L(hN + e), rr)), fmt=NUM)
    rr_ = "$%s%d:$%s%d" % (L(hR), rr, L(hR + D - 1), rr)
    for k in range(3):
        wh = "$%s$%d:$%s$%d" % (L(WH_C), WH_R + k, L(WH_C + D - 1), WH_R + k)
        put(ws, rr, hZ + k, guard(rr, "$%s$%d+SUMPRODUCT(%s,%s)" % (L(WH_C + D), WH_R + k, wh, rr_)), fmt=NUM)
heat(ws, "%s%d:%s%d" % (L(hR), R0, L(hR + D - 1), R1))
diverging(ws, "%s%d:%s%d" % (L(hZ), R0, L(hZ + 2), R1))
ws.freeze_panes = ws.cell(row=R0, column=2)
ZC = [L(hZ + k) for k in range(3)]

# ====================================================================== Output
ws = ws_new("Output", "C00000")
title(ws, "Output: verdict per login", "Softmax over the three logits on L5_Head (same row). Verdict = highest probability. Max logit is subtracted before EXP for numerical stability.",
      "p[i,k] = EXP(z[i,k] - MAX(z[i,:])) / SUM_k EXP(z[i,k] - MAX(z[i,:]))")
ocols = [("RowID", 9), ("CreationTimeUTC", 19), ("User", 26), ("IP", 15), ("P(benign)", 11), ("P(suspicious)", 12), ("P(malicious)", 12), ("Verdict", 12), ("Confidence", 11), ("Risk score", 11), ("ExpectedLabel", 13), ("Match", 8)]
comments = {"Verdict": "Argmax of the three probabilities.", "Confidence": "Probability of the chosen verdict.", "Risk score": "0.5 x P(suspicious) + P(malicious). Sort descending for triage.", "Match": "yes / no when ExpectedLabel was given on Input."}
for i, (h, w) in enumerate(ocols, 1):
    header(ws, 7, i, h, comments.get(h))
    ws.column_dimensions[L(i)].width = w
for rr in range(R0, R1 + 1):
    z = ["L5_Head!$%s%d" % (c, rr) for c in ZC]
    mx = "MAX(L5_Head!$%s%d:$%s%d)" % (ZC[0], rr, ZC[2], rr)
    den = "(EXP(%s-%s)+EXP(%s-%s)+EXP(%s-%s))" % (z[0], mx, z[1], mx, z[2], mx)
    put(ws, rr, 1, '=IF(Input!$A{r}="","",Input!$A{r})'.format(r=rr), font=f_link)
    for col, src_c in ((2, "B"), (3, "C"), (4, "D")):
        put(ws, rr, col, '=IF(Input!$A{r}="","",IF(Input!${c}{r}="","",Input!${c}{r}))'.format(r=rr, c=src_c), font=f_link)
    for k in range(3):
        put(ws, rr, 5 + k, guard(rr, "EXP(%s-%s)/%s" % (z[k], mx, den)), font=f_link, fmt="0.0%")
    put(ws, rr, 8, guard(rr, 'INDEX({{"benign","suspicious","malicious"}},MATCH(MAX($E{r}:$G{r}),$E{r}:$G{r},0))'.format(r=rr)), align=Alignment(horizontal="center"))
    put(ws, rr, 9, guard(rr, "MAX($E{r}:$G{r})".format(r=rr)), fmt="0.0%")
    put(ws, rr, 10, guard(rr, "$F{r}*0.5+$G{r}".format(r=rr)), fmt="0.000")
    put(ws, rr, 11, '=IF(Input!$A{r}="","",IF(Input!$E{r}="","",Input!$E{r}))'.format(r=rr), font=f_link, align=Alignment(horizontal="center"))
    put(ws, rr, 12, '=IF(OR($A{r}="",$K{r}=""),"",IF($K{r}=$H{r},"yes","no"))'.format(r=rr), align=Alignment(horizontal="center"))
VR = "$H$%d:$H$%d" % (R0, R1)
for word, fill, font in [("malicious", "F4CCCC", "990000"), ("suspicious", "FCE5CD", "B45F06"), ("benign", "D9EAD3", "274E13")]:
    ws.conditional_formatting.add(VR, CellIsRule(operator="equal", formula=['"%s"' % word], fill=PatternFill("solid", fgColor=fill), font=Font(name=FONT, bold=True, color=font)))
ws.conditional_formatting.add("$L$%d:$L$%d" % (R0, R1), CellIsRule(operator="equal", formula=['"no"'], fill=PatternFill("solid", fgColor="F4CCCC")))
for col, color in (("E", "93C47D"), ("F", "F6B26B"), ("G", "E06666"), ("J", "E06666")):
    ws.conditional_formatting.add("%s%d:%s%d" % (col, R0, col, R1), DataBarRule(start_type="num", start_value=0, end_type="num", end_value=1, color=color))
sc = 14
labels = [("Logins scored", "=SUMPRODUCT(--(LEN($A$%d:$A$%d)>0))" % (R0, R1), "0"),
          ("Malicious", '=COUNTIF(%s,"malicious")' % VR, "0"), ("Suspicious", '=COUNTIF(%s,"suspicious")' % VR, "0"), ("Benign", '=COUNTIF(%s,"benign")' % VR, "0"),
          ("Agreement with ExpectedLabel", '=IF(COUNTIF($L$%d:$L$%d,"yes")+COUNTIF($L$%d:$L$%d,"no")=0,"n/a",COUNTIF($L$%d:$L$%d,"yes")/(COUNTIF($L$%d:$L$%d,"yes")+COUNTIF($L$%d:$L$%d,"no")))' % ((R0, R1) * 5), "0.0%"),
          ("Highest risk score", "=MAX($J$%d:$J$%d)" % (R0, R1), "0.000")]
header(ws, 7, sc, "Summary")
header(ws, 7, sc + 1, "Value")
ws.column_dimensions[L(sc)].width = 28
ws.column_dimensions[L(sc + 1)].width = 12
for i, (lab, fml, fmt) in enumerate(labels):
    put(ws, 8 + i, sc, lab, font=f_bold, fill=fill_note)
    put(ws, 8 + i, sc + 1, fml, fmt=fmt)
ws.cell(row=8 + len(labels) + 1, column=sc, value="Model: FT-Transformer, %d parameters. Verdict = argmax(p)." % m["params"]).font = f_sub
ch = BarChart()
ch.type, ch.title, ch.legend, ch.roundedCorners = "col", "Verdicts", None, False
ch.y_axis.title = "Logins"
ch.x_axis.delete = ch.y_axis.delete = False
ch.title.overlay = ch.y_axis.title.overlay = False
ch.add_data(Reference(ws, min_col=sc + 1, min_row=9, max_row=11), titles_from_data=False)
ch.set_categories(Reference(ws, min_col=sc, min_row=9, max_row=11))
ch.height, ch.width = 7, 12
for idx, color in enumerate(["C00000", "E69138", "6AA84F"]):
    pt = DataPoint(idx=idx)
    pt.graphicalProperties.solidFill = color
    ch.series[0].dPt.append(pt)
ws.add_chart(ch, "%s17" % L(sc))
ws.freeze_panes = ws.cell(row=R0, column=2)

for sheet in wb.worksheets:
    if sheet.title not in ("README", "Feature_Dictionary", "L1_Tokenizer"):
        sheet.row_dimensions[7].height = 30
wb.active = 0
os.makedirs(os.path.dirname(OUT), exist_ok=True)
wb.save(OUT)
print("Wrote", OUT, "| sheets:", ", ".join(wb.sheetnames), "| rows:", MAX_ROWS, "| example rows:", len(EXAMPLE))
