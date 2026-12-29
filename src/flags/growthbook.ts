import { GrowthBook, type Attributes } from "@growthbook/growthbook";

export interface AppFeatures {
  "stripe-payment-links-enabled": boolean;
  "pro-analytics-feature": boolean;
  "discount-percent": number;
}

const DEFAULT_FEATURES: AppFeatures = {
  "stripe-payment-links-enabled": true,
  "pro-analytics-feature": false,
  "discount-percent": 0,
};

export async function createGrowthBookForUser(
  attributes: Attributes,
): Promise<GrowthBook<AppFeatures>> {
  const apiHost =
    process.env.GROWTHBOOK_API_HOST ?? "https://cdn.growthbook.io";
  const clientKey = process.env.GROWTHBOOK_CLIENT_KEY;

  const gb = new GrowthBook<AppFeatures>({
    apiHost,
    clientKey,
    enableDevMode: process.env.NODE_ENV !== "production",
    attributes,
    trackingCallback: (experiment, result) => {
      // Tu możesz później podpiąć własne logowanie / telemetrię
      console.info("[growthbook:experiment]", {
        experimentKey: experiment.key,
        variationId: result.variationId,
      });
    },
  });

  if (clientKey) {
    try {
      await gb.init({ timeout: 2000 });
    } catch (err) {
      console.warn("[growthbook:init_failed]", err);
    }
  }

  return gb;
}

export async function isFeatureEnabledSafely<K extends keyof AppFeatures>(
  featureKey: K,
  attributes: Attributes,
): Promise<boolean> {
  const gb = await createGrowthBookForUser(attributes);
  try {
    if (gb.getClientKey?.()) {
      return gb.isOn(featureKey);
    }
    return Boolean(DEFAULT_FEATURES[featureKey]);
  } finally {
    gb.destroy();
  }
}
