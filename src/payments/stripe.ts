import Stripe from "stripe";

export type PaymentLinkResult =
  | { ok: true; id: string; url: string }
  | { ok: false; status: number; message: string };

export interface CreatePaymentLinkParams {
  amount: number;
  currency: string;
  productName: string;
  idempotencyKey?: string;
}

function getStripeClient(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new Error("Missing STRIPE_SECRET_KEY environment variable.");
  }
  return new Stripe(secretKey, {
    apiVersion: "2026-02-25.clover",
  });
}

export async function createPaymentLinkSafely(
  params: CreatePaymentLinkParams,
): Promise<PaymentLinkResult> {
  try {
    const stripe = getStripeClient();
    const link = await stripe.paymentLinks.create(
      {
        line_items: [
          {
            price_data: {
              currency: params.currency,
              unit_amount: params.amount,
              product_data: { name: params.productName },
            },
            quantity: 1,
          },
        ],
      },
      params.idempotencyKey
        ? { idempotencyKey: params.idempotencyKey }
        : undefined,
    );

    if (!link.url) {
      return {
        ok: false,
        status: 502,
        message: "Operator płatności nie zwrócił adresu linku.",
      };
    }

    return { ok: true, id: link.id, url: link.url };
  } catch (err) {
    if (err instanceof Stripe.errors.StripeError) {
      const status = err.statusCode ?? 500;

      console.error("[stripe:payment_link]", {
        requestId: err.requestId,
        status,
        type: err.type,
        code: err.code,
      });

      const isPermissionError =
        err instanceof Stripe.errors.StripePermissionError ||
        err instanceof Stripe.errors.StripeAuthenticationError ||
        status === 401 ||
        status === 403;

      if (isPermissionError) {
        return {
          ok: false,
          status: 502,
          message:
            "Konfiguracja płatności nie pozwala obecnie na utworzenie linku.",
        };
      }

      if (status === 429) {
        return {
          ok: false,
          status: 429,
          message: "Zbyt wiele żądań do operatora płatności. Spróbuj ponownie.",
        };
      }

      return {
        ok: false,
        status: 502,
        message: "Nie udało się utworzyć linku płatności.",
      };
    }

    console.error("[stripe:payment_link:unexpected]", err);
    return {
      ok: false,
      status: 500,
      message: "Wystąpił nieoczekiwany błąd podczas obsługi płatności.",
    };
  }
}
