const QUOTE_MARKER = /\bNEW\s+SERVICE\s+QUOTE\s+REQUEST\b/i;
const CONTACT_MARKER = /\bNEW\s+CONTACT\s+FORM\s+SUBMISSION\b/i;

// The EmailJS template flattens every label and value into one run of text, so
// fields are located by the fixed labels rather than by line breaks.
const QUOTE_FIELDS = [
  ["firstName", "First Name"],
  ["lastName", "Last Name"],
  ["phone", "Contact Number"],
  ["email", "Email Address"],
  ["preferredContact", "Preferred Contact Method"],
  ["street", "Street Address"],
  ["city", "City/Town"],
  ["postal", "Postal Code"],
  ["province", "Province"],
  ["country", "Country"],
  ["serviceRequest", "Service Request"],
  ["clientType", "Client Type"],
  ["equipmentType", "Equipment Type"],
  ["manufacturer", "Equipment Manufacturer"],
  ["model", "Model Number"],
  ["serial", "Serial Number"],
  ["preferredDateTime", "Preferred Booking Date & Time"],
];

const CONTACT_FIELDS = [
  ["name", "Name:"],
  ["email", "Email:"],
  ["phone", "Phone:"],
  ["subject", "Subject:"],
];

function collapseWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function parseLabeledFields(text, labels) {
  const positions = [];

  for (const [key, label] of labels) {
    const index = text.indexOf(label);
    if (index !== -1) {
      positions.push({ key, label, index });
    }
  }

  positions.sort((a, b) => a.index - b.index);

  const fields = {};
  positions.forEach((position, index) => {
    const start = position.index + position.label.length;
    const end =
      index + 1 < positions.length ? positions[index + 1].index : text.length;
    fields[position.key] = text.slice(start, end).trim();
  });

  return fields;
}

function parseQuoteRequest(body) {
  const normalized = collapseWhitespace(body);
  const descriptionLabel = "Description of Issue";
  const descriptionIndex = normalized.indexOf(descriptionLabel);
  const headerText =
    descriptionIndex === -1
      ? normalized
      : normalized.slice(0, descriptionIndex);

  const fields = parseLabeledFields(headerText, QUOTE_FIELDS);
  fields.description =
    descriptionIndex === -1
      ? ""
      : normalized.slice(descriptionIndex + descriptionLabel.length).trim();

  return fields;
}

function parseContactRequest(body) {
  const normalized = collapseWhitespace(body);
  const messageLabel = "Message:";
  const messageIndex = normalized.indexOf(messageLabel);
  const headerText =
    messageIndex === -1 ? normalized : normalized.slice(0, messageIndex);

  const fields = parseLabeledFields(headerText, CONTACT_FIELDS);
  let message =
    messageIndex === -1
      ? ""
      : normalized.slice(messageIndex + messageLabel.length).trim();

  const footerIndex = message.indexOf("Response required:");
  if (footerIndex > 0) {
    message = message.slice(0, footerIndex).trim();
  }

  fields.message = message;
  return fields;
}

function parseQuoteSubject(subject) {
  const match = String(subject || "").match(
    /New Quote Request:\s*(.+?)\s+-\s+(.+?)\s*$/i
  );

  return {
    customer: match ? match[1].trim() : "",
    service: match ? match[2].trim() : "",
  };
}

function parseContactSubject(subject) {
  const match = String(subject || "").match(/New Contact Request:\s*(.+?)\s*$/i);
  return match ? match[1].trim() : "";
}

