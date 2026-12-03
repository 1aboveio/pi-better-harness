# Contributing

## Windows compatibility

Include a regression test with each Windows bug fix. Prefer a portable package test. When the failure depends on how Windows starts processes or handles paths and files, run the test on the native `windows-verify` job in [.github/workflows/ci.yml](.github/workflows/ci.yml).

Include the affected packages and shared sources in [the CI area selector](scripts/ci-changed-areas.mjs) and cover those paths in its tests. Keep failures visible. An unconditional skip or a silent reduction in functionality or sandbox protection leaves the regression unresolved.
