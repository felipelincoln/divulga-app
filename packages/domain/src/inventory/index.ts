// INVENTORY module — the single owner of product_inventory (the per-account product
// catalog). WRITE (captureInventoryItem) + READ (listInventory / getInventoryItem) +
// backfill, all behind one interface. The thumbnail is composed via @divulga/shopee
// (anti-SSRF + sharp) and persisted to object storage. Consumers (the producer pipeline,
// the products API, and future campaign-preview / group-message rendering) call this —
// nobody reaches into the table directly.

export {
  captureInventoryItem,
  listInventory,
  getInventoryItem,
  backfillInventory,
  type ListInventoryOpts,
} from "./service.js";

export {
  productThumbKey,
  snapshotFromProduct,
  toInventoryItem,
  type InventorySnapshot,
  type InventoryItem,
  type InventoryRow,
} from "./shape.js";
