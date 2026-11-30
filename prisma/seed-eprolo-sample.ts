// Dev-only EPROLO test fixture.
//
// EPROLO publishes no API documentation, so src/lib/eprolo/api.ts cannot be written yet
// and no real catalogue can be pulled. This script writes ONE fake product straight into
// the EPROLO catalogue snapshot (EproloCatalogItem), which is exactly what a real
// catalogue pull would produce. That lets the whole pipeline be tested locally —
// browse → import → shop → buy → fulfilment — without contacting EPROLO.
//
//   npx tsx prisma/seed-eprolo-sample.ts          # add the sample product
//   npx tsx prisma/seed-eprolo-sample.ts --clean  # remove it and anything imported from it
//
// See docs/Olozzo_EPROLO_Setup_Guide.md, Part 5.

import { PrismaClient } from "@prisma/client";
import type { EproloSourceProduct } from "../src/lib/eprolo/types";

const db = new PrismaClient();

// Clearly marked so it can never be mistaken for a real supplier product.
const EP_ID = "EPROLO-SAMPLE-1";
const EP_SKU = "EPROLO-SAMPLE-HOODIE";

const sample: EproloSourceProduct = {
  epId: EP_ID,
  epSku: EP_SKU,
  name: "[TEST] EPROLO Sample Hoodie",
  description:
    "Local test fixture, not a real product.\n\n• Unisex fit\n• Brushed cotton inside\n• Used to verify the EPROLO import, pricing and fulfilment pipeline.",
  images: ["https://placehold.co/800x800/059669/ffffff/png?text=EPROLO+Sample"],
  costCents: 1200,
  stock: 25,
  weightGrams: 650,
  active: true,
  category: "TEST — EPROLO sample",
  variants: [
    { epVariantId: `${EP_ID}-V1`, epSku: `${EP_SKU}-BLK-M`, name: "Black / M", costCents: 1200, stock: 10, weightGrams: 650 },
    { epVariantId: `${EP_ID}-V2`, epSku: `${EP_SKU}-BLK-L`, name: "Black / L", costCents: 1350, stock: 15, weightGrams: 700 },
  ],
};

async function add() {
  const images = JSON.stringify(sample.images);
  const fields = {
    epSku: sample.epSku,
    name: sample.name,
    description: sample.description,
    costCents: sample.costCents,
    image: sample.images[0],
    images,
    category: sample.category,
    stock: sample.variants.reduce((s, v) => s + v.stock, 0),
    weightGrams: sample.weightGrams,
    active: true,
    hasVariations: true,
    raw: sample as unknown as object,
    lastSeenAt: new Date(),
  };
  await db.eproloCatalogItem.upsert({
    where: { epId: EP_ID },
    create: { epId: EP_ID, ...fields },
    update: fields,
  });
  console.log(`✓ Sample EPROLO product cached: ${sample.name} (${EP_SKU})`);
  console.log("  Now open /admin/eprolo/browse and import it.");
  console.log("  Remove it later with: npx tsx prisma/seed-eprolo-sample.ts --clean");
}

async function clean() {
  const mapped = await db.eproloProduct.findUnique({ where: { epId: EP_ID } });
  if (mapped) {
    const variants = await db.productVariant.findMany({ where: { productId: mapped.productId }, select: { id: true } });
    // EproloVariant/EproloProduct are plain mapping tables (no FK to Product), so clear them first.
    await db.eproloVariant.deleteMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
    await db.eproloProduct.delete({ where: { id: mapped.id } });
    // Product deletion cascades to its ProductVariants and StoreProducts.
    await db.product.delete({ where: { id: mapped.productId } }).catch((err: unknown) => {
      console.warn(
        `  ! Could not delete product ${mapped.productId}: ${err instanceof Error ? err.message : err}\n` +
          `    This usually means it is referenced by a test order. Deactivate it in admin instead.`,
      );
    });
    console.log("✓ Removed the imported sample product and its EPROLO mappings.");
  }
  const { count } = await db.eproloCatalogItem.deleteMany({ where: { epId: EP_ID } });
  console.log(`✓ Removed ${count} cached sample catalogue item(s).`);
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to run: this is a development-only test fixture (NODE_ENV=production).");
  }
  if (process.argv.includes("--clean")) await clean();
  else await add();
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
