# Evidence for missing event reports

Download the [paper and ExposureEvidence.zip](https://doi.org/10.5281/zenodo.19112060). Use the unpacked archive, or copy both input files from results/ to the same directory as measure.py and the schema. Use a clean directory with Python 3.12, jsonschema 4.18 or newer in the 4.x series, and Node.js 18.19.1. No credentials or connection to a service are needed for these calculations.

    python measure.py
    python threshold.py
    node corroboration-simulation.js --exp 1 --seed 2026
    node corroboration-simulation.js --exp 7 --seed 2026

1. The 100 raw run counts and the controlled issue-tracker exercise come from the 25 March software release https://doi.org/10.5281/zenodo.19220583 and the corresponding repository state 73986e4fa780fbccdaf2331de88479fd3422159d. For the two archived inputs use results/04-multirun.json and results/06-real-world-pilot.json. In the archive the file 04-multirun.json has SHA-256 85cead4954fbeade683193e451649af54a5e9204eb7c1955feb387dd2d1b59ab. The Python program reads raw counts, calculates each run's ratios and then pools the counts separately. There are 50 issues and 100 platform actions. The delivery summary has 50 observations.
2. The single-file simulator is a separate implementation. The seed-2026 equivalent of Table 11 is experiment 1. Experiments 3b, 2, 3, 5 and 6 supply the point estimates for Tables 12, 17, 18, 19 and 21 of https://doi.org/10.5281/zenodo.19278078 . Experiment 7 uses event-level loss and distinct random seeds for the two arms. It should not be used to recover the aggregate-noise Table 14. No claim about the identity of the historical executable is implied by numerical agreement. The Node console output in reference-A.json and reference-B.json includes rounded diagnostics. Treat a printed p value of zero as rounding, not as an exact test.
3. The paired Python experiment is a third design. The same event draws are reused across all filter choices. It assumes conditional retention rates and tests neither a deployed classifier nor the effect of adopting an interchange format. In paired-results.json the order of means is TP, FP, FN, precision, recall, F1. The order of pooled scores is precision, recall, F1. Compare the second command to finite-diagnostics.json. The ten tests include a deliberately unverified all-zero digest and an impossible date. Format validation alone cannot authenticate a producer.

The paper and script are separate artifacts. The software is MIT licensed. The article is CC BY 4.0.

## Repository layout

The original modular simulator remains in src/ and experiments/. Its output series is distinct from the single-file simulator. The pilot is an archived exercise. No network interaction is needed to check the tables in the article.

## Citation

```bibtex
@misc{lem-experiments-2026,
  author       = {Li, Alex Chengyu},
  title        = {LEM Paper Experiments},
  year         = {2026},
  publisher    = {Zenodo},
  doi          = {10.5281/zenodo.19220582},
  url          = {https://github.com/crabsatellite/lem-experiments}
}
```

## License

MIT
