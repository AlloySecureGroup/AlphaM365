#!/usr/bin/env python3
"""
export_excel_mlp.py
-------------------
Builds excel/AlphaM365_MLP_Baseline.xlsx: the MLP BASELINE (27-16-8-3) as a
live Excel model. Every layer is a worksheet of real formulas, so you can paste
k rows of features into the Input sheet and watch them flow to the Output sheet.

Sheets (left to right):
  README             how to use, sheet map, colour legend, maths, model card
  Feature_Dictionary the 27 inputs: meaning, how they come from UAL, scaler stats
  Input              paste up to MAX_ROWS logins (27 raw features each)
  L0_Standardize     x' = (x - mean) / std             (training set scaler)
  L1_Hidden          h1 = ReLU(W1 x' + b1)              16 neurons, W1 and b1 on sheet
  L2_Hidden          h2 = ReLU(W2 h1 + b2)               8 neurons, W2 and b2 on sheet
  L3_Logits          z  = W3 h2 + b3                     3 logits,  W3 and b3 on sheet
  Output             softmax, verdict, risk score, summary and chart

Row alignment: data row 8 is login #1 on EVERY sheet, row 9 is login #2, etc.

Inputs: src/weights.js (trained parameters) and examples/sample_features.csv
(pre-filled example rows). Run:  python3 training/export_excel.py
"""
import csv
import json
import os
import re

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.comments import Comment
from openpyxl.formatting.rule import CellIsRule, ColorScaleRule, DataBarRule, FormulaRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter as L
from openpyxl.worksheet.datavalidation import DataValidation

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "excel")
OUT = os.path.join(OUT_DIR, "AlphaM365_MLP_Baseline.xlsx")

MAX_ROWS = 1000          # k can be any number up to this; see README for extending
R0 = 8                   # first data row on every sheet
R1 = R0 + MAX_ROWS - 1   # last data row

# --------------------------------------------------------------------------
# Load model
# --------------------------------------------------------------------------
src = open(os.path.join(ROOT, "src", "weights.js"), encoding="utf8").read()
blob = re.search(r"NS\.pretrained = (\{.*\});\n", src, re.S).group(1)
P = json.loads(blob)
META0, SCALER, MODEL = P["meta"], P["scaler"], P["mlp"]
# Compatibility view of the MLP metadata
META = dict(META0)
META.update({"architecture": MODEL["sizes"], "paramCount": META0["mlp"]["params"], "bestEpoch": META0["mlp"]["bestEpoch"],
             "test": {"macroF1": META0["mlp"]["macroF1"], "accuracy": META0["mlp"]["accuracy"], "confusion": META0["mlp"]["confusion"]}})
FEATS = META["features"]
CLASSES = META["classes"]
W1, W2, W3 = MODEL["W"]
B1, B2, B3 = MODEL["b"]
NF, NH1, NH2, NO = len(FEATS), len(W1), len(W2), len(W3)
assert [NF, NH1, NH2, NO] == META["architecture"]

# Feature documentation (kept in sync with src/features.js by reading it)
fsrc = open(os.path.join(ROOT, "src", "features.js"), encoding="utf8").read()
FDOC = {}
for m in re.finditer(r"\{ name: '([a-z0-9_]+)', group: '(\w+)', kind: '(\w+)', desc: '((?:[^'\\]|\\.)*)' \}", fsrc):
    FDOC[m.group(1)] = (m.group(2), m.group(3), m.group(4).replace("\\'", "'"))
assert len(FDOC) == NF, "feature docs not parsed"

