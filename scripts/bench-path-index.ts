// Cold-listing benchmark comparing crawlPrunedProjectPaths() against MemFS.listFiles()
// with and without a realistic node_modules tree. Run with: bun scripts/bench-path-index.ts
import { MemFS } from "waffle/fs/memory";
import { crawlPrunedProjectPaths } from "../src/files/path-index";
import { isHeavyPath } from "../src/files/tree";
import { PROJECT_ROOT, projectRelative } from "../src/workspace/paths";

function populate(fs: MemFS, options: { readonly withNodeModules: boolean }) {
  fs.mkdirp(`${PROJECT_ROOT}/src`);
  for (let dir = 0; dir < 20; dir += 1) {
    const base = `${PROJECT_ROOT}/src/mod-${dir}`;
    fs.mkdirp(base);
    for (let file = 0; file < 15; file += 1) {
      fs.writeFile(`${base}/file-${file}.ts`, `export const x = ${file};\n`);
    }
  }
  if (!options.withNodeModules) return;
  for (let pkg = 0; pkg < 150; pkg += 1) {
    const base = `${PROJECT_ROOT}/node_modules/pkg-${pkg}/dist`;
    fs.mkdirp(base);
    for (let file = 0; file < 20; file += 1) {
      fs.writeFile(`${base}/chunk-${file}.js`, "module.exports = {};\n");
    }
  }
}

async function bench(label: string, withNodeModules: boolean): Promise<void> {
  const fs = new MemFS();
  populate(fs, { withNodeModules });
  let lookups = 0;
  const adapter = {
    async lookup(path: string) {
      lookups += 1;
      return fs.lookup(path);
    },
  };

  const t0 = performance.now();
  const fullRaw = fs.listFiles(PROJECT_ROOT);
  const fullFiltered = fullRaw.flatMap((file) => {
    const rel = projectRelative(file);
    return rel && !isHeavyPath(rel) ? [rel] : [];
  });
  const fullMs = performance.now() - t0;

  const t1 = performance.now();
  const pruned = await crawlPrunedProjectPaths(adapter);
  const prunedMs = performance.now() - t1;

  if (JSON.stringify(pruned) !== JSON.stringify(fullFiltered)) {
    throw new Error(`Mismatch in ${label}: pruned=${pruned.length}, full=${fullFiltered.length}`);
  }
  console.log(
    `${label}: files=${pruned.length} (total raw=${fullRaw.length}), listFiles=${fullMs.toFixed(2)}ms, prunedBFS=${prunedMs.toFixed(2)}ms (${lookups} lookups)`,
  );
}

await bench("without node_modules", false);
await bench("with 3,000 node_modules files", true);
