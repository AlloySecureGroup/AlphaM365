# Designing a small browser-side MLP for 3-class login security classification (benign / suspicious / malicious)

Scope: architecture and training choices for a vanilla-JS MLP written from scratch, taking about 20-30 tabular login features. Sources were read directly (abstracts and docs pages), except where noted. Some arXiv/PDF fetches were partial; that is flagged where it matters.

## Q1. Hidden layer count and width for ~20-30 tabular features

### Takeaway
Use 1 hidden layer, or at most 2, with widths of roughly 16-32 units. Heaton's rules of thumb all point to about 15-40 neurons when there are 20-30 inputs and 3 outputs. Treat width as a hyperparameter to check on validation data, not a fixed rule. Be honest that small-to-medium tabular data is where tree ensembles usually beat NNs.

### Cited Findings
- Heaton's three rules of thumb: (1) "The number of hidden neurons should be between the size of the input layer and the size of the output layer." (2) "...2/3 the size of the input layer, plus the size of the output layer." (3) "...less than twice the size of the input layer.": [Heaton Research, "The Number of Hidden Layers"](https://www.heatonresearch.com/2017/06/01/hidden-layers.html)
- Heaton's capability table: 0 hidden layers can represent only linearly separable functions. 1 hidden layer "can approximate any function that contains a continuous mapping from one finite space to another." 2 layers can represent an arbitrary decision boundary to arbitrary accuracy. More than 2 layers learn complex representations ("automatic feature engineering"). "Two or fewer layers will often suffice with simple data sets.": [Heaton Research](https://www.heatonresearch.com/2017/06/01/hidden-layers.html)
- scikit-learn's own MLP examples use small single-hidden-layer nets (e.g., `hidden_layer_sizes=(15,)`). It warns that MLPs "require tuning a number of hyperparameters such as the number of hidden neurons, layers, and iterations." It also warns that the loss is non-convex, so different random initializations can give different validation accuracy.: [scikit-learn User Guide 1.17](https://scikit-learn.org/stable/modules/neural_networks_supervised.html)
- The scikit-learn cyclical-features example notes that its kernel+ridge model "could also have been replaced by `MLPRegressor` with one or two hidden layers and we would have obtained quite similar results.": [scikit-learn cyclical feature engineering example](https://scikit-learn.org/1.7/auto_examples/applications/plot_cyclical_feature_engineering.html)
- In the published UEBA work, Tuor et al. (PNNL) tuned feedforward DNNs over 1-6 hidden layers and 20-500 units on 408 count features. The paper reports only the search ranges, not the final chosen sizes.: [Tuor et al. 2017, arXiv:1710.00811](https://ar5iv.arxiv.org/html/1710.00811)
- Benchmark caveat: tree-based models "remain state-of-the-art on medium-sized data (~10K samples)". Tabular NNs need to "be robust to uninformative features", "preserve the orientation of the data", and "be able to easily learn irregular functions.": [Grinsztajn et al. 2022, NeurIPS Datasets & Benchmarks, arXiv:2207.08815](https://arxiv.org/abs/2207.08815)

### Inferences
- Plugging 25 inputs and 3 outputs into Heaton's rules gives: rule 1, between 3 and 25; rule 2, about 2/3·25+3 ≈ 20; rule 3, fewer than 50. A sensible default is `25 → 16 → 3` or `25 → 32 → 16 → 3`. The second has (25·32+32)+(32·16+16)+(16·3+3) ≈ 1.4K parameters, which is trivial for browser JS: inference takes microseconds and training on 10K rows takes seconds.
- Given Grinsztajn et al., a small MLP is defensible here for portability (no dependencies, runs in the browser) and for smooth probability outputs. The writer should not claim the MLP is the most accurate model class for tabular data. A logistic-regression baseline (0 hidden layers) is cheap and worth reporting next to it.
- Rules of thumb are heuristics with no theoretical grounding for a specific dataset. Heaton presents them as starting points.

### Gaps
- I found no empirical study that gives an optimal width for about 25-feature login data specifically.
- I did not verify the default `hidden_layer_sizes=(100,)` of scikit-learn `MLPClassifier` in this session. The user-guide page did not state it.

## Q2. Activations, initialization, output layer and loss

### Takeaway
Use ReLU hidden units with He initialization (Gaussian, std = sqrt(2/fan_in)), or tanh with Xavier/Glorot initialization. Use a softmax output trained with categorical cross-entropy. At depth 1-2 both choices train fine. ReLU+He is the modern default; tanh is scikit-learn's documented hidden activation in its user guide.

### Cited Findings
- He et al. derive an initialization that is "a zero-mean Gaussian distribution whose standard deviation (std) is √(2/n_l)", where n_l is the number of incoming connections. They point out that the Xavier derivation "is based on the assumption that the activations are linear", which does not hold for ReLU/PReLU. At 30 layers their init converges, while Xavier "completely stalls the learning". At 22 layers both converge, but He's init starts reducing error earlier.: [He et al. 2015, "Delving Deep into Rectifiers", ICCV](https://openaccess.thecvf.com/content_iccv_2015/papers/He_Delving_Deep_into_ICCV_2015_paper.pdf)
- Glorot & Bengio found "the logistic sigmoid activation is unsuited for deep networks with random initialization" because of its non-zero mean, which "can drive especially the top hidden layer into saturation". They proposed "a new initialization scheme that brings substantially faster convergence" (normalized/Xavier init).: [Glorot & Bengio 2010, AISTATS, PMLR v9](https://proceedings.mlr.press/v9/glorot10a.html)
- The scikit-learn user guide describes the MLP hidden activation g(·) as "set by default as the hyperbolic tan". For classification it minimizes cross-entropy. For multiclass it applies softmax(z)_i = exp(z_i)/Σ exp(z_l), and `predict_proba` returns class probabilities.: [scikit-learn User Guide 1.17](https://scikit-learn.org/stable/modules/neural_networks_supervised.html)
- Tuor et al.'s UEBA DNN/LSTM used tanh activations.: [Tuor et al. 2017](https://ar5iv.arxiv.org/html/1710.00811)

### Inferences
- Glorot/Xavier normal init, from my background knowledge rather than fetched text: std = sqrt(2/(fan_in+fan_out)), or uniform ±sqrt(6/(fan_in+fan_out)). Pair it with tanh. Pair He init with ReLU. Initialize biases to 0.
- Implementation notes for vanilla JS (standard practice, not taken from a fetched source):
  - Compute softmax with the max-logit subtraction for numerical stability.
  - Combining softmax with cross-entropy gives the output gradient `p − y_onehot`, which removes the need for a separate softmax Jacobian.
  - Clip log(p) with an epsilon such as 1e-12.
  - JS has no built-in Gaussian sampler, so use Box-Muller.
- With only 1-2 layers, vanishing/exploding-gradient concerns are minor. The He vs Xavier evidence above is from deep nets (22-30 layers). Its practical effect on a 2-layer MLP is mostly faster early convergence.
- With ReLU, watch for "dead" units. A lower learning rate or Leaky ReLU mitigates them. I found no fetched source for this; it is common practice.

### Gaps
- I did not fetch the Goodfellow et al. chapter on output units/softmax, so the softmax+CE justification rests on the scikit-learn docs.

## Q3. Feature encoding (categorical, time-of-day, scaling, skewed counts/distances)

### Takeaway
- **Categoricals:** One-hot low-cardinality categoricals and add an "other/OOV" bucket. For high-cardinality fields (IP, ASN, user agent, app), don't use raw identity. Replace them with engineered behavioral features such as "known app for this user", geohash novelty, or frequency/rarity scores. Learned embeddings are worth it only if implemented. Hierarchical back-off (IP → ASN → country) is the strongest published approach for unseen values.
- **Hour-of-day:** Encode as the sin/cos pair.
- **Numerics:** Standardize all of them with z-scores using training-set statistics only. Apply log1p before z-scoring for power-law counts and distances, and clip outliers.

### Cited Findings
- The Google ML Crash Course describes one-hot encoding as a vector where exactly one element is 1.0. Rare categories can be lumped "into a single 'catch-all' category called out-of-vocabulary (OOV)". "When the number of categories is high, one-hot encoding is usually a bad choice", and embeddings are usually better there.: [Google MLCC, One-hot encoding](https://developers.google.com/machine-learning/crash-course/categorical-data/one-hot-encoding)
- Entity embeddings "reduce memory usage and speed up neural networks compared with one-hot encoding" and help "the neural network to generalize better when the data is sparse and statistics is unknown". They are most useful for high-cardinality features.: [Guo & Berkhahn 2016, arXiv:1604.06737](https://arxiv.org/abs/1604.06737)
- In the Okta autoencoder paper, weekday is mapped to learned embeddings: 4 dimensions for 7 days, using the heuristic "half the unique values plus one". The authors contrast this with one-hot, which they say is sparse and loses relationships between categories. The paper also:
  - excludes client IP for high cardinality;
  - geohashes lat/long into boxes (about 5 km at 5-bit, about 160 km at 3-bit) to absorb ISP/VPN noise;
  - builds a `known_app` flag from a per-user frequency history using a Wilson score interval;
  - admits that heuristics such as geohash precision and embedding size "have no fixed justification".
 : [Okta logs autoencoder paper, arXiv:2411.07314](https://arxiv.org/html/2411.07314v1) (partial fetch; first ~100K of 143K characters)
- Sin/cos encoding: "Each ordinal time feature is transformed into 2 features that together encode equivalent information in a non-monotonic way, and more importantly without any jump between the first and the last value of the periodic range." The transform is sin(2π·x/period) and cos(2π·x/period). Raw ordinal hour causes "a big jump in the predictions at the end of each day when the hour features goes from 23 back to 0". On that page's linear-model benchmark (MAE as a fraction of max demand):

  | Hour encoding | MAE |
  |---|---|
  | Ordinal | 0.142 |
  | Sin/cos | 0.125 |
  | One-hot | 0.099 |
  | Periodic splines | 0.097 |

  The page says the linear model could not fully exploit sin/cos features, and that a one/two-hidden-layer MLP would give similar results to its nonlinear model.: [scikit-learn cyclical feature engineering](https://scikit-learn.org/1.7/auto_examples/applications/plot_cyclical_feature_engineering.html)
- Google MLCC on normalization: it "helps models converge more quickly during training". Z-score suits roughly bell-shaped data and can be combined with clipping. "Log scaling is helpful when the data conforms to a power law distribution." Clipping minimizes "the influence of extreme outliers".: [Google MLCC, Numerical data: Normalization](https://developers.google.com/machine-learning/crash-course/numerical-data/normalization)
- scikit-learn: MLPs are "sensitive to feature scaling, so it is highly recommended to scale your data". Fit `StandardScaler` on training data only and "apply the same scaling to the test set".: [scikit-learn User Guide 1.17](https://scikit-learn.org/stable/modules/neural_networks_supervised.html)
- LinkedIn's login-risk model uses smoothing (interpolation and back-off) across an IP hierarchy (organization → ASN → country). An unseen IP from an unseen country therefore scores riskier than an unseen IP from a known ISP, and an unfamiliar OS is more suspicious than a new version of a known OS.: [LinkedIn Engineering, "Who Are You?" 2016](https://engineering.linkedin.com/blog/2016/01/who-are-you--a-statistical-approach-to-protecting-linkedin-login); paper: [Freeman et al., NDSS 2016](https://dev.ndss-symposium.org/wp-content/uploads/2017/09/who-are-you-statistical-approach-measuring-user-authenticity.pdf)

### Inferences
- **Hour-of-day:** sin/cos is the natural choice for an MLP. Its two features stay continuous across midnight and keep the input small. The hidden layer can learn the nonlinear interactions that the linear model in the sklearn benchmark could not. If a user's local timezone is available, compute hour in user-local time.
- **Concrete pipeline for JS:**
  1. Map booleans to 0/1.
  2. One-hot low-cardinality categoricals (e.g., auth method, device type, result code), with an OOV slot.
  3. Apply log1p to counts (failed attempts, logins per hour) and distances (km from usual location, impossible-travel speed).
  4. Clip at training-set percentiles, such as the 1st/99th.
  5. Z-score each feature with the training-set mean/std, and save those statistics in the model JSON so browser inference uses the same values.
- Vanilla-JS embeddings are just a lookup table trained by backprop, so they are feasible. One-hot plus engineered rarity features is simpler and enough at this scale.

### Gaps
- I found no direct comparison of one-hot vs embeddings on login data specifically.
- The Okta paper's final architecture sizes and results were outside the portion fetched.

## Q4. Training on imbalanced security data (class weights, synthetic data, regularization, early stopping, Adam)

### Takeaway
- **Optimizer:** Adam with defaults α=0.001, β1=0.9, β2=0.999, ε=1e-8, on mini-batches (32-256).
- **Class weights:** Weighted cross-entropy using "balanced" weights n/(k·n_c), or downsampling plus upweighting.
- **Regularization:** L2 weight decay, with alpha searched over 1e-1 to 1e-6. Optional dropout, using a lower drop rate than 0.5 on such a small net.
- **Early stopping:** Track validation loss with patience and restore the best weights.

### Cited Findings
- **Adam:**
  - Default settings: α=0.001, β1=0.9, β2=0.999, ε=10⁻⁸.
  - Adam keeps exponential moving averages of the gradient (m_t) and squared gradient (v_t). These start at zero and are biased toward zero early on, so it divides by (1−β1ᵗ) and (1−β2ᵗ) to bias-correct them.
 : [Kingma & Ba 2014, arXiv:1412.6980](https://arxiv.org/pdf/1412.6980v5.pdf)
- **Solver choice in scikit-learn:** "L-BFGS converges faster and with better solutions on small datasets. For relatively large datasets, however, Adam is very robust". Find the L2 `alpha` "usually in the range 10.0 ** -np.arange(1, 7)".: [scikit-learn User Guide 1.17](https://scikit-learn.org/stable/modules/neural_networks_supervised.html)
- **Balanced class weights:** "n_samples / (n_classes * np.bincount(y))". For example, y=[1,1,1,1,0,0] gives weights [1.5, 0.75].: [scikit-learn compute_class_weight](https://scikit-learn.org/stable/modules/generated/sklearn.utils.class_weight.compute_class_weight.html)
- **Downsampling and upweighting (Google MLCC):** Downsample the majority class so batches contain enough minority examples, then upweight it by the same factor; downsampling by 25 means upweighting by 25. Downsampling alone "introduces a prediction bias", and matching the upweight corrects it. Upweighting only the minority class "may increase prediction bias". The rebalance factor should be tuned like a hyperparameter.: [Google MLCC, Imbalanced datasets](https://developers.google.com/machine-learning/crash-course/overfitting/imbalanced-datasets)
- **Early stopping:** "probably the most commonly used form of regularization in deep learning". Store parameters whenever validation error improves and "return these parameters, rather than the latest parameters". It "requires a validation set". Under a quadratic approximation, L2 regularization and early stopping "can be seen as equivalent".: [Goodfellow, Bengio & Courville, Deep Learning, Ch. 7](https://www.deeplearningbook.org/contents/regularization.html)
- **L2 / weight decay:** It "drives the weights closer to the origin", multiplicatively shrinking the weights each step.: [Goodfellow et al., Ch. 7](https://www.deeplearningbook.org/contents/regularization.html)
- **Dropout:**
  - Randomly drops units and their connections during training, which "significantly reduces overfitting and gives major improvements over other regularization methods".: [Srivastava et al. 2014, JMLR 15](https://www.jmlr.org/papers/v15/srivastava14a.html)
  - Goodfellow et al. call it "an inexpensive approximation to training and evaluating a bagged ensemble". Typical inclusion probabilities are 0.8 for inputs and 0.5 for hidden units, with weight scaling at inference.: [Goodfellow et al., Ch. 7](https://www.deeplearningbook.org/contents/regularization.html)
- **Label scarcity (LinkedIn):** Most members have never been attacked, so naive training predicts they never will be. LinkedIn handled this with smoothing and hierarchical estimates, and evaluated on both real past attacks and simulated attacks.: [LinkedIn Engineering 2016](https://engineering.linkedin.com/blog/2016/01/who-are-you--a-statistical-approach-to-protecting-linkedin-login)

### Inferences
- **Dropout:** For a net of about 1-2K parameters, dropout at p_drop=0.5 is probably too aggressive. The 0.5 figure comes from large nets. Start with L2 (λ≈1e-4) plus early stopping, and add dropout of about 0.1-0.2 only if validation loss diverges. Use inverted dropout (divide kept activations by keep-prob during training) so inference needs no rescaling.
- **Class weights shift probabilities:** Weighting changes the model's output probability calibration. If thresholds or a displayed "risk %" matter, either use matched downsample/upweight (per Google), or recalibrate or adjust thresholds on a validation set with the real class priors.
- **Learning rate:** Adam's 0.001 is a reasonable starting point. Shuffle each epoch and use a fixed random seed for reproducibility. A seeded PRNG must be implemented in JS, since `Math.random` cannot be seeded.
- **Data splits:** Split by time or by user when creating train/validation/test, so the same user-session does not leak across splits. Tuor et al. used a chronological split.

### Gaps
- I did not find authoritative guidance specific to choosing weights for a 3-class benign/suspicious/malicious problem, such as whether "suspicious" should be weighted between the other two.
- I did not fetch dedicated sources on SMOTE or other synthetic oversampling.

## Q5. Evaluation, synthetic-label risks, and explainability for SOC analysts

### Takeaway
- **Metrics:** Report per-class precision/recall/F1 and a 3×3 confusion matrix. Accuracy alone is misleading under imbalance.
- **SOC-relevant metrics:** Recall at an analyst budget, and the malicious→benign miss rate. The published UEBA work (Tuor) measures cumulative recall at fixed daily investigation budgets.
- **Synthetic labels:** A model trained on rule-generated or synthetic labels mostly learns to reproduce those rules. Validate on real or injected attacks and on analyst feedback.
- **Explainability:** For a small MLP, gradient×input or Integrated Gradients against a "typical benign" baseline gives per-feature contributions cheaply in JS.

### Cited Findings
- **Tuor et al. evaluation:**
  - Metric: cumulative recall at analyst budgets (CR-k). CR-1000 results: DNN-Diag 35.7, LSTM-Diag 35.6, Isolation Forest 34.8, PCA 32.8, SVM 24.2, out of a maximum of 40.
  - At a daily budget of 425 user-days, DNN, LSTM and Isolation Forest all reach 100% test recall.
  - LSTM reaches 90% recall at a budget of 250, described as a 93.5% reduction in analyst review.
 : [Tuor et al. 2017](https://ar5iv.arxiv.org/html/1710.00811)
- **Tuor et al. data and explainability:** They used the synthetic CERT Insider Threat v6.2 dataset (4,000 users, 516 days, about 135M events, injected scenarios), with only 47 threat user-days in total. Because their Gaussian negative log-likelihood decomposes per feature, the model can show which features drove an alert. Example: an unusual number of emails with attachments sent to uncommon recipients overnight.: [Tuor et al. 2017](https://ar5iv.arxiv.org/html/1710.00811)
- **Okta paper validation:** It validates with injected anomalies, mostly login locations about 1,000 miles from the user's usual geohash, to simulate credential hijacking. It acknowledges that "injected anomalies are simulations, not real threats", that no labeled threat data exists, and that accuracy is ultimately judged by security-team feedback.: [arXiv:2411.07314](https://arxiv.org/html/2411.07314v1)
- **LinkedIn results:** Tested on past attacks plus simulated attacks, the model stopped 70% more attacker logins than a baseline that only checked whether the login country appeared in the member's history.: [LinkedIn Engineering 2016](https://engineering.linkedin.com/blog/2016/01/who-are-you--a-statistical-approach-to-protecting-linkedin-login)
- **Integrated Gradients:** It satisfies the axioms "Sensitivity and Implementation Invariance" and "just needs a few calls to the standard gradient operator".: [Sundararajan, Taly & Yan 2017, arXiv:1703.01365](https://arxiv.org/abs/1703.01365)
- **Non-convex loss:** Because the loss is non-convex, different random seeds give different validation accuracy. This supports reporting variance across several seeds.: [scikit-learn User Guide 1.17](https://scikit-learn.org/stable/modules/neural_networks_supervised.html)

### Inferences
- **Synthetic-label risk:** If labels come from hand-written rules (e.g., "impossible travel ⇒ malicious"), the MLP approximates those rules. Its test metrics on held-out synthetic data measure fidelity to the rules, not real detection performance. It can also learn shortcuts tied to how the generator sampled features. Mitigations:
  - Label the evaluation as "agreement with the rule-generated labels" rather than detection accuracy.
  - Hold out a hand-labeled or real-incident set.
  - Inject realistic attacks, as Okta and LinkedIn did.
  - Collect SOC analyst feedback as the real ground truth.
- **Synthetic vs real data:** Even well-known UEBA results (Tuor on CERT) come from synthetic data with very few positives (47 threat user-days). Published numbers should not be read as evidence of real-world performance.
- **Explainability in JS:**
  - For a 1-hidden-layer net, one backward pass gives ∂logit_c/∂x. Gradient×(x − baseline) is a cheap attribution.
  - Integrated Gradients averages gradients along about 20-50 interpolation steps from the baseline to x, and its attributions sum to the logit difference (completeness). Choose a baseline such as the standardized mean of benign training logins, i.e., about the zero vector after z-scoring.
  - Show analysts the top-k features with signed contributions in original units, e.g., "distance from usual location: 4,200 km (+1.8)".
- **Per-class reporting:** Report per-class precision/recall, macro-F1, and the full confusion matrix. Pay special attention to malicious→benign (missed attacks) and benign→malicious (alert fatigue). Choose operating thresholds on the malicious probability by analyst budget.

### Gaps
- I did not fetch a specific source comparing SHAP and IG for tabular security models.
- I found no fetched paper that quantifies the "synthetic label" failure mode for login classifiers. The mitigations above are reasoned rather than cited.

## Q6. Published work applying MLPs/autoencoders to login anomaly / UEBA detection

### Takeaway
Published work is mostly unsupervised (autoencoders or density models scoring anomalies), because labeled attacks are scarce. Notable examples:
- **Tuor et al. 2017 (PNNL):** DNN/LSTM on CERT data, with per-feature explanations.
- **Okta/Adobe 2024:** Autoencoder on Okta logs, with geohash and embeddings.
- **LinkedIn/Freeman et al. NDSS 2016:** Statistical login-risk model with hierarchical smoothing.

A supervised 3-class MLP is a different design and is less common in the literature. It depends on how good the labels are.

### Cited Findings
- **Tuor et al. 2017, "Deep Learning for Unsupervised Insider Threat Detection in Structured Cybersecurity Data Streams":**
  - Data: 408 per-user-day count features from logon, HTTP, email, file and device logs.
  - Models: tanh DNNs or LSTMs that output a diagonal-Gaussian density. The anomaly score is the negative log-probability, standardized with an EWMA.
  - Training is online and streaming, with parameters shared across users.
  - Adding categorical user attributes did not help.
  - The DNN beat Isolation Forest, PCA and SVM baselines on CR-1000.
 : [arXiv:1710.00811](https://ar5iv.arxiv.org/html/1710.00811); [PNNL listing](https://www.pnnl.gov/publications/deep-learning-unsupervised-insider-threat-detection-structured-cybersecurity-data)
- **"Anomaly Detection in OKTA Logs using AutoEncoders" (2024):**
  - Data: Okta `policy.evaluate_sign_on` and `user.authentication.sso` events.
  - Method: an undercomplete autoencoder with per-feature Dice loss. Features include geohash, a `known_app` flag, weekday embedding and hour.
  - Training uses stratified bootstrap sampling per user.
  - Validation uses injected distant-location logins.
 : [arXiv:2411.07314](https://arxiv.org/html/2411.07314v1)
- **Freeman et al., NDSS 2016 / LinkedIn:**
  - Features: IP and geolocation, user agent, the member's login history, global IP/UA abuse statistics, and an internal abuse model.
  - Method: Bayesian odds of an attack, with interpolation and back-off smoothing.
  - Result: 70% more attacker logins stopped than the country-history baseline.
 : [LinkedIn blog](https://engineering.linkedin.com/blog/2016/01/who-are-you--a-statistical-approach-to-protecting-linkedin-login); [NDSS paper PDF](https://dev.ndss-symposium.org/wp-content/uploads/2017/09/who-are-you-statistical-approach-measuring-user-authenticity.pdf)
- Search also turned up a revisit of real-world risk-based authentication ([Wiefling et al., "Evaluation of Real-World Risk-Based Authentication at Online Services Revisited: Complexity Wins", arXiv:2308.15156](https://ar5iv.labs.arxiv.org/html/2308.15156)), but I did not fetch its content.

### Inferences
- **Hybrid design:** Combine supervised and unsupervised signals. Feed the supervised MLP engineered "novelty" features of the kind the unsupervised papers rely on: distance from the user's usual geohash, known/unknown app or device, and rarity of hour for this user. An autoencoder reconstruction error or per-user rarity score could itself be one input feature.
- **Three classes:** The 3-class framing maps naturally onto risk-based authentication tiers: allow (benign), step-up/MFA (suspicious), block (malicious). The thresholds on softmax outputs should be tuned to operational cost.

### Gaps
- I did not find peer-reviewed work specifically on supervised 3-class MLPs for login classification.
- I did not fetch the Okta paper's final numeric results or the Wiefling et al. paper content.
- I did not search for vendor UEBA whitepapers (e.g., Microsoft Entra ID Protection, Exabeam), which are mostly non-academic.