# How each feature is derived from UAL fields (for the dictionary sheet)
UAL_SOURCE = {
    "hour_sin": "AuditData.CreationTime (UTC) shifted by the user's UTC offset",
    "hour_cos": "AuditData.CreationTime (UTC) shifted by the user's UTC offset",
    "is_weekend": "AuditData.CreationTime, local day of week",
    "hour_rarity": "CreationTime of this and the user's earlier successful logins",
    "login_failed": "Operation (UserLoginFailed) and AuditData.ErrorNumber",
    "err_bad_credential": "ErrorNumber 50126/50034/50020/50056, LogonError",
    "err_lockout": "ErrorNumber 50053, LogonError IdsLocked",
    "err_mfa_failed": "ErrorNumber 500121",
    "mfa_interrupt": "ErrorNumber 50074/50076/50072/50079",
    "mfa_completed": "ExtendedProperties.RequestType SAS:EndAuth / SAS:ProcessAuth, InterSystemsId grouping",
    "ca_blocked": "ErrorNumber 53003 family",
    "legacy_auth": "ExtendedProperties.UserAgent (BAV2ROPC, IMAP, POP, SMTP, ActiveSync...)",
    "device_code_flow": "ExtendedProperties.RequestType Cmsi:Cmsi, ApplicationId 29d9ed98-... (Auth Broker)",
    "ua_scripted": "ExtendedProperties.UserAgent (axios, node-fetch, python-requests, Go-http-client...)",
    "device_unregistered": "DeviceProperties.Id missing",
    "device_unmanaged": "DeviceProperties.IsCompliant / IsCompliantAndManaged / TrustType",
    "device_new": "DeviceProperties.Id (or OS|BrowserType) vs earlier successful logins",
    "ip_prefix_new": "ActorIpAddress (fallback ClientIP) /24 vs earlier successful logins",
    "country_new": "IP enrichment country vs earlier successful logins",
    "ip_anonymizer": "IP enrichment hosting / VPN / Tor flags or ASN org",
    "geo_unknown": "IP enrichment missing",
    "travel_speed_log": "IP enrichment lat/lon + CreationTime vs previous successful login",
    "impossible_travel": "Derived from travel speed and distance",
    "failures_60m_log": "Count of this user's failed records in prior 60 min",
    "distinct_ips_24h_log": "Distinct ActorIpAddress values in prior 24 h",
    "mfa_challenges_10m_log": "Count of MFA interrupts / failures in prior 10 min",
    "session_multi_ip": "DeviceProperties.SessionId reused from another IP; parallel successes",
}

EXAMPLE = list(csv.DictReader(open(os.path.join(ROOT, "examples", "sample_features.csv"), encoding="utf8")))

# --------------------------------------------------------------------------
# Styles
# --------------------------------------------------------------------------
FONT = "Arial"
f_base = Font(name=FONT, size=10)
f_title = Font(name=FONT, size=16, bold=True, color="1F3A5F")
f_sub = Font(name=FONT, size=10, italic=True, color="555555")
f_h = Font(name=FONT, size=10, bold=True, color="FFFFFF")
f_h2 = Font(name=FONT, size=12, bold=True, color="1F3A5F")
f_bold = Font(name=FONT, size=10, bold=True)
f_input = Font(name=FONT, size=10, color="0000FF")      # hardcoded inputs / parameters
f_link = Font(name=FONT, size=10, color="008000")       # links to another sheet
f_calc = Font(name=FONT, size=10, color="000000")       # formulas on this sheet
f_mono = Font(name="Consolas", size=10)
fill_h = PatternFill("solid", fgColor="1F3A5F")
fill_h2 = PatternFill("solid", fgColor="D9E2F3")
fill_in = PatternFill("solid", fgColor="FFF2CC")         # cells the user fills in
fill_param = PatternFill("solid", fgColor="F2F2F2")      # trained parameters
fill_note = PatternFill("solid", fgColor="EEF3FA")
thin = Side(style="thin", color="BFBFBF")
box = Border(left=thin, right=thin, top=thin, bottom=thin)
wrap = Alignment(wrap_text=True, vertical="top")
center = Alignment(horizontal="center", vertical="center", wrap_text=True)

wb = Workbook()
wb.remove(wb.active)


def ws_new(name, tab):
    ws = wb.create_sheet(name)
    ws.sheet_properties.tabColor = tab
    ws.sheet_view.showGridLines = False
    return ws


def title(ws, text, sub, formula=None):
    ws["A1"] = text
    ws["A1"].font = f_title
    ws["A2"] = sub
    ws["A2"].font = f_sub
    if formula:
        ws["A3"] = formula
        ws["A3"].font = Font(name="Consolas", size=10, bold=True, color="1F3A5F")


def header(ws, row, col, text, comment=None, fill=fill_h, font=f_h):
    c = ws.cell(row=row, column=col, value=text)
    c.font, c.fill, c.alignment, c.border = font, fill, center, box
    if comment:
        c.comment = Comment(comment, "AlphaM365")
        c.comment.width, c.comment.height = 320, 140
    return c


def put(ws, row, col, value, font=f_calc, fmt=None, fill=None, border=True, align=None):
    c = ws.cell(row=row, column=col, value=value)
    c.font = font
    if fmt:
        c.number_format = fmt
    if fill:
        c.fill = fill
    if border:
        c.border = box
    if align:
        c.alignment = align
    return c


def diverging(ws, rng):
    """Blue (negative) to white (0) to red (positive) colour scale."""
    ws.conditional_formatting.add(
        rng, ColorScaleRule(start_type="min", start_color="5B8BD9", mid_type="num", mid_value=0, mid_color="FFFFFF", end_type="max", end_color="E06666")
    )


def heat(ws, rng):
    ws.conditional_formatting.add(rng, ColorScaleRule(start_type="num", start_value=0, start_color="FFFFFF", end_type="max", end_color="6FA8DC"))


def guard(row, expr):
    """Blank when the Input row is empty, so k can be any number of rows."""
    return '=IF(Input!$A{r}="","",{e})'.format(r=row, e=expr)


