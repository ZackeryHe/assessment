import * as ingestSchemas from "../schemas/menusIngest";
import * as orderSchema from "../schemas/orders";
import * as uuid from "uuid";
import admin from "firebase-admin";
import { db } from "./app";

/**
 * This is a helper function to create modifier rules with default values for optional fields
 */
function normalizeModifierRules(rules?: ingestSchemas.ModifierRules) {
  return {
    minimum_unique_modifiers_allowed:
      rules?.minimum_unique_modifiers_allowed ?? 0,
    maximum_unique_modifiers_allowed:
      rules?.maximum_unique_modifiers_allowed ?? 0,
    amount_of_modifiers_free: rules?.amount_of_modifiers_free ?? 0,
    selection_type: rules?.selection_type ?? "single",
  };
}

/**
 * This function is responsible for storing the menu data in the format of
 * the Firestore schema defined in schemas/firestore.txt.
 *
 * @param menusIngest - The menu ingest data to be serialized.
 * @param brandId - The ID of the brand under which the menu will be stored.
 * @param locationId - The ID of the location associated with the brand.
 */
export const serializeMenu = async (
  menusIngest: ingestSchemas.MenusIngest,
  brandId: string,
  locationId: string
) => {
  // Starting point: all menus are serialized under the brand's document
  const brand = db.collection("brands").doc(brandId);
  // NOTE: batch requests will eventually need to be chunked if they exceed Firestore's 500 limit
  const batch = db.batch();

  // step 1: Extract unique modifier groups from all items
  // These are extracted first because items will reference them via DocumentReferences
  const uniqueModifierGroups = new Map<string, ingestSchemas.ModifierGroup>();
  menusIngest.menus.forEach((menu) =>
    menu.categories.forEach((category) =>
      category.items.forEach((item) =>
        item.modifier_groups.forEach((mg) =>
          uniqueModifierGroups.set(mg.stream_id, mg)
        )
      )
    )
  );

  // Create modifier groups and their nested modifiers
  for (const modifierGroup of uniqueModifierGroups.values()) {
    const modifierGroupRef = brand
      .collection("modifier_groups")
      .doc(modifierGroup.stream_id);

    batch.set(modifierGroupRef, {
      name: modifierGroup.name,
      stream_id: modifierGroup.stream_id,
      rules: normalizeModifierRules(modifierGroup.rules),
    });

    // Create nested modifiers subcollection
    for (const modifier of modifierGroup.modifiers) {
      batch.set(modifierGroupRef.collection("modifiers").doc(modifier.stream_id), {
        name: modifier.name,
        price: modifier.price,
        currency: modifier.currency,
        stream_id: modifier.stream_id,
        is_active: modifier.is_active ?? true,
      });
    }
  }

  // step 2: Create item_categories and their nested items
  // assumes Category stream_ids are unique to each menu.
  //  - item_categories.menu_stream_id is a single menu's stream_id
  for (const menu of menusIngest.menus) {
    for (const category of menu.categories) {
      const categoryRef = brand.collection("item_categories").doc(category.stream_id);

      batch.set(categoryRef, {
        name: category.name,
        stream_id: category.stream_id,
        location_id: locationId,
        menu_stream_id: menu.stream_id,
      });

      // Create nested items subcollection
      for (const item of category.items) {
        batch.set(categoryRef.collection("items").doc(item.stream_id), {
          name: item.name,
          stream_id: item.stream_id,
          description: item.description ?? "",
          tax_ids: item.tax_ids,
          allergens: item.allergens ?? [],
          is_active: item.is_active ?? true,
          is_alcohol: item.is_alcohol ?? false,
          image_url: item.images[0]?.url ?? "",
          variations: item.variations.map((v) => ({
            price: v.price,
            currency: v.currency,
            stream_id: v.stream_id,
            name: v.name,
            is_active: v.is_active ?? true,
          })),
          modifier_groups: item.modifier_groups.map((mg) => ({
            modifier_group_ref: brand.collection("modifier_groups").doc(mg.stream_id),
            name: mg.name,
            stream_id: mg.stream_id,
            rules: normalizeModifierRules(mg.rules),
          })),
        });
      }
    }
  }

  // step 3: Create menus with category references
  for (const menu of menusIngest.menus) {
    const categoryRefs = menu.categories.map((category) =>
      brand.collection("item_categories").doc(category.stream_id)
    );

    batch.set(brand.collection("menus").doc(menu.stream_id), {
      name: menu.name,
      stream_id: menu.stream_id,
      location_id: locationId,
      // ASSUMPTION: schedule strings are stored as-is
      //  - in schemas/menusIngest.ts the example: ['7:15-14:30'] is assumed to be a typo
      schedule: menu.schedule,
      category_refs: categoryRefs,
    });
  }

  // step 4: Create taxes
  for (const tax of menusIngest.taxes) {
    batch.set(brand.collection("taxes").doc(tax.stream_id), {
      name: tax.name,
      stream_id: tax.stream_id,
      rate: tax.rate,
      is_inclusive: tax.is_inclusive ?? false,
      is_default: tax.is_default ?? false,
      location_id: locationId,
    });
  }

  // step 5: Create holidays
  // Holidays use auto-generated IDs
  for (const holiday of menusIngest.holidays) {
    batch.set(brand.collection("holidays").doc(), {
      date: holiday.date,
      hours: holiday.hours ?? [],
      recurring_yearly: holiday.recurring_yearly,
      specific_years: holiday.specific_years ?? [],
      name: holiday.name ?? "",
      location_id: locationId,
    });
  }

  // Commit all writes as a single batch operation
  await batch.commit();
};

