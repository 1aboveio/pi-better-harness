# Windows 11 x64 ProcessContainer controls

Build the fixed test workload with `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o qa.exe native.go`. Stage `qa.exe`, `console.mjs` and the candidate's `packages/pi-better-sandbox/mxc-beta.ts` together. Install `@microsoft/mxc-sdk@1.1.0` in that directory and run `node console.mjs` from it with x64 Node 24.21.0 as a standard Windows account.

Read the three observations in stdout. The console fixture logs individual outcomes, including failed startup. Its process exit alone does not establish that the controls passed. The loopback test expects one accepted connection from the host control and an access error from the confined child. The cancellation test needs two live PIDs before cancellation and two absent afterward.
