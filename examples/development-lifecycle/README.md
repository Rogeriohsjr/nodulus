# Development lifecycle composition example

This example runs two reusable DAGs, `develop` and `test`, either on their own or as named calls in `development-lifecycle`. The local example provider returns deterministic artifacts; it does not edit code or run a real test suite. All workflow loading, input mapping, execution and validation use Nodulus.

```sh
node examples/development-lifecycle/run.mjs develop
node examples/development-lifecycle/run.mjs test
node examples/development-lifecycle/run.mjs development-lifecycle
```

From the source checkout, build first with `npm run build`. With the package installed, the example is under `node_modules/@rogeriohsjr/nodulus/examples/development-lifecycle/`.

Every invocation prints its temporary project path and run ID. To inspect the generated project with an installed CLI:

```sh
nodulus inspect workflow development-lifecycle --project <projectRoot> --json
nodulus inspect run <runId> --project <projectRoot> --json
```

The parent maps its request to `implement.requirements`, then maps the validated `implement.changes` to `verify.changes`. The lifecycle returns both its `changes` and `testReport` aliases. Copy the definitions and replace the example provider profile and instructions to adapt this pattern to a real project.