/**
 * This function is responsible for converting the app-formatted order
 * to the format that the third-party orders API expects.
 *
 * @param order - The app-formatted order to be converted.
 * @param brandId - The ID of the brand for which the order is being processed.
 * @returns The converted order in the format expected by the third-party API.
 */
export const formatOrder = async (
  order: orderSchema.AppOrder,
  brandId: string
): Promise<orderSchema.NewApiOrder> => {
  const newOrderId = uuid.v4();
  const brand = db.collection("brands").doc(brandId);

  // step 1: Initialize order structure with customer information
  const newOrder: orderSchema.NewApiOrder = {
    id: newOrderId,
    customer: {
      name: `${order.firstName} ${order.lastName}`,
      email: order.email,
      phone: order.phone,
    },
    items: [],
    subtotal: 0,
    customer_facing_id: order.customerFacingId || `${order.firstName} ${order.lastName}`, // set default name to first + last
    fulfillment_type: "pickup",
    tax: 0,
    service_charge: 40, // Fixed 40-cent service
    discounts: [], // No discounts
    should_include_utensils: true,
  };

  // step 2: Transform cart items to OrderItem format with modifiers
  newOrder.items = order.cart.map((cartItem) => {
    const orderModifiers: orderSchema.OrderModifier[] = cartItem.modifiers.map(
      (mod) => ({
        id: mod.modifierItemId,
        modifier_group_id: mod.modifierGroupId,
        name: mod.modifierName,
        quantity: mod.quantity,
        price: mod.modifierPrice,
        currency: "usd",
      })
    );

    return {
      id: cartItem.variation.id,
      item_id: cartItem.menuItemId,
      category_id: cartItem.menuCategoryId,
      name: cartItem.itemName,
      quantity: cartItem.quantity,
      price: cartItem.itemPrice, // Excludes modifiers
      currency: "usd",
      modifiers: orderModifiers,
      special_instructions: cartItem.specialRequest || undefined,
    };
  });

  // step 3: Batch fetch all item and tax data
  // avoid duplicate items
  const uniqueItems = new Map<string, { categoryId: string; itemId: string }>();

  for (const cartItem of order.cart) {
    const key = `${cartItem.menuCategoryId}/${cartItem.menuItemId}`;
    if (!uniqueItems.has(key)) {
      uniqueItems.set(key, {
        categoryId: cartItem.menuCategoryId,
        itemId: cartItem.menuItemId,
      });
    }
  }

  const itemDocPromises = Array.from(uniqueItems.values()).map(({ categoryId, itemId }) =>
    brand
      .collection("item_categories")
      .doc(categoryId)
      .collection("items")
      .doc(itemId)
      .get()
  );

  const itemDocs = await Promise.all(itemDocPromises);

  // lookup map for item data by categoryId/itemId when calculating tax
  const itemDataMap = new Map<string, any>();
  // taxIds to fetch
  const uniqueTaxIds = new Set<string>();

  let itemIndex = 0;
  for (const { categoryId, itemId } of uniqueItems.values()) {
    const itemDoc = itemDocs[itemIndex++];
    const key = `${categoryId}/${itemId}`;

    if (!itemDoc.exists) {
      // fail order if any item is missing
      throw new Error(
        `Order validation failed: Item ${itemId} not found in category ${categoryId} for order ${newOrderId}`
      );
    }

    const itemData = itemDoc.data();
    itemDataMap.set(key, itemData);

    if (itemData?.tax_ids) {
      itemData.tax_ids.forEach((taxId: string) => uniqueTaxIds.add(taxId));
    }
  }

  const taxDocPromises = Array.from(uniqueTaxIds).map((taxId) =>
    brand.collection("taxes").doc(taxId).get()
  );

  const taxDocs = await Promise.all(taxDocPromises);

  // map taxId -> tax data
  const taxDataMap = new Map<string, any>();
  let taxIndex = 0;
  for (const taxId of uniqueTaxIds) {
    const taxDoc = taxDocs[taxIndex++];

    if (!taxDoc.exists) {
      // fail order if any tax is missing
      throw new Error(`Order validation failed: Tax ${taxId} not found for order ${newOrderId}`);
    }

    taxDataMap.set(taxId, taxDoc.data());
  }

  // step 4: Calculate subtotal and tax using cached data
  // Subtotal = sum of (item prices + modifier prices) × quantities
  // Tax = sum of (item subtotal × tax rates) for each item, excluding inclusive taxes
  let subtotal = 0;
  let totalTax = 0;

  for (const cartItem of order.cart) {
    // Add base item cost
    let itemCost = cartItem.itemPrice * cartItem.quantity;

    // Add modifier costs, multiply by modifier quantity and item quantity
    for (const modifier of cartItem.modifiers) {
      const modifierCost =
        modifier.modifierPrice * modifier.quantity * cartItem.quantity;
      itemCost += modifierCost;
    }

    subtotal += itemCost;

    const key = `${cartItem.menuCategoryId}/${cartItem.menuItemId}`;
    const itemData = itemDataMap.get(key);

    if (itemData?.tax_ids) {
      for (const taxId of itemData.tax_ids) {
        const taxData = taxDataMap.get(taxId);

        if (taxData?.rate !== undefined && !taxData.is_inclusive) {
          // Accumulate fractional amounts, round at the end to avoid rounding errors
          totalTax += itemCost * taxData.rate / 100;
        }
      }
    }
  }

  newOrder.subtotal = Math.round(subtotal); // avoid floating point issues
  newOrder.tax = Math.round(totalTax);

  return newOrder;
};
