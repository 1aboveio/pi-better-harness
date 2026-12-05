export function webUiEnabled() {
  return process.env.PI_HARNESS_WEB_UI === "1";
}

export const webUiDisabledMessage = "Web UI is disabled. Set PI_HARNESS_WEB_UI=1 to enable it.";
