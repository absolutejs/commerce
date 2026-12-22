// Providers are judged by name, adapters can say what a failure means, and
// the failures commerce used to misread (Stripe errors, used-up balances,
// unreadable answers, webhook parsing) are read as what they are.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  clearCommerceHealthLog,
  createCommerceHealthChecks,
  watchCommerceProvider,
  type CommerceHealthCheckName,
} from "./health";
import { commerceFailureKind } from "./healthLog";

beforeEach(() => clearCommerceHealthLog());
afterEach(() => clearCommerceHealthLog());

const run = async (name: CommerceHealthCheckName) => {
  const check = createCommerceHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const failing = (error: unknown) => async () => {
  throw error;
};

test("an adapter's own word decides what a failure means", () => {
  expect(
    commerceFailureKind(
      Object.assign(new Error("no"), { commerceFailure: "allowance" }),
    ),
  ).toBe("allowance");
  expect(
    commerceFailureKind(
      new Error("wrapped", {
        cause: Object.assign(new Error("x"), { commerceFailure: "declined" }),
      }),
    ),
  ).toBe("declined");
});

test("stripe-node errors are read by their type", () => {
  const stripe = (type: string, extra: object = {}) =>
    Object.assign(new Error("Stripe said no"), { type, ...extra });
  expect(commerceFailureKind(stripe("StripeAuthenticationError"))).toBe(
    "credentials",
  );
  expect(commerceFailureKind(stripe("StripeRateLimitError"))).toBe("busy");
  expect(
    commerceFailureKind(
      stripe("StripeConnectionError", {
        message: "An error occurred with our connection to Stripe.",
      }),
    ),
  ).toBe("down");
  // A card decline comes as 402 and must not read as a used-up account.
  expect(
    commerceFailureKind(
      stripe("StripeCardError", { code: "incorrect_number", statusCode: 402 }),
    ),
  ).toBe("declined");
});

test("a used-up balance and an unreadable answer are named", () => {
  expect(
    commerceFailureKind(Object.assign(new Error("x"), { statusCode: 402 })),
  ).toBe("allowance");
  expect(commerceFailureKind(new SyntaxError("Unexpected token <"))).toBe(
    "invalid",
  );
});

test("a used-up balance fails at once and names the provider", async () => {
  const shipping = watchCommerceProvider("payments", {
    name: "acme-pay",
    refundBySession: failing(
      Object.assign(new Error("Payment required"), { statusCode: 402 }),
    ),
  });
  await shipping.refundBySession().catch(() => undefined);
  const result = await run("commerce_payments");
  expect(result.status).toBe("fail");
  expect(result.message).toContain("(acme-pay)");
  expect(result.message).toContain("used up");
});

test("one provider that keeps failing can't hide behind another that works", async () => {
  const broken = watchCommerceProvider("payments", {
    name: "broken-pay",
    retrieveCheckout: failing(Object.assign(new Error("x"), { status: 503 })),
  });
  const working = watchCommerceProvider("payments", {
    name: "good-pay",
    retrieveCheckout: async () => ({}),
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await broken.retrieveCheckout().catch(() => undefined);
    await working.retrieveCheckout();
  }
  const result = await run("commerce_payments");
  expect(result.status).toBe("fail");
  expect(result.message).toContain("(broken-pay)");
  expect(result.observed?.failing).toEqual(["broken-pay/retrieveCheckout"]);
});

test("catalog providers are named by their provider field, terminals by id", async () => {
  const terminal = watchCommerceProvider("terminal", {
    id: "square",
    listDevices: failing(Object.assign(new Error("x"), { status: 401 })),
  });
  await terminal.listDevices().catch(() => undefined);
  expect((await run("commerce_terminal")).message).toContain("(square)");
});

test("subscription events are judged as payment events", async () => {
  const renewals = watchCommerceProvider("renewals", {
    verifySubscriptionEvent: failing(new Error("No signatures found")),
  });
  await renewals.verifySubscriptionEvent().catch(() => undefined);
  expect((await run("commerce_renewals")).status).toBe("pass");
  expect((await run("commerce_webhooks")).observed).toMatchObject({
    failedVerification: 1,
  });
});
