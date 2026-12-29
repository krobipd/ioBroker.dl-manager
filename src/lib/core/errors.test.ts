import { AuthError, classify, ProtocolError, UnreachableError } from "./errors";
import { redact } from "./redact";

describe("classify", () => {
  it("tells login and reachability apart — a protocol error is one of the others", () => {
    expect(classify(new AuthError("login rejected"))).toBe("auth");
    expect(classify(new UnreachableError("timeout"))).toBe("unreachable");
    expect(classify(new ProtocolError("unexpected body"))).toBe("other");
  });

  it("reads no network error of its own — HttpClient turns every fetch failure into an UnreachableError first", () => {
    expect(classify(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe("other");
    expect(classify(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe("other");
  });

  it("calls everything else other", () => {
    expect(classify(new Error("boom"))).toBe("other");
    expect(classify("text")).toBe("other");
    expect(classify(undefined)).toBe("other");
  });
});

describe("redact", () => {
  it("hides credentials in URLs and query strings", () => {
    expect(redact("GET http://u:p@h/api?apikey=abc&x=1")).toBe("GET http://***@h/api?apikey=***&x=1");
    expect(redact("token=abc; secret=s2 password=p3 api_key=k4 pass=p5")).toBe(
      "token=***; secret=*** password=*** api_key=*** pass=***",
    );
    expect(redact('{"token":"token:secret1"}')).toBe('{"token":"token:***"}');
  });

  it("hides a login up to the last @ before the path: a mail address as the user, an @ in the password", () => {
    expect(redact("added http://user@example.com:secret@host/x.zip")).toBe("added http://***@host/x.zip");
    expect(redact("ftp://u:p@ss@host:21/x")).toBe("ftp://***@host:21/x");
    expect(redact("http://a@b.c:one@h1/x http://d@e.f:two@h2/y")).toBe("http://***@h1/x http://***@h2/y");
  });

  it("leaves an @ behind the address alone, in the path, the query and the fragment", () => {
    for (const rest of ["/a@b.zip", "?mail=a@b.c", "#a@b"]) {
      expect(redact(`http://host${rest}`)).toBe(`http://host${rest}`);
      expect(redact(`http://u:p@host${rest}`)).toBe(`http://***@host${rest}`);
    }
  });

  it("leaves ordinary text alone", () => {
    expect(redact("fetch failed (connect ECONNREFUSED 10.0.0.2:8080)")).toBe(
      "fetch failed (connect ECONNREFUSED 10.0.0.2:8080)",
    );
  });
});
