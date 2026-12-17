// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadSettings } from "../src/config.ts";

const SECRET = "s3cret-value-that-must-never-be-printed";
const URL_OK = "https://ingress.example.com/v1/data";

const settingsFor = (env: Record<string, string | undefined>) => loadSettings((name) => env[name]);

function messageOf(env: Record<string, string | undefined>): string {
  const result = settingsFor(env);
  if (result.ok) throw new Error("expected the settings to be rejected");
  return result.reason;
}

describe("loadSettings", () => {
  it("returns the url and secret", () => {
    assert.deepEqual(settingsFor({ INGRESS_DATA_URL: URL_OK, INGRESS_READ_SECRET: SECRET }), {
      ok: true,
      settings: { url: URL_OK, secret: SECRET },
    });
  });

  it("trims surrounding whitespace from both values", () => {
    assert.deepEqual(settingsFor({ INGRESS_DATA_URL: `  ${URL_OK}\n`, INGRESS_READ_SECRET: ` ${SECRET} ` }), {
      ok: true,
      settings: { url: URL_OK, secret: SECRET },
    });
  });

  it("reads through the reader it is given, so the caller decides where values come from", () => {
    const asked: string[] = [];
    loadSettings((name) => {
      asked.push(name);
      return undefined;
    });
    assert.deepEqual(asked, ["INGRESS_DATA_URL", "INGRESS_READ_SECRET"]);
  });

  it("names every missing variable", () => {
    assert.match(messageOf({}), /INGRESS_DATA_URL, INGRESS_READ_SECRET/);
    assert.match(messageOf({ INGRESS_READ_SECRET: SECRET }), /INGRESS_DATA_URL/);
    assert.doesNotMatch(messageOf({ INGRESS_READ_SECRET: SECRET }), /INGRESS_READ_SECRET/);
    assert.match(messageOf({ INGRESS_DATA_URL: URL_OK }), /INGRESS_READ_SECRET/);
  });

  it("treats empty and whitespace-only values as missing", () => {
    assert.match(messageOf({ INGRESS_DATA_URL: "", INGRESS_READ_SECRET: SECRET }), /INGRESS_DATA_URL/);
    assert.match(messageOf({ INGRESS_DATA_URL: "   ", INGRESS_READ_SECRET: SECRET }), /INGRESS_DATA_URL/);
    assert.match(messageOf({ INGRESS_DATA_URL: URL_OK, INGRESS_READ_SECRET: "" }), /INGRESS_READ_SECRET/);
    assert.match(messageOf({ INGRESS_DATA_URL: URL_OK, INGRESS_READ_SECRET: "  \t " }), /INGRESS_READ_SECRET/);
  });

  it("rejects a url that is not valid", () => {
    assert.match(messageOf({ INGRESS_DATA_URL: "not a url", INGRESS_READ_SECRET: SECRET }), /not a valid URL/);
  });

  it("requires https, except http to localhost for local testing", () => {
    for (const url of ["http://ingress.example.com/v1/data", "ftp://ingress.example.com/v1/data", "http://127.0.0.2/v1/data"]) {
      assert.match(messageOf({ INGRESS_DATA_URL: url, INGRESS_READ_SECRET: SECRET }), /https/);
    }
    for (const url of ["http://localhost:8787/v1/data", "http://127.0.0.1:8787/v1/data", "http://[::1]:8787/v1/data"]) {
      assert.deepEqual(settingsFor({ INGRESS_DATA_URL: url, INGRESS_READ_SECRET: SECRET }), { ok: true, settings: { url, secret: SECRET } });
    }
  });

  it("rejects credentials embedded in the url", () => {
    assert.match(
      messageOf({ INGRESS_DATA_URL: "https://user:pass@ingress.example.com/v1/data", INGRESS_READ_SECRET: SECRET }),
      /credentials/,
    );
  });

  it("never puts the secret in an error message", () => {
    const cases = [
      { INGRESS_DATA_URL: "http://ingress.example.com", INGRESS_READ_SECRET: SECRET },
      { INGRESS_DATA_URL: "nope", INGRESS_READ_SECRET: SECRET },
      { INGRESS_DATA_URL: "https://u:p@x.example.com", INGRESS_READ_SECRET: SECRET },
      { INGRESS_DATA_URL: "", INGRESS_READ_SECRET: SECRET },
    ];
    for (const env of cases) assert.ok(!messageOf(env).includes(SECRET));
  });
});
