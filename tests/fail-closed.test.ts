import { describe, expect, test } from "bun:test";

type EnvName = "dev" | "staging" | "prod";

interface GateContext {
  projectId: string;
  env: EnvName;
}

interface SpyCounters {
  stripeCalls: number;
  dbWrites: number;
  mcpToolCalls: number;
}

function createSpies(): SpyCounters {
  return { stripeCalls: 0, dbWrites: 0, mcpToolCalls: 0 };
}

// --- Symulacja bramki webhooka Stripe (fail-closed) ---
async function handleStripeWebhook(params: {
  expectedContext: GateContext;
  incomingContext: Partial<GateContext>;
  rawBody: string;
  signatureHeader: string | null;
  seenEventIds: Set<string>;
  verifySignature: (body: string, sig: string) => boolean;
  deps: {
    stripeCreateLink: () => Promise<void>;
    dbMarkPaid: (eventId: string) => Promise<void>;
  };
}): Promise<{ status: number; error?: string }> {
  const { expectedContext, incomingContext, rawBody, signatureHeader, seenEventIds, verifySignature, deps } = params;

  if (!signatureHeader || !verifySignature(rawBody, signatureHeader)) {
    return { status: 401, error: "invalid_stripe_signature" };
  }

  if (
    incomingContext.projectId !== expectedContext.projectId ||
    incomingContext.env !== expectedContext.env
  ) {
    return { status: 403, error: "project_or_env_mismatch" };
  }

  const parsed = JSON.parse(rawBody) as { id?: string; type?: string };
  if (!parsed.id) {
    return { status: 400, error: "missing_event_id" };
  }

  if (seenEventIds.has(parsed.id)) {
    return { status: 200, error: "duplicate_ignored" };
  }

  seenEventIds.add(parsed.id);
  await deps.dbMarkPaid(parsed.id);
  return { status: 200 };
}

// --- Symulacja bramki płatnego narzędzia MCP (L402 / entitlement + atomowy kredyt) ---
async function invokePaidMcpTool(params: {
  expectedContext: GateContext;
  token: { projectId: string; env: EnvName; paid: boolean } | null;
  creditsLeft: { count: number };
  deps: {
    stripeCharge: () => Promise<void>;
    dbRecordUsage: () => Promise<void>;
    runMcpTool: () => Promise<string>;
  };
}): Promise<{ status: number; output?: string; error?: string }> {
  const { expectedContext, token, creditsLeft, deps } = params;

  if (!token) {
    return { status: 401, error: "missing_auth_token" };
  }

  if (token.projectId !== expectedContext.projectId || token.env !== expectedContext.env) {
    return { status: 403, error: "cross_project_token_rejected" };
  }

  if (!token.paid) {
    return { status: 402, error: "payment_required_l402" };
  }

  // Prosta sekcja krytyczna do testu współbieżności w pojedynczym procesie
  if (creditsLeft.count <= 0) {
    return { status: 402, error: "insufficient_credits" };
  }
  creditsLeft.count -= 1;

  await deps.dbRecordUsage();
  const output = await deps.runMcpTool();
  return { status: 200, output };
}

