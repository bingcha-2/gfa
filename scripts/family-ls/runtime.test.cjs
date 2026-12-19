const { test } = require("node:test");
const assert = require("node:assert/strict");
const { trajectory } = require("./runtime.cjs");
const read = (step) => trajectory({ trajectory: { steps: [step] } });
test("only actual planner text succeeds", () => {
  assert.equal(read({ userInput: { text: "OK" } }), undefined);
  assert.equal(read({ plannerResponse: { response: "OK" } }), "OK");
  assert.equal(
    read({
      step: { case: "plannerResponse", value: { response: { text: "OK" } } },
    }),
    "OK",
  );
});
test("ambiguous 403 is not a suspension", () => {
  assert.equal(read({ errorMessage: { error: { code: 403 } } }), "ERROR");
  assert.equal(
    read({ errorMessage: { error: { code: 403, reason: "TOS_VIOLATION" } } }),
    "DISABLED",
  );
  assert.equal(
    read({ errorMessage: { error: { reason: "VALIDATION_REQUIRED" } } }),
    "VERIFY",
  );
  assert.equal(read({ errorMessage: { error: { code: 429 } } }), "QUOTA");
});

for (const status of [200, 407]) {
  test("HTTP CONNECT with encoded credentials, response " + status, async (t) => {
    const server = require("node:http").createServer();
    t.after(() => server.close());
    server.on("connect", (req, socket) => {
      assert.equal(req.url, "example.invalid:443");
      assert.equal(req.headers["proxy-authorization"], "Basic " + Buffer.from("test:a=b").toString("base64"));
      socket.end("HTTP/1.1 " + status + " test\r\n\r\n");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = new URL("http://test:a%3Db@127.0.0.1:" + server.address().port);
    const connection = require("./runtime.cjs").connectHttpProxy(url, "example.invalid:443");
    if (status === 200) (await connection).socket.destroy();
    else await assert.rejects(connection, /refused/);
  });
}
