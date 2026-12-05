# Desktop file policy comparison

Use an x64 Windows 11 desktop and a medium-integrity interactive token. Stage Node 24.21.0 and MXC SDK 1.1.0 in a disposable installation directory. The comparison uses the current directory to locate the Pi package and the synthetic outside marker. The workspace is a new directory under the current user's temp directory on the same volume.

1. Stage `windows11-mxc-entry.mjs` from `scripts/fixtures` and its sibling `mxc-beta.ts` from the beta check. Run `node windows11-mxc-entry.mjs --filtered-desktop` for the filtered administrator control. Omit the flag when running as a standard account.
2. Copy the candidate's `packages/pi-better-sandbox/shared-task-files.ts` and `shared-sandbox-core.ts` to the staging directory. Run `node extract-worker.mjs <staged-shared-task-files.ts> <staged-worker-source.txt>` from a checkout with TypeScript installed. This extracts the original fixed file worker for its normal `node -e` invocation.
3. Install `@earendil-works/pi-coding-agent@1.7.0` under the staging directory's `product` prefix. Create a disposable file at `outside-control/outside.txt` containing `disposable outside control`. Grant read access to ALL APPLICATION PACKAGES on that file. The test account must also be able to read it normally.
4. From the staging directory run `node outside.mjs`. The direct worker comparison sends file operations as JSON on stdin. The Pi write comparison calls the actual tool with the candidate's file operations and a required plan, then checks that its target file is absent. Clean up the staging directory and its temporary ACL when finished.

The direct request includes the diagnostic Win32k setting. It measures one system volume and one synthetic outside file. It does not certify other volumes, runtime exceptions or the general Windows backend.
