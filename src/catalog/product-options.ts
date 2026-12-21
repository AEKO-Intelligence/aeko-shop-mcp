import { ApiError } from "../shared/errors.js";
import type { PublicRequest } from "./tools.js";

export interface ProductVariant {
  variant_id: string;
  title: string;
  options: { name: string; value: string }[];
  price_minor: number;
  currency: string;
  availability_state: string | null;
}

interface UcpVariant {
  id: string;
  title: string;
  price: { amount: number; currency: string };
  availability?: { state: string };
  options?: { name: string; label: string }[];
}

type Reason = "option_required" | "option_sold_out" | "option_not_found";

// The cart API sends no error code for these, only the text. Keep in sync with
// add_line in aeko-shop-backend/app/orders/service.py; if a text changes there,
// the API's own error is passed on unchanged.
const REFUSALS = new Map<unknown, Reason>([
  ["product has multiple variants; variant_id is required", "option_required"],
  ["variant is out of stock", "option_sold_out"],
  ["variant does not belong to this product", "option_not_found"],
]);

const EXPLANATIONS: Record<Reason, string> = {
  option_required: "Nothing was added: this product has several options.",
  option_sold_out: "Nothing was added: that option is sold out.",
  option_not_found: "Nothing was added: that variant_id is not an option of this product.",
};

/**
 * Reads the options (size, colour) of a product, and turns a cart refusal about
 * an option into the list of choices.
 *
 * Only the UCP catalog lists options, and it finds a product by its slugs. The
 * cart knows a product by its id, and the API has no lookup from one to the
 * other. So every public read goes through `read`, which notes the slugs of the
 * products it returns: that is where an assistant gets a product id from.
 */
export class ProductOptions {
  private readonly slugs = new Map<string, { brand: string; product: string }>();

  constructor(private readonly request: PublicRequest) {}

  readonly read: PublicRequest = async (path, init) => {
    const value = await this.request(path, init);
    this.note(value);
    return value;
  };

  /** Null when the options could not be read; empty when the product has none. */
  async list(productId: string): Promise<ProductVariant[] | null> {
    const slugs = this.slugs.get(productId);
    if (!slugs) return null;
    try {
      const { product } = (await this.request("/ucp/v1/catalog/product", {
        method: "POST",
        body: JSON.stringify({ id: `aeko://product/${slugs.brand}/${slugs.product}` }),
        signal: AbortSignal.timeout(10_000),
      })) as { product: { variants: UcpVariant[] } };
      return product.variants.flatMap((variant) => {
        // aeko://variant/{brand}/{product}/{variant_id}. The last part is
        // missing on the stand-in entry of a product without variants.
        const id = variant.id.match(/^aeko:\/\/variant\/[^/]+\/[^/]+\/([^/]+)$/)?.[1];
        if (!id) return [];
        return {
          variant_id: id,
          title: variant.title,
          options: (variant.options ?? []).map(({ name, label }) => ({ name, value: label })),
          price_minor: variant.price.amount,
          currency: variant.price.currency,
          availability_state: variant.availability?.state ?? null,
        };
      });
    } catch {
      return null;
    }
  }

  /** The error to answer with when the cart refused because of the option, if it did. */
  async explainRefusal(error: unknown, productId: string, variantId?: string): Promise<ApiError | undefined> {
    if (!(error instanceof ApiError)) return undefined;
    const detail = errorDetail(error);
    let reason = REFUSALS.get(detail);
    // A Shopify product is refused before its option is looked at. Without a
    // checkout link, the option may be what is missing.
    const shopify = isShopifyRefusalWithoutLink(detail);
    if (!reason && !shopify) return undefined;

    const listed = await this.list(productId);
    const variants = listed?.length ? listed : null;
    if (shopify) {
      const chosen = variants?.find(({ variant_id }) => variant_id === variantId);
      if (!variantId && variants && variants.length > 1) reason = "option_required";
      else if (chosen?.availability_state === "out_of_stock") reason = "option_sold_out";
    }
    if (!reason) return undefined;

    const answer = { added: false, reason, message: `${EXPLANATIONS[reason]} ${nextStep(variants, shopify)}`, variants };
    return new ApiError(error.status, JSON.stringify(answer, null, 2), error.retryAfter);
  }

  private note(value: unknown, parentBrand?: string): void {
    if (Array.isArray(value)) {
      for (const entry of value) this.note(entry, parentBrand);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    // A brand page lists its products, and a product page its siblings, without repeating the brand.
    const brand = text(record.brand_slug)
      ?? text((record.brand as { slug?: unknown } | null | undefined)?.slug)
      ?? (Array.isArray(record.products) ? text(record.slug) : undefined)
      ?? parentBrand;
    const id = text(record.product_id) ?? text(record.id);
    const product = text(record.product_slug) ?? text(record.slug);
    if (brand && id && product) this.slugs.set(id, { brand, product });
    for (const child of Object.values(record)) this.note(child, brand);
  }
}

function nextStep(variants: ProductVariant[] | null, shopify: boolean): string {
  if (!variants) {
    return "Call catalog.get_product with the product's brand_slug and product_slug to see its options in variants, "
      + "ask the shopper which one they want, then call cart.add_item again with its variant_id.";
  }
  if (variants.every(({ availability_state }) => availability_state === "out_of_stock")) {
    return "Every option of this product is sold out.";
  }
  const retry = "Ask the shopper which of the variants they want, then call cart.add_item again with its variant_id.";
  return shopify
    ? `${retry} This product is bought in the merchant's Shopify checkout; that call returns the checkout link when there is one.`
    : retry;
}

function errorDetail(error: ApiError): unknown {
  try {
    return (JSON.parse(error.message) as { detail?: unknown } | null)?.detail;
  } catch {
    return undefined;
  }
}

function isShopifyRefusalWithoutLink(detail: unknown): boolean {
  const refusal = detail as { code?: unknown; checkout_url?: unknown } | null | undefined;
  return refusal?.code === "SHOPIFY_CHECKOUT_REQUIRED" && !refusal.checkout_url;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