# ==========================================================================
# README
# ==========================================================================
ws = ws_new("README", "1F3A5F")
title(ws, "AlphaM365: MLP BASELINE as a spreadsheet (primary model: FT-Transformer, see AlphaM365_Transformer_Model.xlsx)",
      "Classifies Microsoft 365 Unified Audit Log sign-ins (UserLoggedIn / UserLoginFailed) as benign, suspicious or malicious. Every number in the network is a visible cell.")
ws.column_dimensions["A"].width = 26
ws.column_dimensions["B"].width = 62
ws.column_dimensions["C"].width = 62
r = 5


def section(text):
    global r
    ws.cell(row=r, column=1, value=text).font = f_h2
    r += 1


def para(a, b, c=None, bold=False):
    global r
    ws.cell(row=r, column=1, value=a).font = f_bold if bold or a else f_base
    cb = ws.cell(row=r, column=2, value=b)
    cb.font, cb.alignment = f_base, wrap
    if c is not None:
        cc = ws.cell(row=r, column=3, value=c)
        cc.font, cc.alignment = f_base, wrap
    ws.cell(row=r, column=1).alignment = wrap
    r += 1


section("How to use (k rows, any k up to %d)" % MAX_ROWS)
para("Step 1", "Produce features. Open the web app (index.html), load the user's UAL CSV export (and optional IP enrichment), click 'Download results CSV'. The columns starting with f_ are the 27 raw features, in the same order as the Input sheet.")
para("Step 2", "Go to the Input sheet. Clear the example rows (select A8:AF%d, press Delete). Paste your k rows starting at cell A8: RowID in column A, the 27 feature values in columns F to AF. Columns B to E (time, user, IP, expected label) are optional context." % R1)
para("Step 3", "Excel recalculates automatically. Read the verdicts on the Output sheet (last tab). Rows with an empty RowID are ignored, so k can be any number from 1 to %d." % MAX_ROWS)
para("Step 4", "To trace one login, follow the SAME row number across sheets: row 8 is login #1 on every sheet, row 9 is login #2, and so on.")
para("More than %d rows" % MAX_ROWS, "Select the last formula row on each of L0_Standardize, L1_Hidden, L2_Hidden, L3_Logits and Output and fill it down as far as needed. Update the summary ranges at the top of Output.")
r += 1
section("Sheet map")
header(ws, r, 1, "Sheet")
header(ws, r, 2, "What it does")
header(ws, r, 3, "Formula (row i = one login)")
r += 1
for a, b, c in [
    ("Feature_Dictionary", "Definition of each of the 27 inputs, which UAL field it comes from, and the training mean / std.", "Documentation only"),
    ("Input", "Where you paste k logins. Yellow cells are yours to edit.", "Raw features x"),
    ("L0_Standardize", "Input layer preprocessing. Scales each feature with the TRAINING set mean and standard deviation (rows 5 and 6).", "x'_f = (x_f - mean_f) / std_f"),
    ("L1_Hidden", "Hidden layer 1: 16 ReLU neurons. Weight matrix W1 (16 x 27) and bias b1 sit to the right of the activations.", "h1_j = MAX(0, SUMPRODUCT(x', W1 row j) + b1_j)"),
    ("L2_Hidden", "Hidden layer 2: 8 ReLU neurons. W2 (8 x 16) and b2 on the sheet.", "h2_j = MAX(0, SUMPRODUCT(h1, W2 row j) + b2_j)"),
    ("L3_Logits", "Output layer pre-activation: 3 logits, one per class. W3 (3 x 8) and b3 on the sheet.", "z_k = SUMPRODUCT(h2, W3 row k) + b3_k"),
    ("Output", "Softmax probabilities, verdict (argmax), risk score, comparison with an expected label, summary counts and chart.", "p_k = EXP(z_k - max z) / SUM EXP(z - max z)"),
]:
    para(a, b, c, bold=True)
r += 1
section("Colour legend")
legend = [
    (fill_in, f_input, "Yellow fill, blue text", "Cells you edit: the Input data area."),
    (fill_param, f_input, "Grey fill, blue text", "Hardcoded trained parameters (weights, biases, scaler mean / std). Change only when retraining."),
    (None, f_link, "Green text", "Formula that pulls a value from another sheet."),
    (None, f_calc, "Black text", "Formula computed on this sheet."),
    (None, f_base, "Red / blue shading", "Diverging scale on weights: red = positive, blue = negative, white = 0."),
]
for fill, font, a, b in legend:
    c = ws.cell(row=r, column=1, value=a)
    c.font, c.border = font, box
    if fill:
        c.fill = fill
    cb = ws.cell(row=r, column=2, value=b)
    cb.font, cb.alignment = f_base, wrap
    r += 1
