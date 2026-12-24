# Contributing

Use the [Agentier Discord community](https://agentier.app/community) for questions, feature discussions, and workflow examples. Track bugs and implementation work in [GitHub Issues](https://github.com/1aboveio/pi-better-harness/issues).

## Editing the project homepage

Keep the root README focused on a first visit. It opens with the logo and a widescreen recording of a single Harness session, followed by the three feature comparisons, installation and resources. Document new commands, settings and release details in the owning package. Add a link to [the agent index](llms.txt) when it helps readers find them.

Change the homepage when a first-time reader would otherwise see an inaccurate demo or instruction, or when a maintainer asks for a homepage change. In the PR, explain what changes for that reader. Include a rendered preview for layout or media changes.

## Maintaining workflow guides

The maintainers of the referenced packages own their [workflow guides](docs/guides/). Update the relevant guide when a tool, setting, or default changes. Rerun the example and check the links before review. Update the [tool index](llms.txt) and [comparison links](docs/native-pi-comparison.md) when moving or adding a guide.

## Host compatibility

When changing a shared feature or a host adapter, run the same regression scenario through Embedded, Direct and Managed in PR CI. Exercise each provider and assert the user-visible result at startup and after a live update. For intentional capability differences, document the distinction in [the runtime support table](docs/runtime-startup-profile.md#server-consumers) and test the expected refusal or fallback. A silent skip leaves that mode unverified.

Keep the tests in the owning suite and verify that [CI selection](scripts/ci-changed-areas.mjs) covers changes to each provider and its shared sources independently. For subscriptions, check session and branch isolation, cleanup and the [cost of unrelated sessions](docs/adr/0032-runtime-performance-design.md).

For example, [Navigator host tests](packages/pi-better-harness/test/navigator-hosts.test.mjs) check that the worker shows its model once before usage arrives and updates its tool and token count as the log grows. Edit the shared renderer in `packages/navigator` and regenerate its package copies with `npm run sync:shared-log-utils`.

The [required `ci` check](.github/workflows/ci.yml) includes these tests through `workspace-ci (workspaces-3)` and the Harness test suite. After `npm ci`, run the focused test from the repository root.

```sh
node --import tsx --import ./scripts/isolate-registry.mjs --test packages/pi-better-harness/test/navigator-hosts.test.mjs
```

## Windows compatibility

Include a regression test with each Windows bug fix. Prefer a portable package test. When the failure depends on how Windows starts processes or handles paths and files, run the test on the native `windows-verify` job in [.github/workflows/ci.yml](.github/workflows/ci.yml).

Qualify Windows release candidates on a disposable Tencent Cloud VM with a standard Windows account. Use a provider-side termination timer for up to eight hours and reuse the instance for repeated verification. Record the candidate commit, package versions, results and scheduled expiry in the PR or release issue. Verify cleanup after expiry. Use the [winvm runbook](docs/winvm.md#accept-a-windows-release-candidate) for the installed-package lifecycle and desktop checks.

Include the affected packages and shared sources in [the CI area selector](scripts/ci-changed-areas.mjs) and cover those paths in its tests. Keep failures visible. An unconditional skip or a silent reduction in functionality or sandbox protection leaves the regression unresolved.
