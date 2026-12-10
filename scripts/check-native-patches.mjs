import { readFileSync } from "node:fs";

// The patterns below match whole lines, so a checkout with CRLF endings is read as LF.
const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

// Tao before 0.36 could deadlock the UI thread on reentrant Windows input
// callbacks (RDP or display-session transitions). The fix, tauri-apps/tao#1215
// (commit c704261c519c58cfdd0bc2d58ba24e06a0b71c92), first shipped in 0.36.0;
// until tauri moved to a Tao that has it, Cargo.toml pinned that commit.
const minimum = [0, 36, 0];
const cargoLock = read("src-tauri/Cargo.lock");

const taoEntries = [...cargoLock.matchAll(/\[\[package\]\]\nname = "tao"\nversion = "([^"]+)"\n(?:.+\n)*/g)];
const taoVersions = taoEntries.map((match) => match[1]);
const older = (version) => {
  const parts = version.split(/[.+-]/).slice(0, 3).map(Number);
  for (let index = 0; index < minimum.length; index++) {
    if (parts[index] !== minimum[index]) return parts[index] < minimum[index];
  }
  return false;
};

if (taoVersions.length === 0) {
  console.error("Cargo.lock resolves no tao package; the native input check cannot run");
  process.exit(1);
}
const stale = taoVersions.filter(older);
if (stale.length > 0) {
  console.error(
    `Tao ${stale.join(", ")} lacks the Windows input deadlock fix (tauri-apps/tao#1215); use ${minimum.join(".")} or newer`,
  );
  process.exit(1);
}

console.log(`Tao ${taoVersions.join(", ")} contains the Windows input deadlock fix (tauri-apps/tao#1215)`);

// tao shares its Windows event loop runner through an Rc, which tauri clones on
// every thread: a lost count freed the runner under the running event loop. The
// vendored copy holds it in an Arc (src-tauri/vendor/tao/PATCH.md).
const cargoToml = read("src-tauri/Cargo.toml");
const runner = read("src-tauri/vendor/tao/src/platform_impl/windows/event_loop/runner.rs");
if (!cargoToml.includes('tao = { path = "vendor/tao" }') || !runner.includes("type EventLoopRunnerShared<T> = Arc<EventLoopRunner<T>>;")) {
  console.error("Tao's Windows event loop runner must stay in an Arc; see src-tauri/vendor/tao/PATCH.md");
  process.exit(1);
}

// The patch entry applies only while the vendored copy's version is the one the
// lock file asks for. A lock file written for another tao makes cargo build the
// registry's release, the one with the Rc, and list the copy as an unused patch
// without failing anything.
const vendored = read("src-tauri/vendor/tao/Cargo.toml").match(/^\[package\]\n(?:.+\n)*?version = "([^"]+)"/m)?.[1];
const problems = [
  ...taoVersions.filter((version) => version !== vendored).map((version) => `it locks tao ${version}`),
  ...(taoEntries.some((match) => /^source = /m.test(match[0])) ? ["it takes tao from a registry"] : []),
  ...(/\[\[patch\.unused\]\]\nname = "tao"\n/.test(cargoLock) ? ["it lists the copy as an unused patch"] : []),
];
if (problems.length > 0) {
  console.error(
    `Cargo.lock does not build the vendored tao ${vendored ?? "(version not found)"}: ${problems.join(", ")}; see src-tauri/vendor/tao/PATCH.md`,
  );
  process.exit(1);
}
console.log(`Tao's Windows event loop runner is shared through an Arc (vendored tao ${vendored})`);