r += 1
section("The network")
m = META
para("Architecture", "%s fully connected: %d inputs, hidden layers of %d and %d ReLU units, %d softmax outputs." % (" -> ".join(map(str, m["architecture"])), NF, NH1, NH2, NO))
para("Parameters", "W1 %dx%d + b1 %d = %d;  W2 %dx%d + b2 %d = %d;  W3 %dx%d + b3 %d = %d;  total %d." % (
    NH1, NF, NH1, NH1 * NF + NH1, NH2, NH1, NH2, NH2 * NH1 + NH2, NO, NH2, NO, NO * NH2 + NO, m["paramCount"]))
para("Why this size", "About 27 tabular inputs and 3 classes: rules of thumb (Heaton) put hidden width between output and input size, and 1 to 2 hidden layers suffice for tabular data. Two narrowing layers (16, 8) give the net room to combine signals (for example 'new country' AND 'no MFA') while staying small enough to audit cell by cell.")
para("Activations", "ReLU in hidden layers with He initialisation; softmax output trained with class-weighted cross entropy.")
para("Training", "Adam (lr %s, beta1 0.9, beta2 0.999), batch %d, L2 %s, dropout %s, early stopping on validation macro F1 (best epoch %d). Class weights benign/suspicious/malicious = %s." % (
    m["config"]["lr"], m["config"]["batchSize"], m["config"]["l2"], m["config"]["dropout"], m["bestEpoch"], " / ".join("%.3f" % w for w in m["classWeights"])))
para("Data", "%d synthetic UAL sign-ins (benign %d, suspicious %d, malicious %d), split by user 70/15/15. Trained %s." % (
    m["data"]["samples"], m["data"]["byClass"][0], m["data"]["byClass"][1], m["data"]["byClass"][2], m["trainedAt"][:10]))
para("Test result", "Macro F1 %.4f, accuracy %.4f on held-out synthetic users. Confusion (rows actual, cols predicted): %s." % (
    m["test"]["macroF1"], m["test"]["accuracy"], "; ".join("%s %s" % (CLASSES[i], "/".join(map(str, row))) for i, row in enumerate(m["test"]["confusion"]))))
para("Verdict rule", "Verdict = class with the highest probability. Risk score = P(suspicious) x 0.5 + P(malicious), a 0 to 1 ranking aid for triage queues.")
r += 1
section("Limitations (read before use)")
for a, b in [
    ("Synthetic labels", "The network was trained on simulated logins with injected attack patterns drawn from public incident research. Scores show agreement with those scenarios, not real world detection. Retrain on analyst labelled data from your tenant (node training/train.js) and regenerate this workbook."),
    ("UAL only", "Only UAL RecordType 15 sign-ins. Entra ID sign-in logs carry richer fields (risk level, authentication details, device code protocol) that the UAL lacks; UAL also omits non-interactive sign-ins."),
    ("No location in UAL", "Location, ASN and hosting / VPN flags come from IP enrichment. Without it geo_unknown = 1 and the travel features are 0."),
    ("History features", "Novelty and velocity features depend on the user's earlier logins, so they are computed by the web app / scripts, not by this workbook. The workbook starts at the 27 feature values."),
    ("Not a control", "Use as a triage aid alongside Defender / Entra ID Protection, not as an automated block."),
]:
    para(a, b)
ws.freeze_panes = "A5"

# ==========================================================================
# Feature_Dictionary
# ==========================================================================
ws = ws_new("Feature_Dictionary", "7F7F7F")
title(ws, "Feature dictionary", "The 27 network inputs, in input order. Column F of Input = feature #0.")
cols = ["#", "Feature", "Input column", "Group", "Type", "Definition", "UAL source fields", "Train mean", "Train std", "Global importance rank"]
widths = [5, 24, 12, 11, 11, 70, 52, 12, 12, 12]
# importance ranking from docs/EVALUATION.md
imp_rank = {}
ev = open(os.path.join(ROOT, "docs", "EVALUATION.md"), encoding="utf8").read()
for mm in re.finditer(r"\| (\d+) \| `([a-z0-9_]+)` \| [\d.]+ \|", ev):  # FT-Transformer ranking
    imp_rank[mm.group(2)] = int(mm.group(1))
for i, (h, w) in enumerate(zip(cols, widths), 1):
    header(ws, 4, i, h)
    ws.column_dimensions[L(i)].width = w
for i, f in enumerate(FEATS):
    rr = 5 + i
    g, k, d = FDOC[f]
    vals = [i, f, L(6 + i), g, k, d, UAL_SOURCE.get(f, ""), SCALER["mean"][i], SCALER["std"][i], imp_rank.get(f, "")]
    for j, v in enumerate(vals, 1):
        c = put(ws, rr, j, v, font=f_base, align=wrap)
    ws.cell(row=rr, column=2).font = f_mono
    for j in (8, 9):
        c = ws.cell(row=rr, column=j)
        c.font, c.fill, c.number_format = f_input, fill_param, "0.0000"
