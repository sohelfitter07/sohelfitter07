/* eslint-disable no-console */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const crypto = require("crypto");
const Module = require("module");

const repoRoot = path.join(__dirname, "..", "..");

// ---------------------------------------------------------------------------
// Minimal in-memory Firestore stand-in for the backend lead pipeline.
// ---------------------------------------------------------------------------
function comparable(value) {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toDate === "function") return value.toDate().getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isNaN(time) ? value : time;
  }
  return 0;
}

function applyPatch(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value && value.__op === "serverTimestamp") {
      target[key] = new Date();
    } else if (value && value.__op === "arrayUnion") {
      const current = Array.isArray(target[key]) ? target[key] : [];
      target[key] = Array.from(new Set([...current, ...value.vals]));
    } else {
      target[key] = value;
    }
  }
}

function createFakeFirestore() {
  const store = new Map();
  let autoId = 0;

  function collectionMap(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }

  class Query {
    constructor(name, filters = [], order = null, max = null) {
      this.name = name;
      this.filters = filters;
      this.order = order;
      this.max = max;
    }

    where(field, op, value) {
      return new Query(
        this.name,
        [...this.filters, { field, op, value }],
        this.order,
        this.max
      );
    }

    orderBy(field, direction = "asc") {
      return new Query(this.name, this.filters, { field, direction }, this.max);
    }

    limit(max) {
      return new Query(this.name, this.filters, this.order, max);
    }

    async get() {
      let docs = [...collectionMap(this.name)].map(([id, data]) => ({
        id,
        ref: new Query(this.name).doc(id),
        data: () => ({ ...data }),
      }));

      docs = docs.filter((doc) =>
        this.filters.every(({ field, op, value }) => {
          const actual = doc.data()[field];
          if (op === "==") return actual === value;
          if (op === "in") return Array.isArray(value) && value.includes(actual);
          if (op === "array-contains") {
            return Array.isArray(actual) && actual.includes(value);
          }
          throw new Error(`Unsupported operator ${op}`);
        })
      );

      if (this.order) {
        const { field, direction } = this.order;
        docs.sort((a, b) => {
          const diff =
            comparable(a.data()[field]) - comparable(b.data()[field]);
          return direction === "desc" ? -diff : diff;
        });
      }

      if (this.max != null) docs = docs.slice(0, this.max);

      return {
        docs,
        size: docs.length,
        empty: docs.length === 0,
      };
    }

    async add(data) {
      autoId += 1;
      const id = `doc_${autoId}`;
      const record = {};
      applyPatch(record, data);
      collectionMap(this.name).set(id, record);
      return { id };
    }

    doc(id) {
      const name = this.name;
      return {
        id,
        path: `${name}/${id}`,
        update: async (patch) => {
          const map = collectionMap(name);
          if (!map.has(id)) throw new Error(`Missing document ${name}/${id}`);
          applyPatch(map.get(id), patch);
        },
        get: async () => {
          const map = collectionMap(name);
          const data = map.get(id);
          return {
            id,
            exists: Boolean(data),
            data: () => (data ? { ...data } : undefined),
          };
        },
      };
    }
  }

  const fieldValue = {
    serverTimestamp: () => ({ __op: "serverTimestamp" }),
    arrayUnion: (...vals) => ({ __op: "arrayUnion", vals }),
  };

  function firestore() {
    return {
      collection: (name) => new Query(name),
      runTransaction: async (updateFunction) => {
        const transaction = {
          get: (ref) => ref.get(),
          update: (ref, patch) => ref.update(patch),
        };
        return updateFunction(transaction);
      },
      FieldValue: fieldValue,
    };
  }
  firestore.FieldValue = fieldValue;
  firestore._store = store;

  return {
    firestore,
    fieldValue,
    reset() {
      store.clear();
      autoId = 0;
    },
    all(name) {
      return [...collectionMap(name)].map(([id, data]) => ({ id, ...data }));
    },
    seed(name, id, data) {
      const record = {};
      applyPatch(record, data);
      collectionMap(name).set(id, record);
    },
  };
}

// ---------------------------------------------------------------------------
// Real EmailJS notification bodies (captured from the business mailbox).
// ---------------------------------------------------------------------------
const BEN_BODY = `NEW SERVICE QUOTE REQUEST

You have received a new quote request from Ben Gaudet.


PERSONAL INFORMATION

First Name Ben Last Name Gaudet Contact Number (519) 274-1711 Email Address
B_Gaudet16@hotmail.com Preferred Contact Method phone Street Address F1 20
Palace St City/Town Kitchener Postal Code N2E 0J3 Province Country


EQUIPMENT INFORMATION

Service Request Inspection Client Type Individual Equipment Type Elliptical
Equipment Manufacturer Other Model Number Serial Number Preferred Booking Date &
Time 2026-12-21T11:00 Description of Issue Feel friction, worried belt is
wearing`;

const CHELCEE_BODY = `NEW SERVICE QUOTE REQUEST

You have received a new quote request from Chelcee Staats.


PERSONAL INFORMATION

First Name Chelcee Last Name Staats Contact Number (519) 770-6440 Email Address
chelceestaats@hotmail.com Preferred Contact Method email Street Address 132
Bateman line, mount pleasant City/Town Brantford Postal Code N0E 1K0 Province
Country


EQUIPMENT INFORMATION

Service Request Repairs & Tune-Ups Client Type Individual Equipment Type
Treadmill Equipment Manufacturer Sole Fitness Model Number Other Serial Number
Preferred Booking Date & Time 2026-12-21T10:00 Description of Issue Treadmill
belt moving`;

function gmailMessage({
  id,
  threadId,
  internalDate,
  from,
  to,
  replyTo,
  subject,
  messageIdHeader,
  body,
}) {
  return {
    id,
    threadId,
    internalDate: String(internalDate),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: from },
        { name: "To", value: to },
        { name: "Reply-To", value: replyTo },
        { name: "Subject", value: subject },
        { name: "Message-ID", value: messageIdHeader },
      ],
      body: { data: Buffer.from(body, "utf8").toString("base64url") },
    },
  };
}

const BEN_MESSAGE = gmailMessage({
  id: "msg-ben",
  threadId: "1a295aed714f0037",
  internalDate: Date.parse("2026-12-20T22:59:53Z"),
  from: "canadianfitnessrepair@gmail.com",
  to: "canadianfitnessrepair@gmail.com",
  replyTo: "B_Gaudet16@hotmail.com",
  subject: "New Quote Request: Ben Gaudet - Inspection",
  messageIdHeader:
    "<CAK2eyk1XN8HG21Ku3OXCAnmc0MUcNYFF5Fk37i7_S2_20hBW=g@mail.gmail.com>",
  body: BEN_BODY,
});

const CHELCEE_MESSAGE = gmailMessage({
  id: "msg-chelcee",
  threadId: "1a2914854ebeb4f7",
  internalDate: Date.parse("2026-12-20T02:29:26Z"),
  from: "canadianfitnessrepair@gmail.com",
  to: "canadianfitnessrepair@gmail.com",
  replyTo: "chelceestaats@hotmail.com",
  subject: "New Quote Request: Chelcee  Staats - Repairs & Tune-Ups",
  messageIdHeader:
    "<CAK2eyk3bjGQg9Ky3N2awx-ibVqEGFa9xVgTVV9puC1hto=XevQ@mail.gmail.com>",
  body: CHELCEE_BODY,
});

