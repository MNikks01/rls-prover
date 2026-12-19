import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseExpectations } from "../../src/modules/expectations/file.js";
import { type Table } from "../../src/modules/introspect/model.js";
import { proposeWithClaude } from "../../src/modules/suggest/claude.js";

const file = parseExpectations(
  `version: 1
personas: { alice: { role: authenticated, claims: { sub: secret-user-id } } }
tables: { public.notes: { rows: { hers: { values: { id: 1, owner: "\${alice.sub}" }, select: [alice] } } } }`,
  "rls.yml",
);
const columns = [{ name: "id", type: "integer", notNull: true, hasDefault: false, assignable: true }];
const base = { oid: 1, schema: "public", name: "notes", rls: true, forced: false, rowEstimate: 0 };
const notes: Table = { ...base, columns, primaryKey: ["id"], policies: [], access: [] };

let close = () => {};
afterEach(() => close());

/** Plays the Claude API with one fixed answer. */
async function stub(status: number, body: unknown) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c: Buffer) => (text += c.toString()));
    req.on("end", () => {
      seen.push(text);
      res.writeHead(status, { "content-type": "application/json", "retry-after-ms": "1" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  close = () => server.close();
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = () =>
    proposeWithClaude(
      { apiKey: "k", model: "m", timeoutMs: 2_000, baseURL },
      { server: "17", roles: [], views: [], tables: [notes] },
      file,
    );
  return { seen, ask };
}
const message = (text: string, stop_reason = "end_turn") => ({
  id: "m",
  type: "message",
  role: "assistant",
  model: "m",
  content: [{ type: "text", text }],
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

describe("Claude's proposals", () => {
  it("become entries for the file, and no claim value is sent", async () => {
    const common = { table: "public.notes", name: "give it away", why: "w" };
    const update = {
      kind: "update",
      ...common,
      row: "hers",
      values: [{ column: "owner", value: null }],
      allow: [],
      select: [],
      delete: [],
    };
    const { seen, ask } = await stub(200, message(JSON.stringify({ proposals: [update] })));
    expect(await ask()).toEqual([{ kind: "updates", by: "claude", ...common, test: { row: "hers", set: { owner: null }, allow: [] } }]);
    expect(seen[0]).toContain("public.notes");
    expect(seen[0]).not.toContain("secret-user-id");
  });
  it("fail after a bounded number of tries", async () => {
    const { seen, ask } = await stub(529, { type: "error", error: { type: "overloaded_error", message: "busy" } });
    await expect(ask()).rejects.toThrow();
    expect(seen).toHaveLength(2);
  });
  it.each([
    ["refusal", "refused"],
    ["max_tokens", "cut off"],
  ])("fail on %s", async (reason, text) => {
    const { ask } = await stub(200, message('{"proposals":[]}', reason));
    await expect(ask()).rejects.toThrow(text);
  });
});