ws.cell(row=5 + NF + 1, column=1, value="Source of mean / std: training split of the synthetic dataset (src/weights.js, field scaler). Importance: mean |gradient x input| on the test split (docs/EVALUATION.md).").font = f_sub
ws.freeze_panes = "C5"

# ==========================================================================
# Input
# ==========================================================================
ws = ws_new("Input", "BF9000")
title(ws, "Input: paste k logins here (row 8 onward)",
      "Yellow cells are yours. Column A RowID must be non-empty for a row to be scored. Columns F:AF are the 27 raw features (from the web app 'Download results CSV', f_ columns).")
FC0 = 6  # column F
ws["A4"], ws["A5"], ws["A6"] = "Group", "Type", "Train mean"
for c in ("A4", "A5", "A6"):
    ws[c].font = f_bold
meta_cols = [("RowID", "Any identifier. Leave empty to skip the row.", 8), ("CreationTimeUTC", "Optional context.", 19), ("User", "Optional context.", 26), ("IP", "Optional context.", 15), ("ExpectedLabel", "Optional: benign / suspicious / malicious. Output compares it to the verdict.", 13)]
for i, (h, cm, w) in enumerate(meta_cols, 1):
    header(ws, 7, i, h, cm)
    ws.column_dimensions[L(i)].width = w
for i, f in enumerate(FEATS):
    col = FC0 + i
    g, k, d = FDOC[f]
    header(ws, 7, col, f, "#%d %s\n%s" % (i, f, d))
    put(ws, 4, col, g, font=f_sub, align=center)
    put(ws, 5, col, k, font=f_sub, align=center)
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
    ws.cell(row=rr, column=1, value=int(ex["RowID"]))
    ws.cell(row=rr, column=2, value=ex["CreationTimeUTC"])
    ws.cell(row=rr, column=3, value=ex["User"])
    ws.cell(row=rr, column=4, value=ex["IP"])
    ws.cell(row=rr, column=5, value=ex["ExpectedLabel"])
    for i, f in enumerate(FEATS):
        ws.cell(row=rr, column=FC0 + i, value=float(ex["f_" + f]))
dv = DataValidation(type="list", formula1='"benign,suspicious,malicious"', allow_blank=True)
dv.add("E%d:E%d" % (R0, R1))
ws.add_data_validation(dv)
ws["H2"] = None
note = ws.cell(row=3, column=1, value="Pre-filled with %d example logins for user01@example.com (examples/sample_features.csv). Clear A8:AF%d before pasting your own." % (len(EXAMPLE), R1))
note.font = Font(name=FONT, size=10, bold=True, color="BF9000")
ws.freeze_panes = ws.cell(row=R0, column=2)

# ==========================================================================
# L0_Standardize
# ==========================================================================
ws = ws_new("L0_Standardize", "2E75B6")
title(ws, "Layer 0: standardisation (input preprocessing)",
      "Each raw feature is centred and scaled with statistics from the TRAINING set, exactly as the web app does (src/features.js standardize).",
      "x'[i,f] = ( Input!x[i,f] - mean_f ) / std_f")
ws["A5"], ws["A6"] = "mean_f", "std_f"
ws["A5"].font = ws["A6"].font = f_bold
header(ws, 7, 1, "RowID")
ws.column_dimensions["A"].width = 9
for i, f in enumerate(FEATS):
    col = 2 + i
    header(ws, 7, col, f, "#%d %s\n%s" % (i, f, FDOC[f][2]))
    put(ws, 5, col, SCALER["mean"][i], font=f_input, fmt="0.0000", fill=fill_param)
    put(ws, 6, col, SCALER["std"][i], font=f_input, fmt="0.0000", fill=fill_param)
    ws.column_dimensions[L(col)].width = 12
ws.cell(row=4, column=2, value="Grey rows 5 and 6 = trained scaler (src/weights.js scaler.mean / scaler.std). Source: training split, %d records." % META["data"]["train"]).font = f_sub
for rr in range(R0, R1 + 1):
    put(ws, rr, 1, '=IF(Input!$A{r}="","",Input!$A{r})'.format(r=rr), font=f_link)
    for i in range(NF):
        col = 2 + i
        src_col = L(FC0 + i)
        put(ws, rr, col, guard(rr, "(Input!{c}{r}-{m}$5)/{m}$6".format(c=src_col, r=rr, m=L(col))), font=f_link, fmt="0.000;-0.000;0.000")
diverging(ws, "B%d:%s%d" % (R0, L(1 + NF), R1))
ws.freeze_panes = ws.cell(row=R0, column=2)