function parseEmailLead({ subject, body }) {
  const normalized = collapseWhitespace(body);

  if (QUOTE_MARKER.test(normalized)) {
    const fields = parseQuoteRequest(body);
    const fromSubject = parseQuoteSubject(subject);
    const name =
      [fields.firstName, fields.lastName].filter(Boolean).join(" ").trim() ||
      fromSubject.customer;
    const equipment = [fields.equipmentType, fields.manufacturer, fields.model]
      .filter(Boolean)
      .join(" ")
      .trim();
    const address = [fields.street, fields.city, fields.postal]
      .filter(Boolean)
      .join(", ");

    return {
      type: "quote",
      status: "Quote Requested",
      name,
      phone: fields.phone || "",
      email: fields.email || "",
      address,
      equipment,
      issue: fields.description || fields.serviceRequest || "",
      service: fromSubject.service || fields.serviceRequest || "",
    };
  }

  if (CONTACT_MARKER.test(normalized)) {
    const fields = parseContactRequest(body);
    const topic = (parseContactSubject(subject) || fields.subject || "").trim();
    const message = fields.message || "";

    return {
      type: "contact",
      status: "New Lead",
      name: fields.name || "",
      phone: fields.phone || "",
      email: fields.email || "",
      address: "",
      equipment: "",
      issue: topic ? (message ? `${topic}: ${message}` : topic) : message,
      service: topic,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Reply intent detection
//
// "sure" or "yes" on their own are safe to auto-confirm, but a reply that also
// asks to change the time, or says "not sure", must never be treated as a
// confirmation. Conditional and negative language always wins over an
// affirmative word.
// ---------------------------------------------------------------------------

const DECLINE_PATTERNS = [
  /\b(?:cancel(?:led|ed|lation|ing|s)?|decline[sd]?|not interested|no longer (?:need|want|require|looking))\b/i,
  /^\s*(?:no|nope|nah)\b(?!\s*(?:problem|worries|issue|thanks))/i,
  /\bno thank(?:s| you)\b/i,
];

const CONDITIONAL_PATTERNS = [
  /\b(?:change|reschedule|re-schedule|rescheduling|move|postpone|delay|push back|shift)\b/i,
  /\b(?:different|another|other|new)\s+(?:day|date|time|week|morning|afternoon|slot|window)\b/i,
  /\b(?:later|earlier|instead|afterwards?|before|around|between)\b/i,
  /\b(?:but|however|though|although|except|unless|only if|as long as)\b/i,
  /\b(?:not sure|unsure|not certain|uncertain|maybe|possibly|perhaps|might|not yet|still deciding)\b/i,
  /\b(?:can'?t|cannot|can not|won'?t|will not|unable|not able|don'?t think|doesn'?t work|does not work|not going to|not available)\b/i,
  /\b(?:available|availability|free on|open on|work for you)\b/i,
  /\b(?:what|which|when|how)\b[^.!?\n]{0,40}\b(?:time|day|date|work|available|cost|price|long|late|early)\b/i,
  /\b(?:question|wondering|quick question|one thing|also|waiting|hold on|let me know|check(?:ing)? with)\b/i,
  /\bprefer(?:red|ence)?\b/i,
  /\?/,
];

const AFFIRMATIVE_PATTERNS = [
  /\b(?:yes|yep|yeah|yup|sure|ok|okay|confirmed|confirm|approve[ds]?|accept(?:ed)?)\b/i,
  /\b(?:sounds good|works for me|that works|go ahead|proceed|book it|let'?s do it|see you (?:then|there|on))\b/i,
  /\b(?:i'?m|i am) (?:good|okay|ok|happy|fine) (?:with|for) (?:that|it|this)\b/i,
];

function normalizeReplyText(body) {
  return String(body || "")
    .replace(/\r\n/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
}

function firstMatch(patterns, text) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);

    if (match) {
      return match[0];
    }
  }

  return "";
}

/**
 * Classifies a customer reply.
 *
 * - `confirmed`: an unambiguous yes (safe to move to Scheduled).
 * - `needs_review`: affirmative plus conditions, questions, or uncertainty.
 * - `declined`: explicit cancellation/refusal.
 * - `unknown`: no clear intent.
 */
function detectReplyIntent(body) {
  const text = normalizeReplyText(body);

  if (!text) {
    return { intent: "unknown", matched: "" };
  }

  const decline = firstMatch(DECLINE_PATTERNS, text);
  if (decline) {
    return { intent: "declined", matched: decline };
  }

  const conditional = firstMatch(CONDITIONAL_PATTERNS, text);
  if (conditional) {
    return { intent: "needs_review", matched: conditional };
  }

  const affirmative = firstMatch(AFFIRMATIVE_PATTERNS, text);
  if (affirmative) {
    return { intent: "confirmed", matched: affirmative };
  }

  return { intent: "unknown", matched: "" };
}

module.exports = { parseEmailLead, detectReplyIntent };
