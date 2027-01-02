export default function (pi) {
  pi.registerCommand("kv-mode", {
    description: "Report the installed runtime's live backend",
    handler: async (_args, ctx) => {
      const statuses = [];
      pi.events.emit("harness-runtime-mode:request-v1", { reply: status => statuses.push(status) });
      for (const { component, backends } of statuses) for (const [backend, { availability }] of Object.entries(backends ?? {})) {
        if (availability.failure) process.stderr.write(`${component}/${backend}: ${availability.failure.message}\n`);
      }
      ctx.ui.notify(`kv-mode ${JSON.stringify(statuses.map(({ component, backend, backends }) => ({ component, backend,
        availability: Object.fromEntries(Object.entries(backends ?? {}).map(([name, { availability }]) => [name,
          { status: availability.status, stage: availability.failure?.stage }])),
      })))}`, "info");
    },
  });
  pi.registerCommand("kv-reload", {
    description: "Reload this Pi session's resources",
    handler: async (_args, ctx) => ctx.reload(),
  });
}