# ==========================================================================
# Generic dense layer sheet
# ==========================================================================
def dense_sheet(name, tab, heading, sub, formula, W, B, in_sheet, in_first_col, in_names, out_prefix, relu):
    ws = ws_new(name, tab)
    title(ws, heading, sub, formula)
    n_out, n_in = len(W), len(W[0])
    # ---- activations block: A = RowID, B.. = neurons
    header(ws, 7, 1, "RowID")
    ws.column_dimensions["A"].width = 9
    out_names = [out_prefix + str(j) for j in range(n_out)] if isinstance(out_prefix, str) else out_prefix
    # weights block location (to the right of activations, one spacer column)
    wc_label = 1 + n_out + 2                # neuron label column
    wc0 = wc_label + 1                      # first weight column
    wc_bias = wc0 + n_in                    # bias column
    in_last = L(in_first_col + n_in - 1)
    for j in range(n_out):
        header(ws, 7, 2 + j, out_names[j], "Neuron %s.\nWeights: row %d of the matrix to the right (%s%d:%s%d), bias %s%d." % (
            out_names[j], 8 + j, L(wc0), 8 + j, L(wc_bias - 1), 8 + j, L(wc_bias), 8 + j))
        ws.column_dimensions[L(2 + j)].width = 10
    for rr in range(R0, R1 + 1):
        put(ws, rr, 1, '=IF(Input!$A{r}="","",Input!$A{r})'.format(r=rr), font=f_link)
        for j in range(n_out):
            wr = 8 + j
            dot = "SUMPRODUCT('{s}'!${a}{r}:${b}{r},${w0}${wr}:${w1}${wr})+${bc}${wr}".format(
                s=in_sheet, a=L(in_first_col), b=in_last, r=rr, w0=L(wc0), w1=L(wc_bias - 1), wr=wr, bc=L(wc_bias))
            expr = "MAX(0,%s)" % dot if relu else dot
            put(ws, rr, 2 + j, guard(rr, expr), font=f_link, fmt="0.0000;-0.0000;0.0000")
    if relu:
        heat(ws, "B%d:%s%d" % (R0, L(1 + n_out), R1))
    else:
        diverging(ws, "B%d:%s%d" % (R0, L(1 + n_out), R1))
    # ---- weights block
    ws.column_dimensions[L(1 + n_out + 1)].width = 3
    c = ws.cell(row=5, column=wc_label, value="Trained parameters: W (rows = neurons of this layer, columns = inputs from %s) and bias b. %d x %d weights + %d biases = %d parameters." % (
        in_sheet, n_out, n_in, n_out, n_out * n_in + n_out))
    c.font = f_bold
    ws.cell(row=6, column=wc_label, value="Source: src/weights.js (model.W / model.b), rounded to 6 decimals. Shading: red positive, blue negative.").font = f_sub
    header(ws, 7, wc_label, "neuron \\ input")
    ws.column_dimensions[L(wc_label)].width = 14
    for i in range(n_in):
        header(ws, 7, wc0 + i, in_names[i], fill=fill_h2, font=Font(name=FONT, size=9, bold=True, color="1F3A5F"))
        ws.column_dimensions[L(wc0 + i)].width = 10
    header(ws, 7, wc_bias, "bias b")
    ws.column_dimensions[L(wc_bias)].width = 10
    for j in range(n_out):
        put(ws, 8 + j, wc_label, out_names[j], font=f_bold, fill=fill_h2)
        for i in range(n_in):
            put(ws, 8 + j, wc0 + i, W[j][i], font=f_input, fmt="0.0000", fill=fill_param)
        put(ws, 8 + j, wc_bias, B[j], font=f_input, fmt="0.0000", fill=fill_param)
    diverging(ws, "%s8:%s%d" % (L(wc0), L(wc_bias - 1), 7 + n_out))
    diverging(ws, "%s8:%s%d" % (L(wc_bias), L(wc_bias), 7 + n_out))
    # strongest inputs per neuron (documentation)
    rr = 8 + n_out + 1
    ws.cell(row=rr, column=wc_label, value="Strongest inputs per neuron (|weight|), computed when the workbook was generated:").font = f_bold
    for j in range(n_out):
        top = sorted(range(n_in), key=lambda i: -abs(W[j][i]))[:4]
        txt = ", ".join("%s (%+.2f)" % (in_names[i], W[j][i]) for i in top)
        ws.cell(row=rr + 1 + j, column=wc_label, value=out_names[j]).font = f_bold
        ws.cell(row=rr + 1 + j, column=wc0, value=txt).font = f_base
    ws.freeze_panes = ws.cell(row=R0, column=2)
    return ws


