import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadState, saveState } from "../server/state.ts";

const home = async (t: TestContext) => {
  const previous = process.env.PASEO_HOME;
  const root = await mkdtemp(join(tmpdir(), "session-prs-test-"));
  process.env.PASEO_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  return join(root, "plugin-data", "session-prs");
};

test("concurrent saves leave the last state and no temp files", async (t) => {
  const dir = await home(t);

  await Promise.all(Array.from({ length: 20 }, (_, i) => saveState({ agents: { [`a${i}`]: { workspaceId: "w", cursor: null, prs: [] } } })));

  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dir, "state.json"), "utf8")).agents), ["a19"]);
  assert.deepEqual(await readdir(dir), ["state.json"]);
});

test("a missing file loads as empty state", async (t) => {
  await home(t);

  const state = await loadState();

  assert.deepEqual(state, { agents: {} });
});

test("a corrupt file is moved aside instead of being read as empty and overwritten", async (t) => {
  const dir = await home(t);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "state.json"), "{ not json");

  const state = await loadState();

  assert.deepEqual(state, { agents: {} });
  assert.match((await readdir(dir)).join(","), /^state\.json\.corrupt-\d+$/);
});

for (const agents of ["null", "[]"]) {
  test(`a file whose agents is ${agents} is moved aside`, async (t) => {
    const dir = await home(t);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "state.json"), `{"agents": ${agents}}`);

    const state = await loadState();

    assert.deepEqual(state, { agents: {} });
    assert.match((await readdir(dir)).join(","), /^state\.json\.corrupt-\d+$/);
  });
}
