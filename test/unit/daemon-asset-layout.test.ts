import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function read(filePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), filePath), "utf8");
}

test("daemon packaging scripts keep runtime and model asset layout in sync", () => {
  const buildDaemon = read("scripts/build-daemon.sh");
  const postinstall = read("scripts/postinstall.js");
  const setup = read("scripts/setup.ts");

  for (const source of [buildDaemon, postinstall, setup]) {
    assert.match(source, /onnxruntime/);
    assert.match(source, /nomic-embed-text-v1\.5/);
    assert.match(source, /t5-small/);
  }
});

test("daemon downloads and chart metadata use the same prerelease independently of the plugin", () => {
  const pkg = JSON.parse(read("package.json"));
  const version = pkg.libravdbdVersion;
  assert.equal(version, "1.9.37-beta.6");
  assert.match(read("scripts/postinstall.js"), /installDaemon\(pkg\.libravdbdVersion\)/);
  assert.ok(read("scripts/auto-install.sh").includes(`tag="v${version}"`));
  assert.ok(read("deploy/Dockerfile").includes(`ARG LIBRAVDBD_VERSION=${version}`));
  assert.ok(read("deploy/helm/libravdbd/Chart.yaml").includes(`appVersion: "${version}"`));
});