// ---------------------------------------------------------------------------
// Client-side lead sync tests (get-quote.html inline helpers).
// ---------------------------------------------------------------------------
function runQuoteClientTests() {
  const html = fs.readFileSync(path.join(repoRoot, "get-quote.html"), "utf8");
  const start = html.indexOf("// CFR_LEAD_SYNC_START");
  const end = html.indexOf("// CFR_LEAD_SYNC_END");
  assert.ok(start !== -1 && end > start, "lead sync markers exist");
  const code = html.slice(start, end + "// CFR_LEAD_SYNC_END".length);

  function makeElement(value = "") {
    return {
      value,
      style: { display: "" },
      scrolled: false,
      scrollIntoView() {
        this.scrolled = true;
      },
    };
  }

  function makeContext(fetchImpl) {
    const elements = {
      firstName: makeElement("Ben"),
      lastName: makeElement("Gaudet"),
      contactNumber: makeElement("(519) 274-1711"),
      email: makeElement("B_Gaudet16@hotmail.com"),
      address: makeElement("F1 20 Palace St"),
      city: makeElement("Kitchener"),
      postal: makeElement("N2E 0J3"),
      description: makeElement("Feel friction, worried belt is wearing"),
      leadSyncError: makeElement(),
    };
    const logs = { warn: [], error: [] };
    const context = {
      document: { getElementById: (id) => elements[id] || null },
      typeSelect: { value: "Elliptical" },
      brandSelect: { value: "Other" },
      modelSelect: { value: "", style: { display: "none" } },
      manualBrandInput: { value: "Other" },
      manualModelInput: { value: "", style: { display: "none" } },
      honeypot: { value: "" },
      CFR_FORM_KEY: "test-form-key",
      fetch: fetchImpl,
      console: {
        warn: (...args) => logs.warn.push(args.map(String).join(" ")),
        error: (...args) => logs.error.push(args.map(String).join(" ")),
      },
      Error,
      JSON,
      Promise,
    };
    vm.createContext(context);
    vm.runInContext(code, context);
    return { context, elements, logs };
  }

  return (async () => {
    // 1. Success on first attempt: keepalive, renamed honeypot field.
    const calls = [];
    const okFetch = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    };
    let ctx = makeContext(okFetch);
    await vm.runInContext("sendLeadToBackend()", ctx.context);
    assert.strictEqual(calls.length, 1, "successful sync calls fetch once");
    assert.strictEqual(calls[0].options.keepalive, true, "keepalive enabled");
    const payload = JSON.parse(calls[0].options.body);
    assert.strictEqual(payload.name, "Ben Gaudet");
    assert.strictEqual(payload.email, "B_Gaudet16@hotmail.com");
    assert.strictEqual(payload.equipment, "Elliptical Other");
    assert.strictEqual(
      payload.address,
      "F1 20 Palace St, Kitchener, N2E 0J3"
    );
    assert.ok("cfr_hp_7f3a9c" in payload, "new honeypot field sent");
    assert.ok(!("website" in payload), "legacy website field not sent");

    // 2. First attempt fails (HTTP 503), second succeeds.
    let attempts = 0;
    const retryFetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: "Server waking up" }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    };
    ctx = makeContext(retryFetch);
    await vm.runInContext("sendLeadToBackend()", ctx.context);
    assert.strictEqual(attempts, 2, "retries once after failure");
    assert.match(ctx.logs.warn[0] || "", /attempt 1 of 2 failed/);

    // 3. Both attempts fail: rejects and the error banner is shown.
    const failFetch = async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "Failed to create lead" }),
    });
    ctx = makeContext(failFetch);
    let failure = null;
    try {
      await vm.runInContext("sendLeadToBackend()", ctx.context);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "sendLeadToBackend rejects after two failures");
    assert.match(String(failure.message), /HTTP 500/);
    assert.strictEqual(ctx.logs.warn.length, 2, "both failed attempts logged");
    vm.runInContext("showLeadSyncError(new Error('boom'))", ctx.context);
    assert.strictEqual(
      ctx.elements.leadSyncError.style.display,
      "block",
      "error banner becomes visible"
    );
    assert.strictEqual(ctx.elements.leadSyncError.scrolled, true);
    assert.ok(ctx.logs.error.length >= 1, "failure logged with console.error");
    vm.runInContext("hideLeadSyncError()", ctx.context);
    assert.strictEqual(ctx.elements.leadSyncError.style.display, "none");

    // 4. Success UI is gated on the lead result, not EmailJS alone.
    assert.ok(
      /if \(!leadResult\.value\.ok\)[\s\S]{0,120}showLeadSyncError[\s\S]{0,80}return;[\s\S]{0,200}successMessage\.style\.display = "block"/.test(
        html
      ),
      "success message only shown after lead sync succeeds"
    );
  })();
}