H1N = ["H1_%d" % j for j in range(NH1)]
H2N = ["H2_%d" % j for j in range(NH2)]
dense_sheet("L1_Hidden", "548235", "Layer 1: hidden layer, %d ReLU neurons" % NH1,
            "Each neuron takes the dot product of the standardised login (L0_Standardize, same row) with its weight row, adds its bias, then applies ReLU (negative values become 0).",
            "h1[i,j] = MAX( 0, SUMPRODUCT( L0_Standardize!B[i]:AB[i], W1[j,:] ) + b1[j] )",
            W1, B1, "L0_Standardize", 2, FEATS, H1N, True)
dense_sheet("L2_Hidden", "548235", "Layer 2: hidden layer, %d ReLU neurons" % NH2,
            "Combines the 16 layer 1 features into 8 higher level patterns.",
            "h2[i,j] = MAX( 0, SUMPRODUCT( L1_Hidden!B[i]:Q[i], W2[j,:] ) + b2[j] )",
            W2, B2, "L1_Hidden", 2, H1N, H2N, True)
dense_sheet("L3_Logits", "C00000", "Layer 3: output layer, %d logits (pre-softmax)" % NO,
            "Linear layer: one unnormalised score per class. Softmax on the Output sheet turns them into probabilities.",
            "z[i,k] = SUMPRODUCT( L2_Hidden!B[i]:I[i], W3[k,:] ) + b3[k]",
            W3, B3, "L2_Hidden", 2, H2N, ["z_" + c for c in CLASSES], False)

# ==========================================================================
# Output
# ==========================================================================
ws = ws_new("Output", "C00000")
title(ws, "Output: verdict per login", "Softmax over the three logits on L3_Logits (same row). Verdict = highest probability. Max logit is subtracted before EXP for numerical stability.",
      "p[i,k] = EXP(z[i,k] - MAX(z[i,:])) / SUM_k EXP(z[i,k] - MAX(z[i,:]))")
ocols = [("RowID", 9), ("CreationTimeUTC", 19), ("User", 26), ("IP", 15), ("P(benign)", 11), ("P(suspicious)", 12), ("P(malicious)", 12),
         ("Verdict", 12), ("Confidence", 11), ("Risk score", 11), ("ExpectedLabel", 13), ("Match", 8)]
comments = {
    "Verdict": "Argmax of the three probabilities.",
    "Confidence": "Probability of the chosen verdict.",
    "Risk score": "P(suspicious) x 0.5 + P(malicious). Sort descending for a triage queue.",
    "Match": "yes / no when ExpectedLabel was provided on Input.",
}
for i, (h, w) in enumerate(ocols, 1):
    header(ws, 7, i, h, comments.get(h))
    ws.column_dimensions[L(i)].width = w
for rr in range(R0, R1 + 1):
    z = ["L3_Logits!$B{r}", "L3_Logits!$C{r}", "L3_Logits!$D{r}"]
    z = [s.format(r=rr) for s in z]
    mx = "MAX(L3_Logits!$B{r}:$D{r})".format(r=rr)
    den = "(EXP({a}-{m})+EXP({b}-{m})+EXP({c}-{m}))".format(a=z[0], b=z[1], c=z[2], m=mx)
    put(ws, rr, 1, '=IF(Input!$A{r}="","",Input!$A{r})'.format(r=rr), font=f_link)
    put(ws, rr, 2, '=IF(Input!$A{r}="","",IF(Input!$B{r}="","",Input!$B{r}))'.format(r=rr), font=f_link)
    put(ws, rr, 3, '=IF(Input!$A{r}="","",IF(Input!$C{r}="","",Input!$C{r}))'.format(r=rr), font=f_link)
    put(ws, rr, 4, '=IF(Input!$A{r}="","",IF(Input!$D{r}="","",Input!$D{r}))'.format(r=rr), font=f_link)
    for k in range(3):
        put(ws, rr, 5 + k, guard(rr, "EXP({z}-{m})/{d}".format(z=z[k], m=mx, d=den)), font=f_link, fmt="0.0%")
    put(ws, rr, 8, guard(rr, 'INDEX({{"benign","suspicious","malicious"}},MATCH(MAX($E{r}:$G{r}),$E{r}:$G{r},0))'.format(r=rr)), align=Alignment(horizontal="center"))
    put(ws, rr, 9, guard(rr, "MAX($E{r}:$G{r})".format(r=rr)), fmt="0.0%")
    put(ws, rr, 10, guard(rr, "$F{r}*0.5+$G{r}".format(r=rr)), fmt="0.000")
    put(ws, rr, 11, '=IF(Input!$A{r}="","",IF(Input!$E{r}="","",Input!$E{r}))'.format(r=rr), font=f_link, align=Alignment(horizontal="center"))
    put(ws, rr, 12, '=IF(OR($A{r}="",$K{r}=""),"",IF($K{r}=$H{r},"yes","no"))'.format(r=rr), align=Alignment(horizontal="center"))
