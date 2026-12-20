/* eslint-disable no-console */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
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

  process.env.CFR_FORM_KEY = "test-form-key";
  process.env.DISABLE_ADMIN_PUSH = "true";
  delete process.env.GMAIL_WEBHOOK_TOKEN;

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

  async function postWebhook(message) {
    currentMessage = message;
    const response = await fetch(`${baseUrl}/api/gmail-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        emailAddress: "canadianfitnessrepair@gmail.com",
        historyId: "12345",
      }),
    });
    return { status: response.status, body: await response.json() };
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

    // 1. Webhook with no existing appointment creates one.
    fakeDb.reset();
    let result = await postWebhook(BEN_MESSAGE);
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