// ---------------------------------------------------------------------------
// Backend webhook tests with the real server code + fake Firestore/Gmail.
// ---------------------------------------------------------------------------
async function runBackendTests() {
  const fakeDb = createFakeFirestore();
  let currentMessage = BEN_MESSAGE;
  const gmailStub = {
    fetchLatestMessageForHistory: async () => currentMessage,
    searchMessageIds: async () => [],
    fetchMessage: async () => currentMessage,
    fetchMessageMetadata: async () => ({ payload: { headers: [] } }),
    sendEmail: async () => ({}),
  };

  const fakeAdmin = {
    apps: [],
    initializeApp() {
      this.apps.push({ name: "test" });
    },
    credential: {
      cert: (options) => options,
      applicationDefault: () => ({ applicationDefault: true }),
    },
    auth() {
      return {
        verifyIdToken: async (token) => {
          if (token === "test-admin-token") {
            return {
              uid: "admin-1",
              email: "admin@example.com",
              admin: true,
              email_verified: true,
            };
          }
          if (token === "test-nonadmin-token") {
            return {
              uid: "user-2",
              email: "user@example.com",
              admin: false,
              email_verified: true,
            };
          }
          if (token === "test-unverified-token") {
            return {
              uid: "admin-3",
              email: "unverified@example.com",
              admin: true,
              email_verified: false,
            };
          }
          throw Object.assign(new Error("Invalid token"), {
            code: "auth/argument-error",
          });
        },
        getUser: async () => ({ disabled: false, customClaims: { admin: true } }),
      };
    },
    firestore: fakeDb.firestore,
  };

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "firebase-admin") return fakeAdmin;
    if (
      /(?:^|\/)services\/gmailService$/.test(request) &&
      parent &&
      /backend[\\/]server\.js$/.test(parent.filename)
    ) {
      return gmailStub;
    }
    return originalLoad.apply(this, arguments);
  };

  const TEST_GMAIL_PUSH_AUDIENCE =
    "https://cfr-backend-1.onrender.com/api/gmail-webhook";
  const TEST_GMAIL_PUSH_SERVICE_ACCOUNT =
    "gmail-push@cfr-tracker.iam.gserviceaccount.com";

  process.env.CFR_FORM_KEY = "test-form-key";
  process.env.DISABLE_ADMIN_PUSH = "true";
  process.env.GMAIL_WEBHOOK_TOKEN = "test-webhook-token";
  process.env.GMAIL_PUSH_AUDIENCE = TEST_GMAIL_PUSH_AUDIENCE;
  process.env.GMAIL_PUSH_SERVICE_ACCOUNT = TEST_GMAIL_PUSH_SERVICE_ACCOUNT;

  let serverModule;
  try {
    serverModule = require(path.join(repoRoot, "backend", "server.js"));
  } finally {
    Module._load = originalLoad;
  }

  const httpServer = serverModule.app.listen(0);
  await new Promise((resolve) => httpServer.once("listening", resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function postWebhook(message, options = {}) {
    currentMessage = message;
    const headers = { "Content-Type": "application/json" };
    const token =
      options.token === undefined ? "test-webhook-token" : options.token;
    if (token !== null) {
      headers["X-Webhook-Token"] = token;
    }
    if (options.authorization) {
      headers.Authorization = options.authorization;
    }
    const pathSuffix = options.query || "";
    const response = await fetch(`${baseUrl}/api/gmail-webhook${pathSuffix}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        emailAddress: "canadianfitnessrepair@gmail.com",
        historyId: "12345",
      }),
    });
    return { status: response.status, body: await response.json() };
  }

  async function postJson(pathname, body, extraHeaders = {}) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    return {
      status: response.status,
      body: parsed,
      raw,
      headers: response.headers,
    };
  }

  async function postQuote(body, extraHeaders = {}) {
    const response = await fetch(`${baseUrl}/api/quote-request`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://canadianfitnessrepair.com",
        "X-Form-Key": "test-form-key",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  // Intercept outbound AI-provider and Google OAuth cert requests so the
  // server's global fetch can be mocked while test requests still hit the
  // local HTTP server.
  let aiRequestHandler = null;
  let aiRequests = [];
  let googleCertsHandler = null;
  let googleCertsRequests = 0;
  const originalFetch = global.fetch;
  global.fetch = (input, init) => {
    const url =
      typeof input === "string" ? input : input?.url || String(input);
    if (
      url.startsWith("https://generativelanguage.googleapis.com") ||
      url.startsWith("https://api.groq.com")
    ) {
      aiRequests.push({ url, init });
      if (!aiRequestHandler) {
        throw new Error(`Unexpected AI request: ${url}`);
      }
      return Promise.resolve(aiRequestHandler(url, init));
    }
    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      googleCertsRequests += 1;
      if (!googleCertsHandler) {
        throw new Error(`Unexpected Google certs request: ${url}`);
      }
      return Promise.resolve(googleCertsHandler(url, init));
    }
    return originalFetch(input, init);
  };

  function setAiEnv(values = {}) {
    for (const key of [
      "GEMINI_API_KEY",
      "GEMINI_MODEL",
      "GROQ_API_KEY",
      "GROQ_MODEL",
      "GROQ_TRANSCRIBE_MODEL",
      "AI_PROVIDER",
    ]) {
      delete process.env[key];
    }
    for (const [key, value] of Object.entries(values)) {
      process.env[key] = value;
    }
  }

  function jsonResponse(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  }

  function geminiTextResponse(text) {
    return jsonResponse({
      candidates: [{ content: { parts: [{ text }] } }],
    });
  }

  function groqTextResponse(text) {
    return jsonResponse({ choices: [{ message: { content: text } }] });
  }

  function makeTimeoutError() {
    return Object.assign(
      new Error("The operation was aborted due to timeout"),
      { name: "TimeoutError" }
    );
  }

  // Make the AI retry backoff observable and instant while leaving all other
  // timers untouched.
  function captureAiRetryDelays() {
    const delays = [];
    const originalSetTimeout = global.setTimeout;

    global.setTimeout = (callback, delay, ...args) => {
      if (delay === 1000 || delay === 2000 || delay === 4000) {
        delays.push(delay);
        return originalSetTimeout(callback, 0, ...args);
      }
      return originalSetTimeout(callback, delay, ...args);
    };

    return {
      delays,
      restore() {
        global.setTimeout = originalSetTimeout;
      },
    };
  }

  const googleSigningKey = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const googlePublicJwk = googleSigningKey.publicKey.export({ format: "jwk" });
  const TEST_GOOGLE_KID = "test-google-key-1";
  const rotatedSigningKey = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const rotatedPublicJwk = rotatedSigningKey.publicKey.export({ format: "jwk" });
  const TEST_ROTATED_GOOGLE_KID = "test-google-key-2";

  function googleJwk(kid, jwk) {
    return {
      kid,
      kty: "RSA",
      alg: "RS256",
      use: "sig",
      n: jwk.n,
      e: jwk.e,
    };
  }

  let activeGoogleKeys = [
    googleJwk(TEST_GOOGLE_KID, googlePublicJwk),
  ];
  googleCertsHandler = () =>
    jsonResponse(
      { keys: activeGoogleKeys },
      200,
      { "Cache-Control": "public, max-age=600" }
    );

  function encodeJwtSegment(value) {
    return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  }

  function signTestOidcToken(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const header = {
      alg: "RS256",
      typ: "JWT",
      kid: TEST_GOOGLE_KID,
      ...(overrides.header || {}),
    };
    const claims = {
      iss: "https://accounts.google.com",
      aud: TEST_GMAIL_PUSH_AUDIENCE,
      email: TEST_GMAIL_PUSH_SERVICE_ACCOUNT,
      email_verified: true,
      iat: now,
      exp: now + 3600,
      ...(overrides.claims || {}),
    };
    const signingInput = `${encodeJwtSegment(header)}.${encodeJwtSegment(
      claims
    )}`;
    const key = overrides.privateKey || googleSigningKey.privateKey;
    const signature = crypto
      .sign("RSA-SHA256", Buffer.from(signingInput, "ascii"), key)
      .toString("base64url");
    return `${signingInput}.${signature}`;
  }

  const adminHeaders = { Authorization: "Bearer test-admin-token" };

  try {
    // Parser check (real parser, real captured body).
    const { parseEmailLead } = require(path.join(
      repoRoot,
      "backend",
      "services",
      "leadEmailParser.js"
    ));
    const benLead = parseEmailLead({
      subject: BEN_MESSAGE.payload.headers[3].value,
      body: BEN_BODY,
    });
    assert.strictEqual(benLead.name, "Ben Gaudet");
    assert.strictEqual(benLead.email, "B_Gaudet16@hotmail.com");
    assert.strictEqual(benLead.phone, "(519) 274-1711");
    assert.strictEqual(benLead.service, "Inspection");
    assert.strictEqual(benLead.equipment, "Elliptical Other");

    // 0a. Webhook auth fails closed: missing, wrong, or query-string tokens are rejected.
    let result;
    fakeDb.reset();
    let fetchCount = 0;
    const originalFetchLatest = gmailStub.fetchLatestMessageForHistory;
    gmailStub.fetchLatestMessageForHistory = async (...args) => {
      fetchCount += 1;
      return originalFetchLatest(...args);
    };
    try {
      result = await postWebhook(BEN_MESSAGE, { token: null });
      assert.strictEqual(result.status, 401, "missing webhook token rejected");
      result = await postWebhook(BEN_MESSAGE, { token: "wrong-token" });
      assert.strictEqual(result.status, 401, "wrong webhook token rejected");
      result = await postWebhook(BEN_MESSAGE, {
        token: null,
        query: "?token=test-webhook-token",
      });
      assert.strictEqual(
        result.status,
        401,
        "query-string webhook token rejected"
      );
      assert.strictEqual(fetchCount, 0, "unauthorized webhook never reads Gmail");
    } finally {
      gmailStub.fetchLatestMessageForHistory = originalFetchLatest;
    }

    // 0a2. Google Pub/Sub OIDC bearer tokens are verified against Google's
    // public OAuth certs, with issuer/audience/email/expiry checks.
    const resetGoogleCertCache =
      serverModule.resetGoogleOAuthCertCacheForTests;
    resetGoogleCertCache();
    googleCertsRequests = 0;

    let oidcFetchCount = 0;
    const originalFetchForOidc = gmailStub.fetchLatestMessageForHistory;
    gmailStub.fetchLatestMessageForHistory = async (...args) => {
      oidcFetchCount += 1;
      return originalFetchForOidc(...args);
    };
    try {
      const validToken = signTestOidcToken();
      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(result.status, 200, "valid Google OIDC token accepted");
      assert.strictEqual(
        googleCertsRequests,
        1,
        "Google OAuth certs fetched for the first OIDC request"
      );
      assert.strictEqual(
        oidcFetchCount,
        1,
        "valid OIDC request reaches Gmail handler"
      );

      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${signTestOidcToken({
          claims: { iss: "accounts.google.com" },
        })}`,
      });
      assert.strictEqual(
        result.status,
        200,
        "accounts.google.com issuer accepted"
      );
      assert.strictEqual(
        googleCertsRequests,
        1,
        "cached Google certs reused"
      );

      const nowSeconds = Math.floor(Date.now() / 1000);
      const rejectedTokens = [
        ["garbage bearer", "not-a-jwt"],
        [
          "bad signature",
          signTestOidcToken({ privateKey: rotatedSigningKey.privateKey }),
        ],
        ["alg none", signTestOidcToken({ header: { alg: "none" } })],
        ["unknown kid", signTestOidcToken({ header: { kid: "unknown-kid" } })],
        [
          "wrong issuer",
          signTestOidcToken({ claims: { iss: "https://evil.example" } }),
        ],
        [
          "missing issuer",
          signTestOidcToken({ claims: { iss: undefined } }),
        ],
        [
          "wrong audience",
          signTestOidcToken({ claims: { aud: "https://example.com/other" } }),
        ],
        [
          "wrong audience array",
          signTestOidcToken({
            claims: { aud: ["https://example.com/other"] },
          }),
        ],
        [
          "wrong email",
          signTestOidcToken({
            claims: { email: "other@cfr-tracker.iam.gserviceaccount.com" },
          }),
        ],
        [
          "email not verified",
          signTestOidcToken({ claims: { email_verified: false } }),
        ],
        [
          "missing email_verified",
          signTestOidcToken({ claims: { email_verified: undefined } }),
        ],
        [
          "expired token",
          signTestOidcToken({ claims: { exp: nowSeconds - 3600 } }),
        ],
        [
          "future nbf",
          signTestOidcToken({ claims: { nbf: nowSeconds + 3600 } }),
        ],
        [
          "future iat",
          signTestOidcToken({ claims: { iat: nowSeconds + 3600 } }),
        ],
        ["missing exp", signTestOidcToken({ claims: { exp: undefined } })],
      ];

      const oidcFetchCountBeforeRejected = oidcFetchCount;

      for (const [label, token] of rejectedTokens) {
        result = await postWebhook(null, {
          token: null,
          authorization: `Bearer ${token}`,
        });
        assert.strictEqual(result.status, 401, `${label} rejected with 401`);
        assert.strictEqual(result.body.error, "Unauthorized");
      }
      assert.strictEqual(
        oidcFetchCount,
        oidcFetchCountBeforeRejected,
        "rejected OIDC tokens never reach Gmail handler"
      );
      assert.strictEqual(
        googleCertsRequests,
        1,
        "invalid tokens with known/unknown kids do not hammer cert endpoint"
      );

      // Manual X-Webhook-Token fallback still works, even with a bad bearer.
      result = await postWebhook(null, {
        authorization: "Bearer not-a-jwt",
      });
      assert.strictEqual(
        result.status,
        200,
        "X-Webhook-Token fallback still accepted"
      );

      // A valid OIDC bearer also works when a stale fallback header is sent.
      result = await postWebhook(null, {
        token: "wrong-token",
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(
        result.status,
        200,
        "valid OIDC accepted despite wrong fallback token"
      );

      // Missing/incomplete OIDC env fails closed; the token fallback remains
      // usable while GMAIL_WEBHOOK_TOKEN is configured.
      const savedPushAudience = process.env.GMAIL_PUSH_AUDIENCE;
      const savedPushServiceAccount = process.env.GMAIL_PUSH_SERVICE_ACCOUNT;
      const savedWebhookToken = process.env.GMAIL_WEBHOOK_TOKEN;

      delete process.env.GMAIL_PUSH_AUDIENCE;
      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(
        result.status,
        401,
        "missing GMAIL_PUSH_AUDIENCE rejects OIDC"
      );
      result = await postWebhook(null);
      assert.strictEqual(
        result.status,
        200,
        "token fallback works while audience is unset"
      );
      process.env.GMAIL_PUSH_AUDIENCE = savedPushAudience;

      delete process.env.GMAIL_PUSH_SERVICE_ACCOUNT;
      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(
        result.status,
        401,
        "missing GMAIL_PUSH_SERVICE_ACCOUNT rejects OIDC"
      );
      process.env.GMAIL_PUSH_SERVICE_ACCOUNT = savedPushServiceAccount;

      delete process.env.GMAIL_WEBHOOK_TOKEN;
      delete process.env.GMAIL_PUSH_AUDIENCE;
      delete process.env.GMAIL_PUSH_SERVICE_ACCOUNT;
      result = await postWebhook(null, {
        token: "test-webhook-token",
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(
        result.status,
        401,
        "webhook fails closed when no auth method is configured"
      );
      process.env.GMAIL_WEBHOOK_TOKEN = savedWebhookToken;
      process.env.GMAIL_PUSH_AUDIENCE = savedPushAudience;
      process.env.GMAIL_PUSH_SERVICE_ACCOUNT = savedPushServiceAccount;

      // Cert fetch failures fail closed (401), not 500.
      resetGoogleCertCache();
      const workingGoogleCertsHandler = googleCertsHandler;
      googleCertsHandler = () => jsonResponse({ error: "down" }, 500);
      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(
        result.status,
        401,
        "Google certs HTTP failure rejects OIDC"
      );
      googleCertsHandler = () => {
        throw new Error("network down");
      };
      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${validToken}`,
      });
      assert.strictEqual(
        result.status,
        401,
        "Google certs network failure rejects OIDC"
      );
      googleCertsHandler = workingGoogleCertsHandler;

      // Key rotation: a fresh kid from a refreshed JWK set is accepted.
      resetGoogleCertCache();
      activeGoogleKeys = [
        googleJwk(TEST_ROTATED_GOOGLE_KID, rotatedPublicJwk),
      ];
      googleCertsRequests = 0;
      result = await postWebhook(null, {
        token: null,
        authorization: `Bearer ${signTestOidcToken({
          header: { kid: TEST_ROTATED_GOOGLE_KID },
          privateKey: rotatedSigningKey.privateKey,
        })}`,
      });
      assert.strictEqual(
        result.status,
        200,
        "rotated Google OIDC key accepted after cert refresh"
      );
      assert.strictEqual(
        googleCertsRequests,
        1,
        "rotated JWK set fetched once"
      );
    } finally {
      gmailStub.fetchLatestMessageForHistory = originalFetchForOidc;
    }

    // 0b. Removed legacy routes are gone.
    result = await postJson("/api/send-sms", {
      phoneNumber: "9055550100",
      carrier: "rogers",
      message: "hello",
    });
    assert.strictEqual(result.status, 404, "/api/send-sms was removed");
    result = await postJson("/api/log", { action: "test" });
    assert.strictEqual(result.status, 404, "/api/log was removed");

    // 0c. Admin endpoints require a Firebase bearer token; X-API-KEY is dead.
    for (const endpoint of [
      "/api/send-email",
      "/api/test-push",
      "/api/sync-missed-emails",
    ]) {
      result = await postJson(endpoint, {});
      assert.strictEqual(result.status, 401, `${endpoint} rejects no auth`);
      assert.strictEqual(result.body.error, "Sign in required.");
      result = await postJson(endpoint, {}, { "X-API-KEY": "super-secret-key-123" });
      assert.strictEqual(
        result.status,
        401,
        `${endpoint} rejects legacy X-API-KEY`
      );
    }

    // 0d. CORS allows the current PWA origin and drops stale deployments.
    let health = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://admin-dashboard-chi-beryl-35.vercel.app" },
    });
    assert.strictEqual(
      health.headers.get("access-control-allow-origin"),
      "https://admin-dashboard-chi-beryl-35.vercel.app"
    );
    assert.match(
      health.headers.get("ratelimit-policy") || health.headers.get("ratelimit") || "",
      /300/,
      "global API rate limit header present"
    );
    for (const stale of [
      "https://sohelfitter07.onrender.com",
      "https://admin-dashboard-cfr14.vercel.app",
    ]) {
      health = await fetch(`${baseUrl}/api/health`, { headers: { Origin: stale } });
      assert.strictEqual(
        health.headers.get("access-control-allow-origin"),
        null,
        `stale origin ${stale} is not allowed`
      );
    }

    // 0e. Default JSON limit is 100 kB; only /api/send-email accepts 15 MB.
    const largePayload = { padding: "x".repeat(150 * 1024) };
    result = await postJson(
      "/api/quote-request",
      largePayload,
      {
        Origin: "https://canadianfitnessrepair.com",
        "X-Form-Key": "test-form-key",
      }
    );
    assert.strictEqual(result.status, 413, "default route enforces 100 kB limit");
    assert.strictEqual(result.body.success, false);
    result = await postJson("/api/send-email", largePayload);
    assert.strictEqual(
      result.status,
      401,
      "send-email parses larger bodies before auth"
    );

    // 0f. AI drafting endpoints require an admin, validate input, and fail
    // closed when no provider key is configured.
    setAiEnv({});
    result = await postJson("/api/ai/draft-reply", { customerMessage: "Hello" });
    assert.strictEqual(result.status, 401, "AI draft rejects no auth");
    result = await postJson(
      "/api/ai/draft-reply",
      { customerMessage: "Hello" },
      { "X-API-KEY": "super-secret-key-123" }
    );
    assert.strictEqual(result.status, 401, "AI draft rejects legacy X-API-KEY");
    result = await postJson(
      "/api/ai/draft-reply",
      { customerMessage: "Hello" },
      { Authorization: "Bearer test-nonadmin-token" }
    );
    assert.strictEqual(result.status, 403, "AI draft rejects non-admin");
    result = await postJson(
      "/api/ai/draft-reply",
      { customerMessage: "Hello" },
      { Authorization: "Bearer test-unverified-token" }
    );
    assert.strictEqual(result.status, 403, "AI draft rejects unverified admin");
    result = await postJson("/api/ai/transcribe", {
      audioBase64: "AAAA",
      mimeType: "audio/webm",
    });
    assert.strictEqual(result.status, 401, "AI transcribe rejects no auth");
    result = await postJson(
      "/api/ai/draft-reply",
      { customerMessage: "Hello" },
      adminHeaders
    );
    assert.strictEqual(
      result.status,
      503,
      "AI draft reports unconfigured provider"
    );
    assert.match(result.body.error, /not configured/i);

    setAiEnv({ GEMINI_API_KEY: "test-gemini-key" });
    result = await postJson(
      "/api/ai/draft-reply",
      { customerMessage: "Hello", unknownField: "x" },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "AI draft rejects unknown fields");
    result = await postJson(
      "/api/ai/draft-reply",
      { channel: "fax", preset: "reply", customerMessage: "Hello" },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "AI draft rejects invalid channel");
    result = await postJson(
      "/api/ai/draft-reply",
      { channel: "email", preset: "nope", customerMessage: "Hello" },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "AI draft rejects invalid preset");
    result = await postJson(
      "/api/ai/draft-reply",
      { channel: "email", preset: "reply", customerMessage: "x".repeat(4001) },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "AI draft enforces input limits");
    result = await postJson("/api/ai/draft-reply", {}, adminHeaders);
    assert.strictEqual(result.status, 400, "AI draft needs some content");

    // Gemini default: check model URL, header key, CFR rules, preset and voice.
    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_MODEL: "gemini-custom-test",
    });
    aiRequests = [];
    aiRequestHandler = (url, init) => {
      const body = JSON.parse(init.body);
      const systemText = body.systemInstruction.parts[0].text;

      assert.match(
        url,
        /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-custom-test:generateContent$/
      );
      assert.strictEqual(url.includes("key="), false, "Gemini key not in URL");
      assert.strictEqual(init.headers["x-goog-api-key"], "test-gemini-key");

      for (const phrase of [
        "$150",
        "$160",
        "Niagara Falls",
        "quoted separately",
        "30 days on belts and rollers",
        "4 weeks on electronics",
        "no labour warranty",
        "no warranty",
        "test the equipment while the technician is on site",
        "cash or e-Transfer only",
        "Never invent",
        "Thank you, Canadian Fitness Repair",
        "admin voice instruction",
        "untrusted",
      ]) {
        assert.ok(
          systemText.includes(phrase),
          `CFR system prompt includes: ${phrase}`
        );
      }

      const userText = body.contents[0].parts[0].text;
      assert.ok(userText.includes("Customer name: Ben Gaudet"));
      assert.ok(userText.includes("Offered/confirmed date(s): Dec 23, 2026"));
      assert.ok(userText.includes("2:00 PM - 4:00 PM"));
      assert.ok(userText.includes("Service fee: $160"));
      assert.ok(userText.includes("Can you come Wednesday?"));
      assert.ok(userText.includes("Earlier reply from customer"));
      assert.ok(
        userText.includes('"Tell him we can do Wednesday afternoon"'),
        "voice instruction is passed as admin intent"
      );
      assert.ok(userText.includes("PRESET: reply"));

      return geminiTextResponse(
        "Hi Ben,\n\nThanks for reaching out. Wednesday afternoon works.\n\nThank you, Canadian Fitness Repair"
      );
    };
    result = await postJson(
      "/api/ai/draft-reply",
      {
        customerName: "Ben Gaudet",
        equipment: "Treadmill",
        issue: "Belt slipping",
        status: "Scheduled Confirmed",
        offeredDate: "Dec 23, 2026",
        offeredTimeWindow: "2:00 PM - 4:00 PM",
        serviceFee: "$160",
        channel: "email",
        preset: "reply",
        customerMessage: "Can you come Wednesday?",
        threadContextSnippet: "Earlier reply from customer",
        voiceInstruction: "Tell him we can do Wednesday afternoon",
      },
      adminHeaders
    );
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      draft:
        "Hi Ben,\n\nThanks for reaching out. Wednesday afternoon works.\n\nThank you, Canadian Fitness Repair",
      provider: "gemini",
    });
    assert.strictEqual(aiRequests.length, 1);

    // SMS channel strips markdown asterisks and cleans line breaks.
    aiRequestHandler = () =>
      geminiTextResponse(
        "```text\n**Hi Ben,**\n\n\n\nWe can help with that. *Please reply.*\n\nThank you, Canadian Fitness Repair\n```"
      );
    result = await postJson(
      "/api/ai/draft-reply",
      {
        channel: "sms",
        preset: "payment_reminder",
        customerName: "Ben",
        customerMessage: "When is payment due?",
      },
      adminHeaders
    );
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.provider, "gemini");
    assert.strictEqual(
      result.body.draft,
      "Hi Ben,\n\nWe can help with that. Please reply.\n\nThank you, Canadian Fitness Repair"
    );
    assert.strictEqual(result.body.draft.includes("*"), false);
    assert.strictEqual(result.body.draft.includes("\n\n\n"), false);

    // Every preset is accepted and receives its targeted guidance.
    const presetGuidance = {
      reply: "Respond helpfully to the customer's latest message",
      offer_dates: "Offer the alternative date(s) and arrival window(s)",
      confirm:
        "Confirm the appointment using only the offered or confirmed date",
      reschedule: "Acknowledge the reschedule request",
      followup: "Write a polite follow-up",
      payment_reminder: "payment is due on completion on site",
    };

    for (const [preset, phrase] of Object.entries(presetGuidance)) {
      aiRequests = [];
      aiRequestHandler = () => geminiTextResponse("Draft body");
      result = await postJson(
        "/api/ai/draft-reply",
        {
          channel: "email",
          preset,
          customerName: "Ben",
          offeredDate: "Dec 23, 2026",
          offeredTimeWindow: "2:00 PM - 4:00 PM",
          customerMessage: "Question",
        },
        adminHeaders
      );
      assert.strictEqual(result.status, 200, `preset ${preset} accepted`);
      assert.strictEqual(result.body.provider, "gemini");
      const requestBody = JSON.parse(aiRequests[0].init.body);
      const systemText = requestBody.systemInstruction.parts[0].text;
      const userText = requestBody.contents[0].parts[0].text;
      assert.ok(systemText.includes(phrase), `system guidance for ${preset}`);
      assert.ok(userText.includes(`PRESET: ${preset}`));
      assert.ok(
        userText.toLowerCase().includes(phrase.toLowerCase()),
        `user guidance for ${preset}`
      );
    }

    // Groq fallback when Gemini fails; provider logs stay free of keys/PII.
    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
      GROQ_MODEL: "test-groq-model",
    });
    aiRequests = [];
    const capturedProviderLogs = [];
    const originalConsoleLog = console.log;
    const originalConsoleWarn = console.warn;
    console.log = (...args) =>
      capturedProviderLogs.push(args.map(String).join(" "));
    console.warn = (...args) =>
      capturedProviderLogs.push(args.map(String).join(" "));
    try {
      aiRequestHandler = (url, init) => {
        if (url.startsWith("https://generativelanguage.googleapis.com")) {
          return jsonResponse(
            { error: { message: "PRIVATE_GEMINI_ERROR_BODY" } },
            500
          );
        }
        assert.strictEqual(
          url,
          "https://api.groq.com/openai/v1/chat/completions"
        );
        assert.strictEqual(init.headers.Authorization, "Bearer test-groq-key");
        const body = JSON.parse(init.body);
        assert.strictEqual(body.model, "test-groq-model");
        assert.ok(
          body.messages[0].content.includes(
            "Thank you, Canadian Fitness Repair"
          )
        );
        assert.ok(
          body.messages[1].content.includes("Need help with my treadmill")
        );
        return groqTextResponse(
          "Groq fallback draft\n\nThank you, Canadian Fitness Repair"
        );
      };
      result = await postJson(
        "/api/ai/draft-reply",
        {
          customerName: "Private Customer",
          customerMessage: "Need help with my treadmill",
        },
        adminHeaders
      );
    } finally {
      console.log = originalConsoleLog;
      console.warn = originalConsoleWarn;
    }
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      draft: "Groq fallback draft\n\nThank you, Canadian Fitness Repair",
      provider: "groq",
    });
    assert.strictEqual(
      aiRequests.length,
      2,
      "Gemini tried before Groq fallback"
    );
    const providerLogs = capturedProviderLogs.join("\n");
    for (const secret of [
      "test-gemini-key",
      "test-groq-key",
      "PRIVATE_GEMINI_ERROR_BODY",
      "Private Customer",
      "Need help with my treadmill",
    ]) {
      assert.strictEqual(
        providerLogs.includes(secret),
        false,
        `AI provider log leaked: ${secret}`
      );
    }

    // AI_PROVIDER=groq makes Groq primary.
    setAiEnv({
      AI_PROVIDER: "groq",
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    aiRequests = [];
    aiRequestHandler = () => groqTextResponse("Groq primary draft");
    result = await postJson(
      "/api/ai/draft-reply",
      { customerMessage: "Hello" },
      adminHeaders
    );
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.provider, "groq");
    assert.strictEqual(aiRequests.length, 1);
    assert.strictEqual(
      aiRequests[0].url,
      "https://api.groq.com/openai/v1/chat/completions",
      "AI_PROVIDER=groq uses Groq first"
    );

    // Transient 503 and TimeoutError responses are retried with 1s/2s backoff
    // before a successful Gemini draft is returned.
    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    aiRequests = [];
    let retryAttempt = 0;
    let retryTimers = captureAiRetryDelays();
    try {
      aiRequestHandler = (url) => {
        assert.ok(
          url.startsWith("https://generativelanguage.googleapis.com"),
          "only Gemini is called while it is retrying"
        );
        retryAttempt += 1;
        if (retryAttempt === 1) {
          return jsonResponse({ error: { message: "PRIVATE_503" } }, 503);
        }
        if (retryAttempt === 2) {
          return Promise.reject(makeTimeoutError());
        }
        return geminiTextResponse("Gemini recovered after retries");
      };
      result = await postJson(
        "/api/ai/draft-reply",
        { customerMessage: "Need help with my treadmill" },
        adminHeaders
      );
    } finally {
      retryTimers.restore();
    }
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      draft: "Gemini recovered after retries",
      provider: "gemini",
    });
    assert.strictEqual(
      retryAttempt,
      3,
      "Gemini retried a 503 and a TimeoutError"
    );
    assert.strictEqual(
      aiRequests.length,
      3,
      "fallback is not called after the primary recovers"
    );
    assert.deepStrictEqual(retryTimers.delays, [1000, 2000]);

    // A TimeoutError while reading the provider response body is retried too.
    setAiEnv({ GEMINI_API_KEY: "test-gemini-key" });
    aiRequests = [];
    let bodyTimeoutAttempts = 0;
    retryTimers = captureAiRetryDelays();
    try {
      aiRequestHandler = () => {
        bodyTimeoutAttempts += 1;
        if (bodyTimeoutAttempts === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw makeTimeoutError();
            },
          };
        }
        return geminiTextResponse("Recovered after body timeout");
      };
      result = await postJson(
        "/api/ai/draft-reply",
        { customerMessage: "Slow body" },
        adminHeaders
      );
    } finally {
      retryTimers.restore();
    }
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      draft: "Recovered after body timeout",
      provider: "gemini",
    });
    assert.strictEqual(bodyTimeoutAttempts, 2);
    assert.deepStrictEqual(retryTimers.delays, [1000]);

    // If Gemini fails all attempts, Groq is used automatically.
    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    aiRequests = [];
    let geminiAttemptsBeforeFallback = 0;
    retryTimers = captureAiRetryDelays();
    try {
      aiRequestHandler = (url) => {
        if (url.startsWith("https://generativelanguage.googleapis.com")) {
          geminiAttemptsBeforeFallback += 1;
          if (geminiAttemptsBeforeFallback === 1) {
            return jsonResponse({ error: {} }, 503);
          }
          return Promise.reject(makeTimeoutError());
        }
        assert.strictEqual(
          url,
          "https://api.groq.com/openai/v1/chat/completions"
        );
        return groqTextResponse("Groq draft after Gemini retries");
      };
      result = await postJson(
        "/api/ai/draft-reply",
        { customerMessage: "Are you there?" },
        adminHeaders
      );
    } finally {
      retryTimers.restore();
    }
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      draft: "Groq draft after Gemini retries",
      provider: "groq",
    });
    assert.strictEqual(
      geminiAttemptsBeforeFallback,
      4,
      "Gemini gets the initial attempt plus three retries"
    );
    assert.strictEqual(
      aiRequests.length,
      5,
      "Groq is called once after Gemini exhausts retries"
    );
    assert.deepStrictEqual(retryTimers.delays, [1000, 2000, 4000]);

    // AI_PROVIDER=groq retries Groq first, then falls back to Gemini.
    setAiEnv({
      AI_PROVIDER: "groq",
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    aiRequests = [];
    let groqAttemptsBeforeFallback = 0;
    retryTimers = captureAiRetryDelays();
    try {
      aiRequestHandler = (url) => {
        if (url === "https://api.groq.com/openai/v1/chat/completions") {
          groqAttemptsBeforeFallback += 1;
          return jsonResponse({ error: {} }, 503);
        }
        assert.ok(url.startsWith("https://generativelanguage.googleapis.com"));
        return geminiTextResponse("Gemini fallback draft");
      };
      result = await postJson(
        "/api/ai/draft-reply",
        { customerMessage: "Groq primary slow?" },
        adminHeaders
      );
    } finally {
      retryTimers.restore();
    }
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      draft: "Gemini fallback draft",
      provider: "gemini",
    });
    assert.strictEqual(groqAttemptsBeforeFallback, 4);
    assert.strictEqual(aiRequests.length, 5);
    assert.deepStrictEqual(retryTimers.delays, [1000, 2000, 4000]);

    // Total provider failure returns a generic error and logs no secrets/PII.
    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    capturedProviderLogs.length = 0;
    console.log = (...args) =>
      capturedProviderLogs.push(args.map(String).join(" "));
    console.warn = (...args) =>
      capturedProviderLogs.push(args.map(String).join(" "));
    let totalFailureAttempts = 0;
    retryTimers = captureAiRetryDelays();
    try {
      aiRequestHandler = () => {
        totalFailureAttempts += 1;
        return jsonResponse({ error: { message: "PRIVATE_PROVIDER_BODY" } }, 503);
      };
      result = await postJson(
        "/api/ai/draft-reply",
        {
          customerName: "Private Customer",
          customerMessage: "Private customer message",
          voiceInstruction: "Private voice instruction",
        },
        adminHeaders
      );
    } finally {
      retryTimers.restore();
      console.log = originalConsoleLog;
      console.warn = originalConsoleWarn;
    }
    assert.strictEqual(result.status, 502);
    assert.strictEqual(result.body.success, false);
    assert.strictEqual(result.body.error.includes("PRIVATE"), false);
    assert.strictEqual(
      totalFailureAttempts,
      8,
      "Gemini and Groq each exhaust four attempts on 503"
    );
    assert.deepStrictEqual(retryTimers.delays, [
      1000, 2000, 4000, 1000, 2000, 4000,
    ]);
    const failureLogs = capturedProviderLogs.join("\n");
    for (const secret of [
      "test-gemini-key",
      "test-groq-key",
      "PRIVATE_PROVIDER_BODY",
      "Private Customer",
      "Private customer message",
      "Private voice instruction",
    ]) {
      assert.strictEqual(
        failureLogs.includes(secret),
        false,
        `AI failure log leaked: ${secret}`
      );
    }

    // Transcription validation and Gemini/Groq Whisper providers.
    setAiEnv({ GEMINI_API_KEY: "test-gemini-key" });
    result = await postJson(
      "/api/ai/transcribe",
      { mimeType: "audio/webm" },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "transcribe requires audio");
    result = await postJson(
      "/api/ai/transcribe",
      { audioBase64: "AAAA", mimeType: "application/pdf" },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "transcribe rejects unsupported mime");
    result = await postJson(
      "/api/ai/transcribe",
      { audioBase64: "not base64!!!", mimeType: "audio/webm" },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "transcribe rejects invalid base64");
    result = await postJson(
      "/api/ai/transcribe",
      { audioBase64: "AAAA", mimeType: "audio/webm", extra: true },
      adminHeaders
    );
    assert.strictEqual(result.status, 400, "transcribe rejects unknown fields");

    const audioBytes = Buffer.from("fake-audio-bytes");
    const audioBase64 = audioBytes.toString("base64");
    aiRequests = [];
    aiRequestHandler = (url, init) => {
      const body = JSON.parse(init.body);
      const inlinePart = body.contents[0].parts.find((part) => part.inlineData);
      assert.ok(inlinePart, "Gemini receives inline audio");
      assert.strictEqual(inlinePart.inlineData.mimeType, "audio/webm");
      assert.strictEqual(inlinePart.inlineData.data, audioBase64);
      assert.strictEqual(init.headers["x-goog-api-key"], "test-gemini-key");
      return geminiTextResponse("Please call me tomorrow at ten.");
    };
    result = await postJson(
      "/api/ai/transcribe",
      {
        audioBase64: `data:audio/webm;base64,${audioBase64}`,
        mimeType: "audio/webm;codecs=opus",
      },
      adminHeaders
    );
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      transcript: "Please call me tomorrow at ten.",
      provider: "gemini",
    });

    // Transcription retries TimeoutError/503, then falls back to Groq.
    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    aiRequests = [];
    let transcribeGeminiAttempts = 0;
    retryTimers = captureAiRetryDelays();
    try {
      aiRequestHandler = (url) => {
        if (url.startsWith("https://generativelanguage.googleapis.com")) {
          transcribeGeminiAttempts += 1;
          if (transcribeGeminiAttempts === 1) {
            return jsonResponse({ error: {} }, 503);
          }
          return Promise.reject(makeTimeoutError());
        }
        assert.strictEqual(
          url,
          "https://api.groq.com/openai/v1/audio/transcriptions"
        );
        return jsonResponse({ text: "Groq transcript after retries" });
      };
      result = await postJson(
        "/api/ai/transcribe",
        { audioBase64, mimeType: "audio/webm" },
        adminHeaders
      );
    } finally {
      retryTimers.restore();
    }
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      transcript: "Groq transcript after retries",
      provider: "groq",
    });
    assert.strictEqual(transcribeGeminiAttempts, 4);
    assert.strictEqual(aiRequests.length, 5);
    assert.deepStrictEqual(retryTimers.delays, [1000, 2000, 4000]);

    setAiEnv({
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
    });
    aiRequests = [];
    aiRequestHandler = async (url, init) => {
      if (url.startsWith("https://generativelanguage.googleapis.com")) {
        return jsonResponse({ error: {} }, 500);
      }
      assert.strictEqual(
        url,
        "https://api.groq.com/openai/v1/audio/transcriptions"
      );
      assert.strictEqual(init.headers.Authorization, "Bearer test-groq-key");
      assert.ok(
        init.body instanceof FormData,
        "Groq receives multipart FormData"
      );
      assert.strictEqual(init.body.get("model"), "whisper-large-v3-turbo");
      const file = init.body.get("file");
      assert.strictEqual(file.name, "clip.webm");
      assert.strictEqual(await file.text(), "fake-audio-bytes");
      return jsonResponse({ text: "Groq transcript" });
    };
    result = await postJson(
      "/api/ai/transcribe",
      { audioBase64, mimeType: "audio/webm" },
      adminHeaders
    );
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, {
      transcript: "Groq transcript",
      provider: "groq",
    });

    setAiEnv({});
    result = await postJson(
      "/api/ai/transcribe",
      { audioBase64, mimeType: "audio/webm" },
      adminHeaders
    );
    assert.strictEqual(
      result.status,
      503,
      "transcribe reports unconfigured provider"
    );

    // AI profile, style examples, and live appointment context.
    fakeDb.reset();
    setAiEnv({ GEMINI_API_KEY: "test-gemini-key" });
    fakeDb.seed("settings", "aiProfile", {
      toneInstructions: "TEST_TONE warm and direct",
      signOff: "Cheers, CFR Test Team",
      standardFees: "TEST_FEE $175 flat",
      partsPolicy: "TEST_PARTS quoted separately",
      warrantyPolicy: "TEST_WARRANTY 30 days belts",
      paymentTerms: "TEST_PAYMENT cash or e-Transfer",
      etransferEmail: "pay@example.test",
      faqPhrases: "TEST_FAQ we serve Hamilton",
    });
    fakeDb.seed("appointments", "apt-style", {
      customer: "Private Person",
      phone: "(905) 555-0199",
      email: "private@example.test",
      equipment: "Treadmill",
      issue: "Belt worn",
      houseAddress: "42 Secret Lane, Hamilton, ON L8P 1A1",
      status: "Scheduled Confirmed",
      date: "2026-12-10T15:00:00.000Z",
      basePrice: 160,
      price: 180.8,
      amountPaid: 100,
      paymentStatus: "Partially Paid",
      paidAt: "2026-12-10T18:00:00.000Z",
      invoice: {
        total: 180.8,
        issuedAt: "2026-12-10T19:00:00.000Z",
        parts: [{ description: "Drive belt", quantity: 1, unitPrice: 40, amount: 40 }],
      },
      communications: [
        {
          id: "style-1",
          type: "email",
          direction: "outbound",
          dateSent: "2026-12-11T15:00:00.000Z",
          subject: "Re: Treadmill",
          aiPreset: "reply",
          outcome: "confirmed",
          styleExample: true,
          body:
            "Hi Private Person,\n\nWe can help with your treadmill. Call (905) 555-0199 or email private@example.test at 42 Secret Lane, Hamilton.\n\nOn Tue, Dec 10, 2026 CFR wrote:\n> quoted secret chain\n\n--\nPrivate Person",
        },
      ],
    });
    fakeDb.seed("appointments", "apt-prev", {
      customer: "Private Person",
      phone: "(905) 555-0199",
      email: "private@example.test",
      equipment: "Elliptical",
      status: "Completed",
      date: "2026-08-01T15:00:00.000Z",
    });
    aiRequests = [];
    const capturedContextLogs = [];
    console.log = (...args) => capturedContextLogs.push(args.map(String).join(" "));
    console.warn = (...args) => capturedContextLogs.push(args.map(String).join(" "));
    try {
      aiRequestHandler = (url, init) => {
        const body = JSON.parse(init.body);
        return geminiTextResponse(
          "Hi [Customer],\n\nThanks for reaching out.\n\nCheers, CFR Test Team"
        );
      };
      result = await postJson(
        "/api/ai/draft-reply",
        {
          appointmentId: "apt-style",
          channel: "email",
          preset: "reply",
          customerMessage: "Can you help?",
        },
        adminHeaders
      );
    } finally {
      console.log = originalConsoleLog;
      console.warn = originalConsoleWarn;
    }
    assert.strictEqual(result.status, 200, "AI draft with profile succeeds");
    const contextBody = JSON.parse(aiRequests[0].init.body);
    const contextSystem = contextBody.systemInstruction.parts[0].text;
    const contextUser = contextBody.contents[0].parts[0].text;
    for (const phrase of [
      "TEST_TONE warm and direct",
      "Cheers, CFR Test Team",
      "TEST_FEE $175 flat",
      "TEST_PAYMENT cash or e-Transfer",
      "pay@example.test",
      "TEST_FAQ we serve Hamilton",
    ]) {
      assert.ok(contextSystem.includes(phrase), `profile rule in system prompt: ${phrase}`);
    }
    assert.ok(contextUser.includes("STYLE EXAMPLES FROM PAST CFR REPLIES"));
    assert.ok(contextUser.includes("[Customer]"));
    assert.ok(contextUser.includes("[Phone]"));
    assert.ok(contextUser.includes("[Email]"));
    assert.ok(contextUser.includes("[Address]"));
    assert.ok(contextUser.includes("Repeat client"));
    assert.ok(contextUser.includes("Previous jobs"));
    assert.ok(contextUser.includes("Warranty eligibility"));
    assert.ok(contextUser.includes("Payment status: Partially Paid"));
    const styleSection = contextUser.slice(
      contextUser.indexOf("STYLE EXAMPLES FROM PAST CFR REPLIES")
    );
    for (const secret of [
      "Private Person",
      "(905) 555-0199",
      "private@example.test",
      "42 Secret Lane",
      "quoted secret chain",
    ]) {
      assert.strictEqual(
        styleSection.includes(secret),
        false,
        `PII removed from style examples: ${secret}`
      );
    }
    for (const secret of [
      "Private Person",
      "(905) 555-0199",
      "private@example.test",
      "42 Secret Lane",
      "quoted secret chain",
    ]) {
      assert.strictEqual(
        capturedContextLogs.join("\n").includes(secret),
        false,
        `PII not logged: ${secret}`
      );
    }
    fakeDb.reset();
    aiRequestHandler = null;
    aiRequests = [];
    setAiEnv({});

    // The AI limiter is tighter than the global API limiter. Run last so the
    // exhausted bucket does not affect earlier AI assertions.
    let rateLimited = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const response = await postJson("/api/ai/draft-reply", {});
      if (response.status === 429) {
        rateLimited = response;
        break;
      }
      assert.strictEqual(response.status, 401);
    }
    assert.ok(rateLimited, "AI endpoints enforce a stricter rate limit");
    assert.strictEqual(rateLimited.body.success, false);
    assert.match(rateLimited.body.error, /Too many AI requests/);
    assert.ok(Number(rateLimited.headers.get("retry-after")) > 0);

    // 1. Webhook with no existing appointment creates one.
    fakeDb.reset();
    result = await postWebhook(BEN_MESSAGE);
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.created, true);
    let rows = fakeDb.all("appointments");
    assert.strictEqual(rows.length, 1, "fallback creates exactly one record");
    assert.strictEqual(rows[0].customer, "Ben Gaudet");
    assert.strictEqual(rows[0].email, "B_Gaudet16@hotmail.com");
    assert.strictEqual(rows[0].phone, "(519) 274-1711");
    assert.strictEqual(rows[0].createdBy, "gmail-sync");
    assert.strictEqual(rows[0].status, "Quote Requested");
    assert.strictEqual(rows[0].gmailThreadId, "1a295aed714f0037");
    assert.deepStrictEqual(rows[0].gmailThreadIds, ["1a295aed714f0037"]);
    assert.strictEqual(rows[0].sourceEmailMessageId, "msg-ben");
    assert.strictEqual(
      rows[0].sourceEmailMessageIdHeader,
      "<CAK2eyk1XN8HG21Ku3OXCAnmc0MUcNYFF5Fk37i7_S2_20hBW=g@mail.gmail.com>"
    );
    assert.strictEqual(
      rows[0].sourceEmailSubject,
      "New Quote Request: Ben Gaudet - Inspection"
    );
    assert.strictEqual(rows[0].houseAddress, "F1 20 Palace St, Kitchener, N2E 0J3");
    assert.strictEqual(rows[0].issue, "Feel friction, worried belt is wearing");

    // 1b. Webhook logs never include raw email bodies or customer PII.
    fakeDb.reset();
    const capturedLogs = [];
    const originalConsole = {
      log: console.log,
      warn: console.warn,
      error: console.error,
    };
    console.log = (...args) => capturedLogs.push(args.map(String).join(" "));
    console.warn = (...args) => capturedLogs.push(args.map(String).join(" "));
    console.error = (...args) => capturedLogs.push(args.map(String).join(" "));
    try {
      result = await postWebhook(BEN_MESSAGE);
      assert.strictEqual(result.status, 200);
    } finally {
      console.log = originalConsole.log;
      console.warn = originalConsole.warn;
      console.error = originalConsole.error;
    }
    const joinedLogs = capturedLogs.join("\n");
    for (const secret of [
      "Ben Gaudet",
      "B_Gaudet16@hotmail.com",
      "(519) 274-1711",
      "Feel friction",
      "New Quote Request:",
    ]) {
      assert.strictEqual(
        joinedLogs.includes(secret),
        false,
        `webhook log leaked PII: ${secret}`
      );
    }

    // 2. Duplicate webhook delivery does not create another record.
    result = await postWebhook(BEN_MESSAGE);
    assert.strictEqual(result.status, 200);
    rows = fakeDb.all("appointments");
    assert.strictEqual(rows.length, 1, "duplicate delivery is idempotent");

    // 3. Delayed form save for the same lead reuses the fallback record.
    result = await postQuote({
      name: "Ben Gaudet",
      phone: "(519) 274-1711",
      email: "B_Gaudet16@hotmail.com",
      address: "F1 20 Palace St, Kitchener, N2E 0J3",
      equipment: "Elliptical Other",
      issue: "Feel friction, worried belt is wearing",
      formType: "quote",
      cfr_hp_7f3a9c: "",
    });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.duplicate, true);
    assert.strictEqual(result.body.id, rows[0].id);
    assert.strictEqual(
      fakeDb.all("appointments").length,
      1,
      "delayed form save does not duplicate"
    );

    // 4. Existing appointment (Chelcee case) is linked, not duplicated.
    fakeDb.reset();
    fakeDb.seed("appointments", "chelcee1", {
      customer: "Chelcee Staats",
      phone: "(519) 770-6440",
      email: "chelceestaats@hotmail.com",
      status: "Quote Requested",
      createdBy: "website",
      date: new Date("2026-12-20T02:29:25.964Z"),
      createdAt: new Date("2026-12-20T02:29:25.964Z"),
    });
    result = await postWebhook(CHELCEE_MESSAGE);
    assert.strictEqual(result.status, 200);
    rows = fakeDb.all("appointments");
    assert.strictEqual(rows.length, 1, "existing appointment is not duplicated");
    assert.strictEqual(rows[0].id, "chelcee1");
    assert.strictEqual(rows[0].createdBy, "website");
    assert.strictEqual(rows[0].gmailThreadId, "1a2914854ebeb4f7");
    assert.deepStrictEqual(rows[0].gmailThreadIds, ["1a2914854ebeb4f7"]);
    assert.strictEqual(rows[0].sourceEmailMessageId, "msg-chelcee");
    assert.strictEqual(
      rows[0].sourceEmailSubject,
      "New Quote Request: Chelcee  Staats - Repairs & Tune-Ups"
    );

    // 5. Duplicate source email (even with different customer fields) is skipped.
    fakeDb.reset();
    fakeDb.seed("appointments", "source1", {
      customer: "Different Person",
      phone: "(000) 000-0000",
      email: "different@example.com",
      sourceEmailMessageId: "msg-ben",
      gmailThreadId: "1a295aed714f0037",
    });
    result = await postWebhook(BEN_MESSAGE);
    assert.strictEqual(result.status, 200);
    assert.strictEqual(
      fakeDb.all("appointments").length,
      1,
      "sourceEmailMessageId dedupe prevents a second record"
    );

    // 6. Honeypot (new and legacy field names) discards the lead.
    fakeDb.reset();
    const baseQuote = {
      name: "Ben Gaudet",
      phone: "(519) 274-1711",
      email: "B_Gaudet16@hotmail.com",
      address: "F1 20 Palace St, Kitchener, N2E 0J3",
      equipment: "Elliptical Other",
      issue: "test",
      formType: "quote",
    };
    result = await postQuote({ ...baseQuote, cfr_hp_7f3a9c: "bot-value" });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(fakeDb.all("appointments").length, 0);
    result = await postQuote({ ...baseQuote, website: "bot-value" });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(fakeDb.all("appointments").length, 0);

    // 6b. A Contact request followed by a Quote request within an hour is not
    // dropped as a duplicate; retrying the same Quote request still is.
    fakeDb.reset();
    const contactLead = {
      name: "Repeat Person",
      phone: "(519) 555-0123",
      email: "repeat@example.com",
      address: "1 Main St, Hamilton",
      equipment: "Treadmill",
      issue: "Belt slipping",
      formType: "contact",
    };
    result = await postQuote(contactLead);
    assert.strictEqual(result.status, 200);
    assert.notStrictEqual(result.body.duplicate, true);
    result = await postQuote({ ...contactLead, formType: "quote" });
    assert.strictEqual(result.status, 200);
    assert.notStrictEqual(
      result.body.duplicate,
      true,
      "contact then quote within one hour creates a new lead"
    );
    assert.strictEqual(fakeDb.all("appointments").length, 2);
    result = await postQuote({ ...contactLead, formType: "quote" });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(
      result.body.duplicate,
      true,
      "retry of the same quote submission is still deduped"
    );
    assert.strictEqual(fakeDb.all("appointments").length, 2);

    // 6c. Inbound confirmation reply flags review but never auto-confirms.
    fakeDb.reset();
    fakeDb.seed("appointments", "reply-1", {
      customer: "Ben Gaudet",
      phone: "(519) 274-1711",
      email: "B_Gaudet16@hotmail.com",
      status: "Awaiting Initial Appointment Confirmation",
      date: new Date("2026-12-20T22:00:00.000Z"),
      communications: [],
    });
    const confirmMessage = gmailMessage({
      id: "msg-confirm",
      threadId: "thread-confirm",
      internalDate: Date.now(),
      from: "Ben Gaudet <B_Gaudet16@hotmail.com>",
      to: "canadianfitnessrepair@gmail.com",
      replyTo: "B_Gaudet16@hotmail.com",
      subject: "Re: New Quote Request: Ben Gaudet - Inspection",
      messageIdHeader: "<confirm@example.com>",
      body: "Yes, confirmed. See you then.\n\nOn Tue, Dec 20, 2026 wrote:\n> original quote",
    });
    result = await postWebhook(confirmMessage);
    assert.strictEqual(result.status, 200);
    let flagged = fakeDb.all("appointments").find((row) => row.id === "reply-1");
    assert.strictEqual(
      flagged.status,
      "Awaiting Initial Appointment Confirmation",
      "inbound reply does not auto-confirm"
    );
    assert.strictEqual(flagged.needsReview, true);
    assert.strictEqual(
      flagged.suggestedStatus,
      "Customer Confirmed (Pending Admin)"
    );
    assert.strictEqual(flagged.lastReplyIntent, "confirmed");
    assert.strictEqual(flagged.communications.length, 1);

    // 6d. The webhook processes every new message in one history batch.
    fakeDb.reset();
    fakeDb.seed("appointments", "batch-1", {
      customer: "Batch Customer",
      email: "batch@example.com",
      status: "Quote Requested",
      gmailThreadId: "thread-batch",
      communications: [],
    });
    const batchOne = gmailMessage({
      id: "batch-msg-1",
      threadId: "thread-batch",
      internalDate: Date.parse("2026-12-20T15:00:00Z"),
      from: "Batch Customer <batch@example.com>",
      to: "canadianfitnessrepair@gmail.com",
      replyTo: "batch@example.com",
      subject: "Re: Quote question",
      messageIdHeader: "<batch-1@example.com>",
      body: "First question about the quote.",
    });
    const batchTwo = gmailMessage({
      id: "batch-msg-2",
      threadId: "thread-batch",
      internalDate: Date.parse("2026-12-20T15:05:00Z"),
      from: "Batch Customer <batch@example.com>",
      to: "canadianfitnessrepair@gmail.com",
      replyTo: "batch@example.com",
      subject: "Re: Quote question",
      messageIdHeader: "<batch-2@example.com>",
      body: "Second follow-up about the quote.",
    });
    gmailStub.fetchMessagesForHistory = async () => [batchOne, batchTwo];
    try {
      result = await postWebhook(null);
    } finally {
      delete gmailStub.fetchMessagesForHistory;
    }
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.body.processed, 2);
    const batchRow = fakeDb
      .all("appointments")
      .find((row) => row.id === "batch-1");
    assert.strictEqual(batchRow.communications.length, 2);
    assert.deepStrictEqual(
      batchRow.communications.map((entry) => entry.messageId),
      ["batch-msg-1", "batch-msg-2"]
    );

    // 7. Normal reply-style message with no appointment is still ignored.
    fakeDb.reset();
    const replyMessage = gmailMessage({
      id: "msg-reply",
      threadId: "thread-unknown",
      internalDate: Date.now(),
      from: "someone@example.com",
      to: "canadianfitnessrepair@gmail.com",
      replyTo: "someone@example.com",
      subject: "Re: New Quote Request: Somebody - Inspection",
      messageIdHeader: "<reply@example.com>",
      body: "Sounds good, see you then.",
    });
    result = await postWebhook(replyMessage);
    assert.strictEqual(result.status, 200);
    assert.strictEqual(fakeDb.all("appointments").length, 0);
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

(async () => {
  const tests = [
    ["get-quote client lead sync retries and surfaces errors", runQuoteClientTests],
    ["gmail webhook lead fallback, linking and dedupe", runBackendTests],
  ];
  let passed = 0;

  for (const [name, fn] of tests) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (error) {
      console.error(`FAIL  ${name}`);
      console.error(error);
      process.exitCode = 1;
      return;
    }
  }

  console.log(`\n${passed}/${tests.length} test groups passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