describe("Fail-closed: Stripe webhook & izolacja projektów", () => {
  test("brak lub zły podpis Stripe -> 401 i zero wywołań DB/Stripe", async () => {
    const spies = createSpies();
    const seen = new Set<string>();

    const res = await handleStripeWebhook({
      expectedContext: { projectId: "osmozacom", env: "prod" },
      incomingContext: { projectId: "osmozacom", env: "prod" },
      rawBody: JSON.stringify({ id: "evt_1", type: "checkout.session.completed" }),
      signatureHeader: "t=1,v1=bad",
      seenEventIds: seen,
      verifySignature: () => false,
      deps: {
        stripeCreateLink: async () => { spies.stripeCalls++; },
        dbMarkPaid: async () => { spies.dbWrites++; },
      },
    });

    expect(res.status).toBe(401);
    expect(spies.stripeCalls).toBe(0);
    expect(spies.dbWrites).toBe(0);
    expect(seen.size).toBe(0);
  });

  test("webhook z innego projektu/środowiska -> 403 i zero zapisów w DB", async () => {
    const spies = createSpies();
    const seen = new Set<string>();

    const res = await handleStripeWebhook({
      expectedContext: { projectId: "osmozacom", env: "prod" },
      incomingContext: { projectId: "other_l402_gateway", env: "dev" },
      rawBody: JSON.stringify({ id: "evt_2", type: "checkout.session.completed" }),
      signatureHeader: "t=1,v1=valid",
      seenEventIds: seen,
      verifySignature: () => true,
      deps: {
        stripeCreateLink: async () => { spies.stripeCalls++; },
        dbMarkPaid: async () => { spies.dbWrites++; },
      },
    });

    expect(res.status).toBe(403);
    expect(spies.stripeCalls).toBe(0);
    expect(spies.dbWrites).toBe(0);
  });

  test("duplikat event.id (replay) -> ignorowany bez drugiego zapisu w DB", async () => {
    const spies = createSpies();
    const seen = new Set<string>();
    const body = JSON.stringify({ id: "evt_dup", type: "checkout.session.completed" });

    const deps = {
      stripeCreateLink: async () => { spies.stripeCalls++; },
      dbMarkPaid: async () => { spies.dbWrites++; },
    };

    const first = await handleStripeWebhook({
      expectedContext: { projectId: "osmozacom", env: "prod" },
      incomingContext: { projectId: "osmozacom", env: "prod" },
      rawBody: body,
      signatureHeader: "t=1,v1=valid",
      seenEventIds: seen,
      verifySignature: () => true,
      deps,
    });

    const second = await handleStripeWebhook({
      expectedContext: { projectId: "osmozacom", env: "prod" },
      incomingContext: { projectId: "osmozacom", env: "prod" },
      rawBody: body,
      signatureHeader: "t=1,v1=valid",
      seenEventIds: seen,
      verifySignature: () => true,
      deps,
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.error).toBe("duplicate_ignored");
    expect(spies.dbWrites).toBe(1);
  });
});

describe("Fail-closed: płatne narzędzie MCP / L402", () => {
  test("nieopłacony token L402 -> 402 i zero wywołań MCP/DB/Stripe", async () => {
    const spies = createSpies();
    const credits = { count: 10 };

    const res = await invokePaidMcpTool({
      expectedContext: { projectId: "osmozacom", env: "prod" },
      token: { projectId: "osmozacom", env: "prod", paid: false },
      creditsLeft: credits,
      deps: {
        stripeCharge: async () => { spies.stripeCalls++; },
        dbRecordUsage: async () => { spies.dbWrites++; },
        runMcpTool: async () => { spies.mcpToolCalls++; return "ok"; },
      },
    });

    expect(res.status).toBe(402);
    expect(credits.count).toBe(10);
    expect(spies.stripeCalls).toBe(0);
    expect(spies.dbWrites).toBe(0);
    expect(spies.mcpToolCalls).toBe(0);
  });

  test("token z innego projektu -> 403 i zero wywołań MCP/DB/Stripe", async () => {
    const spies = createSpies();
    const credits = { count: 10 };

    const res = await invokePaidMcpTool({
      expectedContext: { projectId: "osmozacom", env: "prod" },
      token: { projectId: "l402_sandbox", env: "prod", paid: true },
      creditsLeft: credits,
      deps: {
        stripeCharge: async () => { spies.stripeCalls++; },
        dbRecordUsage: async () => { spies.dbWrites++; },
        runMcpTool: async () => { spies.mcpToolCalls++; return "ok"; },
      },
    });

    expect(res.status).toBe(403);
    expect(credits.count).toBe(10);
    expect(spies.stripeCalls).toBe(0);
    expect(spies.dbWrites).toBe(0);
    expect(spies.mcpToolCalls).toBe(0);
  });

  test("10 równoległych wywołań przy 3 kredytach -> 3x 200, 7x 402", async () => {
    const spies = createSpies();
    const credits = { count: 3 };

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        invokePaidMcpTool({
          expectedContext: { projectId: "osmozacom", env: "prod" },
          token: { projectId: "osmozacom", env: "prod", paid: true },
          creditsLeft: credits,
          deps: {
            stripeCharge: async () => { spies.stripeCalls++; },
            dbRecordUsage: async () => { spies.dbWrites++; },
            runMcpTool: async () => { spies.mcpToolCalls++; return "ok"; },
          },
        }),
      ),
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const paymentRequiredCount = results.filter((r) => r.status === 402).length;

    expect(okCount).toBe(3);
    expect(paymentRequiredCount).toBe(7);
    expect(credits.count).toBe(0);
    expect(spies.mcpToolCalls).toBe(3);
    expect(spies.dbWrites).toBe(3);
  });
});