VR = "$H$%d:$H$%d" % (R0, R1)
for word, fill, font in [("malicious", "F4CCCC", "990000"), ("suspicious", "FCE5CD", "B45F06"), ("benign", "D9EAD3", "274E13")]:
    ws.conditional_formatting.add(VR, CellIsRule(operator="equal", formula=['"%s"' % word], fill=PatternFill("solid", fgColor=fill), font=Font(name=FONT, bold=True, color=font)))
ws.conditional_formatting.add("$L$%d:$L$%d" % (R0, R1), CellIsRule(operator="equal", formula=['"no"'], fill=PatternFill("solid", fgColor="F4CCCC")))
ws.conditional_formatting.add("J%d:J%d" % (R0, R1), DataBarRule(start_type="num", start_value=0, end_type="num", end_value=1, color="E06666"))
ws.conditional_formatting.add("G%d:G%d" % (R0, R1), DataBarRule(start_type="num", start_value=0, end_type="num", end_value=1, color="E06666"))
ws.conditional_formatting.add("F%d:F%d" % (R0, R1), DataBarRule(start_type="num", start_value=0, end_type="num", end_value=1, color="F6B26B"))
ws.conditional_formatting.add("E%d:E%d" % (R0, R1), DataBarRule(start_type="num", start_value=0, end_type="num", end_value=1, color="93C47D"))
# Summary block (rows 4-5, columns N onward) + chart
sc = 14
labels = [("Logins scored", '=SUMPRODUCT(--(LEN($A$%d:$A$%d)>0))' % (R0, R1), "0"),
          ("Malicious", '=COUNTIF(%s,"malicious")' % VR, "0"),
          ("Suspicious", '=COUNTIF(%s,"suspicious")' % VR, "0"),
          ("Benign", '=COUNTIF(%s,"benign")' % VR, "0"),
          ("Agreement with ExpectedLabel", '=IF(COUNTIF($L$%d:$L$%d,"yes")+COUNTIF($L$%d:$L$%d,"no")=0,"n/a",COUNTIF($L$%d:$L$%d,"yes")/(COUNTIF($L$%d:$L$%d,"yes")+COUNTIF($L$%d:$L$%d,"no")))' % ((R0, R1) * 5), "0.0%"),
          ("Highest risk score", "=MAX($J$%d:$J$%d)" % (R0, R1), "0.000")]
header(ws, 7, sc, "Summary")
header(ws, 7, sc + 1, "Value")
ws.column_dimensions[L(sc)].width = 28
ws.column_dimensions[L(sc + 1)].width = 12
for i, (lab, fml, fmt) in enumerate(labels):
    put(ws, 8 + i, sc, lab, font=f_bold, fill=fill_note)
    put(ws, 8 + i, sc + 1, fml, fmt=fmt)
ws.cell(row=8 + len(labels) + 1, column=sc, value="Rule: verdict = argmax(p). Risk score = 0.5 P(suspicious) + P(malicious).").font = f_sub
ch = BarChart()
ch.type = "col"
ch.title = "Verdicts"
ch.y_axis.title = "Logins"
ch.legend = None
ch.roundedCorners = False
ch.x_axis.delete = False
ch.y_axis.delete = False
ch.title.overlay = False
ch.y_axis.title.overlay = False
data = Reference(ws, min_col=sc + 1, min_row=9, max_row=11)
cats = Reference(ws, min_col=sc, min_row=9, max_row=11)
ch.add_data(data, titles_from_data=False)
ch.set_categories(cats)
ch.height, ch.width = 7, 12
from openpyxl.chart.series import DataPoint
from openpyxl.drawing.fill import ColorChoice
for idx, color in enumerate(["C00000", "E69138", "6AA84F"]):
    pt = DataPoint(idx=idx)
    pt.graphicalProperties.solidFill = color
    ch.series[0].dPt.append(pt)
ws.add_chart(ch, "%s17" % L(sc))
ws.freeze_panes = ws.cell(row=R0, column=2)

# Default font everywhere (cells without explicit font)
for sheet in wb.worksheets:
    for row in sheet.iter_rows(min_row=1, max_row=6):
        for c in row:
            if c.value is not None and c.font.name != FONT and c.font.name != "Consolas":
                c.font = Font(name=FONT, size=c.font.size or 10, bold=c.font.bold, italic=c.font.italic, color=c.font.color)

for sheet in wb.worksheets:
    hdr = 4 if sheet.title == "Feature_Dictionary" else 7
    if sheet.title != "README":
        sheet.row_dimensions[hdr].height = 30

wb.active = wb.sheetnames.index("README")
os.makedirs(OUT_DIR, exist_ok=True)
wb.save(OUT)
print("Wrote", OUT, "| sheets:", ", ".join(wb.sheetnames), "| rows:", MAX_ROWS, "| example rows:", len(EXAMPLE))
