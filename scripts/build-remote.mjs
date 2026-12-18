// Builds the remote page (round 180) into dist/remote, after the app's
// build: see REMOTE_BUILD in vite.config.ts. A script rather than an
// environment variable in package.json, so it runs the same in every shell.
import { build } from "vite";

process.env.ANBO_REMOTE_BUILD = "1";
await build();
